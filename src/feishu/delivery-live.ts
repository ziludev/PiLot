import { config } from "../config.ts";
import { context, type AgentRuntime } from "../runtime-types.ts";
import { watchLive, type LiveSnapshot } from "../core/live.ts";
import { advance, stepCount, type Trail } from "../runtime/steps.ts";
import { log, logError } from "../log.ts";
import { LedgerDoc } from "../extensions/ledger.ts";
import { type CardPhase } from "../core/cards.ts";
import { type TurnDetails } from "../core/details.ts";
import { callHints } from "../core/activity.ts";
import { idNumber } from "../ids.ts";
import type { CardButton, CardHeader, CardExtras } from "./card-types.ts";
import { WORKING_HEADER } from "./card-status.ts";
import { collectStageProgress, patchBackoffMs, serializePatch, renderLive } from "./live-card.ts";
import type { FeishuBridgeState } from "./state.ts";

type PatchCardFn = (
  messageId: string,
  markdown: string,
  meta?: string,
  buttons?: CardButton[],
  header?: CardHeader,
  details?: Omit<TurnDetails, "at">,
  keepText?: boolean,
  extras?: CardExtras,
) => Promise<void>;

/** Live turn rendering: watches the transcript, paints the card and exposes its controls. */
export function createLiveCard(
  runtime: AgentRuntime,
  bridgeState: FeishuBridgeState,
  patchCard: PatchCardFn,
  conversation: Awaited<ReturnType<AgentRuntime["conversationFor"]>>,
  cardId: string,
  prompt: string,
  startedAt: number,
  subtitle?: string,
  streamLiveBody?: (messageId: string, markdown: string) => Promise<boolean>,
) {
    // The card's clock: seconds since the turn started, the same number /status would show.
    const age = (): string => `${Math.round((Date.now() - startedAt) / 1000)}s`;
    let phase: CardPhase = "live";
    let last: LiveSnapshot | undefined;
    let trail: Trail = { rounds: [], since: Date.now() };
    // A subtitle someone else is writing: queued, stalled. Empty means "show the working line".
    let status = "";
    // Stall warnings keep their hourglass but must re-read the live age on every paint.
    let stalledAfterMs: number | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let watcher: Awaited<ReturnType<typeof watchLive>> | undefined;
    let streamErrors = 0;
    // The first three failures are logged in full because each carries a different Feishu code; the
    // rest only raise the count. On 2026-12-11 that cap made an incident look like "3 rejected
    // patches" when it was 51 — the summary line at recovery is what keeps the number honest.
    let streamErrorSuppressed = 0;
    let quietTotal = 0;
    let finished = false;
    const tools = new Set<string>();

    // Which stage of a pipeline is running, if one is. The work happens in child conversations, so
    // the card asks the store — but not on every patch: a token-by-token stream would open a
    // connection per token.
    let stages: string[] = [];
    let progressTag: string | undefined;
    let progressBarText: string | undefined;
    let stagesAt = 0;
    let stagesLoading = false;
    // `bash` five times in a row is what a turn here actually looks like, and the live document
    // names the tool but not what it ran: the arguments are in the transcript, keyed by call id.
    // One lookup per call id, remembered for the turn — the card is painted far more often than
    // calls are made.
    const hints = new Map<string, string>();
    const hintFor = (live: LiveSnapshot): string | undefined => {
      const callIds = live.callIds ?? [];
      const missing = callIds.filter((id) => !hints.has(id));
      if (missing.length > 0) {
        let found: Record<string, string> = {};
        try {
          found = callHints(config.dbPath, idNumber(conversation.id), missing);
        } catch (error: unknown) {
          // A card that cannot read the arguments is still a card; it just says `bash`.
          logError("feishu", "could not read call hints for live card", error);
        }
        for (const id of missing) {
          // Remember the miss too: a call id whose arguments are not in the transcript yet must
          // not be looked up on every patch.
          hints.set(id, found[id] ?? "");
        }
      }
      // Only when the round is one call: two calls in a round are two commands, and putting the
      // first one's arguments next to both names would mislabel the second.
      if (callIds.length !== 1) return undefined;
      const hint = hints.get(callIds[0] as string) ?? "";
      return hint.length === 0 ? undefined : hint;
    };
    const refreshStages = (): void => {
      const now = Date.now();
      if (now - stagesAt < 2_000 || stagesLoading) return;
      stagesAt = now;
      stagesLoading = true;
      void collectStageProgress(config.dbPath, idNumber(conversation.id), startedAt, now, () => runtime.harness.snapshot(LedgerDoc, context)).then(
        (next) => { stages = next.lines; progressTag = next.progressTag; progressBarText = next.progressBar; stagesLoading = false; paint(); },
        () => { stagesLoading = false; },
      );
    };
    const body = (): string => {
      if (last !== undefined) return renderLive(last, trail, stages);
      return "处理中…";
    };
    // How far the turn got, in the header badge: "第 3 步 · 2m18s" beats a bare clock.
    const workingTag = (): string => {
      if (progressTag !== undefined) {
        return progressBarText !== undefined && progressBarText.length > 0
          ? `${progressBarText} ${progressTag} · ${age()}`
          : `${progressTag} · ${age()}`;
      }
      const { done, running } = stepCount(trail);
      if (running) return `第 ${done + 1} 步 · ${age()}`;
      if (done === 0) return age();
      return `${done} 步 · ${age()}`;
    };
    const visibleStatus = (): string =>
      status !== ""
        ? status
        : stalledAfterMs !== undefined
          ? `⏳ ${age()} · 超过 ${Math.round(stalledAfterMs / 60_000)} 分钟，点「停止」中断`
          : "";
    const liveHeader = (): CardHeader => {
      const shown = visibleStatus();
      return {
        ...WORKING_HEADER,
        ...(subtitle !== undefined && subtitle.length > 0 ? { subtitle } : {}),
        tags: [{ text: shown === "" ? workingTag() : shown.replace(/^[⏸️⏳]+\s*/u, ""), color: shown === "" ? "blue" : "orange" }],
      };
    };
    // Stopping used to mean finding the input box and typing /stop, on a phone, while the run kept
    // going. The card is where the progress lives, so the way to stop lives there too.
    const stopButtons = (): CardButton[] => [
      {
        label: "停止",
        value: { kind: "stop", conversationId: idNumber(conversation.id) },
        type: "danger",
        icon: { token: "stop_outlined" },
      },
    ];
    // CardKit streaming pushes only the mutable markdown element so it can run faster (~100ms),
    // while im/v1 full-card patches stay gated at 300ms to respect Feishu's 230020 rate limit.
    const PAINT_MIN_MS = 300;
    const STREAM_MIN_MS = 100;
    let paintedAt = 0;
    // Raised by a rejected patch (230020): the next paint waits out the window instead of feeding
    // the rate limiter that is already refusing us.
    let quietUntil = 0;
    let lastFrame = "";
    let pendingFrame: ReturnType<typeof setTimeout> | undefined;
    const onPatchSuccess = (): void => {
      if (streamErrorSuppressed === 0) return;
      log("feishu", "stream patch recovered", {
        failures: streamErrors,
        suppressed: streamErrorSuppressed,
        quietSeconds: Math.round(quietTotal / 1000),
      });
      streamErrorSuppressed = 0;
      quietTotal = 0;
    };
    const onPatchError = (error: unknown): void => {
      const backoff = patchBackoffMs(error);
      if (backoff > 0) {
        quietUntil = Date.now() + backoff;
        quietTotal += backoff;
      }
      streamErrors += 1;
      if (streamErrors <= 3) logError("feishu", "stream patch failed", error);
      else streamErrorSuppressed += 1;
    };
    const flushFrame = (): void => {
      pendingFrame = undefined;
      if (phase !== "live") return;
      refreshStages();
      const text = body();
      const shown = visibleStatus();
      const badge = shown === "" ? workingTag() : shown;
      const frame = `${text}\u0000${badge}`;
      // Nothing new: the 20s tick and a commit that changed no visible word do not need a round trip.
      if (frame === lastFrame) return;
      lastFrame = frame;
      paintedAt = Date.now();
      const liveExtras = prompt.trim().length > 0 ? { prompt } : undefined;
      const fallbackPatch = () =>
        void patchCard(cardId, text, "", stopButtons(), liveHeader(), undefined, false, liveExtras).then(
          onPatchSuccess,
          onPatchError,
        );
      if (streamLiveBody !== undefined && bridgeState.getStreamingCard(cardId) !== undefined && bridgeState.cardkitAvailable()) {
        void streamLiveBody(cardId, text).then((streamed) => {
          if (streamed) onPatchSuccess();
          else fallbackPatch();
        }, fallbackPatch);
        return;
      }
      fallbackPatch();
    };
    const paint = (): void => {
      if (phase !== "live") return;
      const minInterval =
        streamLiveBody !== undefined && bridgeState.getStreamingCard(cardId) !== undefined && bridgeState.cardkitAvailable()
          ? STREAM_MIN_MS
          : PAINT_MIN_MS;
      const wait = Math.max(minInterval - (Date.now() - paintedAt), quietUntil - Date.now());
      if (wait <= 0) {
        flushFrame();
        return;
      }
      if (pendingFrame === undefined) {
        pendingFrame = setTimeout(flushFrame, wait);
        pendingFrame.unref?.();
      }
    };

    const controls = {
      setStatus(text: string): void {
        status = text;
        paint();
      },
      clearStatus(): void {
        status = "";
        stalledAfterMs = undefined;
        paint();
      },
    };
    const conversationIdNum = idNumber(conversation.id);

    return {
      /** Open the tap: steps land as they happen, and the clock ticks even when nothing does. */
      async start(): Promise<void> {
        bridgeState.setActiveLiveCard(conversationIdNum, { cardId, at: Date.now(), ...controls });
        watcher = await watchLive(conversation, (live) => {
          if (phase !== "live") return;
          last = live;
          trail = advance(trail, live, Date.now(), hintFor(live));
          for (const tool of live.tools) tools.add(tool);
          paint();
        });
        // A silent model or a long tool round writes no commits, so tick the card ourselves; the
        // body is re-rendered from the last snapshot because the running step's clock lives there.
        timer = setInterval(paint, 20_000);
      },
      /** Say something instead of the working line — queued, stalled — until it is cleared. */
      setStatus: controls.setStatus,
      clearStatus: controls.clearStatus,
      /** Warn once if the run looks stuck, without cutting it. */
      stall(afterMs: number): void {
        watchdog = setTimeout(() => {
          stalledAfterMs = afterMs;
          paint();
        }, afterMs);
      },
      tools,
      /** The run settled: freeze the card so nothing rewrites it under the answer. */
      async finish(): Promise<void> {
        if (finished) return;
        finished = true;
        phase = "delivering";
        bridgeState.clearActiveLiveCard(conversationIdNum, cardId);
        if (timer !== undefined) clearInterval(timer);
        if (watchdog !== undefined) clearTimeout(watchdog);
        if (pendingFrame !== undefined) clearTimeout(pendingFrame);
        await watcher?.stop();
      },
    };
  }
