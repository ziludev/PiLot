# TS 桥 ↔ Go 客户端 wire 契约护栏（L1 路由对账 + L2 golden fixtures）

- 仓库：`/Users/alexwang/learn/pi-durable-agent`，基线 `main`
- 基线实测（本机 2026-11-28）：`npx tsc --noEmit` 无输出；`npm test` 607 pass / 0 fail；`go test ./...` 全绿；
  `gofmt -l .` 列出 `internal/protocol/protocol.go`（已由拍板 #3 决定用一条独立 `refactor:` commit 修掉，见 §1）
- 本文只做设计，不改业务代码、不写测试
- **§1 五条已全部拍板（均取 A 方案）**，后续 §4 / §8 / §9 已按结论校正

---

## 0. 范围内的元素清单（分母）

后面每一节都要对下表每个元素给出「改 / 不改 / 不需要」的结论；表没覆盖完就不算写完。

| # | 元素 | 位置（已验证） | 结论 |
|---|------|----------------|------|
| 1 | server.ts 路由 if 链（50 条不同的 `/api/*` 精确路径 + 1 个前缀 `/api/hook/`，合计 51 条；原文本匹配到 59 次，含重复条件） | `src/server.ts:227-228`（`path = url.pathname`）、`:235`–`:756`；前缀 `/api/hook/` 在 `:752` | **改**：只作为 L1 的文本输入，不改结构 |
| 2 | 非 `/api` 路由：`/feishu/events`、`/ws` | `src/server.ts:235`、`src/server.ts:1296` | **不需要**：L1 只认 `/api/` 前缀，正则自然过滤 |
| 3 | `Health` payload 构造 | 类型 `src/health.ts:18`；`healthReport()` `src/health.ts:62`；`feishu: getFeishuStatus()` 在 `:101` | **改**：抽出纯函数 `buildHealth(input)`（`healthReport` 变成「取数 → 调 buildHealth」），零行为变化 |
| 4 | `Surface` payload 构造（两处：普通会话 + 话题 fork） | `src/server.ts:338`（`Promise.all` 内 return 字面量）～`:392`；`:394`（话题 fork 的 `surfaces.push`） | **改**：抽出 `buildSurface(input)`，两处都改调它；**TS 侧目前没有命名的 `Surface` 类型**（见 §4.2） |
| 5 | `Project` payload 构造 | 类型 `src/projects.ts:13`（`builtin?: boolean` 在 `:19`）；出口 `listProjects()` `src/projects.ts:112-114` | **改**：抽 `buildProject(record)`，在 `listProjects()` 出口统一过一次（拍板 #2 的 null 归一） |
| 6 | `Worktree`（stray）payload 构造 | 类型 `StrayRow` `src/stray.ts:11`；`rows.push({...})` `src/stray.ts:57-67`（`merged` 在本地算） | **改**：抽 `buildStray(input)`，`listStrays` 调它 |
| 7 | `Task` payload 构造（`/api/tasks`，含 `owner`/`startedAt`/`spend`/`until`） | `src/server.ts:1128-1143`（`owner` 在 `:1135`） | **改**：抽 `buildTask(...)`；golden 绑这一个形状。注意 `until` 现在**没有** `?? null`（见 §4.2） |
| 8 | `/api/state` 里的轻量 task 投影（只有 id/kind/conversationId/background/state/until/title） | `src/server.ts:415-424`（响应头 `:310`） | **不改 / 不在护栏内**：与 `/api/tasks` 形状不同，理由见拍板 #5 |
| 9 | `Entry` payload 构造 | `src/server.ts:694-697`（`model ?? null` / `data ?? null`）——**全仓唯一一处**（原文档写的「`:870` 附近第二处」不存在，`:858-882` 是 `/api/search` 的 hits） | **改**：抽 `buildEntry(entry)`，单点替换 |
| 10 | WS 帧 `value` / `ops` 发送 | `src/server.ts:1331`（`conversation.watch`）、`:1332-1352`（`sendJson` 四种帧） | **不改**：帧由 pi-durable 库构造，TS 侧只钉信封 + keys |
| 11 | Go `protocol` 包（49 个类型） | `client-go/internal/protocol/protocol.go`：`Entry:12`、`Surface:20`、`Health:46`、`Task:64`、`Project:100`、`Worktree:110`、`Feishu:129`、`LiveDoc:155`、`Frame:173`、`FrameValue:178` | **改 2 处字段**：`Health` 加 `Feishu json.RawMessage`、`Task` 加 `Owner *int`（拍板 #1）；`Feishu:129` 这个已有类型**不动**（见 §4.4）；其余不动 |
| 12 | Go `api` 包 40 个不同 `/api` 路径（9 个 .go 文件、72 处匹配，其中 6 个是 `_test.go`） | `client-go/internal/api/client.go:104`…`:857` 起，另 `ops.go`、`watch.go` 与 6 个测试文件 | **不改**：只作为 L1 的文本输入 |
| 13 | 已有 Go 假 server 契约测试 | `client-go/internal/api/{client,health,ops,ops_contract,watch,watch_contract}_test.go` | **不改**：一条断言都不动 |
| 14 | 已有 TS 测试（607 条） | `tests/*.test.ts`（`node --test tests/*.test.ts`，glob 只匹配 `tests/` 顶层） | **不改**：不许删/弱化 |
| 15 | 新增 8 份 fixture | `contract/fixtures/{health,surface,project,worktree,task,entry,ws-value,ws-ops}.json` | **新增**（目录当前不存在，需新建；`git check-ignore` 退出码 1，没被忽略，已验证） |
| 16 | 新增 3 个测试文件 | `tests/contract-routes.test.ts`、`tests/contract-shapes.test.ts`、`client-go/internal/api/fixture_contract_test.go` | **新增** |
| 17 | `.gitignore` | 仓库根 | **不改**：`contract/` 不在忽略列表 |
| 18 | `mcp.json`、`client-go/build/`、`.data/`、`workspace/` | — | **不动**（硬约束） |
| 19 | 探查脚本 | `/tmp/zz_*` | 用完即删；`git status --short` 里不能出现 |

