import { createHmac } from "node:crypto"
import { join, relative } from "node:path"
import { owned, permit, refuse, type Assert, type Context } from "./git.js"
import { checkParents, emptyTree, filePath, readFile, reason, remaining, run, Skip, type Entry, type State } from "./inspect.js"

const fileBytes = 128 * 1024, pageBytes = 8192
type Input = { mode: string; paths?: string[]; patch?: boolean; cursor?: string }
type File = { path: string; from?: string; status: string; oldMode?: string; newMode?: string
  added?: number; removed?: number; skipped?: string }

export function sensitive(path: string) {
  return path.toLowerCase().split("/").some((name, i, parts) =>
    /\.env(?:$|[.-]|rc$)/.test(name) && !name.endsWith(".env.example") ||
    /^(?:\.(?:ssh|aws|gnupg|kube|docker|netrc|npmrc|pypirc|git-credentials|dockercfg)|id_(?:rsa|dsa|ed25519|ecdsa)|kubeconfig|secrets?|credentials?)$/.test(name) ||
    /\.(?:pem|key|crt|cer|cert|der|p12|pfx|ppk|jks|keystore|kdbx|gpg)(?:\.bak)?$/.test(name) ||
    i === parts.length - 1 && /secret|credential|passwd|password|(?:private|api|access)[-_.]?key|token|service[-_.]?account/.test(name)
      && (!name.slice(1).includes(".") || /\.(?:jsonc?|ya?ml|toml|ini|txt|conf|properties|xml|csv)$/.test(name)))
}

