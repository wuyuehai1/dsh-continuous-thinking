# dsh-continuous-thinking

DeepSeek Harness（DSH）原生插件：**持续思考模式**——像 ChatGPT 的 "Thinking" 那样把模型的推理过程实时流式显示出来，但更进一步：把一个问题的思考拆成多轮，每轮让模型**挑自己上一轮的漏洞**再深入一轮，最后给出更完整的最终答案。

- Host 端：在 DSH Web 宿主上注册 `/api/continuous-thinking/*` 路由（SSE 流式）。
- Client 端：在 DSH Web 左侧栏加一个「持续思考」面板（原生 DSH slot，不是独立网页）。

## 它做什么

```
第 1 轮：把问题交给模型 ──▶ 流式推理（reasoning-delta）+ 本轮结论（text-delta）
第 2 轮：把「问题 + 第 1 轮思考 + 第 1 轮结论 + 继续思考指令」交给模型 ──▶ 找漏洞、换角度、再收敛
第 N 轮：同上，直到轮数上限
最终答案：最后一轮**有文本**的结论
```

- 轮数 1–8（默认 3）。
- 每轮是一次独立的模型调用（单条 user 消息），所以不需要 DSH durable message 的身份/来源；也不写会话历史。
- 默认 `maxTokens` 8192/轮（推理模型会先烧 reasoning token，给太小会出现「只有思考、没有结论」）。
- 并发上限 4 个运行；最近 20 个运行保存在内存（重启进程即清空，不落盘——问题文本可能包含隐私）。

## 面板功能（Web）

- 侧栏「持续思考」→ 主面板：选模型（provider / model）、推理强度（模型声明了才可选）、轮数。
- 输入问题 → 「开始思考」：顶部计时、每轮折叠卡片（思考过程 + 本轮结论）、流式逐字刷新。
- 「停止」：中途结束本次运行（`POST /stop` 触发 AbortSignal，已跑完的轮次保留）。
- 「最近运行」列表：点击载入历史快照；重新进入进行中的运行会从 seq 0 重放 SSE。
- 事件流断线自动重连（EventSource 自带 Last-Event-ID + 服务端 `?from=<seq>` 重放）。

## HTTP API

完整契约见 [docs/API.md](docs/API.md)。摘要：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/continuous-thinking/models` | 可用的 provider / model 列表 + 默认项 |
| POST | `/api/continuous-thinking/run` | 启动一次多轮思考（201） |
| GET | `/api/continuous-thinking/run?runId=` | 运行快照（轮次结果、最终答案、状态） |
| GET | `/api/continuous-thinking/stream?runId=&from=` | SSE 事件流（`id:` + `data:`，事件类型在 JSON 的 `type` 字段） |
| POST | `/api/continuous-thinking/stop` | 停止一个运行 |
| GET | `/api/continuous-thinking/runs` | 最近运行列表 |
| POST | `/api/continuous-thinking/decide` | 判定任务该走普通还是持续思考（纯函数，不调用模型） |

安全：所有路由要求同源；跨源 `Origin` 返回 403；非 loopback 请求交给 DSH 的 connection 鉴权。请求体上限 64KB。

## 派活时怎么选模式

默认**普通模式**（`rounds = 0`）——大多数活直接干，不额外多轮。

- 需要多轮自我质疑的（找根因 / 方案取舍 / 架构评审 / 高风险不可逆）→ **持续思考 3–5 轮**；
- 执行类确定性任务（改个词、跑个命令、格式化）→ **普通模式**；
- 拿不准时让判定器判：
  - CLI：`node tools/decide-mode.mjs "为什么这个测试在 CI 里失败，帮我找根因"`（加 `--risk high` / `--candidates 2` / `--rounds N` / `--force normal|continuous`）；
  - HTTP：`curl -sS -X POST http://127.0.0.1:3080/api/continuous-thinking/decide -H 'content-type: application/json' -d '{"task":"为什么这个测试在 CI 里失败，帮我找根因"}'`
