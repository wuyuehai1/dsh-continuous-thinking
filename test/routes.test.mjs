import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { registerContinuousThinkingRoutes, API_BASE } from '../lib/routes.js'

function makeLlm({ slowMs = 0 } = {}) {
  const calls = []
  return {
    calls,
    listProviders: () => [
      { id: 'other', name: 'Other' },
      { id: 'deepseek-account', name: 'DeepSeek Account' },
    ],
    async listModels(provider) {
      if (provider === 'deepseek-account') return [{ provider, id: 'deepseek-flash', name: 'deepseek-flash' }]
      return []
    },
    stream(options) {
      calls.push(options)
      const n = calls.length
      async function* gen() {
        const delay = (ms) => new Promise((r) => setTimeout(r, ms))
        if (slowMs > 0) await delay(slowMs)
        if (slowMs > 5000) {
          yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'aborted' } } }
          return
        }
        yield { type: 'reasoning-delta', index: 0, text: `round${n}-reasoning` }
        yield { type: 'text-delta', index: 1, text: `round${n}-answer` }
        yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
      return gen()
    },
  }
}

async function startServer({ slowMs = 0 } = {}) {
  const handlers = new Map()
  const llm = makeLlm({ slowMs })
  const ctx = {
    llm,
    webServer: {
      register({ path, handler }) {
        handlers.set(path, handler)
        return () => handlers.delete(path)
      },
    },
  }
  const dispose = registerContinuousThinkingRoutes(ctx)
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const handler = handlers.get(url.pathname)
    if (!handler) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'no_route' }))
      return
    }
    Promise.resolve(handler(req, res)).catch((error) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}${API_BASE}`
  return {
    llm,
    server,
    base,
    handlers,
    close: () =>
      new Promise((resolve) => {
        dispose()
        server.close(resolve)
      }),
  }
}

function readSse(url, { headers = {}, onEvent } = {}) {
  return new Promise((resolve, reject) => {
    const events = []
    const req = http.get(url, { headers }, (res) => {
      if (res.statusCode !== 200) {
        let body = ''
        res.on('data', (c) => (body += c))
        res.on('end', () => resolve({ status: res.statusCode, body, events }))
        return
      }
      let buffer = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        buffer += chunk
        let idx
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, idx)
          buffer = buffer.slice(idx + 2)
          const dataLine = frame.split('\n').find((l) => l.startsWith('data: '))
          if (!dataLine) continue
          const event = JSON.parse(dataLine.slice(6))
          events.push(event)
          onEvent?.(event, req)
        }
      })
      res.on('end', () => resolve({ status: 200, events }))
    })
    req.on('error', reject)
  })
}

test('GET /models lists providers and picks a default with models', async () => {
  const s = await startServer()
  try {
    const res = await fetch(`${s.base}/models`)
    const json = await res.json()
    assert.equal(res.status, 200)
    assert.equal(json.ok, true)
    assert.equal(json.providers.length, 2)
    assert.deepEqual(json.default, { provider: 'deepseek-account', model: 'deepseek-flash' })
    assert.deepEqual(json.providers[0].models, [])
  } finally {
    await s.close()
  }
})

test('POST /run → SSE stream → snapshot; two rounds', async () => {
  const s = await startServer()
  try {
    const startRes = await fetch(`${s.base}/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: '为什么天空是蓝的？', rounds: 2 }),
    })
    const startJson = await startRes.json()
    assert.equal(startRes.status, 201)
    assert.equal(startJson.ok, true)
    assert.equal(startJson.provider, 'deepseek-account')
    assert.equal(startJson.model, 'deepseek-flash')
    assert.match(startJson.runId, /^ct-/)

    const { status, events } = await readSse(`${s.base}/stream?runId=${encodeURIComponent(startJson.runId)}`)
    assert.equal(status, 200)
    const types = events.map((e) => e.type)
    assert.equal(types[0], 'run-start')
    assert.equal(types[1], 'round-start')
    assert.equal(types[types.length - 1], 'run-end')
    assert.equal(events.filter((e) => e.type === 'round-start').length, 2)
    assert.equal(events.filter((e) => e.type === 'round-end').length, 2)
    assert.equal(events.filter((e) => e.type === 'text-delta').map((e) => e.text).join(''), 'round1-answerround2-answer')
    const end = events[events.length - 1]
    assert.equal(end.status, 'done')
    assert.equal(end.finalAnswer, 'round2-answer')
    assert.ok(events.every((e, i) => e.seq === i), 'seq is contiguous from 0')

    const snap = await (await fetch(`${s.base}/run?runId=${encodeURIComponent(startJson.runId)}`)).json()
    assert.equal(snap.ok, true)
    assert.equal(snap.run.status, 'done')
    assert.equal(snap.run.roundResults.length, 2)
    assert.equal(snap.run.roundResults[0].reasoning, 'round1-reasoning')
    assert.equal(snap.run.finalAnswer, 'round2-answer')

    const runs = await (await fetch(`${s.base}/runs`)).json()
    assert.equal(runs.ok, true)
    assert.equal(runs.runs[0].runId, startJson.runId)
  } finally {
    await s.close()
  }
})

