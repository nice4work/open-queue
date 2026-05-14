/** Environment variable shape for plugin configuration */
type Env = {
  OPENCODE_MESSAGE_QUEUE_MODE?: string
  OPENCODE_MESSAGE_QUEUE_TOAST_DURATION_MS?: string
  OPENCODE_MESSAGE_QUEUE_EMPTY_TOAST_DURATION_MS?: string
  OPENCODE_MESSAGE_QUEUE_INTERVAL_MS?: string
}

/** Queue operation mode */
export type QueueMode = "immediate" | "hold"

/** Safe environment access (handles browser/node) */
const ENV: Env = typeof process === "undefined" ? {} : (process.env as Env)

/** Parse env var with fallback, validates numeric range */
function parseEnvNumber(raw: string | undefined, fallback: number, min = 0): number {
  if (!raw) return fallback
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback
}

/** Default queue mode from env (hold/immediate) */
export const DEFAULT_MODE: QueueMode =
  (ENV.OPENCODE_MESSAGE_QUEUE_MODE ?? "immediate").toLowerCase() === "hold" ? "hold" : "immediate"

/** Placeholder text shown in UI for queued messages */
export const QUEUED_TEXT_PREFIX = "Queued (will send after current run)"

/** Max items to preview in toast notification */
export const TOAST_MAX_PREVIEWS = 3

/** Toast duration for non-empty queue (24 hours = persistent) */
export const TOAST_DURATION_MS = parseEnvNumber(ENV.OPENCODE_MESSAGE_QUEUE_TOAST_DURATION_MS, 86_400_000)

/** Toast duration for empty queue (brief success) */
export const EMPTY_TOAST_DURATION_MS = parseEnvNumber(ENV.OPENCODE_MESSAGE_QUEUE_EMPTY_TOAST_DURATION_MS, 4_000)

/** Default interval between queued tasks (0 = no delay) */
export const DEFAULT_INTERVAL_MS = parseEnvNumber(ENV.OPENCODE_MESSAGE_QUEUE_INTERVAL_MS, 0)

/** Metadata key to identify internal/plugin-generated messages */
export const INTERNAL_METADATA_KEY = "__open_queue_internal"
