#!/usr/bin/env node
// CLI wrapper around lib/mode.js: prints the decideThinkingMode() result as JSON.
//
// Usage:
//   node tools/decide-mode.mjs "<task description>" [--risk low|medium|high]
//        [--candidates N] [--rounds N] [--force normal|continuous]

import { decideThinkingMode } from '../lib/mode.js'

const USAGE = `用法: node tools/decide-mode.mjs "<任务描述>" [--risk low|medium|high] [--candidates N] [--rounds N] [--force normal|continuous]

示例:
  node tools/decide-mode.mjs "为什么这个测试在 CI 里失败，帮我找根因"
  node tools/decide-mode.mjs "把 README 里这个单词改成 xxx 并跑一下测试"
  node tools/decide-mode.mjs "上线前评审这个迁移方案" --risk high --rounds 5
`

function fail(message) {
  process.stderr.write(`${message}\n\n${USAGE}`)
  process.exit(2)
}

const argv = process.argv.slice(2)
const input = {}
const positional = []

function takeValue(flag, i) {
  const next = argv[i + 1]
  if (next === undefined || next.startsWith('--')) fail(`${flag} 需要一个值`)
  return next
}

for (let i = 0; i < argv.length; i++) {
  const arg = argv[i]
  if (arg === '-h' || arg === '--help') {
    process.stdout.write(USAGE)
    process.exit(0)
  }
  if (arg === '--risk' || arg.startsWith('--risk=')) {
    const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : takeValue('--risk', i++)
    if (!['low', 'medium', 'high'].includes(value)) fail(`--risk 只能是 low | medium | high，收到: ${value}`)
    input.risk = value
  } else if (arg === '--candidates' || arg.startsWith('--candidates=')) {
    const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : takeValue('--candidates', i++)
    if (!Number.isFinite(Number(value))) fail(`--candidates 需要数字，收到: ${value}`)
    input.candidates = Number(value)
  } else if (arg === '--rounds' || arg.startsWith('--rounds=')) {
    const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : takeValue('--rounds', i++)
    if (!Number.isFinite(Number(value))) fail(`--rounds 需要数字，收到: ${value}`)
    input.rounds = Number(value)
  } else if (arg === '--force' || arg.startsWith('--force=')) {
    const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : takeValue('--force', i++)
    if (!['normal', 'continuous'].includes(value)) fail(`--force 只能是 normal | continuous，收到: ${value}`)
    input.force = value
  } else if (arg.startsWith('--')) {
    fail(`未知参数: ${arg}`)
  } else {
    positional.push(arg)
  }
}

const task = positional.join(' ').trim()
if (task === '') fail('缺少任务描述（第一个位置参数）')
input.task = task

const decision = decideThinkingMode(input)
process.stdout.write(`${JSON.stringify(decision, null, 2)}\n`)
