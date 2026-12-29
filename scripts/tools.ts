// Install checkout-local navigation tools, leaving project dependencies to their own lockfiles.
import { execFileSync, type ExecFileSyncOptions } from "node:child_process"
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, resolve } from "node:path"
import { applyEdits, modify, parse, type ParseError, visit } from "jsonc-parser"
import { createRequire } from "node:module"
import type { navigationPaths } from "./install.ts"

const packages = [
  "lsp-mcp-server@1.1.28",
  "pyright@1.1.414",
  "typescript@5.9.3",
  "typescript-language-server@6.1.0",
  "@ast-grep/cli@0.51.4",
]
const sg = "git+https://github.com/ast-grep/ast-grep-mcp@b1fc10b2bee45a6996b307ac2fffe7308defdeed"
const read = (path: string) => readFileSync(path, "utf8")
const json = (data: unknown) => JSON.stringify(data, null, 2) + "\n"
const run = (cmd: string, args: string[], options: ExecFileSyncOptions) =>
  execFileSync(cmd, args, { stdio: "inherit", ...options })

type Server = {
  codemode?: boolean
  command?: string[]
  environment?: Record<string, string>
  cwd?: string
  disabled?: boolean
  enabled?: boolean
}

function registered(text: string): Record<string, Server> {
  const errors: ParseError[] = []
  const keys: Set<string>[] = []
  visit(text, {
    onObjectBegin() {
      keys.push(new Set())
    },
    onObjectProperty(key) {
      const seen = keys.at(-1)
      if (key === "__proto__" || seen?.has(key))
        throw new Error("Ambiguous local MCP configuration; refusing to overwrite it")
      seen?.add(key)
    },
    onObjectEnd() {
      keys.pop()
    },
  })
  const config = parse(text, errors, { allowTrailingComma: true })
  const object = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value)
  if (
    errors.length ||
    !object(config) ||
    ("mcp" in config && !object(config.mcp)) ||
    (config.mcp && "servers" in config.mcp && !object(config.mcp.servers))
  )
    throw new Error("Invalid local MCP configuration; refusing to overwrite it")
  return config.mcp?.servers ?? {}
}

export function mergeServers(text: string, servers: Record<string, unknown>) {
  registered(text)
  for (const [name, server] of Object.entries(servers)) {
    const edits = modify(text, ["mcp", "servers", name], server, {})
    // Keep comments inside discarded objects as well as untouched JSONC around them.
    for (const edit of edits) {
      const old = text.slice(edit.offset, edit.offset + edit.length)
      let comments = ""
      visit(old, {
        onComment: (start, length) => {
          comments += old.slice(start, start + length) + "\n"
        },
      })
      edit.content = comments + edit.content
    }
    text = applyEdits(text, edits)
  }
  registered(text)
  return text
}

const pythonBins = [".venv/bin", ".pixi/envs/dev/bin", ".pixi/envs/default/bin"]
const pythonToml = ["pyproject.toml", "pixi.toml"]
const pythonManifests = [...pythonToml, "setup.py", "requirements.txt"]

export function projects(workspace: string) {
  const python: Record<string, { python: { pythonPath: string } }> = {}
  const linters: string[] = [],
    missingRuff: string[] = []
  let go = false
  const dirs = readdirSync(workspace, { withFileTypes: true }).filter(
    d => d.isDirectory() && !d.name.startsWith(".") && d.name !== "node_modules",
  )
  for (const root of [workspace, ...dirs.map(d => join(workspace, d.name))]) {
    const has = (file: string) => existsSync(join(root, file))
    if (has("go.mod") || has("go.work")) go = true
    if (pythonManifests.some(has)) {
      const find = (name: string) => pythonBins.map(bin => join(root, bin, name)).find(executable)
      const pythonPath = find("python")
      if (pythonPath) python[root] = { python: { pythonPath } }
      const ruff = find("ruff")
      if (ruff) linters.push(ruff)
      else if (
        has("ruff.toml") ||
        has(".ruff.toml") ||
        pythonToml.some(file => has(file) && /\bruff\b/i.test(read(join(root, file))))
      )
        missingRuff.push(root)
    }
    if (has("package.json")) {
      const pkg = JSON.parse(read(join(root, "package.json")))
      if (pkg.devDependencies?.eslint || pkg.dependencies?.eslint) linters.push(join(root, "node_modules/.bin/eslint"))
    }
  }
  return { go, python, linters, missingRuff }
}

