import { config, requireFeishuOwner } from "./config.ts";
import { openRuntime } from "./harness.ts";
import { startFeishuBridge } from "./feishu/bridge.ts";
import { drainGateway } from "./feishu/gw.ts";
import { drainHandlers } from "./feishu/handlers.ts";
import { startAgentServer } from "./server/index.ts";
import { createChannelManager } from "./channels/manager.ts";
import { bootNews, clearBoot, hasRestartNote, markBoot } from "./runtime/restart.ts";
import { startHeartbeat } from "./runtime/heartbeat.ts";
import { onTurnFinally } from "./extensions/turn-lifecycle.ts";
import { dirname } from "node:path";

// Next to the database, so a test database and a real one keep their own notes.
const stateDir = dirname(config.dbPath);
// Read before marking: the marker we leave behind is what a later boot reads as "died badly".
const bootMessage = bootNews(stateDir, Date.now(), process.pid);
markBoot(stateDir, process.pid);
// First, before anything that can hang: the watchdog reads this file, not the process table.
startHeartbeat();

// When launched with `--expose-gc`, proactively trim V8 old-space after turns settle and while idle
// so freed heap pages are returned to macOS instead of sitting at hundreds of MB RSS.
const runGc = (): void => {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (typeof gc === "function") gc();
};
let idleGcTimer: ReturnType<typeof setTimeout> | undefined;
onTurnFinally(() => {
  if (idleGcTimer !== undefined) clearTimeout(idleGcTimer);
  idleGcTimer = setTimeout(() => {
    idleGcTimer = undefined;
    runGc();
  }, 15_000);
  idleGcTimer.unref?.();
});
const periodicGcTimer = setInterval(runGc, 10 * 60_000);
periodicGcTimer.unref?.();

const runtime = await openRuntime();
console.log(
  `[agent] model=${config.model.provider}/${config.model.modelId} workspace=${config.workspace} db=${config.dbPath}`,
);

// Checkouts of conversations that no longer exist: nothing removes them on purpose, so
// the boot is where they get noticed. Work that is not in the base branch stays put.
await runtime
  .reclaimOrphans()
  .then((result) => {
    if (result.removed.length > 0) {
      console.log(`[agent] reclaimed ${result.removed.length} orphaned worktree(s): ${result.removed.map((item) => item.conversationId).join(", ")}`);
    }
    for (const item of result.kept) {
      console.log(`[agent] kept worktree of deleted conversation ${item.conversationId}: ${item.reason} (${item.detail ?? ""})`);
    }
  })
  .catch((error: unknown) => {
    // A sweep that cannot run must not cost the boot; the worktrees stay as they are.
    console.error("[agent] could not reclaim orphaned worktrees", error);
  });

// Local client bridge: the desktop app is just another watcher on the same storage.
const channelManager = createChannelManager({ runtime });
await channelManager.start().catch((error: unknown) => {
  console.error("[channels] not started", error);
});
const server = await startAgentServer(runtime, channelManager.handleHttp);

// A misconfigured Feishu side must not cost the surfaces that do work: the bridge is the only
// part that needs the app credentials and an owner, so a refusal there leaves the client and the
// CLI running and says why. Exiting instead would let launchd restart into the same error.
let bridge: { stop: () => void; notifyOwner?: (text: string) => Promise<void> } = { stop: () => {} };
try {
  requireFeishuOwner();
  bridge = await startFeishuBridge(runtime);
  const announce = bridge.notifyOwner?.bind(bridge);
  if (bootMessage !== undefined && announce !== undefined) {
    // Nobody is waiting on this message, so a failed send must not cost the boot.
    await announce(bootMessage).catch((error: unknown) => {
      console.error("[agent] could not announce the restart", error);
    });
  }
} catch (error) {
  console.error(`[feishu] not started: ${(error as Error).message}`);
  console.error("[feishu] 桌面客户端和 CLI 仍然可用；修好配置后重启进程。");
}
if (bootMessage !== undefined) {
  await channelManager.notifyOwners(bootMessage).catch((error: unknown) => {
    console.error("[channels] could not announce the restart", error);
  });
}

// A storage error closes the harness for good; nothing works afterwards. Exit so
// launchd restarts a clean process instead of leaving a zombie serving errors.
void runtime.harness.closed.then((end) => {
  // A planned shutdown runs runtime.close() -> drainGateway() -> process.exit(); don't cut it short.
  if (closing) return;
  console.error(`[agent] harness closed: ${end.kind}`);
  clearBoot(stateDir);
  bridge.stop();
  void channelManager.stop().catch((error: unknown) => { console.error("[channels] stop failed", error); });
  void server.close().catch((error: unknown) => { console.error("[agent] server close failed", error); });
  // A shutdown in progress already decided the code this process owes launchd.
  process.exit(end.kind === "failed" ? 1 : 0);
});

// A SIGTERM nobody asked for is someone killing us by hand, not a planned switch: every planned
// restart leaves a note first (agentctl restart / restart-later). launchd only relaunches a
// non-zero exit, so a bare kill that exits 0 leaves the bot silently down — 2026-11-26 it sat dead
// for seven minutes with two turns stuck in `placed`.
let exitCode = 0;
let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  if (signal === "SIGTERM" && !hasRestartNote(stateDir)) {
    exitCode = 1;
    console.error("[agent] SIGTERM without a restart request; exiting 1 so launchd starts a clean process");
  }
  console.log(`[agent] ${signal}, closing`);
  clearBoot(stateDir);
  bridge.stop();
  await channelManager.stop().catch((error: unknown) => { console.error("[channels] stop failed", error); });
  await server.close().catch((error: unknown) => { console.error("[agent] server close failed", error); });
  try {
    // A submission settles (and `restart-later` sees "idle") before its answer is on the card, so
    // SIGTERM can land mid-delivery. Closing the harness under it fails the pending-card clear and
    // the next boot posts the already-completed answer again as 「重启后补发」 (12-25 14:54).
    const handlers = await drainHandlers({ timeoutMs: 15_000 });
    if (!handlers.drained) console.error(`[agent] ${handlers.pending} inbound handler(s) still open at exit`);
    // Waits for running task code to return, so in-flight turns settle cleanly.
    await runtime.close();
    // `runtime.close()` covers the turn, not the HTTP it left behind: a card patch fired while the
    // answer settled is still on the wire, and `process.exit` cancels it. Every planned restart on
    // 2026-12-13 22:58 / 23:03 / 23:07 ended with one `Patch …: context canceled` in the gateway log
    // — the card the turn had just finished writing never got its last frame. Drain is bounded (3 s,
    // and instant when nothing is open) so a real shutdown stays fast.
    const drained = await drainGateway({ timeoutMs: 3_000, quietMs: 300 });
    if (!drained.drained) console.error(`[agent] ${drained.pending} gateway call(s) still open at exit`);
  } finally {
    process.exit(exitCode);
  }
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
