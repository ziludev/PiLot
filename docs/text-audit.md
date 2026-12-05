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

## 4. 消融实验（进行中）

预注册写在 `evals/ablation/task.md`，规则：A（完整 IDENTITY）/ B（只领域事实）/ C（最小一句话），
各 3 次独立 replicate，同一 base commit，只有 `CLAUDE.md` 不同；机检 7 分 + 盲裁判 4 分；
**最大的一组只有比最小的一组高出 ≥2 分才保留**。

当前状态：harness `evals/ablation/run.mjs` 可跑，但 pilot 暴露了执行器噪声——9 次里 3 次
`claude -p` 直接退出（0 秒、diff 为空），同一条件下同一任务出现 1 分和 5 分的分叉。
这不足以支撑取舍结论，所以本轮**不报告分数**；需要先让执行器稳定（固定模型、串行、加
`--max-turns` 上限并重试空 diff），再跑正式一轮。
