/**
 * 一个确定性的“线上调研 agent”，用来演示：
 *   - 一条 conversation = 一个调研任务
 *   - 多个浏览器同时看同一份已提交状态
 *   - 任务运行中发送 steer，下一次 phase 采纳
 *   - 追加调研议题：触发额外的定向检索，并允许在成稿前再补一轮
 *   - PPT 风格作为显式参数（editorial / dark / warm / mono）
 *
 * 真实产品里，把 phase 里的 mock 搜索换成真实搜索 API、把报告生成换成模型调用即可；
 * durable / conversation / steer 的机制不变。
 *
 * 注意：一个 task phase 只做一次 runtime.commit()。
 * 多个 commit 连续写同一个 document 会触发 Chord 的 "Cannot use a settled overlay"。
 *
 * 流程（约 4.8 分钟）：
 *   拆解 → 搜索 → 市场面 → 竞品面 → 用户面 → 分析 → 补充调研 → 成稿
 * 成稿阶段如果发现新的追加议题还没被消费，会自动回到「补充调研」再跑一轮。
 */
import { defineDoc, defineExtension, defineTask } from "@earendil-works/pi-durable";

export type ResearchStatus =
  | "queued"
  | "planning"
  | "searching"
  | "reading"
  | "analyzing"
  | "deepening"
  | "writing"
  | "done";

export type Source = { title: string; url: string; kind: string };
export type Finding = { title: string; detail: string; evidence: string };
export type Player = { name: string; positioning: string; strength: string; gap: string };
export type Addendum = { text: string; at: number; consumed: boolean; round: number };

export type ResearchRecord = {
  id: string;
  topic: string;
  status: ResearchStatus;
  progress: number; // 1..8 当前 phase；9 = 完成
  queries: string[];
  sources: Source[];
  findings: Finding[];
  players: Player[];
  risks: string[];
  recommendations: string[];
  addenda: Addendum[];
  deepenRounds: number;
  style: string;
  forkedFrom?: string;
  summary?: string;
  steerNotes: string[];
  adoptedSteers: number;
  log: string[];
  report?: string;
  createdAt: number;
  finishedAt?: number;
};

export const ResearchDoc = defineDoc<ResearchRecord>({
  kind: "demo.research",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({
    id: "",
    topic: "",
    status: "queued",
    progress: 1,
    queries: [],
    sources: [],
    findings: [],
    players: [],
    risks: [],
    recommendations: [],
    addenda: [],
    deepenRounds: 0,
    style: "editorial",
    steerNotes: [],
    adoptedSteers: 0,
    log: [],
    createdAt: Date.now(),
  }),
  checkpointWhen: () => false,
});

export type ResearchIndex = {
  items: Array<{ id: string; topic: string; taskId: string; createdAt: number }>;
};

