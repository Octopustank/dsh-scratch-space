/**
 * Settings-form behavior against real services: cleanup knobs are volatile
 * references read live each sweep; workdir_status lists kept directories. A spy
 * apply captures the Config reference; replacing a knob with a {get} stub
 * simulates a settings-form volatile save. The self-rescheduling timer reads
 * sweepHours when arming the NEXT cycle, so a tiny interval is set before the
 * startup sweep to get fast cycles.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import * as plugin from '../../src/index.js'
import type { Config } from '../../src/config.js'
import type { StatusValue } from '../../src/status-tool.js'
import { makeSessionDir } from '../helpers/scratch.js'
import { agentFor, buildApp, SessionId } from '../helpers/app.js'
import { makeTempDir, removeTempDir } from '../helpers/temp.js'

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const FAST = 0.00005 // hours ≈ 180ms cycles (test-only acceleration)

describe('settings: live volatile config + kept visibility', () => {
  let base: string, workspace: string, scratchRoot: string, ctx: Context
  let fiber: { dispose(): Promise<void> }
  let liveConfig: Config
  let session: any

  const setKnob = (name: 'idleHours' | 'sweepHours' | 'autoCleanup', value: number | boolean): void => {
    (liveConfig as unknown as Record<string, unknown>)[name] = { get: () => value }
  }

  beforeAll(async () => {
    base = makeTempDir('scratch-settings-')
    workspace = join(base, 'workspace'); mkdirSync(workspace)
    scratchRoot = join(base, 'scratch')
    ctx = await buildApp({ mode: 'workspace-write', workspaceRoot: workspace })
    session = ctx.sessions.create(SessionId('s-1'), { meta: { cwd: workspace } })
    const spy = {
      name: plugin.name, inject: plugin.inject, Config: plugin.Config,
      apply(c: Context, config: Config) { liveConfig = config; plugin.apply(c, config) },
    }
    fiber = await ctx.plugin(spy, { root: scratchRoot, idleHours: 24, sweepHours: 24, autoCleanup: true }) as typeof fiber
    setKnob('sweepHours', FAST)
    await wait(1_300)
  })
  afterAll(async () => { await fiber.dispose(); await ctx.fiber.dispose(); removeTempDir(base) })

  const status = async (): Promise<StatusValue> => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId(`st-${Math.random()}`), name: 'workdir_status', arguments: '{}' }],
      agent: agentFor(session), signal: new AbortController().signal,
    })
    const outcome = batch.results[0]!.result
    if (outcome.isError) throw new Error(outcome.error.message)
    return outcome.value as unknown as StatusValue
  }

  it('workdir_status reflects live config values', async () => {
    setKnob('autoCleanup', false)
    setKnob('idleHours', 72)
    const v = await status()
    expect(v.dryRun).toBe(true)
    expect(v.idleHours).toBe(72)
    expect(v.sweepHours).toBe(FAST)
    setKnob('autoCleanup', true)
    setKnob('idleHours', 24)
  })

  it('applies an autoCleanup toggle to the next sweep without restart', async () => {
    setKnob('autoCleanup', false)
    const idle = makeSessionDir(scratchRoot, 'vol-1', { ageHours: 48 })
    await wait(600)
    expect(existsSync(idle)).toBe(true)
    setKnob('autoCleanup', true)
    await wait(600)
    expect(existsSync(idle)).toBe(false)
  })

  it('lists kept directories and drops them when .keep is removed', async () => {
    const dir = makeSessionDir(scratchRoot, 'kept-1', { ageHours: 1, keep: 'dot' })
    let v = await status()
    expect(v.kept.map(k => k.sessionId)).toContain('kept-1')
    const entry = v.kept.find(k => k.sessionId === 'kept-1')!
    expect(entry.dirName).toBeTruthy()
    expect(entry.bytes).toBeGreaterThan(0)
    rmSync(join(dir, '.keep'))
    v = await status()
    expect(v.kept.map(k => k.sessionId)).not.toContain('kept-1')
  })
})
