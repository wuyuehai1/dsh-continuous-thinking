// Continuous Thinking — in-memory run store + orchestration.
//
// A run keeps an append-only event log (seq starts at 0) so an SSE client can
// reconnect with ?from=<lastSeq+1> and replay exactly what it missed. Runs are
// capped (maxRuns) and never persisted to disk: question text may be private.

import { randomBytes } from 'node:crypto'
import { thinkRounds, normalizeRounds, MAX_MESSAGE_CHARS, MAX_TOKENS_MIN, MAX_TOKENS_MAX, DEFAULT_MAX_TOKENS, DEFAULT_SYSTEM_PROMPT } from './engine.js'

export const MAX_CONCURRENT = 4
export const MAX_RUNS = 20

const TERMINAL = new Set(['run-end', 'run-error'])

export function isTerminalEvent(event) {
  return TERMINAL.has(event?.type)
}

export function createRuntime({ llm, now = () => Date.now(), maxRuns = MAX_RUNS, maxConcurrent = MAX_CONCURRENT, defaultSystemPrompt = DEFAULT_SYSTEM_PROMPT } = {}) {
  const runs = new Map()

  function prune() {
    while (runs.size > maxRuns) {
      const oldest = runs.keys().next().value
      const run = runs.get(oldest)
      if (run && run.status === 'running') break
      runs.delete(oldest)
    }
  }

  function emit(run, event) {
    const withSeq = { seq: run.seq++, ...event }
    run.events.push(withSeq)
    for (const subscriber of [...run.subscribers]) {
      try {
        subscriber(withSeq)
      } catch {}
    }
    return withSeq
  }

  function snapshot(run) {
    return {
      runId: run.runId,
      question: run.question,
      status: run.status,
      startedAt: run.startedAt,
      elapsedMs: run.elapsedMs,
      provider: run.provider,
      model: run.model,
      rounds: run.rounds,
      finalAnswer: run.finalAnswer,
      error: run.error,
      roundResults: run.roundResults.map((r) => ({
        round: r.round,
        reasoning: r.reasoning,
        text: r.text,
        elapsedMs: r.elapsedMs,
        usage: r.usage ?? null,
      })),
    }
  }

  function meta(run) {
    return {
      runId: run.runId,
      question: run.question,
      status: run.status,
      startedAt: run.startedAt,
      elapsedMs: run.elapsedMs,
      provider: run.provider,
      model: run.model,
      rounds: run.rounds,
    }
  }

  async function start(input) {
    const question = typeof input?.question === 'string' ? input.question.trim() : ''
    if (question === '') throw httpError(400, 'bad_request', 'question required')
    if (question.length > MAX_MESSAGE_CHARS) throw httpError(400, 'bad_request', `question exceeds ${MAX_MESSAGE_CHARS} chars`)
    if (typeof llm?.stream !== 'function') throw httpError(503, 'llm_unavailable', 'LLM service is not available in this host')

    let provider = typeof input.provider === 'string' ? input.provider.trim() : ''
    let model = typeof input.model === 'string' ? input.model.trim() : ''
    if (provider === '' || model === '') {
      const fallback = await resolveDefaultModel(llm)
      if (!fallback) throw httpError(503, 'no_model', 'no provider/model available; pick one explicitly')
      provider = provider || fallback.provider
      model = model || fallback.model
    }

    const active = [...runs.values()].filter((r) => r.status === 'running').length
    if (active >= maxConcurrent) throw httpError(409, 'busy', `at most ${maxConcurrent} runs can be active at once`)

    const rounds = normalizeRounds(input.rounds)
    const maxTokens = clampInt(input.maxTokens, MAX_TOKENS_MIN, MAX_TOKENS_MAX, DEFAULT_MAX_TOKENS)
    const temperature = typeof input.temperature === 'number' && Number.isFinite(input.temperature) ? Math.min(2, Math.max(0, input.temperature)) : undefined
    const systemPrompt = typeof input.systemPrompt === 'string' && input.systemPrompt.trim() !== '' ? input.systemPrompt : defaultSystemPrompt
    const reasoningEffort = typeof input.reasoningEffort === 'string' && input.reasoningEffort.trim() !== '' ? input.reasoningEffort.trim() : undefined

    const runId = `ct-${now().toString(36)}-${randomBytes(3).toString('hex')}`
    const run = {
      runId,
      question,
      provider,
      model,
      rounds,
      status: 'running',
      startedAt: now(),
      elapsedMs: 0,
      finalAnswer: '',
      error: null,
      events: [],
      seq: 0,
      subscribers: new Set(),
      roundResults: [],
      controller: new AbortController(),
    }
    runs.set(runId, run)
    prune()

    emit(run, {
      type: 'run-start',
      runId,
      question,
      provider,
      model,
      rounds,
      startedAt: run.startedAt,
    })

    // Fire and forget: the SSE stream carries progress. Nobody awaiting start()
    // depends on this promise; failures are recorded as run-error events.
    void (async () => {
      try {
        const result = await thinkRounds({
          llm,
          provider,
          model,
          question,
          rounds,
          systemPrompt,
          reasoningEffort,
          temperature,
          maxTokens,
          signal: run.controller.signal,
          emit: (event) => emit(run, event),
          now,
        })
        run.roundResults = result.rounds
        run.finalAnswer = result.finalAnswer
        run.status = result.stopped ? 'stopped' : 'done'
        run.elapsedMs = now() - run.startedAt
        emit(run, {
          type: 'run-end',
          status: run.status,
          rounds: run.rounds,
          elapsedMs: run.elapsedMs,
          finalAnswer: run.finalAnswer,
        })
      } catch (error) {
        run.status = 'error'
        run.error = error?.message ?? String(error)
        run.elapsedMs = now() - run.startedAt
        emit(run, { type: 'run-error', message: run.error })
        emit(run, { type: 'run-end', status: 'error', rounds: run.rounds, elapsedMs: run.elapsedMs, finalAnswer: run.finalAnswer, error: run.error })
      }
    })()

    return run
  }

  function stop(runId) {
    const run = runs.get(runId)
    if (!run) return null
    if (run.status !== 'running') return false
    run.controller.abort()
    return true
  }

  function getRun(runId) {
    const run = runs.get(runId)
    return run ? snapshot(run) : null
  }

  function listRuns() {
    return [...runs.values()].reverse().map(meta)
  }

  // Replays every buffered event with seq >= from synchronously, then keeps
  // the subscriber attached to live events. Returns { unsubscribe }.
  function subscribe(runId, from, onEvent) {
    const run = runs.get(runId)
    if (!run) return null
    const startSeq = Number.isFinite(from) && from > 0 ? Math.floor(from) : 0
    for (const event of run.events) {
      if (event.seq >= startSeq) onEvent(event)
    }
    run.subscribers.add(onEvent)
    return {
      unsubscribe() {
        run.subscribers.delete(onEvent)
      },
    }
  }

  return { start, stop, getRun, listRuns, subscribe, _runs: runs }
}

export function httpError(status, error, message) {
  const err = new Error(message || error)
  err.status = status
  err.error = error
  return err
}

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

// Pick a sensible default route: first provider (in listProviders order) that
// advertises models. Prefer a provider whose id mentions deepseek when present.
export async function resolveDefaultModel(llm) {
  if (typeof llm?.listProviders !== 'function' || typeof llm?.listModels !== 'function') return null
  let providers = []
  try {
    providers = llm.listProviders() ?? []
  } catch {
    return null
  }
  const ordered = [...providers].sort((a, b) => {
    const pa = /deepseek/i.test(String(a.id)) ? 0 : 1
    const pb = /deepseek/i.test(String(b.id)) ? 0 : 1
    return pa - pb
  })
  for (const provider of ordered) {
    try {
      const models = (await llm.listModels(provider.id)) ?? []
      if (models.length > 0) return { provider: provider.id, model: models[0].id }
    } catch {}
  }
  return null
}
