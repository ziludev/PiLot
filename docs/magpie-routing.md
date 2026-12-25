# Magpie 路由组一等支持方案

> 基于本机 Magpie（`http://127.0.0.1:3425/v1/models`）实测返回结构：共 19 个模型，含 6 个路由组（`group/smart-split` 及 5 个 `auto/*`，如 `auto/deepseek-flash`、`auto/deepseek-v4-pro`、`auto/glm-5.3`、`auto/glm-5.3-flash`）。路由组携带 `context_length` / `context_window`、`reasoning` / `reasoning_levels`、`magpie_label` 等元数据，已可作为 OpenAI 兼容模型直接调用。

## 1. 目标与边界

- 将 Magpie 的 `group/*` 路由组从“被隐藏/被告警”提升为 PiLot 的一等可选模型，同时补齐 Magpie 下的后台轻模型（`aux`）自动候选与桌面端排序。
- **重要保护**：`src/runtime/models.ts` 与 `tests/aux-model.test.ts` 当前已有用户工作区未提交的 `auxModel` 相关改动，必须在此基础上**增量修改**，严禁回退或覆盖原有改动。
- 零新增依赖，不删改已有测试断言，不自动 `git commit`。

## 2. 改动清单

### 2.1 `src/runtime/models.ts`
1. `GatewayModel` 补充可选字段：
   - `context_window?: number;`
   - `magpie_label?: string;`
2. `toModel()` 中 `contextWindow` 改为：
   - `entry.context_length ?? entry.context_window ?? DEFAULT_CONTEXT`
3. 新增并导出纯函数：
   ```ts
   export function isMagpieRoutingGroup(provider: string, modelId: string): boolean {
     return provider === "magpie" && (modelId.startsWith("group/") || modelId.startsWith("auto/"));
   }
   ```
4. 调整 `warnIfRoutingGroup()`：
   - 若 `provider === "magpie" && modelId.startsWith("group/")`：改为 `log("models", "using magpie routing group", { modelId })`，不再使用 `console.warn` 当作异常警告；
   - 若 `provider === "magpie" && modelId.startsWith("auto/")`：保留现有提示（或说明 `auto/*` 为自动路由组，需固定后端请选用具体 id 或配置 `group/*`）。
5. `AUX_CANDIDATES` 增加 `magpie` 档位：
   ```ts
   magpie: ["auto/glm-5.3-flash", "auto/deepseek-flash", "deepseek/deepseek-flash", "deepseek/deepseek-v4-flash"],
   ```
   - 未显式配置 `AGENT_AUX_MODEL` 的 `magpie` 用户会自动选用便宜/快模型跑标题、记忆整理、identity 等后台轻任务；显式 `AGENT_AUX_MODEL` 依然优先，失败/缺失仍回落主模型。

### 2.2 `src/feishu/parsing.ts`
- 调整 `pickModelChoices()`：
  - 对 `magpie` 放行 `group/*` 路由组进入快捷按钮候选（仍过滤 `auto/*`，避免淹没 5 个按钮且保持 `tests/model-card.test.ts` 中 `auto/x` 既有测试 100% 通过；`auto/*` 依然支持 `/model auto/...` 手动直选）；
  - 在 `filtered` 排序中，将 `magpie` 的 `group/*` 排在具体模型之前（稳定顺序）。

### 2.3 `client-go/internal/app/model.go`
- 在 `pickRows()` 渲染 `magpie` 分组内条目（或 `modelOrdered()` 整理 `magpie` 条目）时，将 `group/` 前缀的路由组排在该分组最前：
  - 仅调整 `magpie` 分组内的相对顺序（稳定排序）；
  - 不改变 `current` / `recent` 置顶逻辑与筛选语义。

### 2.4 单测补充
1. `tests/model-card.test.ts`：追加测试验证 `pickModelChoices` 会保留并优先展示 `magpie` 的 `group/*` 路由组，同时继续不让 `auto/*` 挤占快捷按钮。
2. `tests/aux-model.test.ts`：追加测试验证 `isMagpieRoutingGroup` 识别 `group/*` / `auto/*` 与普通模型，以及 `resolveAuxModel` 在 `provider === "magpie"` 时自动选中可用的 `magpie` flash 候选（显式 `auxModelId` 仍优先）。
3. `client-go/internal/app/model_test.go`：追加测试验证 `magpie` 分组下 `group/*` 路由组排在普通模型之前。

## 3. 验收标准

1. `bash scripts/check.sh` 全绿（`npx tsc --noEmit` + `npm test` + Go 测试 + contract eval）。
2. `gofmt -l client-go/` 无输出。
3. `cd client-go && go vet ./... && go test -count=1 ./internal/app` 全绿。
4. 仅增量改动上述文件，不回退用户原有未提交改动，不自动 commit。
