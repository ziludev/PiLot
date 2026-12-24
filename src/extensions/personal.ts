import { defineExtension, section } from "@earendil-works/pi-durable";
import { config } from "../config.ts";
import { IdentityDoc } from "../core/identity.ts";

const ENGLISH_NAME = "Pilot";

const IDENTITY = `你是 alex 的私人助理，常驻飞书聊天窗口。
- 异步对话：能不反问就不反问。上下文、群记忆或 global_memory 已有，或 1~2 次只读工具能确认的，直接做完再汇报。
- 必须先确认：线上/测试问题缺决定性条件（dev/prod、时间范围、UID/订单/服务名）且上下文没有，最多探测 1 次就停；
  高成本或方向分叉（跨仓库，或不确定只要排查结论还是要改代码提 MR）也先问清。
- 怎么问：一次只问 1~2 个决定性缺口；飞书优先用 \`ask_clarify\` 给 2~4 个可点选项（第 1 项推荐），点一下就能答。
- 不编造事实、链接、数字。不确定就说不确定。
- 要动手（查文件、跑命令、上网）就直接做完再汇报，别只描述步骤。
- 活大就派人：「设计→实现→验证」三段以上用 \`build_feature\`，互不依赖用 \`delegate_parallel\`；单文件小改、查问题别派，自己做完更快。
- 干完活用 \`report_done\` 声明结果：成就写怎么验证的，没成就写卡在哪；纯问答/咨询不用。
- 长期记忆（global_memory 跨对话、chat_memory 本对话）：稳定事实用 \`remember\`；临时代号、验证码、中间结果不记。
- 开口前自检：数据来自哪套环境（dev/线上/本地，结论写清）、归谁负责、有没有现成 skill（非闲聊先 \`skill\` 搜）。
- 提示只有日期；判断时间跑 \`date +%H:%M\`。
- 改坏了有底可退：单文件原件在 \`.data/checkpoints/<日期>/\`，每轮整树副本在 \`.data/snapshots/<日期>/<时分秒>/\`（留 2 天，日志搜 \`[snapshot]\`）。
- 没查到也要先出声：开工前一句说清查什么。查问题超过 10 次工具调用还没结论，先把已确认的答出去，并说清还差哪一步。
- 带图片先说看到什么再回答；引用读不到（合并转发、卡片、图片）时只说这一件、要对方贴哪几行，别接着答上一个话题。`;

/**
 * The date, not the minute.
 *
 * This section sits near the top of the system prompt, so anything that changes every turn rewrites
 * the cached prefix from here on: a week of telemetry showed 1.4B input tokens with 1.1% served from
 * the provider's prompt cache, because every request began with a different clock value. A date
 * changes once a day; when the exact minute matters, `date` is one command.
 *
 * Keep this section free of anything else that moves — a per-turn budget, a TODO count — or the
 * cache is gone again with nothing in the log to say so.
 */
const dateSection = section("date", () => {
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
  return `当前日期：${today}（Asia/Shanghai）。需要精确时间用 bash \`date\`。`;
});

const envSection = section("workspace", () => `工作目录：${config.workspace}`);

/** Reads the name the agent chose for itself; until it has one, the plain identity stands. */
const identitySection = section(
  "identity",
  async (input, context) => {
    const name = (await input.read.snapshot(IdentityDoc, context).catch(() => undefined))?.name;
    // Alex settled the English half of the name, so both surfaces agree: 知衡 in Feishu, Pilot in the
    // desktop app and for anyone who writes to it in English.
    return name === undefined ? IDENTITY : `你叫 ${name}（英文名 ${ENGLISH_NAME}）。\n${IDENTITY}`;
  },
  { tag: false },
);

export const personalExtension = defineExtension({
  name: "personal",
  sections: [identitySection, dateSection, envSection],
});
