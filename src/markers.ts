/**
 * Root and owner markers: the on-disk identity documents the cleaner verifies
 * before it touches anything. Both are plain JSON files written with mode
 * 0600. Parsing is strict about the fields the safety checks rely on and
 * tolerates unknown extra fields so a newer writer does not break this reader.
 * @module
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { isHashDirNameFor, legacySessionDirName } from './paths.js'

/** File name of the root marker, kept at the scratch root. */
export const ROOT_MARKER_NAME = '.dsh-scratch-space-root.json'
/** File name of the owner marker, kept inside each session directory. */
export const OWNER_MARKER_NAME = '.dsh-scratch-space-owner.json'
/** Marker layout version understood by this release. */
export const MARKER_VERSION = 1

/** Identity document of one scratch root. */
export interface RootMarker {
  kind: 'dsh-scratch-space-root'
  version: number
  /** Unix epoch milliseconds when the root was initialized. */
  createdAt: number
  /** Random identity token; a replaced root carries a different token. */
  token: string
  /** Pid of the process that currently owns cleanup of this root. */
  pid: number
  /** Linux /proc start-time of the owner pid, or null when unavailable. */
  pidStartTime: string | null
  /** Profile label the root was created for. */
  profile: string
}

/** Ownership document of one session directory. */
export interface OwnerMarker {
  kind: 'dsh-scratch-space-owner'
  version: number
  /** Raw session id (audit trail; the directory name is a hash prefix of it). */
  sessionId: string
  /** Directory name this marker must live in. */
  dirName: string
  createdAt: number
  /** Random identity token; re-verified immediately before deletion. */
  token: string
  /** Direct parent session id for subagent children, when any. */
  parentSession?: string
  /** Most recent workspace (session cwd) observed for this session. */
  workspace?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isToken(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
}

function isEpoch(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/**
 * Validate an untrusted parsed JSON value as a root marker.
 * @param raw - parsed JSON, however malformed.
 * @returns the marker, or undefined when any safety-relevant field is invalid.
 */
export function parseRootMarker(raw: unknown): RootMarker | undefined {
  if (!isRecord(raw)) return undefined
  if (raw.kind !== 'dsh-scratch-space-root' || raw.version !== MARKER_VERSION) return undefined
  if (!isEpoch(raw.createdAt) || !isToken(raw.token)) return undefined
  if (typeof raw.pid !== 'number' || !Number.isInteger(raw.pid) || raw.pid <= 0) return undefined
  if (raw.pidStartTime !== null && typeof raw.pidStartTime !== 'string') return undefined
  if (typeof raw.profile !== 'string') return undefined
  return {
    kind: 'dsh-scratch-space-root',
    version: MARKER_VERSION,
    createdAt: raw.createdAt,
    token: raw.token,
    pid: raw.pid,
    pidStartTime: raw.pidStartTime,
    profile: raw.profile,
  }
}

/**
 * Validate an untrusted parsed JSON value as an owner marker.
 * @param raw - parsed JSON, however malformed.
 * @returns the marker, or undefined when any safety-relevant field is invalid.
 */
export function parseOwnerMarker(raw: unknown): OwnerMarker | undefined {
  if (!isRecord(raw)) return undefined
  if (raw.kind !== 'dsh-scratch-space-owner' || raw.version !== MARKER_VERSION) return undefined
  if (typeof raw.sessionId !== 'string' || raw.sessionId.length === 0 || raw.sessionId.length > 512) return undefined
  if (typeof raw.dirName !== 'string') return undefined
  // Accept any supported hash prefix (collision-extended names) or a legacy
  // v0.1 name; the cleaner additionally checks the name against the directory.
  if (!isHashDirNameFor(raw.sessionId, raw.dirName) && legacySessionDirName(raw.sessionId) !== raw.dirName) return undefined
  if (!isEpoch(raw.createdAt) || !isToken(raw.token)) return undefined
  if (raw.parentSession !== undefined && (typeof raw.parentSession !== 'string' || raw.parentSession.length === 0)) return undefined
  if (raw.workspace !== undefined && typeof raw.workspace !== 'string') return undefined
  const marker: OwnerMarker = {
    kind: 'dsh-scratch-space-owner',
    version: MARKER_VERSION,
    sessionId: raw.sessionId,
    dirName: raw.dirName,
    createdAt: raw.createdAt,
    token: raw.token,
  }
  if (raw.parentSession !== undefined) marker.parentSession = raw.parentSession
  if (raw.workspace !== undefined) marker.workspace = raw.workspace
  return marker
}

/**
 * Read and parse one marker file without throwing.
 * @param file - absolute marker path.
 * @returns the parsed JSON value, or undefined on any read/parse failure.
 */
export function readMarkerJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * Write one marker file atomically enough for a single-process owner: a
 * private-mode temp file in the same directory, then rename over the target.
 * @param file - absolute marker path.
 * @param data - marker document to serialize.
 */
export function writeMarkerJson(file: string, data: RootMarker | OwnerMarker): void {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
  try {
    renameSync(tmp, file)
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* best effort */ }
    throw error
  }
}

import { renameSync, rmSync } from 'node:fs'
