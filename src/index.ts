import { tool, type Plugin } from "@opencode-ai/plugin"
import type {
  AgentPartInput,
  FilePartInput,
  Part,
  SubtaskPartInput,
  TextPartInput,
} from "@opencode-ai/sdk"
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from "fs"
import { resolve, join } from "path"

type ModelRef = { providerID: string; modelID: string }

type PromptPart = TextPartInput | FilePartInput | AgentPartInput | SubtaskPartInput

type QueuedMessage = {
  sessionID: string
  agent?: string
  model?: ModelRef
  system?: string
  tools?: Record<string, boolean>
  parts: PromptPart[]
  preview: string
  status: "queued" | "sending" | "sent"
  filePath?: string
  lineIndex?: number
}

type LoopState = { lastText: string; count: number }

type QueueMode = "immediate" | "hold"

type Env = {
  OPENCODE_MESSAGE_QUEUE_MODE?: string
  OPENCODE_MESSAGE_QUEUE_TOAST_DURATION_MS?: string
  OPENCODE_MESSAGE_QUEUE_EMPTY_TOAST_DURATION_MS?: string
  OPENCODE_MESSAGE_QUEUE_INTERVAL_MS?: string
}

const ENV: Env = typeof process === "undefined" ? {} : (process.env as Env)

const DEFAULT_MODE: QueueMode =
  (ENV.OPENCODE_MESSAGE_QUEUE_MODE ?? "immediate").toLowerCase() === "hold" ? "hold" : "immediate"
const QUEUED_TEXT_PREFIX = "Queued (will send after current run)"
const TOAST_MAX_PREVIEWS = 3
const TOAST_DURATION_MS = (() => {
  const raw = ENV.OPENCODE_MESSAGE_QUEUE_TOAST_DURATION_MS
  if (!raw) return 86_400_000
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? parsed : 86_400_000
})()
const EMPTY_TOAST_DURATION_MS = (() => {
  const raw = ENV.OPENCODE_MESSAGE_QUEUE_EMPTY_TOAST_DURATION_MS
  if (!raw) return 4_000
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? parsed : 4_000
})()
const DEFAULT_INTERVAL_MS = (() => {
  const raw = ENV.OPENCODE_MESSAGE_QUEUE_INTERVAL_MS
  if (!raw) return 0
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
})()
const INTERNAL_METADATA_KEY = "__open_queue_internal"

function toPromptPart(part: Part): PromptPart | null {
  switch (part.type) {
    case "text":
      return { type: "text", text: part.text }
    case "file":
      return {
        type: "file",
        url: part.url,
        mime: part.mime,
        filename: part.filename,
        source: part.source,
      }
    case "agent":
      return {
        type: "agent",
        name: part.name,
        source: part.source,
      }
    case "subtask":
      return {
        type: "subtask",
        prompt: part.prompt,
        description: part.description,
        agent: part.agent,
      }
    default:
      return null
  }
}

function makePlaceholder(parts: Part[], count: number) {
  const template = parts.find((part) => part.type === "text") ?? parts[0]
  if (!template) return null

  return {
    id: template.id,
    sessionID: template.sessionID,
    messageID: template.messageID,
    type: "text",
    text: `${QUEUED_TEXT_PREFIX}; ${count} pending`,
    synthetic: true,
    ignored: true,
  } satisfies Part
}

function truncatePreview(text: string) {
  const trimmed = text.replace(/\s+/g, " ").trim()
  if (trimmed.length <= 28) return trimmed
  return `${trimmed.slice(0, 25)}...`
}

function buildPreview(item: QueuedMessage) {
  return truncatePreview(item.preview)
}

function extractPreview(parts: PromptPart[]) {
  const text = parts.find((part) => part.type === "text")
  if (text && "text" in text) {
    return truncatePreview(text.text)
  }
  if (parts.some((part) => part.type === "file")) return "[file]"
  if (parts.some((part) => part.type === "agent")) return "[agent]"
  if (parts.some((part) => part.type === "subtask")) return "[subtask]"
  return "[message]"
}

