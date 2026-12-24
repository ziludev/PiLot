/**
 * Model health: what the picker is allowed to say about a model.
 *
 * The rule borrowed from PiBot (`packages/models/src/store/providers/model-health.ts`): bounded
 * recent evidence, never a guess. A model wears a warning only when a request to *that* model —
 * provider and id together — was actually recorded as failing. Being absent from `/v1/models` is
 * evidence of nothing: magpie lists models whose backend is switched off, and that list is what
 * made 2026-12-08's picker look healthy while the first turn 404'd.
 *
 * Every entry carries its own time, so a stale failure stops being a warning once it ages out
 * instead of needing someone to clear it.
 */
import { defineDoc, type Harness } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";

export type ModelOutcome = {
  provider: string;
  modelId: string;
  ok: boolean;
  /** When the request ran, ms since epoch. */
  at: number;
  /** How long it took, ms. */
  ms: number;
  /** The gateway's own words when it refused, trimmed; never a stack trace. */
  error?: string;
  /** "probe" = the switch check, "turn" = a real run. */
  source: "probe" | "turn";
};

export const ModelHealth = defineDoc<{ outcomes: ModelOutcome[] }>({
  kind: "app.model-health",
  version: 1,
  scope: "session",
  initial: () => ({ outcomes: [] }),
  checkpointWhen: () => false,
});

/** A week of evidence is plenty to explain a warning; older rows are history nobody reads. */
const MAX_AGE_MS = 7 * 24 * 3_600_000;
const MAX_OUTCOMES = 200;
/** The window a warning is allowed to speak for. */
export const WARNING_WINDOW_MS = 24 * 3_600_000;

export function healthKey(provider: string, modelId: string): string {
  return `${provider}/${modelId}`;
}

/** Appends one request's outcome. Never throws its way out of a send path: the caller catches. */
export async function recordModelOutcome(
  harness: Harness,
  context: Context,
  outcome: ModelOutcome,
): Promise<void> {
  await harness.commit(async (tx) => {
    const doc = await tx.doc(ModelHealth);
    const cutoff = outcome.at - MAX_AGE_MS;
    const kept = doc.outcomes.filter((entry) => entry.at >= cutoff);
    kept.push(outcome);
    doc.outcomes = kept.slice(-MAX_OUTCOMES);
  }, context);
}

export type ModelVerdict = { ok: boolean; at: number; error?: string };

/**
 * Latest outcome per model inside the window. Latest wins on purpose: a model that failed at nine
 * and answered at ten is working, and the picker should not keep an old grudge.
 */
export async function modelVerdicts(
  harness: Harness,
  context: Context,
  options: { now?: number; windowMs?: number } = {},
): Promise<Map<string, ModelVerdict>> {
  const doc = await harness.snapshot(ModelHealth, context).catch(() => undefined);
  const now = options.now ?? Date.now();
  const windowMs = options.windowMs ?? WARNING_WINDOW_MS;
  const verdicts = new Map<string, ModelVerdict>();
  for (const entry of doc?.outcomes ?? []) {
    if (now - entry.at > windowMs) continue;
    const key = healthKey(entry.provider, entry.modelId);
    const previous = verdicts.get(key);
    if (previous !== undefined && previous.at >= entry.at) continue;
    verdicts.set(key, entry.ok ? { ok: true, at: entry.at } : { ok: false, at: entry.at, error: entry.error });
  }
  return verdicts;
}
