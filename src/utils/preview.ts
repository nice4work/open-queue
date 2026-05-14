import type { PromptPart, QueuedMessage } from "../types.js"
import { TOAST_MAX_PREVIEWS } from "../config.js"

/** Max characters for preview before truncation */
const MAX_PREVIEW_LENGTH = 28
const TRUNCATE_SUFFIX = "..."

/**
 * Truncate text to fit preview length, preserving word boundaries
 */
export function truncatePreview(text: string): string {
  const trimmed = text.replace(/\s+/g, " ").trim()
  if (trimmed.length <= MAX_PREVIEW_LENGTH) return trimmed
  return `${trimmed.slice(0, MAX_PREVIEW_LENGTH - TRUNCATE_SUFFIX.length)}${TRUNCATE_SUFFIX}`
}

/**
 * Extract short preview text from prompt parts
 * Prioritizes text content, falls back to type indicators
 */
export function extractPreview(parts: PromptPart[]): string {
  const text = parts.find((part) => part.type === "text")
  if (text && "text" in text) return truncatePreview(text.text)
  if (parts.some((part) => part.type === "file")) return "[file]"
  if (parts.some((part) => part.type === "agent")) return "[agent]"
  if (parts.some((part) => part.type === "subtask")) return "[subtask]"
  return "[message]"
}

/**
 * Count messages not yet sent (queued or sending)
 */
export function getPendingCount(queue: QueuedMessage[]): number {
  return queue.filter((item) => item.status !== "sent").length
}

/**
 * Build toast notification for active queue state
 * Shows pending count, status indicators, and previews
 */
export function buildToastMessage(queue: QueuedMessage[]): string {
  const pendingCount = getPendingCount(queue)
  const previewCount = Math.min(queue.length, TOAST_MAX_PREVIEWS)
  const previews = queue.slice(0, previewCount).map((item, index) => {
    const text = truncatePreview(item.preview)
    const statusIcon = item.status === "sent" ? "[x]" : item.status === "sending" ? "[>]" : "[ ]"
    const decoration = item.status === "sent" ? `~~${text}~~` : text
    return ` ${index + 1}. ${statusIcon} ${decoration}`
  })

  const current = queue.find((item) => item.status === "sending")?.preview
  const currentLine = current ? `Current: ${truncatePreview(current)}\n` : ""
  const more = queue.length > previewCount ? `\n +${queue.length - previewCount} more` : ""
  const header = `Message Queue (${pendingCount} pending)`
  const rule = "-".repeat(header.length)
  const body = previews.length ? previews.join("\n") : " (empty)"

  return `${header}\n${rule}\n${currentLine}${body}${more}\nUse /queue status to check details`
}

/**
 * Build toast notification for empty queue (success state)
 */
export function buildEmptyToastMessage(): string {
  return "Queue empty. All queued messages sent."
}
