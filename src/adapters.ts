import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { Agent, Scope, fail, fold } from './model.js'
import { guard, stat } from './files.js'

type Roots = { project: string, home: string, cwd: string }
type Location = { root: string, scope: Scope | 'system', kind: string }
type Adapter = {
  root: (r: Roots, s: Scope) => string
  visible: (r: Roots) => Location[]
  diagnosis: (meta: Record<string, unknown>) => string[]
  unsupported: (name:string, meta:Record<string,unknown>) => string | undefined
  rule: string
}
const at = (root: string, scope: Location['scope'], kind = 'native'): Location => ({ root, scope, kind })
const env = (key: string, fallback: string) => {
  const p = process.env[key]
  if (!p) return fallback
  if (!path.isAbsolute(p)) fail(key + ' must be absolute; fix it or use an explicit root')
  return path.normalize(p)
}
const codexHome = (r: Roots) => path.join(r.home, '.agents', 'skills')
const claudeHome = (r: Roots) => path.join(env('CLAUDE_CONFIG_DIR', path.join(r.home, '.claude')), 'skills')
const openHome = (r: Roots) => path.join(env('XDG_CONFIG_HOME', path.join(r.home, '.config')), 'opencode', 'skills')
function lineage(from: string, stop: string): string[] {
  const relative = path.relative(stop, from)
  if (relative.startsWith('..') || path.isAbsolute(relative)) return [stop]
  const parents = [from]
  while (parents.at(-1) !== stop) parents.push(path.dirname(parents.at(-1)!))
  return parents.reverse()
}
function ancestorRoots(r: Roots, dir: string, toHome = false) {
  return lineage(r.cwd, toHome && !path.relative(r.home, r.cwd).startsWith('..') ? r.home : r.project)
    .map(p => at(path.join(p, dir, 'skills'), 'project'))
}
function openAncestors(r: Roots, dir: string) {
  return lineage(r.cwd, path.parse(r.cwd).root).filter(p => p !== r.home)
    .map(p => at(path.join(p, dir, 'skills'), 'project', 'ancestor candidate'))
}
export const adapters: Record<Agent, Adapter> = {
  codex: {
    root: (r,s) => s === 'user' ? codexHome(r) : path.join(r.project, '.agents', 'skills'),
    visible: r => [
      ...(process.platform !== 'win32' ? [at('/etc/codex/skills', 'system')] : []),
      at(path.join(env('CODEX_HOME', path.join(r.home, '.codex')), 'skills'), 'user', 'legacy/config-home candidate'),
      at(codexHome(r), 'user'), ...ancestorRoots(r, '.agents'),
    ],
    diagnosis: () => ['Same-name Codex skills may coexist rather than override one another. Restart if discovery is stale; check skills.config in Codex settings.'],
    unsupported: () => undefined,
    rule: 'duplicates may coexist',
  },
  claude: {
    root: (r,s) => s === 'user' ? claudeHome(r) : path.join(r.project, '.claude', 'skills'),
    visible: r => [at(claudeHome(r), 'user'), ...ancestorRoots(r, '.claude')],
    diagnosis: meta => [
      ...(meta['disable-model-invocation'] === true ? ['Frontmatter disables automatic invocation.'] : []),
      ...(meta['user-invocable'] === false ? ['Frontmatter hides manual invocation.'] : []),
      ...(meta['paths'] !== undefined ? ['Frontmatter paths constrain discovery.'] : []),
      ...(meta['hooks'] !== undefined ? ['Review Claude-only hooks: they are preserved, not executed or translated by AgentHub.'] : []),
      ...(meta['allowed-tools'] !== undefined ? ['Review Claude allowed-tools permissions before invoking this skill.'] : []),
    ],
    unsupported: (name,meta) => ['synced','anthropic-skills','ship','ship-local','steward'].includes(name) ? 'Reserved or bundled command name in Claude Code' :
      ['disable-model-invocation','user-invocable'].some(k=>meta[k]!==undefined&&typeof meta[k]!=='boolean') ? 'Invocation flags must be booleans' : undefined,
    rule: 'enterprise > personal > project for unqualified collisions; nested skills may be qualified',
  },
  opencode: {
    root: (r,s) => s === 'user' ? openHome(r) : path.join(r.project, '.opencode', 'skills'),
    visible: r => [
      ...(process.env.OPENCODE_DISABLE_CLAUDE_CODE === '1' || process.env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS === '1' ? [] :
        [at(path.join(r.home, '.claude', 'skills'), 'user', 'compatibility'), ...openAncestors(r, '.claude')]),
      at(codexHome(r), 'user', 'compatibility'), ...openAncestors(r, '.agents'),
      at(openHome(r), 'user'),
      ...openAncestors(r, '.opencode').flatMap(l => [at(path.join(path.dirname(l.root), 'skill'), l.scope, 'legacy singular candidate'), l]),
      ...(process.env.OPENCODE_CONFIG_DIR ? [at(path.join(env('OPENCODE_CONFIG_DIR', ''), 'skills'), 'user', 'custom config candidate')] : []),
    ],
    diagnosis: meta => [
      'Native project copy takes precedence over compatible .agents and .claude copies in documented V2 discovery. Explicit settings may override it.',
      ...(meta['opencode/autoinvoke'] === false ? ['OpenCode frontmatter disables automatic invocation.'] : []),
    ],
    unsupported: (_name,meta) => meta['opencode/autoinvoke']!==undefined&&typeof meta['opencode/autoinvoke']!=='boolean' ? 'opencode/autoinvoke must be boolean' : undefined,
    rule: 'last registered source wins (documented OpenCode V2); explicit sources are not enumerated',
  },
}
export const home = () => path.resolve(process.env.AGENTHUB_AGENT_HOME || fs.realpathSync.native(os.homedir()))
export function destination(r: Roots, who: Agent, scope: Scope, overrides: Partial<Record<Agent, string>>) {
  const dir = overrides[who] ?? adapters[who].root(r, scope)
  guard(dir)
  if (stat(dir) && !stat(dir)?.isDirectory()) fail('Agent root is not a directory: ' + dir, 4)
  return dir
}
export function locations(r: Roots, who: Agent, overrides: Partial<Record<Agent, string>>) {
  const native = adapters[who].visible(r)
  if (overrides[who]) native.push(at(overrides[who], 'project', 'explicit root'))
  return [...new Map(native.map(l => [process.platform === 'win32' ? fold(l.root) : l.root, l])).values()]
}
export function rootEntries(root: string) {
  guard(root)
  return stat(root)?.isDirectory() ? fs.readdirSync(root) : []
}
