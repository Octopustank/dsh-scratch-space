/**
 * Writability verdicts derived from the host sandbox policy. The plugin
 * grants each session's own scratch directory itself through
 * `sandboxPolicy.registerWritableRoot`, so a workspace-write session never
 * needs a deployment-level grant for the scratch root: the verdict only
 * reflects the standing mode, and root health is reported separately.
 * @module
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'

/** Whether the calling session may write its scratch directory, and why not. */
export type WritabilityVerdict = 'writable' | 'read-only' | 'policy-absent'

/** Verdict plus the resolved policy mode for status reporting. */
export interface PolicyVerdict {
  verdict: WritabilityVerdict
  mode?: SandboxMode
}

/**
 * Resolve the sandbox policy for one session and decide scratch writability.
 * Under workspace-write the plugin registers the session directory itself,
 * so no configured grant is required; read-only sessions get no scratch.
 * @param ctx - plugin context (reads the optional sandboxPolicy service).
 * @param session - calling session, when any.
 * @returns the writability verdict and resolved mode.
 */
export function resolveVerdict(ctx: Context, session?: Session): PolicyVerdict {
  const policyService = ctx.get('sandboxPolicy')
  if (!policyService) return { verdict: 'policy-absent' }
  const policy = policyService.resolve(session ? { session } : {})
  if (policy.mode === 'read-only') return { verdict: 'read-only', mode: policy.mode }
  return { verdict: 'writable', mode: policy.mode }
}
