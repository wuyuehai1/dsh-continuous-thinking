// Continuous Thinking — request fence.
// Policy (defense in depth; route handlers never rely on the UI):
//   1. Loopback socket + loopback Host header  → allowed (local dev / CLI).
//   2. DSH session (connection service)        → delegated.
//   3. Everything else                         → 401.
// Same-origin: a foreign Origin header on a state-changing request is 403.

export function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false
  let value = address.trim().toLowerCase()
  if (value.startsWith('::ffff:')) value = value.slice(7)
  if (value === '::1') return true
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value)
}

export function isLoopbackHost(hostHeader) {
  if (typeof hostHeader !== 'string') return false
  let host = hostHeader.trim().toLowerCase()
  if (host === '') return false
  if (host.startsWith('[')) {
    const end = host.indexOf(']')
    if (end === -1) return false
    host = host.slice(1, end)
  } else {
    const colon = host.lastIndexOf(':')
    if (colon !== -1 && host.indexOf(':') === colon) host = host.slice(0, colon)
  }
  return host === 'localhost' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}

export function isLoopbackRequest(req) {
  const remote = req?.socket?.remoteAddress ?? req?.connection?.remoteAddress ?? ''
  const host = req?.headers?.host ?? req?.headers?.[':authority'] ?? ''
  return isLoopbackAddress(remote) && isLoopbackHost(host)
}

function resolveConnection(ctx) {
  try {
    const direct = ctx?.connection
    if (direct && (typeof direct.requestRejection === 'function' || typeof direct.isAuthenticated === 'function')) return direct
  } catch {}
  try {
    const viaGet = typeof ctx?.get === 'function' ? ctx.get('connection') : undefined
    if (viaGet && (typeof viaGet.requestRejection === 'function' || typeof viaGet.isAuthenticated === 'function')) return viaGet
  } catch {}
  return undefined
}

// Returns { ok: true, via } or { ok: false, status, error }.
export function authorizeRequest(ctx, req) {
  if (isLoopbackRequest(req)) return { ok: true, via: 'loopback' }
  const connection = resolveConnection(ctx)
  if (connection) {
    if (typeof connection.requestRejection === 'function') {
      try {
        const rejection = connection.requestRejection(req)
        if (rejection === undefined) return { ok: true, via: 'dsh-session' }
        const status = rejection === 403 ? 403 : 401
        return { ok: false, status, error: status === 403 ? 'forbidden_authority' : 'unauthenticated' }
      } catch {}
    } else if (typeof connection.isAuthenticated === 'function') {
      try {
        const secure = ctx?.webServer?.protocol === 'https:'
        if (connection.isAuthenticated(req, secure)) return { ok: true, via: 'dsh-session' }
      } catch {}
    }
  }
  return { ok: false, status: 401, error: 'unauthenticated' }
}

// A foreign Origin is rejected; a missing Origin (curl / same-origin GET) is fine.
export function isSameOriginRequest(req) {
  const origin = req?.headers?.origin
  if (typeof origin !== 'string' || origin === '') return true
  const host = req?.headers?.host
  if (typeof host !== 'string' || host === '') return false
  try {
    const parsed = new URL(origin)
    return parsed.host.toLowerCase() === host.trim().toLowerCase()
  } catch {
    return false
  }
}
