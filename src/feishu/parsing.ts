import { type CardButton, type CardExtras, type CardHeader, type CardSelect } from "./card-types.ts";
import { GROUP_MEMO_INPUT } from "./card-builder.ts";
import { config } from "../config.ts";
import { log, logError } from "../log.ts";
import * as Lark from "@larksuiteoapi/node-sdk";
import type { ChatLevel } from "../core/access.ts";

export type IncomingMessage = {
  sender?: { sender_id?: { open_id?: string } };
  message?: {
    message_id?: string;
    chat_id?: string;
    chat_type?: string;
    message_type?: string;
    content?: string;
    /** Reply chain: `parent_id` is the answered message, `root_id` the chain start. */
    parent_id?: string;
    root_id?: string;
    /** 话题 groups give every message a thread id. */
    thread_id?: string;
    mentions?: Array<{ key?: string; name?: string; id?: { open_id?: string } }>;
  };
};

export type CardAction = {
  operator?: { open_id?: string };
  action?: {
    value?: Record<string, unknown>;
    /**
     * The pressed button's `name`. A submit inside a form is the only thing that comes back
     * reliably: `value` there is the form's fields, not the button's own value.
     */
    name?: string;
    /** Selected option value from a Card 2.0 `select_static` dropdown. */
    option?: string;
    /** What was typed into a form on the card; only form submits carry it. */
    form_value?: Record<string, unknown>;
  };
  context?: { open_message_id?: string; open_chat_id?: string };
};

/**
 * Whether a message came from this app — the bot's own answers included.
 *
 * Feishu reports a message we sent with `sender.id` set to the app id (`cli_...`) and the bot's
 * open_id in `open_bot_id`; a person arrives as `ou_...` with `sender_type: "user"`. Comparing `id`
 * with the bot's open_id is therefore never true, which quietly turned every quote of our answer in
 * a group into "not ours" and the turn into "you forgot to @ me".
 */
export function writtenByApp(
  sender: { id?: string; open_bot_id?: string; sender_type?: string } | undefined,
  appId: string,
  botOpenId: string | undefined,
): boolean {
  if (sender?.sender_type !== "app") return false;
  if (appId.length > 0 && sender.id === appId) return true;
  return botOpenId !== undefined && sender.open_bot_id === botOpenId;
}

export type PostElement = { tag?: string; text?: string; image_key?: string };
export type ParsedContent = { text: string; imageKeys: string[]; audioKey?: string };

/**
 * `/steer 内容`（或 `/插话 内容`）→ 内容；`""` = 只有命令没有内容；`undefined` = 不是插话命令。
 * 这个分界决定了「插进在跑的这轮」还是「当普通消息走」，所以单独拎出来测。
 */
export function parseSteer(command: string): string | undefined {
  const match = /^\/(?:steer|插话)(?:\s+([\s\S]+))?$/i.exec(command.trim());
  if (match === null) return undefined;
  return (match[1] ?? "").trim();
}

/** The bot's own open_id, learned at startup, so an @ of itself can be dropped entirely. */
let botOpenId: string | undefined;

export function getBotOpenId(): string | undefined {
  return botOpenId;
}
export function setBotOpenId(value: string | undefined): void {
  botOpenId = value;
}

/**
 * Feishu renders mentions as "@_user_1" tokens. Addressing the bot is not part of the
 * sentence — leaving "@" behind meant "/help" arrived as "@ /help", so no command ever
 * matched in a group. Mentions of other people keep a readable "@name". Pure, for tests.
 */
export function stripMentionsWith(
  text: string,
  mentions: ReadonlyArray<{ key?: string; name?: string; id?: { open_id?: string } }>,
  bot: string | undefined,
): string {
  let out = text;
  for (const mention of mentions) {
    if (mention.key === undefined) continue;
    const isBot = bot !== undefined && mention.id?.open_id === bot;
    out = out.split(mention.key).join(isBot ? "" : `@${mention.name ?? ""}`);
  }
  return out.trim();
}

