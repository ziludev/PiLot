import { WebSocket } from "ws";

/** Minimal socket surface shared by Slack Socket Mode and Discord Gateway. */
export type SocketLike = {
  onOpen: (callback: () => void) => void;
  onMessage: (callback: (data: string) => void) => void;
  onClose: (callback: (code: number, reason: string) => void) => void;
  onError: (callback: (error: Error) => void) => void;
  send: (data: string) => void;
  close: () => void;
  terminate: () => void;
};

export function socketText(data: unknown): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (Array.isArray(data)) {
    const parts: Buffer[] = [];
    for (const item of data) {
      if (Buffer.isBuffer(item)) parts.push(item);
      else if (item instanceof ArrayBuffer) parts.push(Buffer.from(item));
      else if (typeof item === "string") parts.push(Buffer.from(item, "utf8"));
    }
    return Buffer.concat(parts).toString("utf8");
  }
  return String(data);
}

export function createSocket(url: string): SocketLike {
  const ws = new WebSocket(url);
  return {
    onOpen: (callback) => { ws.on("open", callback); },
    onMessage: (callback) => { ws.on("message", (data) => { callback(socketText(data)); }); },
    onClose: (callback) => { ws.on("close", (code, reason) => { callback(code, reason.toString()); }); },
    onError: (callback) => { ws.on("error", (error) => { callback(error); }); },
    send: (data) => { ws.send(data); },
    close: () => { ws.close(); },
    terminate: () => { ws.terminate(); },
  };
}

export function retryDelayMs(attempt: number, baseMs: number, maxMs: number): number {
  const exponential = baseMs * 2 ** Math.min(attempt, 30);
  return Math.min(Math.max(1, exponential), maxMs);
}
