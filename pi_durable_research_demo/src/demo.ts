/**
 * pi durable — 小 demo，一条命令看一个特性。
 *
 *   npm run demo -- tour        # 一次跑完：会话 / 幂等提交 / fork / documents / 长任务
 *   npm run demo -- chat        # 真实（脚本化）模型的一轮对话
 *   npm run demo -- idempotent  # 同一个 requestId 提交两次，只问一次
 *   npm run demo -- fork        # 从某条 entry 分叉
 *   npm run demo -- wish 042    # 跑一条 wish 的 4 个 durable 阶段
 *   npm run demo -- crash       # 起 3 条 wish，然后 SIGKILL 自己（名场面）
 *   npm run demo -- resume      # 重新打开同一个 SQLite，继续未完成的任务
 *   npm run demo -- status      # 看已提交的 wish 状态与发布账本
 *   npm run demo -- reset       # 删除 demo 数据
 */
import { appendFile, mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
  AssistantEntry,
  createRegistry,
  defineDoc,
  defineExtension,
  defineTask,
  Harness,
} from "@earendil-works/pi-durable";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

const context = BACKGROUND_CONTEXT;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA = path.join(ROOT, "data");
const DB = process.env.DB_PATH ?? path.join(DATA, "demo.sqlite");
const LEDGER = path.join(DATA, "published.jsonl");

// ─────────────────────────────────────────────────────────────
// 0. 输出小工具
// ─────────────────────────────────────────────────────────────
const color = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
};
const stamp = () => new Date().toISOString().slice(11, 19);
const say = (...parts: unknown[]) => console.log(color.dim(`[${stamp()}]`), ...parts);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const banner = (title: string) => {
  console.log("");
  console.log(color.cyan("─".repeat(64)));
  console.log(color.bold(`  ${title}`));
  console.log(color.cyan("─".repeat(64)));
};

// ─────────────────────────────────────────────────────────────
// 1. 业务文档：wish 的状态和 transcript 存在同一个 storage 里
// ─────────────────────────────────────────────────────────────
type WishStatus = "queued" | "triaging" | "generating" | "qa" | "publishing" | "published";

type WishRecord = {
  wishId: string;
  title: string;
  status: WishStatus;
  stage: number;
  totalStages: number;
  log: string[];
  url?: string;
};

const WishDoc = defineDoc<WishRecord>({
  kind: "demo.wish",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({
    wishId: "",
    title: "",
    status: "queued",
    stage: 0,
    totalStages: 4,
    log: [],
  }),
  checkpointWhen: () => false,
});

// 一张“wish 索引”，让 status 命令不必猜 conversation id。
// 注意：它同样是一个 document，和 conversation 在同一个 storage 里。
type WishIndex = {
  wishes: Array<{ wishId: string; title: string; conversationId: string; taskId: string }>;
};

const WishIndexDoc = defineDoc<WishIndex>({
  kind: "demo.wish-index",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ wishes: [] }),
  checkpointWhen: () => false,
});

// ─────────────────────────────────────────────────────────────
// 2. 发布：真正的副作用，必须按 wishId 幂等
//    这不是 pi durable 替你做的，是“工具实现者”必须做对的。
// ─────────────────────────────────────────────────────────────
async function publishOnce(wishId: string, title: string) {
  await mkdir(DATA, { recursive: true });
  const rows: Array<{ wishId: string; title: string; at: string }> = [];
  try {
    const text = await readFile(LEDGER, "utf8");
    for (const line of text.split("\n")) {
      if (line.trim()) rows.push(JSON.parse(line));
    }
  } catch {
    // 第一次发布时账本还不存在
  }

  if (rows.some((row) => row.wishId === wishId)) {
    return { duplicate: true, url: `https://example.com/wish/${wishId}` };
  }

  await appendFile(LEDGER, `${JSON.stringify({ wishId, title, at: new Date().toISOString() })}\n`);
  return { duplicate: false, url: `https://example.com/wish/${wishId}` };
}