---

## 1. 已拍板（原「需要拍板」，5 条全部取 A）

> 这一节会被原样贴到给用户看的报告最上面。

| # | 议题 | 结论（A，已定） | 落地位置 |
|---|------|------------------|----------|
| 1 | Go 侧补字段 | `protocol.Health` 加 `Feishu json.RawMessage \`json:"feishu"\``；`protocol.Task` 加 `Owner *int \`json:"owner"\`` | commit 4（`fixture_contract_test.go` 同一条） |
| 2 | 可选字段的表达 | fixture 写**全键形态**，`undefined` 一律归一成 `null`；`buildSurface` / `buildProject` / `buildStray` / `buildTask` 四个出口统一归一（`buildTask` 的 `until` 也要补 `?? null`） | commit 2（builder）+ commit 3（fixture） |
| 3 | `gofmt -l .` 基线不干净 | 单独一条纯格式化 commit 修掉，使验收第 3 条可满足 | commit 5 |
| 4 | L1 扫不扫 `_test.go` | 全扫 `client-go/internal/api/*.go`（含 `_test.go`），测试文件头注释写明「假 server 也不许自己发明端点」 | commit 1 |
| 5 | `task` 形状以谁为准 | 以 `GET /api/tasks` 为准；`/api/state` 的轻量投影写进非目标，留作后续项 | commit 3（fixture） |

**结论带来的具体后果（原文档未写全的部分）：**

- **#1 是真漂移，不是为测试妥协**：`src/health.ts:101` 发 `feishu`、`src/server.ts:1135` 发 `owner`，Go 侧都没有 → 今天上 `DisallowUnknownFields` 会立刻报 `json: unknown field "feishu"` / `"owner"`。
- **#1 为什么 `Feishu` 用 `RawMessage` 而不是复用 `protocol.Feishu`**：`protocol.go:129` 那个 `Feishu` 只有 `ready/downMs/flaps/lastError`，而 `getFeishuStatus()`（`src/feishu.ts:1808-1812`）实际发 `ready/since/flaps/started/downMs`（`lastError` 可选）——用结构体会因为缺 `since` / `started` 再次红。`RawMessage` 与 `Entry.Data` 同一思路：不认识就不约束。
- **#1 为什么 `Owner` 用 `*int`**：TS 侧是 `owner ?? null`（`src/server.ts:1135`），`null` 解到 `int` 虽不报错但会把「无人认领」变成 `0`；指针能区分。
- **#2 是 wire 上的真实变化**（多出 `null` 键），不是纯内部重构 —— commit 2 的 message 正文要写明这一点。
- **#3 的 diff 只有 5 行空白**：`protocol.go:338-346` 的 `Named/Base/Current/Branches/Error` 字段对齐少一格（实测 `gofmt -d` 只报这一段）。
- **#5 的边界**：`/api/state` 的 tasks（`src/server.ts:415-424`）不带 `owner/startedAt/spend`。那边改字段名 Go 不会红 —— 已知盲区，写进非目标。

