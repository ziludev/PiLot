import { defineDoc } from "@earendil-works/pi-durable";

export type Project = {
  id: string;
  name: string;
  /** Absolute path of the git repo (the main checkout). */
  path: string;
  /** The built-in sandbox cannot be removed. */
  builtin?: boolean;
  createdAt: number;
};

/**
 * A project is a git repository the agent may work in; each chat inside it gets its
 * own worktree and branch. Same model ThinkRail uses (project → workspace → chats),
 * minus the IDE around it.
 */
export const ProjectsDoc = defineDoc<{ projects: Project[] }>({
  kind: "app.projects",
  version: 1,
  scope: "session",
  initial: () => ({ projects: [] }),
  checkpointWhen: () => false,
});

/** conversationId -> projectId, so a chat remembers which repo it belongs to. */
export const ConversationProjectDoc = defineDoc<{
  byConversation: Record<string, string>;
  /** Branch this chat compares against and merges into; defaults to the project's HEAD. */
  baseByConversation?: Record<string, string>;
  /** Branch the worktree was created from; a different base means extra commits show up. */
  originByConversation?: Record<string, string>;
  /**
   * The branch this chat works on, when a person named it. Empty means the derived
   * `agent/conv-<id>`: a named branch is how one requirement spans several projects,
   * because every project's worktree then checks out the same name.
   */
  branchByConversation?: Record<string, string>;
}>({
  kind: "app.conversation-project",
  version: 1,
  scope: "session",
  initial: () => ({ byConversation: {}, baseByConversation: {}, originByConversation: {}, branchByConversation: {} }),
  checkpointWhen: () => false,
});