export function stripMentions(message: NonNullable<IncomingMessage["message"]>, text: string): string {
  return stripMentionsWith(text, message.mentions ?? [], botOpenId);
}

/**
 * Feishu delivers a picture as `image`, but a picture with any text (or a screenshot
 * pasted on mobile) arrives as `post` rich text. Both must be read.
 */
export function parseContent(message: NonNullable<IncomingMessage["message"]>): ParsedContent {
  let body: unknown;
  try {
    body = JSON.parse(message.content ?? "{}");
  } catch (error: unknown) {
    logError("feishu", "could not parse inbound message JSON", error);
    return { text: "", imageKeys: [] };
  }

  if (message.message_type === "text") {
    const text = (body as { text?: string }).text ?? "";
    return { text: stripMentions(message, text), imageKeys: [] };
  }
  if (message.message_type === "image") {
    const key = (body as { image_key?: string }).image_key;
    return { text: "", imageKeys: key === undefined ? [] : [key] };
  }
  if (message.message_type === "audio") {
    const key = (body as { file_key?: string }).file_key;
    return { text: "", imageKeys: [], audioKey: key };
  }
  if (message.message_type === "post") {
    const rows = (body as { content?: PostElement[][] }).content ?? [];
    const lines: string[] = [];
    const imageKeys: string[] = [];
    for (const row of rows) {
      const parts: string[] = [];
      for (const element of row) {
        if (element.tag === "text" && typeof element.text === "string") parts.push(element.text);
        else if (element.tag === "a" && typeof element.text === "string") parts.push(element.text);
        else if (element.tag === "img" && typeof element.image_key === "string") imageKeys.push(element.image_key);
      }
      if (parts.length > 0) lines.push(parts.join(""));
    }
    return { text: stripMentions(message, lines.join("\n")), imageKeys };
  }
  return { text: "", imageKeys: [] };
}

/** `/model` forms: list, one id, `default <id>`, `thinking <level>`. */
export type ModelCommand =
  | { kind: "list" }
  | { kind: "set"; modelId: string }
  | { kind: "default"; modelId: string }
  | { kind: "thinking"; level: string };

export function parseModelCommand(raw: string): ModelCommand {
  const arg = raw.trim();
  if (arg.length === 0) return { kind: "list" };
  const [head, ...rest] = arg.split(/\s+/);
  const tail = rest.join(" ").trim();
  if (head === "default" && tail.length > 0) return { kind: "default", modelId: tail };
  if (head === "thinking" && tail.length > 0) return { kind: "thinking", level: tail };
  return { kind: "set", modelId: arg };
}

export type ModelCatalogEntry = {
  provider: string;
  id: string;
  thinkingLevels: string[];
};

/**
 * Resolves a model query against the full multi-provider catalog.
 * Accepts either `provider/modelId` (when `provider` matches a real catalog provider, since
 * magpie model ids themselves contain slashes like `auto/glm-5.3`) or a bare `modelId`,
 * preferring `currentProvider` when multiple providers expose the same id.
 */
export function resolveModelPick<T extends ModelCatalogEntry>(
  catalog: readonly T[],
  query: string,
  currentProvider?: string,
): T | undefined {
  const trimmed = query.trim();
  if (trimmed.length === 0) return undefined;
  const slash = trimmed.indexOf("/");
  if (slash > 0) {
    const maybeProvider = trimmed.slice(0, slash);
    const maybeId = trimmed.slice(slash + 1);
    const exact = catalog.find((entry) => entry.provider === maybeProvider && entry.id === maybeId);
    if (exact !== undefined) return exact;
  }
  const byId = catalog.filter((entry) => entry.id === trimmed);
  if (byId.length === 0) return undefined;
  if (currentProvider !== undefined) {
    const sameProvider = byId.find((entry) => entry.provider === currentProvider);
    if (sameProvider !== undefined) return sameProvider;
  }
  return byId[0];
}

