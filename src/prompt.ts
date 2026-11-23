/**
 * System-prompt section text. The section is a convention, not a sandbox
 * boundary: it tells the model where throwaway files belong and adapts its
 * wording to the session's resolved writability so it never instructs writes
 * the policy will deny.
 * @module
 */
import type { WritabilityVerdict } from './policy.js'

/** Inputs for one assembly's section text. */
export interface PromptFacts {
  verdict: WritabilityVerdict
  /** Whether the scratch root itself is currently usable (marker/permissions). */
  rootOk: boolean
  idleHours: number
  /** Calling session is a subagent child with a known parent. */
  hasParentWork: boolean
}

function idlePhrase(hours: number): string {
  return `${hours} hour${hours === 1 ? '' : 's'}`
}

/**
 * Build the scratch-workspace section text for one assembly.
 * @param facts - resolved writability, root health, and session lineage.
 * @returns the section text; stable per session unless policy or config changes.
 */
export function buildPrompt(facts: PromptFacts): string {
  const { verdict, rootOk, idleHours, hasParentWork } = facts
  if (verdict === 'read-only') {
    return 'Scratch workspace: this session runs read-only, so the per-session scratch directory is not available and `$DSH_WORK` is not set. Do not create temporary files; return results in your reply instead.'
  }
  if (!rootOk) {
    return 'Scratch workspace: the per-session scratch root is temporarily unavailable (see `workdir_status` for the reason), so `$DSH_WORK` is not set. Do not write temporary files until it is available again; keep anything you must produce in your reply.'
  }
  const lines = [
    `Scratch workspace: use \`$DSH_WORK\` for temporary files, probes and throwaway scripts. It is a per-session directory on real disk. Never put throwaway files in the project or under \`/tmp\`. Entries idle for ${idlePhrase(idleHours)} are cleaned automatically. On resuming an old session, or after a cleanup, \`$DSH_WORK\` is recreated empty if it is missing — do not assume old scratch files still exist.`,
    'Scratch is not a deliverable location: move anything the user should receive out of scratch into the workspace or another path the user can access, and tell the user where it is.',
    'To exempt a directory from cleanup (for example a long-running task that writes rarely), create a `.keep` file inside it. `workdir_status` lists the directories currently exempted.',
    'Shell calls expand `$DSH_WORK` directly; for tools that need an absolute path, run `echo "$DSH_WORK"` first or call `workdir_status`.',
  ]
  if (hasParentWork) {
    lines.push('Your own scratch is `$DSH_WORK`; the parent session\'s scratch is `$DSH_PARENT_WORK`. Treat the parent directory as read-only unless your task explicitly requires writing back.')
  }
  return lines.join(' ')
}
