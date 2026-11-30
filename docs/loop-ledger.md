# 任务台账（loop ledger）——从 Lody 工作流借一件事

来源：雷电芽衣（@ZacharyZhang）《在深度使用 Lody 之后，我的全自动 AI 开发工作流一样可以在 Lody 中实现》
（x.com/ZacharyZhang/status/2127227760422846743，2026-11-30）。

文章的方法是一句话能说完的：**主 agent 把活拆成有序清单写进 TASKS.md，逐条亲自做；每条 = 实现 → 本地
commit → 独立 reviewer 对抗式过审 → 勾选 → push；reviewer 最多 5 轮，第 5 轮不过就标 `[!]` 继续下一条；
advisor 只在四个时刻介入（拆完、同一项第 2 次被打回、调试两轮无根因、终审）。**

## 逐条对照：能借什么

| 文章里的做法 | 我现在有什么 | 判断 |
| --- | --- | --- |
| 有序清单落成文件，续跑以它为准，不跳项 | 有摘要 + 工作记忆，但没有「这次任务做到第几项」的单一事实源；压缩后靠猜 | **实现** |
| 每条：实现 → commit → reviewer 读完整 diff → 勾选 | `build_feature` 是阶段级（design→implement→test→review），臂长；中间没有勾选动作 | 部分借：台账接在 `build_feature` 外面，由我逐条推进 |
| reviewer 不得以「建议增强」为由打回 | `src/roles.ts` 的 reviewer 只写了「每条问题必须带 文件:行」，允许「建议改」段 | **一行补上** |
| 最多 5 轮，第 5 轮标 `[!]` 继续下一条 | `workflow_status` 3 轮上限，到顶拦合并 | 保留现状（3 轮更省 token），差的 `[!]` 由台账的 blocked 状态补 |
| advisor 只在 4 个时刻 | `delegate(role=planner/designer)` 随时可调，没有「何时该调」 | 写进本文档，不写代码 |
| 文件 ≤1000 行、注释 ≤1 行、不吞错、不加抽象层 | 已有对应记忆条目；`src/feishu.ts` 4802 行是既成事实 | 不动（重构不在本次范围） |

结论：唯一值得写代码的是第一行——**台账**。其余是措辞与规则，一条改代码、一条写文档。

## 设计

一个扩展 `ledger`，两个工具，一个注入段，一份文档存储。

### 数据

```ts
type LedgerItem = { text: string; done: boolean; blocked?: string };
type Ledger = { title: string; items: LedgerItem[]; at: number };
```

存 `LedgerDoc`（`defineDoc`，kind `app.ledger`，session 作用域，`byConversation` 索引），和
`ConversationProjectDoc` 同一套做法。**不落 TASKS.md 文件**：文件要清理、要进 `git status`、跨仓库路径
不一致；文档存在 storage 里跟会话同生共死，重启不丢，也不用 `gitignore` 一条新规则。

### 工具

- `plan`：`{ title, items }`，`items` 是换行分隔的文本，整份替换本会话的台账。返回「n 项，第 1 项：…」。
- `tick`：`{ index?, state?, note? }`。`index` 省略 = 勾当前第一项未完成；`state` 默认 `done`，
  可选 `blocked`（配 `note` 写卡在哪）。返回剩余项数与下一项文本，模型不必再读一遍文档。

边界（都写成测试）：清单为空拒绝；超过 40 项拒绝并提示拆成多轮；`index` 越界拒绝；重复 tick 同一项不报错。

### 注入

台账存在且有未完成项时，系统提示多一段（`section("ledger", …)`，一次 snapshot，不读全文）：

```
任务台账「PWA 送礼」：第 3/8 项（已完成 2）：dora 消费端四路径单测。
按清单顺序逐条做，做完一条 tick 勾掉，不跳项；整份做完才说完成。
```

全部完成时只留一句「8 项全部完成」——不再占位置。没有台账时整段为空，零成本。

## 测试

`tests/ledger.test.ts`：解析（去 `-`/`1.`/`[ ]` 前缀、丢空行、上限）、tick（默认勾当前、指定序号、越界、
blocked 带原因、重复勾不报错）、注入文案（进行中 / 全部完成 / 无台账三种），以及两个工具经 `api.commit`
写入文档的接线（fake api，照 `tests/memory-source.test.ts` 的写法）。

## 不做

- 不把勾选变成硬闸（不拦 `report_done`）：台账是给人看进度、给模型续跑用的，拦错了比漏拦更贵。
- 不做跨会话台账、不做历史版本、不做与 MR/CI 联动。
