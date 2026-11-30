import { Context } from '@deepseek-ai/cordis'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import SessionStore, { SessionId, type Session } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService from '@deepseek-ai/dsh-tools'
import * as nativeExecutor from '@deepseek-ai/dsh-tool-executor-native'
import * as shellEnv from '@deepseek-ai/dsh-shell-env'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import LocalSandboxProvider from '@deepseek-ai/dsh-sandbox-local'
import SandboxBashExecutor from '@deepseek-ai/dsh-bash-sandbox'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { makeTempDir, removeTempDir } from './temp.js'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'

export interface PolicyOptions {
  mode: SandboxMode
  workspaceRoot: string
  additionalWritableRoots?: string[]
}

/**
 * Build a real Cordis app with the host services this plugin consumes.
 * With a policy config the full sandboxing bash executor is mounted; without
 * one the composition stays unconfined (policy-absent variant).
 */
export async function buildApp(policy?: PolicyOptions): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(TimerService)
  // Real persistence backend so the cleaner's session-facts authority is
  // exercised; its temp root is removed when the app fiber disposes.
  const persistenceRoot = makeTempDir('scratch-persist-')
  await ctx.plugin(JsonlPersistence, { root: persistenceRoot })
  ctx.effect(() => () => removeTempDir(persistenceRoot))
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolsService)
  await ctx.plugin(nativeExecutor)
  await ctx.plugin(shellEnv)
  if (policy) {
    await ctx.plugin(SandboxPolicyService, policy)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(LocalSandboxProvider)
    await ctx.plugin(SandboxBashExecutor)
  }
  return ctx
}

/** Minimal agent stand-in carrying a real store-owned session. */
export function agentFor(session: Session): Agent {
  return { session } as unknown as Agent
}

export { SessionId }
