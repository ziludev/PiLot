import type { Api, CacheRetention, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";

type ModelWithCache = Model<Api> & {
  promptCache?: { long?: unknown };
  compat?: { supportsLongCacheRetention?: boolean };
};

/** True when the model definition declares a long prompt cache tier and does not opt out. */
export function supportsLongCache(model: Model<Api>): boolean {
  const m = model as ModelWithCache;
  if (m.compat?.supportsLongCacheRetention === false) return false;
  return m.promptCache?.long !== undefined;
}

/**
 * Picks `"long"` for interactive streaming turns on models that support a long
 * prompt cache tier, and `"short"` for one-off `complete()` calls (curators,
 * classifiers) or models without long-cache support, unless the caller already
 * chose a `cacheRetention`.
 */
export function resolveCacheRetention(
  model: Model<Api>,
  kind: "stream" | "complete",
  explicit?: CacheRetention,
): CacheRetention | undefined {
  if (explicit !== undefined) return explicit;
  if (kind === "complete") return "short";
  return supportsLongCache(model) ? "long" : "short";
}

/**
 * Wraps a `MutableModels` registry so every `streamSimple` and `complete` call
 * automatically receives the appropriate `cacheRetention` tier.
 */
export function withCacheRetention(models: MutableModels): MutableModels {
  return new Proxy(models, {
    get(target, prop, receiver) {
      if (prop === "streamSimple") {
        return (model: Model<Api>, context: Parameters<MutableModels["streamSimple"]>[1], options?: SimpleStreamOptions) => {
          const cacheRetention = resolveCacheRetention(model, "stream", options?.cacheRetention);
          return target.streamSimple(model, context, cacheRetention ? { ...options, cacheRetention } : options);
        };
      }
      if (prop === "complete") {
        return (model: Model<Api>, context: Parameters<MutableModels["complete"]>[1], options?: SimpleStreamOptions) => {
          const cacheRetention = resolveCacheRetention(model, "complete", options?.cacheRetention);
          return target.complete(model, context, cacheRetention ? { ...options, cacheRetention } : options);
        };
      }
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}