test('SSE replay with ?from= resumes at the given seq', async () => {
  const s = await startServer()
  try {
    const startJson = await (
      await fetch(`${s.base}/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ question: 'Q', rounds: 1 }),
      })
    ).json()
    // Wait for completion, then replay from seq 3.
    await readSse(`${s.base}/stream?runId=${encodeURIComponent(startJson.runId)}`)
    const { events } = await readSse(`${s.base}/stream?runId=${encodeURIComponent(startJson.runId)}&from=3`)
    assert.ok(events.length > 0)
    assert.equal(events[0].seq, 3)
    assert.equal(events[events.length - 1].type, 'run-end')
  } finally {
    await s.close()
  }
})

test('POST /run validation: missing question → 400; unknown runId → 404', async () => {
  const s = await startServer()
  try {
    const bad = await fetch(`${s.base}/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rounds: 2 }),
    })
    const badJson = await bad.json()
    assert.equal(bad.status, 400)
    assert.equal(badJson.error, 'bad_request')

    const unknown = await fetch(`${s.base}/run?runId=ct-nope`)
    assert.equal(unknown.status, 404)
    const unknownStream = await readSse(`${s.base}/stream?runId=ct-nope`)
    assert.equal(unknownStream.status, 404)
  } finally {
    await s.close()
  }
})

test('POST /stop aborts a running run and ends the stream as stopped', async () => {
  const s = await startServer({ slowMs: 300 })
  try {
    const startJson = await (
      await fetch(`${s.base}/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ question: 'Q', rounds: 3, model: 'deepseek-flash', provider: 'deepseek-account' }),
      })
    ).json()
    const stopTimer = setTimeout(() => {
      fetch(`${s.base}/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ runId: startJson.runId }),
      }).catch(() => {})
    }, 50)
    const { events } = await readSse(`${s.base}/stream?runId=${encodeURIComponent(startJson.runId)}`)
    clearTimeout(stopTimer)
    const end = events[events.length - 1]
    assert.equal(end.type, 'run-end')
    assert.equal(end.status, 'stopped')
  } finally {
    await s.close()
  }
})

test('cross-origin POST is rejected with 403', async () => {
  const s = await startServer()
  try {
    const res = await fetch(`${s.base}/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
      body: JSON.stringify({ question: 'Q' }),
    })
    assert.equal(res.status, 403)
    const json = await res.json()
    assert.equal(json.error, 'forbidden_origin')
  } finally {
    await s.close()
  }
})

test('method not allowed → 405', async () => {
  const s = await startServer()
  try {
    const res = await fetch(`${s.base}/models`, { method: 'POST', body: '{}' })
    assert.equal(res.status, 405)
  } finally {
    await s.close()
  }
})
