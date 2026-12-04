/**
 * Root lifecycle scenarios against real services: the root deleted or
 * tampered with mid-life, ownership takeover, report-only downgrade,
 * agentless calls, and bounded status scans. Each scenario gets a fresh app.
 */
import { describe, expect, it } from 'vitest'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import * as plugin from '../../src/index.js'
import { ROOT_MARKER_NAME, parseRootMarker, readMarkerJson } from '../../src/markers.js'
import type { StatusValue } from '../../src/status-tool.js'
import { agentFor, buildApp, SessionId } from '../helpers/app.js'
import { sessionDirName } from '../../src/paths.js'
import { makeTempDir, removeTempDir } from '../helpers/temp.js'
import { makeSessionDir } from '../helpers/scratch.js'
import { LEDGER_NAME } from '../../src/sweep.js'

async function scenario(opts: { autoCleanup?: boolean } = {}) {
  const base = makeTempDir('scratch-lifecycle-')
  const workspace = join(base, 'workspace')
  mkdirSync(workspace)
  const scratchRoot = join(base, 'scratch')
  const ctx = await buildApp({ mode: 'workspace-write', workspaceRoot: workspace })
  const session = ctx.sessions.create(SessionId('s-1'), { meta: { cwd: workspace } })
  const fiber = await ctx.plugin(plugin, { root: scratchRoot, idleHours: 24, sweepHours: 24, autoCleanup: opts.autoCleanup ?? false })
  const cleanup = async () => {
    await fiber.dispose()
    await ctx.fiber.dispose()
    removeTempDir(base)
  }
  const status = async (withAgent = true): Promise<StatusValue> => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId(`status-${Math.random()}`), name: 'workdir_status', arguments: '{}' }],
      ...(withAgent ? { agent: agentFor(session) } : {}),
      signal: new AbortController().signal,
    })
    const outcome = batch.results[0]!.result
    if (outcome.isError) throw new Error(outcome.error.message)
    return outcome.value as unknown as StatusValue
  }
  return { base, workspace, scratchRoot, ctx, session, fiber, cleanup, status }
}

const waitSweep = () => new Promise(resolve => setTimeout(resolve, 1_300))

describe('root lifecycle', () => {
  it('reinitializes a root deleted mid-life at the next sweep', async () => {
    const s = await scenario()
    try {
      rmSync(s.scratchRoot, { recursive: true })
      await waitSweep()
      expect(existsSync(s.scratchRoot)).toBe(true)
      const marker = parseRootMarker(readMarkerJson(join(s.scratchRoot, ROOT_MARKER_NAME)))
      expect(marker?.pid).toBe(process.pid)
      const value = await s.status()
      expect(value.rootState).toBe('ready')
    } finally {
      await s.cleanup()
    }
  })

  it('disables cleanup when root permissions widen mid-life', async () => {
    const s = await scenario()
    try {
      chmodSync(s.scratchRoot, 0o755)
      await waitSweep()
      const value = await s.status()
      expect(value.rootState).toBe('disabled')
      expect(value.rootReason).toBe('unsafe-permissions')
      expect(value.lastSweep?.rootError).toBe('unsafe-permissions')
      const env = s.ctx.shellEnv.collect({ agent: agentFor(s.session) } as ToolExecution)
      expect(env.DSH_WORK).toBeUndefined()
      chmodSync(s.scratchRoot, 0o700)
    } finally {
      await s.cleanup()
    }
  })

  it('takes over a root whose recorded owner died', async () => {
    const s = await scenario()
    try {
      const file = join(s.scratchRoot, ROOT_MARKER_NAME)
      const marker = JSON.parse(readFileSync(file, 'utf8'))
      marker.pid = 999_999
      marker.pidStartTime = null
      writeFileSync(file, JSON.stringify(marker))
      await waitSweep()
      const updated = parseRootMarker(readMarkerJson(file))
      expect(updated?.pid).toBe(process.pid)
      expect(updated?.token).toBe(marker.token)
      const value = await s.status()
      expect(value.rootState).toBe('ready')
    } finally {
      await s.cleanup()
    }
  })

  it('downgrades to report-only when another live process owns the root', async () => {
    const s = await scenario({ autoCleanup: true })
    try {
      const file = join(s.scratchRoot, ROOT_MARKER_NAME)
      const marker = JSON.parse(readFileSync(file, 'utf8'))
      marker.pid = 1
      marker.pidStartTime = null
      writeFileSync(file, JSON.stringify(marker))
      await waitSweep()
      const value = await s.status()
      expect(value.rootState).toBe('report-only')
      expect(value.lastSweep?.dryRun).toBe(true)
      expect(value.lastSweep?.deletedCount).toBe(0)
    } finally {
      await s.cleanup()
    }
  })
})

