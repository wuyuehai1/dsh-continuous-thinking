// Continuous Thinking — host route registration.
//
// Routes (same-origin, registered on webServer):
//   GET  /api/continuous-thinking/models             → providers + models
//   POST /api/continuous-thinking/run                → start a run
//   GET  /api/continuous-thinking/run?runId=         → one run snapshot
//   GET  /api/continuous-thinking/stream?runId=&from=→ SSE event stream
//   POST /api/continuous-thinking/stop               → abort a run
//   GET  /api/continuous-thinking/runs               → recent runs
//   POST /api/continuous-thinking/decide             → decide normal vs continuous mode (pure, no model call)

import { authorizeRequest, isSameOriginRequest } from './auth.js'
import { createRuntime, isTerminalEvent } from './store.js'
import { decideThinkingMode } from './mode.js'

export const API_BASE = '/api/continuous-thinking'
const MAX_BODY_BYTES = 64 * 1024
const HEARTBEAT_MS = 15000

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
}

export function resolveWebServer(ctx) {
  try {
    if (ctx?.webServer) return ctx.webServer
  } catch {}
  try {
    if (typeof ctx?.get === 'function') {
      const ws = ctx.get('webServer')
      if (ws) return ws
    }
  } catch {}
  return null
}

export function resolveLlm(ctx) {
  try {
    if (ctx?.llm) return ctx.llm
  } catch {}
  try {
    if (typeof ctx?.get === 'function') {
      const llm = ctx.get('llm')
      if (llm) return llm
    }
  } catch {}
  return null
}

function sendJson(res, status, payload, extraHeaders = {}) {
  try {
    res.writeHead(status, { ...JSON_HEADERS, ...extraHeaders })
    res.end(JSON.stringify(payload))
  } catch {}
}

async function readJsonBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(Object.assign(new Error('body_too_large'), { status: 413, error: 'body_too_large' }))
        try {
          req.destroy()
        } catch {}
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (raw.trim() === '') return resolve({})
      try {
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(Object.assign(new Error('body must be a JSON object'), { status: 400, error: 'bad_request' }))
        }
        resolve(parsed)
      } catch {
        reject(Object.assign(new Error('invalid JSON body'), { status: 400, error: 'bad_request' }))
      }
    })
    req.on('error', (error) => reject(error))
  })
}

function methodNotAllowed(res, allow) {
  sendJson(res, 405, { ok: false, error: 'method_not_allowed', message: `allowed: ${allow}` }, { allow })
}

