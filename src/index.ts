/**
 * dsh-scratch-space: a per-session scratch workspace on real disk.
 *
 * The plugin contributes four model-facing surfaces — a session-stable
 * system-prompt convention, a required runtime-context snapshot with the
 * per-session path and policy facts, the `DSH_WORK` / `DSH_PARENT_WORK` shell
 * environment facts, and the read-only `workdir_status` tool — plus a host-side
 * idle
 * cleaner that only ever deletes verified, inactive session directories under
 * its own marked root. Every registration is an effect; unloading stops the
 * cleaner and removes all contributions while leaving directories on disk.
 * @module
 */
import { existsSync, type Dirent } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { BashEnvContributor } from '@deepseek-ai/dsh-shell-env'
import type { AssembleContext } from '@deepseek-ai/dsh-system-prompt'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/cordis-plugin-timer'
import type {} from '@deepseek-ai/dsh-terminal'
import type {} from '@deepseek-ai/dsh-app-boot'
import { Config, resolveConfig } from './config.js'
import { OWNER_MARKER_NAME, ROOT_MARKER_NAME, parseOwnerMarker, parseRootMarker, readMarkerJson, type RootMarker } from './markers.js'
import { isManagedDirName } from './paths.js'
import { buildContext, buildPrompt } from './prompt.js'
import { resolveVerdict } from './policy.js'
import { initRoot, inspectRoot, takeOverRoot, type RootStatus } from './root.js'
import { runSweep, scanSubtree, hasKeepFile, QUARANTINE_NAME, type SweepResult } from './sweep.js'
import type SessionPersistence from '@deepseek-ai/dsh-session-persistence'
import { createStatusTool, STATUS_BUDGETS, type StatusValue } from './status-tool.js'
import { createWorkdirManager } from './workdir.js'

export { Config }

/** Plugin module name used for fiber diagnostics and the logger. */
export const name = 'scratch-space'

/** Stable core services required before this plugin loads. */
export const inject = ['systemPrompt', 'shellEnv', 'sessions', 'agents', 'tools', 'timer']

/** Delay before the first post-startup sweep. */
const STARTUP_SWEEP_DELAY_MS = 1_000
/** Maximum retained warning lines surfaced by the status tool. */
const MAX_WARNINGS = 20
/** Grace window after a retention change: sweeps record but do not delete. */
const IDLE_GRACE_MS = 5 * 60_000

/**
 * Track retention changes and grant a grace window so a shortened retention
 * (e.g. while browsing presets) does not immediately delete directories. Pure
 * for unit testing: a change (re)starts the window; otherwise it stays active
 * until expiry.
 */
export function applyIdleGrace(prevIdle: number, currentIdle: number, graceUntil: number, now: number, graceMs: number): { prevIdle: number; graceUntil: number; active: boolean } {
  if (prevIdle !== currentIdle) return { prevIdle: currentIdle, graceUntil: now + graceMs, active: true }
  return { prevIdle, graceUntil, active: now < graceUntil }
}

interface PluginState {
  rootStatus: RootStatus
  rootMarker?: RootMarker
  lastSweep?: SweepResult
  sweepRunning: boolean
  disposed: boolean
  warnings: string[]
  agentlessWarned: boolean
  cleanupSupported: boolean
  prevIdleHours: number
  graceUntil: number
}

