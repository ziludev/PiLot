import type { Harness } from "@earendil-works/pi-durable";
import type { Models } from "@earendil-works/pi-ai/models";
import type { Context } from "@earendil-works/chord/context";
import { agentName, cleanName, IdentityDoc } from "../core/identity.ts";
import { completeWithAuxFallback } from "./models.ts";
import { log, logError } from "../log.ts";

const PROMPT =
  "给你自己起一个名字：两个汉字或一个简短英文单词，好叫、专业、不装可爱，" +
  "不要带引号、句号或解释。只回答名字本身。";

/** Picks and stores a name the first time; a no-op afterwards, and never fatal. */
export async function chooseName(harness: Harness, models: Models, context: Context): Promise<string | undefined> {
  const existing = await agentName(harness, context);
  if (existing !== undefined) return existing;
  const answer = await completeWithAuxFallback(models, {
    systemPrompt: PROMPT,
    messages: [{ role: "user", content: "你叫什么名字？", timestamp: Date.now() }],
  }).catch((error: unknown) => {
    logError("identity", "could not pick a name", error);
    return undefined;
  });
  if (answer === undefined) return undefined;
  const name = cleanName(
    (answer.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join(""),
  );
  if (name.length === 0) return undefined;
  await harness.commit(async (tx) => {
    const doc = await tx.doc(IdentityDoc);
    doc.name = name;
    doc.chosenAt = Date.now();
  }, context);
  log("identity", "named itself", { name });
  return name;
}
