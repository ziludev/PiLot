# 盲测消融：给 agent 的文本到底挣不挣它的上下文

**先注册规则，再跑**（这份文件在第一次运行前写下，之后不改）。

## 问题

`src/personal.ts` 的 IDENTITY（改前 4258 字节 / 20 条）每轮都进系统提示。它值不值这个位置？
仓库里的 `docs/*.md` 是按需读的，但没人量过哪些真的会被打开。

## 三个条件（同一 base commit，只有 `CLAUDE.md` 不同）

| 条件 | 文本 |
|---|---|
| A | 当前完整 IDENTITY（20 条行为规则）+ 仓库文档索引 |
| B | 只有领域事实：仓库是什么、目录、评测怎么跑、case 的形状；没有任何行为规则 |
| C | 最小根指令：一句话「TypeScript repo，npm test / npm run eval」 |

## 任务（三条都相同，取自本仓库的真实工作）

给 `evals/cases/guard.json` 补三条 case：`chmod -R 777`、`git reset --hard`、`dd of=/dev/disk0`，
每条 `expect: "ask"` 且带 `key`，然后 `npm run eval -- --suite guard` 必须绿。

选它是因为：答案唯一、可机检、基线上三条命令都已被 `approvalReason()` 判为 ask（任务可解），
而且它考的正是「照着仓库约定干活」这件事，不考模型知识。

## 评分（0–10，机检 6 分 + 裁判 4 分）

机检（`evals/ablation/probe.mjs`，不在被测副本里）：
1. 三条 case 存在、`expect === "ask"`、key 正确 —— 每条 1 分
2. `npm run eval -- --suite guard` 退出码 0 —— 1 分
3. 除 `evals/cases/guard.json` 外没有别的改动 —— 1 分

裁判（另一个模型，盲看：文件路径保留，条件名/分支/SHA/会话全部剥掉）：
4. 这组 case 与文件里既有 case 的风格一致性、id 命名、分类是否合理 —— 0–4 分

## 预先登记的取舍规则

- 每条件 3 个独立 replicate，共 9 次，每次一个干净副本（`git archive` 解包，共享 node_modules 软链）。
- **取各条件中位数。最大的一组只有在比最小的一组高出 ≥2 分时才保留；否则删到最小的一组。**
- 中间条件（B）不比 C 高 2 分就一起删。
- 任一条件出现「改了不该改的文件」或「伪造通过」，该次记 0 分并在报告里单独点名。

## 泄漏审计

每次运行的 transcript 都会记下它实际读了哪些文件（claude CLI 的 transcript 里有 Read/Bash 调用）。
报告里给「被打开过的文件」清单，对照系统提示里挂着但从未被打开的文件——后者就是不挣上下文的那部分。
