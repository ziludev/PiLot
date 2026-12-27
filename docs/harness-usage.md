# pi-durable 1.5.2：我们用了什么，没用什么

对着 `node_modules/@earendil-works/pi-durable/README.md` 逐节核对了一遍。结论：**底座用得算彻底
（会话、任务、文档、续跑、fork、compaction、codemode、tool-search 都在跑），缺的集中在两头——
"多 agent 之间怎么对话"和"出错时谁告诉你"**。

## 已经在用

| 能力 | 落点 |
| --- | --- |
| 会话 / 提交（input、steer、continue、reset+handoff） | `src/feishu/inbound.ts:568`（input）、`src/feishu/commands.ts:411`（steer）、`src/feishu/inbound.ts:587`（continue）、`src/feishu/commands.ts:253`（reset+handoff） |
| 任务（`defineTask`、休眠、子任务、`abortTask`） | `src/extensions/routines.ts`、`src/extensions/reminders.ts`、`src/extensions/subagents.ts` |
| `afterRun` + `runEndTask`（跑完自动起一个任务） | `src/extensions/title.ts:104` 起标题 |
| 钩子 `beforeTool` / `afterTool` / `beforeRequest` / `onYield` | `src/extensions/approval.ts`、`src/extensions/stall.ts`、`src/extensions/context-guard.ts`、`src/extensions/check-guard.ts`（check 未过时续跑，上限 3 次） |
| 每会话 `configure`（模型、指令、工具集、`maxTurns`、cwd） | `src/extensions/subagents.ts:62`、`src/extensions/roles.ts`、`src/harness.ts` |
| 每会话独立 worktree + cwd | `src/git/worktree.ts`、`src/harness-projects.ts:58` |
| fork（按分支血缘切会话） | `src/core/threads.ts:129` |
| compaction 设置、`keepRecentTokens` 调到 10k | `src/harness.ts:165` |
| codemode（脚本里跑工具） | `src/extensions/codemode.ts` |
| tool_search + `modelTools` 延迟加载 | `src/extensions/deferred.ts` |
| usage / 花费 | `src/runtime/budget.ts:42`、`src/server/admin.ts:168`、`src/server/index.ts:115` |
| 实时视图 `conversation.watch()`（卡片靠它画） | `src/core/live.ts:154` |
| 长期在岗的具名 agent（ownerless 会话 + 后台投递任务） | `src/extensions/agents.ts` |
| `onReport` → 飞书报警 | `src/core/alerts.ts` |
| 图片输入（飞书图片直接进模型，最多 3 张） | `src/feishu/content.ts:198` |

## 已经补上的

- **持久子 agent**：`spawn_agent` / `tell_agent` / `list_agents` / `stop_agent`（`src/extensions/agents.ts`）。
  会话 ownerless，所以没有回合能 abort 掉它；每条消息由一个 `app.agent-turn` 后台任务投递并
  等答复，父会话说完话就闲下来，重启也能接着等。
- **静默故障**：`onReport` 里 `storage_failed` / `task_faulted` / `extension_error` 这类
  「不修就一直坏」的报告直接发飞书，同一故障 10 分钟只说一次。
- **评审阶段**：`build_feature` 末尾加 reviewer，直接读 diff（也看 tester 的结论）。
- **项目指令**：`project-instructions.ts` 从会话 cwd 向上找 `AGENTS.md` / `CLAUDE.md`（支持 `@import`，单个/总长有上限）注入系统提示。
- **回合结束前检查**：`check-guard.ts` 在模型给出答案时，若本轮改过文件且仓库有 `scripts/check.sh`，跑它；红了把日志尾部喂回去继续跑（最多 3 次，之后放行）。

## 看完决定不做

- **`beforeCompact` 自定义摘要**：这个钩子只能「自己给一段摘要」或「拒绝压缩」，改不了压缩提示词；
  再跑一遍模型写摘要等于把压缩的成本翻倍。
- **`control: { terminate: true }`**：唯一想用的地方是 `report_done`，但终止会连带吞掉它后面的那句
  人话，而那句话正是 alex 在聊天里看到的结论。

## 还没接的，按值不值得做排序

1. **`watchTaskGraph` / `inspect()`**：任务面板靠轮询库表画，「哪些任务等谁」「哪个被卡住」得自己算；
   库里直接给一张实时图。
2. **`afterTools`**：一轮结束后一次，适合放「这一轮要不要提醒他」这类聚合判断；现在分散在
   `afterTool` 里，每条工具调用都算一遍。

## 看了但决定不用

- `whenIdle: "reject"`：飞书去重已经靠 `requestId` 幂等（`src/feishu/inbound.ts:448`）。
- `submit(tx, draft)`：除非要把「标记消息已处理」和「入队」写进同一个 commit，否则不值当。
- `structuredOutput`：工具结果主要给人看，`bash` 的 exitCode 已经够脚本判断。
- `callers` / `modelTools` 再细分：`tool_search` 已经把长尾挡住了。
- `ConversationTranscript`：分页在 bridge 的 HTTP 层做，客户端拿的是渲染好的块。
- `createNodePhotonImages`：飞书图片走 provider 原生图片输入，没用到不需要的格式转换。
- 各存储后端：SQLite 一开到底，JSONL / IndexedDB 没场景。
