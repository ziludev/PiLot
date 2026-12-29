import { defineDoc, type Harness } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";

/**
 * The name the agent chose for itself, kept so it survives restarts and every prompt can use it.
 *
 * A bot that answers to the app name in the Feishu console ("alex's agent") reads like a product,
 * not a colleague; the agent picks a short name once, and `personal.ts` tells it "你叫 X".
 */
export const IdentityDoc = defineDoc<{ name?: string; chosenAt?: number }>({
  kind: "app.identity",
  version: 1,
  scope: "session",
  initial: () => ({}),
  checkpointWhen: () => false,
});

/** A model answers in sentences; a name is one short token without punctuation. */
export function cleanName(raw: string): string {
  const line = (raw.trim().split(/\r?\n/)[0] ?? "").trim();
  const cut = line.split(/[。，、；：！？,.;:!?\s]+/)[0] ?? "";
  // A model often opens with the sentence, not the name.
  const name = cut
    .replace(/^["'“”「」『』*#\-]+|["'“”「」『』*#。.!！]+$/g, "")
    .replace(/^(?:我叫|我的名字是|名字是|叫我|i am|i'm|call me|my name is)\s*/i, "")
    .trim();
  return name.length === 0 || name.length > 16 ? "" : name;
}

export async function agentName(harness: Harness, context: Context): Promise<string | undefined> {
  const doc = await harness.snapshot(IdentityDoc, context).catch((error: unknown) => {
    console.error("[identity] could not snapshot identity", error);
    return undefined;
  });
  return doc?.name !== undefined && doc.name.length > 0 ? doc.name : undefined;
}
