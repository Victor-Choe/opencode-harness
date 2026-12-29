import { spawnSync } from "node:child_process"
import fs from "node:fs"
import { createRequire } from "node:module"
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
const qa = ".agent/roles/qa.md"
export const modules = `index progress spill prune evidence lessons intelligence trace metrics report rpc tui database usage
outcomes profile tracking guard git checkpoint worktree sessions git-tools inspect patch runtime`.split(/\s+/)
const outputs = modules.map(name => `dist/${name}.js`)
const stat = (path: string) => fs.lstatSync(path, { throwIfNoEntry: false })
type Undo = (() => void)[]
type Compile = typeof build | ((root: string, stage: string) => void)

// The dry run must work in a fresh clone, before jsonc-parser is installed.
export function navigationPaths(workspace: string) {
  const base = join(workspace, "vharness/.tools")
  const nav = join(base, "navigation")
  const dir = join(workspace, ".opencode")
  return {
    base,
    nav,
    dir,
    local: join(dir, "opencode.jsonc"),
    lsp: join(base, "lsp-mcp/config.json"),
    ast: join(base, "bin/ast-grep-server"),
  }
}

function directory(path: string, optional = false) {
  const info = stat(path)
  if (!info && optional) return false
  if (!info?.isDirectory() || fs.realpathSync(path) !== path || info.uid !== process.getuid?.() || info.mode & 0o022)
    throw new Error(`Unsafe directory: ${path}`)
  return true
}

function regular(path: string, optional = false) {
  const info = stat(path)
  if (!info && optional) return
  if (!info?.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.()) throw new Error(`Unsafe file: ${path}`)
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
    basename(root) !== "vharness" ||
    root !== resolve(root) ||
    root !== fs.realpathSync(root) ||
    dirname(parent) === "/" ||
    parent === home ||
    home.startsWith(parent + sep) ||
    parent.split(sep).some(part => [".git", ".agent", ".opencode", "node_modules"].includes(part)) ||
    excluded.some(base => base && (parent === resolve(base) || parent.startsWith(resolve(base) + sep)))
  )
    throw new Error("Unsafe installation location: use a dedicated workspace/vharness clone")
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
  if (info.uid !== process.getuid?.()) throw new Error(`Unsafe owner: ${path}`)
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
  const owned = (file: string, target?: string) => {
    const expected = file === config ? "workspace.jsonc" : file
    return ["vharness", "opencode-harness"].some(name => {
      const path = join(parent, name, "config", expected)
      return (
        target === path ||
        target === relative(dirname(join(parent, file)), path) ||
        target === `./${relative(dirname(join(parent, file)), path)}`
      )
    })
  }
  const old = join(parent, qa)
  const stale = stat(old)?.isSymbolicLink() && owned(qa, fs.readlinkSync(old)) ? [qa] : []
  const entries = [...managed, ...stale, config].map(file => {
    const path = join(parent, file)
    const input = join(source, file === config ? "workspace.jsonc" : file)
    if (file !== qa) regular(input)
    const link = relative(dirname(path), input)
    const before = state(path)
    if (file === config && before && !owned(config, before.link))
      throw new Error(`Conflicting config: ${path}; only a harness link may be replaced`)
    const action = file === qa ? "remove" : !before ? "create" : before.link === link ? "unchanged" : "replace"
    return { file, link, action, before }
  })
  const text = fs.readFileSync(join(source, "workspace.jsonc"), "utf8")
  const references = new Set(Array.from(text.matchAll(/\{file:([^}]+)\}/g), match => match[1]))
  if (
    references.size !== managed.length ||
    managed.some(file => !references.has(file)) ||
    text.includes("{env:") ||
    text.match(/"plugins"\s*:/g)?.length !== 1 ||
    !/"plugins"\s*:\s*\[\s*"\.\/vharness"\s*\]/.test(text)
  )
    throw new Error("Unexpected workspace plugin or file references")
  const { base, dir, local } = navigationPaths(parent)
  for (const path of [join(root, "dist"), join(root, "node_modules"), base])
    if (directory(path, true)) checkOwners(path)
  directory(dir, true)
  regular(local, true)
  for (const name of ["data", "data/navigation", "data/navigation/lsp-mcp"]) directory(join(root, name), true)
  const legacy = join(root, "data/navigation/lsp-mcp/config.json")
  return { parent, missing, entries, registration: state(local), legacy, oldSettings: state(legacy) }
}

