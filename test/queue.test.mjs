import { test } from "node:test"
import assert from "node:assert"
import { writeFileSync, readFileSync, unlinkSync, mkdirSync } from "fs"
import { join } from "path"
import { tmpdir } from "os"

process.env.OPENCODE_MESSAGE_QUEUE_MODE = "hold"

const { MessageQueuePlugin } = await import("../dist/index.js")

const flush = () => new Promise((resolve) => setTimeout(resolve, 20))

const testDir = join(tmpdir(), "open-queue-test-" + Date.now())
mkdirSync(testDir, { recursive: true })

function createTempFile(name, content) {
  const filePath = join(testDir, name)
  writeFileSync(filePath, content, "utf-8")
  return filePath
}

function createFakeClient() {
  const promptCalls = []
  const toastCalls = []
  let idleHandler = null

  const session = {
    prompt: (args) => {
      promptCalls.push(args)
      if (idleHandler) {
        setTimeout(idleHandler, 0)
      }
      return Promise.resolve({ ok: true })
    },
  }

  const tui = {
    showToast: (args) => {
      toastCalls.push(args)
      return Promise.resolve()
    },
  }

  return {
    client: { session, tui },
    promptCalls,
    toastCalls,
    setIdleHandler: (handler) => { idleHandler = handler },
  }
}

function createChatPayload(sessionID, messageID, text) {
  const message = {
    id: messageID,
    sessionID,
    role: "user",
    time: { created: Date.now() },
    agent: "user",
    model: { providerID: "test", modelID: "test" },
  }
  const parts = [
    {
      id: `${messageID}-part`,
      sessionID,
      messageID,
      type: "text",
      text,
    },
  ]

  return {
    input: { sessionID, messageID, agent: "user", model: { providerID: "test", modelID: "test" } },
    output: { message, parts },
  }
}

test.after(() => {
  const files = ["tasks.md", "mixed-tasks.md", "empty-tasks.md", "multiline-tasks.md"]
  files.forEach((file) => {
    try {
      unlinkSync(join(testDir, file))
    } catch {
      // ignore
    }
  })
  try {
    unlinkSync(join(testDir, "docs", "hash-tasks.md"))
  } catch {
    // ignore
  }
})

test("queues file tasks: parses checklist and queues pending tasks", async () => {
  const { client, promptCalls, setIdleHandler } = createFakeClient()
  const hooks = await MessageQueuePlugin({ client, directory: testDir })
  const sessionID = "session-file-1"

  const filePath = createTempFile("tasks.md", `- [ ] Task A
- [ ] Task B
- [x] Task C (done)
- [ ] Task D`)

  setIdleHandler(() => {
    hooks.event?.({
      event: { type: "session.status", properties: { sessionID, status: { type: "idle" } } },
    })
  })

  const result = await hooks.tool.queue.execute(
    { action: "file", path: filePath },
    { sessionID, messageID: "msg-file-1", agent: "assistant", abort: new AbortController().signal },
  )

  assert.ok(result.includes("Parsed 4 tasks"))
  assert.ok(result.includes("queued 3 pending tasks"))

  await hooks.event?.({
    event: { type: "session.status", properties: { sessionID, status: { type: "idle" } } },
  })

  await flush()

  assert.strictEqual(promptCalls.length, 3)

  const sentTexts = promptCalls.map((call) => call.body.parts.find((p) => p.type === "text")?.text)
  assert.deepStrictEqual(sentTexts, ["Task A", "Task B", "Task D"])

  const content = readFileSync(filePath, "utf-8")
  assert.ok(content.includes("- [x] Task A"))
  assert.ok(content.includes("- [x] Task B"))
  assert.ok(content.includes("- [x] Task D"))
})

