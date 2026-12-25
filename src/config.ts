/**
 * Plugin configuration: the Schemastery schema validated at load time and the
 * resolution step that turns it into runtime facts. The cleanup knobs
 * (autoCleanup, idleHours, sweepHours) are volatile: each is a stable
 * Volatile reference whose .get() returns the current snapshot. The settings
 * form updates the reference in place and the plugin reads .get() each sweep,
 * so changes take effect without restarting the entry. Invalid values fail
 * plugin loading with an actionable error.
 * @module
 */
import path from 'node:path'
import os from 'node:os'
import Schema from '@deepseek-ai/schemastery'
import type { Volatile } from '@deepseek-ai/cordis'
import { dshCachePath, expandHomePath, resolveDshHome } from '@deepseek-ai/dsh-home-paths'

/** User-configurable plugin behavior, supplied through the profile patch layer. */
export interface Config {
  /** Scratch root: an absolute path or a `~`-prefixed path. Omitted uses `<dsh cache>/scratch/<profile>`. */
  root?: string
  /** Hours of session inactivity before its directory becomes a cleanup candidate; a directory with no session record ages by creation time under the same window (1–8760). */
  idleHours: Volatile<number>
  /** Hours between cleanup sweeps (1–8760). */
  sweepHours: Volatile<number>
  /** When true, idle candidates are deleted; when false, sweeps only record them. Default true. */
  autoCleanup: Volatile<boolean>
}

/** Load-time validation schema. Defaults live here, not in the implementation. */
export const Config = Schema.object({
  root: Schema.string().pattern(/^(?:~[\\/]|~$|[\\/]|[A-Za-z]:[\\/]|\\\\[^\\]+[\\/])/).description('Scratch root directory (absolute or ~-prefixed; Windows drive and UNC paths accepted). Default: ~/.dsh/cache/scratch/<profile>'),
  idleHours: Schema.number().min(1).max(8760).step(1).description('保留时长（小时）：会话最后活动超过此时长后清理其目录；若已查不到对应会话记录，则从目录创建时间起算相同时长').default(24).volatile(),
  sweepHours: Schema.number().min(1).max(8760).step(1).description('清理扫描间隔（小时）').default(24).volatile(),
  autoCleanup: Schema.boolean().description('启用自动清理：关闭后只记录候选目录，不实际删除').default(true).volatile(),
})

/** Fully resolved structural configuration. Cleanup knobs are read live from Config, not snapshotted here. */
export interface ResolvedConfig {
  /** Absolute, normalized scratch root. */
  root: string
  /** Profile label used for the default root and the root marker. */
  profileLabel: string
}

/**
 * Resolve validated user config into structural runtime facts. The volatile
 * cleanup knobs are intentionally not snapshotted: callers read .get() live so
 * settings-form edits take effect on the next sweep.
 * @param config - schema-validated plugin config.
 * @param profileName - current profile name when the composition exposes one.
 * @returns the resolved root and profile label.
 * @throws when the root is relative, a protected directory, or a numeric field is not an integer.
 */
export function resolveConfig(config: Config, profileName?: string): ResolvedConfig {
  const profileLabel = profileName && profileName.length > 0 ? profileName : 'default'
  if (!Number.isInteger(config.idleHours.get()) || !Number.isInteger(config.sweepHours.get())) {
    throw new Error('dsh-scratch-space: idleHours and sweepHours must be integers')
  }
  const raw = config.root ?? dshCachePath('scratch', profileLabel)
  if (config.root !== undefined && !path.isAbsolute(expandHomePath(config.root))) {
    throw new Error(`dsh-scratch-space: root must be an absolute path or ~-prefixed: ${config.root}`)
  }
  const expanded = path.resolve(expandHomePath(raw))
  const forbidden = new Set([
    path.parse(expanded).root,
    path.resolve(os.homedir()),
    path.resolve(resolveDshHome()),
    path.resolve(dshCachePath()),
  ])
  if (forbidden.has(expanded)) {
    throw new Error(`dsh-scratch-space: root must be a dedicated directory, not ${expanded}`)
  }
  return { root: expanded, profileLabel }
}
