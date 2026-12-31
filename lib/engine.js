// Continuous Thinking engine — the multi-round "keep thinking" loop.
//
// One round = one model call. The model streams reasoning + visible text.
// Between rounds the previous reasoning and conclusion are folded back into
// the next user message with a "continue thinking" nudge (budget forcing):
// the model is asked to find the holes in its own reasoning, look from another
// angle, and only then settle on a fuller conclusion. The last round's text
// is the final answer.
//
// Pure logic: no HTTP, no store. The caller supplies `llm` (ctx.llm), `emit`,
// and `signal`. Every model call is one-shot (messages: a single user input)
// so no durable Message identity is required.

export const DEFAULT_ROUNDS = 3
export const MAX_ROUNDS = 8
export const MAX_MESSAGE_CHARS = 8000
export const MAX_TOKENS_MIN = 64
export const MAX_TOKENS_MAX = 8192
export const DEFAULT_MAX_TOKENS = 8192

export const DEFAULT_SYSTEM_PROMPT = `你正在「持续思考模式」下工作。用户会实时看到你的推理过程。
要求：
1. 先把问题拆开，逐步推导，再给出阶段结论；推理要具体，不要只报结论。
2. 不要急着收尾：如果还能想到更深的假设、反例、边界条件或验证方式，就把它们推完。
3. 每轮结束时用一段清晰的结论收束这一轮的想法；后续轮次会在这之上继续深入。`

// Build the single user text for round N (1-based) given the completed rounds.
export function buildUserText({ question, prior = [], round, total }) {
  if (round <= 1 || prior.length === 0) return question
  const parts = [`问题：\n${question}`]
  for (const p of prior) {
    const reasoning = (p.reasoning ?? '').trim()
    const text = (p.text ?? '').trim()
    parts.push(
      `--- 第 ${p.round} 轮 · 思考 ---\n${reasoning || '（本轮没有独立思考输出）'}\n` +
        `--- 第 ${p.round} 轮 · 结论 ---\n${text || '（本轮没有结论文本）'}`,
    )
  }
  parts.push(
    `--- 继续思考（第 ${round} / ${total} 轮）---\n` +
      `请接着上面的推理继续深入：\n` +
      `1. 找出上一轮推理中可能有误、含糊或遗漏的地方；\n` +
      `2. 换一个角度，或补充一个反例 / 边界条件 / 验证方式，再推一遍；\n` +
      `3. 给出这一轮更完整、更确定的结论。\n` +
      `不要重复上一轮的原文，直接从新的推理开始。`,
  )
  return parts.join('\n\n')
}

export function normalizeRounds(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return DEFAULT_ROUNDS
  return Math.min(MAX_ROUNDS, Math.max(1, Math.round(n)))
}

function failureText(failure) {
  if (!failure) return 'model_error'
  if (typeof failure === 'string') return failure
  return String(failure.message ?? failure.detail ?? failure.code ?? failure.kind ?? 'model_error')
}

// Runs up to `rounds` rounds. Emits round-start / reasoning-delta / text-delta /
// round-end events (no run-start / run-end — the store owns those).
// Returns { rounds: [{round, reasoning, text, elapsedMs, usage}], finalAnswer, stopped }.
export async function thinkRounds({ llm, provider, model, question, rounds, systemPrompt, reasoningEffort, temperature, maxTokens, signal, emit, now = () => Date.now() }) {
  const total = normalizeRounds(rounds)
  const prior = []
  let stopped = false

  for (let round = 1; round <= total; round++) {
    if (signal?.aborted) {
      stopped = true
      break
    }
    emit({ type: 'round-start', round, total })
    const t0 = now()
    let reasoning = ''
    let text = ''
    let finishReason = 'stop'
    let failure = null
    let usage = null

    const userText = buildUserText({ question, prior, round, total })
    const options = {
      provider,
      model,
      system: systemPrompt,
      messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
      maxTokens: maxTokens ?? DEFAULT_MAX_TOKENS,
    }
    if (reasoningEffort) options.reasoningEffort = reasoningEffort
    if (typeof temperature === 'number') options.temperature = temperature
    if (signal) options.signal = signal

    let stream
    try {
      stream = await llm.stream(options)
    } catch (error) {
      if (signal?.aborted) {
        stopped = true
        break
      }
      throw error
    }

    try {
      for await (const chunk of stream) {
        if (signal?.aborted) {
          stopped = true
          break
        }
        if (!chunk || typeof chunk !== 'object') continue
        if (chunk.type === 'reasoning-delta') {
          const delta = String(chunk.text ?? '')
          if (delta) {
            reasoning += delta
            emit({ type: 'reasoning-delta', round, text: delta })
          }
        } else if (chunk.type === 'text-delta') {
          const delta = String(chunk.text ?? '')
          if (delta) {
            text += delta
            emit({ type: 'text-delta', round, text: delta })
          }
        } else if (chunk.type === 'usage') {
          usage = chunk.usage ?? null
        } else if (chunk.type === 'finish') {
          const reason = chunk.reason ?? {}
          if (typeof reason === 'string') finishReason = reason
          else finishReason = reason.kind ?? 'stop'
          failure = reason.failure ?? null
        }
      }
    } catch (error) {
      if (signal?.aborted) {
        stopped = true
      } else {
        throw error
      }
    }

    const elapsedMs = now() - t0
    if (!stopped && finishReason === 'error') {
      emit({ type: 'round-end', round, elapsedMs, finishKind: 'error', usage })
      throw new Error(`model_error: ${failureText(failure)}`)
    }

    prior.push({ round, reasoning, text, elapsedMs, usage })
    emit({ type: 'round-end', round, elapsedMs, finishKind: finishReason, usage })

    if (stopped) break
    // A round cut off by the token limit still counts as a conclusion; keep going
    // so the next round can close the thought instead of silently dropping it.
  }

  const last = prior[prior.length - 1]
  // Prefer the last round that actually produced visible text: a round cut off
  // by the token limit (finishKind 'max-tokens') can end with reasoning only.
  const withText = prior.filter((r) => (r.text ?? '').trim())
  return {
    rounds: prior,
    finalAnswer: withText.length ? withText[withText.length - 1].text : (last ? last.text : ''),
    stopped,
  }
}
