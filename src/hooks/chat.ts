import type { Part } from "@opencode-ai/sdk"
import type { QueueManagerDeps, PromptPart, QueuedMessage } from "../types.js"
import { toPromptPart, isInternalMessage, makePlaceholder } from "../utils/parts.js"
import { extractPreview, getPendingCount } from "../utils/preview.js"
import { QUEUED_TEXT_PREFIX } from "../config.js"

/** Chat message hook input/output shape */
type ChatInput = {
  sessionID: string
  messageID?: string
  agent?: string
  model?: { providerID: string; modelID: string }
  variant?: string
}

type ChatOutput = {
  message: {
    role: string
    agent?: string
    model?: { providerID: string; modelID: string }
    system?: string
    tools?: Record<string, boolean>
  }
  parts: Part[]
}

/**
 * Create chat message handler for intercepting and queuing messages
 * In hold mode, replaces user messages with placeholder when session is busy
 */
export function createChatHandler(deps: QueueManagerDeps) {
  return async (input: ChatInput, output: ChatOutput) => {
    /** Track loop detection from assistant responses */
    if ((output.message.role as string) === "assistant" && !isInternalMessage(output.parts)) {
      const text = output.parts.find((p) => p.type === "text")?.text?.trim() ?? ""
      deps.trackLoop(input.sessionID, text)
    }

    /** Skip if not in hold mode or message is internal */
    if (deps.getMode() !== "hold") return
    if (isInternalMessage(output.parts)) return

    /** Determine if message should be queued */
    const pendingCount = deps.getPendingCount(input.sessionID)
    const shouldQueue =
      deps.isBusy(input.sessionID) ||
      deps.isDraining(input.sessionID) ||
      deps.isAwaitingBusy(input.sessionID) ||
      pendingCount > 0

    if (!shouldQueue) return

    /** Convert parts to queueable format and enqueue */
    const originalParts = [...output.parts]
    const queuedParts = originalParts.map(toPromptPart).filter((part): part is PromptPart => part !== null)
    const preview = extractPreview(queuedParts)

    deps.enqueue(input.sessionID, {
      sessionID: input.sessionID,
      agent: input.agent ?? output.message.agent,
      model: input.model ?? output.message.model,
      system: output.message.system,
      tools: output.message.tools,
      parts: queuedParts,
      preview,
      status: "queued",
    })

    /** Replace UI content with placeholder */
    const newQueueSize = deps.getPendingCount(input.sessionID)
    const placeholder = makePlaceholder(originalParts, newQueueSize, QUEUED_TEXT_PREFIX)
    if (placeholder) {
      output.parts.length = 0
      output.parts.push(placeholder)
    }

    /** Show toast notification (non-blocking) */
    try {
      await deps.showQueueToast(input.sessionID)
    } catch {
      // TUI may not be active
    }
  }
}
