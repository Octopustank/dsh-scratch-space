import { describe, expect, it } from 'vitest'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { makeTempDir, removeTempDir } from '../helpers/temp.js'
import { OWNER_MARKER_NAME, ROOT_MARKER_NAME, writeMarkerJson, type OwnerMarker } from '../../src/markers.js'
import { makeSessionDir } from '../helpers/scratch.js'
import { sessionDirName } from '../../src/paths.js'
import { initRoot } from '../../src/root.js'
import { runSweep, QUARANTINE_NAME, LEDGER_NAME, type SweepDeps } from '../../src/sweep.js'

function makeDeps(root: string, token: string, overrides: Partial<SweepDeps> = {}): SweepDeps {
  return {
    root, rootToken: token, idleHours: 24, dryRun: true,
    liveSessionIds: new Set(), protectedParentIds: new Set(), terminalActiveIds: new Set(),
    isDisposed: () => false, isLiveSessionNow: () => false,
    sessionClock: new Map(),
    ...overrides,
  }
}

function setup() {
  const base = makeTempDir()
  const root = join(base, 'scratch')
  const marker = initRoot(root, 'test')
  return { base, root, token: marker.token, cleanup: () => removeTempDir(base) }
}

const hoursAgo = (h: number): number => Date.now() - h * 3_600_000

