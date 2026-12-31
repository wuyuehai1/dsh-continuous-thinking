import test from 'node:test'
import assert from 'node:assert/strict'
import { buildUserText, normalizeRounds, thinkRounds } from '../lib/engine.js'

function scriptedLlm(scripts) {
  const calls = []
  return {
    calls,
    stream(options) {
      calls.push(options)
      const script = scripts.shift() ?? { reasoning: 'think', text: 'answer' }
      async function* gen() {
        if (script.reasoning) {
          yield { type: 'block-start', index: 0, blockType: 'reasoning' }
          for (const piece of script.reasoning.match(/.{1,4}/gu) ?? []) yield { type: 'reasoning-delta', index: 0, text: piece }
          yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: script.reasoning } }
        }
        if (script.text) {
          for (const piece of script.text.match(/.{1,4}/gu) ?? []) yield { type: 'text-delta', index: 1, text: piece }
        }
        yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 } }
        yield { type: 'finish', reason: script.reason === 'error' ? { kind: 'error', failure: { message: script.failure ?? 'boom' } } : { kind: 'stop' } }
      }
      return gen()
    },
  }
}

test('normalizeRounds clamps 1..8 and falls back to 3', () => {
  assert.equal(normalizeRounds(undefined), 3)
  assert.equal(normalizeRounds(0), 1)
  assert.equal(normalizeRounds(99), 8)
  assert.equal(normalizeRounds('4.6'), 5)
})

test('buildUserText: round 1 is the question; later rounds carry prior reasoning + nudge', () => {
  assert.equal(buildUserText({ question: '为什么天空是蓝的？', prior: [], round: 1, total: 3 }), '为什么天空是蓝的？')
  const text = buildUserText({
    question: '为什么天空是蓝的？',
    prior: [{ round: 1, reasoning: '瑞利散射', text: '因为短波散射更强' }],
    round: 2,
    total: 3,
  })
  assert.match(text, /瑞利散射/)
  assert.match(text, /因为短波散射更强/)
  assert.match(text, /继续思考（第 2 \/ 3 轮）/)
  assert.match(text, /为什么天空是蓝的？/)
})

test('thinkRounds runs N rounds, threads prior output into the next request, last text is final', async () => {
  const llm = scriptedLlm([
    { reasoning: 'r1', text: 'a1' },
    { reasoning: 'r2', text: 'a2' },
  ])
  const events = []
  const result = await thinkRounds({
    llm,
    provider: 'p',
    model: 'm',
    question: 'Q',
    rounds: 2,
    systemPrompt: 'SYS',
    maxTokens: 256,
    emit: (e) => events.push(e),
  })
  assert.equal(llm.calls.length, 2)
  assert.equal(llm.calls[0].messages[0].content[0].text, 'Q')
  assert.equal(llm.calls[0].system, 'SYS')
  assert.equal(llm.calls[0].maxTokens, 256)
  assert.match(llm.calls[1].messages[0].content[0].text, /r1/)
  assert.match(llm.calls[1].messages[0].content[0].text, /a1/)
  assert.match(llm.calls[1].messages[0].content[0].text, /继续思考/)

  assert.deepEqual(
    events.filter((e) => e.type === 'round-start').map((e) => e.round),
    [1, 2],
  )
  assert.equal(events.filter((e) => e.type === 'reasoning-delta').map((e) => e.text).join('').startsWith('r1'), true)
  assert.equal(events.filter((e) => e.type === 'text-delta').map((e) => e.text).join(''), 'a1a2')
  const roundEnds = events.filter((e) => e.type === 'round-end')
  assert.equal(roundEnds.length, 2)
  assert.equal(roundEnds[0].usage.outputTokens, 4)
  assert.equal(result.finalAnswer, 'a2')
  assert.equal(result.rounds.length, 2)
  assert.equal(result.stopped, false)
})

test('thinkRounds throws on a model error finish', async () => {
  const llm = scriptedLlm([{ reasoning: '', text: '', reason: 'error', failure: 'rate limited' }])
  await assert.rejects(
    () =>
      thinkRounds({
        llm,
        provider: 'p',
        model: 'm',
        question: 'Q',
        rounds: 1,
        systemPrompt: 'SYS',
        emit: () => {},
      }),
    /rate limited/,
  )
})

test('thinkRounds stops early when the signal aborts between rounds', async () => {
  const controller = new AbortController()
  const llm = scriptedLlm([
    { reasoning: 'r1', text: 'a1' },
    { reasoning: 'r2', text: 'a2' },
  ])
  const events = []
  const result = await thinkRounds({
    llm,
    provider: 'p',
    model: 'm',
    question: 'Q',
    rounds: 5,
    systemPrompt: 'SYS',
    signal: controller.signal,
    emit: (e) => {
      events.push(e)
      if (e.type === 'round-end' && e.round === 1) controller.abort()
    },
  })
  assert.equal(llm.calls.length, 1)
  assert.equal(result.stopped, true)
  assert.equal(result.finalAnswer, 'a1')
})

test('cut-off round (max-tokens, no text) falls back to last non-empty text; default maxTokens is 8192', async () => {
  const calls = []
  const llm = {
    calls,
    stream(options) {
      calls.push(options)
      const n = calls.length
      const reply = n === 1
        ? { reasoning: 'r1', text: 'first answer' }
        : { reasoning: 'r2 long reasoning without text', text: '' }
      async function* gen() {
        yield { type: 'reasoning-delta', index: 0, text: reply.reasoning }
        if (reply.text) yield { type: 'text-delta', index: 1, text: reply.text }
        yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 } }
        yield { type: 'finish', reason: { kind: reply.text ? 'stop' : 'max-tokens' } }
      }
      return gen()
    },
  }
  const events = []
  const result = await thinkRounds({
    llm,
    provider: 'p',
    model: 'm',
    question: 'Q',
    rounds: 2,
    emit: (e) => events.push(e),
  })
  assert.equal(calls[0].maxTokens, 8192)
  assert.equal(result.rounds.length, 2)
  assert.equal(result.rounds[1].text, '')
  assert.equal(result.finalAnswer, 'first answer')
  assert.equal(events.find((e) => e.type === 'round-end' && e.round === 2).finishKind, 'max-tokens')
})