// ─────────────────────────────────────────────────────────────
// 3. 一个 wish = 一个 durable task，四个 phase
//    每个 phase 先提交“我在做什么”，再做事，再提交“做完了”。
//    进程死在任何位置，下一次从最后一个 checkpoint 继续。
// ─────────────────────────────────────────────────────────────
type WishInput = { wishId: string; title: string };
type WishState = { phase: "triage" | "generate" | "qa" | "publish" };

async function setDoc(
  runtime: Parameters<NonNullable<typeof WishTask>["phases"][string]>[1],
  ctx: typeof context,
  patch: Partial<WishRecord>,
  line?: string,
) {
  await runtime.commit(async (tx) => {
    const doc = await tx.doc(WishDoc, runtime.conversationId);
    Object.assign(doc, patch);
    if (line) doc.log.push(line);
  }, ctx);
}

const WishTask = defineTask<WishInput, WishState, { url: string; duplicate: boolean }>({
  name: "demo.wish",
  version: 1,
  initial: () => ({ phase: "triage" }),

  phases: {
    triage: async (task, runtime, ctx) => {
      const { wishId } = task.input;
      await setDoc(runtime, ctx, { status: "triaging", stage: 1 }, "▶ 读取 wish，判重 / 限流");
      await sleep(500);
      await setDoc(runtime, ctx, {}, "✓ 读取完成");
      say(color.green(`${wishId}`), "triage ✓");
      await runtime.sleepUntil(runtime.now() + 500, { phase: "generate" }, ctx);
    },

    generate: async (task, runtime, ctx) => {
      const { wishId } = task.input;
      await setDoc(runtime, ctx, { status: "generating", stage: 2 }, "▶ 生成单文件 HTML5 游戏");
      await sleep(700);
      await setDoc(runtime, ctx, {}, "✓ 生成完成：out/<wishId>/index.html");
      say(color.green(`${wishId}`), "generate ✓");
      await runtime.sleepUntil(runtime.now() + 500, { phase: "qa" }, ctx);
    },

    qa: async (task, runtime, ctx) => {
      const { wishId } = task.input;
      await setDoc(runtime, ctx, { status: "qa", stage: 3 }, "▶ Playwright 加载，抓 console error");
      await sleep(700);
      await setDoc(runtime, ctx, {}, "✓ QA 通过");
      say(color.green(`${wishId}`), "qa ✓");
      await runtime.sleepUntil(runtime.now() + 500, { phase: "publish" }, ctx);
    },

    publish: async (task, runtime, ctx) => {
      const { wishId, title } = task.input;
      await setDoc(runtime, ctx, { status: "publishing", stage: 4 }, "▶ 发布（按 wishId 幂等）");
      const result = await publishOnce(wishId, title);
      await runtime.commit(async (tx) => {
        const doc = await tx.doc(WishDoc, runtime.conversationId);
        doc.status = "published";
        doc.stage = 4;
        doc.url = result.url;
        doc.log.push(result.duplicate ? "✓ 账本里已存在，跳过（没有重复发布）" : "✓ 发布成功");
        return {
          status: "terminal",
          outcome: { status: "completed", result: { url: result.url, duplicate: result.duplicate } },
        };
      }, ctx);
      say(
        color.green(`${wishId}`),
        result.duplicate ? "publish ✓ (already there, skipped)" : "publish ✓",
      );
    },
  },

  abort: async (_task, runtime, ctx) => {
    await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
  },
});

// 任务定义按“扩展名 + 任务名”解析。conversation 必须选中这个扩展，
// 否则进程重启后任务会被标记为 blocked / missing_task。
const WishExtension = defineExtension({ name: "wish-factory", tasks: [WishTask] });

// ─────────────────────────────────────────────────────────────
// 4. 打开 harness：SQLite + 一个扩展
// ─────────────────────────────────────────────────────────────
async function openHarness(options: { tokensPerSecond?: number } = {}) {
  await mkdir(DATA, { recursive: true });
  const faux = fauxProvider(
    options.tokensPerSecond === undefined ? {} : { tokensPerSecond: options.tokensPerSecond },
  );
  const models = createModels();
  models.setProvider(faux.provider);

  const registry = createRegistry();
  registry.install(WishExtension);

  const harness = await Harness.open(
    await openNodeSqliteStorage(DB),
    { models, registry },
    context,
  );
  return { harness, faux };
}