function getPendingCount(queue: QueuedMessage[]) {
  return queue.filter((item) => item.status !== "sent").length
}

function buildToastMessage(queue: QueuedMessage[]) {
  const pendingCount = getPendingCount(queue)
  const previewCount = Math.min(queue.length, TOAST_MAX_PREVIEWS)
  const previews = queue.slice(0, previewCount).map((item, index) => {
    const text = buildPreview(item)
    if (item.status === "sent") return ` ${index + 1}. [x] ~~${text}~~`
    if (item.status === "sending") return ` ${index + 1}. [>] ${text}`
    return ` ${index + 1}. [ ] ${text}`
  })
  const current = queue.find((item) => item.status === "sending")?.preview
  const currentLine = current ? `Current: ${truncatePreview(current)}\n` : ""
  const more = queue.length > previewCount ? `\n +${queue.length - previewCount} more` : ""
  const header = `Message Queue (${pendingCount} pending)`
  const rule = "-".repeat(header.length)
  const body = previews.length ? previews.join("\n") : " (empty)"
  return `${header}\n${rule}\n${currentLine}${body}${more}\nUse /queue status to check details`
}

function buildEmptyToastMessage() {
  return "Queue empty. All queued messages sent."
}

function isInternalMessage(parts: Part[]) {
  return parts.some(
    (part) => part.type === "text" && Boolean(part.metadata?.[INTERNAL_METADATA_KEY]),
  )
}

