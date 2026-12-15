import { z } from 'zod'
import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import path from 'node:path'

export class Fault extends Error {
  constructor(public code: number, message: string) { super(message) }
}
export function fail(message: string, code = 3): never { throw new Fault(code, message) }
export const agents = ['codex', 'claude', 'opencode'] as const
export const agent = z.enum(agents)
export type Agent = z.infer<typeof agent>
export type Scope = 'project' | 'user'
export const id = z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
export const digest = z.string().regex(/^[a-f0-9]{64}$/)
export const commit = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
export const ref = z.string().min(1).max(200).regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/).refine(v => !v.includes('..') && !v.includes('//') && !v.endsWith('/') && !v.split('/').some(s => s.startsWith('.') || s.endsWith('.') || s.endsWith('.lock')))
export const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
export const json = (v: unknown) => JSON.stringify(v, null, 2) + '\n'
export const fold = (v: string) => v.normalize('NFC').toUpperCase().toLowerCase()
export const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
export const unique = <T extends string>(x: readonly T[]) => [...new Set(x)].sort(order)
export const same = (a: unknown, b: unknown) => json(a) === json(b)
export function segment(s: string) {
  return s.length > 0 && s.length <= 120 && s === s.normalize('NFC') && s !== '.' && s !== '..' &&
    !/[\\/:*?"<>|\u0000-\u001f\u007f]/u.test(s) && !/[ .]$/u.test(s) &&
    !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(?:\.|$)/i.test(s) &&
    fold(s) !== '.git' && !fold(s).startsWith('.agenthub-') &&
    !/^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)|.*\.(?:pem|pfx|p12|key))$/i.test(s)
}
export const relative = z.string().max(400).refine(v => v.split('/').every(segment), 'Expected a safe relative path using /')
export function https(input: string): string {
  let u: URL
  try { u = new URL(input) } catch { fail('Expected a public HTTPS URL') }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || u.port ||
      !u.hostname.includes('.') || u.hostname.endsWith('.') || /\.(?:local|localhost|internal|test|invalid)$/i.test(u.hostname) ||
      isIP(u.hostname) || /[%\\\s]/u.test(input) || !/^https:\/\/[^/@?#]+(?:\/[A-Za-z0-9._~/-]*)?$/u.test(input) ||
      input.split('/').some(s => s === '.' || s === '..'))
    fail('Expected a credential-free public HTTPS URL without query, fragment, or encoded path')
  return u.href
}
const url = z.string().max(500).refine(v => { try { https(v); return true } catch { return false } }, 'Expected safe public HTTPS URL')
export const source = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('local'), path: relative }),
  z.strictObject({ type: z.literal('git'), url, ref: ref.optional(), path: relative.optional() }),
])
export type Source = z.infer<typeof source>
const targets = z.array(agent).min(1).max(3).refine(a => new Set(a).size === a.length)
const request = z.strictObject({ id, source, targets, expectedDigest: digest.optional() })
const resolved = z.strictObject({ id, source, digest, commit: commit.optional(), path: z.union([relative,z.literal('.')]).optional(), version: z.string().max(160).optional() })
export const manifest = z.strictObject({ schema: z.literal(1), targets, skills: z.array(request).max(96) })
export const lockfile = z.strictObject({ schema: z.literal(1), manifestDigest: digest, skills: z.array(resolved).max(96) })
export const catalog = z.strictObject({ schema: z.literal(1), skills: z.array(z.strictObject({ id, description: z.string().min(1).max(1024), source, digest: digest.optional() })).max(1024) })
export const bundle = z.strictObject({ schema: z.literal(1), manifest, lockfile })
export type Manifest = z.infer<typeof manifest>
export type Lock = z.infer<typeof lockfile>
export type Entry = z.infer<typeof resolved>
export type Request = z.infer<typeof request>
export function parse<T>(shape: z.ZodType<T>, data: unknown, label: string): T {
  const result = shape.safeParse(data)
  if (!result.success) fail(label + ': ' + result.error.issues.map(i => (i.path.length ? i.path.join('.') + ': ' : '') + (i.path[0] === 'schema' ? 'Unsupported schema; use a compatible AgentHub version' : i.message)).join('; '))
  return result.data
}
export function decode(s: Buffer) { return new TextDecoder('utf-8', { fatal: true }).decode(s) }
export function data(s: Buffer, label: string): unknown {
  try { return JSON.parse(decode(s)) } catch { return fail(label + ': invalid UTF-8 JSON') }
}
export function within(root: string, p: string) {
  const d = path.relative(root, p)
  return d !== '' && !path.isAbsolute(d) && d !== '..' && !d.startsWith('..' + path.sep)
}
export function projectPath(root: string, s: string) {
  const p = path.resolve(root, ...parse(relative, s, 'Source path').split('/'))
  if (!within(root, p)) fail('Path falls outside the project')
  return p
}
export function normalized(m: Manifest): Manifest {
  return { schema: 1, targets: unique(m.targets), skills: [...m.skills].map(s => ({ ...s, targets: unique(s.targets) })).sort((a,b) => order(a.id,b.id)) }
}
export function makeLock(m: Manifest, entries: Entry[]): Lock {
  return { schema: 1, manifestDigest: sha(json(normalized(m))), skills: [...entries].sort((a,b) => order(a.id,b.id)) }
}
export function verify(m: Manifest, lock: Lock) {
  if (lock.manifestDigest !== makeLock(m, []).manifestDigest || new Set(m.skills.map(s => s.id)).size !== m.skills.length ||
      new Set(lock.skills.map(s => s.id)).size !== lock.skills.length || m.skills.length !== lock.skills.length)
    fail('Lock data do not match the manifest; restore the committed pair or run sync without --locked')
  for (const s of m.skills) {
    const l = lock.skills.find(x => x.id === s.id)
    if (!l || !same(s.source, l.source) || (s.expectedDigest && s.expectedDigest !== l.digest) ||
        (l.source.type === 'git' ? !l.commit || !l.path : l.commit !== undefined || l.path !== undefined))
      fail('Inconsistent lock entry for ' + s.id)
  }
}
