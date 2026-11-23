/**
 * Idle-based cleanup engine. Every deletion is gated by marker identity,
 * directory identity (dev/ino), path containment, liveness re-checks, and a
 * keep-file escape hatch. Any doubt keeps the directory: the engine reports
 * and moves on, never guesses. Budgets bound both per-directory walks and the
 * whole sweep so a huge or slow subtree cannot block the host event loop.
 * @module
 */
import { lstatSync, readFileSync, renameSync, rmSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { OWNER_MARKER_NAME, ROOT_MARKER_NAME, parseOwnerMarker, parseRootMarker, readMarkerJson } from './markers.js'
import { isManagedDirName, isHashDirNameFor, legacySessionDirName } from './paths.js'

/** One directory that passed every keep check. */
export interface SweepCandidate {
  dirName: string
  sessionId: string
  idleHours: number
  bytes: number
}

/** Structured outcome of one sweep, consumed by logs and the status tool. */
export interface SweepResult {
  at: number
  durationMs: number
  dryRun: boolean
  /** Directories examined (name-matching session directories). */
  scanned: number
  candidates: SweepCandidate[]
  /** Directory names actually deleted (empty under dry-run). */
  deleted: string[]
  /** Skip counts keyed by reason: name, marker, live, active-child, terminal, keep, recent, deferred, recheck. */
  skipped: Record<string, number>
  deferred: number
  errors: { dirName: string; message: string }[]
  /** Root-level failure that stopped the sweep before enumeration. */
  rootError?: string
  /** Set when plugin disposal interrupted the sweep. */
  aborted?: boolean
}

/** Safety budgets; internal invariants, not deployment tuning. */
export interface SweepBudgets {
  /** Max milliseconds walking one session subtree. */
  dirMs: number
  /** Max entries stat-ed walking one session subtree. */
  dirNodes: number
  /** Max milliseconds for the whole sweep. */
  totalMs: number
  /** Max session directories examined per sweep. */
  maxDirs: number
}

export const DEFAULT_SWEEP_BUDGETS: SweepBudgets = { dirMs: 500, dirNodes: 20_000, totalMs: 30_000, maxDirs: 1_000 }

/** External facts and seams the engine needs; all liveness is re-checkable. */
export interface SweepDeps {
  root: string
  /** Root marker token this plugin instance owns. */
  rootToken: string
  idleHours: number
  dryRun: boolean
  liveSessionIds: ReadonlySet<string>
  /** Parent ids with at least one live subagent child (protects the parent directory). */
  protectedParentIds: ReadonlySet<string>
  /** Session ids whose agent currently has terminal activity. */
  terminalActiveIds: ReadonlySet<string>
  isDisposed(): boolean
  /** Fresh liveness lookup used again immediately before deletion. */
  isLiveSessionNow(id: string): boolean
  /** Test seam invoked immediately before final pre-delete verification. */
  beforeDelete?(dir: string): void
  budgets?: Partial<SweepBudgets>
  /** Clock override for deterministic tests. */
  now?: number
}

interface SubtreeUsage {
  bytes: number
  newestMtimeMs: number
  deferred: boolean
}

const yieldToLoop = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

/**
 * Walk one session subtree without following symlinks, accumulating size and
 * the newest mtime. Yields to the event loop periodically and stops at budget.
 * @param dir - absolute session directory.
 * @param budgets - per-directory budgets.
 * @param isDisposed - plugin disposal probe.
 * @returns usage facts, or deferred when a budget or disposal cut the walk.
 */
export async function scanSubtree(dir: string, budgets: SweepBudgets, isDisposed: () => boolean): Promise<SubtreeUsage> {
  const deadline = Date.now() + budgets.dirMs
  let bytes = 0
  let newest = 0
  let nodes = 0
  const stack: string[] = [dir]
  while (stack.length > 0) {
    const current = stack.pop()!
    let entries
    try {
      entries = await fs.readdir(current, { withFileTypes: true })
    } catch {
      return { bytes, newestMtimeMs: newest, deferred: true }
    }
    for (const entry of entries) {
      if (isDisposed() || Date.now() > deadline || nodes >= budgets.dirNodes) {
        return { bytes, newestMtimeMs: newest, deferred: true }
      }
      nodes++
      const full = path.join(current, entry.name)
      try {
        const stat = await fs.lstat(full)
        bytes += stat.size
        if (stat.mtimeMs > newest) newest = stat.mtimeMs
        if (entry.isDirectory() && !entry.isSymbolicLink()) stack.push(full)
      } catch {
        // Vanished mid-walk: treat as activity we cannot fully account for.
        return { bytes, newestMtimeMs: newest, deferred: true }
      }
      if (nodes % 256 === 0) await yieldToLoop()
    }
  }
  try {
    const self = await fs.lstat(dir)
    bytes += self.size
    if (self.mtimeMs > newest) newest = self.mtimeMs
  } catch {
    return { bytes, newestMtimeMs: newest, deferred: true }
  }
  return { bytes, newestMtimeMs: newest, deferred: false }
}

export async function hasKeepFile(dir: string): Promise<boolean> {
  for (const name of ['.keep', 'KEEP']) {
    try {
      await fs.lstat(path.join(dir, name))
      return true
    } catch {
      // absent: continue
    }
  }
  return false
}

/**
 * Final identity re-verification immediately before one deletion.
 * @returns true only when every identity and liveness fact still holds.
 */
async function verifyForDelete(deps: SweepDeps, dir: string, candidate: SweepCandidate & { dev: number; ino: number; token: string }): Promise<boolean> {
  try {
    const stat = lstatSync(dir)
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== candidate.dev || stat.ino !== candidate.ino) return false
    const marker = parseOwnerMarker(readMarkerJson(path.join(dir, OWNER_MARKER_NAME)))
    if (!marker || marker.token !== candidate.token || marker.sessionId !== candidate.sessionId || marker.dirName !== candidate.dirName) return false
    const real = await fs.realpath(dir)
    const rootReal = await fs.realpath(deps.root)
    if (path.dirname(real) !== rootReal || path.basename(real) !== candidate.dirName) return false
    const rootMarker = parseRootMarker(readMarkerJson(path.join(deps.root, ROOT_MARKER_NAME)))
    if (!rootMarker || rootMarker.token !== deps.rootToken) return false
    if (deps.isLiveSessionNow(candidate.sessionId)) return false
    if (await hasKeepFile(dir)) return false
    return true
  } catch {
    return false
  }
}