/**
 * Load the plugin: initialize the root, register the prompt section, shell
 * environment contributor, and status tool, and arm the cleanup timers.
 * Configuration errors throw and fail loading; root filesystem problems only
 * disable cleanup and are reported, never fatal.
 * @param ctx - owning plugin context.
 * @param config - schema-validated plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const logger = ctx.logger('scratch-space')
  const resolved = resolveConfig(config, ctx.get('profileContext')?.name)
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  const state: PluginState = {
    rootStatus: { state: 'disabled', reason: 'init-pending' },
    sweepRunning: false,
    disposed: false,
    warnings: [],
    agentlessWarned: false,
    cleanupSupported: ['linux', 'darwin', 'win32'].includes(process.platform),
    prevIdleHours: config.idleHours.get(),
    graceUntil: 0,
  }
  const warn = (message: string): void => {
    if (state.warnings[state.warnings.length - 1] !== message) {
      state.warnings.push(message)
      if (state.warnings.length > MAX_WARNINGS) state.warnings.shift()
    }
    logger.warn(message)
  }

  try {
    state.rootMarker = initRoot(resolved.root, resolved.profileLabel)
    state.rootStatus = { state: 'ready', token: state.rootMarker.token }
  } catch (error) {
    const inspected = inspectRoot(resolved.root, undefined, uid)
    state.rootStatus = inspected.state === 'ready' ? { state: 'disabled', reason: 'init-failed' } : inspected
    warn(`scratch root unavailable (${state.rootStatus.reason ?? 'unknown'}): ${error instanceof Error ? error.message : String(error)}; cleanup disabled`)
  }

  const manager = createWorkdirManager({
    root: resolved.root,
    getRootStatus: () => state.rootStatus,
    warn,
    info: message => logger.info(message),
  })

  // Per-session writable-root registrations: the plugin grants each session
  // its own directory, so the sandbox policy line shows the right path and no
  // deployment-level grant for the shared root is needed. Registrations are
  // runtime-only; a resumed/forked Session object re-registers on first use.
  const grants = new Map<string, { session: Session; dispose: () => void }>()
  const registerGrant = (session: Session, dir: string): void => {
    const policyService = ctx.get('sandboxPolicy')
    if (!policyService) return
    const id = String(session.id)
    const existing = grants.get(id)
    if (existing && existing.session === session) return
    existing?.dispose()
    try {
      const dispose = policyService.registerWritableRoot(session, dir)
      grants.set(id, { session, dispose })
    } catch (error) {
      warn(`failed to register scratch writable root for session ${id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Ensure the calling session's directory and its writable-root grant.
   * Read-only sessions and unhealthy roots get nothing; failures surface as
   * a reason, never a throw.
   */
  const prepare = (session: Session): { path?: string; reason?: string } => {
    if (state.rootStatus.state === 'disabled') return { reason: state.rootStatus.reason ?? 'root-unavailable' }
    const { verdict } = resolveVerdict(ctx, session)
    if (verdict === 'read-only') return { reason: 'read-only' }
    const ensured = manager.ensure(session)
    if ('path' in ensured) {
      registerGrant(session, ensured.path)
      return { path: ensured.path }
    }
    return { reason: ensured.reason }
  }

  // Prompt section: session-stable convention bytes. A fork re-baselines its
  // inherited system node only when the rendered text differs, so no
  // per-session fact may enter this section; the path and policy verdict ride
  // the runtime-context snapshot below. Sessions created before plugin load
  // see it on their next assembly because the section participates in every
  // scope.
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'scratch-space',
    order: ctx.systemPrompt.getSectionOrder('FILE_REFERENCE'),
    interpolate: false,
    text: () => buildPrompt(),
  }), 'scratch-space:prompt')

  // Runtime context: per-session scratch facts, appended to history only when
  // they change. Required so the path survives optional-context suppression.
  ctx.effect(() => ctx.systemPrompt.context({
    name: 'scratch-space:workdir',
    order: ctx.systemPrompt.getContextOrder('SANDBOX_POLICY') + 1,
    required: true,
    interpolate: false,
    text: (assembly: AssembleContext) => {
      const session = assembly.agent?.session
      const { verdict } = resolveVerdict(ctx, session)
      // Ensure the directory and grant exist before this request renders, so
      // the sandbox policy line and the context show the session's own path
      // from turn one.
      const prepared = session ? prepare(session) : undefined
      return buildContext({
        verdict,
        rootOk: state.rootStatus.state !== 'disabled',
        hasParentWork: session !== undefined && session.header.origin === 'subagent' && session.header.parentSession !== undefined,
        isFork: session !== undefined && session.header.isSeeded === true && session.header.origin !== 'subagent',
        workPath: prepared?.path,
      })
    },
  }), 'scratch-space:context')

  // Shell environment: synchronous per-execution resolution with lazy
  // directory creation. Agentless executions get no variables.
  const contributor: BashEnvContributor = {
    name: 'scratch-space',
    variables: {
      DSH_WORK: { description: 'Absolute path of this session\'s scratch directory for temporary files, probes and throwaway scripts; idle entries are cleaned automatically.' },
      DSH_PARENT_WORK: { description: 'Absolute path of the parent session\'s scratch directory (subagent children only); read-only unless the task explicitly requires writing back.' },
    },
    resolve(execution) {
      const session = execution.agent?.session
      if (!session) {
        if (!state.agentlessWarned) {
          state.agentlessWarned = true
          logger.warn('agentless shell execution: DSH_WORK not provided')
        }
        return {}
      }
      const work = prepare(session).path
      let parentWork: string | undefined
      if (session.header.origin === 'subagent' && session.header.parentSession) {
        parentWork = manager.pathFor(String(session.header.parentSession))
      }
      return {
        ...(work !== undefined ? { DSH_WORK: work } : {}),
        ...(parentWork !== undefined ? { DSH_PARENT_WORK: parentWork } : {}),
      }
    },
  }
  ctx.effect(() => ctx.shellEnv.register(contributor), 'scratch-space:shell-env')

  async function collectStatus(exec: ToolRunContext): Promise<StatusValue> {
    const session = exec.agent?.session
    const { mode } = resolveVerdict(ctx, session)
    const value: StatusValue = {
      root: resolved.root,
      rootState: state.rootStatus.state,
      ...(state.rootStatus.reason !== undefined ? { rootReason: state.rootStatus.reason } : {}),
      cleanupSupported: state.cleanupSupported,
      dryRun: !config.autoCleanup.get(),
      idleHours: config.idleHours.get(),
      sweepHours: config.sweepHours.get(),
      children: [],
      kept: [],
      usage: { dirCount: 0, totalDirCount: 0, totalBytes: 0, truncated: false },
      warnings: [...state.warnings],
    }
    if (session) {
      const id = String(session.id)
      const prepared = prepare(session)
      const dir = prepared.path
      const expected = dir ?? manager.pathFor(id)
      value.session = {
        id,
        exists: existsSync(expected),
        writable: dir !== undefined,
        ...(dir !== undefined ? { dir } : {}),
        ...(mode !== undefined ? { policyMode: mode } : {}),
        ...(prepared.reason !== undefined ? { unavailableReason: prepared.reason } : {}),
      }
      if (session.header.origin === 'subagent' && session.header.parentSession) {
        const parentPath = manager.pathFor(String(session.header.parentSession))
        value.parentWork = { path: parentPath, exists: existsSync(parentPath) }
      }
    }
    const deadline = Date.now() + STATUS_BUDGETS.totalMs
    let entries: Dirent[] | undefined
    try {
      entries = await fs.readdir(resolved.root, { withFileTypes: true })
    } catch {
      value.usage.truncated = true
    }
    const managedEntries = entries?.filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && isManagedDirName(entry.name)) ?? []
    if (entries !== undefined) value.usage.totalDirCount = managedEntries.length
    let oldest: number | undefined
    let newest: number | undefined
    for (const entry of managedEntries) {
      if (exec.signal.aborted) throw exec.signal.reason ?? new Error('workdir_status aborted')
      if (Date.now() > deadline || value.usage.dirCount >= STATUS_BUDGETS.maxDirs) {
        value.usage.truncated = true
        break
      }
      if (!entry.isDirectory() || entry.isSymbolicLink() || !isManagedDirName(entry.name)) continue
      const dir = path.join(resolved.root, entry.name)
      const marker = parseOwnerMarker(readMarkerJson(path.join(dir, OWNER_MARKER_NAME)))
      if (session && marker && marker.parentSession === String(session.id)) {
        value.children.push({ sessionId: marker.sessionId, dirName: entry.name, exists: true })
      }
      const usage = await scanSubtree(dir, STATUS_BUDGETS, () => state.disposed || exec.signal.aborted)
      value.usage.dirCount++
      if (await hasKeepFile(dir)) {
        value.kept.push({
          sessionId: marker?.sessionId ?? entry.name,
          dirName: entry.name,
          bytes: usage.bytes,
          newestMtimeMs: usage.newestMtimeMs,
          ...(marker?.parentSession !== undefined ? { parentSession: marker.parentSession } : {}),
        })
      }
      if (usage.deferred) {
        value.usage.truncated = true
        continue
      }
      value.usage.totalBytes += usage.bytes
      if (usage.newestMtimeMs > 0) {
        oldest = oldest === undefined ? usage.newestMtimeMs : Math.min(oldest, usage.newestMtimeMs)
        newest = newest === undefined ? usage.newestMtimeMs : Math.max(newest, usage.newestMtimeMs)
      }
    }
    if (oldest !== undefined) value.usage.oldestMtimeMs = oldest
    if (newest !== undefined) value.usage.newestMtimeMs = newest
    try {
      const q = await fs.readdir(path.join(resolved.root, QUARANTINE_NAME))
      value.quarantine = { entries: q.length }
    } catch {
      value.quarantine = { entries: 0 }
    }
    const last = state.lastSweep
    if (last) {
      value.lastSweep = {
        at: last.at,
        durationMs: last.durationMs,
        dryRun: last.dryRun,
        scanned: last.scanned,
        candidateCount: last.candidates.length,
        deletedCount: last.deleted.length,
        drained: last.drained,
        deferred: last.deferred,
        skipped: { ...last.skipped },
        errorCount: last.errors.length,
        ...(last.rootError !== undefined ? { rootError: last.rootError } : {}),
        ...(last.aborted !== undefined ? { aborted: last.aborted } : {}),
      }
    }
    return value
  }
  ctx.effect(() => ctx.tools.register(createStatusTool(collectStatus)), 'scratch-space:tool')

  // Eager grants: cover sessions already live at load (hot reload does not
  // replay session/created) and every newly announced session, so the grant
  // exists before the first model request. The lazy prepare() calls in the
  // contributor, prompt, and status paths re-cover mode switches and resumes.
  ctx.effect(() => {
    for (const session of ctx.sessions.list()) prepare(session)
    const offCreated = ctx.on('session/created', (session: Session) => {
      prepare(session)
    })
    // Release a session's grant when it leaves the store so a long-running
    // profile does not retain ended sessions; resume re-registers via created.
    const offDisposed = ctx.on('session/disposed', (session: Session) => {
      const id = String(session.id)
      const grant = grants.get(id)
      if (grant && grant.session === session) {
        grant.dispose()
        grants.delete(id)
      }
    })
    return () => {
      if (typeof offCreated === 'function') offCreated()
      if (typeof offDisposed === 'function') offDisposed()
    }
  }, 'scratch-space:session-grants')
  ctx.effect(() => () => {
    for (const grant of grants.values()) grant.dispose()
    grants.clear()
  }, 'scratch-space:grants')

  async function guardedSweep(): Promise<void> {
    if (state.sweepRunning || state.disposed) return
    state.sweepRunning = true
    try {
      if (!state.cleanupSupported) {
        state.lastSweep = {
          at: Date.now(), durationMs: 0, dryRun: !config.autoCleanup.get(), scanned: 0,
          candidates: [], deleted: [], drained: 0, skipped: {}, deferred: 0, errors: [],
          rootError: 'platform-unsupported',
        }
        return
      }
      let status = inspectRoot(resolved.root, state.rootMarker?.token, uid)
      if (status.state === 'disabled' && (status.reason === 'missing' || status.reason === 'needs-init')) {
        try {
          state.rootMarker = initRoot(resolved.root, resolved.profileLabel)
          status = { state: 'ready', token: state.rootMarker.token }
          logger.info('scratch root (re)initialized')
        } catch {
          // keep the disabled status; reported below
        }
      } else if (status.state === 'ready' && state.rootMarker && status.token === state.rootMarker.token) {
        const rootMarker = readRootMarker(resolved.root)
        if (rootMarker && rootMarker.pid !== process.pid) {
          state.rootMarker = takeOverRoot(resolved.root, rootMarker, resolved.profileLabel)
        }
      }
      state.rootStatus = status
      if (status.state === 'disabled' || status.token === undefined) {
        state.lastSweep = {
          at: Date.now(), durationMs: 0, dryRun: !config.autoCleanup.get(), scanned: 0,
          candidates: [], deleted: [], drained: 0, skipped: {}, deferred: 0, errors: [],
          rootError: status.reason ?? 'unknown',
        }
        logger.warn(`sweep skipped: root ${status.reason ?? 'unknown'}`)
        return
      }
      const liveSessions = ctx.sessions.list()
      const liveIds = new Set(liveSessions.map(s => String(s.id)))
      const protectedParents = new Set<string>()
      for (const s of liveSessions) {
        if (s.header.origin === 'subagent' && s.header.parentSession) {
          protectedParents.add(String(s.header.parentSession))
        }
      }
      const terminalActive = new Set<string>()
      const terminals = ctx.get('terminals')
      if (terminals) {
        for (const agent of ctx.agents.list()) {
          try {
            if (terminals.hasOwnerActivity(agent)) terminalActive.add(String(agent.session.id))
          } catch {
            // a disposed owner between list and probe: not terminal-active
          }
        }
      }
      const currentIdle = config.idleHours.get()
      const grace = applyIdleGrace(state.prevIdleHours, currentIdle, state.graceUntil, Date.now(), IDLE_GRACE_MS)
      state.prevIdleHours = grace.prevIdle
      state.graceUntil = grace.graceUntil
      // Session-facts authority: one bulk persistence observation per sweep.
      // The artifact mtime is the session's last activity; an unmaterialized
      // record falls back to its creation time. Without the service the
      // engine reports only (fail closed).
      let sessionClock: Map<string, number> | undefined
      const persistence = ctx.get('sessionPersistence') as SessionPersistence | undefined
      if (persistence) {
        try {
          sessionClock = new Map()
          for (const snap of await persistence.list()) {
            let last = snap.header.createdAt
            if (snap.location) {
              try {
                last = (await fs.stat(snap.location.path)).mtimeMs
              } catch {
                // artifact vanished: creation time is the remaining fact
              }
            }
            sessionClock.set(String(snap.header.id), last)
          }
        } catch (error) {
          sessionClock = undefined
          logger.warn(`session clock unavailable: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      const result = await runSweep({
        root: resolved.root,
        rootToken: status.token,
        idleHours: currentIdle,
        dryRun: !config.autoCleanup.get() || status.state === 'report-only' || grace.active,
        liveSessionIds: liveIds,
        protectedParentIds: protectedParents,
        terminalActiveIds: terminalActive,
        isDisposed: () => state.disposed,
        isLiveSessionNow: id => ctx.sessions.get(SessionId(id)) !== undefined,
        sessionClock,
      })
      state.lastSweep = result
      logger.info(`sweep: scanned=${result.scanned} candidates=${result.candidates.length} deleted=${result.deleted.length} drained=${result.drained} deferred=${result.deferred} dryRun=${result.dryRun} durationMs=${result.durationMs}${result.rootError ? ` rootError=${result.rootError}` : ''}`)
    } catch (error) {
      logger.warn(`sweep failed: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      state.sweepRunning = false
    }
  }

  // Self-rescheduling sweep timer: each cycle reads the live sweepHours, so a
  // settings-form edit takes effect on the next cycle without re-arming. A raw
  // unref'd timeout (one effect disposer clears the pending handle) avoids
  // accumulating a cordis timer effect per cycle.
  ctx.effect(() => {
    let handle: NodeJS.Timeout | undefined
    const arm = (delayMs: number): void => {
      if (state.disposed) return
      handle = setTimeout(() => {
        void guardedSweep().finally(() => arm(config.sweepHours.get() * 3_600_000))
      }, delayMs)
      handle.unref()
    }
    arm(STARTUP_SWEEP_DELAY_MS)
    return () => {
      state.disposed = true
      if (handle) clearTimeout(handle)
    }
  }, 'scratch-space:sweep-timers')

  logger.info(`scratch root=${resolved.root} idleHours=${config.idleHours.get()} sweepHours=${config.sweepHours.get()} dryRun=${!config.autoCleanup.get()} rootState=${state.rootStatus.state}${state.rootStatus.reason ? ` (${state.rootStatus.reason})` : ''} cleanupSupported=${state.cleanupSupported}`)
}

function readRootMarker(root: string): RootMarker | undefined {
  return parseRootMarker(readMarkerJson(path.join(root, ROOT_MARKER_NAME)))
}