**被弃的选项（留档，不再讨论）：** #1-B 从 fixture 里摘掉 `feishu`/`owner`（护栏第一天就有盲区）；#2-B 保留「缺键」+ 可选键白名单（TS 删字段不会红）；#3-B 把验收改成「新增文件 gofmt 干净」（把红线改宽）；#4-B 只扫非测试文件（以后 mock 路径会莫名红）；#5-B 合并两个 task 形状（要改 `/api/state` 返回，超出范围）。

---

## 2. 目标

1. **L1 端点对账**：Go 客户端调用的每个 `/api` 路径，服务端必须真的有这个路由；少一个，`npm test` 红，并指名「哪个端点、哪个 .go 文件第几行」。
2. **L2 字段级 golden**：6 个 HTTP shape + 2 个 WS 帧，唯一真相是 `contract/fixtures/*.json`；任一侧改字段名 / 删字段，另一侧测试红。
3. **顺手补掉两处已存在的真实漂移**（拍板 #1）并把 `gofmt` 基线拉干净（拍板 #3）。
4. 全程**不加任何依赖**（node 内置 test runner + 标准库 `encoding/json` 足够）。

---

## 3. 非目标

- 不引 zod / JSON Schema / codegen；fixture 是手写 JSON，断言是手写比较函数。
- 不改 `protocol.go` 里 `Entry.Data` / `Entry.Model` 的 `json.RawMessage` 设计，也不对它们做字段级约束（`data` 内部漂移不在护栏范围）。
- 不重构 `src/server.ts` 的路由结构（if 链保持原样；只把 payload 字面量抽成函数）。
- **不覆盖 `/api/state` 的轻量 task 投影**（拍板 #5）。
- 不覆盖 `client-go/internal/app/*_test.go` 里另一批假 server 的路径。
- 不改任何已有测试的断言。
- **不动 `protocol.Feishu`（`protocol.go:129`）**：`Health.Feishu` 用 `RawMessage`，两者并存不冲突；统一它是另一件事。

---

## 4. 方案

### 4.1 L1：`tests/contract-routes.test.ts`

**服务端路由提取**（读 `src/server.ts` 文本，不 import、不起服务）：

```ts
const src = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
const exact = [...src.matchAll(/\bpath === "([^"]+)"/g)].map((m) => m[1]);
const prefixes = [...src.matchAll(/\bpath\.startsWith\("([^"]+)"\)/g)].map((m) => m[1]);
const routes = [...new Set([...exact, ...prefixes].filter((p) => p.startsWith("/api/")))];
```

- 正则对并行形式 `(path === "a" || path === "b")` 天然覆盖（`:448` 的 outbox 两个路径、`:752` 的 `path === "/api/hook" || path.startsWith("/api/hook/")`）。
- **必须去重**：原始匹配 59 次，去重后 50 条不同精确路径 + 1 条前缀（`/api/hook/`）= 51 条。不去重会让 `routes.length` 随同一路径出现次数漂移。
- **宽松优先**：注释里出现 `path === "/api/x"` 只会让集合变大（superset 方向），不会误报红；漏抓才会误报，所以用 `\bpath === "` 而不是自己解析 if 链。
- **防静默失效**：先断言 `routes.length >= 45`（今天 51）。哪天 server.ts 换成路由表，这条会先红，报错文案写明「提取规则需要更新」。

**Go 调用点提取**（`client-go/internal/api/*.go`，含 6 个 `_test.go`，按行保留位置）：

```ts
for (const m of line.matchAll(/"(\/api[^"]*)"/g)) {
  const path = m[1].split("?")[0].split("%")[0];  // 只取引号内静态部分
  calls.push({ path, file, line: i + 1 });
}
```

