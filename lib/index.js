// Continuous Thinking Host bundle — entry.
//
// Exported plugin form: name / inject / apply(ctx).
// `inject: ['webServer']` is required; `llm` stays optional and is resolved
// lazily per request (ctx.llm or ctx.get('llm')) so the routes still load if
// the LLM service is re-provided. The disposer returned by
// registerContinuousThinkingRoutes is stored in ctx.effect, so HMR / unload
// releases every route.

import { registerContinuousThinkingRoutes } from './routes.js'

export const name = 'dsh-continuous-thinking-host'

export const inject = ['webServer']

export function apply(ctx) {
  ctx.effect(() => registerContinuousThinkingRoutes(ctx), 'dsh-continuous-thinking-host: /api/continuous-thinking/*')
}