test("queues file tasks: parses multiline tasks", async () => {
  const { client, promptCalls, setIdleHandler } = createFakeClient()
  const hooks = await MessageQueuePlugin({ client, directory: testDir })
  const sessionID = "session-file-multiline"

  const filePath = createTempFile("multiline-tasks.md", `- [ ] Implement auth
  Build JWT-based auth with:
  - Registration and login
  - Password reset flow
  - OAuth2 integration
- [x] Setup database
  Already configured PostgreSQL
- [ ] Write tests
  Cover all endpoints with supertest`)

  setIdleHandler(() => {
    hooks.event?.({
      event: { type: "session.status", properties: { sessionID, status: { type: "idle" } } },
    })
  })

  const result = await hooks.tool.queue.execute(
    { action: "file", path: filePath },
    { sessionID, messageID: "msg-file-ml", agent: "assistant", abort: new AbortController().signal },
  )

  assert.ok(result.includes("Parsed 3 tasks"))
  assert.ok(result.includes("queued 2 pending tasks"))

  await hooks.event?.({
    event: { type: "session.status", properties: { sessionID, status: { type: "idle" } } },
  })

  await flush()

  assert.strictEqual(promptCalls.length, 2)

  const sentTexts = promptCalls.map((call) => call.body.parts.find((p) => p.type === "text")?.text)
  assert.strictEqual(sentTexts[0], "Implement auth\nBuild JWT-based auth with:\n- Registration and login\n- Password reset flow\n- OAuth2 integration")
  assert.strictEqual(sentTexts[1], "Write tests\nCover all endpoints with supertest")

  const content = readFileSync(filePath, "utf-8")
  assert.ok(content.includes("- [x] Implement auth"))
  assert.ok(content.includes("- [x] Write tests"))
})

test("queues file tasks: marks completed tasks in original file", async () => {
  const { client, setIdleHandler } = createFakeClient()
  const hooks = await MessageQueuePlugin({ client, directory: testDir })
  const sessionID = "session-file-2"

  const filePath = createTempFile("mixed-tasks.md", `- [ ] First task
- [x] Already done
- [ ] Second task`)

  setIdleHandler(() => {
    hooks.event?.({
      event: { type: "session.status", properties: { sessionID, status: { type: "idle" } } },
    })
  })

  await hooks.tool.queue.execute(
    { action: "file", path: filePath },
    { sessionID, messageID: "msg-file-2", agent: "assistant", abort: new AbortController().signal },
  )

  await hooks.event?.({
    event: { type: "session.status", properties: { sessionID, status: { type: "idle" } } },
  })

  await flush()

  const content = readFileSync(filePath, "utf-8")
  assert.ok(content.includes("- [x] First task"))
  assert.ok(content.includes("- [x] Second task"))
  assert.ok(content.includes("- [x] Already done"))
})

test("queues file tasks: returns message when all tasks completed", async () => {
  const { client } = createFakeClient()
  const hooks = await MessageQueuePlugin({ client, directory: testDir })
  const sessionID = "session-file-3"

  const filePath = createTempFile("empty-tasks.md", `- [x] Done 1
- [x] Done 2`)

  const result = await hooks.tool.queue.execute(
    { action: "file", path: filePath },
    { sessionID, messageID: "msg-file-3", agent: "assistant", abort: new AbortController().signal },
  )

  assert.ok(result.includes("All tasks in file are already completed"))
})

test("queues file tasks: returns error for missing file", async () => {
  const { client } = createFakeClient()
  const hooks = await MessageQueuePlugin({ client, directory: testDir })
  const sessionID = "session-file-4"

  const result = await hooks.tool.queue.execute(
    { action: "file", path: "/nonexistent/path/tasks.md" },
    { sessionID, messageID: "msg-file-4", agent: "assistant", abort: new AbortController().signal },
  )

  assert.ok(result.includes("Error reading file"))
})

test("queues file tasks: returns error when path is missing", async () => {
  const { client } = createFakeClient()
  const hooks = await MessageQueuePlugin({ client, directory: testDir })
  const sessionID = "session-file-5"

  const result = await hooks.tool.queue.execute(
    { action: "file" },
    { sessionID, messageID: "msg-file-5", agent: "assistant", abort: new AbortController().signal },
  )

  assert.ok(result.includes("file path is required"))
})