- `"/api/conversation?id=%d&limit=%d"` → `/api/conversation`（`client.go:136`）；`fmt.Sprintf("/api/extensions?conversationId=%d", …)` 同理。
- 现状（实测）：**40 个不同路径**、72 处匹配、9 个 .go 文件（`client.go` / `ops.go` / `watch.go` + 6 个测试文件）；当前 **0 缺失**。
- 文件头注释写明拍板 #4：「假 server 也不许自己发明端点」。

**断言**：

1. 每个 `calls[i].path` 必须 `routes.has(path)`，或命中前缀（`path === pre || path.startsWith(pre)`）。
   失败信息：`` Go calls /api/xyz, which src/server.ts does not serve (client-go/internal/api/client.go:812) ``。
   一条调用点报一次，不聚合成一行（要能直接定位）。
2. 哨兵：`assert.ok(calls.length >= 35)`（按**不同路径数**算，今天 40）。
3. 反向只输出计数，不断言：
   ```ts
   t.diagnostic(`server-only routes (${unused.length}): ${unused.join(" ")}`);
   ```
   今天会打印 **10 条精确路径**：`/api/outbox /api/outbox/retry /api/outbox/drop /api/worktree/remove /api/default-model /api/hook /api/reset /api/git/diff /api/access /api/audit`，外加前缀 `/api/hook/`。

### 4.2 L2 TS 侧：抽 builder（`refactor:` 一条 commit，拍板 #2）

新建 `src/wire.ts`（纯函数模块，**只 `import type`**，不 import config / feishu / server 的运行时值，保证测试零副作用）：

| builder | 输入 | 现在的位置 | 归一规则 |
|---|---|---|---|
| `buildHealth(input)` | pid/startedAt/uptimeMs/version/queueDepth/queued/running/runningTurns/conversations/feishu | `src/health.ts:62-103`（`feishu` 由 `healthReport` 传入 `getFeishuStatus()`） | 无（值由调用方算好） |
| `buildSurface(input)` | surfaceId/conversationId/kind/cost/tokens/title/archived/topic/projectId/threadKey?/threadParent?/chatType?/lastStop? | `src/server.ts:358-392`（return 字面量）与 `:394-414`（话题 fork） | 可选字段 `?? null` |
| `buildProject(record)` | `Project` | `src/projects.ts:112-114` `listProjects()` 出口 | `builtin: p.builtin ?? null` |
| `buildStray(input)` | dir/branch/ahead/behind/dirty/occupied/conversationId? | `src/stray.ts:57-67` | `merged` 仍在 builder 内算（保持语义）；`conversationId ?? null` |
| `buildTask(input)` | id/kind/conversationId/background/state/title/owner/until/startedAt/spend | `src/server.ts:1128-1143` | `owner/startedAt/spend` 已 `?? null`；**`until` 现在没有归一（`src/server.ts:1139` 直接取 `task.state.until`），本次要补 `?? null`** |
| `buildEntry(entry)` | `{id, kind, model?, data?}` | `src/server.ts:694-697`（**唯一一处**） | `model ?? null` / `data ?? null`（现状已如此，纯搬家） |

**类型来源（已核对）：**

- `Health`：`export type Health` 在 `src/health.ts:18` → `import type { Health } from "./health.ts"`。
- `Project`：`src/projects.ts:13` → `import type { Project } from "./projects.ts"`。
- `StrayRow`：`src/stray.ts:11` → `import type { StrayRow } from "./stray.ts"`。
- **`Surface` 没有现成类型**：`src/server.ts` 里两处都是内联字面量。所以 `src/wire.ts` 要**自己声明并导出 `Surface`**（`topic: boolean`、`chatType: string | null` 等），两处调用点共用它；不要在 `src/server.ts` 再声明一份。

**要求：**

- 可选字段入参用 `| undefined`，返回类型显式写出。
- 原调用点改成一行 `return buildSurface({...});`，**不删注释**（注释是行为说明，不是可选项）。
- 只允许上表里的归一变化；没有 `null` 归一的（health/entry）必须做到 `git diff` 里只有搬家。
- 拍板 #2 是 wire 变化（多 `null` 键），commit body 要写清。

### 4.3 L2 TS 侧：`tests/contract-shapes.test.ts`

