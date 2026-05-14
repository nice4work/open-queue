import type { Plugin } from "@opencode-ai/plugin"
import { DEFAULT_MODE, DEFAULT_INTERVAL_MS, TOAST_DURATION_MS, EMPTY_TOAST_DURATION_MS } from "./config.js"
import { createQueueManager } from "./core/queue-manager.js"
import { createEventHandler } from "./hooks/events.js"
import { createChatHandler } from "./hooks/chat.js"
import { createToolHandler } from "./hooks/tool.js"

/**
 * OpenCode Message Queue Plugin
 *
 * Intercepts user messages while model is busy, queues them in order,
 * and sends sequentially when session becomes idle.
 *
 * Architecture:
 * - config.ts: Environment variables and constants
 * - types.ts: Shared type definitions
 * - utils/: Pure utility functions (parts, preview, checklist)
 * - core/: Queue state manager and drain logic
 * - hooks/: Plugin hook handlers (events, chat, tool)
 */
export const MessageQueuePlugin: Plugin = async ({ client, directory }) => {
  /** Initialize queue manager with configuration */
  const deps = createQueueManager(
    client,
    directory,
    DEFAULT_MODE,
    DEFAULT_INTERVAL_MS,
    TOAST_DURATION_MS,
    EMPTY_TOAST_DURATION_MS,
  )

  /** Create hook handlers with queue manager dependencies */
  const handleEvent = createEventHandler(deps)
  const handleChat = createChatHandler(deps)
  const queueTool = createToolHandler(deps)

  return {
    tool: { queue: queueTool },
    event: handleEvent,
    "chat.message": handleChat,
  }
}
