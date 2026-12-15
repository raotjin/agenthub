# AgentHub

AgentHub is a local-first CLI for finding, inspecting, installing, and pinning reusable Agent Skills across **Codex, Claude Code, and OpenCode**. It copies whole skill directories, keeps a deterministic team lockfile, and protects unmanaged and edited files. No AgentHub account, backend, or telemetry. Skills only: it does not install native hooks, commands, agents, MCP configuration, or background services.

## Install

Requires Node.js 22+ and npm. Git is only required by AgentHub for public HTTPS Git sources, or to clone this repository. This version is distributed from GitHub, not the npm registry.

```sh
git clone https://github.com/raotjin/agenthub.git
cd agenthub
npm ci
npm run build
npm install -g .
agenthub --help
```

Alternatively run `npm pack` after building, then `npm install -g ./agenthub-skills-0.1.1.tgz`. Use `node dist/cli.js` if you do not want a global executable.

## Walkthrough

Run in a checkout of this repository, or copy its `fixtures/` into a scratch project. The example is harmless and includes a bundled reference.

```sh
agenthub discover --agent codex,claude,opencode
agenthub catalog add examples fixtures/catalog.json
agenthub search verification
agenthub inspect examples:review-notes --show
agenthub validate fixtures/skills/review-notes --agent codex,claude,opencode
agenthub init --agent codex,claude,opencode
agenthub add examples:review-notes --dry-run
agenthub add examples:review-notes
agenthub doctor
```

Commit `agenthub.json`, `agenthub.lock.json`, and the source directory for local sources. Do **not** commit the generated destination directory for a skill you want AgentHub to own in each checkout. Leave unrelated agent configuration alone; ignore the specific generated skill directories if needed. Set consistent checkout bytes (e.g. LF for text and no newline conversion of binary files); the digest deliberately detects byte changes. On a teammate’s fresh checkout:

```sh
agenthub sync --locked --offline
agenthub sync --locked --offline
```

The second run has an empty change list. A Git pin can be retrieved from the public origin on the first run; omit `--offline` if the Git cache is not present.

Edit the original `fixtures/skills/review-notes/references/checklist.md` (not any installed copy), then:

```sh
agenthub update review-notes
agenthub update review-notes --apply
agenthub doctor --history
agenthub rollback OPERATION_ID --dry-run
agenthub rollback OPERATION_ID
```

Copy the reported update operation ID into `OPERATION_ID`. Rollback restores the prior deployments, ownership, manifest and lock bytes; it does not undo your manual source edit. After rolling back a local update, restore the pinned source bytes before running locked sync again. To preview removing the copies without touching the source:

```sh
agenthub remove review-notes --dry-run
```

A direct Git install needs no catalog: `agenthub add https://github.com/raotjin/agenthub.git --skill fixtures/skills/review-notes --ref main --agent codex`. Git revision comes from `--ref` (default remote HEAD); the lock records the actual immutable commit. Update Git-backed skills by ID, optionally with `--ref`, and review the reported candidate digest. Pass `--expect-digest HASH` when you want the apply to refuse any movement after preview. A changed existing integrity pin requires a new expected digest before application.

## Commands

| Command | Behavior |
|---|---|
| `init --agent LIST` | Create the project manifest and empty lock. |
| `discover --agent LIST` | List existing skills for the chosen adapters and scope, including visibility collisions and ownership. |
| `catalog add NAME INDEX`, `catalog list`, `catalog remove NAME` | Configure explicit local JSON or public HTTPS indexes. |
| `search TEXT [--catalog NAME]` | Search metadata in configured indexes; no global crawler. |
| `inspect SOURCE`, `validate SOURCE` | Resolve a local directory, `catalog:skill`, or public HTTPS Git repo. Use `--skill DIRECTORY` to select one package if the repo contains several, `--ref REF` for direct Git, `--show` to read the skill instructions as inert text. Inspect shows digest, version, files, adapter compatibility, and destination conflicts. |
| `add SOURCE [--agent LIST]` | Copy the package and pin it. First installation requires targets; otherwise manifest defaults are allowed. Add `--import` to vendor a standalone local package under `agenthub-sources/NAME`. Add `--adopt` only when existing directories already match the skill identity and digest. |
| `list`, `doctor` | List managed deployments and inspect root paths, likely visibility collisions, drift, and interrupted operations. |
| `sync [--locked] [--offline]` | Reconcile declared targets. Locked mode requires a consistent manifest/lock pair and verifies every digest without rewriting the pair. Without locked mode, a new/missing resolution can be added; changed bytes under an existing pin require `update`. |
| `sync --prune --dry-run` then `sync --prune --apply` | Preview then authorize removing stale, verified managed deployments. Without explicit pruning they are kept. |
| `update ID [--ref REF] [--apply]` | Inspect an update for one declared skill; only `--apply` can write. |
| `remove ID [--agent LIST]` | Remove verified managed copies from the selected or declared targets, preserving neighbors and source. |
| `doctor --history`, `rollback OPERATION_ID` | Look up and undo a committed operation, only if affected files and metadata still match its after-state. |
| `export`, `import BUNDLE [--apply]` | Export a portable manifest/lock JSON bundle. Import previews by default, and refuses to replace an existing AgentHub project. |