// Inspect only what would be shown (including removed lines and context).
// Source identifiers and types aren't literal values; plain hashes aren't PEM.
const known = /-----BEGIN |-----END |:\/\/[^/\s:@]*:[^/\s@]+@|\b(?:gh[pousr]_|github_pat_|glpat-|npm_|sk-|[sr]k_live_|xox[baprs]-)[\w-]{8,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|AIza[\w-]{30,}|\b(?:bearer|basic)\s+[\w.+/~=-]{10,}/i
const assignment = /(?:secret(?:[-_]?key)?|password|passwd|pwd|token|(?:api|private|access|auth)[-_ ]?key|authorization|credentials?)["']?\s*(?::\s*string\s*)?(?::|=(?!=|>))\s*(?=(\S{1,256}))/gi
export function hasSecret(patch: string, path: string) {
  if (known.test(patch)) return true
  // Consume the header even without a JWT tail: repeated "-eyJ" must not rescan it.
  for (const m of patch.matchAll(/\beyJ[\w-]+(\.[\w-]+\.[\w-]+)?/gi)) if (m[1]) return true
  const source = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|rb|php|cs|[ch]pp|[ch])$/i.test(path)
  for (const raw of patch.split("\n")) {
    const line = raw.replace(/^[+ -]/, "").trim()
    if (/^(?:MII|b3BlbnNzaC1rZXk)[a-z0-9+/]{32,}/i.test(line)
      || /^[a-z0-9+/]{48,76}={0,2}$/i.test(line) && !/^[a-f0-9]+$/i.test(line)) return true
    for (const [, value] of line.matchAll(assignment)) {
      if (!value || /^(?:["'`]?\$(?:\{|[a-z_])|["'`]?\{\{|["'`]{2}|(?:process\.env|os\.environ)\b)/i.test(value)) continue
      if (/^["'`]/.test(value)) return true
      if (/^(?:string|number|boolean|await|new|undefined|null|true|false)[,;]?$/.test(value)
        || source && /^[a-z_$][\w$]*(?:\.|\(|\?\.|[,;]?$)/i.test(value)) continue
      return true
    }
  }
  return false
}

function select(e: Entry, mode: string): File | undefined {
  const staged = mode === "staged", unstaged = mode === "unstaged"
  const { xy, path, skipped } = e
  if (staged && ".?".includes(xy[0]!) || unstaged && ".?".includes(xy[1]!)) return
  const oldMode = unstaged ? e.i : e.h, newMode = staged ? e.i : e.w
  const from = unstaged ? undefined : e.from
  const status = skipped === "conflict" ? "U" : from ? "R" : xy === "??" ? "?" : !oldMode && !newMode ? xy[0]! :
    oldMode === "000000" ? "A" : newMode === "000000" ? "D" : "M"
  if (!skipped && oldMode === "000000" && newMode === "000000") return
  return { path, from, status, oldMode, newMode, skipped }
}

function untracked(cwd: string, file: File, limit: number) {
  const { path } = file
  const { data, mode } = readFile(cwd, path, limit)
  const text = data.toString("utf8")
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Detect binary content by its control characters.
  if (/[\0-\x08\x0b\x0c\x0e-\x1f\ufffd]/.test(text)) throw new Skip("binary")
  file.newMode = mode
  file.added = (text.match(/\n/g)?.length ?? 0) + (text && !text.endsWith("\n") ? 1 : 0)
  file.removed = 0
  let patch = `diff --git a/${path} b/${path}\nnew file mode ${mode}\n`
  if (text) {
    patch += `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${file.added} @@\n+` + text.replace(/\n(?!$)/g, "\n+")
    if (!text.endsWith("\n")) patch += "\n\\ No newline at end of file\n"
  }
  return { patch, bytes: data.length }
}

// One literal path (or rename pair) per invocation, so a binary or secret
// hunk can be withheld without parsing or returning anyone else's patch.
async function tracked(state: State, file: File, args: string[], patch: boolean) {
  const names = file.from ? [file.from, file.path] : [file.path]
  const result = await state.git(...args, "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative",
    "--ignore-submodules=all", "-M", "--src-prefix=a/", "--dst-prefix=b/", "--numstat", "-z",
    ...patch ? ["-p"] : [], "--", ...names)
  if (!result) return // staged and working edits cancel out
  const split = result.indexOf("\0\0")
  const stat = split < 0 ? result : result.slice(0, split)
  const body = split < 0 ? "" : result.slice(split + 2)
  if (body.includes("\0")) throw new Skip("binary")
  const fields = stat.split("\0")
  let additions = 0, deletions = 0
  for (let i = 0; i < fields.length && fields[i]; i++) {
    const [added, removed, name] = fields[i]!.split("\t")
    // Even a literal pathspec could match children after a file/directory swap.
    const paths = name ? [name] : [fields[++i], fields[++i]]
    if (paths.some(path => !path || !names.includes(path))) throw new Skip("unexpected diff path")
    if (added === "-" || removed === "-") throw new Skip("binary")
    additions += Number(added)
    deletions += Number(removed)
  }
  file.added = additions
  file.removed = deletions
  return body
}

export async function allowed(cwd: string, entry: Pick<Entry, "path" | "from">, assert: Assert, ctx: Context, directory: string, project: string) {
  for (const path of [entry.path, entry.from]) {
    if (!path) continue
    const absolute = join(cwd, path)
    if (![directory, project].some(base => base !== "/" && absolute.startsWith(join(base, "/"))))
      return "outside caller location"
    try { await permit(assert, ctx, "read", relative(directory, absolute)) }
    catch (e) {
      ctx.signal?.throwIfAborted()
      const error = e as { _tag?: string; error?: { _tag?: string } }
      if (error?._tag !== "Tool.Error" || error.error?._tag !== "Permission.BlockedError") throw e
      return "read permission denied"
    }
  }
}

export async function diff(state: State, input: Input, end: number, key: Buffer,
  assert: Assert, ctx: Context, directory: string, project: string) {
  const { cwd, files, info } = state
  const { mode, paths, patch, cursor } = input
  const selected = (path: string) => !paths || paths.some(p => path === p || path.startsWith(p + "/"))
  // Check both transitions before filtering: a staged addition can still
  // expose a moved file in an unstaged hunk, even when Git didn't pair it.
  const incoming = (e: Entry) => !!e.from || /[A?]/.test(e.xy)
  const outgoing = (e: Entry) => !!e.from || e.xy.includes("D")
  const lost = files.some(e => e.from && sensitive(e.from) || e.xy.includes("D") && sensitive(e.path))
  const gained = files.some(e => incoming(e) && sensitive(e.path))
  const rows: { entry: Entry; file: File; ids: string[] }[] = []
  let truncated = false
  for (const entry of files) {
    if (!selected(entry.path) && !(entry.from && selected(entry.from))) continue
    const file = select(entry, mode)
    if (!file) continue
    if (rows.length >= 64) { truncated = true; break }
    const ids: string[] = []
    rows.push({ entry, file, ids })
    try {
      for (const path of [file.path, entry.from]) if (path) { filePath(path); checkParents(cwd, path) }
    } catch (e) { file.skipped = reason(e) }
    if (sensitive(entry.path) || entry.from && sensitive(entry.from)) file.skipped = "sensitive path"
    if (!file.skipped && (lost && incoming(entry) || gained && outgoing(entry))) file.skipped = "possible sensitive move"
    if (!file.skipped && mode === "combined" && entry.xy === "D?") file.skipped = "untracked replacement"
    if (file.skipped || file.status === "?") continue
    if (file.oldMode !== "000000") ids.push((mode === "unstaged" ? entry.index : entry.head)!)
    if (mode === "staged" && file.newMode !== "000000") ids.push(entry.index!)
  }

  // Bound even deletions and staged blobs before asking Git to render them.
  const ids = rows.flatMap(r => r.ids), sizes = new Map<string, number>()
  if (ids.length) {
    const sizesRaw = await run(cwd, end, ["cat-file", "--batch-check"], ids.join("\n") + "\n")
    for (const line of sizesRaw.toString("ascii").split("\n")) {
      const [id, type, size] = line.split(" ")
      if (id && type === "blob") sizes.set(id, Number(size))
    }
  }
  const args = mode === "unstaged" ? ["diff-files"] :
    ["diff-index", ...mode === "staged" ? ["--cached"] : [], info.head ?? await emptyTree(state)]
  const output: File[] = [], chunks: string[] = []
  let left = 2 * 1024 * 1024, objects = left
  for (const { entry, file, ids } of rows) {
    remaining(end)
    output.push(file)
    if (file.skipped) continue
    if (patch) file.skipped = await allowed(cwd, entry, assert, ctx, directory, project)
    if (file.skipped) continue
    try {
      let text: string | undefined
      if (file.status === "?") {
        const read = untracked(cwd, file, Math.min(fileBytes, left))
        left -= read.bytes
        text = read.patch
      } else {
        for (const id of ids) {
          const size = sizes.get(id)
          if (size === undefined || size > Math.min(objects, fileBytes)) throw new Skip("oversized, missing blob or byte limit")
          objects -= size
        }
        if (mode !== "staged" && file.newMode !== "000000") {
          const size = owned(join(cwd, file.path)).size
          if (size > Math.min(left, fileBytes)) throw new Skip("oversized or byte limit")
          left -= size
        }
        text = await tracked(state, file, args, !!patch)
        if (text === undefined) { output.pop(); continue }
      }
      if (patch && hasSecret(text, file.path)) file.skipped = "sensitive content"
      else if (patch) chunks.push(text)
    } catch (e) { file.skipped = reason(e) }
  }
  const result = { repo: info.repo, mode, files: output, truncated }
  if (!patch) return result
  const body = Buffer.from(chunks.join(""))
  const signature = createHmac("sha256", key).update(JSON.stringify([paths, result])).update(body).digest()
  const token = (position: number) => `${position}.${createHmac("sha256", key).update(signature).update(String(position)).digest("hex")}`
  const offset = cursor ? Number(cursor.split(".")[0]) : 0
  if (cursor && (cursor !== token(offset) || offset >= body.length))
    refuse("Diff changed or cursor invalid", "Request the first page again")
  let stop = Math.min(body.length, offset + pageBytes)
  while ((body[stop]! & 0xc0) === 0x80) stop--
  return { ...result, truncated: truncated || stop < body.length,
    patch: body.toString("utf8", offset, stop), next: stop < body.length ? token(stop) : undefined }
}
