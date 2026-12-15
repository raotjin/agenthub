import fs from 'node:fs'
import path from 'node:path'
import { constants } from 'node:fs'
import { createHash } from 'node:crypto'
import { parseDocument, isMap } from 'yaml'
import { decode, fail, fold, id, order, parse, segment } from './model.js'

export const maxBytes = 16 * 1024 * 1024
export const maxFiles = 1024
export type Item = { path: string, bytes: Buffer | null, executable?: boolean }
export type Image = { type: 'file', bytes: Buffer } | { type: 'tree', items: Item[] } | null

export function stat(p: string) {
  try { return fs.lstatSync(p) } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e }
}
export function guard(p: string, leaf = true) {
  p = path.resolve(p)
  const parent = path.dirname(p)
  if (parent !== p) guard(parent)
  if (!leaf) return
  const s = stat(p)
  if (s && (s.isSymbolicLink() || (!s.isDirectory() && !s.isFile()) || (s.isFile() && s.nlink !== 1)))
    fail('Unsafe link or special file: ' + p)
  if (s && path.normalize(fs.realpathSync.native(p)).toLowerCase() !== path.normalize(p).toLowerCase())
    fail('Path uses a redirected or aliased component: ' + p)
}
export function bytes(p: string, max = maxBytes) {
  guard(p)
  const fd = fs.openSync(p, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const s = fs.fstatSync(fd)
    if (!s.isFile() || s.nlink !== 1 || s.size > max) fail('Unsafe or oversized file: ' + p)
    const b = Buffer.alloc(s.size + 1)
    let off = 0, n: number
    while (off < b.length && (n = fs.readSync(fd, b, off, b.length - off, null))) off += n
    if (off !== s.size) fail('File changed while reading: ' + p, 4)
    return b.subarray(0, off)
  } finally { fs.closeSync(fd) }
}
export function mkdir(p: string) {
  guard(p)
  fs.mkdirSync(p, { recursive: true, mode: 0o700 })
  guard(p)
}
export function tree(root: string): Item[] {
  guard(root)
  if (!stat(root)?.isDirectory()) fail('Expected a skill directory: ' + root)
  let total = 0
  const items: Item[] = []
  function scan(dir: string, prefix: string, depth: number) {
    if (depth > 24) fail('Skill exceeds directory depth: ' + prefix)
    const seen = new Set<string>()
    for (const n of fs.readdirSync(dir).sort(order)) {
      const rel = prefix ? prefix + '/' + n : n
      if (!segment(n) || rel.length > 400 || seen.has(fold(n))) fail('Unsafe or case-colliding package path: ' + rel)
      seen.add(fold(n))
      if (items.length >= maxFiles) fail('Skill exceeds file count')
      const p = path.join(dir, n)
      guard(p)
      const s = stat(p)
      if (!s) fail('Package changed while reading: ' + rel, 4)
      if (s.isDirectory()) { items.push({ path: rel, bytes: null }); scan(p, rel, depth + 1) }
      else {
        const b = bytes(p, maxBytes - total)
        total += b.length
        items.push({ path: rel, bytes: b, executable: process.platform !== 'win32' && !!(s.mode & 0o111) })
      }
    }
  }
  scan(root, '', 0)
  return items.sort((a,b) => order(a.path,b.path))
}
export function signature(image: Image): string | null {
  if (!image) return null
  const h = createHash('sha256').update(image.type + '\0')
  if (image.type === 'file') return h.update(image.bytes).digest('hex')
  for (const i of [...image.items].sort((a,b) => order(a.path,b.path))) {
    h.update(i.path + '\0' + (i.bytes ? 'f' + i.bytes.length : 'd') + '\0')
    if (i.bytes) h.update(i.bytes)
  }
  return h.digest('hex')
}
export function image(p: string): Image {
  guard(p)
  const s = stat(p)
  return !s ? null : s.isDirectory() ? { type: 'tree', items: tree(p) } : { type: 'file', bytes: bytes(p) }
}
export const file = (s: string): Image => ({ type: 'file', bytes: Buffer.from(s) })
export function durableWrite(p: string, b: Buffer, executable = false) {
  const fd = fs.openSync(p, 'wx', executable ? 0o755 : 0o644)
  try { fs.writeFileSync(fd, b); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}
export function place(p: string, i: NonNullable<Image>) {
  guard(p)
  if (stat(p)) fail('Refusing to overwrite: ' + p, 4)
  if (i.type === 'file') durableWrite(p, i.bytes)
  else {
    fs.mkdirSync(p, { mode: 0o755 })
    for (const item of i.items) {
      const target = path.join(p, ...item.path.split('/'))
      if (item.bytes === null) fs.mkdirSync(target, { mode: 0o755 })
      else durableWrite(target, item.bytes, item.executable)
    }
  }
}
export function metadata(items: Item[]) {
  const f = items.find(i => i.path === 'SKILL.md')?.bytes
  if (!f || f.length > 256 * 1024) fail('SKILL.md: missing or exceeds 256 KiB')
  let s: string
  try { s = decode(f) } catch { return fail('SKILL.md: expected UTF-8') }
  const lines = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u.exec(s)
  if (!lines || lines[1].length > 32_768) fail('SKILL.md: expected bounded YAML frontmatter between --- lines')
  const d = parseDocument(lines[1], { schema: 'core', uniqueKeys: true, strict: true })
  if (d.errors.length || d.warnings.length || !isMap(d.contents)) fail('SKILL.md: malformed or unsupported YAML frontmatter')
  let value: Record<string, unknown>
  try { value = d.toJS({ maxAliasCount: 0 }) as Record<string, unknown> } catch { return fail('SKILL.md: aliases are not allowed') }
  const name = parse(id, value.name, 'SKILL.md name')
  const description = value.description
  if (typeof description !== 'string' || !description.trim() || description.length > 1024)
    fail('SKILL.md: description must be a nonempty string, at most 1024 characters')
  for (const field of ['license', 'allowed-tools', 'compatibility']) {
    const v = value[field]
    if (v !== undefined && (typeof v !== 'string' || !v.trim() || (field === 'compatibility' && v.length > 500)))
      fail('SKILL.md: invalid ' + field)
  }
  const m = value.metadata
  if (m !== undefined && (!m || typeof m !== 'object' || Array.isArray(m) || Object.values(m).some(v => typeof v !== 'string')))
    fail('SKILL.md: metadata must map strings to strings')
  const v = (m as Record<string, string> | undefined)?.version
  const version = v && /^[A-Za-z0-9.+_-]{1,160}$/u.test(v) ? v : undefined
  return { name, description, version, fields: Object.keys(value).sort(order), value }
}
export function collision(root: string, name: string) {
  guard(root)
  if (!stat(root)) return
  if (!stat(root)?.isDirectory()) fail('Expected a directory: ' + root, 4)
  const hit = fs.readdirSync(root).find(n => n !== name && fold(n) === fold(name))
  if (hit) fail('Case-folding collision: ' + path.join(root, hit) + ' versus ' + name, 4)
}