async function createWish(
  harness: Harness,
  root: Awaited<ReturnType<Harness["root"]>>,
  wish: { wishId: string; title: string },
) {
  const conversation = await harness.createConversation(
    {
      ownership: { kind: "ownerless" },
      // 选中扩展，任务定义才会在重启后被解析到。
      agent: { extensions: [WishExtension] },
      init: async (tx, id) => {
        const doc = await tx.doc(WishDoc, id);
        doc.wishId = wish.wishId;
        doc.title = wish.title;
        doc.status = "queued";
        doc.log.push(`created: ${wish.title}`);
      },
    },
    context,
  );

  const taskId = await conversation.commit(
    (tx) => tx.createTask(WishTask, wish, { ownership: { kind: "conversation" } }),
    context,
  );

  await root.commit(async (tx) => {
    const index = await tx.doc(WishIndexDoc, root.id);
    index.wishes.push({
      wishId: wish.wishId,
      title: wish.title,
      conversationId: conversation.id,
      taskId: String(taskId),
    });
  }, context);

  return { conversation, taskId };
}

// ─────────────────────────────────────────────────────────────
// 5. 各个场景
// ─────────────────────────────────────────────────────────────
async function sceneChat(faux: ReturnType<typeof fauxProvider>) {
  banner("场景 1 · 会话 + 提交：答案先落盘，再显示");
  const { harness } = await openHarness();
  const root = await harness.root(context);
  const conversation = await harness.createConversation(
    {
      ownership: { kind: "ownerless" },
      agent: { model: { provider: "faux", modelId: "faux-1" } },
    },
    context,
  );

  faux.setResponses([fauxAssistantMessage("巴黎。")]);
  const submission = await conversation.submit(
    { type: "input", content: "法国的首都是哪里？", requestId: "demo:capital-1" },
    context,
  );
  const settled = await submission.wait(context);
  if (settled.status === "done" && settled.type === "input") {
    await conversation.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
  }

  const entries = await conversation.entries({}, 20, undefined, context);
  console.log(
    "  transcript:",
    [...entries.items].reverse().map((entry) => entry.kind).join(" → "),
  );
  console.log("  submission id:", submission.id);
  await harness.close(context);
  return conversation.id;
}

async function sceneIdempotent(faux: ReturnType<typeof fauxProvider>) {
  banner("场景 2 · 恰好一次：同一个 requestId 提交两次");
  const { harness } = await openHarness();
  const conversation = await harness.createConversation(
    {
      ownership: { kind: "ownerless" },
      agent: { model: { provider: "faux", modelId: "faux-1" } },
    },
    context,
  );

  faux.setResponses([fauxAssistantMessage("记下了：周四下午三点。")]);
  const first = await conversation.submit(
    { type: "input", content: "提醒我周四下午三点开会", requestId: "demo:reminder-42" },
    context,
  );
  const firstSettled = await first.wait(context);
  if (firstSettled.status === "done" && firstSettled.type === "input") {
    await conversation.commit((tx) => tx.entry(AssistantEntry, firstSettled.answer), context);
  }

  const again = await conversation.submit(
    { type: "input", content: "提醒我周四下午三点开会", requestId: "demo:reminder-42" },
    context,
  );

  console.log("  第一次 submission id:", first.id);
  console.log("  第二次 submission id:", again.id);
  console.log("  相同 →", first.id === again.id ? color.green("只问了一次") : color.red("问了两次"));

  const entries = await conversation.entries({}, 50, undefined, context);
  const userEntries = entries.items.filter((entry) => entry.kind === "pi.user");
  console.log("  user entries:", userEntries.length);
  await harness.close(context);
}

