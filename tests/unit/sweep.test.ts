import { describe, expect, it } from 'vitest'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { makeTempDir, removeTempDir } from '../helpers/temp.js'
import { OWNER_MARKER_NAME, ROOT_MARKER_NAME, writeMarkerJson, type OwnerMarker } from '../../src/markers.js'
import { makeSessionDir } from '../helpers/scratch.js'
import { sessionDirName, legacySessionDirName } from '../../src/paths.js'
import { initRoot } from '../../src/root.js'
import { runSweep, scanSubtree, DEFAULT_SWEEP_BUDGETS, type SweepDeps } from '../../src/sweep.js'

function makeDeps(root: string, token: string, overrides: Partial<SweepDeps> = {}): SweepDeps {
  return {
    root, rootToken: token, idleHours: 24, dryRun: true,
    liveSessionIds: new Set(), protectedParentIds: new Set(), terminalActiveIds: new Set(),
    isDisposed: () => false, isLiveSessionNow: () => false,
    ...overrides,
  }
}

function setup() {
  const base = makeTempDir()
  const root = join(base, 'scratch')
  const marker = initRoot(root, 'test')
  return { base, root, token: marker.token, cleanup: () => removeTempDir(base) }
}

describe('runSweep candidates and dry-run', () => {
  it('lists idle directories without deleting under dry-run', async () => {
    const { root, token, cleanup } = setup()
    try {
      const dir = makeSessionDir(root, 'old-1')
      const result = await runSweep(makeDeps(root, token))
      expect(result.scanned).toBe(1)
      expect(result.candidates).toHaveLength(1)
      expect(result.candidates[0]!.sessionId).toBe('old-1')
      expect(result.candidates[0]!.idleHours).toBeGreaterThanOrEqual(47)
      expect(result.candidates[0]!.bytes).toBeGreaterThan(0)
      expect(result.deleted).toHaveLength(0)
      expect(existsSync(dir)).toBe(true)
    } finally {
      cleanup()
    }
  })
  it('deletes verified idle directories when dry-run is off', async () => {
    const { root, token, cleanup } = setup()
    try {
      const old = makeSessionDir(root, 'old-1')
      const recent = makeSessionDir(root, 'recent-1', { ageHours: 1 })
      const result = await runSweep(makeDeps(root, token, { dryRun: false }))
      expect(result.deleted).toEqual([sessionDirName('old-1')])
      expect(existsSync(old)).toBe(false)
      expect(existsSync(recent)).toBe(true)
      expect(result.skipped['recent']).toBe(1)
    } finally {
      cleanup()
    }
  })
  it('keeps directories whose newest write is deep in the subtree', async () => {
    const { root, token, cleanup } = setup()
    try {
      const dir = makeSessionDir(root, 'old-top', { ageHours: 48 })
      const sub = join(dir, 'sub')
      mkdirSync(sub)
      writeFileSync(join(sub, 'fresh.txt'), 'fresh')
      const result = await runSweep(makeDeps(root, token, { dryRun: false }))
      expect(result.deleted).toHaveLength(0)
      expect(result.skipped['recent']).toBe(1)
    } finally {
      cleanup()
    }
  })
  it('treats future mtimes as recent activity', async () => {
    const { root, token, cleanup } = setup()
    try {
      makeSessionDir(root, 'future-1', { future: true })
      const result = await runSweep(makeDeps(root, token, { dryRun: false }))
      expect(result.deleted).toHaveLength(0)
      expect(result.skipped['recent']).toBe(1)
    } finally {
      cleanup()
    }
  })
})