test("queues file tasks: supports #filename syntax", async () => {
  const { client, promptCalls, setIdleHandler } = createFakeClient()
  const hooks = await MessageQueuePlugin({ client, directory: testDir })
  const sessionID = "session-file-hash"

  const docsDir = join(testDir, "docs")
  mkdirSync(docsDir, { recursive: true })
  const filePath = join(docsDir, "hash-tasks.md")
  writeFileSync(filePath, `- [ ] Task Alpha
- [ ] Task Beta
- [x] Task Gamma (done)`, "utf-8")

  setIdleHandler(() => {
    hooks.event?.({
      event: { type: "session.status", properties: { sessionID, status: { type: "idle" } } },
    })
  })

  const result = await hooks.tool.queue.execute(
      { action: "file", path: "#hash-tasks.md" },
      { sessionID, messageID: "msg-file-hash", agent: "assistant", abort: new AbortController().signal },
    )

    assert.ok(result.includes("Parsed 3 tasks"))
    assert.ok(result.includes("queued 2 pending tasks"))

    await hooks.event?.({
      event: { type: "session.status", properties: { sessionID, status: { type: "idle" } } },
    })

    await flush()

    assert.strictEqual(promptCalls.length, 2)

    const sentTexts = promptCalls.map((call) => call.body.parts.find((p) => p.type === "text")?.text)
    assert.deepStrictEqual(sentTexts, ["Task Alpha", "Task Beta"])
})

test("queues messages while busy and replaces UI parts", async () => {
  const { client, promptCalls, toastCalls } = createFakeClient()
  const hooks = await MessageQueuePlugin({ client, directory: testDir })
  const sessionID = "session-1"

  await hooks.event?.({
    event: { type: "session.status", properties: { sessionID, status: { type: "busy" } } },
  })

  const { input, output } = createChatPayload(sessionID, "msg-1", "first")
  await hooks["chat.message"]?.(input, output)

  assert.strictEqual(promptCalls.length, 0)
  assert.strictEqual(output.parts.length, 1)
  assert.strictEqual(output.parts[0].type, "text")
  assert.ok(output.parts[0].text.includes("Queued"))
  assert.ok(toastCalls.length > 0)
})

test("queues messages during drain and sends in order", async () => {
  const { client, promptCalls, toastCalls, setIdleHandler } = createFakeClient()
  const hooks = await MessageQueuePlugin({ client, directory: testDir })
  const sessionID = "session-2"

  setIdleHandler(() => {
    hooks.event?.({
      event: { type: "session.status", properties: { sessionID, status: { type: "idle" } } },
    })
  })

  await hooks.event?.({
    event: { type: "session.status", properties: { sessionID, status: { type: "busy" } } },
  })

  const first = createChatPayload(sessionID, "msg-1", "first")
  const second = createChatPayload(sessionID, "msg-2", "second")
  await hooks["chat.message"]?.(first.input, first.output)
  await hooks["chat.message"]?.(second.input, second.output)

  await hooks.event?.({
    event: { type: "session.status", properties: { sessionID, status: { type: "idle" } } },
  })

  await flush()

  await hooks.event?.({
    event: { type: "session.status", properties: { sessionID, status: { type: "busy" } } },
  })

  const third = createChatPayload(sessionID, "msg-3", "third")
  await hooks["chat.message"]?.(third.input, third.output)

  await hooks.event?.({
    event: { type: "session.status", properties: { sessionID, status: { type: "idle" } } },
  })

  await flush()

  assert.strictEqual(promptCalls.length, 3)

  const sentOrder = promptCalls.map((call) => call.body.parts.find((part) => part.type === "text")?.text)
  assert.deepStrictEqual(sentOrder, ["first", "second", "third"])

  const lastToast = toastCalls.at(-1)?.body?.message ?? ""
  assert.ok(lastToast.includes("Queue empty"))
})

test("blocks automatic immediate mode changes without a /queue command", async () => {
  const { client } = createFakeClient()
  const hooks = await MessageQueuePlugin({ client, directory: testDir })
  const sessionID = "session-3"

  const immediateResult = await hooks.tool.queue.execute(
    { action: "immediate" },
    { sessionID, messageID: "msg-1", agent: "assistant", abort: new AbortController().signal },
  )
  assert.ok(immediateResult.includes("Ignoring automatic queue release"))

  const statusResult = await hooks.tool.queue.execute(
    { action: "status" },
    { sessionID, messageID: "msg-2", agent: "assistant", abort: new AbortController().signal },
  )
  assert.ok(statusResult.includes("Mode: hold"))

  await hooks.event?.({
    event: {
      type: "command.executed",
      properties: { name: "queue", sessionID, arguments: "immediate", messageID: "msg-3" },
    },
  })

  const commandResult = await hooks.tool.queue.execute(
    { action: "immediate" },
    { sessionID, messageID: "msg-3", agent: "assistant", abort: new AbortController().signal },
  )
  assert.ok(commandResult.includes("Message queue mode set to: immediate"))
})
