import { useEffect, useRef } from "react";
import { Archive, RotateCcw, Terminal, User, Bot } from "lucide-react";
import { useWorkbench } from "../../state/workbench.tsx";
import type { WireEntry } from "../../types/kernel.ts";
import { LiveRunCard } from "./LiveRunCard.tsx";

type ModelPart = {
  type?: string;
  text?: string;
  thinking?: string;
  name?: string;
  arguments?: unknown;
};

type ModelMessage = {
  role?: string;
  content?: string | ModelPart[];
  toolName?: string;
  isError?: boolean;
};

function asMessages(model: unknown): ModelMessage[] {
  if (Array.isArray(model)) return model as ModelMessage[];
  if (model && typeof model === "object") return [model as ModelMessage];
  return [];
}

function EntryRow({ entry }: { entry: WireEntry }) {
  if (entry.kind === "pi.compaction") {
    return (
      <div className="my-2 flex items-center gap-2 text-[11px] text-indigo-300/80">
        <div className="h-px flex-1 bg-indigo-500/20" />
        <span className="inline-flex items-center gap-1 rounded-full border border-indigo-500/30 bg-indigo-950/30 px-2.5 py-0.5">
          <Archive className="h-3 w-3" />
          上下文压缩边界 · entry #{entry.id}
        </span>
        <div className="h-px flex-1 bg-indigo-500/20" />
      </div>
    );
  }

  if (entry.kind === "pi.reset") {
    return (
      <div className="my-2 flex items-center gap-2 text-[11px] text-amber-300/80">
        <div className="h-px flex-1 bg-amber-500/20" />
        <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-950/30 px-2.5 py-0.5">
          <RotateCcw className="h-3 w-3" />
          新上下文起点 · entry #{entry.id}
        </span>
        <div className="h-px flex-1 bg-amber-500/20" />
      </div>
    );
  }

  const messages = asMessages(entry.model);

  if (entry.kind === "pi.user") {
    const text = messages
      .map((m) =>
        typeof m.content === "string"
          ? m.content
          : Array.isArray(m.content)
            ? m.content.map((p) => p.text ?? "").join("\n")
            : "",
      )
      .join("\n");
    return (
      <div className="flex justify-end">
        <div className="max-w-[82%] rounded-2xl rounded-tr-sm border border-zinc-700/70 bg-zinc-800/90 px-4 py-2.5 text-sm text-zinc-100">
          <div className="mb-1 flex items-center justify-end gap-1.5 text-[10px] text-zinc-400">
            <span>User</span>
            <User className="h-3 w-3" />
          </div>
          <div className="whitespace-pre-wrap leading-relaxed">{text || "(空消息)"}</div>
        </div>
      </div>
    );
  }

  if (entry.kind === "pi.toolResult") {
    return (
      <div className="space-y-1">
        {messages.map((m, idx) => {
          const text =
            typeof m.content === "string"
              ? m.content
              : Array.isArray(m.content)
                ? m.content.map((p) => p.text ?? "").join("\n")
                : "";
          return (
            <details
              key={idx}
              className={`rounded-lg border px-3 py-1.5 text-xs ${
                m.isError
                  ? "border-rose-500/30 bg-rose-950/15 text-rose-200"
                  : "border-zinc-800/80 bg-zinc-900/40 text-zinc-400"
              }`}
            >
              <summary className="flex cursor-pointer select-none items-center justify-between gap-2 font-mono text-[11px]">
                <span className="flex items-center gap-1.5">
                  <Terminal className="h-3 w-3" />
                  {m.toolName ?? "tool"} 结果
                </span>
                <span className="text-[10px] text-zinc-500">entry #{entry.id}</span>
              </summary>
              <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-zinc-300">
                {text}
              </pre>
            </details>
          );
        })}
      </div>
    );
  }

  if (entry.kind === "pi.assistant") {
    return (
      <div className="space-y-2 rounded-xl border border-zinc-800/80 bg-zinc-900/40 px-4 py-3">
        <div className="flex items-center justify-between text-[10px] text-zinc-400">
          <span className="flex items-center gap-1.5 font-medium text-amber-300/90">
            <Bot className="h-3.5 w-3.5" />
            Assistant
          </span>
          <span className="font-mono text-zinc-500">#{entry.id}</span>
        </div>
        {messages.map((m, idx) => {
          if (typeof m.content === "string") {
            return (
              <div key={idx} className="whitespace-pre-wrap text-sm leading-relaxed text-zinc-100">
                {m.content}
              </div>
            );
          }
          if (!Array.isArray(m.content)) return null;
          return (
            <div key={idx} className="space-y-2">
              {m.content.map((part, pIdx) => {
                if (part.type === "thinking" && part.thinking) {
                  return (
                    <details
                      key={pIdx}
                      className="rounded-md border border-zinc-800 bg-zinc-950/60 px-3 py-1.5 text-xs text-zinc-400"
                    >
                      <summary className="cursor-pointer select-none text-[11px]">思考过程</summary>
                      <pre className="mt-1.5 whitespace-pre-wrap font-mono text-[11px] leading-relaxed">
                        {part.thinking}
                      </pre>
                    </details>
                  );
                }
                if (part.type === "text" && part.text) {
                  return (
                    <div
                      key={pIdx}
                      className="whitespace-pre-wrap text-sm leading-relaxed text-zinc-100"
                    >
                      {part.text}
                    </div>
                  );
                }
                if (part.type === "toolCall") {
                  return (
                    <div
                      key={pIdx}
                      className="inline-flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-950 px-2.5 py-1 font-mono text-[11px] text-zinc-300"
                    >
                      <Terminal className="h-3 w-3 text-amber-400" />
                      <span>{part.name ?? "tool"}</span>
                    </div>
                  );
                }
                return null;
              })}
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div className="rounded-md border border-zinc-800/70 bg-zinc-900/30 px-3 py-1.5 font-mono text-[11px] text-zinc-500">
      [{entry.kind}] #{entry.id}
    </div>
  );
}

export function ExecutionStream() {
  const { conversationView, selectedConversationId } = useWorkbench();
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const entries = conversationView?.entries ?? [];
  const live = conversationView?.docs["pi.live"];

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [entries.length, live?.tools?.length, live?.generation?.message]);

  if (selectedConversationId === null) {
    return (
      <div className="flex flex-1 items-center justify-center text-sm text-zinc-500">
        从左侧选择一个 Surface，或点击「新建」开启持久会话
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto px-4 py-4">
      <div className="mx-auto max-w-4xl space-y-3">
        {conversationView?.before !== undefined && (
          <div className="text-center font-mono text-[11px] text-zinc-500">
            窗口起点在 entry #{conversationView.before} 之后（共展示 {entries.length} 条）
          </div>
        )}

        {entries.length === 0 && !live?.run && (
          <div className="rounded-xl border border-dashed border-zinc-800 py-12 text-center text-xs text-zinc-500">
            会话 #{selectedConversationId} 尚无消息，发送一条指令开始执行
          </div>
        )}

        {entries.map((entry) => (
          <EntryRow key={entry.id} entry={entry} />
        ))}

        {live && <LiveRunCard live={live} />}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}
