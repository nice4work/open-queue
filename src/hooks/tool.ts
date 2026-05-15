import { tool, type ToolDefinition } from "@opencode-ai/plugin"
import { resolve } from "path"
import type { QueueManagerDeps, PromptPart, QueuedMessage } from "../types.js"
import { parseChecklistFile, resolveHashFile } from "../utils/checklist.js"

/** Tool command arguments */
type QueueArgs = {
  action?: "hold" | "immediate" | "status" | "file" | "interval" | "skip"
  path?: string
  minutes?: number
}

/** Command execution context */
type QueueContext = {
  sessionID: string
  messageID: string
  agent?: string
}

/**
 * Create queue tool handler for /queue command execution
 * Supports: hold, immediate, status, file, interval actions
 */
export function createToolHandler(deps: QueueManagerDeps): ToolDefinition {
  return tool({
    description:
      "Message queue control. Actions: 'hold' (queue messages), 'immediate' (send now), 'status' (show state), 'file' (parse checklist file), 'skip' (skip current task). 'file' action REQUIRES 'path' argument. Returns count of parsed/queued tasks.",
    args: {
      action: tool.schema
        .enum(["hold", "immediate", "status", "file", "interval", "skip"])
        .optional()
        .describe("Action: hold, immediate, status, file, interval, or skip"),
      path: tool.schema
        .string()
        .optional()
        .describe("REQUIRED for 'file' action: absolute path or #filename.md"),
      minutes: tool.schema
        .number()
        .optional()
        .describe("REQUIRED for 'interval' action: minutes between tasks (0 to disable)"),
    },
    async execute(args: QueueArgs, ctx: QueueContext): Promise<string> {
      const { action = "status", path, minutes } = args
      const queueSize = deps.getPendingCount(ctx.sessionID)
      const busy = deps.isBusy(ctx.sessionID)

      /** Show current queue status */
      if (action === "status") {
        const intervalMin = Math.round(deps.getInterval() / 60_000)
        return `Mode: ${deps.getMode()}\nQueued messages: ${queueSize}\nSession busy: ${busy}\nTask interval: ${intervalMin} min`
      }

      /** Set interval between queued tasks */
      if (action === "interval") {
        if (minutes === undefined || minutes < 0) {
          return "Error: minutes is required and must be >= 0. Usage: /queue interval 10"
        }
        deps.setInterval(Math.round(minutes * 60_000))
        return `Task interval set to: ${minutes} min`
      }

      /** Parse checklist file and queue pending tasks */
      if (action === "file") {
        if (!path) {
          return "Error: file path is required. Usage: /queue file <path> or /queue file #filename.md"
        }
        try {
          const resolvedPath = path.startsWith("#") ? resolveHashFile(path, deps.projectRoot) : resolve(path)
          const { tasks } = parseChecklistFile(resolvedPath)
          const pendingTasks = tasks.filter((t) => !t.done)

          if (pendingTasks.length === 0) {
            return "All tasks in file are already completed."
          }

          /** Enqueue each pending task */
          for (const task of pendingTasks) {
            const parts: PromptPart[] = [{ type: "text", text: task.text }]
            deps.enqueue(ctx.sessionID, {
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

          /** Start draining if session is idle */
          if (!deps.isBusy(ctx.sessionID) && !deps.isDraining(ctx.sessionID)) {
            await deps.drain(ctx.sessionID)
          }

          return `Parsed ${tasks.length} tasks, queued ${pendingTasks.length} pending tasks.\nUse /queue status to check details.`
        } catch (error) {
          return `Error reading file: ${error instanceof Error ? error.message : String(error)}`
        }
      }

      /** Skip current task and move to next */
      if (action === "skip") {
        await deps.skip(ctx.sessionID)
        return `Skipped current task, processing next in queue.`
      }

      /** Switch to immediate mode (only via /queue command) */
      if (action === "immediate") {
        const lastCommand = deps.getLastCommand(ctx.sessionID)
        const fromCommand = lastCommand?.messageID === ctx.messageID

        if (!fromCommand) {
          return [
            "Ignoring automatic queue release. Use /queue immediate to switch modes.",
            `Mode: ${deps.getMode()}`,
            `Queued messages: ${queueSize}`,
            `Session busy: ${busy}`,
          ].join("\n")
        }

        deps.clearLastCommand(ctx.sessionID)
      }

      /** Update mode and drain if switching to immediate */
      deps.setMode(action as "immediate" | "hold")
      if (action === "immediate") {
        await deps.drain(ctx.sessionID)
      }

      return `Message queue mode set to: ${deps.getMode()}`
    },
  })
}
