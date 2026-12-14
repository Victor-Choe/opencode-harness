import { Plugin } from "@opencode/plugin"
import { collector, hash, types, type Sample } from "./metrics.js"
import { isSample, report } from "./report.js"
import { Stats } from "./rpc.js"

const limit = 128

// The host has no compare-and-set. Never let a partial observation write to
// the same key as one with more information, even across plugin reloads.
function variant(base: string, row: Sample) {
  const fields = Number(row.label !== "?") * 4 + Number(row.ms !== null) * 2 + Number(row.first !== null)
  return `${base}:${fields}`
}

function history(storage: Plugin.Context["storage"], prefix: string) {
  // Core 2.5.1 KV.scan orders keys ascending; after excludes the last key (next).
  async function read(prune = false) {
    const groups = new Map<string, { row: Sample; keys: string[] }>()
    let after: string | undefined
    do {
      const page = await storage.scan({ prefix, after, limit: limit * 2 })
      for (const { key, value } of page.entries) {
        const base = key.split(":")[0]! // Also accepts original unsuffixed v1 keys.
        const group = groups.get(base)
        if (!isSample(value) || (!group && groups.size >= limit)) {
          if (prune) await storage.remove(key)
          continue
        }
        if (!group) {
          const { kind, status, label, ms, first } = value
          groups.set(base, { row: { kind, status, label, ms, first }, keys: [key] })
          continue
        }
        group.keys.push(key)
        if (group.row.label === "?") group.row.label = value.label
        group.row.ms ??= value.ms
        group.row.first ??= value.first
      }
      after = page.next
    } while (after)

    if (prune) {
      for (const [base, { row, keys }] of groups) {
        if (keys.length === 1) continue
        const merged = variant(base, row)
        if (!keys.includes(merged)) await storage.set(merged, row)
        for (const key of keys) if (key !== merged) await storage.remove(key)
      }
    }
    return Array.from(groups.values(), group => group.row)
  }

  // Reconcile on first use and after any storage failure before admitting
  // another write. A persistent scan/remove outage must not grow the store.
  let dirty = true
  async function append(created: number, id: string, sample: Sample) {
    if (dirty) await read(true)
    dirty = true
    const order = String(Number.MAX_SAFE_INTEGER - created).padStart(16, "0")
    await storage.set(variant(`${prefix}${order}/${hash(id)}`, sample), sample)
    await read(true)
    dirty = false
  }
  return { read, append }
}

export default Plugin.define({
  id: Stats.id,
  async setup(ctx) {
    const { project, directory, workspaceID } = ctx.location
    const prefix = `v1/${hash(project.id, project.canonical, directory, workspaceID)}/`
    const records = history(ctx.storage, prefix)
    const controller = new AbortController()
    const collect = collector()
    let degraded = false
    let stopped = false

    await ctx.rpc.register(Stats, {
      async summary(input) {
        // V2.5.1's public RPC location selector only carries a directory.
        const requested = input && typeof input === "object" && "workspaceID" in input ? input.workspaceID : undefined
        if (requested !== workspaceID) return "현재 워크스페이스의 통계를 확인할 수 없습니다."
        const rows = await records.read().catch(() => undefined)
        const warning = stopped ? "수집이 중단되었습니다.\n"
          : degraded ? "수집 중 일부 기록이 누락되었을 수 있습니다.\n" : ""
        return warning + (rows ? report(rows) : "저장된 통계를 읽지 못했습니다.")
      },
    })

    async function observe() {
      const events = ctx.event.subscribe({ types, signal: controller.signal })
      for await (const event of events) {
        if (controller.signal.aborted) break
        if (event.location?.directory !== directory || event.location.workspaceID !== workspaceID) continue
        try {
          const sample = collect(event)
          if (sample) await records.append(event.created, event.id, sample)
        } catch {
          degraded = true
        }
      }
    }
    const finished = () => { stopped = !controller.signal.aborted }
    const task = observe().then(finished, finished)
    return async () => {
      controller.abort()
      await task
    }
  },
})
