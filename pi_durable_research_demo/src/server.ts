/**
 * Web demo：一个极简的线上调研 agent。
 *
 *   npm run web
 *   open http://127.0.0.1:4317
 *
 * 多个浏览器 / 多个标签页连的是同一个 Harness + 同一个 SQLite。
 * 每个标签页可以创建多条 conversation；所有客户端通过 SSE 看同一份已提交状态。
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import {
  createRegistry,
  Harness,
  type ConversationId,
  type TaskId,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

import { PiAuthStore } from "./pi-auth.ts";
import {
  parseAddendum,
  parseStyle,
  ResearchDoc,
  ResearchExtension,
  ResearchIndexDoc,
  ResearchTask,
  STYLE_IDS,
  type ResearchIndex,
} from "./research.ts";

// 兼容 pi agent 的命名：~/.zprofile 里导出的是 DEEP_SEEK_API_KEY
if (!process.env.DEEPSEEK_API_KEY && process.env.DEEP_SEEK_API_KEY) {
  process.env.DEEPSEEK_API_KEY = process.env.DEEP_SEEK_API_KEY;
}

const context = BACKGROUND_CONTEXT;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA = path.join(ROOT, "data");
const DB = process.env.DB_PATH ?? path.join(DATA, "web.sqlite");
const PORT = Number(process.env.PORT ?? 4317);
const HOST = process.env.HOST ?? "127.0.0.1";

// 调研 conversation 的 agent：DeepSeek Flash。
// 凭据优先从环境变量 DEEPSEEK_API_KEY 解析；没有环境变量时，
// PiAuthStore 会回退读取 ~/.pi/agent/auth.json 里已登录的 deepseek 凭据。
const agentConfig = () => ({
  model: { provider: "deepseek", modelId: "deepseek-flash" },
  extensions: [ResearchExtension],
});

let harness: Harness;
let root: Awaited<ReturnType<Harness["root"]>>;

async function openHarness() {
  await import("node:fs/promises").then((fs) => fs.mkdir(DATA, { recursive: true }));
  const registry = createRegistry();
  registry.install(ResearchExtension);
  const models = builtinModels({ credentials: new PiAuthStore() });
  harness = await Harness.open(
    await openNodeSqliteStorage(DB),
    { models, registry },
    context,
  );
  const auth = await models.getAuth("deepseek").catch(() => undefined);
  console.log(`  model: deepseek/deepseek-flash`);
  console.log(`  deepseek auth: ${auth?.source ?? "missing"}${process.env.DEEPSEEK_API_KEY ? " (env)" : ""}`);
  root = await harness.root(context, { agent: agentConfig() });
  // 重启后继续上一次没跑完的调研。
  harness.resume();
}

async function createResearch(topic: string) {
  const conversation = await harness.createConversation(
    {
      ownership: { kind: "ownerless" },
      agent: agentConfig(),
      init: async (tx, id) => {
        const doc = await tx.doc(ResearchDoc, id);
        doc.id = String(id);
        doc.topic = topic;
        doc.status = "queued";
        doc.log.push(`created: ${topic}`);
      },
    },
    context,
  );

  // 给每条调研留一个可见的起点 entry，fork 需要具体的 entryId。
  await conversation.commit(async (tx) => {
    await tx.appendEntry(conversation.id, {
      kind: "research.topic",
      data: { topic },
    });
  }, context);

  const taskId = await conversation.commit(
    (tx) => tx.createTask(ResearchTask, { topic }, { ownership: { kind: "conversation" } }),
    context,
  );

  await root.commit(async (tx) => {
    const index = await tx.doc(ResearchIndexDoc, root.id);
    index.items.push({
      id: String(conversation.id),
      topic,
      taskId: String(taskId),
      createdAt: Date.now(),
    });
  }, context);

  harness.resume();
  return conversation;
}

async function snapshot() {
  const index =
    (await harness.snapshot(ResearchIndexDoc, root.id, context)) ??
    ({ items: [] } as ResearchIndex);

  const conversations = [];
  for (const item of [...index.items].reverse().slice(0, 50)) {
    const doc = await harness
      .snapshot(ResearchDoc, Number(item.id) as ConversationId, context)
      .catch(() => undefined);
    const task = await harness
      .getTask(Number(item.taskId) as TaskId, context)
      .catch(() => undefined);
    if (!doc) continue;
    conversations.push({
      ...doc,
      id: item.id,
      taskStatus: task?.state?.status ?? "missing",
    });
  }

  return { conversations, now: Date.now(), clients: clients.size };
}

// ── SSE ────────────────────────────────────────────────────────
const clients = new Set<ServerResponse>();
let broadcasting = false;

function sseSend(res: ServerResponse, payload: unknown) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

async function broadcast() {
  if (broadcasting || clients.size === 0) return;
  broadcasting = true;
  try {
    const state = await snapshot();
    for (const client of clients) {
      try {
        sseSend(client, state);
      } catch {
        clients.delete(client);
      }
    }
  } finally {
    broadcasting = false;
  }
}

setInterval(() => {
  void broadcast();
}, 500);

// ── HTTP helpers ───────────────────────────────────────────────
function json(res: ServerResponse, status: number, payload: unknown) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? JSON.parse(text) : {};
}

async function readBodyText(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

// ── Routes ─────────────────────────────────────────────────────
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

  try {
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      const html = await readFile(path.join(ROOT, "public", "index.html"));
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-cache",
      });
      res.end(html);
      return;
    }

    const reportMatch = url.pathname.match(/^\/report\/(\d+)$/);
    if (req.method === "GET" && reportMatch) {
      const html = await readFile(path.join(ROOT, "public", "report.html"));
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-cache",
      });
      res.end(html);
      return;
    }

    if (req.method === "GET" && (url.pathname === "/loop" || url.pathname === "/loop.html")) {
      const html = await readFile(path.join(ROOT, "public", "loop.html"));
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-cache",
      });
      res.end(html);
      return;
    }

    if (req.method === "GET" && url.pathname === "/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(": connected\n\n");
      clients.add(res);
      sseSend(res, await snapshot());
      req.on("close", () => {
        clients.delete(res);
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/state") {
      json(res, 200, await snapshot());
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/conversations") {
      const body = await readJson(req);
      const topic = String(body.topic ?? "").trim();
      if (!topic) {
        json(res, 400, { error: "topic is required" });
        return;
      }
      const conversation = await createResearch(topic);
      await broadcast();
      json(res, 201, { id: String(conversation.id), state: await snapshot() });
      return;
    }

    const forkMatch = url.pathname.match(/^\/api\/conversations\/(\d+)\/fork$/);
    if (req.method === "POST" && forkMatch) {
      const parentId = Number(forkMatch[1]) as ConversationId;
      const parent = await harness.conversation(parentId, context);
      if (!parent) {
        json(res, 404, { error: "conversation not found" });
        return;
      }

      const entries = await parent.entries({}, 100, undefined, context);
      const at = entries.items[0]?.id;
      if (!at) {
        json(res, 409, { error: "这条会话没有可 fork 的历史 entry" });
        return;
      }

      const docNow = await harness.snapshot(ResearchDoc, parentId, context);
      const body = await readJson(req);
      const topic =
        String(body.topic ?? "").trim() ||
        `${docNow?.topic ?? "调研"} · 分支`;

      const forked = await parent.fork(
        at,
        {
          ownership: { kind: "ownerless" },
          agent: agentConfig(),
          init: async (tx, newId) => {
            const doc = await tx.doc(ResearchDoc, newId);
            doc.id = String(newId);
            doc.topic = topic;
            doc.status = "queued";
            doc.progress = 1;
            doc.forkedFrom = String(parentId);
            doc.log.push(`forked from #${parentId} @ entry ${at}`);
          },
        },
        context,
      );

      const taskId = await forked.commit(
        (tx) => tx.createTask(ResearchTask, { topic }, { ownership: { kind: "conversation" } }),
        context,
      );

      await root.commit(async (tx) => {
        const index = await tx.doc(ResearchIndexDoc, root.id);
        index.items.push({
          id: String(forked.id),
          topic,
          taskId: String(taskId),
          createdAt: Date.now(),
        });
      }, context);

      harness.resume();
      await broadcast();
      json(res, 201, { id: String(forked.id), state: await snapshot() });
      return;
    }

    const steer = url.pathname.match(/^\/api\/conversations\/(\d+)\/steer$/);
    if (req.method === "POST" && steer) {
      const id = Number(steer[1]) as ConversationId;
      const body = await readJson(req);
      const text = String(body.text ?? "").trim();
      const kind = String(body.kind ?? "note");
      if (!text) {
        json(res, 400, { error: "text is required" });
        return;
      }

      const conversation = await harness.conversation(id, context);
      if (!conversation) {
        json(res, 404, { error: "conversation not found" });
        return;
      }

      const docNow = await harness.snapshot(ResearchDoc, id, context);
      if (docNow?.status === "done") {
        json(res, 409, { error: "调研已经结束，无法再 steer；可以新建一条调研" });
        return;
      }

      // 自定义 task 不是一次 model run：conversation 在 phase sleep 时是 idle 的。
      // 所以这里把 steer 写成“业务 document + 一条 durable entry”，
      // 下一个 phase 从 document 里读到它。
      await conversation.commit(async (tx) => {
        const doc = await tx.doc(ResearchDoc, id);
        doc.steerNotes.push(text);
        doc.log.push(`steer: ${text}`);

        // 追加议题：不等到任务结束，落进 document 后由下一个 deepen phase 消费。
        const addendum = parseAddendum(text, kind);
        if (addendum) {
          doc.addenda.push({
            text: addendum,
            at: Date.now(),
            consumed: false,
            round: doc.deepenRounds + 1,
          });
          doc.log.push(`＋ 收到追加议题，等待下一轮补充调研：${addendum}`);
        }

        // PPT 风格是显式参数：从 steer 文本里识别并写入 document。
        const style = parseStyle(text);
        if (style) {
          doc.style = style;
          doc.log.push(`◆ 风格指令：${style}`);
        }

        await tx.appendEntry(id, {
          kind: "chat.steer",
          data: { author: "web", text, kind, at: Date.now() },
        });
      }, context);

      await broadcast();
      json(res, 200, { ok: true, state: await snapshot() });
      return;
    }

    const styleRoute = url.pathname.match(/^\/api\/conversations\/(\d+)\/style$/);
    if (req.method === "POST" && styleRoute) {
      const id = Number(styleRoute[1]) as ConversationId;
      const body = await readJson(req);
      const style = String(body.style ?? "");
      if (!STYLE_IDS.includes(style as (typeof STYLE_IDS)[number])) {
        json(res, 400, { error: `style must be one of ${STYLE_IDS.join(", ")}` });
        return;
      }
      const conversation = await harness.conversation(id, context);
      if (!conversation) {
        json(res, 404, { error: "conversation not found" });
        return;
      }
      await conversation.commit(async (tx) => {
        const doc = await tx.doc(ResearchDoc, id);
        doc.style = style;
        doc.log.push(`◆ 风格切换：${style}`);
      }, context);
      await broadcast();
      json(res, 200, { ok: true, state: await snapshot() });
      return;
    }

    const abort = url.pathname.match(/^\/api\/conversations\/(\d+)\/abort$/);
    if (req.method === "POST" && abort) {
      const id = Number(abort[1]) as ConversationId;
      const conversation = await harness.conversation(id, context);
      if (!conversation) {
        json(res, 404, { error: "conversation not found" });
        return;
      }
      await conversation.abort(context);
      await broadcast();
      json(res, 200, { ok: true, state: await snapshot() });
      return;
    }

    json(res, 404, { error: "not found" });
  } catch (error) {
    console.error("request failed:", error);
    json(res, 500, { error: error instanceof Error ? error.message : String(error) });
  }
});

await openHarness();
server.listen(PORT, HOST, () => {
  console.log(`\n  pi durable web demo`);
  console.log(`  http://${HOST}:${PORT}\n`);
  console.log(`  DB: ${DB}`);
  console.log(`  多个浏览器 / 标签页可以同时打开；每个标签页都能新建和 steer。\n`);
});

process.on("SIGINT", async () => {
  console.log("\nclosing...");
  server.close();
  await harness.close(context);
  process.exit(0);
});