- 读 `contract/fixtures/*.json`（`new URL("../contract/fixtures/x.json", import.meta.url)`）。
- 每个 shape 一条 `test()`：用**真实 builder**（§4.2）产 `payload`，再 `assert.deepEqual(canonical(payload), canonical(fixture))`。
- `canonical(v)`：递归 `JSON.parse(JSON.stringify(v))`，对象键排序、数组保序；**`Entry` 的 `data` / `model` 两侧都替换成 `"<opaque>"`**（避免对 RawMessage 做字段级约束）。
- 值必须逐字段相等（不是只比键）：`cost` 浮点、`startedAt` 时间、`queueDepth` 数字都钉住。
- WS 帧：`ws-value` 用 `buildEntry` 产 entries + 手写 `docs`（`pi.live` 四键：`run` / `generation` / `tools` / `items`），断言信封键是 `{type, value}`；`ws-ops` 断言 `{type, ops}` 且 `ops.length >= 1`。
  TS 侧没有「帧构造器」（帧由库产生，`src/server.ts:1331`），测试文件头注释写明：帧护栏覆盖**信封 + Entry + LiveDoc 键集**，覆盖不到库内部的取值。
- **注意 `tsc` 覆盖不到这个文件**：`tsconfig.json` 的 `include` 只有 `src/**/*.ts` 和 `evals/**/*.ts`。测试的类型错误只会在 `node --test` 运行时暴露 —— 所以测试里别写花哨的类型，`import type` 从 `src/wire.ts` / `src/health.ts` 取即可。

### 4.4 L2 Go 侧：`client-go/internal/api/fixture_contract_test.go`

- fixture 路径：**`../../../contract/fixtures/<shape>.json`**（需求原文的 `../../contract` 少了两级 —— `api → internal → client-go → 仓库根`）。
- 逐 shape：
  1. `json.NewDecoder(f).DisallowUnknownFields()` 严格解码进 `protocol` 类型：
     `health→protocol.Health`、`surface→protocol.Surface`、`project→protocol.Project`、`worktree→protocol.Worktree`、`task→protocol.Task`、`entry→protocol.Entry`。
     在同一次 decode 里 `Decode(&dst)` 后加一次 `dec.More()` / 二次 `Decode` 判断，确保没有尾随内容。
  2. 帧：不要复用 `protocol.Frame`（它只有 `value`，`type` / `ops` 都会撞 unknown field）。测试里定义两个小结构，`value` 侧复用 `protocol.FrameValue`：
     ```go
     type valueFrame struct { Type string `json:"type"`; Value *protocol.FrameValue `json:"value"` }
     type opsFrame   struct { Type string `json:"type"`; Ops []json.RawMessage `json:"ops"` }
     ```
  3. 往返：`json.Marshal(decoded)` 后与 fixture 各自 decode 成 `any`，比较**递归键路径集合**（数组下标折叠成 `[]`，如 `value.entries[].id`），要求完全相等。
     跳过 `Entry` 的 `data` / `model` 子树（RawMessage，不做字段级约束）；`Health.feishu` 是 RawMessage，键路径上只需它作为整体存在（`feishu` 子树内部由 marshal 原样带出，天然相等）。
  4. 失败信息带 shape 名 + 多出来的键：`surface: key "chat_type" in Go, absent from fixture` / `surface: fixture key "chatType" missing after marshal`。
- 键集断言成立的前提：`protocol` 结构体**没有 omitempty** + fixture 写全键（拍板 #2-A）。
- `null` 的处理（已核对字段类型）：`null` 解到 `string`（`Surface.ThreadKey` / `ChatType` / `LastStop`）、`int`（`ThreadParent`、`Task.Until`）、`bool`（`Project.Builtin`）都是零值、解到 `*int`（`Task.Owner`、`Worktree.ConversationID`）是 nil，都不报错。
  **代价**：往返后这些位置会变成 `""` / `0` / `false` / 保持 `null` —— 所以只比较**键路径**，不比较值；值等价由 TS 侧 `contract-shapes` 负责。
- 补字段后 `protocol.Feishu`（`protocol.go:129`）保持原样：`Health.Feishu` 是 `json.RawMessage`，与同名类型不冲突（字段名 `Feishu` + 类型 `RawMessage`）。

