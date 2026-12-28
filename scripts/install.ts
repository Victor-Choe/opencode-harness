import { spawnSync } from "node:child_process"
import fs from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, relative, resolve, sep } from "node:path"

// Never enumerate a workspace or move a whole .agent directory.
export const managed = [
  ".agent/style.md",
  ".agent/protocol.md",
  ...["lead", "solo", "orchestrator", "reviewer", "scout", "worker", "worker-hard", "worker-lite"].map(
    name => `.agent/roles/${name}.md`,
  ),
  ...["discovery", "escalation", "result", "review", "task"].map(name => `.agent/templates/${name}.md`),
]
const directories = [".agent", ".agent/roles", ".agent/templates"]
const config = "opencode.jsonc"
const modules = [
  "index",
  "progress",
  "evidence",
  "lessons",
  "intelligence",
  "trace",
  "metrics",
  "report",
  "rpc",
  "tui",
  "database",
  "usage",
  "outcomes",
  "profile",
  "tracking",
  "guard",
  "git",
  "checkpoint",
  "worktree",
  "sessions",
  "git-tools",
  "inspect",
  "patch",
  "runtime",
]
const outputs = modules.map(name => `dist/${name}.js`)
const stat = (path: string) => fs.lstatSync(path, { throwIfNoEntry: false })
type Undo = (() => void)[]
type Compile = typeof build | ((root: string, stage: string) => void)

// The dry run must work in a fresh clone, before jsonc-parser is installed.
export function navigationPaths(workspace: string, home: string) {
  const base = join(home, ".local/share/opencode-harness")
  const nav = join(base, "navigation")
  const config = join(workspace, "opencode-harness/data/navigation")
  const dir = join(workspace, ".opencode")
  return {
    base,
    nav,
    config,
    dir,
    local: join(dir, "opencode.jsonc"),
    lsp: join(config, "lsp-mcp/config.json"),
    ast: join(base, "bin/ast-grep-server"),
  }
}

function directory(path: string, optional = false) {
  const info = stat(path)
  if (!info && optional) return false
  if (!info?.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o022)
    throw new Error(`Unsafe directory: ${path}`)
  return true
}

function regular(path: string, optional = false) {
  const info = stat(path)
  if (!info && optional) return
  if (!info?.isFile() || info.nlink !== 1) throw new Error(`Unsafe file: ${path}`)
  return info
}

function location(root: string) {
  const parent = dirname(root)
  const home = homedir()
  const excluded = [
    "/etc",
    join(home, ".config"),
    join(home, ".local/share"),
    process.env.XDG_CONFIG_HOME,
    process.env.XDG_DATA_HOME,
    process.env.OPENCODE_CONFIG_DIR,
  ]
  if (
    basename(root) !== "opencode-harness" ||
    root !== fs.realpathSync(root) ||
    dirname(parent) === "/" ||
    parent === home ||
    home.startsWith(parent + sep) ||
    parent.split(sep).some(part => [".git", ".agent", ".opencode", "node_modules"].includes(part)) ||
    excluded.some(base => base && (parent === resolve(base) || parent.startsWith(resolve(base) + sep)))
  )
    throw new Error("Unsafe installation location: use a dedicated workspace/opencode-harness clone")
  directory(parent)
  directory(root)
  if (stat(join(parent, ".git"))) throw new Error("Expected a shared workspace, not a Git checkout")
  const existing = join(parent, "opencode.json")
  if (stat(existing))
    throw new Error(
      `Conflicting config: ${existing}\n` +
        "No automatic merge or replacement of opencode.json. Keep it in its project and install beside the project in a dedicated workspace. See README: 기존 설정이 있는 경우.",
    )
  for (const path of [join(root, "opencode.json"), join(root, config)])
    if (stat(path)) throw new Error(`Conflicting config: ${path}`)
  return parent
}

function state(path: string) {
  const info = stat(path)
  if (!info) return
  // readlink and rename operate on the directory entry, never on its referent.
  const link = info.isSymbolicLink() ? fs.readlinkSync(path) : undefined
  if (link === undefined) regular(path)
  return { link, ino: info.ino, dev: info.dev, ctime: info.ctimeMs }
}

export function preflight(root: string) {
  const parent = location(root)
  const source = join(root, "config")
  directory(source)
  const missing = []
  for (const dir of directories) {
    directory(join(source, dir))
    if (!directory(join(parent, dir), true)) missing.push(dir)
  }
  const entries = [...managed, config].map(file => {
    const path = join(parent, file)
    const input = join(source, file === config ? "workspace.jsonc" : file)
    regular(input)
    const link = relative(dirname(path), input)
    const before = state(path)
    const action = !before ? "create" : before.link === link ? "unchanged" : "replace"
    return { file, link, action, before }
  })
  const text = fs.readFileSync(join(source, "workspace.jsonc"), "utf8")
  const references = new Set(Array.from(text.matchAll(/\{file:([^}]+)\}/g), match => match[1]))
  if (
    references.size !== managed.length ||
    managed.some(file => !references.has(file)) ||
    text.includes("{env:") ||
    text.match(/"plugins"\s*:/g)?.length !== 1 ||
    !/"plugins"\s*:\s*\[\s*"\.\/opencode-harness"\s*\]/.test(text)
  )
    throw new Error("Unexpected workspace plugin or file references")
  directory(join(root, "dist"), true)
  for (const file of outputs) regular(join(root, file), true)
  if (directory(join(root, "node_modules"), true)) regular(join(root, "node_modules/.package-lock.json"))
  return { parent, missing, entries }
}

