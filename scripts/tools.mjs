// Install shared navigation tools, leaving project dependencies to their own lockfiles.
import { execFileSync } from "node:child_process"
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { applyEdits, modify, parse } from "jsonc-parser"

const packages = ["lsp-mcp-server@1.1.28", "pyright@1.1.414", "typescript@5.9.3",
  "typescript-language-server@6.1.0", "@ast-grep/cli@0.51.4"]
const sg = "git+https://github.com/ast-grep/ast-grep-mcp@b1fc10b2bee45a6996b307ac2fffe7308defdeed"
const read = path => readFileSync(path, "utf8")
const json = data => JSON.stringify(data, null, 2) + "\n"
const run = (cmd, args, options) => execFileSync(cmd, args, { stdio: "inherit", ...options })

function registered(text) {
  const errors = []
  const config = parse(text, errors, { allowTrailingComma: true })
  const object = value => value !== null && typeof value === "object" && !Array.isArray(value)
  if (errors.length || !object(config) || ("mcp" in config && !object(config.mcp))
    || (config.mcp && "servers" in config.mcp && !object(config.mcp.servers)))
    throw new Error("Invalid local MCP configuration; refusing to overwrite it")
  return config.mcp?.servers ?? {}
}

export function mergeServers(text, servers) {
  const current = registered(text)
  for (const [name, server] of Object.entries(servers)) {
    if (Object.hasOwn(current, name)) continue
    text = applyEdits(text, modify(text, ["mcp", "servers", name], server, {
      formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" },
    }))
  }
  return text
}

const pythonBins = [".venv/bin", ".pixi/envs/dev/bin", ".pixi/envs/default/bin"]
const pythonToml = ["pyproject.toml", "pixi.toml"]
const pythonManifests = [...pythonToml, "setup.py", "requirements.txt"]

export function projects(workspace) {
  const python = {}, linters = [], missingRuff = []
  let go = false
  const dirs = readdirSync(workspace, { withFileTypes: true })
    .filter(d => d.isDirectory() && !d.name.startsWith(".") && d.name !== "node_modules")
  for (const root of [workspace, ...dirs.map(d => join(workspace, d.name))]) {
    const has = file => existsSync(join(root, file))
    if (has("go.mod") || has("go.work")) go = true
    if (pythonManifests.some(has)) {
      const find = name => pythonBins.map(bin => join(root, bin, name)).find(executable)
      const pythonPath = find("python")
      if (pythonPath) python[root] = { python: { pythonPath } }
      const ruff = find("ruff")
      if (ruff) linters.push(ruff)
      else if (has("ruff.toml") || has(".ruff.toml")
        || pythonToml.some(file => has(file) && /\bruff\b/i.test(read(join(root, file)))))
        missingRuff.push(root)
    }
    if (has("package.json")) {
      const pkg = JSON.parse(read(join(root, "package.json")))
      if (pkg.devDependencies?.eslint || pkg.dependencies?.eslint) linters.push(join(root, "node_modules/.bin/eslint"))
    }
  }
  return { go, python, linters, missingRuff }
}

function executable(path) {
  try { accessSync(path, constants.X_OK); return statSync(path).isFile() } catch { return false }
}