describe('runSweep protection checks', () => {
  it('skips live sessions, active children, and terminal-active sessions', async () => {
    const { root, token, cleanup } = setup()
    try {
      makeSessionDir(root, 'live-1')
      makeSessionDir(root, 'parent-1')
      makeSessionDir(root, 'term-1')
      const result = await runSweep(makeDeps(root, token, {
        dryRun: false,
        liveSessionIds: new Set(['live-1']),
        protectedParentIds: new Set(['parent-1']),
        terminalActiveIds: new Set(['term-1']),
      }))
      expect(result.deleted).toHaveLength(0)
      expect(result.skipped['live']).toBe(1)
      expect(result.skipped['active-child']).toBe(1)
      expect(result.skipped['terminal']).toBe(1)
    } finally {
      cleanup()
    }
  })
  it('honors .keep and KEEP files', async () => {
    const { root, token, cleanup } = setup()
    try {
      makeSessionDir(root, 'keep-dot', { keep: 'dot' })
      makeSessionDir(root, 'keep-upper', { keep: 'upper' })
      const result = await runSweep(makeDeps(root, token, { dryRun: false }))
      expect(result.deleted).toHaveLength(0)
      expect(result.skipped['keep']).toBe(2)
    } finally {
      cleanup()
    }
  })
  it('never touches corrupt markers, foreign names, files, or symlinks', async () => {
    const { base, root, token, cleanup } = setup()
    try {
      const corrupt = makeSessionDir(root, 'corrupt-1', { corruptMarker: true })
      mkdirSync(join(root, 'session-mismatch'))
      const mismatchMarker: OwnerMarker = {
        kind: 'dsh-scratch-space-owner', version: 1, sessionId: 'other-id',
        dirName: sessionDirName('other-id'), createdAt: Date.now(), token: randomUUID(),
      }
      writeMarkerJson(join(root, 'session-mismatch', OWNER_MARKER_NAME), mismatchMarker)
      mkdirSync(join(root, 'not-a-session'))
      writeFileSync(join(root, 'stray-file'), 'x')
      const target = join(base, 'elsewhere')
      mkdirSync(target)
      symlinkSync(target, join(root, 'session-link'))
      const result = await runSweep(makeDeps(root, token, { dryRun: false }))
      expect(result.deleted).toHaveLength(0)
      // corrupt marker + mismatched marker; the symlinked entry is not a
      // directory dirent and is ignored without a counter.
      expect(result.skipped['marker']).toBe(2)
      expect(result.skipped['name']).toBe(1)
      expect(existsSync(corrupt)).toBe(true)
      expect(existsSync(join(root, 'not-a-session'))).toBe(true)
      expect(existsSync(join(root, 'stray-file'))).toBe(true)
    } finally {
      cleanup()
    }
  })
})

