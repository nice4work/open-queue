import type { PluginInput } from "@opencode-ai/plugin"
import type { QueuedMessage, QueueMode, LoopState, QueueManagerDeps } from "../types.js"
import { markInternalParts } from "../utils/parts.js"
import { getPendingCount as countPending, buildToastMessage, buildEmptyToastMessage } from "../utils/preview.js"
import { markTaskComplete, markTaskFailed } from "../utils/checklist.js"

/**
 * Queue state manager - handles message queuing, draining, and loop detection
 * Provides dependency interface for hooks
 */
export function createQueueManager(
  client: PluginInput["client"],
  projectRoot: string,
  defaultMode: QueueMode,
  defaultIntervalMs: number,
  toastDurationMs: number,
  emptyToastDurationMs: number,
): QueueManagerDeps {
  let currentMode: QueueMode = defaultMode
  let intervalMs = defaultIntervalMs

  /** Track session busy state from events */
  const busyBySession = new Map<string, boolean>()

  /** Queue storage per session */
  const queueBySession = new Map<string, QueuedMessage[]>()

  /** Sessions currently being drained (one message at a time) */
  const draining = new Set<string>()

  /** Sessions waiting for busy confirmation after prompt sent */
  const awaitingBusy = new Set<string>()

  /** Track last /queue command to validate mode switches */
  const lastQueueCommandBySession = new Map<string, { messageID: string }>()

  /** Loop detection state per session */
  const loopStates = new Map<string, LoopState>()

  /** Sessions where loop was detected */
  const loopDetectedSessions = new Set<string>()

  /** Get or create queue for session */
  function getQueue(sessionID: string): QueuedMessage[] {
    let queue = queueBySession.get(sessionID)
    if (!queue) {
      queue = []
      queueBySession.set(sessionID, queue)
    }
    return queue
  }

  /** Add message to session queue */
  function enqueue(sessionID: string, item: QueuedMessage): void {
    getQueue(sessionID).push(item)
  }

  /**
   * Show toast notification for queue state
   * Wrapped in try/catch - TUI may not be active in API-only usage
   */
  async function showQueueToast(sessionID: string, options?: { forceEmpty?: boolean }): Promise<void> {
    const queue = queueBySession.get(sessionID) ?? []
    const pending = countPending(queue)
    const shouldForceEmpty = options?.forceEmpty === true

    if (queue.length === 0 && !shouldForceEmpty) return

    const isEmpty = pending === 0
    const variant = isEmpty ? "success" : "info"
    const duration = isEmpty ? emptyToastDurationMs : toastDurationMs
    const message = isEmpty ? buildEmptyToastMessage() : buildToastMessage(queue)

    await client.tui.showToast({
      body: { title: "Message Queue", message, variant, duration },
    })
  }

  /**
   * Send next queued message for session (one at a time)
   * Waits for session.idle event to send next message
   */
  async function drain(sessionID: string): Promise<void> {
    if (draining.has(sessionID)) return

    const queue = queueBySession.get(sessionID) ?? []
    if (queue.length === 0) return

    const next = queue.find((item) => item.status === "queued")
    if (!next) {
      queueBySession.set(sessionID, [])
      try {
        await showQueueToast(sessionID, { forceEmpty: true })
      } catch {
        // TUI may not be active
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
        // TUI may not be active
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

        // Handle loop detection result
        if (loopDetectedSessions.has(sessionID)) {
          loopDetectedSessions.delete(sessionID)
          if (next.filePath && next.lineIndex !== undefined) {
            markTaskFailed(next.filePath, next.lineIndex)
          }
          try {
            await client.tui.showToast({
              body: {
                title: "Queue",
                message: "Loop detected, task marked as abnormal",
                variant: "warning",
                duration: 5000,
              },
            })
          } catch {
            // TUI may not be active
          }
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
        // TUI may not be active
      }
    } finally {
      draining.delete(sessionID)
    }
  }

  /** Track assistant responses for loop detection */
  function trackLoop(sessionID: string, text: string): boolean {
    const state = loopStates.get(sessionID) ?? { lastText: "", count: 0 }

    if (text === state.lastText && text !== "") {
      state.count++
      if (state.count >= 10) {
        loopDetectedSessions.add(sessionID)
        state.count = 0
      }
    } else {
      state.count = 1
      state.lastText = text
    }

    loopStates.set(sessionID, state)
    return loopDetectedSessions.has(sessionID)
  }

  return {
    getMode: () => currentMode,
    setMode: (mode: QueueMode) => { currentMode = mode },
    getInterval: () => intervalMs,
    setInterval: (ms: number) => { intervalMs = ms },
    setBusy: (sessionID: string, busy: boolean) => { busyBySession.set(sessionID, busy) },
    isBusy: (sessionID: string) => busyBySession.get(sessionID) ?? false,
    isDraining: (sessionID: string) => draining.has(sessionID),
    isAwaitingBusy: (sessionID: string) => awaitingBusy.has(sessionID),
    hasPending: (sessionID: string) => countPending(queueBySession.get(sessionID) ?? []) > 0,
    getPendingCount: (sessionID: string) => countPending(queueBySession.get(sessionID) ?? []),
    enqueue,
    drain,
    showQueueToast,
    trackLoop,
    getLastCommand: (sessionID: string) => lastQueueCommandBySession.get(sessionID),
    setLastCommand: (sessionID: string, data: { messageID: string }) => { lastQueueCommandBySession.set(sessionID, data) },
    clearLastCommand: (sessionID: string) => { lastQueueCommandBySession.delete(sessionID) },
    projectRoot,
  }
}
