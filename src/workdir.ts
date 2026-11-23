/**
 * Session directory lifecycle: deterministic hash naming, lazy creation on
 * first resolution, owner-marker verification, and fail-closed refusal
 * whenever the on-disk identity does not match the calling session. A name
 * occupied by a foreign entry is skipped in favor of a longer hash prefix,
 * so sessions never share a directory. All operations are synchronous
 * because the shell-env resolver contract is synchronous.
 * @module
 */
import { chmodSync, lstatSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Session } from '@deepseek-ai/dsh-session'
import { MARKER_VERSION, OWNER_MARKER_NAME, parseOwnerMarker, readMarkerJson, writeMarkerJson, type OwnerMarker } from './markers.js'
import { HASH_LENGTHS, hashDirName, sessionDirName } from './paths.js'
import type { RootStatus } from './root.js'

/** Successful resolution: the absolute session directory. */
export interface EnsureOk { path: string }
/** Refusal with a machine-readable reason (never a thrown error). */
export interface EnsureFail { reason: string }
export type EnsureResult = EnsureOk | EnsureFail

/** Per-session scratch directory manager owned by one plugin instance. */
export interface WorkdirManager {
  /** Absolute scratch root this manager serves. */
  readonly root: string
  /**
   * Resolve (and lazily create) the calling session's directory.
   * @param session - the live session requesting its scratch directory.
   * @returns the absolute path, or a refusal reason; never throws.
   */
  ensure(session: Session): EnsureResult
  /**
   * Deterministic directory path for any session id, without creating it.
   * Honors a cached or on-disk collision-extended name when one exists.
   * @param sessionId - raw session id (e.g. a subagent's parent).
   * @returns the absolute path the directory occupies or would occupy.
   */
  pathFor(sessionId: string): string
}

interface CacheEntry {
  dirName: string
  token: string
  workspace?: string
}

/**
 * Create one plugin instance's directory manager.
 * @param opts - root path, live root status accessor, and logging sinks.
 * @returns the manager with a per-session identity cache.
 */
export function createWorkdirManager(opts: {
  root: string
  getRootStatus(): RootStatus
  warn(message: string): void
  info(message: string): void
}): WorkdirManager {
  const { root, getRootStatus, warn, info } = opts
  const cache = new Map<string, CacheEntry>()
  const warned = new Set<string>()
  const warnOnce = (key: string, message: string) => {
    if (warned.has(key)) return
    warned.add(key)
    warn(message)
  }

  /** A valid owner marker for this exact id and name, or undefined. */
  function markerFor(id: string, dir: string, dirName: string): OwnerMarker | undefined {
    const marker = parseOwnerMarker(readMarkerJson(path.join(dir, OWNER_MARKER_NAME)))
    if (!marker || marker.sessionId !== id || marker.dirName !== dirName) return undefined
    return marker
  }

  const pathFor = (sessionId: string): string => {
    const cached = cache.get(sessionId)
    if (cached) return path.join(root, cached.dirName)
    // An existing directory may use a collision-extended hash length.
    for (const length of HASH_LENGTHS) {
      const name = hashDirName(sessionId, length)
      const dir = path.join(root, name)
      try {
        const st = lstatSync(dir)
        if (st.isDirectory() && !st.isSymbolicLink() && markerFor(sessionId, dir, name)) return dir
      } catch {
        // absent: keep looking
      }
    }
    return path.join(root, sessionDirName(sessionId))
  }

  function updateWorkspace(dir: string, marker: OwnerMarker, workspace: string): OwnerMarker {
    const updated: OwnerMarker = { ...marker, workspace }
    writeMarkerJson(path.join(dir, OWNER_MARKER_NAME), updated)
    info(`scratch workspace changed for session ${marker.sessionId}; directory kept`)
    return updated
  }

  function ensure(session: Session): EnsureResult {
    const rootStatus = getRootStatus()
    if (rootStatus.state === 'disabled') {
      return { reason: `root-${rootStatus.reason ?? 'unknown'}` }
    }
    const id = String(session.id)
    const cwd = session.header.cwd
    const cached = cache.get(id)
    if (cached) {
      const dir = path.join(root, cached.dirName)
      try {
        const st = lstatSync(dir)
        if (st.isDirectory() && !st.isSymbolicLink()) {
          if (cwd !== undefined && cached.workspace !== cwd) {
            const marker = markerFor(id, dir, cached.dirName)
            if (marker && marker.token === cached.token) {
              try {
                const updated = updateWorkspace(dir, marker, cwd)
                cache.set(id, { dirName: cached.dirName, token: updated.token, workspace: cwd })
              } catch {
                warnOnce(`workspace-update:${id}`, `failed to update workspace marker for session ${id}`)
              }
            }
          }
          return { path: dir }
        }
      } catch {
        // vanished: fall through to cold resolution
      }
      cache.delete(id)
    }
    // Try hash names from the default length upward. A name occupied by a
    // foreign entry (another session, a stray file, a corrupt marker) is
    // skipped, never shared or overwritten.
    for (const length of HASH_LENGTHS) {
      const dirName = hashDirName(id, length)
      const dir = path.join(root, dirName)
      let stat
      try {
        stat = lstatSync(dir)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOENT') {
          warnOnce(`lstat:${id}`, `cannot stat scratch directory for session ${id}: ${String(error)}`)
          return { reason: 'io-error' }
        }
        stat = undefined
      }
      if (stat === undefined) {
        try {
          // Non-recursive on purpose: a vanished root must fail closed here,
          // not be silently recreated without its marker.
          mkdirSync(dir, { mode: 0o700 })
          chmodSync(dir, 0o700)
          const marker: OwnerMarker = {
            kind: 'dsh-scratch-space-owner',
            version: MARKER_VERSION,
            sessionId: id,
            dirName,
            createdAt: Date.now(),
            token: randomUUID(),
          }
          if (session.header.origin === 'subagent' && session.header.parentSession) {
            marker.parentSession = String(session.header.parentSession)
          }
          if (cwd !== undefined) marker.workspace = cwd
          writeMarkerJson(path.join(dir, OWNER_MARKER_NAME), marker)
          cache.set(id, { dirName, token: marker.token, workspace: cwd })
          if (length !== HASH_LENGTHS[0]) {
            info(`scratch directory for session ${id} uses extended hash length ${length} (shorter name occupied)`)
          }
          return { path: dir }
        } catch (error) {
          warnOnce(`create:${id}`, `failed to create scratch directory for session ${id}: ${String(error)}`)
          return { reason: 'create-failed' }
        }
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue
      const marker = markerFor(id, dir, dirName)
      if (!marker) continue
      let current = marker
      if (cwd !== undefined && marker.workspace !== cwd) {
        try {
          current = updateWorkspace(dir, marker, cwd)
        } catch {
          warnOnce(`workspace-update:${id}`, `failed to update workspace marker for session ${id}`)
        }
      }
      cache.set(id, { dirName, token: current.token, workspace: current.workspace })
      return { path: dir }
    }
    warnOnce(`collision:${id}`, `every hash name for session ${id} is occupied by a foreign entry; refusing to share`)
    return { reason: 'dir-collision' }
  }

  return { root, ensure, pathFor }
}
