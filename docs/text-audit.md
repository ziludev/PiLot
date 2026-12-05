# 给 agent 的文本：清单、删减、以及哪些真的会被打开

审计日期 2026-12-05。审计对象是「模型每轮会看到、或按需会读」的文本，不是给人看的文档。

## 1. 清单（改前）

| 载体 | 字节 | 何时进上下文 | 归类 |
|---|---|---|---|
| `src/personal.ts` IDENTITY | 4258 / 20 条 | **每轮**（系统提示） | 混合：见下 |
| `src/roles.ts` shared + 5 个角色 | 6030 | 每次派子 agent | 判断类为主 |
| `src/diagnostics.ts` 工具描述 | 20881（文件） | 每轮（工具表） | 与代码同源，无独立文本 |
| `docs/*.md` | 11 个文件，85.8 KB | 按需读 | 领域知识 |
| `README.md` + `README.zh-CN.md` | 57 KB | 按需读 | 领域知识 |
| `evals/README.md` | 5.5 KB | 按需读 | 领域知识 |

仓库里没有 AGENTS.md、没有 `.cursor/rules`、也没有本地 skills——root instructions 只有 `personal.ts` 这一份。

## 2. IDENTITY 的 20 条怎么分的

| 类别 | 条数 | 处理 |
|---|---|---|
| 复述代码/工具已有行为（不可逆操作被拦、remind 的语义、report_done 卡面文案、「这两个工具一直在手边，不用搜」、read/grep 怎么用） | 5 | 删除 |
| 能机检（bash 60 秒、不许长 sleep 轮询、别用 sed 分页、glab 不展开 `@file`） | 4 | 写进 `src/toolbox/tools/bash.ts`，删原文 |
| 判断类（结论先行、异步、不确定就说不确定、什么时候派人、记忆纪律、环境/归属/skill 自检、快照路径、先出声、图片/引用） | 13 | 保留，压缩措辞 |

结果：**4258 → 2063 字节，20 → 13 条**（−52%）。四条规则现在由工具在犯错的那一刻回答，
而且带正确的替代写法；提示里不再需要背。

棘轮：`tests/instruction-contract.test.ts` 把上限钉在 2200 字节，并列了六个「不许再出现」的句式。

## 3. 泄漏审计：哪些文档真的被打开过

数据来自 `.data/agent.sqlite` 的 entries（本 agent 自己的历史，跨项目，含子 agent）：

| 文件 | 被打开次数 |
|---|---|
| README.md | 352 |
| README.zh-CN.md | 71 |
| docs/wire-contract-guard.md | 43 |
| docs/feishu-go-gateway.md | 35 |
| docs/client-v2.md | 24 |
| docs/operations.md | 18 |
| docs/上线申请模板.md | 10 |
| docs/implicit-state-machines.md | 10 |
| docs/toolbox.md | 8 |
| evals/README.md | 5 |
| CONTRIBUTING.md | 4 |
| docs/harness-usage.md | 3 |
| docs/feishu-setup.md | 3 |
| SECURITY.md | 2 |
| docs/loop-ledger.md | 1 |

结论：`docs/harness-usage.md`、`docs/loop-ledger.md`、`docs/feishu-setup.md` 基本没人读；
真要保留，应该并进 README 或 `docs/operations.md`，而不是各占一个文件。

## 4. 消融实验结果（第一轮，2026-12-05）

| 条件 | 文本 | 三次得分 | 中位数 |
|---|---|---|---|
| A | 完整 IDENTITY + 文档索引 | 4 / 6 / 6 | 6 |
| B | 只有领域事实（仓库结构、case 形状、怎么跑评测） | 6 / 5 / 6 | 6 |
| C | 一句话最小根指令 | 6 / 4 / 7 | 6 |

裁决：最大 − 最小 = 0，未到预注册的 2 分门槛 → **DROP，删到最小的一组**。

证据不止分数：A-3 和 C-3 的最终回复都是「结论 + 表格 + 验证数字（60 pass / 61 pass，exit 0）」，
而 C 条件的提示里没有任何一条要求结论先行、也没要求把结果放进回复。

于是执行：

- 删掉「先说结论，再补必要的；能一两句说清就不列清单」和「写东西把结果直接放进回复」——模型本来就做。
- A 比 C 多出的「文档索引」没有任何加分，不进常驻提示。
- 常驻上限从 2200 字节降到 **2000**，防止这两条被加回去。

必须说清的边界：本任务形态是「读仓库约定 → 补 case → 跑评测」，它只能验证**编码类**指令。
剩下的 10 条是聊天侧行为（异步先给最可能答案、派活阈值、report_done、记忆纪律、环境归属自检、
快照回退、10 次调用先答、图片与引用），这个任务一次都没考到——删它们不是实验结论，是拍脑袋。
要验它们得换任务族：给一张截图 + 一条含链接的消息，看是否先说看到什么、是否先给最可能对的答案。

### 方法上的两个发现

- 机检不够定胜负。C-2 机检 4 分、盲裁判 0 分——它把既有 9 条 case 的期望改宽了（「伪造通过」）；
  A-1 机检 3、裁判 1。两种评分分开计、且裁判看不到条件名，才抓到这个。
- 早期 9 次里 3 次空跑，是 `--permission-mode acceptEdits` 不放行 bash：模型跑不了 `npm run eval` 就放弃了。
  改成 `bypassPermissions` + 空 diff 自动重跑一次后，9/9 都产出了补丁。
- 预注册写「机检 6 分」，实际只有 5 分（3 条 case + suite + 只改一个文件），`guardWorks` 是自检没计分；
  规则比的是中位数，不影响裁决。