describe('agentless and bounded status', () => {
  it('gives agentless executions no variables and omits session status', async () => {
    const s = await scenario()
    try {
      const env = s.ctx.shellEnv.collect({} as ToolExecution)
      expect(env.DSH_WORK).toBeUndefined()
      expect(env.DSH_PARENT_WORK).toBeUndefined()
      const value = await s.status(false)
      expect(value.session).toBeUndefined()
      expect(value.rootState).toBe('ready')
    } finally {
      await s.cleanup()
    }
  })

  it('marks usage partial when a subtree exceeds the scan budget', async () => {
    const s = await scenario()
    try {
      const env = s.ctx.shellEnv.collect({ agent: agentFor(s.session) } as ToolExecution)
      const dir = env.DSH_WORK!
      for (let i = 0; i < 5_100; i++) writeFileSync(join(dir, `f${i}`), 'x')
      const value = await s.status()
      expect(value.usage.dirCount).toBe(1)
      expect(value.usage.truncated).toBe(true)
    } finally {
      await s.cleanup()
    }
  })

  it('reports total directory count when the status scan reaches its cap', async () => {
    const s = await scenario()
    try {
      for (let i = 0; i < 501; i++) makeSessionDir(s.scratchRoot, `extra-${i}`)
      const value = await s.status()
      expect(value.usage.truncated).toBe(true)
      expect(value.usage.dirCount).toBe(500)
      expect(value.usage.totalDirCount).toBeGreaterThanOrEqual(501)
    } finally {
      await s.cleanup()
    }
  })

  it('grants a session created after load before its first execution', async () => {
    const s = await scenario()
    try {
      const late = s.ctx.sessions.create(SessionId('late-1'), { meta: { cwd: s.workspace } })
      const dir = join(s.scratchRoot, sessionDirName('late-1'))
      const policy = s.ctx.sandboxPolicy.resolve({ session: late })
      expect(policy.additionalWritableRoots).toContain(dir)
      expect(existsSync(dir)).toBe(true)
      const env = s.ctx.shellEnv.collect({ agent: agentFor(late) } as ToolExecution)
      expect(env.DSH_WORK).toBe(dir)
    } finally {
      await s.cleanup()
    }
  })

  it('rejects an aborted status call', async () => {
    const s = await scenario()
    try {
      const controller = new AbortController()
      controller.abort()
      const definition = s.ctx.tools.get('workdir_status')!
      await expect(definition.execute({}, { signal: controller.signal } as never)).rejects.toThrow()
    } finally {
      await s.cleanup()
    }
  })
})

describe('session-facts cleanup', () => {
  it('quarantines an orphan by creation time, drains it, and protects the live session', async () => {
    const s = await scenario({ autoCleanup: true })
    try {
      makeSessionDir(s.scratchRoot, 'gone-1', { createdHoursAgo: 48 })
      await waitSweep()
      expect(existsSync(join(s.scratchRoot, sessionDirName('gone-1')))).toBe(false)
      expect(existsSync(join(s.scratchRoot, sessionDirName('s-1')))).toBe(true)
      const ledger = readFileSync(join(s.scratchRoot, LEDGER_NAME), 'utf8').trim().split('\n').map(l => JSON.parse(l))
      expect(ledger.some((e: { sessionId: string; clock: string }) => e.sessionId === 'gone-1' && e.clock === 'created')).toBe(true)
      const value = await s.status()
      expect(value.lastSweep?.deletedCount).toBeGreaterThanOrEqual(1)
      expect(value.lastSweep?.drained).toBeGreaterThanOrEqual(1)
      expect(value.quarantine?.entries).toBe(0)
    } finally {
      await s.cleanup()
    }
  })
})
