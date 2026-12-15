import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import { get } from 'node:https'
import { decode, fail, https, parse, projectPath, relative, segment, commit, ref, fold, order, type Entry, type Source } from './model.js'
import { bytes, guard, maxBytes, maxFiles, metadata, signature, tree, type Item } from './files.js'

export function packageFrom(items: Item[]) {
  const meta = metadata(items)
  const hash = signature({ type: 'tree', items })!
  return { items, meta, digest: hash }
}
export type Skill = ReturnType<typeof packageFrom>
export function local(dir: string, selection?: string): Skill {
  guard(dir)
  if (selection) dir = projectPath(dir, selection)
  const skill = packageFrom(tree(dir))
  if (path.basename(dir) !== skill.meta.name) fail('SKILL.md: name must match directory ' + path.basename(dir))
  return skill
}
export function findSkills(dir: string): string[] {
  const hits: string[] = []
  let count = 0
  function walk(current: string, prefix: string, depth: number) {
    guard(current)
    const entries = fs.readdirSync(current, { withFileTypes: true })
    if (entries.some(x => x.name === 'SKILL.md')) { hits.push(prefix); return }
    if (depth >= 12) return
    for (const e of entries) if (e.isDirectory() && segment(e.name) && !['node_modules', '.agenthub'].includes(e.name)) {
      if (++count > 2048) fail('Too many directories; select the skill path explicitly')
      walk(path.join(current, e.name), prefix ? prefix + '/' + e.name : e.name, depth + 1)
    }
  }
  walk(dir, '', 0)
  return hits.sort(order)
}
async function publicAddress(host: string) {
  let records
  try { records = await lookup(host, { family: 4, all: true }) } catch { return fail('Could not resolve public HTTPS host', 5) }
  const valid = records.every(({ address }) => {
    const [a,b,c] = address.split('.').map(Number)
    return a > 0 && a < 224 && ![10,127].includes(a) &&
      !(a === 100 && b >= 64 && b < 128) && !(a === 169 && b === 254) &&
      !(a === 172 && b >= 16 && b < 32) && !(a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) &&
      !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) && !(a === 203 && b === 0 && c === 113)
  })
  if (!records.length || !valid) fail('HTTPS sources must resolve only to public IPv4 addresses', 5)
  return records[0].address
}
export async function download(input: string): Promise<Buffer> {
  const url = new URL(https(input))
  const ip = await publicAddress(url.hostname)
  return new Promise((resolve, reject) => {
    const request = get(url, { family: 4, lookup: (_host, opts, cb) => {
      if (opts.all) (cb as unknown as (e: null, a: { address: string, family: number }[]) => void)(null, [{ address: ip, family: 4 }])
      else cb(null, ip, 4)
    }, signal: AbortSignal.timeout(15_000), agent: false }, res => {
      if (res.statusCode !== 200 || Number(res.headers['content-length']) > 1024 * 1024) {
        res.destroy()
        try { fail('Catalog download refused: redirects, oversized indexes and non-200 responses are not accepted', 5) } catch (e) { reject(e) }
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (b: Buffer) => {
        size += b.length
        if (size > 1024 * 1024) res.destroy(new Error('size'))
        else chunks.push(b)
      })
      res.on('end', () => resolve(Buffer.concat(chunks)))
      res.on('error', () => reject(new Error('Catalog response interrupted or exceeds 1 MiB')))
    })
    request.on('error', () => reject(new Error('Catalog HTTPS request failed')))
  }).catch((e: unknown) => fail(e instanceof Error ? e.message : 'Catalog download failed', 5)) as Promise<Buffer>
}
async function git(root: string, args: string[], max = 1024 * 1024, monitor = false): Promise<Buffer> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|TMP|TEMP|LANG)$/i.test(k)))
  Object.assign(env, { HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: root, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: path.join(root, 'empty-config'), GIT_CONFIG_GLOBAL: path.join(root, 'empty-config'),
    GIT_TERMINAL_PROMPT: '0', GIT_PROTOCOL_FROM_USER: '0', GIT_ALLOW_PROTOCOL: 'https', GIT_LFS_SKIP_SMUDGE: '1',
    GIT_NO_LAZY_FETCH: '1', GCM_INTERACTIVE: 'never', LC_ALL: 'C' })
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'core.hooksPath=' + path.join(root, 'no-hooks'),
      '-c', 'credential.helper=', '-c', 'http.followRedirects=false', '-c', 'protocol.file.allow=never',
      '-c', 'http.proxy=', '-c', 'http.lowSpeedLimit=1024', '-c', 'http.lowSpeedTime=12', '-c', 'transfer.fsckObjects=true', '-c', 'fetch.fsckObjects=true',
      '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...args], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    const chunks: Buffer[] = []
    let size = 0, reason = ''
    const stop = (why: string) => { reason ||= why; child.kill('SIGKILL') }
    const timer = setTimeout(() => stop('Git command exceeded 40 seconds'), 40_000)
    const disk = monitor ? setInterval(() => {
      let size = 0, count = 0
      function measure(p: string) {
        for (const e of fs.readdirSync(p, { withFileTypes: true })) {
          const f = path.join(p,e.name)
          if (++count > 8000) throw new Error('count')
          if (e.isDirectory()) measure(f)
          else size += fs.statSync(f, { throwIfNoEntry: false })?.size ?? 0
          if (size > 48 * 1024 * 1024) throw new Error('capacity')
        }
      }
      try { measure(root) } catch { stop('Git temporary fetch exceeded its disk or file budget') }
    }, 75) : undefined
    child.stdout.on('data', (b: Buffer) => {
      size += b.length
      if (size > max) stop('Git output or bundle file exceeds its byte limit')
      else chunks.push(b)
    })
    child.on('error', () => { reason = 'Git is unavailable; install Git or use a local skill' })
    child.on('close', code => {
      clearTimeout(timer)
      clearInterval(disk)
      if (code === 0 && !reason) resolve(Buffer.concat(chunks))
      else { try { fail(reason || 'Git could not read the public HTTPS repository or requested ref; check the URL, revision and TLS access', 5) } catch (e) { reject(e) } }
    })
  })
}
export async function resolveGit(source: Extract<Source,{type:'git'}>, exact?: Entry) {
  const url = new URL(https(source.url))
  const ip = await publicAddress(url.hostname)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-fetch-'))
  try {
    await git(root, ['init', '--bare', '--template='])
    const revision = exact?.commit ?? source.ref ?? 'HEAD'
    parse(ref, revision, 'Git ref')
    await git(root, ['-c', 'http.curloptResolve=' + url.hostname + ':443:' + ip,
      'fetch', '--depth=1', '--filter=blob:limit=16777217', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance',
      '--', url.href, revision], 65_536, true)
    const resolved = parse(commit, decode(await git(root,['rev-parse','--verify','FETCH_HEAD^{commit}'])).trim(), 'Git commit')
    if (exact?.commit && exact.commit !== resolved) fail('Git returned a different commit than the lockfile')
    const rows = decode(await git(root,['ls-tree','-rz','--full-tree',resolved], 4 * 1024 * 1024))
      .split('\0').filter(Boolean).map(row => {
        const tab = row.indexOf('\t')
        const [mode, kind, hash] = row.slice(0,tab).split(' ')
        return { mode, kind, hash, name: row.slice(tab+1) }
      })
    const candidates = rows.filter(r => r.name.endsWith('/SKILL.md') || r.name === 'SKILL.md')
      .map(r => r.name === 'SKILL.md' ? '' : r.name.slice(0,-9))
    const select = exact?.path === '.' ? '' : exact?.path ?? source.path
    if (!select && candidates.length > 1) fail('Repository has multiple skills; pass --skill with the repository-relative directory')
    const skillPath = select ?? candidates[0]
    if (skillPath === undefined || !candidates.includes(skillPath)) fail('Selected Git directory does not contain SKILL.md')
    if (skillPath) parse(relative, skillPath, 'Git skill path')
    const rootName = skillPath ? skillPath.split('/').at(-1)! : url.pathname.replace(/\/$/,'').split('/').at(-1)!.replace(/\.git$/,'')
    const prefix = skillPath ? skillPath + '/' : ''
    const selected = rows.filter(r => r.name.startsWith(prefix))
    if (selected.length > maxFiles) fail('Git package exceeds file count')
    const dirs = new Map<string,string>()
    const items: Item[] = []
    let size = 0
    for (const row of selected) {
      const file = parse(relative, row.name.slice(prefix.length), 'Git tree path')
      if (row.kind !== 'blob' || !['100644','100755'].includes(row.mode)) fail('Git package contains a symlink, submodule or special file: ' + file)
      const oid = parse(commit, row.hash, 'Git blob hash')
      const parts = file.split('/')
      if (parts.length > 24) fail('Git package exceeds directory depth: ' + file)
      for (let i=1;i<=parts.length;i++) {
        const p = parts.slice(0,i).join('/')
        const k = fold(p)
        const found = dirs.get(k)
        if (found && (found !== p || i === parts.length)) fail('Git path collision: ' + p)
        if (!found && i < parts.length) items.push({ path:p, bytes:null })
        dirs.set(k,p)
      }
      const blob = await git(root, ['cat-file','blob',oid], maxBytes-size)
      size += blob.length
      items.push({ path:file, bytes:blob, executable: row.mode === '100755' })
      if (items.length > maxFiles) fail('Git package exceeds entry count')
    }
    const result = packageFrom(items.sort((a,b) => order(a.path,b.path)))
    if (result.meta.name !== rootName) fail('SKILL.md name must match selected Git directory or repository name')
    return { skill:result, commit:resolved, path:skillPath || '.' }
  } finally { fs.rmSync(root,{ recursive:true, force:true }) }
}
export const localIndex = (file: string) => bytes(file, 1024 * 1024)
