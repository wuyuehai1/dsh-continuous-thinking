import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { decideThinkingMode, DECIDE_RULE_VERSION } from '../lib/mode.js'
import { registerContinuousThinkingRoutes, API_BASE } from '../lib/routes.js'

test('普通执行任务 → normal, rounds 0', () => {
  const d = decideThinkingMode({ task: '把 README 里这个单词改成 xxx 并跑一下测试' })
  assert.equal(d.mode, 'normal')
  assert.equal(d.rounds, 0)
  assert.equal(d.explicit, false)
  assert.equal(d.rule, 'v1')
  assert.equal(d.rule, DECIDE_RULE_VERSION)
  assert.deepEqual(d.reasons, ['no thinking signal: 默认普通模式'])
  // 空输入同样落到普通模式
  const empty = decideThinkingMode()
  assert.equal(empty.mode, 'normal')
  assert.equal(empty.rounds, 0)
})

test('含「根因」→ continuous, rounds 3, 命中关键词写进理由', () => {
  const d = decideThinkingMode({ task: '为什么这个测试在 CI 里失败，帮我找根因' })
  assert.equal(d.mode, 'continuous')
  assert.equal(d.rounds, 3)
  assert.equal(d.explicit, false)
  assert.equal(d.rule, 'v1')
  assert.ok(d.reasons.includes('thinking-keywords: 为什么、根因'), JSON.stringify(d.reasons))
  // 英文关键词大小写不敏感，且按词边界匹配（preview 不算 review）
  const en = decideThinkingMode({ task: 'Please REVIEW this DESIGN and compare two options' })
  assert.equal(en.mode, 'continuous')
  assert.ok(en.reasons.some((r) => r === 'thinking-keywords: design、compare、review'), JSON.stringify(en.reasons))
  const noHit = decideThinkingMode({ task: 'preview the rendered image' })
  assert.equal(noHit.mode, 'normal')
})

test('risk high → continuous, rounds 5；含高风险词但非 thinking 信号不单独触发', () => {
  const d = decideThinkingMode({ task: '把配置里的超时改成 10 秒', risk: 'high' })
  assert.equal(d.mode, 'continuous')
  assert.equal(d.rounds, 5)
  assert.equal(d.explicit, false)
  assert.ok(d.reasons.includes('high-risk: 错了代价大（钱/权限/数据/发布/不可逆）'))
  // 高风险词 + 思考关键词 → continuous 且 5 轮
  const word = decideThinkingMode({ task: '上线前评审一下这个改动' })
  assert.equal(word.mode, 'continuous')
  assert.equal(word.rounds, 5)
  assert.ok(word.reasons.some((r) => r.startsWith('thinking-keywords:')))
  // 只有高风险词、没有思考信号 → 仍是普通模式
  const onlyWord = decideThinkingMode({ task: '把这个文件发布到生产环境' })
  assert.equal(onlyWord.mode, 'normal')
  assert.equal(onlyWord.rounds, 0)
})

test('candidates >= 2 → continuous', () => {
  const d = decideThinkingMode({ task: '把 README 里这个单词改成 xxx', candidates: 2 })
  assert.equal(d.mode, 'continuous')
  assert.equal(d.rounds, 3)
  assert.equal(d.explicit, false)
  assert.ok(d.reasons.includes('candidates=2: 多候选取舍'), JSON.stringify(d.reasons))
  // 1 个候选不触发
  const one = decideThinkingMode({ task: '把 README 里这个单词改成 xxx', candidates: 1 })
  assert.equal(one.mode, 'normal')
  assert.equal(one.rounds, 0)
})

test('force 覆盖一切信号', () => {
  const forcedNormal = decideThinkingMode({ task: '为什么失败，找根因', risk: 'high', candidates: 5, force: 'normal' })
  assert.equal(forcedNormal.mode, 'normal')
  assert.equal(forcedNormal.rounds, 0)
  assert.equal(forcedNormal.explicit, true)
  assert.deepEqual(forcedNormal.reasons, ['explicit: normal'])

  const forcedContinuous = decideThinkingMode({ task: '把 README 里这个单词改成 xxx', force: 'continuous' })
  assert.equal(forcedContinuous.mode, 'continuous')
  assert.equal(forcedContinuous.rounds, 3)
  assert.equal(forcedContinuous.explicit, true)
  assert.deepEqual(forcedContinuous.reasons, ['explicit: continuous'])

  const forcedWithRounds = decideThinkingMode({ task: 'x', force: 'continuous', rounds: 6 })
  assert.equal(forcedWithRounds.rounds, 6)
})

test('rounds clamp 到 1..8', () => {
  assert.equal(decideThinkingMode({ task: 'x', force: 'continuous', rounds: 99 }).rounds, 8)
  assert.equal(decideThinkingMode({ task: 'x', force: 'continuous', rounds: 0 }).rounds, 1)
  assert.equal(decideThinkingMode({ task: 'x', force: 'continuous', rounds: -4 }).rounds, 1)
  assert.equal(decideThinkingMode({ task: '帮我看根因', rounds: 99 }).rounds, 8)
  assert.equal(decideThinkingMode({ task: '帮我看根因', rounds: 0 }).rounds, 1)
  // 显式 rounds 优先于高风险默认的 5 轮
  assert.equal(decideThinkingMode({ task: '帮我看根因', risk: 'high', rounds: 2 }).rounds, 2)
  assert.equal(decideThinkingMode({ task: '帮我看根因', risk: 'high' }).rounds, 5)
  assert.equal(decideThinkingMode({ task: '帮我看根因' }).rounds, 3)
})

async function startDecideServer() {
  const handlers = new Map()
  const dispose = registerContinuousThinkingRoutes({
    webServer: {
      register({ path, handler }) {
        handlers.set(path, handler)
        return () => handlers.delete(path)
      },
    },
  })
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
  return {
    base: `http://127.0.0.1:${port}${API_BASE}`,
    close: () =>
      new Promise((resolve) => {
        dispose()
        server.close(resolve)
      }),
  }
}

test('POST /decide 走通：200 {ok:true, ...decision}；坏 body → 400；GET → 405', async () => {
  const s = await startDecideServer()
  try {
    const res = await fetch(`${s.base}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: '为什么这个测试在 CI 里失败，帮我找根因', risk: 'high' }),
    })
    assert.equal(res.status, 200)
    const json = await res.json()
    assert.equal(json.ok, true)
    assert.equal(json.mode, 'continuous')
    assert.equal(json.rounds, 5)
    assert.equal(json.rule, 'v1')
    assert.equal(json.explicit, false)
    assert.ok(Array.isArray(json.reasons) && json.reasons.length >= 2)

    // 空 body（无任务）→ 普通模式，不是错误
    const empty = await fetch(`${s.base}/decide`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    assert.equal(empty.status, 200)
    assert.equal((await empty.json()).mode, 'normal')

    // 非法 JSON → 400 bad_request
    const bad = await fetch(`${s.base}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    })
    assert.equal(bad.status, 400)
    const badJson = await bad.json()
    assert.equal(badJson.ok, false)
    assert.equal(badJson.error, 'bad_request')

    // 非 POST → 405
    const wrongMethod = await fetch(`${s.base}/decide`)
    assert.equal(wrongMethod.status, 405)

    // 跨源 → 403
    const crossOrigin = await fetch(`${s.base}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
      body: JSON.stringify({ task: '根因' }),
    })
    assert.equal(crossOrigin.status, 403)
  } finally {
    await s.close()
  }
})
