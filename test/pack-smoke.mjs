import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repo=fileURLToPath(new URL('../',import.meta.url))
const temp=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'agenthub-pack-'))
const npm=process.env.npm_execpath
assert.ok(npm,'Run via npm run pack:smoke')
function run(cwd,args) {
  const result=spawnSync(process.execPath,[npm,...args],{cwd,encoding:'utf8',timeout:90_000,env:{
    ...process.env, AGENTHUB_HOME:path.join(temp,'state'),AGENTHUB_AGENT_HOME:path.join(temp,'home'),
  }})
  assert.equal(result.status,0,result.stderr+'\n'+result.stdout)
  return result.stdout
}
try {
  const [packed]=JSON.parse(run(repo,['pack','--json','--pack-destination',temp]))
  assert.ok(packed.files.some(f=>f.path==='dist/cli.js'))
  fs.writeFileSync(path.join(temp,'package.json'),'{"name":"agenthub-smoke","version":"1.0.0","private":true}')
  run(temp,['install','--offline','--ignore-scripts','--no-audit','--no-fund',path.join(temp,packed.filename)])
  fs.cpSync(path.join(repo,'fixtures'),path.join(temp,'fixtures'),{recursive:true})
  const result=JSON.parse(run(temp,['exec','--offline','--','agenthub','add','fixtures/skills/review-notes','--agent','codex','--json']))
  assert.ok(result.result.operation)
  assert.ok(fs.existsSync(path.join(temp,'.agents','skills','review-notes','references','checklist.md')))
  assert.ok(JSON.parse(run(temp,['exec','--offline','--','agenthub','sync','--locked','--json'])).result.changes.length===0)
  console.log('Packaged agenthub executable: install and locked sync passed')
} finally { fs.rmSync(temp,{recursive:true,force:true}) }
