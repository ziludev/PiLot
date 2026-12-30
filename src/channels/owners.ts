import { defineDoc, type Harness } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { ChannelKind } from "../core/surface-id.ts";

/** Durable per-channel owner surface: where approval prompts and boot notices are sent. */
export type ChannelOwnersDoc = { owners: Partial<Record<ChannelKind, string>> };

export const ChannelOwners = defineDoc<ChannelOwnersDoc>({
  kind: "app.channel-owners",
  version: 1,
  scope: "session",
  initial: () => ({ owners: {} }),
  checkpointWhen: () => false,
});

export async function getChannelOwnerSurface(
  harness: Harness,
  context: Context,
  kind: ChannelKind,
): Promise<string | undefined> {
  const doc = await harness.snapshot(ChannelOwners, context);
  return doc?.owners[kind];
}

export async function rememberChannelOwnerSurface(
  harness: Harness,
  context: Context,
  kind: ChannelKind,
  surfaceId: string,
): Promise<void> {
  await harness.commit(async (tx) => {
    const doc = await tx.doc(ChannelOwners);
    doc.owners[kind] = surfaceId;
  }, context);
}