function executable(path: string | undefined) {
  if (!path) return false
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

export function serverDefaults(base: string) {
  const nav = join(base, "navigation"),
    bin = join(nav, "node_modules/.bin"),
    ast = join(base, "bin/ast-grep-server")
  const toolBin = join(base, "bin")
  return {
    codenav: {
      codemode: false,
      type: "local",
      protocol: "legacy",
      cwd: nav,
      command: ["node", "node_modules/lsp-mcp-server/dist/index.js"],
      timeout: 45000,
      environment: {
        PATH: `${bin}:${toolBin}:{env:PATH}`,
        XDG_CONFIG_HOME: base,
        LSP_LOG_LEVEL: "error",
        GOFLAGS: "-mod=readonly",
        GOPROXY: "off",
      },
    },
    astgrep: {
      codemode: false,
      type: "local",
      protocol: "legacy",
      command: [ast],
      environment: { AST_GREP_PATH: join(bin, "ast-grep") },
    },
  }
}

export function provision(workspace: string, paths: ReturnType<typeof navigationPaths>) {
  const { base, nav, lsp, local } = paths
  const text = existsSync(local) ? read(local) : json({ $schema: "https://opencode.ai/config.json" })
  const updated = mergeServers(text, serverDefaults(base))
  const toolBin = join(base, "bin")
  const project = projects(workspace)
  const { go, python } = project
  mkdirSync(nav, { mode: 0o700 })
  mkdirSync(toolBin, { mode: 0o700 })
  run("npm", ["install", "--prefix", nav, "--save-exact", "--no-audit", "--no-fund", ...packages], { cwd: nav })
  run("uv", ["tool", "install", "--python", "3.14", sg], {
    env: {
      ...process.env,
      UV_PYTHON_DOWNLOADS: "never",
      UV_LINK_MODE: "copy",
      UV_TOOL_DIR: join(base, "uv"),
      UV_TOOL_BIN_DIR: toolBin,
    },
  })
  if (go) run("go", ["install", "golang.org/x/tools/gopls@v0.24.0"], { env: { ...process.env, GOBIN: toolBin } })
  mkdirSync(dirname(lsp), { mode: 0o700 })
  writeFileSync(
    lsp,
    json({
      servers: [
        {
          id: "python",
          command: "pyright-langserver",
          args: ["--stdio"],
          extensions: [".py", ".pyi"],
          languageIds: ["python"],
          rootPatterns: [...pythonManifests, ".git"],
          workspaceConfigurations: python,
        },
        {
          id: "typescript",
          command: "typescript-language-server",
          args: ["--stdio"],
          extensions: [".ts", ".tsx", ".js", ".jsx"],
          languageIds: ["typescript", "typescriptreact", "javascript", "javascriptreact"],
          rootPatterns: ["tsconfig.json", "jsconfig.json", "package.json"],
          initializationOptions: { tsserver: { useSyntaxServer: "never" } },
        },
      ],
    }),
    { mode: 0o600 },
  )

  if (!check(workspace, updated, project, true)) throw new Error("Tool verification failed")
  return updated
}

function check(workspace: string, text: string, project: ReturnType<typeof projects>, apply: boolean) {
  const { go, linters, missingRuff } = project
  const { codenav, astgrep } = registered(text)
  const paths = (codenav?.environment?.PATH || "{env:PATH}").replace("{env:PATH}", String(process.env.PATH)).split(":")
  const find = (cmd: string) => paths.some(dir => executable(join(dir, cmd)))
  const checks: Record<string, boolean> = {
    Git: find("git"),
    codenav:
      codenav?.codemode === false &&
      !!codenav.command?.[1] &&
      existsSync(resolve(codenav.cwd || workspace, codenav.command[1])) &&
      !codenav.disabled &&
      codenav.enabled !== false,
    Pyright: find("pyright-langserver"),
    TypeScript: find("typescript-language-server"),
    astgrep:
      astgrep?.codemode === false &&
      executable(astgrep.command?.[0]) &&
      executable(astgrep.environment?.AST_GREP_PATH) &&
      !astgrep.disabled &&
      astgrep.enabled !== false,
  }
  if (go) checks.gopls = find("gopls")
  for (const root of missingRuff) console.warn(`WARN Ruff not found in ${root} (checked ${pythonBins.join(", ")})`)
  for (const path of linters) {
    if (apply) {
      if (!executable(path)) console.log(`Install project dependencies for ${path}`)
    } else checks[path] = executable(path)
  }
  for (const [label, ok] of Object.entries(checks)) console.log(`${ok ? "OK" : "Missing"} ${label}`)
  return Object.values(checks).every(Boolean)
}

export function checkTools(workspace: string) {
  const local = join(workspace, ".opencode/opencode.jsonc")
  return check(workspace, existsSync(local) ? read(local) : "{}", projects(workspace), false)
}
if (import.meta.main) {
  const mode = process.argv[2]
  const root = dirname(import.meta.dirname)
  if (process.argv.length !== 3 || process.cwd() !== root) throw new Error("Run from the checkout root")
  if (mode === "--apply") {
    const { install }: typeof import("./install.ts") = createRequire(import.meta.url)("./install.ts")
    install(root, null, provision)
  } else if (mode === "--check") {
    if (!checkTools(dirname(root))) process.exitCode = 1
  } else throw new Error("Use --check or --apply")
}
