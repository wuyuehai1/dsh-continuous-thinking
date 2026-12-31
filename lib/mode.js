// Continuous Thinking — "should this task run in continuous mode?" decider.
//
// Pure, deterministic function: no I/O, no clock, no randomness. Given a task
// description and a few signals (risk, candidate count, explicit force) it
// returns the mode (normal | continuous), the number of rounds, and the
// human-readable reasons behind the decision.
//
// Rule version: v1. Bump DECIDE_RULE_VERSION whenever the keyword tables or
// thresholds change in a way that alters outputs.

import { normalizeRounds } from './engine.js'

export const DECIDE_RULE_VERSION = 'v1'

export const DEFAULT_CONTINUOUS_ROUNDS = 3
export const HIGH_RISK_ROUNDS = 5

// Thinking-class keywords (Chinese + English; English matched case-insensitively,
// on word boundaries, so "preview" does not hit "review").
export const THINKING_KEYWORDS = [
  '为什么', '根因', '诊断', '排查', '设计', '方案', '取舍', '权衡', '评估', '比较',
  '选哪个', '策略', '架构', '规划', '评审', '风险', '假设', '反例', '推理', '原理',
  '分析', '决策',
  'why', 'root cause', 'design', 'tradeoff', 'compare', 'strategy', 'architecture',
  'review', 'decide',
]

// Task-text keywords that make a continuous decision take the high-risk budget
// (5 rounds instead of 3).
export const HIGH_RISK_KEYWORDS = ['发布', '上线', '真钱', '扣款', '删', '权限', '迁移', '生产']

const isAscii = (kw) => /^[\x20-\x7e]+$/.test(kw)
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const ASCII_PATTERNS = new Map(
  THINKING_KEYWORDS.filter(isAscii).map((kw) => [
    kw,
    new RegExp(`\\b${escapeRegExp(kw).replace(/\s+/g, '\\s+')}\\b`, 'i'),
  ]),
)

function matchThinkingKeywords(text) {
  const matched = []
  for (const kw of THINKING_KEYWORDS) {
    if (isAscii(kw)) {
      if (ASCII_PATTERNS.get(kw).test(text)) matched.push(kw)
    } else if (text.includes(kw)) {
      matched.push(kw)
    }
  }
  return matched
}

function hasHighRiskWord(text) {
  return HIGH_RISK_KEYWORDS.some((kw) => text.includes(kw))
}

function hasExplicitRounds(value) {
  return value !== undefined && value !== null && value !== '' && Number.isFinite(Number(value))
}

// input: { task?: string, risk?: 'low'|'medium'|'high', candidates?: number,
//          rounds?: number (1..8), force?: 'normal'|'continuous' }
// returns { mode: 'normal'|'continuous', rounds, reasons: string[], rule: 'v1', explicit: boolean }
export function decideThinkingMode(input = {}) {
  const source = input !== null && typeof input === 'object' ? input : {}
  const task = typeof source.task === 'string' ? source.task : source.task == null ? '' : String(source.task)
  const risk = source.risk
  const force = source.force

  // 1) An explicit force wins over every signal.
  if (force === 'continuous' || force === 'normal') {
    if (force === 'continuous') {
      return {
        mode: 'continuous',
        rounds: normalizeRounds(hasExplicitRounds(source.rounds) ? source.rounds : DEFAULT_CONTINUOUS_ROUNDS),
        reasons: ['explicit: continuous'],
        rule: DECIDE_RULE_VERSION,
        explicit: true,
      }
    }
    return {
      mode: 'normal',
      rounds: 0,
      reasons: ['explicit: normal'],
      rule: DECIDE_RULE_VERSION,
      explicit: true,
    }
  }

  // 2) Signals, in a stable order: risk → candidates → thinking keywords.
  const reasons = []
  if (risk === 'high') {
    reasons.push('high-risk: 错了代价大（钱/权限/数据/发布/不可逆）')
  }
  const candidates = Number(source.candidates)
  if (candidates >= 2) {
    reasons.push(`candidates=${candidates}: 多候选取舍`)
  }
  const matched = matchThinkingKeywords(task)
  if (matched.length > 0) {
    reasons.push(`thinking-keywords: ${matched.join('、')}`)
  }

  // 3) No signal at all → normal.
  if (reasons.length === 0) {
    return {
      mode: 'normal',
      rounds: 0,
      reasons: ['no thinking signal: 默认普通模式'],
      rule: DECIDE_RULE_VERSION,
      explicit: false,
    }
  }

  // 4) Continuous: high-risk budget (5 rounds) unless caller pinned rounds.
  const highRisk = risk === 'high' || hasHighRiskWord(task)
  const defaultRounds = highRisk ? HIGH_RISK_ROUNDS : DEFAULT_CONTINUOUS_ROUNDS
  const rounds = normalizeRounds(hasExplicitRounds(source.rounds) ? source.rounds : defaultRounds)
  return {
    mode: 'continuous',
    rounds,
    reasons,
    rule: DECIDE_RULE_VERSION,
    explicit: false,
  }
}