describe('runSweep pre-delete re-verification', () => {
  it('refuses a directory replaced between enumeration and deletion', async () => {
    const { root, token, cleanup } = setup()
    try {
      const dir = makeSessionDir(root, 'swap-1')
      const result = await runSweep(makeDeps(root, token, {
        dryRun: false,
        beforeDelete: (d) => {
          rmSync(d, { recursive: true })
          mkdirSync(d)
          writeFileSync(join(d, 'intruder'), 'x')
        },
      }))
      expect(result.deleted).toHaveLength(0)
      expect(result.skipped['recheck']).toBe(1)
      expect(existsSync(join(dir, 'intruder'))).toBe(true)
    } finally {
      cleanup()
    }
  })
  it('refuses when the session became live or a keep file appeared', async () => {
    const { root, token, cleanup } = setup()
    try {
      makeSessionDir(root, 'revived-1')
      makeSessionDir(root, 'kept-late')
      const result = await runSweep(makeDeps(root, token, {
        dryRun: false,
        isLiveSessionNow: id => id === 'revived-1',
        beforeDelete: (d) => {
          if (d.endsWith(sessionDirName('kept-late'))) writeFileSync(join(d, '.keep'), '')
        },
      }))
      expect(result.deleted).toHaveLength(0)
      expect(result.skipped['recheck']).toBe(2)
    } finally {
      cleanup()
    }
  })
  it('refuses when the root marker token changed mid-sweep', async () => {
    const { root, token, cleanup } = setup()
    try {
      makeSessionDir(root, 'old-1')
      const result = await runSweep(makeDeps(root, token, {
        dryRun: false,
        beforeDelete: () => {
          const file = join(root, ROOT_MARKER_NAME)
          const marker = JSON.parse(readFileSync(file, 'utf8'))
          marker.token = 'replaced'
          writeFileSync(file, JSON.stringify(marker))
        },
      }))
      expect(result.deleted).toHaveLength(0)
      expect(result.skipped['recheck']).toBe(1)
    } finally {
      cleanup()
    }
  })
  it('never auto-deletes a directory whose marker a partial failure destroyed', async () => {
    const { root, token, cleanup } = setup()
    try {
      const dir = makeSessionDir(root, 'broken-1')
      const result = await runSweep(makeDeps(root, token, {
        dryRun: false,
        beforeDelete: () => chmodSync(root, 0o500),
      }))
      expect(result.errors).toHaveLength(1)
      chmodSync(root, 0o700)
      // rimraf removed the marker before failing on the root: the directory
      // is unmanaged now and must be left for manual cleanup, forever.
      const past = new Date(Date.now() - 48 * 3_600_000)
      utimesSync(dir, past, past)
      const retry = await runSweep(makeDeps(root, token, { dryRun: false }))
      expect(retry.deleted).toHaveLength(0)
      expect(retry.skipped['marker']).toBe(1)
      expect(existsSync(dir)).toBe(true)
    } finally {
      cleanup()
    }
  })

  it('isolates per-entry deletion failures and keeps sweeping', async () => {
    const { root, token, cleanup } = setup()
    try {
      const dir1 = makeSessionDir(root, 'old-1')
      const dir2 = makeSessionDir(root, 'old-2')
      // Read-only directories fail rimraf without touching children or the
      // owner marker, so a later sweep can complete the deletion.
      const result = await runSweep(makeDeps(root, token, {
        dryRun: false,
        beforeDelete: d => chmodSync(d, 0o500),
      }))
      expect(result.deleted).toHaveLength(0)
      expect(result.errors).toHaveLength(2)
      expect(result.scanned).toBe(2)
      chmodSync(dir1, 0o700)
      chmodSync(dir2, 0o700)
      const retry = await runSweep(makeDeps(root, token, { dryRun: false }))
      expect(retry.deleted).toHaveLength(2)
    } finally {
      cleanup()
    }
  })
})

describe('runSweep root verification and budgets', () => {
  it('stops on a root marker mismatch without scanning', async () => {
    const { root, cleanup } = setup()
    try {
      makeSessionDir(root, 'old-1')
      const result = await runSweep(makeDeps(root, 'wrong-token'))
      expect(result.rootError).toBe('root-marker-mismatch')
      expect(result.scanned).toBe(0)
    } finally {
      cleanup()
    }
  })
  it('stops on a symlinked root', async () => {
    const { base, root, token, cleanup } = setup()
    try {
      const link = join(base, 'link')
      symlinkSync(root, link)
      const result = await runSweep(makeDeps(link, token))
      expect(result.rootError).toBe('root-not-directory')
    } finally {
      cleanup()
    }
  })
  it('defers subtrees that exceed the node budget', async () => {
    const { root, token, cleanup } = setup()
    try {
      makeSessionDir(root, 'big-1')
      const result = await runSweep(makeDeps(root, token, { budgets: { dirNodes: 1 } }))
      expect(result.candidates).toHaveLength(0)
      expect(result.deferred).toBe(1)
    } finally {
      cleanup()
    }
  })
  it('defers directories beyond maxDirs', async () => {
    const { root, token, cleanup } = setup()
    try {
      makeSessionDir(root, 'a-1')
      makeSessionDir(root, 'b-1')
      const result = await runSweep(makeDeps(root, token, { budgets: { maxDirs: 1 } }))
      expect(result.scanned).toBe(1)
      expect(result.deferred).toBe(1)
    } finally {
      cleanup()
    }
  })
  it('defers the remaining entries when the total budget expires', async () => {
    const { root, token, cleanup } = setup()
    try {
      makeSessionDir(root, 'a-1')
      makeSessionDir(root, 'b-1')
      // Negative budget: expired before the first entry, deterministically.
      const result = await runSweep(makeDeps(root, token, { budgets: { totalMs: -1 } }))
      expect(result.deferred).toBeGreaterThanOrEqual(2)
      expect(result.scanned).toBe(0)
    } finally {
      cleanup()
    }
  })
  it('refuses a candidate swapped for a symlink before deletion', async () => {
    const { base, root, token, cleanup } = setup()
    try {
      makeSessionDir(root, 'swap-link')
      const outside = join(base, 'outside')
      mkdirSync(outside)
      const result = await runSweep(makeDeps(root, token, {
        dryRun: false,
        beforeDelete: (d) => {
          rmSync(d, { recursive: true })
          symlinkSync(outside, d)
        },
      }))
      expect(result.deleted).toHaveLength(0)
      expect(result.skipped['recheck']).toBe(1)
      expect(existsSync(outside)).toBe(true)
    } finally {
      cleanup()
    }
  })
  it('marks disposal as aborted', async () => {
    const { root, token, cleanup } = setup()
    try {
      makeSessionDir(root, 'old-1')
      const result = await runSweep(makeDeps(root, token, { isDisposed: () => true }))
      expect(result.aborted).toBe(true)
    } finally {
      cleanup()
    }
  })
})

