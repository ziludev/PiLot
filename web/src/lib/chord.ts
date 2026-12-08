import { applyImmutable, decoder, type Decoder } from "@earendil-works/chord/delta";

/**
 * Wraps `@earendil-works/chord/delta`'s wire decoder and immutable applier.
 * One decoder instance per WebSocket session handles `#` path-id interning.
 */
export class ChordSync<T> {
  #decoder: Decoder = decoder();
  #value: T | undefined;

  reset(value: T): T {
    this.#decoder = decoder();
    this.#value = value;
    return value;
  }

  applyWireOps(wireOps: readonly unknown[]): T | undefined {
    if (wireOps.length === 0) return this.#value;
    const ops = this.#decoder.decode(wireOps);
    this.#value = applyImmutable(this.#value, ops);
    return this.#value;
  }

  get current(): T | undefined {
    return this.#value;
  }
}
