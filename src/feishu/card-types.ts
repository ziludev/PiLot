import type { JsonObject } from "@earendil-works/pi-durable";

export type CardButton = { label: string; value: JsonObject; type?: "primary" | "danger" | "default"; disabled?: boolean };

export type CardColor =
  | "neutral"
  | "blue"
  | "turquoise"
  | "lime"
  | "orange"
  | "violet"
  | "indigo"
  | "wathet"
  | "green"
  | "yellow"
  | "red"
  | "purple"
  | "carmine";

export type CardHeaderTag = { text: string; color?: CardColor };
export type CardHeaderIcon = { token: string; color?: CardColor };
export type CardHeader = {
  template: "green" | "orange" | "grey" | "red" | "blue";
  title: string;
  subtitle?: string;
  icon?: CardHeaderIcon;
  tags?: CardHeaderTag[];
};

export type CardTint = "green-50" | "orange-50" | "red-50" | "blue-50" | "grey-50";
export type CardExtras = {
  /** Wraps short, table-free bodies in a tinted container matching the card status. */
  callout?: CardTint;
  /** Triggering user message excerpt rendered as a multi-line quote at the top of the card body. */
  prompt?: string;
  /**
   * An optional note box above the buttons. Feishu only collects text in a form, and a button in a
   * form submits it, so the buttons move into the form when this is set.
   */
  memo?: { name: string; placeholder: string; maxLength: number };
  /**
   * A text box with its own submit button, kept outside the option buttons' way (an ask_clarify card
   * is answered by typing as well as by tapping). Feishu drops a form button's `value`, so the
   * submit kind rides in the button's `name` (`<submitKind>_0`).
   */
  freeInput?: { name: string; placeholder: string; maxLength: number; submitLabel: string; submitKind: string };
};