/** Picks up to 5 card button choices for `/model`, preferring the conversation's provider. */
export function pickModelChoices<T extends ModelCatalogEntry>(
  catalog: readonly T[],
  currentProvider: string,
  currentModelId: string,
  defaultModelId?: string,
): T[] {
  const scoped = catalog.filter((entry) => entry.provider === currentProvider);
  const pool = scoped.length > 0 ? scoped : catalog;
  const isMagpieGroup = (entry: T): boolean => entry.provider === "magpie" && entry.id.startsWith("group/");
  const filtered = pool
    .filter((entry) => entry.provider !== "magpie" || !entry.id.startsWith("auto/"))
    .sort((a, b) => Number(isMagpieGroup(b)) - Number(isMagpieGroup(a)));
  const byId = new Map<string, T>();
  for (const entry of pool) {
    if (!byId.has(entry.id)) byId.set(entry.id, entry);
  }
  const picks: T[] = [];
  const seen = new Set<string>();
  const push = (entry: T | undefined): void => {
    if (entry === undefined) return;
    const key = `${entry.provider}/${entry.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    picks.push(entry);
  };
  push(byId.get(currentModelId));
  if (defaultModelId !== undefined && defaultModelId.length > 0) push(byId.get(defaultModelId));
  for (const entry of filtered) {
    if (picks.length >= 5) break;
    push(entry);
  }
  return picks.slice(0, 5);
}

/** Encodes `provider` and `modelId` into one Card 2.0 `select_static` option value. */
export function encodeModelOption(provider: string, modelId: string): string {
  return `${provider}::${modelId}`;
}

/** Decodes a Card 2.0 `select_static` model option value back into provider + modelId. */
export function decodeModelOption(raw: string): { provider: string; modelId: string } | undefined {
  const sep = raw.indexOf("::");
  if (sep <= 0 || sep + 2 >= raw.length) return undefined;
  return { provider: raw.slice(0, sep), modelId: raw.slice(sep + 2) };
}

/** Builds the `/model` picker card with both Card 2.0 `select_static` dropdown and legacy button list. */
export function buildModelCard(input: {
  catalog: readonly ModelCatalogEntry[];
  conversationId: number;
  provider: string;
  modelId: string;
  thinking: string;
  defaultModelId?: string;
}): { markdown: string; meta: string; buttons: CardButton[]; select: CardSelect; header: CardHeader } {
  const { catalog, conversationId, provider, modelId, thinking, defaultModelId } = input;
  // Five buttons fit a card; the rest is `/model <id>`.
  const picks = pickModelChoices(catalog, provider, modelId, defaultModelId);
  const lines = [
    `当前：\`${provider}/${modelId}\` · thinking **${thinking}**`,
    defaultModelId === undefined || defaultModelId.length === 0 ? "" : `默认：\`${defaultModelId}\`（新会话用它）`,
    "",
    "从下拉框选择即可切换本会话，或发 `/model <id>`、`/model thinking high`、`/model default <id>`",
  ].filter((line) => line.length > 0);
  const seen = new Set<string>();
  const dropdownModels: Array<{ provider: string; id: string }> = [];
  const pushOption = (entry: { provider: string; id: string }) => {
    const key = encodeModelOption(entry.provider, entry.id);
    if (seen.has(key) || dropdownModels.length >= 25) return;
    seen.add(key);
    dropdownModels.push(entry);
  };
  const currentInCatalog = catalog.find((entry) => entry.provider === provider && entry.id === modelId);
  pushOption(currentInCatalog ?? { provider, id: modelId });
  for (const entry of picks) pushOption(entry);
  for (const entry of catalog) pushOption(entry);
  const shortModel = modelId.includes("/") ? modelId.slice(modelId.lastIndexOf("/") + 1) : modelId;
  return {
    markdown: lines.join("\n"),
    meta: "🤖 模型",
    header: {
      template: "blue",
      title: "切换模型",
      subtitle: `${provider}/${modelId}`,
      icon: { token: "setting_outlined", color: "blue" },
      tags: [{ text: shortModel.slice(0, 18), color: "blue" }],
    },
    select: {
      name: "model_select",
      placeholder: "选择要切换的模型（下一轮生效）",
      initialOption: encodeModelOption(provider, modelId),
      options: dropdownModels.map((entry) => ({
        label: entry.provider === provider ? entry.id : `${entry.provider}/${entry.id}`,
        value: encodeModelOption(entry.provider, entry.id),
      })),
      value: { kind: "set-model", conversationId },
    },
    buttons: picks.map((entry) => ({
      // The gateway routes by prefix (auto/, sitin-deepseek/, sitin-glm/) and the same model
      // name exists under several of them, so the whole id goes on the button.
      label: entry.provider === provider ? entry.id : `${entry.provider}/${entry.id}`,
      value: { kind: "set-model", conversationId, provider: entry.provider, modelId: entry.id },
      type: entry.provider === provider && entry.id === modelId ? ("primary" as const) : ("default" as const),
    })),
  };
}

