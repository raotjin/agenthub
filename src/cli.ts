#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import {
  agent, agents, bundle, catalog, data, digest, fail, Fault, fold, https, id, json, lockfile, makeLock,
  manifest, normalized, order, parse, projectPath, ref, relative, same, sha, unique, verify, within,
  type Agent, type Entry, type Manifest, type Request, type Scope, type Source,
} from './model.js'
import { adapters, destination, home, locations, rootEntries } from './adapters.js'
import { bytes, collision, file, guard, image, signature, stat, type Image } from './files.js'
import { download, findSkills, local, localIndex, packageFrom, resolveGit, type Skill } from './sources.js'
import { locked, lockInfo, lockedRoots, operations, plan, preview, recover, rollbackPlan, transact } from './transaction.js'

const help: Record<string,string> = {
  init:'init --agent codex,claude,opencode',
  discover:'discover --agent codex,claude,opencode [--project DIR | --user]',
  catalog:'catalog add NAME INDEX | list | remove NAME',
  search:'search TEXT [--catalog NAME]',
  inspect:'inspect SOURCE [--skill DIR] [--ref REF] [--agent LIST] [--show]',
  validate:'validate SOURCE [--skill DIR] [--ref REF] [--agent LIST]',
  add:'add SOURCE [--agent LIST] [--skill DIR] [--ref REF] [--expect-digest HASH] [--import] [--adopt]',
  list:'list [--agent LIST]',
  doctor:'doctor [--agent LIST] [--history | --recover]',
  sync:'sync [--locked] [--offline] [--prune --apply]',
  update:'update ID [--ref REF] [--expect-digest HASH] [--apply]',
  remove:'remove ID [--agent LIST]',
  rollback:'rollback OPERATION',
  export:'export',
  import:'import BUNDLE [--apply] [--offline]',
}
const bool = { type:'boolean' } as const
const str = { type:'string' } as const
const opts = { help:bool, json:bool, 'dry-run':bool, user:bool, project:str, agent:{...str,multiple:true}, root:{...str,multiple:true},
  skill:str, ref:str, adopt:bool, import:bool, locked:bool, offline:bool, prune:bool, apply:bool, catalog:str,
  'expect-digest':str, show:bool, recover:bool, history:bool } as const
const flags: Record<string,string[]> = {
  init:['agent'], discover:['agent'], catalog:[], search:['catalog'], inspect:['agent','skill','ref','show'], validate:['agent','skill','ref'],
  add:['agent','skill','ref','expect-digest','adopt','import'], list:['agent'], doctor:['agent','recover','history'],
  sync:['locked','offline','prune','apply'], update:['ref','expect-digest','apply'], remove:['agent'], rollback:[],
  export:[], import:['apply','offline'],
}
const owner = z.strictObject({ id, agent, root:z.string(), digest })
const ownersSchema = z.strictObject({ schema:z.literal(1), deployments:z.array(owner).max(288) })
type Owner = z.infer<typeof owner>
const indices = z.strictObject({ schema:z.literal(1), indexes:z.array(z.strictObject({ id, kind:z.enum(['file','https']), location:z.string() })).max(32) })
type Index = z.infer<typeof indices>['indexes'][number]
const globalFlags = new Set(['help','json','dry-run','project','user','root'])

function projectRoot(start: string, explicit?: string) {
  if (explicit) {
    const p = path.resolve(explicit)
    guard(p)
    if (!stat(p)?.isDirectory()) fail('Project directory does not exist: '+p,2)
    return p
  }
  let p = start, repository: string | undefined
  while (true) {
    if (stat(path.join(p,'agenthub.json'))) return p
    if (stat(path.join(p,'.git'))) { repository = p; break }
    const up = path.dirname(p)
    if (up === p) break
    p = up
  }
  return repository ?? start
}
function read<T>(schema: z.ZodType<T>, p: string) { return parse(schema,data(bytes(p),path.basename(p)),path.basename(p)) }
function take<T>(schema: z.ZodType<T>, p: string): T | undefined { guard(p); return stat(p) ? read(schema,p) : undefined }
const treeImage = (skill: Skill): Image => ({type:'tree',items:skill.items})
const sortOwners = (v: Owner[]) => v.sort((a,b) => order(a.id,b.id) || order(a.agent,b.agent))
const output = (v:unknown, machine:boolean) => process.stdout.write(json(machine ? { ok:true,result:v } : v))

