# PiLot Durable Agent Workbench — 技术方案

> 本文档从零重新设计基于 `@earendil-works/pi-durable` 与 `pilot` 内核（`src/`）的新一代客户端，定位为 **Durable Agent Workbench（持久化智能体工作台 / Mission Control）**，不参考旧版桌面端实现逻辑与 UI 元素。

---

## 1. 设计目标与核心原则

1. **Runtime-Native（贴合持久化运行时）**
   - 直接映射 `pi-durable` 的三大核心原语：`ConversationView`（带 Fork/Compaction/Reset 边界的窗口化转录）、`LiveDoc`（`pi.live`：生成重试、退避、工具树、嵌套调用、`afterRun`/`yield` 钩子）、`InboxDoc`（`pi.inbox`：待边界消费的 `steer` / `followUp` 队列）以及 `TaskGraph`（全局长生命周期任务图）。
2. **Watch-First，零本地业务真相**
   - 客户端不自建状态机副本；会话状态通过 `WS /ws?conversationId=<id>&ops=1` 接收基线快照与 Chord Delta 增量，断线重连自动重建基线。
3. **Attention-First（注意力优先）**
   - 把阻塞人类决策的信号（`Approvals` 工具审批、`Outbox` 投递死信、`RunFailure` / `Blocked` 任务）置于全局最高优先级，而非埋在某个对话气泡里。
4. **Multi-Surface & Project-Centric**
   - 将飞书（私聊、群聊、话题群 `topic`）与本地客户端统一抽象为 `Surface`，同时按 `Project` + `Worktree` + `Stages` 组织工程上下文。

---

## 2. 技术栈与目录结构

选择 **Web-First + 可嵌入 WebView** 架构，位于独立目录 `web/`：

- **框架**：React 19 + TypeScript + Vite
- **样式**：Tailwind CSS v4（暗色工程工作台主题，高信息密度、等宽数据排版）
- **图标**：`lucide-react`
- **通信与增量**：
  - 开发期：Vite dev server 代理 `/api/*` 与 `/ws` 到内核桥接端口（默认 `http://127.0.0.1:8787`）。
  - 生产期：`web/dist` 静态产物可由 `src/server.ts` 直接托管，或嵌入任意桌面 WebView。

```text
web/
├── index.html
├── package.json
├── tsconfig.json
├── vite.config.ts
└── src/
    ├── main.tsx
    ├── index.css
    ├── lib/
    │   ├── chord.ts          # Chord Delta ops 增量归约器（兼容 ["r", v] 与路径级 op）
    │   ├── api.ts            # 强类型 HTTP API 客户端（/api/*）
    │   └── ws.ts             # ConversationView WebSocket 订阅与断线重连
    ├── types/
    │   └── kernel.ts         # 对齐 src/wire.ts 与 pi-durable LiveDoc / InboxDoc / TaskGraph 类型
    ├── state/
    │   └── workbench.tsx     # 全局 Workbench Context（surfaces, tasks, approvals, health, selection）
    ├── components/
    │   ├── layout/
    │   │   ├── LeftRail.tsx          # 注意力收件箱 + Surface/Project 导航树
    │   │   ├── CenterStage.tsx       # 三模主工作区（Stream / Tasks / Ops）
    │   │   ├── RightInspector.tsx    # 上下文抽屉（Delivery / Subagents / Memory）
    │   │   └── TelemetryBar.tsx      # 底部实时执行带（Health / ActiveTools / Spend / Model）
    │   ├── stream/
    │   │   ├── ExecutionStream.tsx   # Transcript 渲染（User/Assistant/Compaction/Reset）
    │   │   ├── LiveRunCard.tsx       # pi.live 实时状态机（Generation/Retry/Tools/NestedTools）
    │   │   ├── InboxComposer.tsx     # Steer / Follow-up 双模输入 + pi.inbox 队列胶囊
    │   │   └── ApprovalsBanner.tsx   # 当前会话/全局挂起审批的就地处理条
    │   ├── inspector/
    │   │   ├── DeliveryPanel.tsx     # Stages 4段进度 + Review Cap + Git/Changes/MR
    │   │   ├── SubagentPanel.tsx     # 子任务与 ContractDoc 契约视图
    │   │   └── MemoryPanel.tsx       # Global/Work/Chat 三层记忆
    │   ├── tasks/
    │   │   └── TaskGraphConsole.tsx  # 全局任务图、Routines 调度与干预
    │   └── ops/
    │       └── GovernanceConsole.tsx # Access 权限、Extensions、UsageDays、Audit
    └── App.tsx
```

---

## 3. 内核协议映射与增量同步

### 3.1 Chord Delta 归约（`lib/chord.ts`）
`src/server.ts` 在 `?ops=1` 下推送两类帧：
- `{ type: "value", value }`：初始基线（或无增量时的全量回退）。
- `{ type: "ops", ops }`：Chord 增量操作数组。

