import { execSync } from "child_process"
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

  /** Currently sending task per session (for skip/abort/loop handling) */
  const currentTaskBySession = new Map<string, QueuedMessage>()

  /** Last completed task per session (for post-completion loop check) */
  const lastSentTaskBySession = new Map<string, QueuedMessage>()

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
   * Restore working tree to last commit state
   * Uses git restore to undo all uncommitted changes
   */
  function restoreWorkingTree(): void {
    try {
      execSync("git restore .", { cwd: projectRoot, stdio: "pipe" })
    } catch {
      // Git not available or not a git repo, skip restore
    }
  }

  /**
   * Handle loop detection after task completes
   * Restores working tree, marks task as failed, shows warning
   */
  async function handleLoopDetected(sessionID: string, task: QueuedMessage): Promise<void> {
    loopDetectedSessions.delete(sessionID)

    // Restore working tree to undo loop task changes
    restoreWorkingTree()

    // Mark task as failed in checklist file
    if (task.filePath && task.lineIndex !== undefined) {
      markTaskFailed(task.filePath, task.lineIndex)
    }

    try {
      await client.tui.showToast({
        body: {
          title: "Queue",
          message: "Loop detected, task changes reverted, moving to next task",
          variant: "warning",
          duration: 5000,
        },
      })
    } catch {
      // TUI may not be active
    }
  }

  /**
   * Skip current task without executing it
   * Marks as skipped and drains next task
   */
  async function skip(sessionID: string): Promise<void> {
    const queue = queueBySession.get(sessionID) ?? []
    const current = queue.find((item) => item.status === "sending" || item.status === "queued")
    if (!current) return

    // Mark current task as skipped (treat as sent without execution)
    current.status = "sent"

    if (current.filePath && current.lineIndex !== undefined) {
      markTaskFailed(current.filePath, current.lineIndex)
    }

    try {
      await client.tui.showToast({
        body: {
          title: "Queue",
          message: `Skipped: ${current.preview}`,
          variant: "warning",
          duration: 3000,
        },
      })
    } catch {
      // TUI may not be active
    }

    // Continue with next task
    await drain(sessionID)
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
    currentTaskBySession.set(sessionID, next)

    try {
      next.status = "sending"
      loopStates.set(sessionID, { lastText: "", lastTokens: new Set(), similarityCount: 0, outputCount: 0 })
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
        lastSentTaskBySession.set(sessionID, next)
        currentTaskBySession.delete(sessionID)
      } catch (error) {
        next.status = "queued"
        currentTaskBySession.delete(sessionID)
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

/** Similarity threshold for loop detection (0.0-1.0) */
const LOOP_SIMILARITY_THRESHOLD = 0.85

/** Consecutive high-similarity outputs to trigger loop detection */
const LOOP_SIMILARITY_COUNT = 5

/**
 * Tokenize text into lowercase words for comparison
 * Filters out punctuation and common filler words
 */
function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^\w\s]/g, "")
      .split(/\s+/)
      .filter((token) => token.length > 2)
  )
}

/**
 * Calculate Jaccard similarity between two token sets
 * Returns ratio of intersection to union (0.0-1.0)
 */
function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1
  if (a.size === 0 || b.size === 0) return 0

  let intersection = 0
  for (const token of a) {
    if (b.has(token)) intersection++
  }

  const union = a.size + b.size - intersection
  return intersection / union
}

/**
 * Track assistant responses for loop detection using content similarity
 * Detects near-identical outputs (e.g., same content with minor timestamp changes)
 * Returns true if loop is detected
 */
  function trackLoop(sessionID: string, text: string): boolean {
    const state = loopStates.get(sessionID) ?? {
      lastText: "",
      lastTokens: new Set(),
      similarityCount: 0,
      outputCount: 0,
    }

    state.outputCount++
    const currentTokens = tokenize(text)

    // Calculate similarity with previous output
    const similarity = jaccardSimilarity(state.lastTokens, currentTokens)

    if (similarity >= LOOP_SIMILARITY_THRESHOLD && state.lastTokens.size > 0) {
      state.similarityCount++
      if (state.similarityCount >= LOOP_SIMILARITY_COUNT) {
        loopDetectedSessions.add(sessionID)
        state.similarityCount = 0
      }
    } else {
      state.similarityCount = 0
    }

    state.lastText = text
    state.lastTokens = currentTokens
    loopStates.set(sessionID, state)
    return loopDetectedSessions.has(sessionID)
  }

  /**
   * Handle task completion - check for loop detection and recover
   * Called from event handler when session becomes idle
   */
  async function handleTaskComplete(sessionID: string): Promise<void> {
    const lastTask = lastSentTaskBySession.get(sessionID)
    if (!lastTask) return

    if (loopDetectedSessions.has(sessionID)) {
      // Loop detected - restore working tree and mark task failed
      await handleLoopDetected(sessionID, lastTask)
    } else if (lastTask.filePath && lastTask.lineIndex !== undefined) {
      // Normal completion - mark task as complete
      markTaskComplete(lastTask.filePath, lastTask.lineIndex)
    }

    lastSentTaskBySession.delete(sessionID)
    loopDetectedSessions.delete(sessionID)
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
    skip,
    handleTaskComplete,
    showQueueToast,
    trackLoop,
    isLoopDetected: (sessionID: string) => loopDetectedSessions.has(sessionID),
    clearLoopState: (sessionID: string) => {
      loopDetectedSessions.delete(sessionID)
      loopStates.delete(sessionID)
    },
    getLastCommand: (sessionID: string) => lastQueueCommandBySession.get(sessionID),
    setLastCommand: (sessionID: string, data: { messageID: string }) => { lastQueueCommandBySession.set(sessionID, data) },
    clearLastCommand: (sessionID: string) => { lastQueueCommandBySession.delete(sessionID) },
    projectRoot,
  }
}