async function run(argv: string[]) {
  let args
  try { args = parseArgs({args:argv, options:opts, allowPositionals:true, strict:true}) }
  catch (e) { return fail((e as Error).message.replace(/https?:\/\/\S+/g,'[URL]') + '; see agenthub --help',2) }
  const [cmd,...pos] = args.positionals
  const o = args.values
  if (cmd && !Object.hasOwn(help,cmd)) fail('Unknown command; see agenthub --help',2)
  if (!cmd || o.help) {
    const result = { name:'AgentHub', usage:cmd ? ['agenthub '+help[cmd]] : Object.values(help).map(x => 'agenthub '+x),
      options:'--json --dry-run --project DIR (default scope) | --user; repeat --root AGENT=DIR for overrides. claude-code is an alias for claude. See README for exit codes.' }
    if (o.json) output(result,true)
    else console.log(result.usage.join('\n')+'\n\n'+result.options)
    return
  }
  for (const k of Object.keys(o)) if (!globalFlags.has(k) && !flags[cmd].includes(k)) fail('Unsupported option --'+k+' for '+cmd,2)
  const one = ['inspect','validate','add','update','remove','rollback','import'].includes(cmd)
  if ((one && pos.length !== 1) || (!one && !['catalog','search'].includes(cmd) && pos.length)) fail('Usage: agenthub '+help[cmd],2)
  if (o.user && o.project) fail('--user and --project are mutually exclusive',2)
  if (o.history && o.recover) fail('Choose --history or --recover',2)
  if (o.prune && !o.apply && !o['dry-run']) fail('Preview with sync --prune --dry-run, then confirm with sync --prune --apply',2)
  const dry = Boolean(o['dry-run']) || (['import','update'].includes(cmd) && !o.apply)
  if (o.recover && dry) fail('Recovery cannot be simulated; run doctor to inspect the pending transaction',2)
  const parseAgent = (s:string) => parse(agent,s === 'claude-code' ? 'claude' : s,'Agent')
  const chosen = unique((o.agent ?? []).flatMap(s => s.split(',').map(parseAgent)))
  const overrides: Partial<Record<Agent,string>> = {}
  for (const entry of o.root ?? []) {
    const i = entry.indexOf('=')
    if (i <= 0 || !entry.slice(i+1)) fail('--root expects AGENT=DIR',2)
    const who = parseAgent(entry.slice(0,i))
    if (overrides[who]) fail('Repeated override for '+who,2)
    overrides[who] = path.resolve(entry.slice(i+1))
  }
  const scope:Scope = o.user ? 'user' : 'project'
  const start = fs.realpathSync.native(process.cwd())
  const project = projectRoot(start,o.project)
  const rootContext = { project, home:home(), cwd:o.project ? project : start }
  const state = path.resolve(process.env.AGENTHUB_HOME || path.join(rootContext.home,'.agenthub'))
  const identity = scope === 'user' ? 'user' : 'project-'+sha(process.platform === 'win32' ? fold(project) : project)
  const work = path.join(state,'workspaces',identity)
  const history = path.join(work,'history')
  const metaRoot = scope === 'user' ? work : project
  const manPath = path.join(metaRoot,'agenthub.json')
  const lockPath = path.join(metaRoot,'agenthub.lock.json')
  const ownedPath = path.join(work,'ownership.json')
  const indexPath = path.join(state,'catalogs.json')
  const cache = path.join(state,'cache')
  const vendor = path.join(metaRoot,'agenthub-sources')
  const cachePath = (s:string) => path.join(cache,s)
  guard(state)
  const getRoot = (who:Agent) => destination(rootContext,who,scope,overrides)
  const approved = (p:string) => [manPath,lockPath,ownedPath,indexPath].includes(p) ||
    (path.dirname(p) === cache && digest.safeParse(path.basename(p)).success) ||
    (path.dirname(p) === vendor && id.safeParse(path.basename(p)).success && within(metaRoot,p)) ||
    (id.safeParse(path.basename(p)).success && agents.some(a => path.dirname(p) === getRoot(a)))
  const sourceBase = metaRoot
  const getIndexes = () => take(indices,indexPath)?.indexes ?? []
  async function indexEntries(ix:Index) {
    const b = ix.kind === 'https' ? await download(ix.location) : localIndex(ix.location)
    const entries = parse(catalog,data(b,'Catalog '+ix.id),'Catalog '+ix.id).skills
    if (new Set(entries.map(e=>e.id)).size !== entries.length) fail('Catalog has duplicate skill IDs: '+ix.id)
    return entries
  }
  function validateRoots(targets:Agent[]) {
    const roots = targets.map(getRoot)
    if (new Set(roots.map(fold)).size !== roots.length) fail('Selected agent roots overlap; give each adapter a separate root',4)
    for (const r of roots) {
      if (roots.some(p => p !== r && within(p,r)) || within(state,r) || within(r,state) ||
          [metaRoot,vendor].includes(r) || within(vendor,r) || within(r,vendor) ||
          (scope === 'project' && agents.some(a => {
            const personal = destination(rootContext,a,'user',{})
            return fold(r) === fold(personal) || within(personal,r)
          }))) fail('Agent root overlaps a protected location: '+r,4)
    }
  }
  async function execute(check:()=>void) {
    const changes: ReturnType<typeof plan>[] = []
    const inputs = new Map<string,string|null>()
    const capture = (p:string) => { if (!inputs.has(p)) inputs.set(p,signature(image(p))) }
    const set = (p:string, after:Image) => {
      if (!approved(p)) fail('Write is outside selected AgentHub roots: '+p,4)
      const existing = changes.find(x => x.path === p)
      if (existing) { if (signature(existing.after)!==signature(after)) fail('Conflicting writes to '+p,4) }
      else changes.push(plan(p,after))
    }
    const finish = async (detail:object) => {
      const proposed = preview(changes)
      const checkInputs=()=>{ for (const [p,before] of inputs) if (signature(image(p))!==before) fail('Source or metadata changed during planning: '+p,4) }
      if (!dry && proposed.length) checkInputs()
      return { ...detail, dryRun:dry, changes:proposed, operation:dry || !proposed.length ? null : await transact(state,history,cmd,changes,check,approved,checkInputs) }
    }
    const pending = lockInfo(state)
    if (cmd === 'doctor' && o.recover) { check(); return recover(state,history,approved) }
    if (pending && !['doctor','list','discover','inspect','validate','search'].includes(cmd) && !(cmd === 'catalog' && pos[0] === 'list')) fail(pending,4)
    if (cmd === 'catalog') {
      const [action,name,location,...extra] = pos
      if (mutation && !dry) capture(indexPath)
      const old = getIndexes()
      if (action === 'list' && pos.length === 1) return { indexes:old.map(x=>({ ...x, location:x.kind==='https'?https(x.location):x.location })) }
      if (!name || extra.length || (action === 'remove' ? pos.length !== 2 : action !== 'add' || !location)) fail('Usage: agenthub '+help.catalog,2)
      parse(id,name,'Catalog name')
      if (action === 'add') {
        if (old.some(x=>x.id===name)) fail('Catalog already configured: '+name,4)
        const ix:Index = location.startsWith('https://') ? {id:name,kind:'https',location:https(location)} : {id:name,kind:'file',location:path.resolve(location)}
        if (/^[A-Za-z]+:\/\//.test(location) && ix.kind !== 'https') fail('Catalog URL must use HTTPS')
        const contents = await indexEntries(ix)
        set(indexPath,file(json(parse(indices,{schema:1,indexes:[...old,ix].sort((a,b)=>order(a.id,b.id))},'Catalog configuration'))))
        return finish({ catalog:name, entries:contents.length })
      }
      if (!old.some(x=>x.id===name)) fail('Unknown catalog: '+name)
      set(indexPath,file(json({schema:1,indexes:old.filter(x=>x.id!==name)})))
      return finish({ catalog:name })
    }
    if (cmd === 'search') {
      if (!pos.length) fail('Usage: agenthub '+help.search,2)
      const query = pos.join(' ').toLowerCase()
      const indexes = getIndexes().filter(ix=>!o.catalog || o.catalog===ix.id)
      if (o.catalog && !indexes.length) fail('Unknown catalog: '+o.catalog)
      const matches = []
      for (const ix of indexes) for (const e of await indexEntries(ix))
        if ((e.id+' '+e.description).toLowerCase().includes(query)) matches.push({ reference:ix.id+':'+e.id, id:e.id, description:e.description, integrity:e.digest ?? null })
      return { matches, hint:indexes.length ? undefined : 'Configure an index with catalog add, or use a direct source.' }
    }
    if (mutation && !dry) for (const p of [manPath,lockPath,ownedPath]) capture(p)
    let m = take(manifest,manPath)
    let l = take(lockfile,lockPath)
    const owned = take(ownersSchema,ownedPath)?.deployments ?? []
    if (new Set(owned.map(x=>x.id+':'+x.agent)).size !== owned.length) fail('Duplicate local ownership entries; restore ownership.json from a verified snapshot')
    let next = owned.map(x=>({...x}))
    const targets = (must:boolean) => {
      const ts = chosen.length ? chosen : m?.targets ?? []
      if (must && !ts.length) fail('Select targets explicitly with --agent codex,claude,opencode',2)
      return ts
    }
    function writeProject(nextM:Manifest, entries:Entry[]) {
      nextM = parse(manifest,normalized(nextM),'Manifest')
      const nextL = parse(lockfile,makeLock(nextM,entries),'Lockfile')
      verify(nextM,nextL)
      set(manPath,file(json(nextM)))
      set(lockPath,file(json(nextL)))
      return { manifest:nextM, lockfile:nextL }
    }
    function writeOwners() { set(ownedPath,file(json(parse(ownersSchema,{schema:1,deployments:sortOwners(next)},'Ownership')))) }
    function target(id:string,a:Agent) {
      const root = getRoot(a)
      collision(root,id)
      return path.join(root,id)
    }
    function checkOwned(x:Owner, p:string, actual:string|null) {
      if (path.dirname(p)!==x.root) fail('Managed destination moved for '+x.id+'; use the original --root or remove it there first',4)
      if (actual!==null && x.digest!==actual) fail('Managed files were edited: '+p+'; back up your edits and restore the installed version before retrying',4)
    }
    function deploy(s:Skill, a:Agent, adoption=false) {
      const p = target(s.meta.name,a)
      compatibility(s,a)
      const before = image(p)
      const actual = signature(before)
      const x = next.find(e=>e.id===s.meta.name && e.agent===a)
      if (x) checkOwned(x,p,actual)
      else if (before && (!adoption || actual!==s.digest))
        fail('Unmanaged collision: '+p+'; move it aside or use add --adopt with an identical source',4)
      else if (adoption && !before) fail('Nothing to adopt: '+p,4)
      set(p,treeImage(s))
      next = next.filter(e=>e!==x)
      next.push({id:s.meta.name,agent:a,root:path.dirname(p),digest:s.digest})
    }
    function undeploy(x:Owner) {
      const p = target(x.id,x.agent)
      checkOwned(x,p,signature(image(p)))
      set(p,null)
      next = next.filter(e=>!(e.id===x.id && e.agent===x.agent))
    }
    function portableLocal(dir:string) {
      if (!within(sourceBase,dir)) fail('Source is outside the project; use add --import to vendor it or use public HTTPS Git')
      const rel = path.relative(sourceBase,dir).split(path.sep).join('/')
      return parse(relative,rel,'Local source')
    }
    function ensureSafeSource(dir:string) {
      if (within(state,dir) && !within(vendor,dir)) fail('Source may not reference private AgentHub state')
      if (agents.some(a=>[getRoot(a),destination(rootContext,a,'user',{})].some(r=>fold(dir)===fold(r) || within(r,dir))))
        fail('Managed destinations are not stable sources; use add --import with --adopt to vendor an existing copy')
    }
    async function getPackage(spec:Source, exact?:Entry, preloaded?:Skill) {
      let s: Skill, resolved:Pick<Entry,'commit'|'path'> = {}
      if (spec.type==='local') {
        const dir=projectPath(sourceBase,spec.path)
        ensureSafeSource(dir)
        s=preloaded ?? local(dir)
        if (mutation && !dry) inputs.set(dir,s.digest)
      } else {
        const cached = exact ? image(cachePath(exact.digest)) : null
        if (cached) {
          if (cached.type !== 'tree') fail('Invalid Git cache; move the cache entry aside and sync online',4)
          s = packageFrom(cached.items)
          resolved = {commit:exact!.commit,path:exact!.path}
        } else {
          if (o.offline) fail('Git cache miss; rerun without --offline to fetch the pinned commit',5)
          const res = await resolveGit(spec,exact)
          s=res.skill
          resolved={commit:res.commit,path:res.path}
        }
      }
      if (exact && (s.digest!==exact.digest || s.meta.name!==exact.id || s.meta.version!==exact.version))
        fail('Locked digest, identity or version differs for '+exact.id+'; restore the pinned bytes or preview an explicit update',4)
      const entry:Entry = {id:s.meta.name,source:spec,digest:s.digest,...resolved,...(s.meta.version ? {version:s.meta.version} : {})}
      return {s,entry}
    }
    function storeCache(result:Awaited<ReturnType<typeof getPackage>>) {
      if (result.entry.source.type!=='git') return
      const p=cachePath(result.s.digest)
      const existing=image(p)
      if (existing && signature(existing)!==result.s.digest) fail('Git cache digest mismatch; move the damaged cache entry aside',4)
      if (!existing) set(p,treeImage(result.s))
    }
    async function resolveInput(input:string, allowExternal:boolean):Promise<{s:Skill,entry:Entry,external?:string,expected?:string}> {
      let expected:string|undefined, expectedName:string|undefined, spec:Source
      let preloaded:Skill|undefined, external:string|undefined
      if (/^[a-z0-9-]+:[a-z0-9-]+$/.test(input)) {
        const [ix,name] = input.split(':')
        const index=getIndexes().find(x=>x.id===ix)
        if (!index) fail('Unknown catalog: '+ix)
        const entry=(await indexEntries(index)).find(x=>x.id===name)
        if (!entry) fail('Unknown catalog skill: '+name)
        expected=entry.digest; expectedName=entry.id
        if (o.skill || o.ref) fail('Catalog entries already select source and revision; use a direct source to override',2)
        spec=entry.source
      } else if (input.startsWith('https://')) {
        spec={type:'git',url:https(input),...(o.ref?{ref:parse(ref,o.ref,'Git ref')}:{}),...(o.skill?{path:parse(relative,o.skill,'Skill selection')}:{})}
      } else {
        if (/^[A-Za-z]+:\/\//.test(input) || /^[^/\\]+@[^/\\]+:/.test(input)) fail('Only public HTTPS Git URLs and local directories are accepted')
        if (o.ref) fail('--ref is only for Git sources',2)
        let dir=path.resolve(input)
        if (o.skill) dir=projectPath(dir,o.skill)
        else {
          guard(dir)
          if (!stat(dir)?.isDirectory()) fail('Local skill directory does not exist: '+dir)
          if (!stat(path.join(dir,'SKILL.md'))) {
            const options=findSkills(dir)
            if (options.length!==1) fail(options.length ? 'Multiple skills; pass --skill with one of: '+options.join(', ') : 'No SKILL.md found in source')
            dir=projectPath(dir,options[0])
          }
        }
        preloaded=local(dir)
        if (mutation && !dry) inputs.set(dir,preloaded.digest)
        if (allowExternal) {
          external=dir
          spec={type:'local',path:'agenthub-sources/'+preloaded.meta.name}
        } else {
          if (cmd==='add') ensureSafeSource(dir)
          if (!within(sourceBase,dir) && cmd!=='add')
            return {s:preloaded,entry:{id:preloaded.meta.name,source:{type:'local',path:path.basename(dir)} as Source,digest:preloaded.digest,version:preloaded.meta.version},external:dir}
          spec={type:'local',path:portableLocal(dir)}
        }
      }
      const result = preloaded ? {s:preloaded,entry:{id:preloaded.meta.name,source:spec,digest:preloaded.digest,...(preloaded.meta.version?{version:preloaded.meta.version}:{})}} : await getPackage(spec)
      if ((expected && expected!==result.s.digest) || (expectedName && expectedName!==result.s.meta.name)) fail('Catalog identity or digest does not match the package',4)
      return {...result, external, expected}
    }
    function compatibility(s:Skill,a:Agent) {
      const issue=adapters[a].unsupported(s.meta.name,s.meta.value)
      if (issue) fail(a+': SKILL.md: '+issue)
    }
    function diagnostics(s:Skill, selected:Agent[]) {
      return selected.map(a=>{
        const issue=adapters[a].unsupported(s.meta.name,s.meta.value)
        return {agent:a,compatible:!issue,issue,notes:adapters[a].diagnosis(s.meta.value)}
      })
    }
    function details(a:Agent[]) {
      const result = []
      for (const who of a) {
        const perAgent: Array<{id:string|null, [k:string]:unknown}> = []
        const roots=locations(rootContext,who,overrides).filter(l=>cmd==='doctor'&&scope==='project'||l.scope===scope||l.kind==='explicit root')
        for (const loc of roots) {
          let names:string[]
          try { names=rootEntries(loc.root) } catch (e) {
            perAgent.push({agent:who,scope:loc.scope,kind:loc.kind,id:null,path:loc.root,owner:'unknown',health:String((e as Error).message),repair:'Check the root and permissions'})
            continue
          }
          for (const n of names) {
            if (n.startsWith('.') || !/^[a-z0-9-]+(?:\.md)?$/i.test(n)) continue
            const p=path.join(loc.root,n)
            guard(p,false)
            const x=owned.find(x=>x.agent===who&&x.root===loc.root&&x.id===n)
            const item={agent:who,scope:loc.scope,kind:loc.kind,id:n,path:p,owner:x?'managed':'unmanaged'}
            try {
              guard(p)
              if (stat(p)?.isFile() && who==='opencode' && n.endsWith('.md')) {
                perAgent.push({...item,id:n.slice(0,-3),health:'native flat file (not managed)'}); continue
              }
              if (!stat(p)?.isDirectory() || !stat(path.join(p,'SKILL.md'))) continue
              const s=local(p)
              perAgent.push({...item,health:x&&s.digest!==x.digest?'drift':'ok',digest:s.digest,compatibility:diagnostics(s,[who])[0],repair:x&&s.digest!==x.digest?'Back up edits; restore original before updating or removing.':undefined})
            } catch (e) { perAgent.push({...item,health:'invalid',diagnostic:(e as Error).message,repair:'Inspect the skill folder and SKILL.md; do not overwrite it.'}) }
          }
        }
        result.push(...perAgent.map(item=>({...item,collision:item.id!==null&&perAgent.filter(other=>other.id!==null&&fold(other.id)===fold(item.id!)).length>1 ? adapters[who].rule : undefined})))
      }
      return result
    }
    function inventory() {
      return owned.filter(e=>!chosen.length||chosen.includes(e.agent)).map(x=>{
        const entry=l?.skills.find(e=>e.id===x.id)
        const p=path.join(x.root,x.id)
        let health:string, repair:string|undefined
        try {
          const actual=signature(image(p))
          health=actual===null ? 'missing' : actual!==x.digest ? 'drift' : getRoot(x.agent)!==x.root ? 'root-changed' :
            !entry || entry.digest!==x.digest || !m?.skills.find(e=>e.id===x.id)?.targets.includes(x.agent) ? 'stale' : 'ok'
        } catch { health='unsafe' }
        if (health!=='ok') repair=health==='missing'?'Run sync to reinstall':health==='root-changed'?'Use the original --root':health==='stale'?'Preview sync --prune --dry-run':'Back up and restore exact managed content'
        return {...x,scope,path:p,source:entry?.source??null,revision:entry?.commit??entry?.version??null,health,repair}
      })
    }
    if (cmd==='list') return {scope,skills:inventory(),pending}
    if (cmd==='discover') return {scope,skills:details(targets(true)),pending}
    if (cmd==='doctor') {
      if (o.history) return {operations:operations(history),pending}
      const selected=targets(false)
      const ts=selected.length?selected:[...agents]
      let lockProblem:string|undefined
      if (m || l) {
        try { if (!m || !l) fail('Missing manifest or lockfile'); verify(m,l) } catch (e) { lockProblem=(e as Error).message }
      }
      return {scope,pending,lockProblem,operations:operations(history),
        roots:ts.map(who=>{try {const root=getRoot(who);return{agent:who,root,exists:!!stat(root),visibility:adapters[who].rule}} catch(e){return{agent:who,error:(e as Error).message,repair:'Fix the root or supply --root AGENT=DIR'}}}),
        managed:inventory(), visible:details(ts)}
    }
    if (cmd==='inspect'||cmd==='validate') {
      const selection=targets(false)
      const ts=selection.length?selection:[...agents]
      const {s,entry,external}=await resolveInput(pos[0],false)
      if(cmd==='validate') for(const who of ts) compatibility(s,who)
      const destinations=ts.map(a=>{
        try {
          const p=target(s.meta.name,a), actual=signature(image(p))
          return {agent:a,path:p,digest:actual,conflict:actual!==null&&(!owned.some(x=>x.agent===a&&x.root===path.dirname(p)&&x.id===s.meta.name&&x.digest===actual))}
        } catch(e) { return {agent:a,conflict:true,diagnostic:(e as Error).message} }
      })
      return {valid:true, id:s.meta.name, description:s.meta.description, digest:s.digest, source:external ?? entry.source,
        revision:entry.commit??entry.version??null, metadataFields:s.meta.fields, compatibility:diagnostics(s,ts), destinations,
        files:s.items.map(i=>({path:i.path,bytes:i.bytes?.length??null})),
        content:o.show ? s.items.find(i=>i.path==='SKILL.md')?.bytes?.toString('utf8').replace(/https?:\/\/[^\s<>)]+/g,u=>{try{return https(u)}catch{return '[redacted URL]'}}):undefined}
    }
    if (cmd==='init') {
      if (m||l) fail('AgentHub is already initialized; use the existing manifest',4)
      const selected=targets(true)
      validateRoots(selected)
      writeProject({schema:1,targets:selected,skills:[]},[])
      return finish({scope,targets:selected})
    }
    if (cmd==='rollback') {
      const inverse=rollbackPlan(history,pos[0],approved)
      changes.push(...inverse)
      return finish({rolledBack:pos[0]})
    }
    if (cmd==='add') {
      const selected=targets(true)
      validateRoots(selected)
      if (m||l) { if (!m||!l) fail('Missing manifest or lockfile'); verify(m,l) }
      const resolved=await resolveInput(pos[0],Boolean(o.import))
      if (o.import && !resolved.external) fail('--import vendors a local directory, not a catalog or Git source',2)
      const {s,entry,external}=resolved
      const expected=o['expect-digest'] ? parse(digest,o['expect-digest'],'Expected digest') : resolved.expected
      if (expected && expected!==s.digest) fail('Expected digest does not match package',4)
      const prev=m?.skills.find(e=>e.id===s.meta.name)
      const previous=l?.skills.find(e=>e.id===s.meta.name)
      if (prev && (!same(prev.source,entry.source)||previous?.digest!==s.digest)) fail('Skill is already pinned; use update to change its bytes or remove to replace the source',4)
      if (external) {
        const p=path.join(vendor,s.meta.name)
        collision(vendor,s.meta.name)
        const old=signature(image(p))
        if (old && old!==s.digest) fail('Vendored source already exists with different contents: '+p,4)
        if (fold(external)!==fold(p)) set(p,treeImage(s))
      }
      const request:Request={id:s.meta.name,source:entry.source,targets:unique([...(prev?.targets??[]),...selected]),...((expected??prev?.expectedDigest)?{expectedDigest:expected??prev?.expectedDigest}:{})}
      for (const a of selected) deploy(s,a,Boolean(o.adopt))
      storeCache(resolved)
      writeProject({schema:1,targets:unique([...(m?.targets??[]),...selected]),skills:[...(m?.skills.filter(x=>x.id!==entry.id)??[]),request]},[...(l?.skills.filter(x=>x.id!==entry.id)??[]),entry])
      writeOwners()
      return finish({id:entry.id,digest:s.digest,targets:selected,adoption:Boolean(o.adopt)})
    }
    if (cmd==='import') {
      if (scope==='user') fail('Portable bundles import into project scope only',2)
      if (m||l) fail('Import needs a new AgentHub project; existing project metadata will not be overwritten',4)
      const incoming=read(bundle,path.resolve(pos[0]))
      m=incoming.manifest; l=incoming.lockfile
    }
    if (!m) fail('No agenthub.json found; run init/add or specify --project')
    if (['remove','update','export','import'].includes(cmd)||o.locked) {
      if (!l) fail('Missing agenthub.lock.json; restore it or sync without --locked')
      verify(m,l)
    }
    if (cmd==='export') {
      if (scope==='user') fail('Portable exports are project-scoped',2)
      return {schema:1,manifest:m,lockfile:l}
    }
    if (cmd==='remove'||cmd==='update') {
      const name=parse(id,pos[0],'Skill ID')
      const req=m.skills.find(x=>x.id===name)
      if (!req) fail('Skill is not declared: '+name)
      const index=l!.skills.find(x=>x.id===name)!
      const selected=chosen.length?chosen:req.targets
      if (selected.some(a=>!req.targets.includes(a))) fail('Target is not declared for '+name,2)
      validateRoots(selected)
      if (cmd==='remove') {
        for (const a of selected) {
          const x=owned.find(e=>e.id===name&&e.agent===a)
          if (!x) fail('No verified ownership for '+name+' on '+a+'; explicitly adopt it first',4)
          undeploy(x)
        }
        const rest=req.targets.filter(a=>!selected.includes(a))
        writeProject({...m,skills:[...m.skills.filter(x=>x.id!==name),...(rest.length?[{...req,targets:rest}]:[])]},rest.length?l!.skills:l!.skills.filter(x=>x.id!==name))
        writeOwners()
        return finish({id:name,targets:selected})
      }
      if (o.ref&&req.source.type!=='git') fail('--ref is only for Git sources',2)
      const spec=o.ref&&req.source.type==='git'?{...req.source,ref:parse(ref,o.ref,'Git ref')}:req.source
      const r=await getPackage(spec)
      if (r.entry.id!==name) fail('Update changed the canonical skill name; add as a new skill instead')
      const expected=o['expect-digest']?parse(digest,o['expect-digest'],'Expected digest'):undefined
      if ((expected&&expected!==r.s.digest)||(!dry&&req.expectedDigest&&req.expectedDigest!==r.s.digest&&!expected))
        fail('Update differs from the trusted expected digest; review and pass the new --expect-digest',4)
      for (const a of req.targets) deploy(r.s,a)
      storeCache(r)
      writeProject({...m,skills:m.skills.map(x=>x!==req?x:{...x,source:spec,...(expected?{expectedDigest:expected}:{})})},l!.skills.map(x=>x===index?r.entry:x))
      writeOwners()
      return finish({id:name,previous:index.commit??index.digest,candidate:r.entry.commit??r.entry.digest,digest:r.s.digest,targets:req.targets,
        hint:dry?(req.expectedDigest&&req.expectedDigest!==r.s.digest ? 'Integrity pin changed. Review the candidate and pass --expect-digest with its digest to apply.' : 'Review candidate and rerun update ID --apply to commit it.'):undefined})
    }
    const all=unique(m.skills.flatMap(s=>s.targets))
    validateRoots(all)
    const wanted=new Set(m.skills.flatMap(s=>s.targets.map(a=>s.id+':'+a)))
    const stale=owned.filter(x=>!wanted.has(x.id+':'+x.agent))
    if (o.prune) { validateRoots(unique([...all,...stale.map(x=>x.agent)])); for (const x of stale) undeploy(x) }
    const resolved:Entry[]=[]
    for (const req of m.skills) {
      const candidate=l?.skills.find(e=>e.id===req.id&&same(e.source,req.source))
      const r=await getPackage(req.source,candidate)
      if (r.s.meta.name!==req.id || (req.expectedDigest&&r.s.digest!==req.expectedDigest)) fail('Resolved identity or digest mismatch: '+req.id,4)
      for (const a of req.targets) deploy(r.s,a)
      storeCache(r)
      resolved.push(r.entry)
    }
    if (o.locked) {
      if (!same(l,makeLock(m,resolved))) fail('Locked data are not canonical or changed during sync; restore the canonical lockfile',4)
    } else writeProject(m,resolved)
    if (next.length||owned.length) writeOwners()
    return finish({scope,skills:resolved.length,stale:stale.map(x=>({id:x.id,agent:x.agent,path:path.join(x.root,x.id)})),
      hint:stale.length&&!o.prune?'Stale deployments are preserved; preview sync --prune --dry-run.':undefined})
  }
  const mutation = ['init','add','sync','update','remove','rollback','import'].includes(cmd) ||
    (cmd==='catalog'&&pos[0]!=='list') || (cmd==='doctor'&&o.recover)
  const lockRoots = () => [metaRoot,work,state,vendor,cache,...agents.flatMap(a=>{
    try { return [overrides[a]??adapters[a].root(rootContext,scope)] } catch { return [] }
  })]
  const result = mutation && !dry ? await locked(state,check=>cmd==='catalog'?execute(check):lockedRoots(lockRoots(),check,execute)) : await execute(()=>{})
  if (cmd==='export'&&!o.json) process.stdout.write(json(result))
  else output(result,Boolean(o.json))
}
run(process.argv.slice(2)).catch((e:unknown)=>{
  const raw=e instanceof Error?e.message:'Unknown error'
  const message=raw.replace(/https?:\/\/[^\s<>)]+/g,u=>{try{return https(u)}catch{return '[redacted URL]'}}).replace(/\u001b/g,'')
  const code=e instanceof Fault?e.code:6
  if (process.argv.includes('--json')) process.stdout.write(json({ok:false,error:{code,message}}))
  else console.error('agenthub: '+message)
  process.exitCode=code
})
