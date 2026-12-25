# 隐式状态机清单：`src/feishu.ts`

> **状态更新（2026-12-25）**：原 `src/feishu.ts`（4802 行）已按职责拆分到 `src/feishu/`（`state.ts`、`bridge.ts`、`delivery-live.ts`、`inbound.ts`、`card-actions.ts`、`turn-queue.ts` 等），下文行号仅作为拆分前的历史审计记录。当前活跃的共享内存状态容器与不变量守卫已收敛到 `src/feishu/state.ts`（`createFeishuBridgeState`、`createChatInfoCache`、`createThreadReadGuard`、`withKeyedOnce`）。

这份文档回答一个问题：**哪些东西其实是状态机，但代码里只是一个字段或一个 Map，所以没人拦得住它走到不该到的状态。**

为什么值得单独列：状态错位的 bug 不会在出错的那一行报错。`topicChats` 里查不到就是 `false`，看起来和"这是个普通群"完全一样；`continuing` 里留着一条记录，看起来和"这张卡正在继续"完全一样。它们只在用户那一侧表现为"回错地方了""点了没反应"，从日志里看是正常的。

读法：每条给出**证据（文件:行）**、"谁写 / 谁读"、"没有守卫的跃迁"、"坏了以后用户看到什么"。标 `UNKNOWN` 的是我没有核实到的部分，不要当结论用。

覆盖范围：`src/feishu.ts`（4802 行）逐段读过一遍；`src/outbox.ts` 的状态是持久化在库里的，不在此列。

---

## 一、清单

| # | 状态 | 位置 | 没有守卫的跃迁 | 用户看到什么 | 状态 |
|---|---|---|---|---|---|
| 1 | `topicChats` | 4277 | 查询失败 → 与"普通群"不可区分 | 话题群里回复开新话题 / 落到主聊天 | 已修 |
| 2 | `continuing` | 2880 | `finish()` 抛错 → 该卡永久占用 | 点「继续」没反应（到重启为止） | 已修 |
| 3 | `feishuStatus.lastError` | 1767 | 恢复连接时不写 `undefined` | 已连上，`/api/state` 仍报旧错误 | 已修 |
| 4 | `feishuStatus.since` | 1758 | 一个字段两种含义（连上 / 断开） | 状态页里"断了多久"与 flaps 口径混用 | 已修 |
| 5 | `senderNamesMissing` | 1622 | 未命中永久缓存，无 TTL | 改名或补 scope 后仍显示 open_id 前缀 | 已修 |
| 6 | `threadRead = "unsupported"` | 4317 | 一次置位，永不回退 | 补了 scope 也不读话题历史，重启才恢复 | 已修 |
| 7 | `chatNamesKnown` | 4274 | 先标记后拉取，失败也标记 | 群名永远不补 | 已修 |
| 8 | `feishuStarted` | 1805 | 只写 `true`，stop 不写回 | 停了仍显示已启动 | 已修 |
| 9 | `activeLiveCards` | 2579 | 同会话新卡覆盖旧卡，旧卡 finish 不删 | 审批"等待确认"写到已结束的卡上 | 已修 |
| 10 | `bursts` | 1032 | 纯内存，无持久化 | 窗口内重启，已合并的消息静默丢失 | 记录 |
| 11 | `patchQueues` | 173 | 清理依赖 promise settle | 一个 patch 不返回 → 同卡后续 patch 永久排队 | 已修 |
| 12 | `turnQueues.waiting` | 1085 | 取消只是标志位，靠调用方检查 | 调用方漏检 → 取消的消息照跑 | 已守（2 处） |
| 13 | `quotedCache` | 1447 | 过期项读时不删，只按插入顺序淘汰 | 无用户可见影响，占额度 | 可接受 |
| 14 | `sharedClient` | 1625 | 配置变更后不重建 | 改凭据后仍用旧 client 直到重启 | 已修 |

---

## 二、逐条

### 1. `topicChats`：把"未知"折叠成"不是话题"

