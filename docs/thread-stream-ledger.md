# 跨端流式状态机契约（Thread Stream Ledger Contract）

> 借鉴 `yetone/alma` 的 `ThreadStateLedger` 思路：在现有 `contract/fixtures/` 静态 wire 契约（见 [docs/wire-contract-guard.md](wire-contract-guard.md)）之上，补齐 TS（`src/core/live.ts`）与 Go（`client-go/internal/api` + `client-go/internal/app`）共同消费的动态流式投影与事件序列 golden 契约，并修平已发现的跨端解析漂移。

## 1. 背景与目标

- 现有 `contract/fixtures/*.json` 只校验静态 HTTP/WS payload 的字段结构（`DisallowUnknownFields` + 键集对齐），不覆盖：
  1. `pi.live` 文档的动态投影语义（`busy`、`text`、`thinking`、活跃工具与提示文案）；
  2. `value` → `ops` → `page` → 重连序列在 `threadStore` 中的归并规则与边界不变量。
- 目标：
  - 零新增依赖；
  - 用两份共享 golden fixture 把 TS 与 Go 的动态投影与状态归并钉在同一套用例上；
  - 修复下述两处已确认的跨端解析漂移。

## 2. 已识别的真实跨端漂移与修复

### 漂移 A：流式文本丢失纯空白/换行增量块
- **现状**：
  - TS `src/core/live.ts` 的 `partsOfMessage()` 直接拼接所有 `type === "text"` 且 `typeof part.text === "string"` 的分片；
  - Go `client-go/internal/app/transcript-steps.go` 的 `liveRow()` 判断 `if part.Type == "text" && strings.TrimSpace(part.Text) != ""`，会吞掉 `"\n"`、`"\n\n"`、`" "` 等纯空白增量块。
- **修复**：
  - 将 `client-go/internal/app/transcript-steps.go` 的 `liveRow()` 中 `text` 分支改为 `if part.Type == "text" && part.Text != ""`，保留纯换行/空格分片，与 TS 一致。
  - `thinking` 分支保持过滤纯空白或两端对齐（`thinking` 在 `stream-live-cases.json` 中用正常文本与 `redacted_thinking` 验证）。

### 漂移 B：运行中工具提示（`activity` vs `liveHint`）语义不一致
- **现状**：
  - TS `src/core/live.ts` 的 `readLive()` 只读取 `slot.output` 的最后一个非空行，截断 120 字符；
  - Go `client-go/internal/app/transcript-steps.go` 的 `liveStepHint()` 优先从 `slot.details` 按键序 `command` / `path` / `file` / `query` / `url` 提取单行摘要（空白折叠、截断 `liveHintRunes = 60`），没有时才回落到 `slot.output` 的最后一个非空行。
  - 另外，当存在多个 `status === "running"` 的工具槽位时，Go `liveRow()` 循环覆盖取**最后一个** `running` 槽位，TS 也应保持一致（目前 TS 在有 `output` 时才覆盖 `activity`，前一个有 `output` 而后一个有 `details` 或空输出时可能串槽）。
- **修复**：
  - 在 `src/core/live.ts` 中导出 `readLive(view: unknown): LiveSnapshot`。
  - 在 `readLive()` 中抽取小辅助函数提取工具提示（不引入无必要抽象）：
    - 按键序 `["command", "path", "file", "query", "url"]` 优先读取 `slot.details` 的非空字符串，折叠连续空白为单个空格并 trim，截断至 120 字符（保持 TS/飞书现有截断上限，不影响 Go `live_test.go` 的 `liveHintRunes = 60`）；
    - 若 `slot.details` 未命中，则回落到 `slot.output` 的最后一个非空行（同样折叠空白或保留现有 trim + 截断 120 字符语义；与 Go `liveStepHint` 的 `oneLine` 保持一致）。
  - 遍历 `slots` 时，每次遇到 `status === "running"` 都重置该槽位对应的 `activity`（取最后一个 `running` 槽位自己的提示，没有则为 `undefined`，避免上一个槽位的 `activity` 泄漏到最后一个槽位）。
  - 保留 `liveQuietMs` / `watchLive` / `runInFlight` 既有行为与导出不变。

