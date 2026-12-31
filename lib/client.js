// Continuous Thinking client half — sidebar row + main panel (DSH web, platform "web").
//
// Contract (docs/API.md §Client panel contract):
//   - entry: window.__ModuleLoader__.load({ id:'dsh-continuous-thinking', factory:(require)=>... })
//   - sidebar row {name:'sidebar.panellist', id:'continuous-thinking', order:31, label:()=>'持续思考'}
//   - main panel {name:'main', key:'continuous-thinking'}
//   - POST /api/continuous-thinking/run -> EventSource /api/continuous-thinking/stream?runId=&from=0
//   - SSE frames carry only `id:` + `data:`; the event type is the JSON `type` field (onmessage + JSON.parse).
//   - only react (+ optional react/jsx-runtime) via require; native fetch / EventSource; no external packages.
//   - every string is React-escaped; no dangerouslySetInnerHTML, no secrets, degrade instead of crash.

window.__ModuleLoader__.load({
  id: 'dsh-continuous-thinking',
  factory: (require) => {
    const react = require('react')
    let jsx = null
    try {
      jsx = require('react/jsx-runtime')
    } catch {
      jsx = null
    }

    const { useState, useEffect, useCallback, useRef } = react

    const PANEL_ID = 'continuous-thinking'
    const API = {
      models: '/api/continuous-thinking/models',
      run: '/api/continuous-thinking/run',
      stream: '/api/continuous-thinking/stream',
      stop: '/api/continuous-thinking/stop',
      runs: '/api/continuous-thinking/runs',
    }
    const C = {
      text: 'var(--dsw-alias-text-primary, #e8eaed)',
      dim: 'var(--dsw-alias-text-secondary, #9aa0a6)',
      border: 'var(--dsw-alias-border-secondary, #2a2d33)',
      borderSoft: 'var(--dsw-alias-border-tertiary, #22242a)',
      surface: 'var(--dsw-alias-surface-default, #16181d)',
      surface2: 'var(--dsw-alias-surface-secondary, #1b1e24)',
      fill2: 'var(--dsw-alias-fill-secondary, #26282e)',
      mono: 'var(--dsw-alias-font-family-mono, monospace)',
      accent: '#3b82f6',
      good: '#16a34a',
      warn: '#d97706',
      bad: '#dc2626',
    }
    const STATUS = {
      running: { label: '持续思考中', color: C.accent },
      done: { label: '已完成', color: C.good },
      stopped: { label: '已停止', color: C.warn },
      error: { label: '出错', color: C.bad },
    }
    const MAX_ROUNDS = 8
    const MAX_QUESTION = 8000
    const MODEL_SEP = '\u0001'

    // ---------------------------------------------------------------- jsx

    function h(type, props, ...children) {
      if (jsx && typeof jsx.jsx === 'function') {
        if (children.length === 1) return jsx.jsx(type, { ...props, children: children[0] }, undefined)
        if (children.length > 1) {
          const withChildren = { ...props, children }
          return typeof jsx.jsxs === 'function'
            ? jsx.jsxs(type, withChildren, undefined)
            : jsx.jsx(type, withChildren, undefined)
        }
        return jsx.jsx(type, props, undefined)
      }
      return react.createElement(type, props, ...children)
    }

    // ------------------------------------------------------------ helpers

    const clampRounds = (v) => Math.min(MAX_ROUNDS, Math.max(1, Math.round(Number(v) || 3)))

    function fmtElapsed(ms) {
      const n = Number(ms)
      if (!Number.isFinite(n) || n < 0) return '0.0 秒'
      const s = n / 1000
      if (s < 60) return `${s < 10 ? s.toFixed(1) : String(Math.round(s))} 秒`
      const m = Math.floor(s / 60)
      const rem = Math.round(s % 60)
      return `${m} 分 ${rem} 秒`
    }

    function fmtClock(value) {
      const ms = Number(value)
      if (!Number.isFinite(ms) || ms <= 0) return '—'
      const d = new Date(ms)
      const pad = (n) => String(n).padStart(2, '0')
      return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    }

    const modelKey = (m) => `${m.provider}${MODEL_SEP}${m.id}`

    function emptyRun(info) {
      return {
        runId: String(info.runId ?? ''),
        question: info.question ?? '',
        provider: info.provider ?? '',
        model: info.model ?? '',
        status: 'running',
        startedAt: Number.isFinite(Number(info.startedAt)) ? Number(info.startedAt) : Date.now(),
        elapsedMs: 0,
        totalRounds: Number.isFinite(Number(info.totalRounds)) ? Number(info.totalRounds) : 0,
        rounds: [],
        finalAnswer: '',
        error: null,
      }
    }

    function ensureRound(rounds, n) {
      if (rounds.some((r) => r.round === n)) return rounds
      return [
        ...rounds,
        { round: n, reasoning: '', text: '', elapsedMs: null, usage: null, finishKind: null, done: false },
      ].sort((a, b) => a.round - b.round)
    }

    function applyEvent(run, ev) {
      const base = run ?? emptyRun({ runId: ev.runId ?? '', startedAt: Date.now() })
      const t = ev.type
      if (t === 'run-start') {
        return {
          ...base,
          runId: ev.runId ? String(ev.runId) : base.runId,
          question: typeof ev.question === 'string' ? ev.question : base.question,
          provider: ev.provider != null ? String(ev.provider) : base.provider,
          model: ev.model != null ? String(ev.model) : base.model,
          totalRounds: Number.isFinite(Number(ev.rounds)) ? Number(ev.rounds) : base.totalRounds,
          status: 'running',
        }
      }
      if (t === 'round-start') {
        const n = Number(ev.round) || 1
        const total = Number.isFinite(Number(ev.total)) ? Number(ev.total) : base.totalRounds
        const rounds = ensureRound(base.rounds, n).map((r) => (r.round === n ? { ...r, done: false } : r))
        return { ...base, rounds, totalRounds: total || base.totalRounds }
      }
      if (t === 'reasoning-delta') {
        const n = Number(ev.round) || 1
        const chunk = typeof ev.text === 'string' ? ev.text : ''
        const rounds = ensureRound(base.rounds, n).map((r) =>
          r.round === n ? { ...r, reasoning: r.reasoning + chunk } : r,
        )
        return { ...base, rounds }
      }
      if (t === 'text-delta') {
        const n = Number(ev.round) || 1
        const chunk = typeof ev.text === 'string' ? ev.text : ''
        const rounds = ensureRound(base.rounds, n).map((r) => (r.round === n ? { ...r, text: r.text + chunk } : r))
        return { ...base, rounds }
      }
      if (t === 'round-end') {
        const n = Number(ev.round) || 1
        const rounds = ensureRound(base.rounds, n).map((r) =>
          r.round === n
            ? {
                ...r,
                done: true,
                elapsedMs: Number.isFinite(Number(ev.elapsedMs)) ? Number(ev.elapsedMs) : r.elapsedMs,
                usage: ev.usage && typeof ev.usage === 'object' ? ev.usage : r.usage,
                finishKind: ev.finishKind != null ? String(ev.finishKind) : r.finishKind,
              }
            : r,
        )
        return { ...base, rounds }
      }
      if (t === 'run-end') {
        const status = ev.status === 'stopped' || ev.status === 'error' ? ev.status : 'done'
        const message =
          status === 'error'
            ? (ev.message != null ? String(ev.message) : (base.error || '运行出错'))
            : base.error
        return {
          ...base,
          status,
          elapsedMs: Number.isFinite(Number(ev.elapsedMs)) ? Number(ev.elapsedMs) : base.elapsedMs,
          finalAnswer: typeof ev.finalAnswer === 'string' ? ev.finalAnswer : base.finalAnswer,
          error: message,
        }
      }
      if (t === 'run-error') {
        return { ...base, status: 'error', error: ev.message != null ? String(ev.message) : '运行出错' }
      }
      return base
    }

    function runFromRecord(record) {
      const list = Array.isArray(record?.rounds) ? record.rounds : []
      const rounds = list
        .map((r, i) => ({
          round: Number.isFinite(Number(r?.round)) ? Number(r.round) : i + 1,
          reasoning: typeof r?.reasoning === 'string' ? r.reasoning : '',
          text: typeof r?.text === 'string' ? r.text : '',
          elapsedMs: Number.isFinite(Number(r?.elapsedMs)) ? Number(r.elapsedMs) : null,
          usage: r?.usage && typeof r.usage === 'object' ? r.usage : null,
          finishKind: r?.finishKind != null ? String(r.finishKind) : null,
          done: true,
        }))
        .sort((a, b) => a.round - b.round)
      let error = null
      if (record?.error) {
        if (typeof record.error === 'string') error = record.error
        else if (typeof record.error === 'object' && record.error.message != null) error = String(record.error.message)
        else error = JSON.stringify(record.error)
      }
      return {
        runId: String(record?.runId ?? ''),
        question: typeof record?.question === 'string' ? record.question : '',
        provider: String(record?.provider ?? ''),
        model: String(record?.model ?? ''),
        status: STATUS[record?.status] ? record.status : 'done',
        startedAt: Number.isFinite(Number(record?.startedAt)) ? Number(record.startedAt) : null,
        elapsedMs: Number.isFinite(Number(record?.elapsedMs)) ? Number(record.elapsedMs) : 0,
        totalRounds: rounds.length,
        rounds,
        finalAnswer: typeof record?.finalAnswer === 'string' ? record.finalAnswer : '',
        error,
      }
    }

    const selectStyle = {
      fontSize: 12,
      padding: '4px 8px',
      borderRadius: 7,
      border: `1px solid ${C.border}`,
      background: C.surface,
      color: C.text,
    }
    const fieldLabel = {
      display: 'inline-flex',
      alignItems: 'center',
      gap: 6,
      fontSize: 12,
      color: C.dim,
    }
    const blockLabel = { fontSize: 11, color: C.dim, marginBottom: 4 }

    const primaryBtn = (disabled) => ({
      cursor: disabled ? 'default' : 'pointer',
      padding: '6px 16px',
      borderRadius: 8,
      fontSize: 13,
      fontWeight: 600,
      border: 'none',
      background: disabled ? C.fill2 : C.accent,
      color: disabled ? C.dim : '#ffffff',
    })
    const ghostBtn = (disabled) => ({
      cursor: disabled ? 'default' : 'pointer',
      padding: '6px 14px',
      borderRadius: 8,
      fontSize: 13,
      border: `1px solid ${C.border}`,
      background: 'transparent',
      color: disabled ? C.dim : C.text,
    })

    // -------------------------------------------------------- subviews

    function RoundBlock({ entry, total, open, onToggle }) {
      const streaming = !entry.done
      const summary = String(entry.text || entry.reasoning || '')
        .replace(/\s+/g, ' ')
        .trim()
      const label =
        `第 ${entry.round} 轮思考` + (total ? ` / 共 ${total} 轮` : '')
      const collapsedText = summary ? `结论：${summary}` : (streaming ? '思考中…' : '（无输出）')
      return h(
        'div',
        {
          style: {
            border: `1px solid ${C.border}`,
            borderRadius: 10,
            background: C.surface2,
            overflow: 'hidden',
          },
        },
        h(
          'button',
          {
            type: 'button',
            onClick: onToggle,
            'aria-expanded': open ? 'true' : 'false',
            style: {
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: '8px 12px',
              background: 'transparent',
              border: 'none',
              color: C.text,
              cursor: 'pointer',
              textAlign: 'left',
              fontSize: 12,
              fontWeight: 600,
            },
          },
          h('span', { style: { opacity: 0.7, width: 10 } }, open ? '▾' : '▸'),
          h('span', { style: { whiteSpace: 'nowrap' } }, label),
          streaming ? h('span', { style: { color: C.accent, fontWeight: 400 } }, '思考中…') : null,
          !streaming && entry.elapsedMs != null
            ? h('span', { style: { color: C.dim, fontWeight: 400, whiteSpace: 'nowrap' } }, `用时 ${fmtElapsed(entry.elapsedMs)}`)
            : null,
          open
            ? null
            : h(
                'span',
                {
                  style: {
                    marginLeft: 'auto',
                    color: C.dim,
                    fontWeight: 400,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    maxWidth: '48%',
                  },
                },
                collapsedText,
              ),
        ),
        open
          ? h(
              'div',
              { style: { padding: '0 12px 10px', display: 'flex', flexDirection: 'column', gap: 6 } },
              h('div', { style: blockLabel }, '思考过程'),
              entry.reasoning
                ? h(
                    'div',
                    {
                      style: {
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-word',
                        fontSize: 12,
                        lineHeight: 1.6,
                        color: C.dim,
                        fontFamily: C.mono,
                        paddingLeft: 10,
                        borderLeft: `2px solid ${C.border}`,
                        maxHeight: 260,
                        overflowY: 'auto',
                      },
                    },
                    entry.reasoning,
                  )
                : h('div', { style: { fontSize: 12, color: C.dim } }, streaming ? '正在思考…' : '（没有思考内容）'),
              h('div', { style: { ...blockLabel, marginTop: 4 } }, `第 ${entry.round} 轮结论`),
              entry.text
                ? h(
                    'div',
                    { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 13, lineHeight: 1.6 } },
                    entry.text,
                  )
                : h('div', { style: { fontSize: 12, color: C.dim } }, streaming ? '等待回答…' : '（无结论）'),
            )
          : null,
      )
    }

    function ContinuousThinkingIcon({ size = 18, active }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          'aria-hidden': 'true',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: { opacity: active ? 1 : 0.85 },
        },
        h('circle', { cx: 12, cy: 12, r: 9 }),
        h('circle', { cx: 8.5, cy: 12, r: 1.1, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 12, cy: 12, r: 1.1, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 15.5, cy: 12, r: 1.1, fill: 'currentColor', stroke: 'none' }),
      )
    }

    // ------------------------------------------------------- main panel

    function ContinuousThinkingPanel({ back }) {
      const [question, setQuestion] = useState('')
      const [models, setModels] = useState([])
      const [modelsNote, setModelsNote] = useState(null)
      const [picked, setPicked] = useState('')
      const [defaultPicked, setDefaultPicked] = useState('')
      const [rounds, setRounds] = useState(3)
      const [effort, setEffort] = useState('')
      const [phase, setPhase] = useState('idle')
      const [run, setRun] = useState(null)
      const [notice, setNotice] = useState(null)
      const [history, setHistory] = useState([])
      const [historyNote, setHistoryNote] = useState(null)
      const [stopping, setStopping] = useState(false)
      const [expanded, setExpanded] = useState({})
      const [nowTick, setNowTick] = useState(() => Date.now())

      const aliveRef = useRef(true)
      const esRef = useRef(null)
      const terminalRef = useRef(false)
      const lastSeqRef = useRef(-1)
      const errCountRef = useRef(0)

      const closeStream = () => {
        const es = esRef.current
        esRef.current = null
        if (es) {
          try {
            es.close()
          } catch {
            // already closed
          }
        }
      }

      const refreshHistory = useCallback(async () => {
        try {
          const res = await fetch(API.runs, { headers: { accept: 'application/json' } })
          const body = await res.json().catch(() => null)
          if (!aliveRef.current) return
          if (body && body.ok === true && Array.isArray(body.runs)) {
            setHistory(body.runs)
            setHistoryNote(null)
          } else {
            setHistoryNote(body?.message || body?.error || `HTTP ${res.status}`)
          }
        } catch (err) {
          if (aliveRef.current) setHistoryNote(String(err?.message ?? err))
        }
      }, [])

      const loadModels = useCallback(async () => {
        try {
          const res = await fetch(API.models, { headers: { accept: 'application/json' } })
          const body = await res.json().catch(() => null)
          if (!aliveRef.current) return
          if (!body || body.ok !== true) {
            setModelsNote(body?.message || body?.error || `HTTP ${res.status}`)
            return
          }
          const list = []
          const providers = Array.isArray(body.providers) ? body.providers : []
          for (const p of providers) {
            const providerId = String(p?.id ?? p?.name ?? '')
            const providerName = String(p?.name ?? p?.id ?? '')
            const entries = Array.isArray(p?.models) ? p.models : []
            for (const m of entries) {
              const id = String(m?.id ?? m?.name ?? '')
              if (!id) continue
              list.push({
                provider: providerId,
                providerName,
                id,
                name: String(m?.name ?? m?.id ?? id),
                efforts: Array.isArray(m?.reasoningEfforts) ? m.reasoningEfforts.map(String) : [],
              })
            }
          }
          setModels(list)
          setModelsNote(list.length ? null : '没有可用模型')
          if (body.default && body.default.provider != null && body.default.model != null) {
            setDefaultPicked(`${String(body.default.provider)}${MODEL_SEP}${String(body.default.model)}`)
          }
        } catch (err) {
          if (aliveRef.current) setModelsNote(String(err?.message ?? err))
        }
      }, [])

      useEffect(() => {
        aliveRef.current = true
        loadModels()
        refreshHistory()
        return () => {
          aliveRef.current = false
          const es = esRef.current
          esRef.current = null
          if (es) {
            try {
              es.close()
            } catch {
              // noop
            }
          }
        }
      }, [loadModels, refreshHistory])

      useEffect(() => {
        if (picked || !models.length) return
        const hasDefault = defaultPicked && models.some((m) => modelKey(m) === defaultPicked)
        setPicked(hasDefault ? defaultPicked : modelKey(models[0]))
      }, [models, picked, defaultPicked])

      const pickedModel = models.find((m) => modelKey(m) === picked) || null
      const efforts = pickedModel ? pickedModel.efforts : []
      const effortKey = efforts.join('\u0001')
      useEffect(() => {
        if (effort && !efforts.includes(effort)) setEffort('')
      }, [effort, effortKey])

      const active = phase === 'streaming' && !!run && run.status === 'running'

      useEffect(() => {
        if (!active) return undefined
        setNowTick(Date.now())
        const timer = setInterval(() => setNowTick(Date.now()), 250)
        return () => clearInterval(timer)
      }, [active])

      const elapsed = active ? Math.max(0, nowTick - run.startedAt) : (run?.elapsedMs ?? 0)

      const roundOpen = (n) => {
        if (Object.prototype.hasOwnProperty.call(expanded, n)) return !!expanded[n]
        const entry = (run?.rounds ?? []).find((r) => r.round === n)
        return entry ? !entry.done : true
      }
      const toggleRound = (n) => {
        const cur = roundOpen(n)
        setExpanded((prev) => ({ ...prev, [n]: !cur }))
      }

      const openStream = (runId) => {
        closeStream()
        terminalRef.current = false
        lastSeqRef.current = -1
        errCountRef.current = 0
        if (typeof EventSource !== 'function') {
          setNotice({ kind: 'bad', text: '当前环境不支持 EventSource，无法接收流式事件。' })
          return
        }
        let es = null
        try {
          es = new EventSource(`${API.stream}?runId=${encodeURIComponent(runId)}&from=0`)
        } catch (err) {
          setNotice({ kind: 'bad', text: `无法打开事件流：${String(err?.message ?? err)}` })
          return
        }
        esRef.current = es
        es.onmessage = (ev) => {
          if (!aliveRef.current || esRef.current !== es) return
          const rawSeq = ev.lastEventId
          const seq = rawSeq === '' || rawSeq == null ? NaN : Number(rawSeq)
          if (Number.isFinite(seq)) {
            if (seq <= lastSeqRef.current) return
            lastSeqRef.current = seq
          }
          errCountRef.current = 0
          let data = null
          try {
            data = JSON.parse(ev.data)
          } catch {
            data = null
          }
          if (!data || typeof data !== 'object' || typeof data.type !== 'string') return
          setRun((prev) => applyEvent(prev, data))
          if (data.type === 'run-end' || data.type === 'run-error') {
            terminalRef.current = true
            closeStream()
            refreshHistory()
          }
        }
        es.onerror = () => {
          if (!aliveRef.current || esRef.current !== es) return
          if (terminalRef.current) {
            closeStream()
            return
          }
          errCountRef.current += 1
          if (errCountRef.current >= 3) {
            closeStream()
            setRun((prev) =>
              prev && prev.status === 'running'
                ? { ...prev, status: 'error', error: prev.error || '事件流连接中断' }
                : prev,
            )
            setNotice({ kind: 'bad', text: '事件流连接中断，可从下方历史记录重新加载本次运行。' })
          }
        }
      }

      const startRun = async () => {
        const q = question.trim()
        if (!q) {
          setNotice({ kind: 'bad', text: '请先输入问题。' })
          return
        }
        if (q.length > MAX_QUESTION) {
          setNotice({ kind: 'bad', text: `问题太长（最多 ${MAX_QUESTION} 字）。` })
          return
        }
        if (phase === 'starting' || active) return
        closeStream()
        setNotice(null)
        setPhase('starting')
        setExpanded({})
        const payload = { question: q, rounds: clampRounds(rounds) }
        if (pickedModel) {
          if (pickedModel.provider) payload.provider = pickedModel.provider
          if (pickedModel.id) payload.model = pickedModel.id
        }
        if (effort && efforts.includes(effort)) payload.reasoningEffort = effort
        try {
          const res = await fetch(API.run, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(payload),
          })
          const body = await res.json().catch(() => null)
          if (!aliveRef.current) return
          if (!res.ok || !body || body.ok !== true || !body.runId) {
            setPhase('idle')
            setNotice({ kind: 'bad', text: body?.message || body?.error || `启动失败（HTTP ${res.status}）` })
            return
          }
          const started = Date.now()
          setNowTick(started)
          setRun(
            emptyRun({
              runId: body.runId,
              question: q,
              provider: body.provider ?? payload.provider ?? '',
              model: body.model ?? payload.model ?? '',
              totalRounds: Number.isFinite(Number(body.rounds)) ? Number(body.rounds) : payload.rounds,
              startedAt: started,
            }),
          )
          setPhase('streaming')
          refreshHistory()
          openStream(String(body.runId))
        } catch (err) {
          if (!aliveRef.current) return
          setPhase('idle')
          setNotice({ kind: 'bad', text: `启动失败：${String(err?.message ?? err)}` })
        }
      }

      const stopRun = async () => {
        const id = run?.runId
        if (!id || stopping) return
        setStopping(true)
        try {
          const res = await fetch(API.stop, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ runId: id }),
          })
          const body = await res.json().catch(() => null)
          if (!aliveRef.current) return
          if (!res.ok || !body || body.ok !== true) {
            setNotice({ kind: 'bad', text: body?.message || body?.error || `停止失败（HTTP ${res.status}）` })
          } else if (body.stopped === false) {
            setNotice({ kind: 'info', text: '运行已经结束。' })
          }
        } catch (err) {
          if (aliveRef.current) setNotice({ kind: 'bad', text: `停止失败：${String(err?.message ?? err)}` })
        } finally {
          if (aliveRef.current) setStopping(false)
        }
      }

      const openHistory = async (runId) => {
        if (!runId) return
        closeStream()
        setPhase('history')
        setNotice(null)
        setExpanded({})
        try {
          const res = await fetch(`${API.run}?runId=${encodeURIComponent(runId)}`, {
            headers: { accept: 'application/json' },
          })
          const body = await res.json().catch(() => null)
          if (!aliveRef.current) return
          if (!res.ok || !body || body.ok !== true || !body.run) {
            setNotice({ kind: 'bad', text: body?.message || body?.error || `加载失败（HTTP ${res.status}）` })
            return
          }
          setRun(runFromRecord(body.run))
        } catch (err) {
          if (aliveRef.current) setNotice({ kind: 'bad', text: `加载失败：${String(err?.message ?? err)}` })
        }
      }

      // ---- render: composer

      const busy = phase === 'starting'
      const statusMeta = run ? (STATUS[run.status] ?? STATUS.done) : null

      const composer = h(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            padding: '12px 14px',
            borderRadius: 12,
            border: `1px solid ${C.border}`,
            background: C.surface2,
          },
        },
        h('textarea', {
          value: question,
          onChange: (e) => setQuestion(e.target.value),
          onKeyDown: (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
              e.preventDefault()
              startRun()
            }
          },
          placeholder: '输入你想让模型持续思考的问题…（Ctrl/⌘ + Enter 开始）',
          rows: 3,
          maxLength: MAX_QUESTION,
          'aria-label': '提问',
          style: {
            width: '100%',
            boxSizing: 'border-box',
            resize: 'vertical',
            minHeight: 72,
            padding: '8px 10px',
            borderRadius: 10,
            fontSize: 13,
            lineHeight: 1.6,
            fontFamily: 'inherit',
            color: C.text,
            background: C.surface,
            border: `1px solid ${C.border}`,
            outline: 'none',
          },
        }),
        h(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: 14, alignItems: 'center', fontSize: 12, color: C.dim } },
          h(
            'label',
            { style: fieldLabel },
            '模型',
            h(
              'select',
              {
                value: picked,
                onChange: (e) => setPicked(e.target.value),
                disabled: !models.length,
                'aria-label': '模型',
                style: selectStyle,
              },
              models.length
                ? models.map((m) =>
                    h(
                      'option',
                      { key: modelKey(m), value: modelKey(m) },
                      `${m.providerName || m.provider} / ${m.name || m.id}`,
                    ),
                  )
                : h('option', { value: '' }, '（无可用模型）'),
            ),
          ),
          h(
            'label',
            { style: fieldLabel },
            '轮数',
            h('input', {
              type: 'range',
              min: 1,
              max: MAX_ROUNDS,
              step: 1,
              value: rounds,
              onChange: (e) => setRounds(clampRounds(e.target.value)),
              'aria-label': '轮数',
              style: { width: 120 },
            }),
            h('span', { style: { fontFamily: C.mono, minWidth: 14, textAlign: 'right', color: C.text } }, String(rounds)),
          ),
          efforts.length
            ? h(
                'label',
                { style: fieldLabel },
                '推理强度',
                h(
                  'select',
                  {
                    value: effort,
                    onChange: (e) => setEffort(e.target.value),
                    'aria-label': '推理强度',
                    style: selectStyle,
                  },
                  h('option', { value: '' }, '默认'),
                  efforts.map((ef) => h('option', { key: ef, value: ef }, ef)),
                ),
              )
            : null,
        ),
        h(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' } },
          h(
            'button',
            { type: 'button', onClick: startRun, disabled: busy || active, style: primaryBtn(busy || active) },
            busy ? '提交中…' : active ? '思考中…' : '开始思考',
          ),
          h(
            'button',
            { type: 'button', onClick: stopRun, disabled: !active || stopping, style: ghostBtn(!active || stopping) },
            stopping ? '停止中…' : '停止',
          ),
          h('span', { style: { fontSize: 11, color: C.dim, marginLeft: 'auto' } }, `${question.length} / ${MAX_QUESTION}`),
        ),
        modelsNote ? h('div', { style: { fontSize: 11, color: C.warn } }, `模型列表：${modelsNote}`) : null,
      )

      const noticeRow = notice
        ? h(
            'div',
            {
              role: 'alert',
              style: {
                fontSize: 12,
                padding: '7px 10px',
                borderRadius: 8,
                lineHeight: 1.6,
                whiteSpace: 'pre-wrap',
                border: `1px solid ${notice.kind === 'bad' ? C.bad : notice.kind === 'info' ? C.accent : C.good}`,
                color: notice.kind === 'bad' ? '#fca5a5' : notice.kind === 'info' ? '#93c5fd' : '#86efac',
              },
            },
            notice.text,
          )
        : null

      // ---- render: run view

      const runSection = run
        ? h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
            h(
              'div',
              { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 } },
              h(
                'div',
                {
                  role: 'status',
                  'aria-live': 'polite',
                  style: { display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 600 },
                },
                h('span', {
                  style: {
                    width: 8,
                    height: 8,
                    borderRadius: '50%',
                    display: 'inline-block',
                    background: statusMeta.color,
                    animation: active ? 'ct-pulse 1.2s ease-in-out infinite' : 'none',
                  },
                }),
                active
                  ? `持续思考中 · 已思考 ${fmtElapsed(elapsed)}`
                  : `${statusMeta.label} · 已思考 ${fmtElapsed(elapsed)}`,
              ),
              h(
                'span',
                { style: { fontSize: 11, color: C.dim, fontFamily: C.mono } },
                [run.model || run.provider || '', run.runId].filter(Boolean).join(' · '),
              ),
            ),
            run.question
              ? h(
                  'div',
                  {
                    style: {
                      fontSize: 13,
                      fontWeight: 600,
                      lineHeight: 1.6,
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                    },
                  },
                  run.question,
                )
              : null,
            run.rounds.length
              ? h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                  run.rounds.map((entry) =>
                    h(RoundBlock, {
                      key: entry.round,
                      entry,
                      total: run.totalRounds,
                      open: roundOpen(entry.round),
                      onToggle: () => toggleRound(entry.round),
                    }),
                  ),
                )
              : active
                ? h('div', { style: { fontSize: 12, color: C.dim } }, '正在启动第 1 轮…')
                : null,
            run.error
              ? h(
                  'div',
                  {
                    role: 'alert',
                    style: {
                      padding: '8px 12px',
                      borderRadius: 8,
                      border: `1px solid ${C.bad}`,
                      background: 'rgba(220,38,38,0.08)',
                      color: '#fca5a5',
                      fontSize: 12,
                      lineHeight: 1.6,
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                    },
                  },
                  `出错了：${run.error}`,
                )
              : null,
            run.finalAnswer
              ? h(
                  'div',
                  {
                    style: {
                      border: `1px solid ${C.accent}`,
                      borderRadius: 12,
                      padding: '12px 14px',
                      background: 'rgba(59,130,246,0.08)',
                    },
                  },
                  h(
                    'div',
                    { style: { fontSize: 12, fontWeight: 700, color: C.accent, marginBottom: 6 } },
                    '最终答案',
                  ),
                  h(
                    'div',
                    { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 14, lineHeight: 1.7 } },
                    run.finalAnswer,
                  ),
                )
              : run.status !== 'running'
                ? h('div', { style: { fontSize: 12, color: C.dim } }, '本次运行没有最终答案。')
                : null,
          )
        : null

      // ---- render: history

      const historySection = h(
        'div',
        { style: { borderTop: `1px solid ${C.border}`, paddingTop: 12 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 } },
          h('div', { style: { fontSize: 12, fontWeight: 600 } }, '最近运行'),
          h(
            'button',
            { type: 'button', onClick: refreshHistory, style: { ...ghostBtn(false), padding: '2px 10px', fontSize: 11 } },
            '刷新',
          ),
          historyNote ? h('span', { style: { fontSize: 11, color: C.warn } }, historyNote) : null,
        ),
        history.length
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
              history.map((item, i) => {
                const meta = STATUS[item?.status] ?? { label: String(item?.status ?? '未知'), color: C.dim }
                const selected = !!run && run.runId === item?.runId
                return h(
                  'button',
                  {
                    key: String(item?.runId ?? `h-${i}`),
                    type: 'button',
                    onClick: () => openHistory(item?.runId),
                    title: item?.question ?? '',
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      width: '100%',
                      textAlign: 'left',
                      padding: '7px 10px',
                      borderRadius: 8,
                      cursor: 'pointer',
                      fontSize: 12,
                      color: C.text,
                      background: selected ? C.fill2 : 'transparent',
                      border: `1px solid ${selected ? C.border : 'transparent'}`,
                    },
                  },
                  h('span', {
                    style: { width: 7, height: 7, borderRadius: '50%', background: meta.color, flexShrink: 0 },
                  }),
                  h(
                    'span',
                    { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                    item?.question || '（无问题）',
                  ),
                  h(
                    'span',
                    { style: { fontSize: 11, color: C.dim, whiteSpace: 'nowrap' } },
                    `${meta.label}${item?.elapsedMs != null ? ` · ${fmtElapsed(item.elapsedMs)}` : ''}${item?.startedAt ? ` · ${fmtClock(item.startedAt)}` : ''}`,
                  ),
                )
              }),
            )
          : h('div', { style: { fontSize: 12, color: C.dim } }, '还没有运行记录。'),
      )

      return h(
        'div',
        {
          'data-continuous-thinking-panel': PANEL_ID,
          style: {
            height: '100%',
            overflowY: 'auto',
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
            padding: '12px 16px 28px',
            boxSizing: 'border-box',
            fontSize: 13,
            color: C.text,
            background: C.surface,
          },
        },
        h('style', null, '@keyframes ct-pulse { 0%, 100% { opacity: 1 } 50% { opacity: .35 } }'),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10 } },
          typeof back === 'function'
            ? h(
                'button',
                {
                  onClick: back,
                  'aria-label': 'Back to conversation',
                  style: {
                    cursor: 'pointer',
                    padding: '4px 10px',
                    borderRadius: 8,
                    fontSize: 12,
                    border: `1px solid ${C.border}`,
                    background: 'transparent',
                    color: C.dim,
                  },
                },
                '← 返回',
              )
            : null,
          h('span', { style: { fontSize: 16, fontWeight: 700 } }, '持续思考'),
          h('span', { style: { fontSize: 12, color: C.dim } }, '多轮推理 · 流式思考过程'),
        ),
        composer,
        noticeRow,
        runSection,
        historySection,
      )
    }

    // ----------------------------------------------------------- apply

    function apply(ctx) {
      // Sidebar row (root-scoped list slot): options {id, order, label},
      // component receives {size, active} — ui-sidebar wires the click to
      // ctx.layout.selectPanel(id) automatically.
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          { name: 'sidebar.panellist', id: PANEL_ID, order: 31, label: () => '持续思考' },
          ContinuousThinkingIcon,
        ),
      )

      // Main panel (root-scoped keyed slot): options {name, key, inject};
      // `back` reads the layout service lazily so panel opening never
      // depends on it, and selectPanel(null) returns to the conversation.
      ctx.slots.inject('main', () =>
        ctx.slots.register(
          {
            name: 'main',
            key: PANEL_ID,
            inject: () => ({
              back: () => {
                try {
                  const layout = typeof ctx.get === 'function' ? ctx.get('layout') : undefined
                  if (layout && typeof layout.selectPanel === 'function') layout.selectPanel(null)
                } catch {
                  // Back is best-effort; the sidebar row still works.
                }
              },
            }),
          },
          ContinuousThinkingPanel,
        ),
      )
    }

    return { apply, inject: ['slots', 'layout'] }
  },
})
