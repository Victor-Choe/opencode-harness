import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmdirSync, unlinkSync, writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"

// Never crawl a workspace, including .agent/plans, for installation inputs.
export const managed = [
  ".agent/style.md", ".agent/protocol.md",
  ...["lead", "orchestrator", "qa", "reviewer", "scout", "worker", "worker-hard", "worker-lite"]
    .map(name => `.agent/roles/${name}.md`),
  ...["discovery", "escalation", "result", "review", "task"].map(name => `.agent/templates/${name}.md`),
]
const directories = [".agent", ".agent/roles", ".agent/templates"]
const config = "opencode.jsonc"
// The reviewed, site-specific QA guide stays in place. Never ship its contents.
const originalQA = "8e0bfb59a9370a9f29178c836450dc0f48094ca15df0aaea52f63650e4175a4d"

function inspect(path, directory = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat && !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1))
    throw new Error(`Unsafe path: ${path}`)
  return stat
}

function read(path) {
  if (!inspect(path)) throw new Error(`Missing file: ${path}`)
  return readFileSync(path, "utf8")
}

// Deliberately narrow: no arbitrary JSONC rewrites, merges or variable expansion.
function settings(text) {
  return text.split(/\r?\n/).filter(line => !/^\s*(?:\/\/.*)?$/.test(line)).join("\n")
}

export function preflight(root) {
  const parent = dirname(root)
  const name = basename(root)
  const global = resolve(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode")
  if (root !== realpathSync(root) || !/^[\p{L}\p{N}_. -]+$/u.test(name)
    || [".agent", ".opencode", ".git", "node_modules"].includes(name)
    || [dirname(parent), homedir(), global, "/etc/opencode"].includes(parent)
    || [".opencode", ".git"].includes(basename(parent))) throw new Error("Unsafe installation location")
  const bundle = join(root, "bundle")
  inspect(bundle, true)
  for (const dir of directories) {
    inspect(join(bundle, dir), true)
    inspect(join(parent, dir), true)
  }
  const missing = []
  for (const file of managed) {
    const data = read(join(bundle, file))
    const target = join(parent, file)
    if (!inspect(target)) {
      missing.push({ file, data })
      continue
    }
    const existing = read(target).replaceAll("\r\n", "\n")
    if (existing === data.replaceAll("\r\n", "\n")) continue
    if (file === ".agent/roles/qa.md" && createHash("sha256").update(existing).digest("hex") === originalQA) continue
    throw new Error(`Conflict: ${file}`)
  }
  if (inspect(join(parent, "opencode.json"))) throw new Error("Conflict: opencode.json")
  const template = read(join(bundle, `${config}.in`))
  const references = new Set(Array.from(template.matchAll(/\{file:([^}]+)\}/g), match => match[1]))
  if (references.size !== managed.length || managed.some(file => !references.has(file))
    || template.includes("{env:") || /"plugins"\s*:/.test(template) || !/^\{\r?\n/.test(template))
    throw new Error("Unexpected configuration template or file references")
  const target = join(parent, config)
  const before = inspect(target) ? read(target) : undefined
  const register = text => text.replace(/^\{(\r?\n)/m, (_, nl) => `{${nl}  "plugins": ["./${name}"],${nl}`)
  let after = before
  if (before === undefined || settings(before) === settings(template)) after = register(before ?? template)
  if (settings(after) !== settings(register(template))) throw new Error(`Conflict: ${config}`)
  return { parent, missing, before, after }
}

function build(root) {
  for (const dir of ["node_modules", "dist"]) inspect(join(root, dir), true)
  for (const file of ["index", "metrics", "report", "rpc", "tui", "database"]) inspect(join(root, "dist", `${file}.js`))
  for (const [cmd, ...args] of [
    ["npm", "ci", "--prefix", root, "--workspaces=false", "--include=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
    [process.execPath, "node_modules/typescript/bin/tsc", "--project", "tsconfig.json"],
  ]) {
    const result = spawnSync(cmd, args, { cwd: root, stdio: "inherit" })
    if (result.status !== 0) throw new Error(`${cmd} failed before installation`)
  }
}

function describe(plan) {
  console.log(`Target: ${plan.parent}`)
  for (const { file } of plan.missing) console.log(`Create: ${file}`)
  console.log(`${config}: ${plan.before === undefined ? "create" : plan.before === plan.after ? "unchanged" : "back up and register plugin"}`)
}

const exclusive = { flag: "wx", mode: 0o600 }

export function install(root, compile = build) {
  const initial = preflight(root)
  compile(root)
  const plan = preflight(root)
  if (JSON.stringify(initial) !== JSON.stringify(plan)) throw new Error("Workspace changed during build")
  const { parent, missing, before, after } = plan
  for (const dir of directories) {
    const path = join(parent, dir)
    if (!inspect(path, true)) mkdirSync(path, { mode: 0o700 })
  }
  for (const { file, data } of missing) {
    for (const dir of directories) inspect(join(parent, dir), true)
    writeFileSync(join(parent, file), data, exclusive)
  }
  if (before === after) return

  // Publish the config last. Exclusive links never overwrite a concurrent edit.
  const path = join(parent, config)
  const stage = mkdtempSync(join(parent, ".opencode-harness-"))
  const pending = join(stage, "config.new")
  const backup = join(stage, `${config}.before`)
  writeFileSync(join(stage, ".gitignore"), "*\n", exclusive)
  writeFileSync(pending, after, exclusive)
  let saved = false
  try {
    if (before !== undefined) {
      if (read(path) !== before) throw new Error(`Changed: ${config}`)
      renameSync(path, backup)
      saved = true
      console.log(`Backup: ${backup}`)
      if (read(backup) !== before) throw new Error(`Changed: ${config}`)
    }
    linkSync(pending, path)
  } catch (error) {
    if (saved && !lstatSync(path, { throwIfNoEntry: false })) {
      linkSync(backup, path)
      unlinkSync(backup)
    }
    throw error
  } finally {
    unlinkSync(pending)
    if (!inspect(backup)) {
      unlinkSync(join(stage, ".gitignore"))
      rmdirSync(stage)
    }
  }
  return saved ? backup : undefined
}

if (import.meta.main) {
  try {
    const root = dirname(import.meta.dirname)
    const mode = process.argv[2]
    if (process.cwd() !== root || process.argv.length !== 3 || !["--check", "--apply"].includes(mode))
      throw new Error("From the clone root: node scripts/install.mjs --check | --apply")
    describe(preflight(root))
    if (mode === "--apply") install(root)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
