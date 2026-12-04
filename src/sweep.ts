/**
 * Idle-based cleanup engine. Deletion decisions use session facts, not file
 * walks: a live session protects its directory, a persisted record supplies
 * the session's last activity, and a directory whose session record is gone
 * is an orphan aged by its owner-marker creation time. A directory that
 * contains nothing but its owner marker is reclaimed without waiting for
 * idle time. Every deletion is gated by marker identity, directory identity
 * (dev/ino), path containment, and liveness re-checks, then moves the
 * directory into a root-level quarantine with one rename; quarantine
 * contents are drained incrementally
 * under budget so no synchronous tree deletion can block the host event
 * loop. Any doubt keeps the directory: the engine reports and moves on,
 * never guesses.
 * @module
 */
import { lstatSync, readFileSync, renameSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { OWNER_MARKER_NAME, ROOT_MARKER_NAME, parseOwnerMarker, parseRootMarker, readMarkerJson } from './markers.js'
import { isManagedDirName, isHashDirNameFor, legacySessionDirName } from './paths.js'

/** Root-level holding area for verified directories awaiting incremental deletion. */
export const QUARANTINE_NAME = '.quarantine'
/** Append-only cleanup ledger under the root; one JSON line per quarantined directory. */
export const LEDGER_NAME = '.ledger.jsonl'

/** One directory that passed every keep check. */
export interface SweepCandidate {
  dirName: string
  sessionId: string
  idleHours: number
  /** Which clock established idleness: the session record or the marker creation time. */
  clock: 'session' | 'created'
  /** Present when the directory contains nothing but its owner marker. */
  reason?: 'empty'
}

/** Structured outcome of one sweep, consumed by logs and the status tool. */
export interface SweepResult {
  at: number
  durationMs: number
  dryRun: boolean
  /** Directories examined (name-matching session directories). */
  scanned: number
  candidates: SweepCandidate[]
  /** Directory names moved to quarantine (empty under dry-run). */
  deleted: string[]
  /** Quarantine entries (files and directories) removed by the incremental drain. */
  drained: number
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
  /** Max milliseconds walking one session subtree (status display scans only). */
  dirMs: number
  /** Max entries stat-ed walking one session subtree (status display scans only). */
  dirNodes: number
  /** Max milliseconds for the decision loop. */
  totalMs: number
  /** Max session directories examined per sweep. */
  maxDirs: number
  /** Max milliseconds draining quarantine per sweep; leftovers continue next sweep. */
  drainMs: number
}

export const DEFAULT_SWEEP_BUDGETS: SweepBudgets = { dirMs: 500, dirNodes: 20_000, totalMs: 30_000, maxDirs: 1_000, drainMs: 15_000 }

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
  /**
   * Session id to last-activity epoch ms, resolved from the persistence
   * authority once per sweep. Ids absent from the map are orphans and age by
   * marker creation time. Undefined means no authority is available: the
   * sweep reports and deletes nothing (fail closed).
   */
  sessionClock?: ReadonlyMap<string, number>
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
 * the newest mtime. Display-only (status tool); deletion decisions never walk
 * files. Yields to the event loop periodically and stops at budget.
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

/** Whether a session directory contains nothing but its owner marker. */
async function isEmptySessionDir(dir: string): Promise<boolean> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    return entries.length > 0 && entries.every(entry => entry.name === OWNER_MARKER_NAME)
  } catch {
    return false
  }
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
    if (candidate.reason === 'empty' && !await isEmptySessionDir(dir)) return false
    return true
  } catch {
    return false
  }
}

/** Append one ledger line, rotating the file past 2 MB. Never throws. */
async function appendLedger(root: string, entry: Record<string, unknown>): Promise<boolean> {
  const file = path.join(root, LEDGER_NAME)
  try {
    try {
      const st = await fs.stat(file)
      if (st.size > 2_000_000) await fs.rename(file, path.join(root, `${LEDGER_NAME}.prev`))
    } catch {
      // absent: first write
    }
    await fs.appendFile(file, JSON.stringify(entry) + '\n')
    return true
  } catch {
    return false
  }
}

/**
 * Incrementally empty the quarantine under a millisecond budget, yielding to
 * the event loop as it goes. Whatever the budget leaves behind continues on
 * the next sweep; symlinks are unlinked, never followed.
 */