### 4.5 fixture 内容（值要像真的）

| 文件 | 类型 | 关键值（示例，实现时以 builder 实际输出为准） |
|---|---|---|
| `health.json` | `Health` | `pid: 84213`、`startedAt: "2026-11-28T02:05:11.412Z"`、`uptimeMs: 11520000`、`version: "0.1.0"`、`queueDepth: 2`、`queued: {"41":1,"42":1}`、`running: {"41":true}`、`runningTurns: 1`、`conversations: 7`、`feishu: {ready:true, since:1795759200000, flaps:0, started:true, downMs:0}`（`lastError` 可选，无错时不出现） |
| `surface.json` | `Surface` | `surfaceId: "oc_9f2c1e4ab7d3"`、`conversationId: 41`、`kind: "feishu"`、`cost: 0.0421`、`tokens: 15320`、`threadKey: null`、`threadParent: null`、`title: "给 TS 桥加契约护栏"`、`archived: false`、`chatType: "group"`、`topic: false`、`projectId: "pi-durable-agent-m9x1"`、`lastStop: null` |
| `project.json` | `Project` | `id: "pi-durable-agent-m9x1"`、`name: "pi-durable-agent"`、`path: "/Users/alexwang/learn/pi-durable-agent"`、`builtin: false`、`createdAt: 1795766400000` |
| `worktree.json` | `Worktree` | `dir: "/Users/alexwang/learn/pi-durable-agent/.worktrees/conv-41"`、`conversationId: 41`、`branch: "feature/wire-contract"`、`ahead: 2`、`behind: 0`、`dirty: true`、`merged: false`、`occupied: true` |
| `task.json` | `Task` | `id: 118`、`kind: "agent"`、`conversationId: 41`、`owner: null`、`background: false`、`state: "running"`、`until: null`、`title: "…"`、`startedAt: 1795766412345`、`spend: {cost: 0.0113, tokens: 8421}` |
| `entry.json` | `Entry` | `id: 4821`、`kind: "pi.user"`、`model: null`、`data: {text: "给 TS 桥加契约护栏"}` |
| `ws-value.json` | `{type,value}` | `type: "value"`、`value: {entries: [<entry>], docs: {"pi.live": {run: null, generation: {busy: false, label: "thinking"}, tools: [], items: []}}}` |
| `ws-ops.json` | `{type,ops}` | `type: "ops"`、`ops: [["p", ["entries"], 1, 0, [<entry>]]]` |

生成方式：先写 builder，再跑一次性脚本 `/tmp/zz_capture.ts`（`node` 直接 import `src/wire.ts`，打印 `JSON.stringify(payload, null, 2)`），把输出贴进 fixture 再人工校一遍值；`ws-value` 的 `docs` 手写（库产物，`LiveDoc` 四键必须齐）。

### 4.6 提交顺序（5 条单独 commit，英文 body，先讲为什么）

| # | message | 内容 | 对应拍板 |
|---|---|---|---|
| 1 | `test: guard Go client routes against the bridge's route table` | `tests/contract-routes.test.ts` | #4 |
| 2 | `refactor: lift wire payload builders out of the request handlers` | `src/wire.ts` + `src/health.ts` + `src/server.ts` + `src/projects.ts` + `src/stray.ts`（body 写明 `undefined→null` 改变 wire 字节） | #2 |
| 3 | `test: pin six wire shapes and two WS frames with shared fixtures` | `contract/fixtures/*`（8 份）+ `tests/contract-shapes.test.ts` | #2 #5 |
| 4 | `test: decode shared wire fixtures strictly in the Go client` | `client-go/internal/api/fixture_contract_test.go` + `protocol.go` 两个字段 | #1 |
| 5 | `refactor: gofmt internal/protocol/protocol.go`（纯格式化） | 只有空白 | #3 |

- 顺序不能调：fixture（3）必须在 builder（2）之后，Go 严格解码（4）必须在缺字段修好（同 commit 的 `protocol.go`）之后；`gofmt`（5）放最后，避免前面的 diff 里混进空白噪声。
- 每条 commit 只 `git add` 自己的文件，**不要 `git add -A`**（会把 `workspace/`、`tmp/` 带进来）。

---

## 5. 数据与接口