describe('runSweep candidates and dry-run', () => {
  it('lists orphan candidates by creation time without deleting under dry-run', async () => {
    const { root, token, cleanup } = setup()
    try {
      const dir = makeSessionDir(root, 'old-1')
      const result = await runSweep(makeDeps(root, token))
      expect(result.scanned).toBe(1)
      expect(result.candidates).toHaveLength(1)
      expect(result.candidates[0]!.sessionId).toBe('old-1')
      expect(result.candidates[0]!.clock).toBe('created')
      expect(result.candidates[0]!.idleHours).toBeGreaterThanOrEqual(47)
      expect(result.deleted).toHaveLength(0)
      expect(existsSync(dir)).toBe(true)
      expect(existsSync(join(root, QUARANTINE_NAME))).toBe(false)
    } finally {
      cleanup()
    }
  })
  it('quarantines verified orphans and writes the ledger when dry-run is off', async () => {
    const { root, token, cleanup } = setup()
    try {
      const dir = makeSessionDir(root, 'old-1')
      const result = await runSweep(makeDeps(root, token, { dryRun: false }))
      expect(result.deleted).toEqual([sessionDirName('old-1')])
      expect(existsSync(dir)).toBe(false)
      expect(result.drained).toBeGreaterThanOrEqual(1)
      const ledger = readFileSync(join(root, LEDGER_NAME), 'utf8').trim().split('\n').map(l => JSON.parse(l))
      expect(ledger).toHaveLength(1)
      expect(ledger[0]).toMatchObject({ dirName: sessionDirName('old-1'), sessionId: 'old-1', clock: 'created' })
    } finally {
      cleanup()
    }
  })
  it('uses the persisted session clock when a record exists', async () => {
    const { root, token, cleanup } = setup()
    try {
      makeSessionDir(root, 's-1', { createdHoursAgo: 0 })
      const result = await runSweep(makeDeps(root, token, {
        dryRun: false,
        sessionClock: new Map([['s-1', hoursAgo(48)]]),
      }))
      expect(result.deleted).toEqual([sessionDirName('s-1')])
      expect(result.candidates[0]!.clock).toBe('session')
    } finally {
      cleanup()
    }
  })
  it('a recent session record protects even an old directory', async () => {
    const { root, token, cleanup } = setup()
    try {
      const dir = makeSessionDir(root, 's-1', { createdHoursAgo: 48 })
      const result = await runSweep(makeDeps(root, token, {
        dryRun: false,
        sessionClock: new Map([['s-1', hoursAgo(1)]]),
      }))
      expect(result.deleted).toHaveLength(0)
      expect(result.skipped['recent']).toBe(1)
      expect(existsSync(dir)).toBe(true)
    } finally {
      cleanup()
    }
  })
  it('a recent creation time protects an orphan', async () => {
    const { root, token, cleanup } = setup()
    try {
      makeSessionDir(root, 'young-1', { createdHoursAgo: 1 })
      const result = await runSweep(makeDeps(root, token, { dryRun: false }))
      expect(result.deleted).toHaveLength(0)
      expect(result.skipped['recent']).toBe(1)
    } finally {
      cleanup()
    }
  })
  it('treats future timestamps as recent activity on both clocks', async () => {
    const { root, token, cleanup } = setup()
    try {
      makeSessionDir(root, 'future-session', { createdHoursAgo: 0 })
      makeSessionDir(root, 'future-orphan', { createdHoursAgo: -1 })
      const result = await runSweep(makeDeps(root, token, {
        dryRun: false,
        sessionClock: new Map([['future-session', Date.now() + 3_600_000]]),
      }))
      expect(result.deleted).toHaveLength(0)
      expect(result.skipped['recent']).toBe(2)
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
})

describe('runSweep rename and incremental drain', () => {
  it('a failed rename leaves the directory managed and retryable', async () => {
    const { root, token, cleanup } = setup()
    try {
      const dir = makeSessionDir(root, 'old-1')
      const result = await runSweep(makeDeps(root, token, {
        dryRun: false,
        beforeDelete: () => chmodSync(root, 0o500),
      }))
      expect(result.deleted).toHaveLength(0)
      expect(result.errors).toHaveLength(1)
      chmodSync(root, 0o700)
      expect(existsSync(join(dir, OWNER_MARKER_NAME))).toBe(true)
      const retry = await runSweep(makeDeps(root, token, { dryRun: false }))
      expect(retry.deleted).toEqual([sessionDirName('old-1')])
    } finally {
      cleanup()
    }
  })
  it('read-only directories resist quarantine and clean up once writable', async () => {
    const { root, token, cleanup } = setup()
    try {
      const d1 = makeSessionDir(root, 'ro-1')
      const d2 = makeSessionDir(root, 'ro-2')
      const result = await runSweep(makeDeps(root, token, {
        dryRun: false,
        beforeDelete: d => chmodSync(d, 0o500),
      }))
      expect(result.deleted).toHaveLength(0)
      expect(result.errors).toHaveLength(2)
      expect(existsSync(join(d1, OWNER_MARKER_NAME))).toBe(true)
      chmodSync(d1, 0o700)
      chmodSync(d2, 0o700)
      const retry = await runSweep(makeDeps(root, token, { dryRun: false }))
      expect(retry.deleted).toHaveLength(2)
      expect(retry.drained).toBeGreaterThanOrEqual(4)
      expect(readdirSync(join(root, QUARANTINE_NAME))).toHaveLength(0)
    } finally {
      cleanup()
    }
  })
  it('drain respects its budget and continues on the next sweep', async () => {
    const { root, token, cleanup } = setup()
    try {
      const held = join(root, QUARANTINE_NAME, 'leftover')
      mkdirSync(join(held, 'sub'), { recursive: true })
      writeFileSync(join(held, 'a.txt'), 'a')
      writeFileSync(join(held, 'sub', 'b.txt'), 'b')
      const cut = await runSweep(makeDeps(root, token, { dryRun: false, budgets: { drainMs: -1 } }))
      expect(cut.drained).toBe(0)
      expect(existsSync(join(held, 'sub', 'b.txt'))).toBe(true)
      const full = await runSweep(makeDeps(root, token, { dryRun: false }))
      expect(full.drained).toBeGreaterThanOrEqual(4)
      expect(readdirSync(join(root, QUARANTINE_NAME))).toHaveLength(0)
    } finally {
      cleanup()
    }
  })
  it('unlinks symlinks in quarantine without following them', async () => {
    const { base, root, token, cleanup } = setup()
    try {
      const outside = join(base, 'outside.txt')
      writeFileSync(outside, 'keep me')
      const held = join(root, QUARANTINE_NAME, 'link-holder')
      mkdirSync(held, { recursive: true })
      symlinkSync(outside, join(held, 'link'))
      const result = await runSweep(makeDeps(root, token, { dryRun: false }))
      expect(result.drained).toBeGreaterThanOrEqual(2)
      expect(existsSync(outside)).toBe(true)
      expect(readFileSync(outside, 'utf8')).toBe('keep me')
    } finally {
      cleanup()
    }
  })
  it('reports a ledger write failure without undoing the quarantine', async () => {
    const { root, token, cleanup } = setup()
    try {
      mkdirSync(join(root, LEDGER_NAME))
      makeSessionDir(root, 'old-1')
      const result = await runSweep(makeDeps(root, token, { dryRun: false }))
      expect(result.deleted).toHaveLength(1)
      expect(result.errors.some(e => e.message === 'ledger-append-failed')).toBe(true)
    } finally {
      cleanup()
    }
  })
  it('rotates the ledger past two megabytes', async () => {
    const { root, token, cleanup } = setup()
    try {
      writeFileSync(join(root, LEDGER_NAME), 'x'.repeat(2_100_000))
      makeSessionDir(root, 'old-1')
      await runSweep(makeDeps(root, token, { dryRun: false }))
      expect(existsSync(join(root, LEDGER_NAME + '.prev'))).toBe(true)
      const lines = readFileSync(join(root, LEDGER_NAME), 'utf8').trim().split('\n')
      expect(lines).toHaveLength(1)
    } finally {
      cleanup()
    }
  })
})

describe('runSweep empty directories', () => {
  it('removes an empty recent directory without waiting for idle time', async () => {
    const { root, token, cleanup } = setup()
    try {
      const dir = makeSessionDir(root, 'empty-1', { createdHoursAgo: 0 })
      rmSync(join(dir, 'probe.txt'))
      const result = await runSweep(makeDeps(root, token, { dryRun: false }))
      expect(result.deleted).toEqual([sessionDirName('empty-1')])
      expect(existsSync(dir)).toBe(false)
      const ledger = readFileSync(join(root, LEDGER_NAME), 'utf8').trim().split('\n').map(l => JSON.parse(l))
      expect(ledger[0]).toMatchObject({ sessionId: 'empty-1', reason: 'empty' })
    } finally {
      cleanup()
    }
  })
  it('keeps empty directories that are live or have a keep file', async () => {
    const { root, token, cleanup } = setup()
    try {
      const live = makeSessionDir(root, 'live-empty', { createdHoursAgo: 0 })
      const kept = makeSessionDir(root, 'keep-empty', { createdHoursAgo: 0, keep: 'dot' })
      rmSync(join(live, 'probe.txt'))
      rmSync(join(kept, 'probe.txt'))
      const result = await runSweep(makeDeps(root, token, {
        dryRun: false,
        liveSessionIds: new Set(['live-empty']),
      }))
      expect(result.deleted).toHaveLength(0)
      expect(result.skipped['live']).toBe(1)
      expect(result.skipped['keep']).toBe(1)
      expect(existsSync(live)).toBe(true)
      expect(existsSync(kept)).toBe(true)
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
  it('reports only when the persistence authority is unavailable', async () => {
    const { root, token, cleanup } = setup()
    try {
      const dir = makeSessionDir(root, 'old-1')
      const result = await runSweep(makeDeps(root, token, { dryRun: false, sessionClock: undefined }))
      expect(result.rootError).toBe('persistence-unavailable')
      expect(result.scanned).toBe(0)
      expect(result.deleted).toHaveLength(0)
      expect(existsSync(dir)).toBe(true)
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
      const result = await runSweep(makeDeps(root, token, { budgets: { totalMs: -1 } }))
      expect(result.deferred).toBeGreaterThanOrEqual(2)
      expect(result.scanned).toBe(0)
    } finally {
      cleanup()
    }
  })
  it('aborts when the plugin is disposed mid-sweep', async () => {
    const { root, token, cleanup } = setup()
    try {
      makeSessionDir(root, 'old-1')
      const result = await runSweep(makeDeps(root, token, { isDisposed: () => true }))
      expect(result.aborted).toBe(true)
      expect(result.deleted).toHaveLength(0)
    } finally {
      cleanup()
    }
  })
})
