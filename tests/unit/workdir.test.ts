import { describe, expect, it } from 'vitest'
import { chmodSync, existsSync, lstatSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeTempDir, removeTempDir, fakeSession } from '../helpers/temp.js'
import { OWNER_MARKER_NAME, parseOwnerMarker, readMarkerJson, writeMarkerJson, type OwnerMarker } from '../../src/markers.js'
import { initRoot, type RootStatus } from '../../src/root.js'
import { createWorkdirManager } from '../../src/workdir.js'
import { HASH_LENGTHS, hashDirName, sessionDirName } from '../../src/paths.js'

function setup(rootState: RootStatus = { state: 'ready', token: 't' }) {
  const base = makeTempDir()
  const root = join(base, 'scratch')
  initRoot(root, 'test')
  const warnings: string[] = []
  const manager = createWorkdirManager({
    root,
    getRootStatus: () => rootState,
    warn: m => warnings.push(m),
    info: () => {},
  })
  return { base, root, manager, warnings, cleanup: () => removeTempDir(base) }
}

function foreignMarker(dir: string, dirName: string, sessionId: string): void {
  mkdirSync(dir, { mode: 0o700 })
  const marker: OwnerMarker = { kind: 'dsh-scratch-space-owner', version: 1, sessionId, dirName, createdAt: Date.now(), token: 'tok-foreign' }
  writeMarkerJson(join(dir, OWNER_MARKER_NAME), marker)
}

