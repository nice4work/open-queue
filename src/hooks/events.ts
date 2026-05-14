import type { QueueManagerDeps } from "../types.js"

/**
 * Create event handler for session status and command tracking
 * Triggers queue drain when session becomes idle
 */
export function createEventHandler(deps: QueueManagerDeps) {
  return async ({ event }: { event: { type: string; properties: Record<string, unknown> } }) => {
    /** Track /queue command execution to validate mode switches */
    if (event.type === "command.executed") {
      const { name, sessionID, messageID } = event.properties as {
        name: string
        sessionID: string
        messageID: string
      }
      if (name === "queue") {
        deps.setLastCommand(sessionID, { messageID })
      }
      return
    }

    /**
     * Session status changes - trigger drain when idle
     * busy=false means model finished, time to send next queued message
     */
    if (event.type === "session.status") {
      const { sessionID, status } = event.properties as {
        sessionID: string
        status: { type: string }
      }
      const busy = status.type !== "idle"
      deps.setBusy(sessionID, busy)

      if (!busy && (deps.getMode() === "hold" || deps.hasPending(sessionID))) {
        const intervalMs = deps.getInterval()
        if (intervalMs > 0 && deps.hasPending(sessionID)) {
          await new Promise((resolve) => setTimeout(resolve, intervalMs))
        }
        await deps.drain(sessionID)
      }
      return
    }

    /**
     * Session idle event - explicit signal that model is ready
     * Primary trigger for queue drain in hold mode
     */
    if (event.type === "session.idle") {
      const { sessionID } = event.properties as { sessionID: string }
      deps.setBusy(sessionID, false)

      if (deps.getMode() === "hold" || deps.hasPending(sessionID)) {
        const intervalMs = deps.getInterval()
        if (intervalMs > 0 && deps.hasPending(sessionID)) {
          await new Promise((resolve) => setTimeout(resolve, intervalMs))
        }
        await deps.drain(sessionID)
      }
    }
  }
}
