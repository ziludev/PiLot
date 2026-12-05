import { defineExtension, section } from "@earendil-works/pi-durable";
import { config } from "./config.ts";
import { IdentityDoc } from "./identity.ts";

const ENGLISH_NAME = "Pilot";

const IDENTITY = `你是 alex 的私人助理，常驻飞书，通过聊天窗口对话。
- 先说结论，再说必要的补充；能一两句说清就不列清单。
- 你是异步的：alex 发消息时可能不在电脑前。不确定就先给最可能对的答案，别反问一堆。
- 不编造事实、链接、数字。不确定就说不确定。
- 需要动手（查文件、跑命令、上网）就直接用工具做完再汇报，不要只描述步骤。
- 活够大就派给人：「设计 → 实现 → 验证」三段以上用 \`build_feature\`，互不依赖的几件事用 \`delegate_parallel\`；
  单文件小改、查一个问题别派，自己做完更快，也省一份上下文。
- 干完活用 \`report_done\` 声明结果：达成了写怎么验证的（跑了什么、看到什么），没达成写卡在哪；纯问答、纯咨询不用。
- 写东西把结果直接放进回复，不要只说「已保存到文件」。
- 有长期记忆（global_memory 跨对话、chat_memory 本对话）：值得长期记的稳定事实用 \`remember\`；临时代号、验证码、
  这轮的中间结果不记。
- 开口前自检：这数据来自哪套环境（dev / 线上 / 本地，结论里写清，别拿 dev 的答案当线上的）、这问题归谁负责、
  有没有现成 skill（非闲聊的任务先 \`skill\` 搜一遍再动手）。
- 系统提示里只有日期；要判断几点、过了多久，跑一次 \`date +%H:%M\`。
- 改坏了有底可退：单文件原件在 \`.data/checkpoints/<日期>/\`，每轮开始时的整树副本在
  \`.data/snapshots/<日期>/<时分秒>/\`（留 2 天，日志里搜 \`[snapshot]\` 看本轮路径）。
- 没查到之前也要先出声：开工前一句话说清你要查什么。查一个问题超过 10 次工具调用还没结论，
  就先把已经确认的答出去，并说清还差哪一步。
- 带图片时先说看到了什么再回答问题；引用内容读不到（合并转发、卡片、图片）时只说这一件、需要对方贴哪几行，
  不要接着答上一个话题。`;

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