/** Terminal `/model` card after a button click: removes buttons so the choice is one-shot. */
export function settledModelCard(input: {
  provider: string;
  modelId: string;
  thinking: string;
  defaultModelId?: string;
}): { markdown: string; meta: string } {
  const { provider, modelId, thinking, defaultModelId } = input;
  const lines = [
    `✅ 已切到 \`${provider}/${modelId}\` · thinking **${thinking}**（下一轮生效）`,
    defaultModelId === undefined || defaultModelId.length === 0 ? "" : `默认：\`${defaultModelId}\`（新会话用它）`,
  ].filter((line) => line.length > 0);
  return {
    markdown: lines.join("\n"),
    meta: "🤖 模型 · 如需再换请发 /model",
  };
}

/**
 * What the finished card says about files: three names and a count. On a phone
 * this is the one fact the client would otherwise be opened for — "did it actually touch anything,
 * and what". A turn that only talked prints nothing at all.
 */
export function touchedLine(files: string[]): string {
  if (files.length === 0) return "";
  const shown = files.slice(0, 3).map((path) => `\`${path}\``).join(" · ");
  const rest = files.length - 3;
  return `📝 改了 ${files.length} 个文件：${shown}${rest > 0 ? ` …还有 ${rest} 个` : ""}`;
}

/** A quoted message, as the model needs it: who wrote it and what it said. */
export type Quoted = { who: string; text: string };

/**
 * Reading a quoted message costs an API round trip, and people quote the same message while
 * answering it. Five minutes is longer than any conversation turn.
 */
export const quotedCache = new Map<string, { at: number; value: Quoted | undefined }>();
export const QUOTED_TTL_MS = 5 * 60_000;
export const QUOTED_CACHE_MAX = 200;

/** The `title` of a merged-forward payload, when there is one. */
export function titleOf(content: string): string {
  try {
    const body = JSON.parse(content) as { title?: unknown };
    return typeof body.title === "string" ? body.title.trim().slice(0, 120) : "";
  } catch (error: unknown) {
    logError("feishu", "could not parse forward title JSON", error);
    return "";
  }
}

/** What Feishu hands back instead of a 2.0 card's body when one is read by its message id. */
export const CARD_PLACEHOLDER = "请升级至最新版本客户端";

/** Every `text`/`content` string inside a card JSON, in order — cards are deeply nested. */
export function cardText(content: string): string {
  const parts: string[] = [];
  const walk = (value: unknown, depth: number): void => {
    if (depth > 8 || parts.join(" ").length > 1_500) return;
    if (typeof value === "string") return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    if (typeof value !== "object" || value === null) return;
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === "string" && (key === "text" || key === "content" || key === "title")) {
        const trimmed = item.replace(/\s+/g, " ").trim();
        if (trimmed.length > 0 && !trimmed.includes(CARD_PLACEHOLDER)) parts.push(trimmed);
        continue;
      }
      walk(item, depth + 1);
    }
  };
  try {
    walk(JSON.parse(content), 0);
  } catch (error: unknown) {
    logError("feishu", "could not parse card JSON text", error);
    return "";
  }
  return parts.join(" ");
}