- **唯一真相**：`contract/fixtures/<shape>.json`，8 个文件，路径固定；Go 侧相对路径 `../../../contract/fixtures/`，TS 侧 `new URL("../contract/fixtures/…", import.meta.url)`。
- **canonical 规则**（两侧一致，写进测试注释）：
  1. 对象键按字典序；数组保持顺序。
  2. `Entry.data` / `Entry.model` 视为不透明：TS 比较前替换为 `"<opaque>"`，Go 跳过子树。
  3. `undefined` 不出现在 wire：builder 已把可选字段归一成 `null`（拍板 #2）。
  4. 键路径比较时数组下标折叠成 `[]`。
- **L1 接口**：无运行时接口，纯文本提取；两条硬编码锚点（`routes.length >= 45`、`calls.length >= 35`）就是「提取器还活着」的哨兵。
- **新增/改动的 wire 事实（3 处，全部已知）**：
  1. `Health.feishu` — TS 早就在发，Go 现在才补（`RawMessage`）。
  2. `Task.owner` — 同上，`*int`。
  3. 四个 builder 出口的 `undefined → null`（`Surface.threadKey/threadParent/chatType/lastStop`、`Project.builtin`、`Worktree.conversationId`、`Task.until`）。
- **不新增端点、不改任何现有响应字段名。**

---

## 6. 取舍

- **文本提取 vs 起服务实测路由**：文本提取零成本、零副作用，缺点是 server.ts 重构会失效 —— 用哨兵下限 + 明确报错兜住。起真服务拿 404 探测既慢又会误伤有副作用的 POST。
- **fixture 全键 vs wire 最小键**：全键让 Go 的 `marshal` 往返能逐键对齐，代价是 TS 出口多几个 `null` 键（Go 解出来和缺键完全一样）。
- **严格解码而不是宽松比较**：`DisallowUnknownFields` 才能抓到「Go 侧名字改了」；只比 key 集合抓不到 `json` tag 拼错。
- **值等价只放在 TS 侧**：Go 的 `null → 零值` 让往返值必然不等，硬要比就得给每个字段写归一表，成本远高于收益（键错一定会被严格解码或键路径抓到）。
- **只钉 6 个 shape**：首批选的是路由里最常用、字段最容易漂的；其余 40 多个类型留待后续按同样模式加 fixture。
- **不抽 `buildProject` 的存储格式**：只在 `listProjects()` 出口归一，不改 `ProjectsDoc` 里存的数据，避免迁移。

---

## 7. 风险

1. **fixture 与真实响应脱节**：fixture 是 builder 输出 + 手工校对，不是线上抓包。缓解：实现时用 `/tmp/zz_capture.ts` 从 builder 直接生成，值参考 `tests/health-route.test.ts` 的真实样本；落地后跑一次真桥抓 `/api/state`、`/api/tasks` 对照（不进仓库）。
2. **`/api/state` 的 task 形状仍无护栏**（拍板 #5）：那边改字段名 Go 不会红。已知盲区，写在非目标。
3. **WS 帧只护栏信封**：`value` 内部由 pi-durable 库产生，库升级改了 `docs` 结构，Go 侧只能靠 `LiveDoc` 键集变化发现（`items` 等），`run` / `generation` 内部无约束。
4. ~~`gofmt` 基线不干净~~ → 已由拍板 #3 消除（commit 5）；后半段流程里这个风险不复存在。
5. **可选键归一改变了 wire 字节**（多 `null`）：老客户端是同一份 Go 代码，解码行为不变；但如果有第三方对 JSON 做严格字符串匹配会受影响（当前无）。
6. **新增 Go 字段**（`Health.Feishu`、`Task.Owner`）改变 `protocol` 包对外形状：`RawMessage` 保持不约束，`*int` 兼容 `null`。
7. **负向验证会临时改源码**：必须用 `git checkout -- <file>` 恢复，别用 `git stash` 把新文件一起藏了；恢复后 `git diff` 只能剩新增文件。
8. **`tsc` 不覆盖 `tests/`**（`tsconfig.json` 的 include 只有 `src/` + `evals/`）：新测试的类型错误只能靠 `node --test` 运行时发现 → L2 TS 测试里少用类型体操。
9. **L1 依赖 `path === "..."` 的字面写法**：将来路由改成表驱动，`routes.length >= 45` 会先红，报错文案要能让人知道「改提取规则，不是真的少了端点」。