export function registerContinuousThinkingRoutes(ctx) {
  const webServer = resolveWebServer(ctx)
  if (!webServer || typeof webServer.register !== 'function') {
    try {
      ctx?.logger?.warn?.('[dsh-continuous-thinking] webServer unavailable; routes not registered')
    } catch {}
    return () => {}
  }
  const runtime = createRuntime({ get llm() { return resolveLlm(ctx) } })
  const disposers = []

  const guard = (req, res, method) => {
    const auth = authorizeRequest(ctx, req)
    if (!auth.ok) {
      sendJson(res, auth.status, { ok: false, error: auth.error, message: 'not authorized' })
      return false
    }
    if (method && req.method !== method) {
      methodNotAllowed(res, method)
      return false
    }
    if (!isSameOriginRequest(req)) {
      sendJson(res, 403, { ok: false, error: 'forbidden_origin', message: 'cross-origin request rejected' })
      return false
    }
    return true
  }

  const parseUrl = (req) => {
    try {
      return new URL(req.url, 'http://127.0.0.1')
    } catch {
      return null
    }
  }

  disposers.push(
    webServer.register({
      kind: 'exact',
      path: `${API_BASE}/models`,
      handler: async (req, res) => {
        try {
          if (!guard(req, res, null)) return
          if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD')
          const llm = resolveLlm(ctx)
          const payload = { ok: true, providers: [] }
          if (llm && typeof llm.listProviders === 'function') {
            let providers = []
            try {
              providers = llm.listProviders() ?? []
            } catch {}
            for (const provider of providers) {
              let models = []
              try {
                models = typeof llm.listModels === 'function' ? (await llm.listModels(provider.id)) ?? [] : []
              } catch {}
              payload.providers.push({
                id: String(provider.id),
                name: String(provider.name ?? provider.id),
                models: models.map((m) => ({ id: String(m.id), name: String(m.name ?? m.id) })),
              })
            }
          }
          // Sensible default for the UI: first provider that has models.
          const firstWithModels = payload.providers.find((p) => p.models.length > 0)
          if (firstWithModels) payload.default = { provider: firstWithModels.id, model: firstWithModels.models[0].id }
          sendJson(res, 200, payload)
        } catch (error) {
          sendJson(res, 500, { ok: false, error: 'internal_error', message: String(error?.message ?? error) })
        }
      },
    }),
  )

  disposers.push(
    webServer.register({
      kind: 'exact',
      path: `${API_BASE}/run`,
      handler: async (req, res) => {
        try {
          const url = parseUrl(req)
          if (req.method === 'GET' || req.method === 'HEAD') {
            if (!guard(req, res, null)) return
            const runId = url?.searchParams.get('runId') ?? ''
            if (runId === '') return sendJson(res, 400, { ok: false, error: 'bad_request', message: 'runId required' })
            const run = runtime.getRun(runId)
            if (!run) return sendJson(res, 404, { ok: false, error: 'not_found', message: 'unknown runId' })
            return sendJson(res, 200, { ok: true, run })
          }
          if (req.method !== 'POST') return methodNotAllowed(res, 'GET, POST')
          if (!guard(req, res, null)) return
          let body
          try {
            body = await readJsonBody(req)
          } catch (error) {
            return sendJson(res, error?.status ?? 400, { ok: false, error: error?.error ?? 'bad_request', message: String(error?.message ?? 'bad request') })
          }
          try {
            const run = await runtime.start(body)
            return sendJson(res, 201, { ok: true, runId: run.runId, rounds: run.rounds, provider: run.provider, model: run.model })
          } catch (error) {
            if (error?.status) {
              return sendJson(res, error.status, { ok: false, error: error.error ?? 'bad_request', message: error.message })
            }
            return sendJson(res, 500, { ok: false, error: 'internal_error', message: String(error?.message ?? error) })
          }
        } catch (error) {
          sendJson(res, 500, { ok: false, error: 'internal_error', message: String(error?.message ?? error) })
        }
      },
    }),
  )

  disposers.push(
    webServer.register({
      kind: 'exact',
      path: `${API_BASE}/stream`,
      handler: async (req, res) => {
        try {
          if (!guard(req, res, null)) return
          if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
          const url = parseUrl(req)
          if (!url) return sendJson(res, 400, { ok: false, error: 'bad_request', message: 'bad url' })
          const runId = url.searchParams.get('runId') ?? ''
          if (runId === '') return sendJson(res, 400, { ok: false, error: 'bad_request', message: 'runId required' })
          const fromRaw = Number(url.searchParams.get('from') ?? '0')
          const from = Number.isFinite(fromRaw) && fromRaw > 0 ? Math.floor(fromRaw) : 0
          if (runtime.getRun(runId) === null) {
            return sendJson(res, 404, { ok: false, error: 'not_found', message: 'unknown runId' })
          }

          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store',
            connection: 'keep-alive',
            'x-content-type-options': 'nosniff',
            'x-accel-buffering': 'no',
          })
          try {
            res.flushHeaders?.()
          } catch {}

          let closed = false
          let timer = null
          let subscription = null
          const close = () => {
            if (closed) return
            closed = true
            if (timer) clearInterval(timer)
            try {
              subscription?.unsubscribe?.()
            } catch {}
            try {
              res.end()
            } catch {}
          }
          let sawTerminal = false
          const writeEvent = (event) => {
            if (closed) return
            try {
              res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`)
            } catch {}
            if (isTerminalEvent(event)) {
              sawTerminal = true
              close()
            }
          }
          subscription = runtime.subscribe(runId, from, writeEvent)
          if (subscription === null) {
            close()
            return
          }
          if (sawTerminal) {
            try {
              subscription.unsubscribe?.()
            } catch {}
            return
          }
          timer = setInterval(() => {
            if (closed) return
            try {
              res.write(': ping\n\n')
            } catch {}
          }, HEARTBEAT_MS)
          timer.unref?.()
          if (sawTerminal) close()
          req.on?.('close', () => {
            closed = true
            if (timer) clearInterval(timer)
            try {
              subscription?.unsubscribe?.()
            } catch {}
          })
        } catch (error) {
          sendJson(res, 500, { ok: false, error: 'internal_error', message: String(error?.message ?? error) })
        }
      },
    }),
  )

  disposers.push(
    webServer.register({
      kind: 'exact',
      path: `${API_BASE}/stop`,
      handler: async (req, res) => {
        try {
          if (!guard(req, res, null)) return
          if (req.method !== 'POST') return methodNotAllowed(res, 'POST')
          let body
          try {
            body = await readJsonBody(req)
          } catch (error) {
            return sendJson(res, error?.status ?? 400, { ok: false, error: error?.error ?? 'bad_request', message: String(error?.message ?? 'bad request') })
          }
          const runId = typeof body.runId === 'string' ? body.runId : ''
          if (runId === '') return sendJson(res, 400, { ok: false, error: 'bad_request', message: 'runId required' })
          const stopped = runtime.stop(runId)
          if (stopped === null) return sendJson(res, 404, { ok: false, error: 'not_found', message: 'unknown runId' })
          return sendJson(res, 200, { ok: true, stopped })
        } catch (error) {
          sendJson(res, 500, { ok: false, error: 'internal_error', message: String(error?.message ?? error) })
        }
      },
    }),
  )

  disposers.push(
    webServer.register({
      kind: 'exact',
      path: `${API_BASE}/runs`,
      handler: async (req, res) => {
        try {
          if (!guard(req, res, null)) return
          if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD')
          sendJson(res, 200, { ok: true, runs: runtime.listRuns() })
        } catch (error) {
          sendJson(res, 500, { ok: false, error: 'internal_error', message: String(error?.message ?? error) })
        }
      },
    }),
  )

  disposers.push(
    webServer.register({
      kind: 'exact',
      path: `${API_BASE}/decide`,
      handler: async (req, res) => {
        try {
          if (!guard(req, res, null)) return
          if (req.method !== 'POST') return methodNotAllowed(res, 'POST')
          let body
          try {
            body = await readJsonBody(req)
          } catch (error) {
            return sendJson(res, error?.status ?? 400, { ok: false, error: error?.error ?? 'bad_request', message: String(error?.message ?? 'bad request') })
          }
          let decision
          try {
            decision = decideThinkingMode(body)
          } catch (error) {
            return sendJson(res, 400, { ok: false, error: 'bad_request', message: String(error?.message ?? error) })
          }
          return sendJson(res, 200, { ok: true, ...decision })
        } catch (error) {
          sendJson(res, 500, { ok: false, error: 'internal_error', message: String(error?.message ?? error) })
        }
      },
    }),
  )

  return () => {
    for (const dispose of disposers) {
      try {
        dispose?.()
      } catch {}
    }
  }
}