客户端实现幂等、不可变（immutable）的 `applyChordOps(root, ops)`，确保每次增量只触发受影响 React 子树的重渲染。

### 3.2 `ConversationView` 数据投影
从基线与增量中实时提取：
- `entries: EntryRecord[]`：按 `id` 顺序渲染，识别 `pi.user`、`pi.assistant`、`pi.toolResult`、`pi.compaction`、`pi.reset`、`pi.system`。
- `docs["pi.live"]`（`LiveState`）：
  - `run`（`taskId`, `inputs`, `turns`, `afterRun`, `yield`）
  - `generation`（`attempt`, `message`, `retry`, `deferred`）
  - `tools`（`ToolSlot[]`）与 `nestedTools`（`NestedToolSlot[]`，按 `parentTaskId` 组装成树）
  - `compactions` / `compactionFailure` / `runFailure`
- `docs["pi.inbox"]`（`InboxState`）：实时展示排队等待 `postTools` 或 `final` 边界的 `steer` / `followUp` / `write` 条目。
- `docs["pi.usage"]`：会话级 Token 与费用统计。

### 3.3 全局轮询与事件触发
- `GET /api/state`（surfaces、projects、tasks、feishu、usage、cache）
- `GET /api/approvals`（挂起审批）
- `GET /api/outbox`（待投递与死信）
- `GET /api/health`（进程、Toolbox、Feishu、Session 健康状态）
- 任一写操作（审批、提交、中止、重投、任务取消）完成后立即触发局部刷新，并配合轻量后台同步与窗口聚焦刷新。

---

## 4. 四象限工作台交互设计

1. **Left Rail（注意力与导航轨）**
   - **Needs Attention**：置顶显示待审批工具（可直接点 Allow / Deny / Session Grant）、Outbox 死信数、异常中断的 Run。
   - **Surfaces**：按项目分组或按来源（Desktop / 飞书私聊 / 飞书群聊 / 话题子线程 `threadParent` 缩进）展示；显示 `lastStop` 异常徽标、归档折叠、新建本地会话与全局搜索（`GET /api/search`）。
2. **Center Stage（主工作区，三模切换）**
   - **Stream（执行流）**：默认视图。包含转录时间线、`LiveRunCard`（含工具输出流、嵌套调用树、单工具 `interruptToolCall` 中断按钮）、`ApprovalsBanner`、以及 `InboxComposer`（忙碌时明确区分 `Steer` 插队与 `Follow-up` 排队，并展示 `pi.inbox` 待投递队列）。
   - **Tasks（任务图与自治）**：基于 `GET /api/tasks` 展示所有 `pending / running / waiting / sleeping / blocked` 任务、`until` 倒计时、`Cancel` / `Reschedule` 操作与日志查看（`/api/task/log`）。
   - **Ops（治理与可观测）**：`ChatPolicy` 飞书访问控制矩阵、`Extensions` 开关、`UsageDays` 费用日历、`Audit` 审计流。
3. **Right Inspector（上下文检视抽屉）**
   - **Delivery & Worktree**：`GET /api/stages` 四段式流水线进度条（开发 → 提测 → 发布 → 上线）+ 评审轮次熔断提示（`rounds/roundLimit`）；`GET /api/changes` 未提交变更与 Commit；`worktree` 信息与 MR/Pipeline 状态。
   - **Memory**：分 Tab 查看与检索 `Global / Work / Chat` 三层记忆，支持触发 `curate` 与 `apply`。
4. **Bottom Telemetry Bar（底部实时状态带）**
   - 连接状态与 `healthReport` 指示灯（`sessionDead` 告警）；
   - 当前活跃工具数（`GET /api/tools/active`）与一键中断；
   - 当前会话模型切换（`GET /api/models` + `POST /api/model`）；
   - 全局累计 Spend 与 Prompt Cache 命中率。

---

## 5. 分阶段实施计划

- **Phase 1（本次优先落地）**：
  - 初始化 `web/`（Vite + React 19 + TypeScript + Tailwind v4）。
  - 实现 `chord.ts`、`api.ts`、`ws.ts` 与 `WorkbenchProvider`。
  - 完成 4 象限工作台骨架 + Left Rail（`NeedsAttention` + `Surfaces`）+ Center Stage **Stream 模式**（`ExecutionStream` + `LiveRunCard` + `InboxComposer` + `Approvals`）+ 底部 `TelemetryBar`。
- **Phase 2**：
  - 完善 Right Inspector（`DeliveryPanel` 四段流水线 / Git / Changes / MR、`MemoryPanel`、`SubagentPanel`）。
- **Phase 3**：
  - 完善 Center Stage **Tasks 模式**（`TaskGraphConsole`）与 **Ops 模式**（`GovernanceConsole`），并在 `src/server.ts` 增加静态资源托管与 `/ws/session` 实时推送。
