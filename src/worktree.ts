import { lstatSync, readFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { checkout, directory, git, gitTest, oid, owned, permit, refuse, relativePath, state,
  type Assert, type Context } from "./git.js"

const name = "harness_worktree"
const actions = ["list", "check", "create", "remove"]
const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const trees = ".agent/worktrees/"

function repository(repo: unknown): asserts repo is string {
  relativePath(repo)
  if (repo === ".agent" || repo === ".agent/worktrees" || repo.startsWith(trees) || repo.split("/").includes(".git"))
    refuse("Not a main repo", "Specify the original checkout relative to the workspace")
}

function target(repo: string, id: unknown) {
  if (typeof id !== "string" || id.length > 48 || !slug.test(id))
    refuse("Invalid id", "Use 1–48 lowercase letters or digits separated by single hyphens")
  const path = `${trees}${repo}--${id}`
  relativePath(path)
  return { repo, id, path, branch: `harness/${id}`, prefix: `harness:v1:${repo}:${id}:` }
}

type Target = ReturnType<typeof target>

async function registered(cwd: string) {
  const records = await git(cwd, "worktree", "list", "--porcelain", "-z")
  return records.split("\0\0").filter(Boolean).map(record => {
    const fields = record.split("\0")
    const get = (key: string) => fields.find(f => f.startsWith(key + " "))?.slice(key.length + 1)
    return { path: get("worktree"), head: get("HEAD"), branch: get("branch")?.replace(/^refs\/heads\//, "") ?? null,
      reason: get("locked"), locked: fields.some(f => f === "locked" || f.startsWith("locked ")) }
  })
}

async function linked(root: string, t: Target) {
  const main = await checkout(root, t.repo)
  const entry = (await registered(main.cwd)).find(e => e.path === join(root, t.path))
  const base = entry?.reason?.slice(t.prefix.length)
  if (!entry?.reason?.startsWith(t.prefix) || !base || !oid.test(base))
    refuse("Missing, moved, unlocked or foreign worktree", "Inspect git worktree list and the original lock; do not force removal")
  const tree = await checkout(root, t.path, t.repo)
  const pointer = join(tree.admin, "gitdir")
  owned(pointer)
  if (readFileSync(pointer, "utf8").trimEnd() !== join(tree.cwd, ".git"))
    refuse("Worktree registration mismatch", "Inspect its Git directory and backlink manually")
  return { main, tree, base, entry }
}

// Checkpoints discover the main checkout and base, never accept them from input.
export async function worktreeIdentity(root: string, path: string) {
  const index = path.lastIndexOf("--")
  const repo = path.slice(trees.length, index)
  repository(repo)
  const t = target(repo, path.slice(index + 2))
  if (index < 0 || t.path !== path) refuse("Invalid worktree path", "Use the path from harness_worktree")
  const { tree, base } = await linked(root, t)
  return { tree, main: repo, base, branch: t.branch }
}

async function check(root: string, t: Target) {
  const { main, tree, base, entry } = await linked(root, t)
  const current = (await state(tree, true)).summary
  const { ignored: _omitted, ...original } = (await state(main)).summary
  if (entry.head !== current.head || entry.branch !== current.branch)
    refuse("Worktree changed during inspection", "Inspect git worktree list again")
  const commits = Number(await git(main.cwd, "rev-list", "--count", `${base}..${current.head}`))
  const contained = await gitTest(main.cwd, "merge-base", "--is-ancestor", current.head, original.head)
  return { path: t.path, ...current, base, commits, contained, main: { path: t.repo, ...original } }
}

function clean(summary: Awaited<ReturnType<typeof state>>["summary"]) {
  if (summary.operation) refuse(`Operation in progress (${summary.operation})`, "Resolve it manually before proceeding")
  if (summary.dirty || summary.untracked)
    refuse(`Dirty checkout (${summary.dirty} tracked, ${summary.untracked} untracked)`, "Preserve the changes and review git status")
}

async function validate(root: string, t: Target, create: boolean) {
  const cwd = join(root, t.repo)
  const path = join(root, t.path)
  if (create) {
    const main = await checkout(root, t.repo)
    const { summary } = await state(main)
    clean(summary)
    directory(root, dirname(t.path), true)
    for (let parent = dirname(t.path); parent !== "."; parent = dirname(parent)) {
      if (lstatSync(join(root, parent, ".git"), { throwIfNoEntry: false }))
        refuse("Target inside another checkout", "Inspect the shared worktree directory manually")
    }
    if (lstatSync(path, { throwIfNoEntry: false }) || (await registered(cwd)).some(e => e.path === path))
      refuse("Worktree target already exists or is registered", "Inspect it and choose a new id")
    if (await gitTest(cwd, "show-ref", "--verify", "--quiet", `refs/heads/${t.branch}`))
      refuse("Branch already exists", "Inspect it and choose a new id")
    return { base: summary.head, head: summary.head, original: summary.head }
  }
  const info = await check(root, t)
  if (info.branch !== t.branch) refuse("Worktree branch mismatch", "Inspect and preserve both branches manually")
  clean(info)
  if (info.ignored) refuse("Ignored files in worktree", "Review and preserve them outside the worktree first")
  if (!info.contained) refuse("Unmerged worktree HEAD", "Have the user review and merge it into the main checkout first")
  if (info.main.operation) refuse("Operation in progress in main checkout", "Resolve it manually first")
  return { base: info.base, head: info.head, original: info.main.head }
}

async function change(root: string, t: Target, create: boolean, approved: Awaited<ReturnType<typeof validate>>) {
  const cwd = join(root, t.repo)
  const path = join(root, t.path)
  const reason = t.prefix + approved.base
  if (create) {
    try {
      await git(cwd, "worktree", "add", "--lock", "--reason", reason, "-b", t.branch, "--", path, approved.base)
      const created = await check(root, t)
      const handoff = "Pass the absolute workdir and these rules to assignees: keep sessions at workspace root; limit writes to workdir. Root .agent and .review are shared. Static checks only. No services, installs, migrations, secrets, dependency copying or native worktree tools. Commit here only if the user agreed."
      return { ...created, workdir: path, handoff }
    } catch {
      refuse(`Create incomplete or unverified: ${t.path}, ${t.branch}`, "Inspect git worktree list and git branch; preserve any partial checkout")
    }
  }
  const restore = async () => {
    try {
      await git(cwd, "worktree", "lock", "--reason", reason, "--", path)
      return "re-locked; inspect the checkout and Git registration manually"
    } catch {
      return "lock not confirmed; inspect git worktree list and restore the original lock manually"
    }
  }
  const failed = async () => {
    refuse(`Removal failed: ${t.path}, branch ${t.branch} retained`, `${await restore()} (${reason})`)
  }
  try {
    await git(cwd, "worktree", "unlock", "--", path)
  } catch {
    await failed()
  }
  let changed: string | undefined
  try {
    const tree = await checkout(root, t.path, t.repo)
    const current = (await state(tree, true)).summary
    if (current.branch !== t.branch || current.head !== approved.head) changed = "HEAD or branch"
    else if (current.operation) changed = `operation in progress (${current.operation})`
    else if (current.dirty || current.untracked)
      changed = `dirty checkout (${current.dirty} tracked, ${current.untracked} untracked)`
    else if (current.ignored) changed = "ignored files"
  } catch {
    changed = "state could not be verified"
  }
  if (changed) {
    refuse(`Worktree changed before removal (${changed})`, `${await restore()} (${reason})`)
  }
  try {
    await git(cwd, "worktree", "remove", "--", path)
  } catch {
    await failed()
  }
  try {
    const head = (await git(cwd, "rev-parse", "--verify", `refs/heads/${t.branch}`)).trim()
    if (head !== approved.head || !await gitTest(cwd, "merge-base", "--is-ancestor", head, "HEAD"))
      throw new Error("Branch or containment changed")
    await git(cwd, "branch", "-d", "--", t.branch)
  } catch {
    refuse(`Worktree removed, deletion of ${t.branch} not confirmed`, "Inspect git branch and verify containment before any manual git branch -d")
  }
  return { removed: t.path, deleted: t.branch }
}

export function worktreeTool(root: string, assert: Assert) {
  return {
    name, description: "List or check linked worktrees; create or remove a clean isolated checkout with approval.",
    options: { codemode: false, permission: name },
    input: {
      type: "object", additionalProperties: false, required: ["action", "repo"],
      properties: {
        action: { type: "string", enum: actions },
        repo: { type: "string", description: "Workspace-relative main checkout." },
        id: { type: "string", pattern: slug.source, maxLength: 48, description: "Required except for list." },
      },
    },
    async execute(input: unknown, ctx: Context) {
      const { action, repo, id } = (input ?? {}) as Record<string, unknown>
      if (typeof action !== "string" || !actions.includes(action)
        || Object.keys(input as object).some(k => !["action", "repo", "id"].includes(k)))
        refuse("Invalid worktree input", "Use list, check, create or remove with a single repo")
      repository(repo)
      if (action === "list") {
        await permit(assert, ctx, name, `list ${join(root, repo)}`)
        const { cwd } = await checkout(root, repo)
        const worktrees = (await registered(cwd)).filter(e => e.path && e.path !== cwd).map(e => ({
          path: relative(root, e.path!), branch: e.branch, head: e.head, locked: e.locked,
        }))
        return { content: JSON.stringify({ repo, worktrees }) }
      }
      const t = target(repo, id)
      const resource = `${action} ${join(root, t.path)}`
      if (action === "check") {
        await permit(assert, ctx, name, resource)
        return { content: JSON.stringify(await check(root, t)) }
      }
      const create = action === "create"
      const before = await validate(root, t, create)
      await permit(assert, ctx, name, resource)
      const after = await validate(root, t, create)
      if (before.head !== after.head || before.base !== after.base || before.original !== after.original)
        refuse("HEAD changed during approval", "Recheck both checkouts and request fresh approval")
      ctx.signal?.throwIfAborted()
      return { content: JSON.stringify(await change(root, t, create, after)) }
    },
  }
}