describe('createWorkdirManager.ensure', () => {
  it('creates a private hash-named directory with a valid owner marker', () => {
    const { root, manager, cleanup } = setup()
    try {
      const session = fakeSession('s-1', { cwd: '/workspace' })
      const dir = join(root, sessionDirName('s-1'))
      expect(manager.ensure(session)).toEqual({ path: dir })
      expect(lstatSync(dir).mode & 0o777).toBe(0o700)
      const marker = parseOwnerMarker(readMarkerJson(join(dir, OWNER_MARKER_NAME)))
      expect(marker?.sessionId).toBe('s-1')
      expect(marker?.dirName).toBe(sessionDirName('s-1'))
      expect(marker?.workspace).toBe('/workspace')
      expect(marker?.token.length).toBeGreaterThan(0)
    } finally {
      cleanup()
    }
  })
  it('records parentSession for subagent children only', () => {
    const { root, manager, cleanup } = setup()
    try {
      manager.ensure(fakeSession('child', { origin: 'subagent', parentSession: 'parent' as never }))
      const childMarker = parseOwnerMarker(readMarkerJson(join(root, sessionDirName('child'), OWNER_MARKER_NAME)))
      expect(childMarker?.parentSession).toBe('parent')
      manager.ensure(fakeSession('forked', { parentSession: 'parent' as never, isSeeded: true }))
      const forkMarker = parseOwnerMarker(readMarkerJson(join(root, sessionDirName('forked'), OWNER_MARKER_NAME)))
      expect(forkMarker?.parentSession).toBeUndefined()
    } finally {
      cleanup()
    }
  })
  it('is idempotent and keeps the existing token', () => {
    const { root, manager, cleanup } = setup()
    try {
      const session = fakeSession('s-1')
      manager.ensure(session)
      const dir = join(root, sessionDirName('s-1'))
      const token = parseOwnerMarker(readMarkerJson(join(dir, OWNER_MARKER_NAME)))!.token
      expect(manager.ensure(session)).toEqual({ path: dir })
      expect(parseOwnerMarker(readMarkerJson(join(dir, OWNER_MARKER_NAME)))!.token).toBe(token)
    } finally {
      cleanup()
    }
  })
  it('recreates an empty directory after cleanup removed it', () => {
    const { root, manager, cleanup } = setup()
    try {
      const session = fakeSession('s-1')
      manager.ensure(session)
      const dir = join(root, sessionDirName('s-1'))
      writeFileSync(join(dir, 'old-probe'), 'x')
      rmSync(dir, { recursive: true })
      expect(manager.ensure(session)).toEqual({ path: dir })
      expect(existsSync(join(dir, 'old-probe'))).toBe(false)
    } finally {
      cleanup()
    }
  })
  it('updates the workspace marker without changing the token', () => {
    const { root, manager, cleanup } = setup()
    try {
      manager.ensure(fakeSession('s-1', { cwd: '/old' }))
      const dir = join(root, sessionDirName('s-1'))
      const before = parseOwnerMarker(readMarkerJson(join(dir, OWNER_MARKER_NAME)))!
      manager.ensure(fakeSession('s-1', { cwd: '/new' }))
      const after = parseOwnerMarker(readMarkerJson(join(dir, OWNER_MARKER_NAME)))!
      expect(after.workspace).toBe('/new')
      expect(after.token).toBe(before.token)
      expect(after.createdAt).toBe(before.createdAt)
    } finally {
      cleanup()
    }
  })
  it('refuses when the root is disabled', () => {
    const { manager, cleanup } = setup({ state: 'disabled', reason: 'symlink' })
    try {
      expect(manager.ensure(fakeSession('s-1'))).toEqual({ reason: 'root-symlink' })
    } finally {
      cleanup()
    }
  })
  it('extends the hash when the default name is owned by another session', () => {
    const { root, manager, cleanup } = setup()
    try {
      const blocked = join(root, sessionDirName('s-1'))
      // A self-consistent marker for another id, sitting in the wrong directory.
      foreignMarker(blocked, sessionDirName('intruder'), 'intruder')
      const result = manager.ensure(fakeSession('s-1'))
      expect(result).toEqual({ path: join(root, hashDirName('s-1', 16)) })
      expect(parseOwnerMarker(readMarkerJson(join(blocked, OWNER_MARKER_NAME)))?.sessionId).toBe('intruder')
    } finally {
      cleanup()
    }
  })
  it('extends past a corrupt or missing marker without touching it', () => {
    const { root, manager, cleanup } = setup()
    try {
      const blocked = join(root, sessionDirName('s-1'))
      mkdirSync(blocked)
      expect(manager.ensure(fakeSession('s-1'))).toEqual({ path: join(root, hashDirName('s-1', 16)) })
      writeFileSync(join(blocked, OWNER_MARKER_NAME), '{corrupt')
      const fresh = createWorkdirManager({ root, getRootStatus: () => ({ state: 'ready', token: 't' }), warn: () => {}, info: () => {} })
      expect(fresh.ensure(fakeSession('s-1'))).toEqual({ path: join(root, hashDirName('s-1', 16)) })
      expect(existsSync(blocked)).toBe(true)
    } finally {
      cleanup()
    }
  })
  it('extends past a symlink occupying the session path', () => {
    const { base, root, manager, cleanup } = setup()
    try {
      const target = join(base, 'elsewhere')
      mkdirSync(target)
      symlinkSync(target, join(root, sessionDirName('s-1')))
      expect(manager.ensure(fakeSession('s-1'))).toEqual({ path: join(root, hashDirName('s-1', 16)) })
      expect(existsSync(target)).toBe(true)
    } finally {
      cleanup()
    }
  })
  it('refuses only when every hash length is occupied by foreign entries', () => {
    const { root, manager, warnings, cleanup } = setup()
    try {
      for (const length of HASH_LENGTHS) {
        mkdirSync(join(root, hashDirName('s-1', length)))
      }
      expect(manager.ensure(fakeSession('s-1'))).toEqual({ reason: 'dir-collision' })
      expect(warnings.join(' ')).toContain('foreign entry')
    } finally {
      cleanup()
    }
  })
  it('reports create-failed when the root is not writable', () => {
    const { root, manager, cleanup } = setup()
    try {
      chmodSync(root, 0o500)
      expect(manager.ensure(fakeSession('s-new'))).toEqual({ reason: 'create-failed' })
      chmodSync(root, 0o700)
    } finally {
      cleanup()
    }
  })
  it('reports io-error when the root cannot be searched', () => {
    const { root, manager, cleanup } = setup()
    try {
      chmodSync(root, 0o000)
      expect(manager.ensure(fakeSession('s-1'))).toEqual({ reason: 'io-error' })
      chmodSync(root, 0o700)
    } finally {
      cleanup()
    }
  })
  it('keeps serving a cached directory whose marker was corrupted externally', () => {
    const { root, manager, cleanup } = setup()
    try {
      const session = fakeSession('s-1', { cwd: '/old' })
      manager.ensure(session)
      const dir = join(root, sessionDirName('s-1'))
      writeFileSync(join(dir, OWNER_MARKER_NAME), '{corrupt')
      expect(manager.ensure(fakeSession('s-1', { cwd: '/new' }))).toEqual({ path: dir })
    } finally {
      cleanup()
    }
  })
  it('survives a workspace-marker update failure on a cold cache', () => {
    const { root, manager, warnings, cleanup } = setup()
    try {
      const dirName = sessionDirName('s-1')
      const dir = join(root, dirName)
      mkdirSync(dir, { mode: 0o700 })
      const marker: OwnerMarker = { kind: 'dsh-scratch-space-owner', version: 1, sessionId: 's-1', dirName, createdAt: Date.now(), token: 'tok', workspace: '/old' }
      writeMarkerJson(join(dir, OWNER_MARKER_NAME), marker)
      chmodSync(dir, 0o500)
      expect(manager.ensure(fakeSession('s-1', { cwd: '/new' }))).toEqual({ path: dir })
      expect(warnings.join(' ')).toContain('workspace marker')
      chmodSync(dir, 0o700)
      expect(parseOwnerMarker(readMarkerJson(join(dir, OWNER_MARKER_NAME)))?.workspace).toBe('/old')
    } finally {
      cleanup()
    }
  })
  it('survives a workspace-marker update failure on a read-only directory', () => {
    const { root, manager, warnings, cleanup } = setup()
    try {
      manager.ensure(fakeSession('s-1', { cwd: '/old' }))
      const dir = join(root, sessionDirName('s-1'))
      chmodSync(dir, 0o500)
      expect(manager.ensure(fakeSession('s-1', { cwd: '/new' }))).toEqual({ path: dir })
      expect(warnings.join(' ')).toContain('workspace marker')
      chmodSync(dir, 0o700)
    } finally {
      cleanup()
    }
  })
  it('pathFor is deterministic and creates nothing', () => {
    const { root, manager, cleanup } = setup()
    try {
      expect(manager.pathFor('p-1')).toBe(join(root, sessionDirName('p-1')))
      expect(existsSync(join(root, sessionDirName('p-1')))).toBe(false)
    } finally {
      cleanup()
    }
  })
  it('pathFor honors an on-disk collision-extended name', () => {
    const { root, manager, cleanup } = setup()
    try {
      const dirName = hashDirName('p-1', 16)
      foreignMarker(join(root, dirName), dirName, 'p-1')
      expect(manager.pathFor('p-1')).toBe(join(root, dirName))
    } finally {
      cleanup()
    }
  })
})