// npm ci deletes its node_modules. Compile in a disposable copy, not in the
// active plugin. Only swap npm's tree and the generated files on success.
function build(root: string, stage: string) {
  directory(join(root, "src"))
  fs.mkdirSync(join(stage, "src"))
  for (const file of ["package.json", "package-lock.json", "tsconfig.json", ...modules.map(name => `src/${name}.ts`)]) {
    regular(join(root, file))
    fs.copyFileSync(join(root, file), join(stage, file))
  }
  for (const [cmd, ...args] of [
    [
      "npm",
      "ci",
      "--prefix",
      stage,
      "--workspaces=false",
      "--include=dev",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
    ],
    [process.execPath, "node_modules/typescript/bin/tsc", "--project", "tsconfig.json"],
  ] as const) {
    const result = spawnSync(cmd, args, { cwd: stage, stdio: "inherit" })
    if (result.status !== 0) throw new Error(`${cmd} failed before installation`)
  }
  for (const file of [...outputs, "node_modules/.package-lock.json"]) regular(join(stage, file))
  return ["node_modules", ...outputs]
}

function ensure(path: string, undo: Undo) {
  if (directory(path, true)) return
  fs.mkdirSync(path, { mode: 0o700 })
  undo.push(() => {
    directory(dirname(path))
    fs.rmdirSync(path)
  })
}

function publish(root: string, stage: string, files: ReturnType<Compile>, undo: Undo) {
  if (!files) return
  const previous = join(stage, "previous")
  fs.mkdirSync(join(previous, "dist"), { recursive: true })
  ensure(join(root, "dist"), undo)
  for (const file of files) {
    const path = join(root, file)
    const saved = join(previous, file)
    const built = join(stage, file)
    if (stat(path)) {
      fs.renameSync(path, saved)
      undo.push(() => fs.renameSync(saved, path))
    }
    fs.renameSync(built, path)
    undo.push(() => fs.renameSync(path, built))
  }
}

function linkWorkspace({ parent, entries, missing }: ReturnType<typeof preflight>, undo: Undo) {
  const changes = entries.filter(entry => entry.action !== "unchanged")
  if (!changes.length) return
  const backup = fs.mkdtempSync(join(parent, ".opencode-harness-"))
  console.log(`Backup: ${backup}`)
  const options = { mode: 0o600, flag: "wx" }
  fs.writeFileSync(join(backup, ".gitignore"), "*\n", options)
  fs.writeFileSync(
    join(backup, "changes.json"),
    JSON.stringify(
      changes.map(({ file, link, action }) => ({ file, link, action })),
      null,
      2,
    ) + "\n",
    options,
  )
  for (const dir of directories) fs.mkdirSync(join(backup, dir), { mode: 0o700 })
  for (const dir of missing) ensure(join(parent, dir), undo)
  function guard(file: string) {
    directory(parent)
    directory(backup)
    for (const dir of directories) {
      if (!file.startsWith(dir + sep)) continue
      directory(join(parent, dir))
      directory(join(backup, dir))
    }
  }
  // Publish the config last. Move the original inode (including dangling
  // symlinks) to private storage before creating each exclusive new entry.
  for (const { file, before, link } of changes) {
    guard(file)
    const path = join(parent, file)
    if (JSON.stringify(state(path)) !== JSON.stringify(before)) throw new Error(`Changed: ${file}`)
    if (before) {
      const saved = join(backup, `${file}.before`)
      fs.renameSync(path, saved)
      undo.push(() => {
        guard(file)
        fs.linkSync(saved, path)
        fs.unlinkSync(saved)
      })
    }
    fs.symlinkSync(link, path)
    undo.push(() => {
      guard(file)
      if (fs.readlinkSync(path) !== link) throw new Error(`Changed: ${file}`)
      fs.unlinkSync(path)
    })
  }
  return backup
}

export function install(root: string, compile: Compile = build) {
  const initial = preflight(root)
  const stage = fs.mkdtempSync(join(root, ".fixtures-build-"))
  const undo: Undo = []
  let clean = true
  try {
    const files = compile(root, stage)
    const plan = preflight(root)
    if (JSON.stringify(initial) !== JSON.stringify(plan)) throw new Error("Workspace changed during build")
    publish(root, stage, files, undo)
    return linkWorkspace(plan, undo)
  } catch (error) {
    for (const restore of undo.reverse()) {
      try {
        restore()
      } catch (failure) {
        clean = false
        console.error(`Rollback incomplete: ${failure instanceof Error ? failure.message : failure}; retained ${stage}`)
      }
    }
    throw error
  } finally {
    if (clean) fs.rmSync(stage, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  try {
    const root = dirname(import.meta.dirname)
    const mode = process.argv[2]
    if (process.cwd() !== root || process.argv.length !== 3 || (mode !== "--check" && mode !== "--apply"))
      throw new Error("From the clone root: node scripts/install.ts --check | --apply")
    const { parent, entries } = preflight(root)
    console.log(`Target: ${parent}`)
    for (const { file, link, action } of entries) console.log(`${file}: ${action} -> ${link}`)
    if (entries.some(entry => entry.file === config && entry.action === "replace"))
      console.warn("WARNING: setup backs up and replaces opencode.jsonc. Existing settings are NOT merged.")
    if (mode === "--check") {
      const { nav, local, lsp, ast } = navigationPaths(parent, homedir())
      console.log("Optional MCP defaults (setup:all / setup:tools only; existing local entries take precedence):")
      console.log(
        `Registration: ${local}\ncodenav: ${nav}/node_modules/lsp-mcp-server/dist/index.js\nLSP config: ${lsp}\nastgrep: ${ast}`,
      )
    }
    if (mode === "--apply") install(root)
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
