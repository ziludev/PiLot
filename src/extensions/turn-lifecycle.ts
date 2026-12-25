import { defineExtension } from "@earendil-works/pi-durable";
export { onTurnFinally, onTurnStart, turnEnded, turnStarted, type TurnHook } from "../core/turn-lifecycle.ts";

export const turnLifecycleExtension = defineExtension({
  name: "turn-lifecycle",
  hooks: [],
});
