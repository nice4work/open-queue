# AGENTS — open-queue

## What this is

OpenCode plugin (`@nice4work/open-queue`) that queues user messages while the model is busy, then sends them in order when the session becomes idle.

## Developer commands

```
npm run build        # tsc -p tsconfig.json → dist/
npm run typecheck    # tsc --noEmit
npm run clean        # rm -rf dist
npm test             # build + node --test test/queue.test.mjs
```

Tests use Node.js native test runner (`node:test`). No external test framework required.

## Architecture

- **Single entrypoint**: `src/index.ts` → exports `MessageQueuePlugin`
- **Plugin hooks**: `tool.queue`, `event`, `chat.message`
- **Install script**: `bin/install.js` — modifies user's `opencode.json` and copies `command/queue.md` to `.opencode/command/`
- **Slash command**: `command/queue.md` — defines `/queue hold|immediate|status`

## Key behavior

- **Queue mode** defaults to `immediate`. Set `OPENCODE_MESSAGE_QUEUE_MODE=hold` to start in hold mode.
- In `hold` mode, messages are intercepted via `chat.message` hook, replaced with a placeholder in the UI, and stored per-session in memory.
- Drain triggers on `session.status` (idle) or `session.idle` events.
- Switching to `immediate` via the tool **only works** if triggered by a `/queue` command (tracked via `command.executed` event). Automatic mode changes are blocked.
- Toast notifications use TUI API; calls are wrapped in try/catch because TUI may not be active in API-only usage.
- **`/queue file`** parses markdown checklist files (`- [ ] task` / `- [x] task`). Supports:
  - Regular paths: `/queue file path/to/tasks.md`
  - `#` syntax: `/queue file #tasks.md` (searches workspace root, examples/, docs/, tasks/, then recursively)
  - Multiline tasks: indented lines after `- [ ]` are merged into task content
  - Auto-marks completed tasks in original file after execution

## Conventions

- ESM only (`"type": "module"`, `verbatimModuleSyntax`)
- TypeScript strict mode, target ES2022
- No linter, no formatter configured
- No CI workflows
