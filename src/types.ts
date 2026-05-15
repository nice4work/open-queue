import type {
  AgentPartInput,
  FilePartInput,
  SubtaskPartInput,
  TextPartInput,
} from "@opencode-ai/sdk"

/** Model reference from provider */
export type ModelRef = { providerID: string; modelID: string }

/** Union of all prompt part types that can be queued */
export type PromptPart = TextPartInput | FilePartInput | AgentPartInput | SubtaskPartInput

/** Queued message with tracking metadata */
export type QueuedMessage = {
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

/** Loop detection state per session */
export type LoopState = {
  lastText: string
  lastTokens: Set<string>
  similarityCount: number
  outputCount: number
}

/** Queue operation mode */
export type QueueMode = "immediate" | "hold"

/** Parsed checklist task from markdown file */
export type ParsedTask = {
  lineIndex: number
  indent: string
  text: string
  done: boolean
  endLineIndex: number
}

/** Queue command execution context */
export type QueueCommandContext = {
  sessionID: string
  messageID: string
  agent?: string
}

/** Queue manager dependencies for hooks */
export type QueueManagerDeps = {
  getMode: () => QueueMode
  setMode: (mode: QueueMode) => void
  getInterval: () => number
  setInterval: (ms: number) => void
  setBusy: (sessionID: string, busy: boolean) => void
  isBusy: (sessionID: string) => boolean
  isDraining: (sessionID: string) => boolean
  isAwaitingBusy: (sessionID: string) => boolean
  hasPending: (sessionID: string) => boolean
  getPendingCount: (sessionID: string) => number
  enqueue: (sessionID: string, item: QueuedMessage) => void
  drain: (sessionID: string) => Promise<void>
  skip: (sessionID: string) => Promise<void>
  handleTaskComplete: (sessionID: string) => Promise<void>
  showQueueToast: (sessionID: string, options?: { forceEmpty?: boolean }) => Promise<void>
  trackLoop: (sessionID: string, text: string) => boolean
  isLoopDetected: (sessionID: string) => boolean
  clearLoopState: (sessionID: string) => void
  getLastCommand: (sessionID: string) => { messageID: string } | undefined
  setLastCommand: (sessionID: string, data: { messageID: string }) => void
  clearLastCommand: (sessionID: string) => void
  projectRoot: string
}