/**
 * Run one serialized sweep over the scratch root.
 * @param deps - root identity, liveness facts, budgets, and seams.
 * @returns the structured result; never throws for per-entry failures.
 */
export async function runSweep(deps: SweepDeps): Promise<SweepResult> {
  const started = Date.now()
  const now = deps.now ?? started
  const budgets: SweepBudgets = { ...DEFAULT_SWEEP_BUDGETS, ...deps.budgets }
  const idleMs = deps.idleHours * 3_600_000
  const result: SweepResult = {
    at: started,
    durationMs: 0,
    dryRun: deps.dryRun,
    scanned: 0,
    candidates: [],
    deleted: [],
    skipped: {},
    deferred: 0,
    errors: [],
  }
  const bump = (reason: string) => {
    result.skipped[reason] = (result.skipped[reason] ?? 0) + 1
    if (reason === 'deferred') result.deferred++
  }
  const finish = (): SweepResult => {
    result.durationMs = Date.now() - started
    return result
  }

  // Root identity: a replaced or symlinked root stops everything.
  try {
    const rootStat = await fs.lstat(deps.root)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      result.rootError = 'root-not-directory'
      return finish()
    }
    const rootMarker = parseRootMarker(readMarkerJson(path.join(deps.root, ROOT_MARKER_NAME)))
    if (!rootMarker || rootMarker.token !== deps.rootToken) {
      result.rootError = 'root-marker-mismatch'
      return finish()
    }
  } catch {
    result.rootError = 'root-unavailable'
    return finish()
  }

  let entries
  try {
    entries = await fs.readdir(deps.root, { withFileTypes: true })
  } catch {
    result.rootError = 'root-unreadable'
    return finish()
  }

  for (let i = 0; i < entries.length; i++) {
    if (deps.isDisposed()) {
      result.aborted = true
      return finish()
    }
    if (Date.now() - started > budgets.totalMs) {
      result.deferred += entries.length - i
      result.skipped['deferred'] = (result.skipped['deferred'] ?? 0) + (entries.length - i)
      return finish()
    }
    const entry = entries[i]!
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    if (!isManagedDirName(entry.name)) {
      bump('name')
      continue
    }
    if (result.scanned >= budgets.maxDirs) {
      bump('deferred')
      continue
    }
    result.scanned++
    const dir = path.join(deps.root, entry.name)
    let stat
    try {
      stat = await fs.lstat(dir)
    } catch {
      bump('marker')
      continue
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      bump('marker')
      continue
    }
    const marker = parseOwnerMarker(readMarkerJson(path.join(dir, OWNER_MARKER_NAME)))
    if (!marker || marker.dirName !== entry.name || !(isHashDirNameFor(marker.sessionId, entry.name) || legacySessionDirName(marker.sessionId) === entry.name)) {
      bump('marker')
      continue
    }
    if (deps.liveSessionIds.has(marker.sessionId)) {
      bump('live')
      continue
    }
    if (deps.protectedParentIds.has(marker.sessionId)) {
      bump('active-child')
      continue
    }
    if (deps.terminalActiveIds.has(marker.sessionId)) {
      bump('terminal')
      continue
    }
    if (await hasKeepFile(dir)) {
      bump('keep')
      continue
    }
    const usage = await scanSubtree(dir, budgets, deps.isDisposed)
    if (usage.deferred) {
      bump('deferred')
      continue
    }
    // Future mtimes (clock jumps) count as recent activity: never delete.
    const newest = Math.min(usage.newestMtimeMs, now)
    const idle = now - newest
    if (idle < idleMs) {
      bump('recent')
      continue
    }
    const candidate: SweepCandidate = {
      dirName: entry.name,
      sessionId: marker.sessionId,
      idleHours: idle / 3_600_000,
      bytes: usage.bytes,
    }
    result.candidates.push(candidate)
    if (deps.dryRun) continue
    deps.beforeDelete?.(dir)
    const verified = await verifyForDelete(deps, dir, { ...candidate, dev: stat.dev, ino: stat.ino, token: marker.token })
    if (!verified) {
      bump('recheck')
      continue
    }
    try {
      rmSync(dir, { recursive: true, force: false, maxRetries: 2, retryDelay: 100 })
      result.deleted.push(entry.name)
    } catch (error) {
      result.errors.push({ dirName: entry.name, message: error instanceof Error ? error.message : String(error) })
    }
  }
  return finish()
}