### 不变量确认
- `redacted_thinking` 分片在 TS 与 Go 两侧均忽略，不产出占位文本。
- `pi.live.run` 缺失或为 `null` 时，TS `busy === false`，Go `running() === false` 且 `liveRow()` 返回 `ok == false`。
- 注意截断差异：Go 的 `liveHintRunes = 60` 已被 `client-go/internal/app/live_test.go` 钉住，TS 侧保持 120 字符上限，因此共享 fixture 中不要求跨端截断长度相等（fixture 的正常 hint 均 `< 60` 字符）。

## 3. 新增共享契约 Fixtures

### 3.1 `contract/fixtures/stream-live-cases.json`
顶层为数组，每个元素结构：
```json
{
  "name": "tool_running_details_beats_output",
  "view": {
    "docs": {
      "pi.live": {
        "run": { "taskId": 42 },
        "generation": { "message": { "content": [] } },
        "tools": []
      }
    }
  },
  "expect": {
    "busy": true,
    "text": "",
    "thinking": "",
    "activeTool": "bash",
    "hint": "go test ./..."
  }
}
```
至少覆盖以下 6 个场景（鼓励补充多个 `running` 槽位时取最后一个的边界场景）：
1. `idle_empty`：`pi.live` 缺失或为空对象 → `busy: false`, 其余空串/`""`。
2. `streaming_text_with_whitespace_chunks`：`content` 含 `"你好"`、`"\n\n"`、`" "`、`"世界"` → `text: "你好\n\n 世界"`（关键回归：防止 Go 吞掉空白 chunk）。
3. `thinking_and_redacted`：`content` 含 `thinking`、`redacted_thinking`、`text` → `thinking` 只含真实思考文本，不含 `redacted_thinking`，`text` 正常。
4. `tool_running_details_beats_output`：`slot.details.command` 与 `slot.output` 并存 → `activeTool: "bash"`, `hint` 取 `details.command`（折叠空白）。
5. `tool_running_output_tail`：无 `details` 命中，仅 `slot.output` 多行含末尾空行 → `hint` 取最后一个非空行。
6. `run_finished_clears_live`：`run: null`（即使残留 `generation` 或 `tools`）→ `busy: false`。

> 约定：`expect.activeTool` 与 `expect.hint` 用 `""` 表示无；TS 侧对 `readLive()` 取最后一个 `running` 槽位的工具名（或 `live.tools` 中对应槽位）与 `live.activity ?? ""` 进行断言。

### 3.2 `contract/fixtures/stream-sequence-cases.json`
顶层为数组，每个元素描述一组事件序列，包含 `name`、可选初始 `seedEntries`、有序 `steps` 数组。每个 step 的 `kind` 支持：
- `"frame"`：`raw`（完整 WS JSON 消息，`{"type":"value","value":...}` 或 `{"type":"ops","ops":[...]}`），可选 `resetTree: true`（模拟断线重连清空 `tree` baseline，对应 `watch.go` 每次重连重建 `var tree any`）；
  - 可选 `expectError: true`（断言 `api.ApplyWireFrame` 返回错误）；
  - 可选 `expectLive`（`busy`, `text`, `thinking`, `activeTool`, `hint`）；
  - 可选 `expectEntryIds`、`expectVersionDelta`、`expectRunning`。
- `"page"`：`entries`（`/api/conversation` 返回的 entry 数组）、`hasMore`；
  - 可选 `expectEntryIds`、`expectVersionDelta`。

