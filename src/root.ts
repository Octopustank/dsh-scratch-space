/**
 * Scratch root lifecycle: initialization, ownership verification, and the
 * fail-closed state machine the cleaner consults before every sweep. The root
 * is never deleted by this plugin; only its verified session children are.
 * @module
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { MARKER_VERSION, ROOT_MARKER_NAME, parseRootMarker, readMarkerJson, writeMarkerJson, type RootMarker } from './markers.js'

/** Cleanup availability of the scratch root. */
export type RootState = 'ready' | 'report-only' | 'disabled'

/** Root verification outcome consumed by the cleaner and the status tool. */
export interface RootStatus {
  state: RootState
  /** Machine-readable reason when not ready. */
  reason?: string
  /** Root marker token this plugin instance owns, when known. */
  token?: string
}

/** Injectable process-liveness probe (Linux /proc by default). */
export type PidAlive = (pid: number, startTime: string | null) => boolean

/**
 * Read a Linux process start time (field 22 of /proc/<pid>/stat) so pid reuse
 * cannot impersonate the root owner. Returns null when unavailable.
 * @param pid - process id to inspect.
 * @returns the start-time field, or null when the process or field is absent.
 */
export function procStartTime(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const afterComm = stat.slice(stat.lastIndexOf(')') + 2)
    // Fields after comm: state is field 3; starttime is field 22 → index 19.
    const fields = afterComm.split(' ')
    return fields[19] ?? null
  } catch {
    return null
  }
}

/**
 * Default liveness probe: a pid is alive when it exists and, when a start time
 * was recorded, still has the same start time. Unreadable-but-existing counts
 * as alive (conservative: never steal cleanup from a live owner).
 * @param pid - recorded owner pid.
 * @param startTime - recorded /proc start time, or null.
 * @returns whether the recorded owner should be treated as alive.
 */
export const defaultPidAlive: PidAlive = (pid, startTime) => {
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    return true
  }
  if (startTime !== null) {
    const current = procStartTime(pid)
    if (current !== null && current !== startTime) return false
  }
  return true
}

/**
 * Verify the root without modifying it.
 * @param root - absolute root path.
 * @param expectedToken - token this plugin instance owns; undefined before initialization.
 * @param uid - current effective user id (undefined on platforms without getuid).
 * @param pidAlive - liveness probe for the recorded owner.
 * @returns the root status; every unsafe condition is reported, never repaired here.
 */
export function inspectRoot(root: string, expectedToken: string | undefined, uid: number | undefined, pidAlive: PidAlive = defaultPidAlive): RootStatus {
  let stat
  try {
    stat = lstatSync(root)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { state: 'disabled', reason: 'missing' }
    return { state: 'disabled', reason: 'io-error' }
  }
  if (stat.isSymbolicLink()) return { state: 'disabled', reason: 'symlink' }
  if (!stat.isDirectory()) return { state: 'disabled', reason: 'not-directory' }
  if (uid !== undefined && stat.uid !== uid) return { state: 'disabled', reason: 'foreign-owner' }
  // Posix permission bits are meaningless on Windows (no getuid → uid undefined);
  // skip the mode check there, mirroring dsh-spill-local. Safety on such platforms
  // rests on user-profile isolation plus the unchanged per-delete identity guards.
  if (uid !== undefined && (stat.mode & 0o077) !== 0) return { state: 'disabled', reason: 'unsafe-permissions' }
  const marker = parseRootMarker(readMarkerJson(path.join(root, ROOT_MARKER_NAME)))
  if (!marker) {
    let empty = false
    try { empty = readdirSync(root).length === 0 } catch { return { state: 'disabled', reason: 'io-error' } }
    return empty ? { state: 'disabled', reason: 'needs-init' } : { state: 'disabled', reason: 'missing-marker' }
  }
  if (expectedToken !== undefined && marker.token !== expectedToken) {
    return { state: 'disabled', reason: 'root-replaced', token: marker.token }
  }
  if (marker.pid !== process.pid && pidAlive(marker.pid, marker.pidStartTime)) {
    return { state: 'report-only', reason: 'another-process', token: marker.token }
  }
  return { state: 'ready', token: marker.token }
}

/**
 * Create the root and its marker when missing, or initialize an empty
 * marker-less root. Tightens permissions to 0700 only on directories this
 * call creates or initializes; an existing marked root is never chmod-ed.
 * @param root - absolute root path.
 * @param profileLabel - profile label recorded in the marker.
 * @returns the root marker now owning the root.
 * @throws when the root exists in an unsafe state or creation fails.
 */
export function initRoot(root: string, profileLabel: string): RootMarker {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  const status = inspectRoot(root, undefined, uid)
  if (status.state === 'disabled' && !['missing', 'needs-init'].includes(status.reason ?? '')) {
    // An empty, owned, marker-less directory may be initialized even when its
    // permissions are wide: initialization tightens them to 0700. A marked or
    // non-empty root in an unsafe state is never repaired here.
    let initializable = false
    if (status.reason === 'unsafe-permissions') {
      try {
        const stat = lstatSync(root)
        const marker = parseRootMarker(readMarkerJson(path.join(root, ROOT_MARKER_NAME)))
        initializable = stat.isDirectory() && !stat.isSymbolicLink()
          && (uid === undefined || stat.uid === uid)
          && marker === undefined
          && readdirSync(root).length === 0
      } catch {
        initializable = false
      }
    }
    if (!initializable) {
      throw new Error(`scratch root unsafe: ${status.reason}`)
    }
  }
  if (status.state === 'report-only') {
    throw new Error('scratch root owned by another live process')
  }
  const existed = existsSync(root)
  if (!existed) {
    mkdirSync(root, { recursive: true })
  }
  chmodSync(root, 0o700)
  const existing = parseRootMarker(readMarkerJson(path.join(root, ROOT_MARKER_NAME)))
  const marker: RootMarker = existing ?? {
    kind: 'dsh-scratch-space-root',
    version: MARKER_VERSION,
    createdAt: Date.now(),
    token: randomUUID(),
    pid: process.pid,
    pidStartTime: procStartTime(process.pid),
    profile: profileLabel,
  }
  // Adopt or take over: keep token/createdAt, record the current owner.
  marker.pid = process.pid
  marker.pidStartTime = procStartTime(process.pid)
  marker.profile = profileLabel
  writeMarkerJson(path.join(root, ROOT_MARKER_NAME), marker)
  return marker
}

/**
 * Re-assert ownership of a valid root whose recorded owner died: keep the
 * token and creation time, record this process as the new owner.
 * @param root - absolute root path with a valid marker.
 * @param marker - the current valid marker.
 * @param profileLabel - profile label recorded in the marker.
 * @returns the updated marker.
 */
export function takeOverRoot(root: string, marker: RootMarker, profileLabel: string): RootMarker {
  const updated: RootMarker = { ...marker, pid: process.pid, pidStartTime: procStartTime(process.pid), profile: profileLabel }
  writeMarkerJson(path.join(root, ROOT_MARKER_NAME), updated)
  return updated
}
