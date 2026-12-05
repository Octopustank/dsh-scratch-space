import { describe, expect, it } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import { dshCachePath, resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { Config, resolveConfig, type Config as ConfigType } from '../../src/config.js'

function validate(value: unknown): { value?: Record<string, any>; issues?: unknown[] } {
  return Config['~standard'].validate(value) as { value?: Record<string, any>; issues?: unknown[] }
}
const vol = <T>(value: T) => ({ get: () => value })
const cfg = (over: Partial<ConfigType> = {}): ConfigType => ({ idleHours: vol(24), sweepHours: vol(24), autoCleanup: vol(true), ...over })

describe('Config schema', () => {
  it('applies documented defaults', () => {
    const result = validate({})
    expect(result.issues).toBeUndefined()
    expect(result.value!.idleHours.get()).toBe(24)
    expect(result.value!.sweepHours.get()).toBe(24)
    expect(result.value!.autoCleanup.get()).toBe(true)
  })
  it('accepts valid values', () => {
    const result = validate({ root: '~/.dsh/cache/scratch/web', idleHours: 1, sweepHours: 8760, autoCleanup: false })
    expect(result.issues).toBeUndefined()
    expect(result.value!.root).toBe('~/.dsh/cache/scratch/web')
    expect(result.value!.idleHours.get()).toBe(1)
    expect(result.value!.sweepHours.get()).toBe(8760)
    expect(result.value!.autoCleanup.get()).toBe(false)
  })
  it('rejects out-of-range and non-integer numbers', () => {
    expect(validate({ idleHours: 0 }).issues).toBeDefined()
    expect(validate({ idleHours: 8761 }).issues).toBeDefined()
    expect(validate({ idleHours: 1.5 }).issues).toBeDefined()
    expect(validate({ sweepHours: 0 }).issues).toBeDefined()
    expect(validate({ sweepHours: 8761 }).issues).toBeDefined()
    expect(validate({ sweepHours: 2.5 }).issues).toBeDefined()
  })
  it('rejects relative and empty roots', () => {
    expect(validate({ root: 'relative/path' }).issues).toBeDefined()
    expect(validate({ root: '' }).issues).toBeDefined()
    expect(validate({ root: 42 }).issues).toBeDefined()
    expect(validate({ root: '~foo' }).issues).toBeDefined()
  })
  it('accepts bare ~ and ~/ forms', () => {
    expect(validate({ root: '~' }).issues).toBeUndefined()
    expect(validate({ root: '~/x' }).issues).toBeUndefined()
  })
  it('accepts Windows drive, tilde-backslash, and UNC roots', () => {
    for (const root of ['C:\\scratch-root', 'C:/scratch-root', '~\\scratch-root', '\\\\server\\share\\scratch']) {
      expect(validate({ root }).issues).toBeUndefined()
    }
  })
  it('rejects wrong types', () => {
    expect(validate({ autoCleanup: 'yes' }).issues).toBeDefined()
    expect(validate({ idleHours: '24' }).issues).toBeDefined()
  })
  it('exposes the cleanup knobs as volatile references', () => {
    const result = validate({})
    expect(typeof result.value!.idleHours.get).toBe('function')
    expect(typeof result.value!.sweepHours.get).toBe('function')
    expect(typeof result.value!.autoCleanup.get).toBe('function')
  })
})

describe('resolveConfig', () => {
  it('defaults the root to the profile-scoped dsh cache directory', () => {
    const resolved = resolveConfig(cfg(), 'web')
    expect(resolved.root).toBe(path.resolve(dshCachePath('scratch', 'web')))
    expect(resolved.profileLabel).toBe('web')
  })
  it('falls back to the default label without a profile', () => {
    expect(resolveConfig(cfg()).profileLabel).toBe('default')
    expect(resolveConfig(cfg(), '').profileLabel).toBe('default')
  })
  it('expands ~ and normalizes the configured root', () => {
    const resolved = resolveConfig(cfg({ root: '~/scratch-root' }))
    expect(resolved.root).toBe(path.join(os.homedir(), 'scratch-root'))
  })
  it('refuses protected directories', () => {
    for (const root of ['/', os.homedir(), resolveDshHome(), dshCachePath()]) {
      expect(() => resolveConfig(cfg({ root }))).toThrow(/dedicated directory/)
    }
  })
  it('refuses non-integer numeric fields even if bypassing the schema', () => {
    expect(() => resolveConfig(cfg({ idleHours: vol(1.5) }))).toThrow(/integers/)
    expect(() => resolveConfig(cfg({ sweepHours: vol(24.5) }))).toThrow(/integers/)
  })
  it('refuses a relative root even if bypassing the schema', () => {
    expect(() => resolveConfig(cfg({ root: 'relative/path' }))).toThrow(/absolute/)
  })
})
