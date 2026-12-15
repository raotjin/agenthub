import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const cli = fileURLToPath(new URL('../dist/cli.js',import.meta.url))
const fixtures = fileURLToPath(new URL('../fixtures',import.meta.url))
const source = 'fixtures/skills/review-notes'
const roots = ['.agents','.claude','.opencode']
const skill = r => path.join(r,'skills','review-notes')
const pair = ['agenthub.json','agenthub.lock.json']
const has = fs.existsSync
const open = p => fs.readFileSync(p,'utf8')
function sandbox(t) {
  const box=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'agenthub-test-'))
  t.after(()=>fs.rmSync(box,{recursive:true,force:true}))
  const home=path.join(box,'home'), state=path.join(box,'state')
  fs.mkdirSync(home)
  const env = {...process.env, AGENTHUB_HOME:state,AGENTHUB_AGENT_HOME:home,AGENTHUB_TEST:'1',AGENTHUB_TEST_LOCK_HOME:path.join(box,'root-locks'),HOME:home,USERPROFILE:home,
    CLAUDE_CONFIG_DIR:path.join(home,'.claude'),CODEX_HOME:path.join(home,'.codex'),XDG_CONFIG_HOME:path.join(home,'.config')}
  delete env.OPENCODE_CONFIG_DIR
  function project(name='project') {
    const p=path.join(box,name)
    fs.mkdirSync(p)
    fs.cpSync(fixtures,path.join(p,'fixtures'),{recursive:true})
    return p
  }
  const cwd=project()
  function run(args,{ at=cwd, code=0, extra={} }={}) {
    const r=spawnSync(process.execPath,[cli,...args,'--json'],{encoding:'utf8',cwd:at,env:{...env,...extra},timeout:30_000})
    if (code===91) { assert.ok(r.signal==='SIGKILL'||(process.platform==='win32'&&r.status!==0&&r.stdout==='')); return null }
    assert.equal(r.status,code,JSON.stringify({args,out:r.stdout,err:r.stderr,error:r.error?.message}))
    const o=JSON.parse(r.stdout)
    assert.equal(o.ok,code===0)
    return code===0?o.result:o.error.message
  }
  const add= (extra=[]) => run(['add',source,'--agent','codex,claude,opencode',...extra])
  return {box,cwd,state,home,run,add,project,env}
}
function snapshot(root) {
  if (!has(root)) return []
  const jobs=[]
  function visit(base) {
    for (const f of fs.readdirSync(base,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))) {
      const p=path.join(base,f.name)
      jobs.push([path.relative(root,p),f.isDirectory()?null:fs.readFileSync(p).toString('base64')])
      if (f.isDirectory()) visit(p)
    }
  }
  visit(root)
  return jobs
}
test('first-run target selection, three native trees, resources, and single target',t=>{
  const x=sandbox(t)
  assert.match(x.run(['add',source],{code:2}),/Select targets/)
  const a=x.add()
  assert.ok(a.operation)
  for(const r of roots) assert.equal(open(path.join(x.cwd,skill(r),'references/checklist.md')),open(path.join(x.cwd,source,'references/checklist.md')))
  assert.equal(x.run(['list']).skills.filter(s=>s.health==='ok').length,3)
  const d=x.run(['discover','--agent','opencode']).skills.filter(s=>s.id==='review-notes')
  assert.equal(d.length,3)
  assert.ok(d.every(s=>s.collision))
  const fresh=x.project('single')
  x.run(['init','--agent','claude-code'],{at:fresh})
  x.run(['add',source],{at:fresh})
  assert.equal(has(path.join(fresh,skill('.claude'))),true)
  assert.equal(has(path.join(fresh,skill('.agents'))),false)
  assert.equal(has(path.join(fresh,skill('.opencode'))),false)
})
test('repeat and fresh locked sync, locked mismatch, and recover a missing file tree',t=>{
  const x=sandbox(t)
  x.add()
  const before=snapshot(x.cwd), state=snapshot(x.state)
  for(let i=0;i<2;i++) assert.deepEqual(x.run(['sync','--locked','--offline']).changes,[])
  assert.deepEqual(snapshot(x.cwd),before)
  assert.deepEqual(snapshot(x.state),state)
  const fresh=x.project('fresh')
  for(const f of pair) fs.copyFileSync(path.join(x.cwd,f),path.join(fresh,f))
  assert.equal(x.run(['sync','--locked'],{at:fresh}).changes.length,4)
  assert.deepEqual(x.run(['sync','--locked'],{at:fresh}).changes,[])
  fs.appendFileSync(path.join(fresh,source,'SKILL.md'),'\nchanged')
  assert.match(x.run(['sync','--locked'],{at:fresh,code:4}),/Locked digest/)
  fs.rmSync(path.join(x.cwd,skill('.agents')),{recursive:true})
  assert.equal(x.run(['sync','--locked']).changes.length,1)
  fs.unlinkSync(path.join(fresh,pair[1]))
  assert.match(x.run(['sync','--locked'],{at:fresh,code:3}),/Missing/)
})
test('unmanaged and case collisions, invalid names, unsafe sources, untouched dry run',t=>{
  const x=sandbox(t)
  const before=snapshot(x.box)
  assert.equal(x.run(['add',source,'--agent','codex','--dry-run']).operation,null)
  assert.deepEqual(snapshot(x.box),before)
  fs.cpSync(path.join(x.cwd,source),path.join(x.cwd,skill('.claude')),{recursive:true})
  const now=snapshot(x.cwd)
  assert.match(x.run(['add',source,'--agent','codex,claude'],{code:4}),/Unmanaged collision/)
  assert.deepEqual(snapshot(x.cwd),now)
  fs.mkdirSync(path.join(x.cwd,'.agents','skills','Review-Notes'),{recursive:true})
  assert.match(x.run(['add',source,'--agent','codex'],{code:4}),/Case-folding/)
  const inside=path.join(x.cwd,source,'alias')
  fs.symlinkSync(path.join(x.cwd,'fixtures'),inside,process.platform==='win32'?'junction':'dir')
  assert.match(x.run(['validate',source],{code:3}),/Unsafe link/)
  fs.unlinkSync(inside)
  fs.writeFileSync(path.join(x.cwd,source,'.env'),'not-a-real-secret')
  assert.match(x.run(['validate',source],{code:3}),/Unsafe or case-colliding/)
  assert.match(x.run(['inspect','https://user:fixture@example.com/skill'],{code:3}),/credential-free/)
  assert.match(x.run(['inspect','file:///example'],{code:3}),/Only public HTTPS/)
  assert.match(x.run(['inspect',source,'--skill','../'],{code:3}),/safe relative path/)
})
test('failure recovery and dead writer journal recovery',async t=>{
  const x=sandbox(t)
  const orig=snapshot(x.cwd)
  const args=['add',source,'--agent','codex,claude,opencode']
  const extra={AGENTHUB_TEST:'1',AGENTHUB_TEST_AFTER:'2'}
  assert.match(x.run(args,{code:6,extra}),/Injected/)
  assert.deepEqual(snapshot(x.cwd),orig)
  x.run(args,{code:91,extra:{...extra,AGENTHUB_TEST_MODE:'exit'}})
  assert.match(x.run(['doctor']).pending,/Interrupted/)
  const pending=path.join(x.state,'pending.json')
  const lock=path.join(x.state,'writer.lock')
  assert.ok(has(pending))
  const last=new Date(Date.now()-25_000)
  if (has(lock)) fs.utimesSync(lock,last,last)
  for(const name of fs.readdirSync(path.join(x.box,'root-locks'))) {
    const p=path.join(x.box,'root-locks',name,'writer.lock')
    if(has(p)) fs.utimesSync(p,last,last)
  }
  const r=x.run(['doctor','--recover'])
  assert.ok(r.restored)
  assert.equal(has(pending),false)
  assert.deepEqual(snapshot(x.cwd),orig)
  x.add()
})
test('concurrent mutations against the same targets serialize',async t=>{
  const x=sandbox(t)
  const args=['add',source,'--agent','codex,claude,opencode']
  const child=spawn(process.execPath,[cli,...args,'--json'],{cwd:x.cwd,env:{...x.env,AGENTHUB_TEST:'1',AGENTHUB_TEST_AFTER:'1',AGENTHUB_TEST_MODE:'pause'}})
  const done=new Promise(resolve=>child.on('close',resolve))
  child.stdout.resume()
  child.stderr.resume()
  for(let tries=0; tries<120&&!has(path.join(x.state,'pending.json'));tries++) await sleep(20)
  assert.ok(has(path.join(x.state,'pending.json')))
  assert.match(x.run(args,{code:4}),/writer is active/)
  assert.match(x.run(args,{code:4,extra:{AGENTHUB_HOME:path.join(x.box,'other-state')}}),/writer is active/)
  assert.equal(await done,0)
  assert.equal(x.run(['list']).skills.length,3)
})
test('update, rollback exact metadata, reject drift, remove without touching neighbor',t=>{
  const x=sandbox(t)
  x.add()
  const old=pair.map(n=>open(path.join(x.cwd,n)))
  const files=roots.map(r=>snapshot(path.join(x.cwd,skill(r))))
  const resource=path.join(x.cwd,source,'references/checklist.md')
  fs.appendFileSync(resource,'\n4. Check deployment.')
  const before=snapshot(x.box)
  assert.equal(x.run(['update','review-notes']).dryRun,true)
  assert.deepEqual(snapshot(x.box),before)
  const u=x.run(['update','review-notes','--apply'])
  assert.notEqual(open(path.join(x.cwd,pair[1])),old[1])
  const installed=path.join(x.cwd,skill('.agents'),'SKILL.md')
  const unedited=open(installed)
  fs.appendFileSync(installed,'\nlocal edit')
  assert.match(x.run(['remove','review-notes'],{code:4}),/edited/)
  assert.match(x.run(['rollback',u.operation],{code:4}),/Subsequent change/)
  assert.equal(x.run(['list']).skills.find(s=>s.agent==='codex').health,'drift')
  fs.writeFileSync(installed,unedited)
  x.run(['rollback',u.operation])
  assert.deepEqual(pair.map(n=>open(path.join(x.cwd,n))),old)
  assert.deepEqual(roots.map(r=>snapshot(path.join(x.cwd,skill(r)))),files)
  const neighbor=path.join(x.cwd,'.agents','skills','neighbor.txt')
  fs.writeFileSync(neighbor,'unrelated')
  const removal=x.run(['remove','review-notes'])
  assert.equal(open(neighbor),'unrelated')
  for (const r of roots) assert.equal(has(path.join(x.cwd,skill(r))),false)
  x.run(['rollback',removal.operation])
  for (const r of roots) assert.equal(has(path.join(x.cwd,skill(r))),true)
})
test('catalog, validate, inspect, portable export/import and JSON help',t=>{
  const x=sandbox(t)
  x.run(['catalog','add','examples','fixtures/catalog.json'])
  assert.equal(x.run(['catalog','list']).indexes[0].id,'examples')
  assert.equal(x.run(['search','verification']).matches[0].reference,'examples:review-notes')
  assert.equal(x.run(['validate',source]).valid,true)
  const i=x.run(['inspect','examples:review-notes','--show'])
  assert.match(i.content,/Read/)
  x.run(['add','examples:review-notes','--agent','codex,claude,opencode','--expect-digest',i.digest])
  const portable=x.run(['export'])
  assert.ok(!JSON.stringify(portable).includes(x.box))
  const fresh=x.project('import')
  fs.writeFileSync(path.join(fresh,'bundle.json'),JSON.stringify(portable))
  const before=snapshot(x.box)
  assert.equal(x.run(['import','bundle.json'],{at:fresh}).dryRun,true)
  assert.deepEqual(snapshot(x.box),before)
  assert.equal(x.run(['import','bundle.json','--apply','--offline'],{at:fresh}).skills,1)
  assert.equal(x.run(['list'],{at:fresh}).skills.length,3)
  x.run(['catalog','remove','examples'])
  assert.deepEqual(x.run(['catalog','list']).indexes,[])
  assert.match(x.run(['add','--help']).usage[0],/SOURCE/)
  assert.match(x.run(['nonsense'],{code:2}),/Unknown/)
})
test('explicit adoption and user-wide roots are opt-in',t=>{
  const x=sandbox(t)
  const installed=path.join(x.cwd,skill('.agents'))
  fs.cpSync(path.join(x.cwd,source),installed,{recursive:true})
  fs.appendFileSync(path.join(installed,'SKILL.md'),'\nchanged')
  assert.match(x.run(['add',source,'--agent','codex','--adopt'],{code:4}),/Unmanaged/)
  fs.copyFileSync(path.join(x.cwd,source,'SKILL.md'),path.join(installed,'SKILL.md'))
  const a=x.run(['add',installed,'--agent','codex','--import','--adopt'])
  assert.ok(a.operation)
  assert.equal(x.run(['list']).skills[0].owner,undefined)
  assert.equal(x.run(['list']).skills[0].health,'ok')
  assert.ok(has(path.join(x.cwd,'agenthub-sources','review-notes','SKILL.md')))
  const override=path.join(x.box,'custom')
  x.run(['add',path.join(x.cwd,source),'--import','--user','--agent','claude','--root','claude='+override])
  assert.ok(has(path.join(override,'review-notes','SKILL.md')))
  assert.equal(has(path.join(x.home,'.claude','skills')),false)
  assert.equal(x.run(['list','--user','--root','claude='+override]).skills[0].health,'ok')
})
test('stale deployments are pruned only with explicit application',t=>{
  const x=sandbox(t)
  x.add()
  const p=path.join(x.cwd,pair[0])
  const m=JSON.parse(open(p))
  m.skills[0].targets=['codex']
  fs.writeFileSync(p,JSON.stringify(m,null,2)+'\n')
  assert.equal(x.run(['sync']).stale.length,2)
  assert.equal(has(path.join(x.cwd,skill('.claude'))),true)
  assert.match(x.run(['sync','--prune'],{code:2}),/Preview/)
  assert.equal(x.run(['sync','--locked','--prune','--dry-run']).changes.filter(c=>c.change==='remove').length,2)
  assert.equal(has(path.join(x.cwd,skill('.claude'))),true)
  x.run(['sync','--locked','--prune','--apply'])
  assert.equal(has(path.join(x.cwd,skill('.claude'))),false)
})
