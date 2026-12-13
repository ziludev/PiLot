# 会话隔离：为什么不做 worker-per-session，以及我们做了什么

- 对照对象：p4 的「one Pi per person: a server on your machine with a worker per session」
- 结论：**进程模型不抄**；抄它的目的（一个卡死的会话不能拖死整个 bridge），用心跳 + watchdog 落地
- 本文只记决定和边界，不重复 `docs/feishu-go-gateway.md` 里已有的进程拓扑

## 为什么不抄

p4 一个 session 一个 worker，前提是每个 Pi 有自己的目录分区（config / data / state / cache）和自己的 socket 授权。
我们的不变式是 **一个存储一个写者**：

- `src/storage-lock.ts:1-13` 的注释写着这不是洁癖——两个进程打开同一个 SQLite 真的损坏过一次；
- `src/harness.ts` 的 `Harness` 与进程内 SQLite 绑在一起，durable 的每一步（先写行再执行）都靠这个进程的顺序；
- 30 个扩展、guard、审批、卡片全部按「单写者」写：fence 值、approvals 队列、batching 的 batch key 都假定同一时刻只有一个进程在改。

要抄就得连存储模型一起换：按会话切库 / 换成多写者数据库 / 把 durable 的任务语义重写成分布式。
这是一次重写，不是一次改造，而且换来的能力（会话级崩溃隔离）可以用更便宜的方式拿到大半。

## 现在的隔离边界

| 层 | 谁在隔离 | 崩溃时 |
|---|---|---|
| 飞书传输 | `feishu-gw`（独立 Go 进程） | 网关重启，bridge 继续 |
| 工具执行 | `toolbox-go`（独立进程 + socket + 超时） | 工具调用失败，turn 继续 |
| 进程监督 | launchd `KeepAlive` | 进程退出 → 拉起 |
| **活着但卡死** | 之前没有 | ← 本次补上 |

## 本次补的：心跳 + watchdog

- `src/heartbeat.ts`：每 10s 写 `.data/heartbeat.json`（pid / at / up）。写在文件里而不是开 HTTP：
  会卡死的正是那个要服务 HTTP 的事件循环。
- `agentctl watchdog`：launchd 每 60s 跑一次。心跳超过 **120s** 未更新且 pid 还活着 → `kickstart -k`；
  每小时最多 3 次，超过就只打印不重启（一个真坏的构建不该每两分钟被杀一次，每次都丢掉在途的活）。
- `agentctl doctor`：直接显示心跳年龄；`paths` 段显示每个目录的属主/权限。
- 装法：`agentctl install`（新装一起装），或 `agentctl install-watchdog`（只加这个 job，不动 agent）。

心跳文件缺失不算故障：老版本没有它，launchd 的 KeepAlive 仍然覆盖「进程退出」这一类。

## 还没解决、也不打算现在解决的

- ~~codemode 的 QuickJS 在主进程内~~ → 已改（2026-12-13）：`src/codemode.ts` 换成 `CodemodeSandbox`，
  每次执行一个 worker 线程，`terminate()` 结束失控脚本，主循环照常服务。测试见 `tests/codemode.test.ts`
  （死循环脚本 300ms 被判定 timeout，期间主线程的定时器照常触发）。
  剩下的边界：worker 线程与主进程共享内存，无上限分配仍能 OOM 整个 agent，所以设了 512MB VM 上限；
  要真进程隔离得等存储模型那次重写，收益不成比例。
- **子 agent 的隔离**要第二写者，和上面的不变式冲突；在换存储模型之前不做。
