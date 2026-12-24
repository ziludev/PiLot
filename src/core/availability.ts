/**
 * What happens while the model is not answering.
 *
 * The harness retries a failed generation a few times with seconds of backoff and then ends the
 * run: right for a blip, wrong for the two failures that actually cost whole turns — a provider
 * that says "come back in five minutes" and an outage that lasts longer than the turn. Both end
 * here as a lost answer nobody explained.
 *
 * So the wait is named by the provider when it names one, doubles from two seconds to five minutes
 * when it does not, and keeps going for up to a day; a request that may already have cost money is
 * given three tries, because repeating it is how a stuck turn turns into a bill. What the person
 * sees is one line saying which of five things went wrong, not a silence.
 */

export const MINUTE = 60_000;

/** The longest single wait: a provider that needs longer than this is asked again anyway. */
export const MAX_GAP_MS = 5 * MINUTE;

/** The first wait; it doubles at each try, so 2, 4, 8 … 256 seconds, then MAX_GAP_MS. */
export const FIRST_GAP_MS = 2_000;

/** Waiting longer than a minute is no longer a blip: say so in the chat, once. */
export const NOTICE_MS = MINUTE;

/** Past this the turn is over; the person deserves an answer about what happened instead. */
export const GIVE_UP_MS = 24 * 60 * MINUTE;

/** A request that ran this long may already have been billed, whether or not it answered. */
export const COSTLY_MS = MINUTE;

/** How many such requests one turn may repeat before it stops rather than risk the bill. */
export const COSTLY_TRIES = 3;

/** Tries before giving up on a cheap request: eight waits sum to about sixteen minutes. */
export const RETRY_TRIES = 8;

/** The five things a person can be told, in the words they need. */
export type Cause = "quota" | "overloaded" | "network" | "timeout" | "other";

/**
 * Order matters: a 429 whose body mentions the monthly quota is a quota problem, not a throttle,
 * because waiting ten seconds will not bring the quota back.
 */
const CAUSES: ReadonlyArray<readonly [Cause, RegExp]> = [
  [
    "quota",
    /insufficient[_-]?quota|quota|out of budget|available balance|billing|credit|usage limit|subscription_sharing|余额|额度/i,
  ],
  [
    "overloaded",
    /overloaded|at capacity|high demand|server_busy|servers are currently busy|rate.?limit|too many requests|\b(?:429|500|502|503|504|520|524|525)\b|admission ceiling|拥挤|过载/i,
  ],
  [
    "network",
    /ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|network|socket|connection|fetch failed|getaddrinfo|upstream|断网|连接/i,
  ],
  ["timeout", /timed? ?out|timeout|超时/i],
];

/** Which of the five this failure is. Never throws: an unreadable error is just `other`. */
export function causeOf(text: string): Cause {
  for (const [cause, pattern] of CAUSES) if (pattern.test(text)) return cause;
  return "other";
}

/**
 * The wait a failed response names, if it names one: `retry-after-ms`, `retry-after` in seconds or
 * as an HTTP date, and the two wordings providers use in the body ("retry after 30s", "reset in 2m").
 * `undefined` means the provider named nothing and the doubling schedule decides.
 */
export function namedWait(text: string, now: number = Date.now()): number | undefined {
  const ms = /retry-after-ms["'\s:]+(\d+)/i.exec(text);
  if (ms !== null) return Math.max(0, Number.parseInt(ms[1] as string, 10));

  const seconds = /retry-after["'\s:]+(\d+)(?![\d.])/i.exec(text);
  if (seconds !== null) return Math.max(0, Number.parseInt(seconds[1] as string, 10) * 1_000);

  const date = /retry-after["'\s:]+([A-Z][a-z]{2}, [^"'\n]+)/i.exec(text);
  if (date !== null) {
    const at = Date.parse((date[1] as string).trim());
    if (!Number.isNaN(at)) return Math.max(0, at - now);
  }

  const wordy = /(?:retry|try) again in (\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hours?)?/i.exec(text);
  if (wordy !== null) return duration(Number.parseFloat(wordy[1] as string), wordy[2]);

  const reset = /reset(?:s)? in (\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hours?)?/i.exec(text);
  if (reset !== null) return duration(Number.parseFloat(reset[1] as string), reset[2]);
  return undefined;
}

function duration(value: number, unit: string | undefined): number {
  const one = unit ?? "s";
  if (/^ms|^milli/.test(one)) return value;
  if (/^h/.test(one)) return value * 60 * MINUTE;
  if (/^m/.test(one)) return value * MINUTE;
  return value * 1_000;
}

/** The wait before try number `tryNumber` (1 for the first retry): doubling, capped at MAX_GAP_MS. */
export function gapMs(tryNumber: number): number {
  const steps = Math.max(1, Math.min(tryNumber, 16));
  return Math.min(MAX_GAP_MS, FIRST_GAP_MS * 2 ** (steps - 1));
}

/** The harness retry policy this module argues for; `harness.ts` hands it to `Harness.open`. */
export function retryPolicy(): { maxRetries: number; baseDelayMs: number; maxAgentDelayMs: number } {
  return { maxRetries: RETRY_TRIES, baseDelayMs: FIRST_GAP_MS, maxAgentDelayMs: MAX_GAP_MS };
}

/** What one outage looks like from the outside: when it started, how many tries, how many may have been billed. */
export type Outage = {
  readonly since: number;
  readonly tries: number;
  readonly costly: number;
};

/**
 * Whether to wait again, and how long, or to stop the turn.
 *
 * A named wait wins over the schedule: a provider that said ten minutes is not asked again in two,
 * because that is how a throttle becomes a ban. A request that may have been billed is capped at
 * COSTLY_TRIES.
 */
export function decide(
  outage: Outage,
  named: number | undefined,
  now: number = Date.now(),
): { kind: "wait"; ms: number } | { kind: "giveUp"; why: "costly" | "tooLong" } {
  if (outage.costly >= COSTLY_TRIES) return { kind: "giveUp", why: "costly" };
  if (named !== undefined) return { kind: "wait", ms: Math.min(named, GIVE_UP_MS) };
  if (now - outage.since >= GIVE_UP_MS) return { kind: "giveUp", why: "tooLong" };
  return { kind: "wait", ms: gapMs(outage.tries + 1) };
}

const CAUSE_TEXT: Readonly<Record<Cause, string>> = {
  quota: "额度或余额不够了",
  overloaded: "服务端过载（被限流）",
  network: "网络断了",
  timeout: "等太久超时了",
  other: "服务端返回错误",
};

/** The phrase for one cause, for callers that report a failure after the fact. */
export function causeText(cause: Cause): string {
  return CAUSE_TEXT[cause];
}

/** The one line the chat gets while the turn waits. */
export function waitingLine(cause: Cause, waitedMs: number): string {
  const minutes = Math.max(1, Math.round(waitedMs / MINUTE));
  return `⏳ 模型暂时不回答：${CAUSE_TEXT[cause]}。这条消息没丢，已等 ${minutes} 分钟，还在重试。`;
}

/** What the next turn is told, so a gap in the conversation is not read as something it missed. */
export function backNote(cause: Cause, waitedMs: number, now: number = Date.now()): string {
  const minutes = Math.max(1, Math.round(waitedMs / MINUTE));
  const at = new Date(now).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
  return `（模型 ${minutes} 分钟前恢复：${at} 之前那 ${minutes} 分钟里 ${CAUSE_TEXT[cause]}，期间没人收到回复；这不是用户没说话。）`;
}