- 写：`rememberChatInfo` 只有在 `chatInfo()` 成功后才 `set`（`src/feishu.ts:4286`）。`chatInfo` 返回 `undefined` 时直接 `return`（4284），**Map 里没有这个 chat**。
- 读：`topicChats.get(chatId) === true`（2457 / 2461 / 2483 / 2503 / 2927 / 3198）。
- 没有守卫的跃迁：`undefined`（没查过 / 查失败）与 `false`（普通群）走了同一条分支。话题群里 `thread: false` 的回复会被当普通群消息发出，落在错误的位置。
- 同类里的真 bug：`threadRead = "unsupported"`（4317）一旦置位，`if (threadRead === "unsupported") return ""`（4330）就永久跳过——补了 `im:message.group_msg` scope 也要重启才恢复。
- 修法：`Map<string, boolean | undefined>` 不如直接用 `has()` 判未知；未知时按"先查一次、查不到再降级"处理，而不是默认 `false`。`threadRead` 改成带时间的 `{ state, at }`，24h 后允许重试。

### 2. `continuing`：清理语句在会抛错的 await 后面

```ts
} finally {
  await card?.finish();     // watcher.stop() / 网络都可能抛
  continuing.delete(cardId); // 抛了就永远不执行
}
```

- 证据：`src/feishu.ts:2880`（声明）、`2899-2900`（占位）、`2983-2988`（清理）。
- 后果：这张卡的 `cardId` 永久在集合里，`if (continuing.has(cardId)) return;`（2899）让以后每次点「继续」都直接返回，没有任何提示。重启才能恢复。
- 修法：`continuing.delete(cardId)` 放进最内层 `finally`，或 `await card?.finish().catch(...)`。这是清单里唯一一条"清理路径自身会失败"的，优先修。

### 3. `feishuStatus.lastError`：只在坏的时候写

- 写：`pollGateway` 的三条失败分支（4564 / 4566 / 4567 / 4573），**没有任何 `else` 把它清掉**。
- 读：`getFeishuStatus()`（1808）→ `/api/state`。
- 后果：连接恢复后仍显示最后一次错误。这是真实状态字段被当成了日志。
- 待定：删掉（历史留在 `logs/agent.err.log`）还是改成 `{ message, at }` 并只在 `ready === false` 时返回。**这一条要 alex 定语义**，两种都合理。

### 4. `feishuStatus.since`：一个字段两种含义

- 1763 的注释写"last successful connect (or of process start)"；但 4554-4565 在 `!ready` 时又把它改写成"断开的时刻"。
- `downMs`（1811）在 `ready === false` 时读它 → 语义是"断了多久"，正确；`flaps` 报表读同一个字段 → 语义变成"最后一次状态翻转"。两者混在一个值上，改一处就会错另一处。
- 修法：`connectedAt` 与 `downSince` 分开，`getFeishuStatus` 里按 `ready` 选一个输出。

### 5. & 7. 两种"永久缓存"

- `senderNamesMissing`：查不到名字就永久记住（1645），读处直接返回（1636）。人改名、或后来补了 `contact:user.base:readonly` scope，都不再重试。
- `chatNamesKnown`：`has()` 判断后**先** `add`（4281-4282）**再** `await chatInfo()`；请求失败时 `chatNamesKnown` 已经有这个 chat，名字永远不补（4284 `return`）。
- 修法：两者都改成 `Map<key, number>` 存 miss 时间 + TTL（24h），或者失败时不写入。

### 6. `feishuStarted`：没有 stop 分支

- 写：`feishuStarted = true`（1825），全文件只有这一处。
- 读：`getFeishuStatus()`（1808）。
- 后果：`stop()` 之后 `/api/state` 依然 `started: true`。影响是诊断误导，不是数据错。

### 8. `activeLiveCards`：按会话存，但会话可以有多张卡