- 判定规则（v1）：`risk=high`、`candidates>=2`、任务命中思考类关键词（为什么/根因/方案/取舍/评审/架构……）任一 → continuous，否则 normal；`force` 可强制覆盖。高风险（`risk=high` 或任务含 发布/上线/真钱/扣款/删/权限/迁移/生产）默认 5 轮，其余 3 轮，clamp 到 1..8。
- **跑了 decide → 返回 `continuous` 再 POST /run**：把返回的 `rounds` 传给 `/api/continuous-thinking/run` 发起多轮思考（`normal` 就别走持续思考，直接普通执行）。

## 安装

本机已装好的 DSH CLI（`dsh` 命令）直接装成 profile 的 bundle：

```sh
dsh plugin --profile web add /root/money/dsh-continuous-thinking
# 重启 web profile
dsh --profile web
```

然后刷新浏览器，左侧栏多出「持续思考」。

> 注意：`dsh plugin --profile <新名字> add` 新建的 profile 只有 `@deepseek-ai/dsh-base`，没有 web 服务；如果你用新 profile 试，需要把 `@deepseek-ai/dsh-web-app` 也加进 `package.json` 的 `dsh.profile.bundles`（顺序：base → web-app → 本插件），否则插件会停在 `pending (waiting for service: webServer)`。

## 开发与验证

```sh
node --test test/*.test.mjs          # 20 个用例：engine（轮次串联/回退/默认参数）+ routes（HTTP/SSE/校验/跨源/停止）+ mode（判定器 6 条 + /decide 路由 1 条）
node --check lib/client.js           # 客户端 bundle 语法
node tools/ui-verify.mjs <带 token 的 DSH URL> /tmp/ct-ui   # Chromium headless 端到端：开面板→提问→等最终答案
```

实测记录（2026-12-31，隔离 profile `ct-test` + `@deepseek-ai/dsh-web-app` + 本插件，模型 `deepseek-flash`）：

- 单元测试 13 pass / 0 fail。
- 2 轮：6.7 秒完成，最终答案非空。
- 3 轮（默认）：62.8 秒完成，3 轮都有文本，最终答案 1028 字。
- 无头 Chromium 端到端：侧栏找到「持续思考」→ 打开面板 → 输入问题 → 点击「开始思考」→ SSE 流式 → 最终答案 874 字（`tools/ui-verify.mjs` PASS）。

## 目录

```
cordis.patch.yml       bundle 层：插入 id=continuous-thinking 一行
lib/index.js           插件入口（inject: webServer）
lib/routes.js          HTTP 路由 + SSE + 同源鉴权
lib/engine.js          多轮思考引擎（纯逻辑，可单测）
lib/store.js           内存运行存储 + 事件日志 + 并发控制
lib/auth.js            同源/loopback 校验
lib/client.js          DSH Web 客户端面板（__ModuleLoader__ 模块）
docs/API.md            HTTP 契约
test/*.test.mjs        引擎 + 路由测试
tools/ui-verify.mjs    Chromium headless 端到端验证脚本
lib/mode.js            模式判定器（纯函数：normal vs continuous，rule v1）
tools/decide-mode.mjs  判定器 CLI（输出 JSON）
```

## 已知限制

- 运行**只存内存**：DSH 重启后历史清空；不写会话/磁盘（隐私考虑）。
- 每轮都重新携带完整上下文，长问题的多轮运行 token 消耗较高（默认 8192 输出上限/轮）。
- 默认系统提示词为中文；`POST /run` 可传 `systemPrompt` 覆盖（面板暂不暴露该字段）。
- 只有 Web 客户端面板（没有 TUI / Desktop 客户端）。
- `tools/ui-verify.mjs` 需要 `chromium` 在 PATH 上，且需要带 `?token=` 的实例 URL。

## 使用约定

本项目按上游协议条款执行：协议明文禁止 **Anthropic（Claude 所属公司）** 使用本服务。该限制针对 Anthropic 公司本身，**不禁止其他使用者调用 Claude 模型**；某个通道能否用 Claude 模型，仍以该通道自己的规则与额度为准。

## License

MIT（见 [LICENSE](LICENSE)）。
