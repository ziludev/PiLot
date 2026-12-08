import type { ConversationView } from "../types/kernel.ts";
import { bridgeWsBase, getAuthToken } from "./api.ts";
import { ChordSync } from "./chord.ts";

export type WatchStatus = "connecting" | "connected" | "reconnecting" | "closed";

export type WatchCallbacks = {
  onView: (view: ConversationView) => void;
  onStatus: (status: WatchStatus) => void;
  onError?: (err: string) => void;
};

export function watchConversation(conversationId: number, callbacks: WatchCallbacks): () => void {
  let closed = false;
  let attempt = 0;
  let timer: number | undefined;
  let ws: WebSocket | undefined;
  const sync = new ChordSync<ConversationView>();

  const connect = () => {
    if (closed) return;
    callbacks.onStatus(attempt === 0 ? "connecting" : "reconnecting");

    const token = getAuthToken();
    const qs = new URLSearchParams({
      conversationId: String(conversationId),
      ops: "1",
    });
    if (token) qs.set("token", token);

    const url = `${bridgeWsBase()}/ws?${qs.toString()}`;
    ws = new WebSocket(url);

    ws.onopen = () => {
      attempt = 0;
      callbacks.onStatus("connected");
    };

    ws.onmessage = (event) => {
      try {
        const frame = JSON.parse(String(event.data)) as
          | { type: "value"; value: ConversationView }
          | { type: "ops"; ops: unknown[] };

        if (frame.type === "value") {
          const next = sync.reset(frame.value);
          callbacks.onView(next);
        } else if (frame.type === "ops") {
          const next = sync.applyWireOps(frame.ops);
          if (next) callbacks.onView(next);
        }
      } catch (err) {
        callbacks.onError?.(err instanceof Error ? err.message : String(err));
      }
    };

    ws.onerror = () => {
      callbacks.onError?.("WebSocket connection error");
    };

    ws.onclose = () => {
      if (closed) {
        callbacks.onStatus("closed");
        return;
      }
      attempt += 1;
      const delay = Math.min(8000, 400 * Math.pow(1.6, Math.min(attempt, 6)));
      callbacks.onStatus("reconnecting");
      timer = window.setTimeout(connect, delay);
    };
  };

  connect();

  return () => {
    closed = true;
    if (timer !== undefined) window.clearTimeout(timer);
    ws?.close();
    callbacks.onStatus("closed");
  };
}