export const ResearchIndexDoc = defineDoc<ResearchIndex>({
  kind: "demo.research-index",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

type ResearchInput = { topic: string };
type ResearchState = {
  phase:
    | "plan"
    | "search"
    | "read_market"
    | "read_players"
    | "read_users"
    | "analyze"
    | "deepen"
    | "synthesize";
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 每个 phase 的“工作”时长。总时长 ≈ 4.8 分钟，留足 steer 窗口。 */
const DURATION = {
  plan: 18_000,
  search: 42_000,
  read_market: 38_000,
  read_players: 38_000,
  read_users: 38_000,
  analyze: 42_000,
  deepen: 30_000,
  synthesize: 40_000,
};

export const STYLE_IDS = ["editorial", "dark", "warm", "mono"] as const;
export type StyleId = (typeof STYLE_IDS)[number];

/** 从一段 steer 文本里解析「追加议题」。 */
export function parseAddendum(text: string, kind?: string): string | null {
  if (kind === "addendum") return text.trim() || null;
  const m = text.match(
    /^\s*(?:追加调研|补充调研|再调研|追加议题|补充议题|addendum|add)[：:]\s*(.+)$/i,
  );
  if (m) return m[1].trim();
  const plus = text.match(/^\s*\+\s*(.+)$/);
  if (plus) return plus[1].trim();
  return null;
}

/** 从 steer 文本里解析 PPT 风格；没提到就返回 null。 */
export function parseStyle(text: string): StyleId | null {
  if (/深色|暗色|夜间|dark/i.test(text)) return "dark";
  if (/暖色|米色|杂志|warm|beige|magazine/i.test(text)) return "warm";
  if (/黑白|极简|mono|grayscale|黑白灰/i.test(text)) return "mono";
  if (/编辑风|默认风|editorial/i.test(text)) return "editorial";
  return null;
}

function makeQueries(topic: string) {
  return [
    `${topic} 市场规模 与 增长 2026`,
    `${topic} 头部玩家 产品 对比`,
    `${topic} 技术路线 优劣 分析`,
    `${topic} 用户访谈 真实 痛点`,
    `${topic} 商业模式 与 定价 策略`,
    `${topic} 未来 12 个月 关键变量`,
  ];
}

function makeSources(topic: string): Source[] {
  const t = encodeURIComponent(topic);
  return [
    { kind: "行业报告", title: `${topic} 行业白皮书（2026 Q3）`, url: `https://example.com/reports/${t}/whitepaper-2026q3` },
    { kind: "厂商文档", title: `${topic} 主流产品能力矩阵`, url: `https://example.com/vendor/${t}/capability-matrix` },
    { kind: "开发者社区", title: `${topic}：一线团队的落地复盘`, url: `https://example.com/community/${t}/field-notes` },
    { kind: "用户访谈", title: `${topic} 用户访谈纪要（12 位）`, url: `https://example.com/interviews/${t}/12-users` },
    { kind: "竞品拆解", title: `${topic} 四个玩家定价与功能拆解`, url: `https://example.com/teardown/${t}/pricing` },
    { kind: "学术论文", title: `${topic} 相关方法综述（arXiv 2026）`, url: `https://example.com/papers/${t}/survey-2026` },
    { kind: "投资机构", title: `${topic} 赛道投融资观察`, url: `https://example.com/venture/${t}/funding-watch` },
    { kind: "媒体评测", title: `${topic} 横向评测：稳定性与成本`, url: `https://example.com/review/${t}/benchmark` },
  ];
}

function makeAddendumSources(topic: string, addendum: string): Source[] {
  const t = encodeURIComponent(topic);
  const a = encodeURIComponent(addendum);
  return [
    {
      kind: "追加调研",
      title: `${addendum}：定向检索与来源汇总`,
      url: `https://example.com/addendum/${t}/${a}/brief`,
    },
    {
      kind: "追加调研",
      title: `${addendum}：相关案例与数据点`,
      url: `https://example.com/addendum/${t}/${a}/cases`,
    },
  ];
}

function makeFindings(topic: string): Finding[] {
  return [
    {
      title: "需求重心从“能力演示”转向“可运维交付”",
      detail: `在和 ${topic} 相关的 12 份访谈里，被提到最多的不是功能数量，而是失败后的恢复、权限边界和成本可预测性。采购方开始把“能不能长期跑”写进验收标准。`,
      evidence: "用户访谈 12 份 · 9 份提到稳定性；6 份把回滚能力列为硬指标",
    },
    {
      title: "头部靠生态，腰部靠交付速度",
      detail: `头部玩家用平台化和集成能力锁定大客户；中小团队则在 2-4 周内完成定制交付，用速度换市场。中间层产品最尴尬：既没有生态，也拼不过定制。`,
      evidence: "竞品拆解 4 家 · 交付周期 2 周 vs 8-12 周",
    },
    {
      title: "成本结构正在从“按席位”迁移到“按结果”",
      detail: `超过一半的受访团队在重新谈计价方式：从固定订阅转向按任务、按成功结果或按节省的人力计费。这会让毛利波动变大，但客户接受度明显更高。`,
      evidence: "定价拆解 · 7/12 团队正在或计划调整计价模型",
    },
    {
      title: "真正的差异化在“领域数据闭环”",
      detail: `通用能力趋同之后，能持续积累领域反馈、把人工修正变成训练信号的团队，迭代速度会拉开一个身位。没有数据闭环的产品，6 个月后功能表会高度相似。`,
      evidence: "社区复盘 · 迭代速度差异 3-5 倍；论文综述支持数据飞轮结论",
    },
    {
      title: "合规与可解释性成为采购前置条件",
      detail: `金融、医疗、政企客户把审计日志、数据驻留和输出可解释性放在 POC 之前。缺失这些能力的产品，往往连投标资格都拿不到。`,
      evidence: "行业白皮书 · 68% 的受访买方要求审计日志",
    },
  ];
}

function makeAddendumFinding(addendum: string): Finding {
  return {
    title: `追加议题：${addendum}`,
    detail: `围绕「${addendum}」补做了一轮定向检索。现有主报告来源对该议题的直接覆盖不足，但从相邻场景的用户反馈和厂商路线图里能找到可迁移的信号。建议把它作为下一轮 POC 的验证项，先小范围验证，再写进主结论。`,
    evidence: "追加检索 · 2 个补充来源；覆盖度有限，标注为「待验证」",
  };
}

function makePlayers(topic: string): Player[] {
  return [
    {
      name: "平台型玩家",
      positioning: "以生态和集成能力覆盖大客户",
      strength: "渠道、品牌、既有系统粘性",
      gap: "定制慢、价格高，中小客户用不起来",
    },
    {
      name: "垂直型玩家",
      positioning: `深耕 ${topic} 的单一高价值场景`,
      strength: "领域数据、交付质量、客户信任",
      gap: "场景天花板明显，跨行业复制成本高",
    },
    {
      name: "工具型玩家",
      positioning: "低门槛、自助式、快速上手",
      strength: "获客成本低、产品迭代快",
      gap: "客单价低，企业级能力（权限/审计）薄弱",
    },
    {
      name: "服务型玩家",
      positioning: "以项目制交付换取现金流",
      strength: "响应快、可按客户改流程",
      gap: "难规模化，毛利随人力波动",
    },
  ];
}

function makeRisks(topic: string) {
  return [
    `需求被高估：${topic} 的“必须性”在不同行业差异很大，通用方案容易做成四不像。`,
    "价格战提前到来：能力趋同后，腰部玩家会用低价换案例，压缩整体毛利。",
    "合规门槛抬升：审计、数据驻留、模型可解释性会淘汰一批小团队。",
    "交付不可复制：过度定制的项目制收入，会在扩张时反过来拖慢增长。",
  ];
}

function makeRecommendations(topic: string, focus: string | undefined, addenda: Addendum[]) {
  const base = [
    `先锁定一个可量化的高频场景，用 ${topic} 解决“每周都要发生”的问题，而不是演示型需求。`,
    "把“失败后可恢复”做成产品能力：检查点、重试、人工接管，这三件事比多两个功能更能拿下企业单。",
    "计价从席位转向“基础订阅 + 结果计费”，先用小规模试点验证客户的价格接受区间。",
    "建立领域数据闭环：把人工修正、驳回原因、复跑结果沉淀成评测集，按月迭代。",
    "预留合规能力：审计日志、数据驻留、权限分级，在 POC 阶段就展示，而不是等采购提。",
  ];
  if (focus) {
    base.unshift(`围绕「${focus}」收敛范围：把它作为本轮调研的第一优先级，其他建议降级为背景。`);
  }
  addenda.forEach((a) => {
    base.push(`追加议题「${a.text}」建议单独立项验证：先补样本，再判断是否并入主线，不要直接混进主结论。`);
  });
  return base;
}

function buildReport(doc: ResearchRecord, steer: string[]) {
  const focus = steer.at(-1);
  const lines: string[] = [];
  lines.push(`# ${doc.topic} · 调研报告`, "");
  lines.push("> 演示数据：本报告由 mock 调研管线生成，用于展示 durable task / steer / 追加调研 / 多端同步，不代表真实市场结论。", "");

  lines.push("## 执行摘要", "");
  lines.push(
    doc.summary ||
      (focus
        ? `本轮调研围绕「${focus}」重新收敛。${doc.topic} 的机会不在通用能力，而在能长期稳定交付的细分场景；决定成败的是恢复能力、领域数据闭环和可预测的成本结构。`
        : `${doc.topic} 的机会不在通用能力，而在能长期稳定交付的细分场景；决定成败的是恢复能力、领域数据闭环和可预测的成本结构。`),
    "",
  );

  lines.push("## 调研方法", "");
  lines.push(`- 检索式：${doc.queries.join("；")}`);
  lines.push(`- 来源：${doc.sources.length} 篇（${[...new Set(doc.sources.map((s) => s.kind))].join(" / ")}）`);
  lines.push("- 阅读顺序：市场面 → 竞品面 → 用户面");
  if (doc.addenda.length) {
    lines.push(`- 追加调研：${doc.addenda.length} 个议题，共 ${doc.deepenRounds} 轮补充`);
  }
  lines.push("");

  lines.push("## 关键发现", "");
  doc.findings.forEach((f, i) => {
    lines.push(`### ${i + 1}. ${f.title}`, "", f.detail, "", `证据：${f.evidence}`, "");
  });

  lines.push("## 竞争格局", "");
  doc.players.forEach((p) => {
    lines.push(`- **${p.name}** — 定位：${p.positioning}；优势：${p.strength}；短板：${p.gap}`);
  });
  lines.push("");

  lines.push("## 风险与不确定性", "");
  doc.risks.forEach((r) => lines.push(`- ${r}`));
  lines.push("");

  lines.push("## 行动建议", "");
  doc.recommendations.forEach((r, i) => lines.push(`${i + 1}. ${r}`));
  lines.push("");

  if (doc.addenda.length) {
    lines.push("## 追加调研", "");
    doc.addenda.forEach((a) => {
      lines.push(`- 第 ${a.round} 轮：${a.text}（${a.consumed ? "已补充" : "待补充"}）`);
    });
    lines.push("");
  }

  lines.push("## 来源", "");
  doc.sources.forEach((s) => lines.push(`- [${s.kind}] ${s.title} — ${s.url}`));
  lines.push("");

  if (steer.length) {
    lines.push("## 你的补充（steer）", "");
    steer.forEach((note) => lines.push(`- ${note}`));
    lines.push("");
  }

  return lines.join("\n");
}

function adoptSteer(doc: ResearchRecord) {
  if (doc.steerNotes.length > doc.adoptedSteers) {
    const fresh = doc.steerNotes.slice(doc.adoptedSteers);
    doc.adoptedSteers = doc.steerNotes.length;
    doc.log.push(`◆ 采纳 steer：${fresh.join("；")}`);
    return true;
  }
  return false;
}

/** 用 DeepSeek 生成执行摘要；失败时由调用方回退到模板。 */
async function deepseekSummary(
  runtime: { models?: any; signal?: AbortSignal },
  topic: string,
  findings: Finding[],
  focus?: string,
) {
  const model = runtime.models?.getModel?.("deepseek", "deepseek-flash");
  if (!model) return undefined;

  const prompt = [
    "你是行业研究分析师。根据下面的调研发现，用简体中文写一段 120-180 字的执行摘要。",
    "要求：只基于给出的信息，不要编造数字；不要分点；先给结论，再给一句风险提示。",
    `主题：${topic}`,
    focus ? `重点：${focus}` : "",
    "关键发现：",
    ...findings.map((f, i) => `${i + 1}. ${f.title}：${f.detail}`),
  ]
    .filter(Boolean)
    .join("\n");

  const result = await runtime.models.complete(model, {
    systemPrompt: "你是一名严谨的行业研究分析师，写作简洁、克制，不堆砌形容词。",
    messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
  });

  if (result?.stopReason === "error") {
    throw new Error(result.errorMessage ?? "DeepSeek 返回错误");
  }

  const text = (result?.content ?? [])
    .filter((block: any) => block.type === "text")
    .map((block: any) => block.text)
    .join("")
    .trim();
  return text || undefined;
}

export const ResearchTask = defineTask<ResearchInput, ResearchState, { report: string }>({
  name: "demo.research",
  version: 1,
  initial: () => ({ phase: "plan" }),

  phases: {
    plan: async (task, runtime, ctx) => {
      await sleep(DURATION.plan);
      await runtime.commit(async (tx) => {
        const doc = await tx.doc(ResearchDoc, runtime.conversationId);
        adoptSteer(doc);
        doc.status = "searching";
        doc.progress = 2;
        doc.queries = makeQueries(task.input.topic);
        doc.log.push(`▶ 拆解完成，生成 ${doc.queries.length} 条检索式`);
        doc.queries.forEach((q, i) => doc.log.push(`  ${i + 1}. ${q}`));
        return {
          status: "sleeping",
          until: runtime.now() + 300,
          checkpoint: { phase: "search" },
        };
      }, ctx);
    },

    search: async (task, runtime, ctx) => {
      await sleep(DURATION.search);
      await runtime.commit(async (tx) => {
        const doc = await tx.doc(ResearchDoc, runtime.conversationId);
        adoptSteer(doc);
        doc.sources = makeSources(task.input.topic);
        doc.status = "reading";
        doc.progress = 3;
        doc.log.push(`▶ 搜索完成：${doc.sources.length} 个来源，${doc.sources.filter((s) => s.kind === "用户访谈").length} 份一手访谈`);
        doc.sources.forEach((s) => doc.log.push(`  [${s.kind}] ${s.title}`));
        return {
          status: "sleeping",
          until: runtime.now() + 300,
          checkpoint: { phase: "read_market" },
        };
      }, ctx);
    },

    read_market: async (_task, runtime, ctx) => {
      await sleep(DURATION.read_market);
      await runtime.commit(async (tx) => {
        const doc = await tx.doc(ResearchDoc, runtime.conversationId);
        adoptSteer(doc);
        doc.progress = 4;
        doc.log.push("▶ 市场面精读完成：规模、增速、采购预算三条线交叉验证");
        return {
          status: "sleeping",
          until: runtime.now() + 300,
          checkpoint: { phase: "read_players" },
        };
      }, ctx);
    },

    read_players: async (_task, runtime, ctx) => {
      await sleep(DURATION.read_players);
      await runtime.commit(async (tx) => {
        const doc = await tx.doc(ResearchDoc, runtime.conversationId);
        adoptSteer(doc);
        doc.progress = 5;
        doc.players = makePlayers(doc.topic);
        doc.log.push(`▶ 竞品面精读完成：拆解 ${doc.players.length} 类玩家的定位 / 优势 / 短板`);
        return {
          status: "sleeping",
          until: runtime.now() + 300,
          checkpoint: { phase: "read_users" },
        };
      }, ctx);
    },

    read_users: async (_task, runtime, ctx) => {
      await sleep(DURATION.read_users);
      await runtime.commit(async (tx) => {
        const doc = await tx.doc(ResearchDoc, runtime.conversationId);
        adoptSteer(doc);
        doc.status = "analyzing";
        doc.progress = 6;
        doc.log.push("▶ 用户面精读完成：12 份访谈归并出 5 类高频诉求");
        return {
          status: "sleeping",
          until: runtime.now() + 300,
          checkpoint: { phase: "analyze" },
        };
      }, ctx);
    },

    analyze: async (task, runtime, ctx) => {
      await sleep(DURATION.analyze);

      // 先读一次当前状态，拿到最新 steer；模型调用必须在 commit 之外。
      const view = await runtime.snapshot(ResearchDoc, runtime.conversationId, ctx);
      const findings = makeFindings(task.input.topic);
      let generated: string | undefined;
      let modelError: string | undefined;
      try {
        generated = await deepseekSummary(runtime, task.input.topic, findings, view?.steerNotes.at(-1));
      } catch (error) {
        modelError = error instanceof Error ? error.message : String(error);
      }

      await runtime.commit(async (tx) => {
        const doc = await tx.doc(ResearchDoc, runtime.conversationId);
        adoptSteer(doc);
        doc.status = "deepening";
        doc.progress = 7;
        doc.findings = findings;
        doc.risks = makeRisks(task.input.topic);
        doc.summary =
          generated ||
          (doc.steerNotes.length
            ? `围绕「${doc.steerNotes.at(-1)}」收敛后，${doc.topic} 的优先级从“功能覆盖”转向“稳定交付 + 领域闭环”。`
            : `${doc.topic} 的优先级从“功能覆盖”转向“稳定交付 + 领域闭环”。`);
        if (generated) {
          doc.log.push("◆ DeepSeek 生成执行摘要");
        } else if (modelError) {
          doc.log.push(`⚠ DeepSeek 摘要失败，回退模板：${modelError.slice(0, 120)}`);
        }
        doc.log.push(`▶ 综合分析完成：形成 ${doc.findings.length} 条关键发现、${doc.risks.length} 条风险`);
        return {
          status: "sleeping",
          until: runtime.now() + 300,
          checkpoint: { phase: "deepen" },
        };
      }, ctx);
    },

    deepen: async (_task, runtime, ctx) => {
      await sleep(DURATION.deepen);
      await runtime.commit(async (tx) => {
        const doc = await tx.doc(ResearchDoc, runtime.conversationId);
        adoptSteer(doc);
        const pending = doc.addenda.filter((a) => !a.consumed);
        if (pending.length) {
          doc.deepenRounds += 1;
          for (const a of pending) {
            a.consumed = true;
            a.round = doc.deepenRounds;
            const extra = makeAddendumSources(doc.topic, a.text);
            doc.sources.push(...extra);
            doc.findings.push(makeAddendumFinding(a.text));
            doc.log.push(`＋ 追加调研「${a.text}」：补到 ${extra.length} 个来源、1 条发现`);
          }
        } else {
          doc.log.push("▶ 补充调研检查：没有新的追加议题");
        }
        doc.status = "writing";
        doc.progress = 8;
        return {
          status: "sleeping",
          until: runtime.now() + 300,
          checkpoint: { phase: "synthesize" },
        };
      }, ctx);
    },

    synthesize: async (_task, runtime, ctx) => {
      await sleep(DURATION.synthesize);
      await runtime.commit(async (tx) => {
        const doc = await tx.doc(ResearchDoc, runtime.conversationId);
        adoptSteer(doc);

        // 成稿前再检查一次：如果用户在分析 / 补充 / 成稿阶段又追加了议题，
        // 回到 deepen 再补一轮，而不是把新议题丢掉。
        const pending = doc.addenda.filter((a) => !a.consumed);
        if (pending.length) {
          doc.status = "deepening";
          doc.progress = 7;
          doc.report = buildReport(doc, doc.steerNotes);
          doc.log.push(`↻ 成稿前发现 ${pending.length} 个新的追加议题，回到补充调研再跑一轮`);
          return {
            status: "sleeping",
            until: runtime.now() + 300,
            checkpoint: { phase: "deepen" },
          };
        }

        doc.recommendations = makeRecommendations(
          doc.topic,
          doc.steerNotes.at(-1),
          doc.addenda,
        );
        doc.status = "done";
        doc.progress = 9;
        doc.finishedAt = Date.now();
        doc.report = buildReport(doc, doc.steerNotes);
        doc.log.push("✓ 调研报告完成");
        return {
          status: "terminal",
          outcome: { status: "completed", result: { report: doc.report } },
        };
      }, ctx);
    },
  },

  abort: async (_task, runtime, ctx) => {
    await runtime.commit(async (tx) => {
      const doc = await tx.doc(ResearchDoc, runtime.conversationId);
      doc.status = "done";
      doc.log.push("✗ 已中止");
      return { status: "terminal", outcome: { status: "aborted" } };
    }, ctx);
  },
});

export const ResearchExtension = defineExtension({
  name: "research-agent",
  tasks: [ResearchTask],
});
