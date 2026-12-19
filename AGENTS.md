# AGENTS.md — PiLot (pi-durable-agent)

Personal agent on Pi Durable, reachable from Feishu and a local desktop bridge. Node 22, TypeScript run directly (`node src/main.ts`, no build step), tests via `node --test`.

## Commands

- `bash scripts/check.sh` — the gate: `npx tsc --noEmit` + `npm test` (baseline: 882 tests, 0 failures; must stay 0 fail).
- `npm test` / single file: `node --test tests/<name>.test.ts`
- `go test ./...` inside `scripts/agentctl` when touching the Go CLI (`npm run test:agentctl`).
- Restart after changing `src/` so the running process picks it up: `./scripts/agentctl restart-later` (waits for the current turn to finish; never `launchctl kickstart -k` mid-turn).

## Layout

- `src/extensions.ts` is the single catalog (boot order, file → extension). A new extension goes there; `harness.ts` must not `registry.install()` anything itself (`tests/extensions.test.ts` asserts both).
- `src/harness.ts` wires runtime services (projects, worktrees, conversation cwd) and exposes them on `AgentRuntime` in `src/runtime-types.ts`.
- `src/feishu/` Feishu bridge and cards; `src/server/` local HTTP bridge; `src/git/` worktrees and git helpers; `src/toolbox/` Go toolbox client/tools.
- Prompt sections (`section(...)`) render before every request: keep them stable byte-for-byte between turns (prompt cache), no clocks or per-turn counters.
- Durable state lives under `.data/` (db, snapshots, checkpoints); `workspace/` is the default working directory; never commit either.

## Rules

- No new dependencies without a reason; prefer node built-ins.
- Do not delete or weaken existing tests. New behavior gets a test (pure helpers exported for direct testing).
- Commit messages in English, conventional prefix (`fix:` / `feat:` / `refactor:`), body says why then what.
- Never `git add -A`; stage the files you touched.
- Don't touch `.env`, `.secrets/`, or `.data` contents.
- Changing a hook (`ToolTask` / `GenerationTask`) can deadlock a turn: bound retries and fail open when unsure.
- `docs/harness-usage.md` records which pi-durable features are used and which were deliberately skipped; update it when that decision changes.