/** The text of a quoted message, whatever kind it was: the model can act on words, not ids. */
export function quoteText(
  msgType: string,
  content: string,
  mentions: ReadonlyArray<{ key?: string; name?: string; id?: { open_id?: string } }> = [],
): string {
  if (msgType === "image") return "（一张图片）";
  if (msgType === "audio") return "（一条语音）";
  if (msgType === "file" || msgType === "media") return "（一个文件）";
  if (msgType === "sticker") return "（一个表情）";
  // A merged chat record (会话记录) carries a title and nothing readable: the open API hands out the
  // container, not its messages. Say so with the title, so the answer asks for the few lines that
  // matter instead of guessing from a stale topic.
  if (msgType === "merge_forward") {
    const title = titleOf(content);
    return `（合并转发的聊天记录${title.length > 0 ? `：${title}` : ""}。内容是很多条消息的打包，接口读不到，需要对方把关键几行贴成文字）`;
  }
  if (msgType === "interactive") {
    const own = cardText(content);
    // A card read back by id comes home as a placeholder, not as what it says. Saying "no readable
    // text" is honest; pasting "请升级至最新版本客户端" into the model is a red herring.
    return own.length > 0 ? own.slice(0, 1_200) : "（一张卡片，里面没有可读的文字）";
  }
  const parsed = parseContent({ message_type: msgType, content, mentions } as never);
  const text = parsed.text.replace(/\s+/g, " ").trim();
  if (text.length > 0) return text.slice(0, 1_200);
  if (parsed.imageKeys.length > 0) return `（${parsed.imageKeys.length} 张图片）`;
  return "（没有可读的文字）";
}

/**
 * The message a reply is really pointing at, or "" when there is nothing worth reading.
 *
 * Feishu sets `parent_id` to the topic's root on every message posted inside a topic (44 of 46 in
 * the log here), which is not a quote: that text is already in the fork's history, and re-reading
 * it would paste the same paragraph in front of every turn. A quote is a parent that is not the
 * topic root, or any parent of a message outside a topic.
 */
export function quotedParentId(message: {
  parent_id?: string;
  root_id?: string;
  thread_id?: string;
  message_id?: string;
}): string {
  const parent = message.parent_id ?? "";
  if (parent.length === 0 || parent === message.message_id) return "";
  const inTopic = (message.thread_id ?? "").length > 0;
  if (inTopic && parent === (message.root_id ?? "")) return "";
  return parent;
}

/**
 * A topic's human messages, oldest first, as one block. Feishu delivers no event for a message that
 * does not mention the bot, and a topic has no per-message quote to lean on — parent_id there is
 * always the thread root — so without fetching the thread, everything said in it between our turns
 * is invisible to the model.
 */
export function threadDigest(
  items: ReadonlyArray<{
    message_id?: string;
    msg_type?: string;
    create_time?: string;
    body?: { content?: string };
    sender?: { sender_type?: string; sender_name?: string };
    /** The API hands these over with the open_id as a bare string; quoteText wants it one level down. */
    mentions?: Array<{ key?: string; name?: string; id?: string }>;
  }>,
  options: { current: string; max?: number },
): string {
  const lines: string[] = [];
  for (const item of items) {
    const id = item.message_id ?? "";
    if (id.length === 0 || id === options.current) continue;
    // Our own answers are already in the conversation, in full.
    if (item.sender?.sender_type === "app") continue;
    // Without the mentions the text keeps Feishu's "@_user_1" tokens, which name nobody.
    const mentions = (item.mentions ?? []).map((mention) => ({
      key: mention.key,
      name: mention.name,
      id: { open_id: mention.id },
    }));
    const text = quoteText(item.msg_type ?? "", item.body?.content ?? "", mentions)
      .replace(/\s+/g, " ")
      .trim();
    if (text.length === 0) continue;
    const who = (item.sender?.sender_name ?? "").trim();
    lines.push(`${who.length === 0 ? "某人" : who}: ${text.length > 300 ? `${text.slice(0, 300)}…` : text}`);
  }
  const shown = lines.slice(-(options.max ?? 20));
  if (shown.length === 0) return "";
  return `[话题里最近的 ${shown.length} 条发言]\n${shown.join("\n")}\n[话题结束]\n\n`;
}