function checkOwners(path: string) {
  for (const name of fs.readdirSync(path)) {
    const child = join(path, name),
      info = fs.lstatSync(child)
    if (info.uid !== process.getuid?.()) throw new Error(`Unsafe owner: ${child}`)
    if (info.isDirectory()) checkOwners(child)
  }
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
  return ["node_modules", "dist"]
}

function ensure(path: string, undo: Undo) {
  if (directory(path, true)) return
  fs.mkdirSync(path, { mode: 0o700 })
  undo.push(() => {
    directory(dirname(path))
    fs.rmdirSync(path)
  })
}

// Move old entries (including dangling links) into the private build stage.
// A failed install reverses the swaps. No backups survive successful setup.
type Provision = (workspace: string, paths: ReturnType<typeof navigationPaths>) => string
export function install(root: string, compile: Compile | null = build, provision?: Provision) {
  const initial = preflight(root)
  const stage = fs.mkdtempSync(join(root, ".fixtures-build-"))
  const undo: Undo = []
  let clean = true
  function replace(path: string, create?: () => void) {
    directory(dirname(path))
    const saved = join(stage, `old-${undo.length}`)
    if (stat(path)) {
      fs.renameSync(path, saved)
      undo.push(() => {
        directory(dirname(path))
        if (stat(path)) throw new Error(`Changed: ${path}`)
        fs.renameSync(saved, path)
      })
    }
    if (create) {
      create()
      const installed = stat(path)
      undo.push(() => {
        directory(dirname(path))
        if (!installed || stat(path)?.ino !== installed.ino) throw new Error(`Changed: ${path}`)
        fs.renameSync(path, `${saved}-failed`)
      })
    }
  }
  try {
    const files = compile?.(root, stage)
    const plan = preflight(root)
    if (JSON.stringify(initial) !== JSON.stringify(plan)) throw new Error("Workspace changed during build")
    const { parent, entries, missing } = plan
    for (const file of files ?? []) {
      if (file !== "node_modules" && file !== "dist") throw new Error("Unsafe build output")
      replace(join(root, file), () => fs.renameSync(join(stage, file), join(root, file)))
    }
    const paths = navigationPaths(parent)
    const next = join(stage, "registration")
    if (provision) {
      // uv writes absolute shebangs: build in the final directory, not a relocatable staging copy.
      replace(paths.base, () => fs.mkdirSync(paths.base, { mode: 0o700 }))
      const updated = provision(parent, paths)
      if (plan.oldSettings) {
        if (
          fs.realpathSync(dirname(plan.legacy)) !== dirname(plan.legacy) ||
          JSON.stringify(state(plan.legacy)) !== JSON.stringify(plan.oldSettings)
        )
          throw new Error("Changed legacy settings")
        replace(plan.legacy)
      }
      ensure(paths.dir, undo)
      fs.writeFileSync(next, updated, { flag: "wx", mode: 0o600 })
    }
    if (compile) {
      for (const dir of missing) ensure(join(parent, dir), undo)
      for (const { file, link, action, before } of entries) {
        if (action === "unchanged") continue
        for (const dir of directories) if (file.startsWith(dir + sep)) directory(join(parent, dir))
        const path = join(parent, file)
        if (JSON.stringify(state(path)) !== JSON.stringify(before)) throw new Error(`Changed: ${file}`)
        replace(path, action === "remove" ? undefined : () => fs.symlinkSync(link, path))
      }
    }
    if (provision) {
      // Commit last in one rename: even a process exit cannot lose unrelated MCP settings.
      directory(paths.dir)
      if (JSON.stringify(state(paths.local)) !== JSON.stringify(plan.registration))
        throw new Error("Local config changed during setup")
      fs.renameSync(next, paths.local)
    }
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
    if (clean) {
      try {
        fs.rmSync(stage, { recursive: true, force: true })
      } catch {
        console.warn(`Could not clean private staging directory: ${stage}`)
      }
    }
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
    if (mode === "--check") {
      const { nav, local, lsp, ast } = navigationPaths(parent)
      console.log("Full setup replaces dist, node_modules, .tools, codenav and astgrep:")
      console.log(
        `Registration: ${local}\ncodenav: ${nav}/node_modules/lsp-mcp-server/dist/index.js\nLSP config: ${lsp}\nastgrep: ${ast}`,
      )
    }
    if (mode === "--apply")
      install(root, build, (workspace, paths) => {
        // First installation has no jsonc-parser until the build has succeeded.
        const tools: typeof import("./tools.ts") = createRequire(import.meta.url)("./tools.ts")
        return tools.provision(workspace, paths)
      })
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
