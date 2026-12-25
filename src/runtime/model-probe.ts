/**
 * Model probe: ask the model itself, once, before trusting it.
 *
 * `/v1/models` is a catalogue, not a promise. Magpie happily lists a model whose backend is
 * switched off upstream, and the failure only surfaces on the first real turn — 2026-12-08 the
 * default model was switched to a listed-but-refused id and every new chat started with
 * `model_error`. One blocking completion, one token, is enough to tell a serving model from a
 * listed one, and the gateway's refusal text ("DeepSeek is switched off") is the explanation the
 * person who pressed the button needs.
 *
 * Only the local gateway is probed: it fronts every backend, so one request speaks for all of
 * them. A direct provider would spend real money and needs its own credentials, which is why those
 * are left to the catalogue until there is a reason to do otherwise.
 */
import { config } from "../config.ts";
import { log, logError } from "../log.ts";

export type ModelProbeResult = {
  ok: boolean;
  /** How long the request took, ms. */
  ms: number;
  /** The gateway's words when it refused, trimmed to one line's worth. */
  error?: string;
  /** True when nothing was asked — a provider this file has no endpoint for. */
  skipped?: boolean;
};

/** Long enough for a cold backend, short enough that a picker does not look hung. */
const TIMEOUT_MS = 10_000;
/** A refusal body is a sentence; anything longer is noise in a card. */
const MAX_ERROR = 300;
const PROMPT = "reply with ok";

type Fetch = typeof fetch;

/**
 * One blocking chat completion: `max_tokens: 1`, no stream. Thinking is switched off explicitly —
 * with it on, a reasoning model spends the whole allowance thinking and takes half a minute to say
 * nothing, which would make a switch feel broken rather than checked.
 */
export async function probeModel(
  input: { provider: string; modelId: string },
  options: { fetch?: Fetch; timeoutMs?: number; now?: () => number } = {},
): Promise<ModelProbeResult> {
  const clock = options.now ?? Date.now;
  const started = clock();
  if (input.provider !== "magpie") return { ok: true, skipped: true, ms: 0 };
  const fetcher = options.fetch ?? fetch;
  const url = `${config.magpie.baseUrl.replace(/\/$/, "")}/chat/completions`;
  try {
    const response = await fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.magpie.apiKey}` },
      body: JSON.stringify({
        model: input.modelId,
        messages: [{ role: "user", content: PROMPT }],
        max_tokens: 1,
        stream: false,
        thinking: { type: "disabled" },
      }),
      signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
    });
    const ms = clock() - started;
    if (response.ok) return { ok: true, ms };
    const body = (
      await response.text().catch((error: unknown) => {
        logError("models", "could not read probe response body", error);
        return "";
      })
    ).trim();
    const detail = body.length > 0 ? body.slice(0, MAX_ERROR) : response.statusText;
    log("models", "probe refused", { provider: input.provider, modelId: input.modelId, status: response.status });
    return { ok: false, ms, error: `${response.status} ${detail}`.trim() };
  } catch (error) {
    const ms = clock() - started;
    const reason = (error as Error)?.message ?? String(error);
    log("models", "probe failed", { provider: input.provider, modelId: input.modelId, reason });
    return { ok: false, ms, error: reason.slice(0, MAX_ERROR) };
  }
}
