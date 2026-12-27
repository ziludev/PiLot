import type { Server } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import type { Conversation } from "@earendil-works/pi-durable";
import { type context as HarnessContext } from "../runtime-types.ts";
import { bearer, configuredExtraHosts, isAllowedHost, isAllowedWsOrigin, isBlockedCrossSite, tokenMatches } from "./http-util.ts";
import { log, logError } from "../log.ts";
import { idNumber } from "../ids.ts";

export type ServerWsDeps = {
  context: typeof HarnessContext;
  resolveConversation: (id: number | undefined) => Promise<Conversation | undefined>;
};

export function attachWebSocketServer(
  server: Server,
  deps: ServerWsDeps,
): { close(): Promise<void> } {
  const { context, resolveConversation } = deps;
  const wss = new WebSocketServer({ noServer: true });
  const watches = new Map<WebSocket, () => Promise<void>>();
  const extraHosts = configuredExtraHosts();

  server.on("upgrade", async (req, socket, head) => {
    try {
      if (
        !isAllowedHost(req.headers.host, extraHosts) ||
        !isAllowedWsOrigin(req.headers.origin) ||
        isBlockedCrossSite(req.headers, req.method)
      ) {
        return socket.destroy();
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/ws") return socket.destroy();
      if (!tokenMatches(bearer(req) || url.searchParams.get("token") || "")) return socket.destroy();
      const id = Number(url.searchParams.get("conversationId"));
      const conversation = await resolveConversation(Number.isFinite(id) ? id : undefined);
      if (conversation === undefined) return socket.destroy();

      // Opt-in only, and deliberately not `Boolean(param)`: `ops=0` means off.
      const opsOnly = url.searchParams.get("ops") === "1";
      wss.handleUpgrade(req, socket, head, (ws) => {
        void attach(ws, conversation, opsOnly).catch((error: unknown) => {
          logError("ws", "attach failed", error);
          ws.close();
        });
      });
    } catch (error) {
      logError("ws", "upgrade failed", error);
      socket.destroy();
    }
  });

  async function attach(ws: WebSocket, conversation: Conversation, opsOnly: boolean): Promise<void> {
    // One watch per socket: first frame is the current view, then every commit.
    //
    // What each frame carries:
    // - first frame, both modes: the full view. Without `?ops=1` it is the only shape a
    //   client has ever seen; with it, this is the baseline every later delta applies to.
    // - `?ops=1` commits: `{type:"ops", ops}` and nothing else. An empty delta is not sent
    //   at all — the commit touched only documents the client does not project, so its
    //   view is unchanged and a frame would only buy a round of pointless work.
    // - no `?ops=1`: `{type:"value", value, ops}`, byte-identical to before this flag.
    //
    // Fallback to a full view is only the first frame and a missing delta (a producer that
    // sends no usable ops array). A mid-stream `["r", value]` stays an ops frame: the
    // client applies it as a root replacement, so it needs no special case here.
    //
    // A reconnect is a new socket and therefore a new attach, which always pushes the
    // current view first. That is the single place a delta lost with a dropped socket gets
    // repaired, so the protocol needs no sequence numbers or backfill.
    let closed = false;
    let stopped = false;
    let watch: Awaited<ReturnType<typeof conversation.watch>> | undefined;
    const stop = async () => {
      closed = true;
      if (stopped || watch === undefined) return;
      stopped = true;
      watches.delete(ws);
      await watch.stop().catch((error: unknown) => { logError("http", "could not stop watcher", error); });
    };
    // Register before awaiting watch(): a client that drops mid-handshake must unsubscribe.
    ws.on("close", () => void stop());
    ws.on("error", () => void stop());
    watch = await conversation.watch(context);
    if (closed) {
      await stop();
      return;
    }
    const sendJson = (frame: unknown) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
    };
    sendJson(opsOnly ? { type: "value", value: watch.value } : { type: "value", value: watch.value, ops: [] });

    watch.start(async (call) => {
      if (call.kind !== "value") return;
      if (!opsOnly) {
        sendJson({ type: "value", value: call.value, ops: call.ops ?? [] });
        return;
      }
      const ops = call.ops;
      if (!Array.isArray(ops)) {
        // No delta to apply. A full frame is the only safe fallback: an ops frame is
        // meaningless without one, and silently dropping the commit would leave the
        // client stale until the next reconnect.
        sendJson({ type: "value", value: call.value, ops: [] });
        return;
      }
      if (ops.length === 0) return;
      sendJson({ type: "ops", ops });
    });

    if (stopped) {
      await watch.stop().catch((error: unknown) => { logError("http", "could not stop watcher", error); });
      return;
    }
    watches.set(ws, stop);
    log("http", "client attached", { conversationId: idNumber(conversation.id) });
  }

  return {
    close: async () => {
      for (const stop of watches.values()) await stop();
      wss.close();
    },
  };
}