Use `agenthub CMD --help` for syntax. `--dry-run` calculates the plan without changing destinations, project files, catalog config, cache, or history. Git resolution may still fetch into an ephemeral scratch directory. Ordinary non-help output is indented JSON; `--json` wraps success as `{"ok":true,"result":...}` and errors as `{"ok":false,"error":{"code":N,"message":"..."}}`, on stdout. **Export the raw bundle without `--json`** for import. Use UTF-8 for output redirection, particularly in Windows PowerShell 5.

| Code | Meaning |
|---:|---|
| 0 | Request succeeded; doctor findings are part of the result. |
| 2 | Usage, required selector, or incompatible command flags. |
| 3 | Invalid input, package, configuration, or missing/inconsistent lock structure. |
| 4 | Collision, ownership or integrity conflict, stale plan, or interrupted/concurrent operation. |
| 5 | Network, Git, or offline cache miss. |
| 6 | Other I/O or internal failure. |

## Locations, portability, and recovery

- **Project by default:** `--project DIR` uses that directory. Otherwise use the nearest `agenthub.json` up to the nearest Git root, or that Git root, or the current directory. CLI source arguments are relative to the invocation directory. Catalog local sources and committed source paths are relative to the AgentHub project. User-wide changes always require `--user` and do not touch the project manifest.
- **Targets:** `--agent codex,claude,opencode` supports repetition; `claude-code` aliases `claude`. Per-adapter override: `--root codex=/path/to/skills` (on Windows, e.g. `--root "codex=C:\work\skills"`). Overrides must be repeated for future operations; they are not exported. AgentHub cannot promise that an agent scans a nonstandard root.
- **State:** `agenthub.json` stores requested sources and per-skill targets; top-level targets are defaults. `agenthub.lock.json` binds the normalized manifest and each exact source to a SHA-256 digest. A local skill hash covers relative paths, directories and file bytes, not timestamps, ACLs, owner or execute bits. Git does not track empty directories. The project pair uses schema 1; runtime validation also checks cross-file consistency, safe paths and digests. Machine-local ownership, user-scope manifests, catalogs, cache and operation histories live in `~/.agenthub`, configurable with `AGENTHUB_HOME`. `AGENTHUB_AGENT_HOME` selects an isolated agent home for tests. Never commit machine-local state or copies of its journal. Schemas are under [schemas/](schemas/); unsupported versions are rejected, not silently migrated. Back up files and use a version that supports the schema.
- **Portable bundle:** `agenthub export > bundle.json`. The bundle carries pinned source references but not skill bytes, local cache, absolute paths, credentials, or catalog location. Commit relative local sources with the project (including anything vendored by `add --import`), or copy those same paths before import; otherwise sync/import fails. A Git cache miss is recovered by syncing online. If a pinned commit is no longer retrievable, restore a verified cache or commit from a trusted copy; do not silently substitute HEAD.
- **Safe writes:** AgentHub validates/stages the plan, uses advisory writer locks for the local state and destination parents, then uses a pending journal and same-directory rename/backup. Locks coordinate AgentHub processes using the same machine and temporary lock location. They do not stop external programs editing files. An error rolls back completed steps where safe. If interrupted, wait for the writer lock to expire (about 20 seconds), then run `agenthub doctor --recover` with the original project/scope/root options. Recovery refuses conflicting external changes. Keep local history for rollback. This is process-interruption recovery on ordinary local filesystems, not a guarantee of transactional visibility to other apps, durability during power loss, or safe operation on shared/network filesystems.
- **Drift and trust:** There is no force switch. Back up local edits and restore original installed bytes before updating or removing a managed skill. Digest verification establishes byte identity, not publisher trust. Inspect the skill and its resources before use. AgentHub never executes skills, hooks, scripts or dependencies. Agents can still act on installed instructions when invoked under their own permissions. Contents and metadata are preserved, not converted between agents.
- **Fetching:** Only explicit catalog/source/resolve operations use the network. Public HTTPS only; no custom ports, queries, URL credentials, redirects, SSH or local Git transports. Git uses a temporary bare repository, a sanitized environment, no checkout, hooks, submodules, credential helpers or Git configuration from your home; public IPv4 is required. Catalogs are limited to 1 MiB; portable packages to 16 MiB and 1,024 entries; remote Git has time/output/disk limits. Temp fetch disk usage is monitored, not a filesystem quota. Package traversal, case folds, Windows reserved names, symlinks, junctions and common credential-file names are rejected. Only run against workspaces you control; a hostile same-user process with filesystem access is outside this CLI's trust boundary.

See [COMPATIBILITY.md](COMPATIBILITY.md) for native scopes, differences, and smoke-test coverage.

## Development

```sh
npm ci
npm run lint
npm run typecheck
npm test
npm run build
npm run pack:smoke
```

`npm run schemas` regenerates JSON Schemas. The fixture tests and package smoke don't need remote sources or real installations; npm uses the dependency cache populated by `npm ci`. CI runs the same checks on Windows, macOS and Linux with Node 22. For a local, non-inference discovery probe, run `node test/native-smoke.mjs` with `AGENTHUB_CODEX_WRAPPER` set to the Codex npm launcher JS and/or `AGENTHUB_OPENCODE_BIN` set to the OpenCode binary. The probe creates isolated homes and never prompts a model.
