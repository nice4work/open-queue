import type { Part, TextPartInput } from "@opencode-ai/sdk"
import type { PromptPart } from "../types.js"
import { INTERNAL_METADATA_KEY } from "../config.js"

/**
 * Convert SDK Part to queueable PromptPart
 * Filters out unsupported part types
 */
export function toPromptPart(part: Part): PromptPart | null {
  switch (part.type) {
    case "text":
      return { type: "text", text: part.text }
    case "file":
      return { type: "file", url: part.url, mime: part.mime, filename: part.filename, source: part.source }
    case "agent":
      return { type: "agent", name: part.name, source: part.source }
    case "subtask":
      return { type: "subtask", prompt: part.prompt, description: part.description, agent: part.agent }
    default:
      return null
  }
}

/**
 * Create placeholder part for queued message display in UI
 * Returns null if no template part available
 */
export function makePlaceholder(parts: Part[], count: number, prefix: string): Part | null {
  const template = parts.find((part) => part.type === "text") ?? parts[0]
  if (!template) return null

  return {
    id: template.id,
    sessionID: template.sessionID,
    messageID: template.messageID,
    type: "text",
    text: `${prefix}; ${count} pending`,
    synthetic: true,
    ignored: true,
  } satisfies Part
}

/**
 * Check if parts contain internal plugin metadata marker
 * Used to skip processing of plugin-generated messages
 */
export function isInternalMessage(parts: Part[]): boolean {
  return parts.some((part) => part.type === "text" && Boolean(part.metadata?.[INTERNAL_METADATA_KEY]))
}

/**
 * Mark prompt parts with internal metadata to identify them as plugin-managed
 * Adds marker part if no text parts exist
 */
export function markInternalParts(parts: PromptPart[]): PromptPart[] {
  let hasText = false
  const marked = parts.map((part) => {
    if (part.type !== "text") return part
    hasText = true
    return { ...part, metadata: { ...part.metadata, [INTERNAL_METADATA_KEY]: true } }
  })

  if (hasText) return marked

  const markerPart: TextPartInput = {
    type: "text",
    text: "",
    synthetic: true,
    ignored: true,
    metadata: { [INTERNAL_METADATA_KEY]: true },
  }
  return [markerPart, ...marked]
}
