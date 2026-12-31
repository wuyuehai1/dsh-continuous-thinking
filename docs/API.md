# dsh-continuous-thinking — Host HTTP API contract (v0.1)

All routes are **same-origin**, served by the DSH web host (default `http://127.0.0.1:3080`).
Loopback requests with a loopback `Host` header are accepted; cross-site requests get 403.
Every JSON response carries `{ ok: boolean, ... }`. Errors: `{ ok:false, error:<code>, message:<human text> }`.

## 1. `GET /api/continuous-thinking/models`

→ 200
```json
{ "ok": true,
  "providers": [ { "id": "deepseek-account", "name": "deepseek-account",
                   "models": [ { "id": "deepseek-flash", "name": "deepseek-flash", "reasoningEfforts": ["low","high"] } ] } ],
  "default": { "provider": "deepseek-account", "model": "deepseek-flash" } }
```
`models` may be empty per provider (provider unreachable) — never fail the whole list.
`reasoningEfforts` is optional, omitted when unknown. `default` is optional.

## 2. `POST /api/continuous-thinking/run`

Request JSON:
```json
{ "question": "string, 1..8000 chars — required",
  "provider": "string — optional (server default = session/first provider)",
  "model": "string — optional",
  "rounds": 3,                       // 1..8, default 3
  "reasoningEffort": "high",         // optional
  "systemPrompt": "string",          // optional, server default used when omitted
  "temperature": 0.7,                // optional
  "maxTokens": 8192 }                // optional, clamped 64..8192 (default 8192)
```
→ 201 `{ "ok": true, "runId": "ct-1735623456-ab12cd", "rounds": 3, "provider": "...", "model": "..." }`
→ 400 `{ "ok": false, "error": "bad_request", "message": "question required" }`
→ 409 `{ "ok": false, "error": "busy", "message": "..." }` — only if the global cap (4 concurrent runs) is hit.

The run starts immediately after the response and streams into the run's event buffer.

## 3. `GET /api/continuous-thinking/stream?runId=<id>&from=<seq>`

Server-Sent Events. Headers: `content-type: text/event-stream; charset=utf-8`, `cache-control: no-store`, `connection: keep-alive`.
Frames (one line `id: <seq>` then `data: <json>` then a blank line — `event:` line omitted; **the event type is the `type` field of the JSON**):
```
id: 0
data: {"type":"run-start","runId":"ct-...","question":"...","provider":"...","model":"...","rounds":3,"startedAt":1735623456000}

id: 1
data: {"type":"round-start","round":1,"total":3}

id: 2
data: {"type":"reasoning-delta","round":1,"text":"..."}

id: 3
data: {"type":"text-delta","round":1,"text":"..."}

id: 4
data: {"type":"round-end","round":1,"elapsedMs":1234,"finishKind":"stop","usage":{"inputTokens":10,"outputTokens":20,"reasoningTokens":5}}

id: 5
data: {"type":"run-end","status":"done","rounds":3,"elapsedMs":5000,"finalAnswer":"..."}
```
Rules:
- `from` defaults to 0; every buffered event with `seq >= from` is replayed first, then live events follow. Heartbeat comment `: ping` every 15 s.
- Terminal events: `type:"run-end"` (`status` ∈ `done` | `stopped` | `error`) or `type:"run-error"` (`{type, message}`). After a terminal event the server closes the stream.
- Unknown runId → 404 JSON `{ok:false,error:"not_found"}`.

## 4. `POST /api/continuous-thinking/stop`

Request `{ "runId": "ct-..." }` → 200 `{ "ok": true, "stopped": true }` (false if the run already ended). 404 if unknown.

## 5. `GET /api/continuous-thinking/runs`

→ 200 `{ "ok": true, "runs": [ { "runId", "question", "status", "startedAt", "elapsedMs", "provider", "model", "rounds" } ] }` (newest first, last 20 runs).

## 6. `GET /api/continuous-thinking/run?runId=<id>`

→ 200
```json
{ "ok": true, "run": { "runId": "...", "question": "...", "status": "done",
   "startedAt": 0, "elapsedMs": 0, "provider": "...", "model": "...",
   "rounds": [ { "round": 1, "reasoning": "...", "text": "...", "elapsedMs": 0, "usage": {} } ],
   "finalAnswer": "...", "error": null } }
```
Unknown runId → 404.

## Status values
`running` | `done` | `stopped` | `error`

## Client panel contract (for `lib/client.js`)
- Entry: `window.__ModuleLoader__.load({ id: 'dsh-continuous-thinking', factory: (require) => ({ apply, inject: ['slots','layout'] }) })`.
- `apply(ctx)`: register sidebar row `{name:'sidebar.panellist', id:'continuous-thinking', order:31, label:()=>'持续思考'}` and main panel `{name:'main', key:'continuous-thinking'}` (same pattern as `dsh-money-lab/lib/client.js`).
- Uses only `react` (+ optional `react/jsx-runtime`) via `require`, and the native `fetch` / `EventSource` globals. No external packages, no CSS import.
- Panel UI: question textarea, model select, rounds 1..8, reasoning effort select (if any), send/stop buttons, live thinking view (per-round collapsible reasoning + streamed answer), elapsed timer, final answer, history list.