async function sceneFork(faux: ReturnType<typeof fauxProvider>) {
  banner("场景 3 · fork：从某条 entry 分叉，不拷贝之后的历史");
  const { harness } = await openHarness();
  const conversation = await harness.createConversation(
    {
      ownership: { kind: "ownerless" },
      agent: { model: { provider: "faux", modelId: "faux-1" } },
    },
    context,
  );

  faux.setResponses([fauxAssistantMessage("第一版：用红色主题。"), fauxAssistantMessage("第二版：用蓝色主题。")]);

  const first = await conversation.submit(
    { type: "input", content: "设计一个落地页", requestId: "demo:fork-1" },
    context,
  );
  const firstAnswer = await first.wait(context);
  if (firstAnswer.status === "done" && firstAnswer.type === "input") {
    await conversation.commit((tx) => tx.entry(AssistantEntry, firstAnswer.answer), context);
  }

  const second = await conversation.submit(
    { type: "input", content: "把主题改成蓝色", requestId: "demo:fork-2" },
    context,
  );
  const secondAnswer = await second.wait(context);
  if (secondAnswer.status === "done" && secondAnswer.type === "input") {
    await conversation.commit((tx) => tx.entry(AssistantEntry, secondAnswer.answer), context);
  }

  const all = await conversation.entries({}, 50, undefined, context);
  const firstUser = [...all.items].reverse().find((entry) => entry.kind === "pi.user");
  if (!firstUser) throw new Error("no user entry to fork at");

  const forked = await conversation.fork(firstUser.id, { ownership: { kind: "ownerless" } }, context);
  const parentEntries = await conversation.entries({}, 50, undefined, context);
  const forkEntries = await forked.entries({}, 50, undefined, context);

  console.log("  父对话 entries:", parentEntries.items.length);
  console.log("  fork  entries:", forkEntries.items.length, color.dim("（只看到 fork 点之前的内容）"));
  console.log("  fork id:", forked.id, " parent id:", conversation.id);
  await harness.close(context);
}

async function sceneWish(wishId = "042") {
  banner(`场景 4 · 一条 wish = 一条 durable 任务（${wishId}）`);
  const { harness } = await openHarness();
  const root = await harness.root(context);
  const { conversation, taskId } = await createWish(harness, root, {
    wishId,
    title: "一个只用方向键、但会重力反转的小游戏",
  });

  harness.resume();
  const settled = await harness.waitForTask(taskId, context);
  const doc = await harness.snapshot(WishDoc, conversation.id, context);

  console.log("\n  task outcome:", JSON.stringify(settled.state.outcome));
  console.log("  wish doc:", JSON.stringify(doc, null, 2).replaceAll("\n", "\n  "));
  console.log("  文件位置:", path.join(DATA, "published.jsonl"));
  await harness.close(context);
}

async function sceneCrash() {
  banner("场景 5 · 名场面：跑到一半 SIGKILL");
  await rm(DB, { force: true });
  await rm(LEDGER, { force: true });

  const { harness } = await openHarness();
  const root = await harness.root(context);

  const wishes = [
    { wishId: "101", title: "重力反转小游戏" },
    { wishId: "102", title: "用方向键做一款贪吃蛇" },
    { wishId: "103", title: "一个只有一关的塔防" },
  ];
  for (const wish of wishes) await createWish(harness, root, wish);

  console.log("  已创建 3 条 wish，全部写进同一个 SQLite：", DB);
  console.log(color.yellow("  3.2 秒后对本进程执行 SIGKILL —— 模拟断电 / 容器被杀"));
  console.log(color.dim("  （你会看到进程直接消失，不会有任何清理代码运行）"));
  console.log("");

  harness.resume();
  setTimeout(() => {
    console.log(color.red("\n  >>> SIGKILL <<<\n"));
    process.kill(process.pid, "SIGKILL");
  }, 3200);

  // 让调度器一直活着
  await new Promise(() => {});
}

