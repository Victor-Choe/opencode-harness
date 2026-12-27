import { expect, test, vi } from "vitest"
import { join } from "node:path"
import { build } from "./fixture.ts"

const { failureGuard }: typeof import("../src/guard.js") = await import(join(build, "guard.js"))

test("shell failures trigger RISK at 60 seconds only once per prompt", ({ onTestFinished }) => {
  vi.useFakeTimers()
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const guard = failureGuard()
  const sessionID = "ses_risk"

  function fail(command: string, duration: number) {
    const call = {
      sessionID,
      messageID: "msg_test",
      id: `call_${Date.now()}`,
      agent: "worker",
      tool: "shell",
      codemode: false,
      input: { command },
    } as Parameters<typeof guard.before>[0]
    guard.before(call)
    vi.advanceTimersByTime(duration)
    const event = {
      ...call,
      status: "completed" as const,
      result: { content: "failed", metadata: { status: "completed", exit: 1 } },
    }
    guard.after(event)
    return event.result.content
  }

  const hint =
    "RISK: Reproduce the narrowest failing case before repeating the costly command, then run the full required check."
  expect(fail("npm run lint", 59_999)).toBe("failed")
  expect(fail("npm test", 60_000)).toBe(`failed\n\n${hint}`)
  expect(fail("npm run typecheck", 60_000)).toBe("failed")
  guard.prompt({
    sessionID,
    messageID: "msg_next",
    delivery: "steer",
    prompt: { text: "Check integration" },
  } as Parameters<typeof guard.prompt>[0])
  expect(fail("npm run integration", 60_000)).toBe(`failed\n\n${hint}`)
})
