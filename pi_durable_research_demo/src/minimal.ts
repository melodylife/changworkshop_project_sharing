/**
 * 最小骨架：一个 storage、一个 task、一次 submit、一次 resume。
 *
 *   npm run demo -- minimal
 *
 * 这个文件对应视频里“框架不复杂，你只需要写四件事”的部分。
 */
import { rm } from "node:fs/promises";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  createRegistry,
  defineExtension,
  defineTask,
  Harness,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

const context = BACKGROUND_CONTEXT;
const db = "/tmp/pi-durable-minimal.sqlite";
await rm(db, { force: true });

// 1. 一个 task：两个 phase，每个 phase 先提交 checkpoint，再往下走。
const Hello = defineTask<{ name: string }, { phase: "greet" } | { phase: "done" }, string>({
  name: "demo.hello",
  version: 1,
  initial: () => ({ phase: "greet" }),
  phases: {
    greet: async (task, runtime, ctx) => {
      console.log(`hello, ${task.input.name} (attempt in greet)`);
      await runtime.sleepUntil(runtime.now() + 300, { phase: "done" }, ctx);
    },
    done: async (task, runtime, ctx) => {
      console.log(`goodbye, ${task.input.name}`);
      await runtime.commit(
        () => ({
          status: "terminal",
          outcome: { status: "completed", result: `greeted ${task.input.name}` },
        }),
        ctx,
      );
    },
  },
  abort: async (_task, runtime, ctx) => {
    await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
  },
});

// 2. 一个 registry + 一个 extension。
const HelloExt = defineExtension({ name: "hello", tasks: [Hello] });
const registry = createRegistry();
registry.install(HelloExt);

// 3. 打开 SQLite storage（换成 JSONL / Memory 只改这一行）。
const harness = await Harness.open(
  await openNodeSqliteStorage(db),
  { models: createModels(), registry },
  context,
);

const root = await harness.root(context, { agent: { extensions: [HelloExt] } });
const taskId = await root.commit(
  (tx) => tx.createTask(Hello, { name: "pi durable" }, { ownership: { kind: "conversation" } }),
  context,
);

// 4. 等它跑完；进程重启后用 harness.resume() 继续。
harness.resume();
const settled = await harness.waitForTask(taskId, context);
console.log("outcome:", settled.state.outcome);

await harness.close(context);
