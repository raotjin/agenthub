import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const repo=fileURLToPath(new URL('../',import.meta.url))
const tmp=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'agenthub-native-'))
const home=path.join(tmp,'home'), project=path.join(tmp,'repo'), other=path.join(tmp,'other')
for (const p of [home,project,other]) fs.mkdirSync(p)
const cfg=path.join(home,'.config')
const env={...process.env,HOME:home,USERPROFILE:home,APPDATA:path.join(home,'AppData','Roaming'),
  LOCALAPPDATA:path.join(home,'AppData','Local'),XDG_CONFIG_HOME:cfg,XDG_DATA_HOME:path.join(home,'.local','share'),
  XDG_STATE_HOME:path.join(home,'.local','state'),XDG_CACHE_HOME:path.join(home,'.cache'),CODEX_HOME:path.join(home,'.codex'),
  CLAUDE_CONFIG_DIR:path.join(home,'.claude'),AGENTHUB_HOME:path.join(tmp,'state'),AGENTHUB_AGENT_HOME:home,
  DO_NOT_TRACK:'1',DISABLE_TELEMETRY:'1',OPENCODE_DISABLE_AUTOUPDATE:'true',OPENCODE_DISABLE_DEFAULT_PLUGINS:'true'}
for (const k of Object.keys(env)) if (/^(?:OPENCODE_(?:CONFIG(?:_DIR|_CONTENT)?|SERVER_PASSWORD|SERVER_USERNAME)|OPENAI_API_KEY|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN)$/i.test(k)) delete env[k]
for(const k of ['APPDATA','LOCALAPPDATA','XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CACHE_HOME','CODEX_HOME','CLAUDE_CONFIG_DIR']) fs.mkdirSync(env[k],{recursive:true})
const code=path.join(repo,'dist','cli.js')
const fixture=path.join(repo,'fixtures','skills','review-notes')
function run(bin,args,cwd=project) { return spawnSync(bin,args,{cwd,env,encoding:'utf8',timeout:45_000,windowsHide:true}) }
function cli(args) { const res=run(process.execPath,[code,...args]); if(res.status) throw Error(res.stderr||res.stdout) }
function codexList(wrapper,cwd) {
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[wrapper,'app-server'],{cwd,env,stdio:['pipe','pipe','pipe'],windowsHide:true})
    const t=setTimeout(()=>{child.kill();reject(Error('Native Codex discovery timed out'))},25_000)
    const send=(v)=>child.stdin.write(JSON.stringify(v)+'\n')
    let settled=false, stderr=''
    child.stderr.on('data',b=>{stderr+=b.toString()})
    const lines=createInterface({input:child.stdout})
    const finish=(e,value)=>{ if(settled)return; settled=true;clearTimeout(t);child.stdin.end();child.kill();e?reject(e):resolve(value) }
    lines.on('line',line=>{
      let value
      try { value=JSON.parse(line) } catch { return }
      if (value.id===1) {
        if(value.error) return finish(Error('Codex initialize failed'))
        send({method:'initialized'})
        send({method:'skills/list',id:2,params:{cwds:[cwd],forceReload:true}})
      } else if (value.id===2) {
        if(value.error) return finish(Error('Codex skills/list failed'))
        finish(null,value.result?.data?.flatMap(x=>x.skills??[]).some(x=>x.name==='review-notes')??false)
      }
    })
    child.stdin.on('error',finish)
    child.on('error',finish)
    child.on('exit',()=>finish(Error('Codex server exited before discovery completed: '+stderr.slice(0,600))))
    send({method:'initialize',id:1,params:{clientInfo:{name:'agenthub-native-smoke',version:'0.1.0'},capabilities:{experimentalApi:true}}})
  })
}
function openList(bin,cwd) {
  const location='/api/skill?location%5Bdirectory%5D='+encodeURIComponent(cwd)
  const rq=run(bin,['api','--standalone','GET',location],cwd)
  try {
    const obj=JSON.parse(rq.stdout)
    const skills=Array.isArray(obj)?obj:obj.data
    return { exit:rq.status, found:Array.isArray(skills)&&skills.some(x=>x.id==='review-notes'||x.name==='review-notes'), count:Array.isArray(skills)?skills.length:null }
  } catch {return {exit:rq.status,found:false,details:'Native API did not return JSON'}}
}
try {
  run('git',['init','-q'])
  cli(['add',fixture,'--import','--agent','codex,claude,opencode'])
  const codex=process.env.AGENTHUB_CODEX_WRAPPER
  const opencode=process.env.AGENTHUB_OPENCODE_BIN
  const native={}
  if (codex) {
    native.codex={version:run(process.execPath,[codex,'--version']).stdout.trim()}
    try {native.codex.project=await codexList(codex,project)} catch(e) {native.codex.projectError=e.message}
  }
  if (opencode) native.opencode={version:run(opencode,['--version']).stdout.trim(),project:openList(opencode,project)}
  cli(['add',fixture,'--import','--user','--agent','codex,claude,opencode'])
  if (codex) {try {native.codex.user=await codexList(codex,other)} catch(e) {native.codex.userError=e.message}}
  if (opencode) native.opencode.user=openList(opencode,other)
  console.log(JSON.stringify(native,null,2))
} finally { fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5,retryDelay:200}) }