export function setup(workspace, home, apply) {
  const base = join(home, ".local/share/opencode-harness")
  const nav = join(base, "navigation")
  const bin = join(nav, "node_modules/.bin")
  const config = join(workspace, "opencode-harness/data/navigation")
  const lsp = join(config, "lsp-mcp/config.json")
  const ast = join(base, "bin/ast-grep-server")
  const dir = join(workspace, ".opencode")
  const local = join(dir, "opencode.jsonc")
  if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`Expected directory: ${dir}`)
  const original = lstatSync(local, { throwIfNoEntry: false })
  if (original && (!original.isFile() || original.nlink !== 1)) throw new Error(`Expected regular file: ${local}`)
  const text = original ? read(local) : json({ $schema: "https://opencode.ai/config.json" })
  const current = registered(text)
  const { go, python, linters, missingRuff } = projects(workspace)
  const toolBin = join(base, "bin")
  const defaults = {
    codenav: { codemode: false, type: "local", protocol: "legacy", cwd: nav,
      command: ["node", "node_modules/lsp-mcp-server/dist/index.js"], timeout: 45000,
      environment: { PATH: `${bin}:${toolBin}:{env:PATH}`, XDG_CONFIG_HOME: config,
        LSP_LOG_LEVEL: "error", GOFLAGS: "-mod=readonly", GOPROXY: "off" } },
    astgrep: { codemode: false, type: "local", protocol: "legacy", command: [ast],
      environment: { AST_GREP_PATH: join(bin, "ast-grep") } },
  }
  if (apply) {
    const manageLsp = !current.codenav || current.codenav.environment?.XDG_CONFIG_HOME === config
    const manageAst = !current.astgrep || current.astgrep.command?.[0] === ast
    if (manageLsp || manageAst) {
      mkdirSync(nav, { recursive: true })
      run("npm", ["install", "--prefix", nav, "--save-exact", "--no-audit", "--no-fund", ...packages], { cwd: nav })
    }
    if (manageAst && !executable(ast))
      run("uv", ["tool", "install", "--python", "3.14", sg],
        { env: { ...process.env, UV_TOOL_DIR: join(base, "uv"), UV_TOOL_BIN_DIR: toolBin } })
    if (manageLsp) {
      if (go && !executable(join(toolBin, "gopls"))) run("go", ["install", "golang.org/x/tools/gopls@v0.24.0"],
        { env: { ...process.env, GOBIN: toolBin } })
      mkdirSync(join(config, "lsp-mcp"), { recursive: true, mode: 0o700 })
      writeFileSync(lsp, json({ servers: [
        { id: "python", command: "pyright-langserver", args: ["--stdio"], extensions: [".py", ".pyi"],
          languageIds: ["python"], rootPatterns: [...pythonManifests, ".git"],
          workspaceConfigurations: python },
        { id: "typescript", command: "typescript-language-server", args: ["--stdio"],
          extensions: [".ts", ".tsx", ".js", ".jsx"],
          languageIds: ["typescript", "typescriptreact", "javascript", "javascriptreact"],
          rootPatterns: ["tsconfig.json", "jsconfig.json", "package.json"],
          initializationOptions: { tsserver: { useSyntaxServer: "never" } } },
      ] }), { mode: 0o600 })
    }
    const updated = mergeServers(text, defaults)
    if (updated !== text) {
      mkdirSync(dir, { recursive: true })
      if (original && read(local) !== text) throw new Error("Local config changed during setup")
      writeFileSync(local, updated, { flag: original ? "w" : "wx", mode: 0o600 })
    }
  }
  const { codenav, astgrep } = apply ? registered(read(local)) : current
  const paths = (codenav?.environment?.PATH || "{env:PATH}").replace("{env:PATH}", process.env.PATH).split(":")
  const find = cmd => paths.some(dir => executable(join(dir, cmd)))
  const checks = {
    Git: find("git"),
    codenav: codenav?.codemode === false && !!codenav.command?.[1]
      && existsSync(resolve(codenav.cwd || workspace, codenav.command[1])) && codenav.enabled !== false,
    Pyright: find("pyright-langserver"),
    TypeScript: find("typescript-language-server"),
    astgrep: astgrep?.codemode === false && executable(astgrep.command?.[0])
      && executable(astgrep.environment?.AST_GREP_PATH) && astgrep.enabled !== false,
  }
  if (go) checks.gopls = find("gopls")
  for (const root of missingRuff)
    console.warn(`WARN Ruff not found in ${root} (checked ${pythonBins.join(", ")})`)
  for (const path of linters) {
    if (apply) {
      if (!executable(path)) console.log(`Install project dependencies for ${path}`)
    } else checks[path] = executable(path)
  }
  for (const [label, ok] of Object.entries(checks)) console.log(`${ok ? "OK" : "Missing"} ${label}`)
  return Object.values(checks).every(Boolean)
}

if (import.meta.main) {
  const mode = process.argv[2]
  if (!["--check", "--apply"].includes(mode)) throw new Error("Use --check or --apply")
  if (!setup(resolve(import.meta.dirname, "../.."), homedir(), mode === "--apply")) process.exitCode = 1
}