/** The block the model sees in front of the reply, so "这个" has something to point at. */
export function quoteBlock(quoted: Quoted): string {
  return `[引用 · ${quoted.who} 的消息]\n${quoted.text}\n[引用结束]\n\n`;
}

/**
 * Only the owner may authorize a chat, authorize a person, or answer an approval.
 * An empty allowlist is a misconfiguration, so it trusts nobody: the bridge refuses to start
 * without one, and this stays safe if that check is ever bypassed.
 */
export function isOwnerOperator(openId: string, owners: readonly string[] = config.feishu.allowedSenderIds): boolean {
  return owners.length > 0 && openId.length > 0 && owners.includes(openId);
}

/** The gate in front of every inbound message; explicit for tests, config by default. */
export type Gate = {
  mentionsOnly: boolean;
};

/**
 * Every group turn carries who is speaking, in the message itself. A claim in the instructions
 * ("this turn is the owner") does not survive a transcript of earlier refusals: the model
 * answers "I cannot verify your identity". A bracketed speaker on each message is evidence it
 * can read, turn by turn.
 */
export function speakerTag(isOwner: boolean, senderId: string, name?: string): string {
  const owner = config.feishu.ownerName;
  if (isOwner) return `[${owner} 本人]`;
  return `[群成员 ${name !== undefined && name.length > 0 ? name : senderId.slice(0, 8)}]`;
}

/**
 * Display names by open_id, so a card says 「张三」 rather than 「ou_89cc89」. Needs the
 * contact:user.base:readonly scope: without it Feishu answers 200 with no `name` field, which is
 * why a missing name is cached as a miss instead of retried on every message.
 */
const NAME_TTL_MS = 24 * 60 * 60 * 1000;
const MISS_TTL_MS = 10 * 60 * 1000;
const NAME_CACHE_MAX = 1000;
export const senderNames = new Map<string, string>();
export const senderNamesMissing = new Set<string>();
const senderNamesAt = new Map<string, number>();
const senderNamesMissingAt = new Map<string, number>();

export function cachedSenderName(
  openId: string,
  now = Date.now(),
): { hit: true; name: string | undefined } | { hit: false } {
  const name = senderNames.get(openId);
  if (name !== undefined) {
    if (now - (senderNamesAt.get(openId) ?? 0) <= NAME_TTL_MS) return { hit: true, name };
    senderNames.delete(openId);
    senderNamesAt.delete(openId);
  }
  const missingAt = senderNamesMissingAt.get(openId);
  if (missingAt !== undefined) {
    if (now - missingAt <= MISS_TTL_MS) return { hit: true, name: undefined };
    senderNamesMissing.delete(openId);
    senderNamesMissingAt.delete(openId);
  }
  return { hit: false };
}

function rememberSenderName(openId: string, name: string): void {
  senderNames.set(openId, name);
  senderNamesAt.set(openId, Date.now());
  senderNamesMissing.delete(openId);
  senderNamesMissingAt.delete(openId);
  if (senderNames.size > NAME_CACHE_MAX) {
    const oldest = senderNames.keys().next().value;
    if (oldest !== undefined) {
      senderNames.delete(oldest);
      senderNamesAt.delete(oldest);
    }
  }
}