describe('scanSubtree', () => {
  it('accumulates bytes and newest mtime without following symlinks', async () => {
    const base = makeTempDir()
    try {
      const dir = join(base, 'tree')
      mkdirSync(dir)
      writeFileSync(join(dir, 'a'), '12345')
      const sub = join(dir, 'sub')
      mkdirSync(sub)
      writeFileSync(join(sub, 'b'), '123')
      const outside = join(base, 'outside')
      writeFileSync(outside, 'x'.repeat(1000))
      symlinkSync(outside, join(dir, 'link'))
      const usage = await scanSubtree(dir, DEFAULT_SWEEP_BUDGETS, () => false)
      expect(usage.deferred).toBe(false)
      expect(usage.bytes).toBeLessThan(1000)
      expect(usage.newestMtimeMs).toBeGreaterThan(0)
    } finally {
      removeTempDir(base)
    }
  })
  it('reports deferred for an unreadable directory', async () => {
    const base = makeTempDir()
    try {
      const usage = await scanSubtree(join(base, 'absent'), DEFAULT_SWEEP_BUDGETS, () => false)
      expect(usage.deferred).toBe(true)
    } finally {
      removeTempDir(base)
    }
  })
})

describe('runSweep naming transition', () => {
  it('cleans verified legacy v0.1 directories during transition', async () => {
    const { root, token, cleanup } = setup()
    try {
      const dirName = legacySessionDirName('legacy-1')
      const dir = join(root, dirName)
      mkdirSync(dir, { mode: 0o700 })
      const marker: OwnerMarker = { kind: 'dsh-scratch-space-owner', version: 1, sessionId: 'legacy-1', dirName, createdAt: Date.now(), token: randomUUID() }
      writeMarkerJson(join(dir, OWNER_MARKER_NAME), marker)
      writeFileSync(join(dir, 'probe.txt'), 'x')
      const past = new Date(Date.now() - 48 * 3_600_000)
      utimesSync(join(dir, 'probe.txt'), past, past)
      utimesSync(join(dir, OWNER_MARKER_NAME), past, past)
      utimesSync(dir, past, past)
      const result = await runSweep(makeDeps(root, token, { dryRun: false }))
      expect(result.deleted).toEqual([dirName])
      expect(existsSync(dir)).toBe(false)
    } finally {
      cleanup()
    }
  })
  it('never deletes a hex-shaped stranger without a valid marker', async () => {
    const { root, token, cleanup } = setup()
    try {
      const dir = join(root, 'abcdef123456')
      mkdirSync(dir)
      writeFileSync(join(dir, 'x'), 'x')
      const result = await runSweep(makeDeps(root, token, { dryRun: false }))
      expect(result.deleted).toHaveLength(0)
      expect(result.skipped['marker']).toBe(1)
      expect(existsSync(dir)).toBe(true)
    } finally {
      cleanup()
    }
  })
})