function markInternalParts(parts: PromptPart[]) {
  let hasText = false
  const marked = parts.map((part) => {
    if (part.type !== "text") return part
    hasText = true
    const existing = part.metadata ?? {}
    return {
      ...part,
      metadata: { ...existing, [INTERNAL_METADATA_KEY]: true },
    }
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

const CHECKLIST_PATTERN = /^(\s*[-*+])\s+\[([ xX]?)\]\s*(.*)$/
const INDENT_PATTERN = /^(\s+)/

type ParsedTask = { lineIndex: number; indent: string; text: string; done: boolean; endLineIndex: number }

function parseChecklistFile(filePath: string): { tasks: ParsedTask[]; lines: string[] } {
  const absolutePath = resolve(filePath)
  const content = readFileSync(absolutePath, "utf-8")
  const lines = content.split("\n")
  const tasks: ParsedTask[] = []

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(CHECKLIST_PATTERN)
    if (match) {
      const indent = match[1]
      const baseIndent = indent.length
      const textParts = [match[3].trim()]
      let endLineIndex = i

      for (let j = i + 1; j < lines.length; j++) {
        const nextLine = lines[j]
        if (!nextLine.trim()) break
        const nextIndent = nextLine.match(INDENT_PATTERN)?.[1]?.length ?? 0
        if (nextIndent <= baseIndent) break
        const nextChecklist = nextLine.match(CHECKLIST_PATTERN)
        if (nextChecklist) break
        textParts.push(nextLine.trim())
        endLineIndex = j
      }

      tasks.push({
        lineIndex: i,
        indent,
        text: textParts.join("\n"),
        done: match[2]?.toLowerCase() === "x",
        endLineIndex,
      })
    }
  }

  return { tasks, lines }
}

function markTaskComplete(filePath: string, lineIndex: number) {
  const absolutePath = resolve(filePath)
  const content = readFileSync(absolutePath, "utf-8")
  const lines = content.split("\n")
  const line = lines[lineIndex]
  if (!line) return

  const updated = line.replace(/^(\s*[-*+])\s+\[\s*\]/, "$1 [x]")
  if (updated !== line) {
    lines[lineIndex] = updated
    writeFileSync(absolutePath, lines.join("\n"), "utf-8")
  }
}

function markTaskFailed(filePath: string, lineIndex: number) {
  const absolutePath = resolve(filePath)
  const content = readFileSync(absolutePath, "utf-8")
  const lines = content.split("\n")
  const line = lines[lineIndex]
  if (!line) return

  const updated = line.replace(/^(\s*[-*+])\s+\[\s*\]/, "$1 [!]")
  if (updated !== line) {
    lines[lineIndex] = updated
    writeFileSync(absolutePath, lines.join("\n"), "utf-8")
  }
}

function resolveHashFile(hashPath: string): string {
  const filename = hashPath.slice(1)
  const cwd = process.cwd()

  const searchPaths = [
    join(cwd, filename),
    join(cwd, "examples", filename),
    join(cwd, "docs", filename),
    join(cwd, "tasks", filename),
  ]

  for (const searchPath of searchPaths) {
    if (existsSync(searchPath)) return searchPath
  }

  const searchInDir = (dir: string): string | null => {
    if (!existsSync(dir)) return null
    const entries = readdirSync(dir)
    for (const entry of entries) {
      const fullPath = join(dir, entry)
      const stat = statSync(fullPath)
      if (stat.isDirectory() && !entry.startsWith(".") && !entry.startsWith("node_modules")) {
        const found = searchInDir(fullPath)
        if (found) return found
      }
      if (stat.isFile() && entry === filename) return fullPath
    }
    return null
  }

  const found = searchInDir(cwd)
  if (!found) throw new Error(`File "${filename}" not found in workspace`)
  return found
}

export const MessageQueuePlugin: Plugin = async ({ client }) => {
  let currentMode: QueueMode = DEFAULT_MODE
  let intervalMs = DEFAULT_INTERVAL_MS
  const busyBySession = new Map<string, boolean>()
  const queueBySession = new Map<string, QueuedMessage[]>()
  const draining = new Set<string>()
  const awaitingBusy = new Set<string>()
  const lastQueueCommandBySession = new Map<string, { messageID: string }>()
  const loopStates = new Map<string, LoopState>()
  const loopDetectedSessions = new Set<string>()

  function getQueue(sessionID: string) {
    const existing = queueBySession.get(sessionID)
    if (existing) return existing
    const next: QueuedMessage[] = []
    queueBySession.set(sessionID, next)
    return next
  }

  function enqueue(sessionID: string, item: QueuedMessage) {
    const queue = getQueue(sessionID)
    queue.push(item)
  }

  async function showQueueToast(sessionID: string, options?: { forceEmpty?: boolean }) {
    const queue = queueBySession.get(sessionID) ?? []
    const pending = getPendingCount(queue)
    const shouldForceEmpty = options?.forceEmpty === true

    if (queue.length === 0 && !shouldForceEmpty) return

    const isEmpty = pending === 0
    const variant = isEmpty ? "success" : "info"
    const duration = isEmpty ? EMPTY_TOAST_DURATION_MS : TOAST_DURATION_MS
    const message = isEmpty ? buildEmptyToastMessage() : buildToastMessage(queue)

    await client.tui.showToast({
      body: {
        title: "Message Queue",
        message,
        variant,
        duration,
      },
    })
  }

  async function drain(sessionID: string) {
    if (draining.has(sessionID)) return

    const queue = queueBySession.get(sessionID) ?? []
    if (queue.length === 0) return

    const next = queue.find((item) => item.status === "queued")
    if (!next) {
      queueBySession.set(sessionID, [])
      try {
        await showQueueToast(sessionID, { forceEmpty: true })
      } catch {
        // TUI may not be active (e.g., API-only usage).
      }
      return
    }

    draining.add(sessionID)
    try {
      next.status = "sending"
      loopStates.set(sessionID, { lastText: "", count: 0 })
      loopDetectedSessions.delete(sessionID)
      try {
        await showQueueToast(sessionID)
      } catch {
        // TUI may not be active (e.g., API-only usage).
      }

      try {
        awaitingBusy.add(sessionID)
        await client.session.prompt({
          path: { id: sessionID },
          body: {
            agent: next.agent,
            model: next.model,
            system: next.system,
            tools: next.tools,
            parts: markInternalParts(next.parts),
          },
        })
        next.status = "sent"

        if (loopDetectedSessions.has(sessionID)) {
          loopDetectedSessions.delete(sessionID)
          if (next.filePath && next.lineIndex !== undefined) {
            markTaskFailed(next.filePath, next.lineIndex)
          }
          try {
            await client.tui.showToast({
              body: { title: "Queue", message: "Loop detected, task marked as abnormal", variant: "warning", duration: 5000 },
            })
          } catch {}
        } else if (next.filePath && next.lineIndex !== undefined) {
          markTaskComplete(next.filePath, next.lineIndex)
        }
      } catch (error) {
        next.status = "queued"
        throw error
      }

      try {
        await showQueueToast(sessionID)
      } catch {
        // TUI may not be active (e.g., API-only usage).
      }
    } finally {
      draining.delete(sessionID)
    }
  }

  return {
    tool: {
      queue: tool({
        description:
          "Message queue control. Actions: 'hold' (queue messages), 'immediate' (send now), 'status' (show state), 'file' (parse checklist file). 'file' action REQUIRES 'path' argument. Returns count of parsed/queued tasks.",
        args: {
          action: tool.schema
            .enum(["hold", "immediate", "status", "file", "interval"])
            .optional()
            .describe("Action: hold, immediate, status, file, or interval"),
          path: tool.schema
            .string()
            .optional()
            .describe("REQUIRED for 'file' action: absolute path or #filename.md"),
          minutes: tool.schema
            .number()
            .optional()
            .describe("REQUIRED for 'interval' action: minutes between tasks (0 to disable)"),
        },
        async execute({ action, path, minutes }, ctx) {
          const nextAction = action ?? "status"
          const queue = queueBySession.get(ctx.sessionID) ?? []
          const queueSize = getPendingCount(queue)
          const busy = busyBySession.get(ctx.sessionID) ?? false

          if (nextAction === "status") {
            const intervalMin = Math.round(intervalMs / 60_000)
            return `Mode: ${currentMode}\nQueued messages: ${queueSize}\nSession busy: ${busy}\nTask interval: ${intervalMin} min`
          }

          if (nextAction === "interval") {
            if (minutes === undefined || minutes < 0) return "Error: minutes is required and must be >= 0. Usage: /queue interval 10"
            intervalMs = Math.round(minutes * 60_000)
            return `Task interval set to: ${minutes} min`
          }

          if (nextAction === "file") {
            if (!path) return "Error: file path is required. Usage: /queue file <path> or /queue file #filename.md"
            try {
              const resolvedPath = path.startsWith("#") ? resolveHashFile(path) : resolve(path)
              const { tasks, lines } = parseChecklistFile(resolvedPath)
              const pendingTasks = tasks.filter((t) => !t.done)
              if (pendingTasks.length === 0) return "All tasks in file are already completed."

              for (const task of pendingTasks) {
                const parts: PromptPart[] = [{ type: "text", text: task.text }]
                enqueue(ctx.sessionID, {
                  sessionID: ctx.sessionID,
                  agent: ctx.agent,
                  model: undefined,
                  system: undefined,
                  tools: undefined,
                  parts,
                  preview: task.text,
                  status: "queued",
                  filePath: resolvedPath,
                  lineIndex: task.lineIndex,
                })
              }

              const isBusy = busyBySession.get(ctx.sessionID) ?? false
              const isDraining = draining.has(ctx.sessionID)
              if (!isBusy && !isDraining) {
                await drain(ctx.sessionID)
              }
              return `Parsed ${tasks.length} tasks, queued ${pendingTasks.length} pending tasks.\nUse /queue status to check details.`
            } catch (error) {
              return `Error reading file: ${error instanceof Error ? error.message : String(error)}`
            }
          }

          if (nextAction === "immediate") {
            const lastCommand = lastQueueCommandBySession.get(ctx.sessionID)
            const fromCommand = lastCommand?.messageID === ctx.messageID
            if (!fromCommand) {
              return [
                "Ignoring automatic queue release. Use /queue immediate to switch modes.",
                `Mode: ${currentMode}`,
                `Queued messages: ${queueSize}`,
                `Session busy: ${busy}`,
              ].join("\n")
            }
            lastQueueCommandBySession.delete(ctx.sessionID)
          }

          currentMode = nextAction
          if (nextAction === "immediate") {
            await drain(ctx.sessionID)
          }
          return `Message queue mode set to: ${currentMode}`
        },
      }),
    },

    event: async ({ event }) => {
      if (event.type === "command.executed") {
        const { name, sessionID, messageID } = event.properties
        if (name === "queue") {
          lastQueueCommandBySession.set(sessionID, { messageID })
        }
        return
      }

      if (event.type === "session.status") {
        const { sessionID, status } = event.properties
        const busy = status.type !== "idle"
        busyBySession.set(sessionID, busy)
        const queue = queueBySession.get(sessionID) ?? []
        const hasPending = getPendingCount(queue) > 0
        if (!busy && (currentMode === "hold" || hasPending)) {
          if (intervalMs > 0 && hasPending) {
            await new Promise((resolve) => setTimeout(resolve, intervalMs))
          }
          await drain(sessionID)
        }
        return
      }

      if (event.type === "session.idle") {
        const { sessionID } = event.properties
        busyBySession.set(sessionID, false)
        const queue = queueBySession.get(sessionID) ?? []
        const hasPending = getPendingCount(queue) > 0
        if (currentMode === "hold" || hasPending) {
          if (intervalMs > 0 && hasPending) {
            await new Promise((resolve) => setTimeout(resolve, intervalMs))
          }
          await drain(sessionID)
        }
      }
    },

    "chat.message": async (input, output) => {
      if ((output.message.role as string) === "assistant" && !isInternalMessage(output.parts)) {
        const text = output.parts.find(p => p.type === "text")?.text?.trim() ?? ""
        const state = loopStates.get(input.sessionID) ?? { lastText: "", count: 0 }
        
        if (text === state.lastText && text !== "") {
          state.count++
          if (state.count >= 10) {
            loopDetectedSessions.add(input.sessionID)
            state.count = 0
          }
        } else {
          state.count = 1
          state.lastText = text
        }
        loopStates.set(input.sessionID, state)
      }

      if (currentMode !== "hold") return
      if (isInternalMessage(output.parts)) return

      const existingQueue = queueBySession.get(input.sessionID)
      const pendingCount = existingQueue ? getPendingCount(existingQueue) : 0
      const busy = busyBySession.get(input.sessionID) ?? false
      const shouldQueue = busy || draining.has(input.sessionID) || awaitingBusy.has(input.sessionID) || pendingCount > 0
      if (!shouldQueue) return

      const originalParts = [...output.parts]
      const queuedParts = originalParts.map(toPromptPart).filter((part): part is PromptPart => part !== null)
      const preview = extractPreview(queuedParts)

      enqueue(input.sessionID, {
        sessionID: input.sessionID,
        agent: input.agent ?? output.message.agent,
        model: input.model ?? output.message.model,
        system: output.message.system,
        tools: output.message.tools,
        parts: queuedParts,
        preview,
        status: "queued",
      })

      const queueSize = getPendingCount(queueBySession.get(input.sessionID) ?? [])
      const placeholder = makePlaceholder(originalParts, queueSize)
      if (placeholder) {
        output.parts.length = 0
        output.parts.push(placeholder)
      }

      try {
        await showQueueToast(input.sessionID)
      } catch {
        // TUI may not be active (e.g., API-only usage).
      }
    },
  }
}
