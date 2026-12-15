/** Pure Feishu metadata helpers: gateway watch state and image MIME sniffing. */
/**
 * What the gateway poll should do next. Pure, because the interesting behaviour only shows up
 * after ten misses at thirty seconds each — five minutes of a silent bot — and a test should not
 * take five minutes.
 *
 * `alert` fires once on the way down and again every half hour; `recovered` fires exactly once,
 * on the first healthy answer after an alert.
 */
export function gatewayWatchStep(
  state: { misses: number; alertedAt: number },
  healthy: boolean,
  now: number,
  limits = { missesBeforeAlert: 10, alertAgainMs: 30 * 60_000 },
): { state: { misses: number; alertedAt: number }; act: "none" | "alert" | "recovered" } {
  if (healthy) {
    return { state: { misses: 0, alertedAt: 0 }, act: state.alertedAt !== 0 ? "recovered" : "none" };
  }
  const misses = state.misses + 1;
  const quiet = state.alertedAt !== 0 && now - state.alertedAt < limits.alertAgainMs;
  if (misses < limits.missesBeforeAlert || quiet) return { state: { misses, alertedAt: state.alertedAt }, act: "none" };
  return { state: { misses, alertedAt: now }, act: "alert" };
}


export function sniff(bytes: Buffer): string {
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50) return "image/png";
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes.length > 12 && bytes.subarray(8, 12).toString() === "WEBP") return "image/webp";
  if (bytes.length > 6 && bytes.subarray(0, 3).toString() === "GIF") return "image/gif";
  return "image/png";
}
