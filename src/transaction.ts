import fs from 'node:fs'
import os from 'node:os'
import { setImmediate as yieldLoop } from 'node:timers/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import lockfile from 'proper-lockfile'
import { z } from 'zod'
import { data, fail, fold, json, order, parse, relative, sha } from './model.js'
import { bytes, collision, durableWrite, guard, image, mkdir, place, signature, stat, type Image } from './files.js'

type Change = { path: string, before: Image, after: Image }
type Step = { path: string, before: string | null, after: string | null, snapshot: Packed }
const packed = z.union([
  z.null(),
  z.strictObject({ type: z.literal('file'), bytes: z.string() }),
  z.strictObject({ type: z.literal('tree'), items: z.array(z.strictObject({ path: relative, bytes: z.string().nullable(), executable: z.boolean().optional() })).max(1024) }),
])
type Packed = z.infer<typeof packed>
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const uuid = z.uuid()
const journalSchema = z.strictObject({ schema: z.literal(1), id: uuid, label: z.string(), steps: z.array(z.strictObject({
  path: z.string(), before: hash.nullable(), after: hash.nullable(), snapshot: packed,
})).max(400), created: z.array(z.string()).max(2000) })
type Journal = z.infer<typeof journalSchema>
function pack(i: Image): Packed {
  if (!i) return null
  return i.type === 'file' ? { type: 'file', bytes: i.bytes.toString('base64') } :
    { type: 'tree', items: i.items.map(f => ({ ...f, bytes: f.bytes?.toString('base64') ?? null })) }
}
function unpack(p: Packed): Image {
  if (!p) return null
  return p.type === 'file' ? { type: 'file', bytes: Buffer.from(p.bytes,'base64') } :
    { type: 'tree', items: p.items.map(f => ({ ...f, bytes: f.bytes === null ? null : Buffer.from(f.bytes,'base64') })) }
}
const cap = 80 * 1024 * 1024
function load(p: string) { return parse(journalSchema, data(bytes(p,cap), 'Journal'), 'Journal') }
function temporary(s: Step, id: string, suffix: string) {
  return path.join(path.dirname(s.path), '.agenthub-' + id + '-' + sha(s.path).slice(0,12) + '-' + suffix)
}
function atomic(p: string, value: string) {
  const temp = p + '.' + randomUUID() + '.tmp'
  durableWrite(temp, Buffer.from(value))
  fs.renameSync(temp, p)
}
export function lockInfo(state: string) {
  return stat(path.join(state,'pending.json')) ? 'Interrupted or in-progress operation. Use doctor --recover when no writer is active.' : null
}
export async function locked<T>(state: string, fn: (check: () => void) => Promise<T>): Promise<T> {
  mkdir(state)
  const lockPath = path.join(state, 'writer.lock')
  guard(lockPath)
  let compromised = false
  let release
  try {
    release = await lockfile.lock(state, { realpath: true, lockfilePath: lockPath, stale: 20_000, update: 5_000,
      retries: 0, onCompromised: () => { compromised = true } })
  } catch { return fail('Another AgentHub writer is active or its lock has not expired; retry after 20 seconds', 4) }
  const check = () => { if (compromised) fail('Writer lock was compromised; run doctor --recover', 4) }
  try { return await fn(check) } finally { if (!compromised) await release() }
}
export function plan(p: string, after: Image): Change { return { path: p, before: image(p), after } }
export function preview(changes: Change[]) {
  return changes.filter(c => signature(c.before) !== signature(c.after)).map(c => ({
    path: c.path, change: c.before ? c.after ? 'replace' : 'remove' : 'create',
    before: signature(c.before), after: signature(c.after),
  }))
}
function missingParents(changes: Change[]) {
  const set = new Set<string>()
  for (const c of changes) {
    let dir = path.dirname(c.path)
    while (!stat(dir)) { set.add(dir); dir = path.dirname(dir) }
  }
  return [...set].sort((a,b) => a.length - b.length || order(a,b))
}
function removeTemp(p: string) {
  guard(p)
  if (stat(p)) {
    if (stat(p)?.isDirectory()) image(p)
    fs.rmSync(p, { recursive: true, force: true })
  }
}
function validate(j: Journal, allowed: (p: string) => boolean) {
  const paths = new Set<string>()
  for (const s of j.steps) {
    if (path.resolve(s.path) !== s.path || !allowed(s.path) || paths.has(s.path) || signature(unpack(s.snapshot)) !== s.before)
      fail('Journal cannot be applied to these roots or snapshots are damaged; use the original scope and root options', 4)
    guard(s.path)
    paths.add(s.path)
  }
  for (const dir of j.created) {
    if (path.resolve(dir) !== dir || !j.steps.some(s => {
      const rel = path.relative(dir, s.path)
      return rel && !rel.startsWith('..') && !path.isAbsolute(rel)
    })) fail('Unsafe journal directory', 4)
  }
}
function restore(j: Journal) {
  for (const s of j.steps) {
    const current = signature(image(s.path))
    const b = signature(image(temporary(s,j.id,'before')))
    if ((b !== null && b !== s.before) || (current !== s.before && current !== s.after && !(current === null && b === s.before)))
      fail('Recovery stopped at subsequent changes: ' + s.path + '. Save your edits elsewhere before restoring the journal.', 4)
  }
  for (const s of [...j.steps].reverse()) {
    const backup = temporary(s,j.id,'before')
    const current = signature(image(s.path))
    if (current !== s.before) {
      if (current !== null) {
        const trash = temporary(s,j.id,'undo')
        if (stat(trash)) fail('Recovery staging path already exists: ' + trash,4)
        fs.renameSync(s.path,trash)
      }
      if (s.before !== null) {
        if (signature(image(backup)) !== s.before) fail('Recovery backup is missing for ' + s.path,4)
        fs.renameSync(backup,s.path)
      }
    }
    for (const label of ['before','after','undo']) removeTemp(temporary(s,j.id,label))
  }
  for (const dir of [...j.created].reverse()) {
    guard(dir)
    if (stat(dir)?.isDirectory() && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir)
  }
}
function cleanup(j: Journal) {
  for (const s of j.steps) {
    removeTemp(temporary(s,j.id,'before'))
    removeTemp(temporary(s,j.id,'after'))
  }
}
export function recover(state: string, history: string, allowed: (p: string) => boolean) {
  const pending = path.join(state,'pending.json')
  let restored: string | null = null
  if (stat(pending)) {
    const j = load(pending)
    validate(j, allowed)
    restore(j)
    fs.unlinkSync(pending)
    restored = j.id
  }
  const cleaned: string[] = []
  if (stat(history)) {
    guard(history)
    for (const n of fs.readdirSync(history).filter(n => n.endsWith('.json'))) {
      const f = path.join(history,n)
      if (stat(f+'.done')) continue
      const j = load(f)
      validate(j,allowed)
      cleanup(j)
      durableWrite(f+'.done',Buffer.alloc(0))
      cleaned.push(j.id)
    }
  }
  return { restored, cleaned }
}
export function operations(history: string) {
  guard(history)
  if (!stat(history)) return []
  return fs.readdirSync(history).filter(n => /^[a-f0-9-]+\.json$/.test(n)).map(n => {
    const f = path.join(history,n), j = load(f)
    return { id:j.id, command:j.label, date:fs.statSync(f).mtime.toISOString(), cleanupPending:!stat(f+'.done') }
  }).sort((a,b) => order(b.date,a.date))
}
export function rollbackPlan(history: string, id: string, allowed: (p: string) => boolean) {
  const f = path.join(history,parse(uuid,id,'Operation ID')+'.json')
  if (!stat(f)) fail('Unknown operation; run doctor --history')
  const j = load(f)
  validate(j,allowed)
  return j.steps.map(s => {
    const before = image(s.path)
    if (signature(before) !== s.after) fail('Subsequent change prevents rollback: ' + s.path, 4)
    return { path:s.path, before, after:unpack(s.snapshot) }
  })
}
export async function transact(state: string, history: string, label: string, changes: Change[], check: () => void, allowed: (p: string) => boolean, inputs: () => void) {
  const pending = path.join(state,'pending.json')
  if (stat(pending)) fail(lockInfo(state)!,4)
  const dirty = changes.filter(c => signature(c.before) !== signature(c.after))
  if (!dirty.length) return null
  if (dirty.length > 400) fail('Transaction exceeds 400 writes; split into smaller operations')
  const j: Journal = { schema:1, id:randomUUID(), label, created:missingParents(dirty),
    steps:dirty.map(c => ({ path:c.path, before:signature(c.before), after:signature(c.after), snapshot:pack(c.before) })) }
  validate(j,allowed)
  const journal = json(j)
  const incoming = dirty.reduce((n,c) => n + (c.after?.type === 'file' ? c.after.bytes.length :
    c.after?.type === 'tree' ? c.after.items.reduce((m,f) => m + (f.bytes?.length ?? 0),0) : 0),0)
  if (Buffer.byteLength(journal) > cap || incoming > cap) fail('Transaction snapshot or staged data exceed 80 MiB; split it')
  for (const c of changes) if (signature(image(c.path))!==signature(c.before)) fail('Stale plan: '+c.path,4)
  mkdir(history)
  check()
  atomic(pending,journal)
  const committed = path.join(history,j.id+'.json')
  let committedOnDisk = false
  try {
    for (const dir of j.created) mkdir(dir)
    for (const [i,s] of j.steps.entries()) {
      await yieldLoop()
      check()
      if (dirty[i].after) place(temporary(s,j.id,'after'),dirty[i].after!)
      if (signature(image(temporary(s,j.id,'after'))) !== s.after) fail('Staging check failed for ' + s.path)
    }
    for (const c of changes) if (signature(image(c.path)) !== signature(c.before)) fail('Stale plan: ' + c.path,4)
    check()
    inputs()
    for (const [i,s] of j.steps.entries()) {
      await yieldLoop()
      check()
      guard(s.path)
      collision(path.dirname(s.path),path.basename(s.path))
      if (signature(image(s.path)) !== s.before) fail('Stale plan: ' + s.path,4)
      if (s.before !== null) fs.renameSync(s.path,temporary(s,j.id,'before'))
      if (s.after !== null) fs.renameSync(temporary(s,j.id,'after'),s.path)
      if (process.env.AGENTHUB_TEST === '1' && i+1 === Number(process.env.AGENTHUB_TEST_AFTER)) {
        if (process.env.AGENTHUB_TEST_MODE === 'exit') process.kill(process.pid,'SIGKILL')
        if (process.env.AGENTHUB_TEST_MODE === 'pause') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,6000)
        else fail('Injected write failure',6)
      }
    }
    fs.renameSync(pending,committed)
    committedOnDisk = true
    cleanup(j)
    durableWrite(committed+'.done',Buffer.alloc(0))
    return j.id
  } catch (e) {
    if (committedOnDisk) fail('Operation committed as '+j.id+' but cleanup failed; run doctor --recover',4)
    try { check(); restore(j); fs.unlinkSync(pending) }
    catch { fail('Operation interrupted; retained journal. Run doctor --recover with the original scope and roots.',4) }
    throw e
  }
}

export async function lockedRoots<T>(roots: string[], check: () => void, fn: (check: () => void) => T | Promise<T>) {
  const base = process.env.AGENTHUB_TEST === '1' && process.env.AGENTHUB_TEST_LOCK_HOME
    ? path.resolve(process.env.AGENTHUB_TEST_LOCK_HOME)
    : path.join(fs.realpathSync.native(os.tmpdir()),'agenthub-locks-'+sha(os.userInfo().username).slice(0,16))
  const keys = [...new Set(roots.map(r=>sha(process.platform==='win32'?fold(path.resolve(r)):path.resolve(r))))].sort(order)
  async function next(i: number, previous: () => void): Promise<T> {
    if (i===keys.length) return fn(previous)
    return locked(path.join(base,keys[i]),current=>next(i+1,()=>{previous();current()}))
  }
  return next(0,check)
}