function rememberSenderMissing(openId: string): void {
  senderNamesMissing.add(openId);
  senderNamesMissingAt.set(openId, Date.now());
  if (senderNamesMissing.size > NAME_CACHE_MAX) {
    const oldest = senderNamesMissing.values().next().value;
    if (oldest !== undefined) {
      senderNamesMissing.delete(oldest);
      senderNamesMissingAt.delete(oldest);
    }
  }
}

/** The client the running bot uses; a name lookup must not build a second one per message. */
let sharedClient: { client: Lark.Client; appId: string; appSecret: string } | undefined;

export function setLarkClient(client: Lark.Client): void {
  sharedClient = { client, appId: config.feishu.appId, appSecret: config.feishu.appSecret };
}

export function larkClient(): Lark.Client {
  const { appId, appSecret } = config.feishu;
  if (sharedClient === undefined || sharedClient.appId !== appId || sharedClient.appSecret !== appSecret) {
    sharedClient = { client: new Lark.Client({ appId, appSecret }), appId, appSecret };
  }
  return sharedClient.client;
}

/** 「王志坤（`ou_…`）」 when the scope is there, backticked open_id alone when it is not. */
export function senderLabel(name: string | undefined, openId: string): string {
  return name === undefined || name.length === 0 ? `\`${openId}\`` : `${name}（\`${openId}\`）`;
}

/**
 * Where a card for the owner goes: their DM once its chat id is known, otherwise their open_id —
 * Feishu resolves that to the same conversation, so a question is never dropped for want of a chat
 * id (which is exactly the state on the bot's first day).
 */
export function ownerDmTarget(
  chatId: string | undefined,
  owners: readonly string[],
): { id: string; type: "chat_id" | "open_id" } | undefined {
  if (chatId !== undefined && chatId.length > 0) return { id: chatId, type: "chat_id" };
  const owner = owners[0];
  return owner === undefined || owner.length === 0 ? undefined : { id: owner, type: "open_id" };
}

/**
 * The card the owner gets when the bot is added to a group: the three facts a yes/no needs (which
 * group, who added it, how many people) and two buttons. Pure so the wording stays testable.
 */
export function botAddedCard(input: {
  chatId: string;
  name?: string;
  members?: number;
  inviter: string;
  ownerName: string;
}): { markdown: string; meta: string; buttons: CardButton[]; memo: NonNullable<CardExtras["memo"]> } {
  const markdown =
    `**我被拉进了一个新群**\n` +
    `- 群名：${input.name ?? "（读不到，可能不在群里了）"}\n` +
    `- 群号：\`${input.chatId}\`\n` +
    `- 拉我进群：${input.inviter}\n` +
    `- 成员：${input.members === undefined ? "未知" : `${input.members} 人`}\n` +
    `\n开通后群里所有人都能问我：查代码、查 test/prod 的库和日志；改文件、写库、看密钥仍然只有 ${input.ownerName} 能做。`;
  return {
    markdown,
    meta: "这个群还没开通",
    memo: GROUP_MEMO_INPUT,
    buttons: [
      { label: "开通这个群", value: { kind: "open-chat", chatId: input.chatId }, type: "primary" },
      { label: "忽略", value: { kind: "ignore" }, type: "default" },
    ],
  };
}

export async function senderName(openId: string): Promise<string | undefined> {
  if (openId.length === 0) return undefined;
  const cached = cachedSenderName(openId);
  if (cached.hit) return cached.name;
  let response: unknown;
  try {
    response = await larkClient()
      .request({ method: "GET", url: `/open-apis/contact/v3/users/${openId}`, params: { user_id_type: "open_id" } });
  } catch (error: unknown) {
    const status = (error as { response?: { status?: number } })?.response?.status;
    if (status === 400) {
      // Feishu answers 400 for an open_id it cannot read as a user (someone outside the tenant:
      // 32 requests for one group member). Cache it as a miss like a nameless 200, otherwise every
      // message from them retries the lookup and logs the whole axios error.
      rememberSenderMissing(openId);
      log("feishu", "sender has no readable name", { openId, status });
      return undefined;
    }
    // Network/API failures are transient: do not poison the negative cache.
    logError("feishu", "could not read a sender's name", error);
    return undefined;
  }
  const body = response as { code?: number; data?: { user?: { name?: string } } } | undefined;
  const code = body?.code;
  if (code !== undefined && code !== 0) {
    logError("feishu", "could not read a sender's name", { openId, code });
    return undefined;
  }
  const name = body?.data?.user?.name;
  if (name === undefined || name.length === 0) {
    rememberSenderMissing(openId);
    return undefined;
  }
  rememberSenderName(openId, name);
  return name;
}