至少覆盖以下 5 个场景：
1. `value_then_ops_append_text_and_commit_entry`：`value` 开跑 → `ops`（`["a", ...]`）追加流式文本 → `ops` 结束 `run`（`["s", ["docs","pi.live","run"], null]`）并 `["p", ["entries"], ...]` splice 写入最终 entry。
2. `page_merge_preserves_older_entries`：先 `page` 加载旧页（如 ID 10, 11）→ 再 `frame` 收到较短的新窗口（如 ID 12）→ 再 `page` 重载（如 ID 11, 12）→ 最终 `entries` 仍保留 10, 11, 12，无重复，按 ID 升序。
3. `reconnect_resets_ops_baseline`：已有旧 entry（ID 1）和活跃 `tree` → `resetTree: true` 模拟重连 → 先收到 `ops` 帧必须报错拒收（`expectError: true`）→ 再收新 `value` 帧恢复，旧 entry（ID 1）仍在。
4. `duplicate_entry_no_spurious_change`：先收 `value`（不含 `docs` 变更或第二次帧 `docs` 为 `null`/省略）且重复完全相同的 entry（相同 `id`/`kind`/`model`/`data`）→ `th.version` 增量为 `0`。
   - 注：请核对 `client-go/internal/app/sync.go` 的 `applyFrame()`：`if result.frame.Value.Docs != nil { ... changed = true }`。若测试中 `docs` 存在，当前 `applyFrame()` 会无条件 `changed = true`；fixture 若用不含 `docs` 的 `value` 帧或仅 `entries` 变更，就能精确锁定重复 entry 指纹去重不变量。若发现 `applyFrame` 在 `docs` 未变时也会无谓增加 `version`，可在 `docs` 未变时保持最小改动或在测试注释中写清约束，不要扩大改动面。
5. `run_stop_and_restart`：第一轮 `taskId: 101` 运行 → 结束（`run: null`）→ 第二轮 `taskId: 102` 启动新文本 → `running` 与 `text` 准确切换且不残留上一轮文本。

## 4. 新增导出与双端测试

1. **TS 源码（`src/core/live.ts`）**：
   - 导出 `readLive`。
   - 对齐 `details` 优先提取（`command`/`path`/`file`/`query`/`url`）+ 空白折叠 + 多 `running` 槽位取最后一个。
2. **Go 导出（`client-go/internal/api/watch.go`）**：
   - 新增薄包装函数，复用现有 `decodeFrame`（不复制逻辑）：
     ```go
     // ApplyWireFrame applies one raw WS frame JSON message to tree and returns
     // the projected frame plus the updated baseline tree.
     func ApplyWireFrame(data []byte, tree any) (protocol.Frame, any, error) {
     	return decodeFrame(data, tree)
     }
     ```
3. **Go 源码（`client-go/internal/app/transcript-steps.go`）**：
   - 修复 `liveRow()` 中 `text` 分支不再丢弃纯空白/换行分片（`part.Text != ""`）。
4. **TS 测试（`tests/contract-stream-ledger.test.ts`）**：
   - 读取 `contract/fixtures/stream-live-cases.json`，逐项调用 `readLive(c.view)` 断言 `busy` / `text` / `thinking` / 最后一个 running 工具名 / `activity ?? ""`。
   - 读取 `contract/fixtures/stream-sequence-cases.json`，对所有含 `expectLive` 且 `raw.type === "value"` 的 `frame` 步骤调用 `readLive(raw.value)` 断言与 `expectLive` 一致；同时校验 fixture 本身的结构完整（至少 5 个场景、必填字段齐备）。
5. **Go 测试（`client-go/internal/app/stream_ledger_contract_test.go`）**：
   - 读取 `../../../contract/fixtures/stream-live-cases.json`，构造 `App` 与 `threadStore`（复用现有 `fixtureApp` / `newApp` 辅助），填入 `th.live`，断言 `a.running()` 与 `a.liveRow()` 的 `text` / `liveThinking` / `liveStep` / `liveHint`。
   - 读取 `../../../contract/fixtures/stream-sequence-cases.json`，按 step 依次驱动 `api.ApplyWireFrame`（支持 `resetTree` 与 `expectError`）、`a.applyFrame`、`a.applyPage`，逐项断言 `entry` ID 列表与升序无重、`th.version` 增量、`a.running()` 与 `a.liveRow()`。

## 5. 约束与验收标准

- **边界约束**：
  - 不新增依赖；
  - 不删改已有测试；
  - 不触碰与本任务无关的现有工作区改动（`.env.example`、`src/config.ts`、`src/server/*` 等）；
  - 不要擅自 `git commit`。
- **验收命令**：
  1. `bash scripts/check.sh`（`npx tsc --noEmit` + `npm test`，0 fail）
  2. `cd client-go && gofmt -l .`（无输出）
  3. `cd client-go && go vet ./... && go test ./...`（全绿）