---

## 8. 验收标准（逐条实证，贴输出）

| # | 命令 | 期望 |
|---|---|---|
| 1 | `npx tsc --noEmit -p tsconfig.json` | 无输出，退出码 0 |
| 2 | `npm test` | 全绿；结论行 `# tests N` / `# pass N`，正文报出「新增 X 条，总 N = 607 + X」 |
| 3 | `cd client-go && gofmt -l .` | **无输出**（commit 5 落完才成立；落之前必然有 `internal/protocol/protocol.go`） |
| 3b | `cd client-go && go vet ./...` | 无输出 |
| 3c | `cd client-go && go test ./...` | 全绿 |
| 4a | `sed -i '' 's/json:"chatType"/json:"chat_type"/' client-go/internal/protocol/protocol.go && (cd client-go && go test ./internal/api)` | **红**：`json: unknown field "chatType"`（`protocol.go` 的 `Surface.ChatType` tag 是 `json:"chatType"`，已核对）；然后 `git checkout -- client-go/internal/protocol/protocol.go` + 重跑全量确认绿 |
| 4b | 把 `src/health.ts` 的 `queueDepth` 改名 `queueDepthX`（**类型字段 + `healthReport` 构造 + 返回三处**），`npm test` | **红**：`health: fixture key "queueDepth" missing` / `payload key "queueDepthX"`；然后 `git checkout -- src/health.ts` + 重跑全量确认绿 |
| 4c | `git status --short` | 只剩新增/修改的预期文件（`contract/`、两个 TS 测试、Go 测试、`src/wire.ts`、`src/health.ts`、`src/server.ts`、`src/projects.ts`、`src/stray.ts`、`protocol.go`、本设计文档），无 `zz` 文件 |
| 5 | `git diff --stat tests/` | 只出现新增文件（`tests/contract-routes.test.ts`、`tests/contract-shapes.test.ts`），已有测试零改动 |
| 6 | 两条负向验证的输出 | 都贴进交付报告（断言原文，不是「跑红了」） |

---

## 9. 给实现者的注意事项

1. 顺序：L1 → builder 重构 → fixture → Go 严格解码 → gofmt。fixture 必须从 builder 输出生成，否则两边同时写会自证自洽。
2. `src/wire.ts` 只能有 `import type`；一旦 import `config.ts` / `feishu.ts` 的运行时值，测试会拉起环境依赖（`src/health.ts` 在模块顶层读了 `package.json`，但那只是 `bridgeVersion()` 内部，安全）。
3. `Surface` 在 TS 侧**没有现成类型**：在 `src/wire.ts` 里声明并导出，两处调用点共用；别在 `src/server.ts` 里再写一份。
4. `buildTask` 的 `until` 目前**没有** `?? null`（`src/server.ts:1139`），这是拍板 #2 要补的一处，别当纯搬家放过去。
5. Go 侧相对路径是 `../../../contract/fixtures/`，别照抄需求里的 `../../`。
6. `DisallowUnknownFields` 只能配 `json.Decoder` 用，且必须在同一次 decode 里；`protocol.Frame` 不能用于帧（只有 `value`），用测试内的 `valueFrame` / `opsFrame`。
7. 键路径比较要折叠数组下标（`entries[].id` / `ops[]`），否则 `ops` 长度一变就误报；同时跳过 `entry.data` / `entry.model` 子树。
8. 拍板 #2 的 `null` 归一必须四个 builder 一致：`buildSurface`、`buildProject`、`buildStray`、`buildTask`（含 `until`），漏一个就是一条红。
9. L1 提取记得 `new Set(...)` 去重（原始匹配 59 次 / 去重 51 条），否则 `routes.length >= 45` 的哨兵含义漂移。
10. `tsconfig` 不覆盖 `tests/`：新 TS 测试里的类型错误只在 `node --test` 时暴露，写完就跑一次全量。
11. 负向验证改完立刻 `git checkout --`，再跑一次全量确认绿；两次输出都贴进报告。
12. 提交前 `git status --short` 不能有 `zz` 文件；`contract/fixtures/` 用 `git add contract/fixtures` 显式加，别 `git add -A`（`workspace/`、`tmp/` 会被带上）。