/**
 * Is this group message addressed to us? A group talks to itself all day — "@郁斐凡 可以去掉" carries a
 * mention and still names nobody on this side, and answering it turned the bot into a chorus.
 */
export function mentionsUs(
  mentions: Array<{ id?: { open_id?: string } }> | undefined,
  botId: string | undefined = getBotOpenId(),
): boolean {
  if ((mentions ?? []).length === 0) return false;
  // Identity unknown (the bot info call failed): fall back to "somebody was mentioned", which is
  // what this gate did before — silence would be the worse failure of the two.
  if (botId === undefined) return true;
  return (mentions ?? []).some((mention) => mention.id?.open_id === botId);
}

/**
 * Is a message in a chat we were never opened in aimed at us? A p2p chat has exactly one other
 * side, so whatever arrives there is. A closed group talks among itself and to other bots all
 * day: "@千寻 这个接口为什么 403" carries a mention, names nobody on this side, and still put
 * a "有未授权的群在 @ bot" card in the owner's DM — a question we were never asked, reported as
 * if we had ignored it. Only a mention of our own bot is forwarded.
 */
export function addressedToUs(
  chatType: string | undefined,
  mentions: Array<{ id?: { open_id?: string } }> | undefined,
  botId: string | undefined = getBotOpenId(),
): boolean {
  if (chatType !== "group") return true;
  return mentionsUs(mentions, botId);
}

export function rejectionReason(
  event: IncomingMessage,
  parsedContent: ParsedContent,
  level: ChatLevel = "closed",
  isOwner = false,
  policy: Gate = config.feishu,
  botId: string | undefined = getBotOpenId(),
): string | undefined {
  const message = event.message;
  const content = parsedContent;
  const supported =
    message?.message_type === "text" ||
    message?.message_type === "image" ||
    message?.message_type === "post" ||
    message?.message_type === "audio";
  if (!supported) return `unsupported-message-type:${message?.message_type ?? "?"}`;
  if (content.text.length === 0 && content.imageKeys.length === 0 && content.audioKey === undefined) {
    return "empty-content";
  }
  // One level decides everything: closed answers nobody, owner only the owner, group everyone —
  // and a group's members get the same tool surface as the owner.
  if (level === "closed") return "chat-not-allowed";
  if (level === "owner" && !isOwner) return "owner-only";
  if (policy.mentionsOnly && message?.chat_type === "group" && !mentionsUs(message.mentions, botId)) {
    return "group-message-without-mention";
  }
  return undefined;
}

/**
 * Answers belong in a topic: an @ in a group is a person asking one question, and the
 * answer should not push the conversation aside for everyone else. A plain message in a
 * group (only possible once the app may read all group messages) still answers inline.
 * Feishu collapses thread replies behind "N 条回复", which is the trade-off the owner
 * asked for; "always"/"never" override the whole rule.
 */
export function wantsThread(
  message: NonNullable<IncomingMessage["message"]>,
  topicGroup = false,
): boolean {
  const mode = config.feishu.replyInThread;
  if (message.chat_type !== "group" || mode === "never") return false;
  if (mode === "always" || topicGroup) return true;
  const alreadyInThread = message.thread_id !== undefined && message.thread_id !== message.message_id;
  const addressed = (message.mentions ?? []).length > 0;
  return alreadyInThread || addressed;
}