async function sceneResume() {
  banner("场景 6 · 重新打开同一个 SQLite，从 checkpoint 继续");
  const { harness } = await openHarness();
  const root = await harness.root(context);
  const index =
    (await harness.snapshot(WishIndexDoc, root.id, context)) ?? { wishes: [] };

  if (index.wishes.length === 0) {
    console.log("  没有 wish。先跑 `npm run demo -- crash`。");
    await harness.close(context);
    return;
  }

  const unfinished: typeof index.wishes = [];
  for (const wish of index.wishes) {
    const task = await harness.getTask(Number(wish.taskId) as TaskId, context);
    const status = task?.state?.status ?? "missing";
    console.log(`  #${wish.wishId}  task=${status}`);
    if (status === "running" || status === "sleeping" || status === "blocked") unfinished.push(wish);
  }

  console.log(`\n  未完成任务: ${unfinished.length}`);
  harness.resume();
  // keep 会遍历所有 ownerless conversation，把 sleeping / pending 的任务重新调度起来。
  await harness.waitForIdle(context);

  for (const wish of index.wishes) {
    const task = await harness.getTask(Number(wish.taskId) as TaskId, context);
    const state = task?.state;
    console.log(
      `  #${wish.wishId}  ->`,
      state?.status === "completed"
        ? JSON.stringify(state.outcome)
        : JSON.stringify(state),
    );
  }

  const ledger = await readFile(LEDGER, "utf8").catch(() => "");
  const lines = ledger.split("\n").filter(Boolean);
  console.log(`\n  published.jsonl 行数: ${lines.length}（应为 3，不是 6）`);
  console.log("  每行:", lines.map((line) => JSON.parse(line).wishId).join(", "));
  await harness.close(context);
}

async function sceneStatus() {
  banner("当前已提交状态");
  const { harness } = await openHarness();
  const root = await harness.root(context);
  const index =
    (await harness.snapshot(WishIndexDoc, root.id, context)) ?? { wishes: [] };

  if (index.wishes.length === 0) {
    console.log("  (空) 先跑 `npm run demo -- tour` 或 `npm run demo -- crash`");
  }

  for (const wish of index.wishes) {
    const doc = await harness.snapshot(WishDoc, wish.conversationId as ConversationId, context).catch(() => undefined);
    const task = await harness.getTask(Number(wish.taskId) as TaskId, context);
    const taskStatus = task?.state?.status ?? "missing";
    console.log(
      `  #${wish.wishId}  ${String(doc?.status ?? "?").padEnd(11)} ` +
        `stage ${doc?.stage ?? "?"}/${doc?.totalStages ?? 4}  task=${taskStatus}  ${wish.title}`,
    );
  }

  const ledger = await readFile(LEDGER, "utf8").catch(() => "");
  console.log(`  published.jsonl: ${ledger.split("\n").filter(Boolean).length} 行`);
  await harness.close(context);
}

async function sceneTour() {
  await rm(DB, { force: true });
  await rm(LEDGER, { force: true });

  const { faux } = await openHarness();
  await sceneChat(faux);
  await sceneIdempotent(faux);
  await sceneFork(faux);
  await sceneWish("042");

  banner("tour 完成");
  console.log("  接下来跑崩溃实验：");
  console.log("    npm run demo -- crash     # 3.2 秒后 SIGKILL");
  console.log("    npm run demo -- resume    # 从 checkpoint 继续");
  console.log("    npm run demo -- status    # 看最终状态");
}

// ─────────────────────────────────────────────────────────────
// 6. CLI
// ─────────────────────────────────────────────────────────────
const [, , command = "tour", arg] = process.argv;

try {
  switch (command) {
    case "tour":
      await sceneTour();
      break;
    case "chat": {
      const { faux } = await openHarness();
      await sceneChat(faux);
      break;
    }
    case "idempotent": {
      const { faux } = await openHarness();
      await sceneIdempotent(faux);
      break;
    }
    case "fork": {
      const { faux } = await openHarness();
      await sceneFork(faux);
      break;
    }
    case "wish":
      await sceneWish(arg ?? "042");
      break;
    case "minimal":
      await import("./minimal.ts");
      break;
    case "crash":
      await sceneCrash();
      break;
    case "resume":
      await sceneResume();
      break;
    case "status":
      await sceneStatus();
      break;
    case "reset":
      await rm(DB, { force: true });
      await rm(LEDGER, { force: true });
      console.log("已删除 demo 数据。");
      break;
    default:
      console.log(`未知命令: ${command}`);
      console.log("可用: tour | chat | idempotent | fork | wish | crash | resume | status | reset");
      process.exitCode = 1;
  }
} catch (error) {
  console.error(color.red("demo 失败:"), error);
  process.exitCode = 1;
}
