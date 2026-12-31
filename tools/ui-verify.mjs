#!/usr/bin/env node
// Minimal CDP UI check for the Continuous Thinking panel (no external deps).
// Usage: node tools/ui-verify.mjs <baseUrlWithToken> [outDir]
// Requires: chromium on PATH. Launches headless, opens the panel, asks a short
// question, waits for a final answer, saves screenshots.

import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import path from 'node:path'

const baseUrl = process.argv[2]
const outDir = process.argv[3] || '/tmp/ct-ui'
if (!baseUrl) {
  console.error('usage: node tools/ui-verify.mjs <baseUrlWithToken> [outDir]')
  process.exit(2)
}
mkdirSync(outDir, { recursive: true })
const userDir = '/tmp/ct-verify-chrome'
rmSync(userDir, { recursive: true, force: true })
const port = 9333 + Math.floor(Math.random() * 200)
const chrome = spawn('chromium', [
  '--headless=new',
  '--no-sandbox',
  '--disable-gpu',
  '--hide-scrollbars',
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${userDir}`,
  '--window-size=1400,1000',
  'about:blank',
], { stdio: 'ignore' })

async function getPageWs() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`)
      const list = await res.json()
      const page = list.find((t) => t.type === 'page')
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl
    } catch {}
    await sleep(250)
  }
  throw new Error('chromium devtools not reachable')
}

class Cdp {
  constructor(ws) {
    this.ws = ws
    this.id = 0
    this.pending = new Map()
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data)
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
      }
    })
  }
  send(method, params = {}) {
    const id = ++this.id
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async evaluate(expression, awaitPromise = true) {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text + ' ' + (result.exceptionDetails.exception?.description ?? ''))
    return result.result?.value
  }
}

const report = { ok: false, steps: [] }
const step = (name, detail) => {
  report.steps.push({ name, detail })
  console.log(`[ui-verify] ${name}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
}

try {
  const wsUrl = await getPageWs()
  const ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  const cdp = new Cdp(ws)
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 1000, deviceScaleFactor: 1, mobile: false })

  await cdp.send('Page.navigate', { url: baseUrl })
  await sleep(4000)
  step('loaded', await cdp.evaluate('document.title'))

  const hasRow = await cdp.evaluate(`(() => {
    const els = [...document.querySelectorAll('*')].filter(e => e.children.length === 0 && (e.textContent||'').trim() === '持续思考')
    return els.length
  })()`)
  step('sidebar_row_found', hasRow)

  if (!hasRow) throw new Error('sidebar row 持续思考 not found')

  await cdp.evaluate(`(() => {
    const els = [...document.querySelectorAll('*')].filter(e => e.children.length === 0 && (e.textContent||'').trim() === '持续思考')
    let node = els[0]
    while (node && node !== document.body) {
      const clickable = node.closest('button, [role="button"], a, li, div[tabindex]')
      if (clickable) { clickable.click(); return clickable.tagName }
      node = node.parentElement
    }
    els[0].click(); return 'raw'
  })()`)
  await sleep(2000)
  step('panel_open', await cdp.evaluate(`!!document.querySelector('textarea')`))

  const shot = async (name) => {
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' })
    const file = path.join(outDir, name)
    writeFileSync(file, Buffer.from(data, 'base64'))
    return file
  }
  report.before = await shot('01-panel.png')

  const typed = await cdp.evaluate(`(() => {
    const ta = document.querySelector('textarea')
    if (!ta) return 'no-textarea'
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
    setter.call(ta, '用两句话说明：为什么天是蓝的？')
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    return ta.value
  })()`)
  step('typed', typed)

  await sleep(300)
  const clicked = await cdp.evaluate(`(() => {
    const btn = [...document.querySelectorAll('button')].find(b => (b.textContent||'').includes('开始思考'))
    if (!btn) return 'no-button'
    btn.click()
    return 'clicked'
  })()`)
  step('submit', clicked)

  let finished = false
  let lastText = ''
  for (let i = 0; i < 300; i++) {
    await sleep(1000)
    const state = await cdp.evaluate(`(() => {
      const txt = document.body.innerText || ''
      const label = [...document.querySelectorAll('div')].find((d) => d.children.length === 0 && (d.textContent || '').trim() === '最终答案')
      const answer = label ? (label.nextElementSibling?.innerText || '').trim() : ''
      const hasAnswer = answer.length > 0
      return { len: txt.length, hasAnswer, answer, sample: txt.slice(-1200) }
    })()`)
    lastText = state.hasAnswer ? state.answer : state.sample
    if (state.hasAnswer) {
      finished = true
      break
    }
  }
  step('finished', finished)
  report.after = await shot('02-answer.png')
  writeFileSync(path.join(outDir, 'page-text.txt'), await cdp.evaluate('document.body.innerText'))
  report.sample = lastText
  report.ok = finished
  ws.close()
} catch (error) {
  report.error = String(error?.stack ?? error)
  console.error(error)
} finally {
  try { chrome.kill('SIGKILL') } catch {}
  writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2))
  console.log('[ui-verify] done', report.ok ? 'PASS' : 'FAIL', outDir)
  process.exit(report.ok ? 0 : 1)
}
