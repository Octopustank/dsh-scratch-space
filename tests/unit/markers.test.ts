import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { makeTempDir, removeTempDir } from '../helpers/temp.js'
import { MARKER_VERSION, OWNER_MARKER_NAME, ROOT_MARKER_NAME, parseOwnerMarker, parseRootMarker, readMarkerJson, writeMarkerJson, type OwnerMarker, type RootMarker } from '../../src/markers.js'
import { sessionDirName } from '../../src/paths.js'

const rootMarker: RootMarker = {
  kind: 'dsh-scratch-space-root', version: MARKER_VERSION, createdAt: 1_700_000_000_000,
  token: 'tok-root', pid: 1234, pidStartTime: '98765', profile: 'web',
}
const ownerMarker: OwnerMarker = {
  kind: 'dsh-scratch-space-owner', version: MARKER_VERSION, sessionId: 's-1',
  dirName: sessionDirName('s-1'), createdAt: 1_700_000_000_000, token: 'tok-owner',
}

describe('parseRootMarker', () => {
  it('accepts a valid marker and tolerates extra fields', () => {
    expect(parseRootMarker({ ...rootMarker, futureField: 1 })).toEqual(rootMarker)
  })
  it('rejects wrong kind, version, and missing safety fields', () => {
    expect(parseRootMarker(undefined)).toBeUndefined()
    expect(parseRootMarker(null)).toBeUndefined()
    expect(parseRootMarker([])).toBeUndefined()
    expect(parseRootMarker({ ...rootMarker, kind: 'other' })).toBeUndefined()
    expect(parseRootMarker({ ...rootMarker, version: 99 })).toBeUndefined()
    expect(parseRootMarker({ ...rootMarker, token: '' })).toBeUndefined()
    expect(parseRootMarker({ ...rootMarker, createdAt: -1 })).toBeUndefined()
    expect(parseRootMarker({ ...rootMarker, createdAt: Number.NaN })).toBeUndefined()
    expect(parseRootMarker({ ...rootMarker, pid: 0 })).toBeUndefined()
    expect(parseRootMarker({ ...rootMarker, pid: 1.5 })).toBeUndefined()
    expect(parseRootMarker({ ...rootMarker, pidStartTime: 42 })).toBeUndefined()
    expect(parseRootMarker({ ...rootMarker, profile: undefined })).toBeUndefined()
  })
  it('accepts null pidStartTime', () => {
    expect(parseRootMarker({ ...rootMarker, pidStartTime: null })?.pidStartTime).toBeNull()
  })
})

describe('parseOwnerMarker', () => {
  it('accepts a valid marker with optional fields', () => {
    expect(parseOwnerMarker({ ...ownerMarker, parentSession: 'p-1', workspace: '/w' })).toEqual({ ...ownerMarker, parentSession: 'p-1', workspace: '/w' })
  })
  it('rejects inconsistent dirName/sessionId pairs', () => {
    expect(parseOwnerMarker({ ...ownerMarker, dirName: 'session-other' })).toBeUndefined()
    expect(parseOwnerMarker({ ...ownerMarker, sessionId: 'a/b', dirName: 'session-a_b' })).toBeDefined()
    expect(parseOwnerMarker({ ...ownerMarker, sessionId: 'a/b' })).toBeUndefined()
  })
  it('rejects malformed fields', () => {
    expect(parseOwnerMarker({ ...ownerMarker, sessionId: '' })).toBeUndefined()
    expect(parseOwnerMarker({ ...ownerMarker, sessionId: 'x'.repeat(513) })).toBeUndefined()
    expect(parseOwnerMarker({ ...ownerMarker, dirName: '../escape' })).toBeUndefined()
    expect(parseOwnerMarker({ ...ownerMarker, token: 123 })).toBeUndefined()
    expect(parseOwnerMarker({ ...ownerMarker, parentSession: '' })).toBeUndefined()
    expect(parseOwnerMarker({ ...ownerMarker, workspace: 5 })).toBeUndefined()
    expect(parseOwnerMarker({ ...ownerMarker, version: 2 })).toBeUndefined()
  })
})

describe('marker file IO', () => {
  it('round-trips through a private-mode file and survives corrupt JSON', () => {
    const dir = makeTempDir()
    try {
      const file = join(dir, ROOT_MARKER_NAME)
      writeMarkerJson(file, rootMarker)
      expect(statSync(file).mode & 0o777).toBe(0o600)
      expect(parseRootMarker(readMarkerJson(file))).toEqual(rootMarker)
      const ownerFile = join(dir, OWNER_MARKER_NAME)
      writeMarkerJson(ownerFile, ownerMarker)
      expect(parseOwnerMarker(readMarkerJson(ownerFile))).toEqual(ownerMarker)
      expect(readMarkerJson(join(dir, 'absent.json'))).toBeUndefined()
    } finally {
      removeTempDir(dir)
    }
  })
  it('cleans the temp file and rethrows when rename fails', () => {
    const dir = makeTempDir()
    try {
      // Renaming a file onto an existing directory fails; the temp file must
      // not leak and the error must propagate.
      const target = join(dir, 'target-dir')
      mkdirSync(target)
      expect(() => writeMarkerJson(target, rootMarker)).toThrow()
      expect(readdirSync(dir).filter(n => n.includes('.tmp-'))).toHaveLength(0)
    } finally {
      removeTempDir(dir)
    }
  })

  it('readMarkerJson returns undefined for invalid JSON', () => {
    const dir = makeTempDir()
    try {
      const file = join(dir, 'bad.json')
      writeFileSync(file, '{not json')
      expect(readMarkerJson(file)).toBeUndefined()
    } finally {
      removeTempDir(dir)
    }
  })
})