async function drainQuarantine(quarantine: string, budgets: SweepBudgets, isDisposed: () => boolean, result: SweepResult): Promise<void> {
  const deadline = Date.now() + budgets.drainMs
  let ops = 0
  const tick = async (): Promise<void> => {
    if (++ops % 64 === 0) await yieldToLoop()
  }
  const expired = (): boolean => isDisposed() || Date.now() > deadline
  async function drainDir(dir: string): Promise<boolean> {
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return false
    }
    let complete = true
    for (const entry of entries) {
      if (expired()) return false
      const full = path.join(dir, entry.name)
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        if (!await drainDir(full)) complete = false
      } else {
        try {
          await fs.unlink(full)
          result.drained++
        } catch {
          complete = false
        }
      }
      await tick()
    }
    if (!complete) return false
    try {
      await fs.rmdir(dir)
      result.drained++
      return true
    } catch {
      return false
    }
  }
  let top
  try {
    top = await fs.readdir(quarantine, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of top) {
    if (expired()) return
    const full = path.join(quarantine, entry.name)
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      await drainDir(full)
    } else {
      try {
        await fs.unlink(full)
        result.drained++
      } catch {
        // leave for the next sweep
      }
    }
  }
}

/**
 * Run one serialized sweep over the scratch root.
 * @param deps - root identity, liveness facts, session clock, budgets, and seams.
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
    drained: 0,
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

  // Without the persistence authority no idle judgment is possible: report
  // only, never fall back to guessing from file timestamps.
  if (!deps.sessionClock) {
    result.rootError = 'persistence-unavailable'
    return finish()
  }

  let entries
  try {
    entries = await fs.readdir(deps.root, { withFileTypes: true })
  } catch {
    result.rootError = 'root-unreadable'
    return finish()
  }

  const quarantine = path.join(deps.root, QUARANTINE_NAME)
  if (!deps.dryRun) {
    try {
      await fs.mkdir(quarantine, { recursive: true })
    } catch {
      result.rootError = 'quarantine-unavailable'
      return finish()
    }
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
    // Session facts are the idle authority: the record's last activity when
    // one exists, the marker creation time for orphans. Future timestamps
    // (clock jumps) count as recent activity: never delete.
    const clock = deps.sessionClock.get(marker.sessionId)
    const basis = clock !== undefined ? clock : marker.createdAt
    const newest = Math.min(basis, now)
    const idle = now - newest
    const empty = await isEmptySessionDir(dir)
    if (!empty && idle < idleMs) {
      bump('recent')
      continue
    }
    const candidate: SweepCandidate = {
      dirName: entry.name,
      sessionId: marker.sessionId,
      idleHours: idle / 3_600_000,
      clock: clock !== undefined ? 'session' : 'created',
      ...(empty ? { reason: 'empty' as const } : {}),
    }
    result.candidates.push(candidate)
    if (deps.dryRun) continue
    deps.beforeDelete?.(dir)
    const verified = await verifyForDelete(deps, dir, { ...candidate, dev: stat.dev, ino: stat.ino, token: marker.token })
    if (!verified) {
      bump('recheck')
      continue
    }
    // One rename moves the whole tree out of the session namespace; the
    // incremental drain afterwards is the only part that touches files.
    // Renaming a directory also needs write permission on the directory
    // itself (its '..' entry changes), so a read-only directory resists
    // quarantine and is reported for retry, never forced.
    const quarantineName = `${entry.name}.${started}.${result.deleted.length}`
    try {
      renameSync(dir, path.join(quarantine, quarantineName))
      result.deleted.push(entry.name)
      const logged = await appendLedger(deps.root, {
        at: Date.now(),
        dirName: entry.name,
        sessionId: marker.sessionId,
        clock: candidate.clock,
        idleHours: Math.round(candidate.idleHours),
        quarantine: quarantineName,
        ...(candidate.reason !== undefined ? { reason: candidate.reason } : {}),
      })
      if (!logged) result.errors.push({ dirName: entry.name, message: 'ledger-append-failed' })
    } catch (error) {
      result.errors.push({ dirName: entry.name, message: error instanceof Error ? error.message : String(error) })
    }
  }
  if (!deps.dryRun && !deps.isDisposed()) {
    await drainQuarantine(quarantine, budgets, deps.isDisposed, result)
  }
  return finish()
}
