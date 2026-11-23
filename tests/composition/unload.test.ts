/**
 * Timer lifecycle proof with deletion enabled: disposing the plugin fiber
 * before the delayed startup sweep must prevent any deletion; a fresh load
 * afterwards must run the sweep and delete only the verified idle directory.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import * as plugin from '../../src/index.js'
import { buildApp, SessionId } from '../helpers/app.js'
import { makeSessionDir } from '../helpers/scratch.js'
import { makeTempDir, removeTempDir } from '../helpers/temp.js'

describe('unload stops the cleanup timers', () => {
  let base: string
  let workspace: string
  let scratchRoot: string
  let ctx: Context
  let staleDir: string

  beforeAll(async () => {
    base = makeTempDir('scratch-unload-')
    workspace = join(base, 'workspace')
    mkdirSync(workspace)
    scratchRoot = join(base, 'scratch')
    ctx = await buildApp({ mode: 'workspace-write', workspaceRoot: workspace })
    // Initialize the root by hand so a stale directory exists before load.
    const { initRoot } = await import('../../src/root.js')
    initRoot(scratchRoot, 'test')
    staleDir = makeSessionDir(scratchRoot, 'stale-1', { ageHours: 48 })
  })

  afterAll(async () => {
    await ctx.fiber.dispose()
    removeTempDir(base)
  })

  it('does not sweep after disposal before the startup delay', async () => {
    const fiber = await ctx.plugin(plugin, { root: scratchRoot, idleHours: 24, sweepHours: 24, autoCleanup: true })
    await fiber.dispose()
    await new Promise(resolve => setTimeout(resolve, 1_300))
    expect(existsSync(staleDir)).toBe(true)
    expect(ctx.shellEnv.list().some(v => v.contributor === 'scratch-space')).toBe(false)
  })

  it('a fresh load sweeps and deletes only the verified idle directory', async () => {
    const liveDir = makeSessionDir(scratchRoot, 'live-1', { ageHours: 48 })
    // A live session with the same id protects its directory from the sweep.
    ctx.sessions.create(SessionId('live-1'), { meta: { cwd: workspace } })
    const fiber = await ctx.plugin(plugin, { root: scratchRoot, idleHours: 24, sweepHours: 24, autoCleanup: true })
    await new Promise(resolve => setTimeout(resolve, 1_500))
    expect(existsSync(staleDir)).toBe(false)
    expect(existsSync(liveDir)).toBe(true)
    await fiber.dispose()
  })
})
