# pi-durable 调研 Agent Demo

一个基于 `@earendil-works/pi-durable` 的可运行演示：把一次「行业调研」建模成 durable task，展示 phase、commit、checkpoint、steer、fork，以及进程崩溃后的恢复。

## 演示内容

- **多阶段调研任务**：queued → planning → searching → reading → analyzing → deepening → writing → done，进度 1–9
- **每个 phase 一次 commit**：业务文档（document）和任务 checkpoint 在同一次提交里原子落盘
- **实时看板**：浏览器通过 SSE 接收已提交状态，多个标签页共享同一份数据
- **steer**：执行过程中插话；`--addendum` 会追加一轮深度调研
- **fork**：从某个 entry 分叉出独立 conversation，父历史不变
- **报告主题**：editorial / dark / warm / mono 四种版式
- **崩溃恢复演示**：确定性 demo（faux provider），SIGKILL 后从 checkpoint 继续

## 架构

```
浏览器 (public/index.html, report.html)
   │  REST + SSE
   ▼
src/server.ts ── Harness (pi-durable) ── SQLite (data/web.sqlite)
   │
   ├── ResearchTask (src/research.ts)   多阶段任务，每个 phase 一次 commit
   ├── ResearchDoc / ResearchIndexDoc   业务文档，和任务在同一个 storage
   └── pi-ai (DeepSeek)                 模型调用
```

## 快速开始

要求 Node.js >= 22.19.0。

```bash
npm install
export DEEPSEEK_API_KEY=sk-...   # 也可以使用本机 pi agent 已登录的凭据
npm run web
# open http://127.0.0.1:4317
```

凭据解析顺序：`DEEPSEEK_API_KEY` 环境变量优先；没有时回退读取 `~/.pi/agent/auth.json`（pi agent 的本地登录态）。仓库里不保存任何 key。

## 使用

Web：

1. 输入调研主题，创建 conversation
2. 右侧查看当前 phase、进度和日志
3. 执行中可以 steer；带 addendum 会触发额外一轮调研
4. 完成后打开 report 页，切换报告风格

CLI：

```bash
node scripts/agent-cli.mjs status
node scripts/agent-cli.mjs create "调研主题"
node scripts/agent-cli.mjs watch <id>
node scripts/agent-cli.mjs steer <id> "补充：聚焦成本与风险" --addendum
node scripts/agent-cli.mjs fork <id> "保守路线"
node scripts/agent-cli.mjs style <id> dark
node scripts/agent-cli.mjs report <id>
```

确定性的崩溃恢复 demo（不需要 API key）：

```bash
npm run demo -- crash    # 3 条 wish 跑到 qa 阶段后 SIGKILL 自己
npm run demo -- resume   # 重新打开同一个 SQLite，从 checkpoint 继续
npm run demo -- status
```

## HTTP API

- `GET /api/state` — 当前已提交状态
- `GET /events` — SSE 事件流
- `POST /api/conversations` — `{ topic }` 新建调研
- `POST /api/conversations/:id/steer` — `{ text, kind: "note" | "addendum" }`
- `POST /api/conversations/:id/fork` — `{ topic? }`
- `POST /api/conversations/:id/style` — `{ style }`
- `POST /api/conversations/:id/abort`
- `GET /report/:id` — 报告页

## 目录结构

```
src/
  server.ts      HTTP + SSE + Harness 装配
  research.ts    调研任务、文档与 phase 定义
  pi-auth.ts     凭据桥接（环境变量优先）
  demo.ts        确定性 durable 演示（chat / idempotent / fork / crash）
  minimal.ts     最小 harness 骨架
public/
  index.html     调研看板
  report.html    报告页（可切换主题）
  loop.html      harness loop 动画
  harness-loop-4k.html  16:9 版本
scripts/
  agent-cli.mjs  CLI
  record-loop.mjs / render-4k.mjs  动画录制与渲染（需要 Chrome + ffmpeg）
```

## 设计要点

- 一个 phase 只做一次 `runtime.commit()`；业务文档和 checkpoint 在同一次提交里写入
- 提交前把任务置为 sleeping，进程被杀也能从最后一个 checkpoint 继续
- `requestId` 幂等：同一个 requestId 重复提交返回同一个 submission
- SSE 只推送已提交状态，客户端不会看到半成品
- 创建 conversation 时必须传入 `agent.extensions`，否则重启后任务会变成 `blocked / missing_task`

## 已知限制

- `@earendil-works/pi-durable` 1.5.0 是实验 API，版本必须精确，不要用 `^`
- 一个 SQLite 文件同时只能被一个进程打开
- demo 的资料来源是脚本生成的示例（example.com），不是真实联网检索
- 动画渲染脚本需要本机安装 Chrome 与 ffmpeg，可用 `CHROME_BIN` / `FFMPEG_BIN` 指定路径

## License

仅用于演示与学习。