- 写：`start()` 时 `set`（2842），`finish()` 时 `if (get(id) === controls) delete`（2870）。
- 没有守卫的跃迁：同一 conversation 的第二张卡 `start()` 直接覆盖（`set` 无条件），第一张卡稍后 `finish()` 时 `get()` 已不是它 → 不删；Map 里留下的是第二张卡的 controls。
- 后果：第二张卡如果被进程重启打断（永远不 `finish`），这个 entry 留到重启；审批等待时 `activeLiveCards.get(...)?.setStatus(...)`（2638）打到已经不存在的卡上会静默无效，用户看不到"等待确认"。
- 修法：entry 带 `cardId`，finish 时按 id 删；或者存 `{ controls, at }` 并加定期清理。

### 9. `bursts`：内存里的一次性队列

- 写：`set`（1046）→ `await` 1.2s → `delete`（1051）。
- 缺口：这条 1.2s 只活在内存里，进程重启后已折叠进来的消息没有第二个来源（Feishu 不重投），静默丢失。
- UNKNOWN：`collectBurst` 的 key 是 `conversationId`，而话题群里每条 topic 是独立 conversation；两条本应合并的消息会不会因为解析时机不同落到两个 burst，我没有核实调用顺序，不下结论。

### 10. `patchQueues`：清理靠 promise 自己 settle

- `serializePatch`（173-184）在 `next.then(release, release)` 里删 key。整条链能收敛的前提是每个 `task()` 最终 settle。
- UNKNOWN：`patchCard` 走 `gatewayClient`，我没有确认它带超时；如果不带，一次挂住的 fetch 会让同一 `cardId` 后续所有 patch 永久排队，Map 也不释放。

### 11. `turnQueues.waiting`：取消是标志位，不是拒绝

- `cancelQueuedTurns`（1130-1141）只把 `waiter.cancelled = true`，等队列轮到自己时 resolve。
- 守卫在哪里：调用方必须自己看 `slot.cancelled()`——全仓库两处调用都查了（2364、3906）。这是"靠纪律守住"的状态，不是结构守住的。
- 缺口：队列没有"前面那一轮卡死"的检测（卡面有 `stall()` 提示，但那只是文案），waiter 没有超时。

### 12. `quotedCache`：淘汰不看 TTL

- `readQuoted` 命中但过期时不 `delete`（4371），只在新写入后按插入顺序删最旧（4410-4412）。额度是 200，过期项占着位置直到被挤掉。无正确性问题。

### 13. `sharedClient`：缓存没有失效路径

- `sharedClient ??= new Lark.Client(...)`（1628），只在 `startFeishuBridge` 里赋值一次（1830）。配置热更新后仍是旧凭据，直到重启。低危，记在这里是为了以后改热更新时想起来。

---

## 三、已经写成显式状态机的（对照）

这些地方状态转换是收在一个函数里的，改的时候应该保持：

| 位置 | 状态 | 为什么算显式 |
|---|---|---|
| `gatewayWatchStep`（`src/feishu.ts:4542` 使用处） | `{ misses, alertedAt }` → `act: none \| alert` | 转移全在一个纯函数里，调用方只执行动作 |
| `patchRetryDelay`（1798） | attempt → delay \| give up | 退避表 + 一个明确的放弃条件（`/^patch failed: \d/`） |
| live card 的 `phase`（2788 起） | `live → delivering` | `paint` / `flushFrame` / `finish` 都先检查 phase，settle 后不再改卡 |
| `outbox`（`src/outbox.ts`） | `pending → sent \| gaveUp`，带 `attempts` / `lastError` | 状态落在库里，进程重启仍成立 |

---

## 四、建议的修复顺序

1. **#2 `continuing`**：唯一一条"出错后永久失效"的，两行改动。
2. **#1 `topicChats` + #6 `threadRead`**：同一类"默认值撒谎"，合起来改一次。
3. **#5/#7 两个永久 miss 缓存**：抽一个 `TtlSet` 工具，一次修完。
4. **#3/#4 状态字段语义**：#3 等 alex 定（删 vs 带时间），#4 直接拆字段。

改完一项就在上面表格的"状态"列改成"已修 + commit"，这份表才是活的。
