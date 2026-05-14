import { readFileSync, writeFileSync, existsSync } from "fs"
import { resolve, join } from "path"
import type { ParsedTask } from "../types.js"

/** Markdown checklist item pattern: - [ ] or - [x] or * [ ] etc. */
const CHECKLIST_PATTERN = /^(\s*[-*+])\s+\[([ xX]?)\]\s*(.*)$/

/** Indentation pattern for multiline task detection */
const INDENT_PATTERN = /^(\s+)/

/**
 * Parse markdown checklist file into structured tasks
 * Supports multiline tasks (indented content after checkbox)
 */
export function parseChecklistFile(filePath: string): { tasks: ParsedTask[]; lines: string[] } {
  const absolutePath = resolve(filePath)
  const content = readFileSync(absolutePath, "utf-8")
  const lines = content.split("\n")
  const tasks: ParsedTask[] = []

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(CHECKLIST_PATTERN)
    if (!match) continue

    const indent = match[1]
    const baseIndent = indent.length
    const textParts = [match[3].trim()]
    let endLineIndex = i

    // Collect multiline content (indented lines after checkbox)
    for (let j = i + 1; j < lines.length; j++) {
      const nextLine = lines[j]
      if (!nextLine.trim()) break
      const nextIndent = nextLine.match(INDENT_PATTERN)?.[1]?.length ?? 0
      if (nextIndent <= baseIndent) break
      if (nextLine.match(CHECKLIST_PATTERN)) break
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

  return { tasks, lines }
}

/**
 * Mark task checkbox as completed [x] in original file
 */
export function markTaskComplete(filePath: string, lineIndex: number): void {
  updateTaskStatus(filePath, lineIndex, "x")
}

/**
 * Mark task checkbox as failed [!] in original file
 */
export function markTaskFailed(filePath: string, lineIndex: number): void {
  updateTaskStatus(filePath, lineIndex, "!")
}

/**
 * Update task checkbox status in file
 * Only modifies if pattern matches (prevents double-marking)
 */
function updateTaskStatus(filePath: string, lineIndex: number, status: "x" | "!"): void {
  const absolutePath = resolve(filePath)
  const content = readFileSync(absolutePath, "utf-8")
  const lines = content.split("\n")
  const line = lines[lineIndex]
  if (!line) return

  const updated = line.replace(/^(\s*[-*+])\s+\[\s*\]/, `$1 [${status}]`)
  if (updated !== line) {
    lines[lineIndex] = updated
    writeFileSync(absolutePath, lines.join("\n"), "utf-8")
  }
}

/**
 * Resolve #filename.md syntax to absolute path
 * Searches only docs/ and tasks/ directories under project root
 */
export function resolveHashFile(hashPath: string, projectRoot: string): string {
  const filename = hashPath.slice(1)

  const searchPaths = [
    join(projectRoot, "docs", filename),
    join(projectRoot, "tasks", filename),
  ]

  for (const searchPath of searchPaths) {
    if (existsSync(searchPath)) return searchPath
  }

  throw new Error(`File "${filename}" not found in docs/ or tasks/ directory`)
}
