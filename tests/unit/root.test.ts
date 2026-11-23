import { describe, expect, it } from 'vitest'
import { chmodSync, mkdirSync, symlinkSync, writeFileSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { makeTempDir, removeTempDir } from '../helpers/temp.js'
import { ROOT_MARKER_NAME, parseRootMarker, readMarkerJson } from '../../src/markers.js'
import { defaultPidAlive, initRoot, inspectRoot, procStartTime, takeOverRoot } from '../../src/root.js'

const uid = typeof process.getuid === 'function' ? process.getuid() : undefined

describe('initRoot', () => {
  it('creates a private root with a valid marker', () => {
    const base = makeTempDir()
    const root = join(base, 'scratch')
    try {
      const marker = initRoot(root, 'test')
      expect(lstatSync(root).mode & 0o777).toBe(0o700)
      expect(marker.pid).toBe(process.pid)
      expect(marker.profile).toBe('test')
      expect(marker.token.length).toBeGreaterThan(0)
      expect(parseRootMarker(readMarkerJson(join(root, ROOT_MARKER_NAME)))).toEqual(marker)
    } finally {
      removeTempDir(base)
    }
  })
  it('initializes an empty marker-less root and tightens permissions', () => {
    const root = makeTempDir()
    try {
      chmodSync(root, 0o755)
      const marker = initRoot(root, 'test')
      expect(lstatSync(root).mode & 0o777).toBe(0o700)
      expect(marker.token.length).toBeGreaterThan(0)
    } finally {
      removeTempDir(root)
    }
  })
  it('refuses a non-empty marker-less root', () => {
    const root = makeTempDir()
    try {
      writeFileSync(join(root, 'user-file'), 'keep me')
      expect(() => initRoot(root, 'test')).toThrow(/missing-marker/)
    } finally {
      removeTempDir(root)
    }
  })
  it('refuses a symlinked root', () => {
    const base = makeTempDir()
    try {
      const real = join(base, 'real')
      mkdirSync(real)
      const link = join(base, 'link')
      symlinkSync(real, link)
      expect(() => initRoot(link, 'test')).toThrow(/symlink/)
    } finally {
      removeTempDir(base)
    }
  })
  it('refuses a root owned by another live process', () => {
    const root = makeTempDir()
    try {
      initRoot(root, 'test')
      // Pid 1 always exists; signal 0 to it succeeds or reports EPERM, both
      // of which the default probe conservatively treats as alive.
      const marker = parseRootMarker(readMarkerJson(join(root, ROOT_MARKER_NAME)))!
      writeFileSync(join(root, ROOT_MARKER_NAME), JSON.stringify({ ...marker, pid: 1, pidStartTime: null }))
      expect(() => initRoot(root, 'test')).toThrow(/another live process/)
    } finally {
      removeTempDir(root)
    }
  })
})

describe('inspectRoot', () => {
  it('reports ready for a healthy owned root', () => {
    const root = makeTempDir()
    try {
      const marker = initRoot(root, 'test')
      expect(inspectRoot(root, marker.token, uid)).toEqual({ state: 'ready', token: marker.token })
    } finally {
      removeTempDir(root)
    }
  })
  it('reports missing for an absent root', () => {
    const base = makeTempDir()
    try {
      expect(inspectRoot(join(base, 'absent'), undefined, uid)).toEqual({ state: 'disabled', reason: 'missing' })
    } finally {
      removeTempDir(base)
    }
  })
  it('fails closed on wide permissions, foreign owner, symlink, and file roots', () => {
    const root = makeTempDir()
    try {
      const marker = initRoot(root, 'test')
      chmodSync(root, 0o755)
      expect(inspectRoot(root, marker.token, uid).reason).toBe('unsafe-permissions')
      chmodSync(root, 0o700)
      if (uid !== undefined) {
        expect(inspectRoot(root, marker.token, uid + 1).reason).toBe('foreign-owner')
      }
      const base = makeTempDir()
      const file = join(base, 'file')
      writeFileSync(file, 'x')
      expect(inspectRoot(file, undefined, uid).reason).toBe('not-directory')
      const link = join(base, 'link')
      symlinkSync(root, link)
      expect(inspectRoot(link, undefined, uid).reason).toBe('symlink')
      removeTempDir(base)
    } finally {
      removeTempDir(root)
    }
  })
  it('skips posix permission/owner checks when uid is unavailable (Windows-like)', () => {
    const root = makeTempDir()
    try {
      const marker = initRoot(root, 'test')
      chmodSync(root, 0o755)
      // No getuid (Windows): mode/owner checks are skipped, safety rests on
      // user-profile isolation plus the unchanged per-delete identity guards.
      expect(inspectRoot(root, marker.token, undefined)).toEqual({ state: 'ready', token: marker.token })
    } finally {
      removeTempDir(root)
    }
  })
  it('detects a replaced root through the token', () => {
    const root = makeTempDir()
    try {
      initRoot(root, 'test')
      const status = inspectRoot(root, 'some-other-token', uid)
      expect(status.state).toBe('disabled')
      expect(status.reason).toBe('root-replaced')
    } finally {
      removeTempDir(root)
    }
  })
  it('distinguishes live and dead foreign owners', () => {
    const root = makeTempDir()
    try {
      const marker = initRoot(root, 'test')
      const foreign = { ...marker, pid: process.pid + 1, pidStartTime: null }
      writeFileSync(join(root, ROOT_MARKER_NAME), JSON.stringify(foreign))
      expect(inspectRoot(root, marker.token, uid, () => true).state).toBe('report-only')
      expect(inspectRoot(root, marker.token, uid, () => false).state).toBe('ready')
    } finally {
      removeTempDir(root)
    }
  })
  it('reports needs-init for an empty marker-less root and missing-marker otherwise', () => {
    const root = makeTempDir()
    try {
      expect(inspectRoot(root, undefined, uid).reason).toBe('needs-init')
      writeFileSync(join(root, 'x'), 'y')
      expect(inspectRoot(root, undefined, uid).reason).toBe('missing-marker')
    } finally {
      removeTempDir(root)
    }
  })
})

describe('takeOverRoot', () => {
  it('keeps token and createdAt while recording the new owner', () => {
    const root = makeTempDir()
    try {
      const marker = initRoot(root, 'test')
      const stale = { ...marker, pid: 999_999, pidStartTime: null }
      const updated = takeOverRoot(root, stale, 'test')
      expect(updated.token).toBe(marker.token)
      expect(updated.createdAt).toBe(marker.createdAt)
      expect(updated.pid).toBe(process.pid)
    } finally {
      removeTempDir(root)
    }
  })
})

describe('process liveness', () => {
  it('reads this process start time and reports dead pids', () => {
    expect(procStartTime(process.pid)).toMatch(/^\d+$/)
    expect(procStartTime(999_999)).toBeNull()
    expect(defaultPidAlive(process.pid, null)).toBe(true)
    expect(defaultPidAlive(999_999, null)).toBe(false)
  })
  it('treats a reused pid with a different start time as dead', () => {
    const start = procStartTime(process.pid)
    expect(defaultPidAlive(process.pid, start)).toBe(true)
    // Pid 1 is alive but its recorded start time '1' cannot match reality.
    expect(defaultPidAlive(1, '1')).toBe(false)
  })
})
