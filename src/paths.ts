/**
 * Path naming and containment rules for the scratch root.
 *
 * Session directories are direct children of the root named by a short
 * deterministic hash of the session id (12 lowercase hex characters by
 * default, extended on collision). The owner marker is the source of truth
 * for identity; the name shape is only a cheap pre-filter. Legacy
 * `session-<sanitized-id>` directories from v0.1 are still recognized so they
 * age out through the normal idle cleanup.
 * @module
 */
import { createHash } from 'node:crypto'
import path from 'node:path'

/** Directory-name shape every managed session directory must match (hash names, including collision-extended lengths). */
export const SESSION_DIR_PATTERN = /^[0-9a-f]{12,64}$/

/** v0.1 directory-name shape, accepted during transition so old directories still get cleaned. */
export const LEGACY_SESSION_DIR_PATTERN = /^session-[A-Za-z0-9._-]+$/

/** Hash lengths tried in order: the default first, longer prefixes on collision. */
export const HASH_LENGTHS = [12, 16, 24, 32, 64] as const

/** Full lowercase hex SHA-256 digest of a session id. */
function digest(id: string): string {
  return createHash('sha256').update(id).digest('hex')
}

/**
 * Deterministic directory name for one session id: the first 12 hex
 * characters of its SHA-256 digest. Short, opaque, and stable across
 * resume/fork; the full id stays in the owner marker for audit.
 * @param id - raw session id.
 * @returns a 12-character lowercase hex name.
 */
export function sessionDirName(id: string): string {
  return digest(id).slice(0, 12)
}

/**
 * Hash name at a specific length, used when a shorter name is occupied.
 * @param id - raw session id.
 * @param length - number of hex characters to keep.
 * @returns the digest prefix of the requested length.
 */
export function hashDirName(id: string, length: number): string {
  return digest(id).slice(0, length)
}

/**
 * Whether a name is a hash prefix of this session id's digest at a supported
 * length. This is the identity derivation the cleaner verifies against the
 * owner marker.
 * @param id - raw session id from the marker.
 * @param name - directory name to check.
 * @returns true only for a valid-length hex prefix of the id's digest.
 */
export function isHashDirNameFor(id: string, name: string): boolean {
  return SESSION_DIR_PATTERN.test(name) && digest(id).startsWith(name)
}

/**
 * Map a raw session id to its v0.1 filesystem-safe form.
 * @param id - raw session id from the session store.
 * @returns the id with every character outside `[A-Za-z0-9._-]` replaced by `_`.
 */
export function sanitizeSessionId(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, '_')
}

/**
 * v0.1 directory name, kept so transition-era markers still verify and their
 * directories get cleaned.
 * @param id - raw session id.
 * @returns `session-` plus the sanitized id.
 */
export function legacySessionDirName(id: string): string {
  return `session-${sanitizeSessionId(id)}`
}

/**
 * Whether a root child name is plausibly managed (new hash shape or legacy
 * shape). Only a pre-filter: the owner marker decides identity.
 * @param name - directory name to check.
 * @returns true for either managed shape.
 */
export function isManagedDirName(name: string): boolean {
  return SESSION_DIR_PATTERN.test(name) || LEGACY_SESSION_DIR_PATTERN.test(name)
}

/**
 * Whether `child` is `parent` itself or lies underneath it.
 * Both inputs must be absolute, normalized paths; the comparison is textual,
 * so callers canonicalize symlinks first when identity matters.
 * @param parent - containing directory.
 * @param child - candidate path.
 * @returns true when `child` does not escape `parent`.
 */
export function isWithin(parent: string, child: string): boolean {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * Whether `child` is an immediate child of `parent` (not deeper, not equal).
 * @param parent - absolute normalized parent path.
 * @param child - absolute normalized candidate path.
 * @returns true when dirname(child) equals parent exactly.
 */
export function isDirectChild(parent: string, child: string): boolean {
  return path.dirname(child) === parent && path.basename(child) !== '' && child !== parent
}
