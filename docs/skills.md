# Skills

Skills are prompt-based workflows, not running MCP servers. OpenCode lists
eligible skill metadata and loads the full body when invoked. Slim assigns
permissions and supplements the native inventory with bundled and eligible
project skills through OpenCode’s skill editor.

Plugin changes apply after restart/reload. `disabled_skills` skips matching bundled Skills.
OpenCode policies control their global availability. `autoinvoke_skills` controls whether
registered bundled skills appear in OpenCode's `<available_skills>` system
prompt list (`false`, a `"*"` / `"!name"` filter list such as
`["*", "!deepwork"]`, or a `{ "<skill>": boolean }` map) while keeping them
registered for manual invocation. A same-named user skill directory overrides
the bundled version. Legacy unedited copies are cleaned up; edited copies are
retained.

To deny a Skill ID from every source, including user and plugin Skills, add an
OpenCode `skill.use` policy to `opencode.json[c]`:

```jsonc
{
  "policies": [
    { "action": "skill.use", "resource": "simplify", "effect": "deny" }
  ]
}
```

OpenCode applies this policy to the final Skill registry. Slim's Marketplace
dependency checks use that same native inventory, so a policy-denied required
Skill still prevents package use. Per-agent Skill permissions remain independent;
Slim does not synthesize global Skill denies.

## Skill Slash Commands

Use `/<skill-id> <arguments>` to invoke a skill from the native OpenCode
inventory. The command uses the skill ID, which can differ from its display
name. Explicit commands take precedence on a collision.

Set the plugin’s root `skillCommandMode` to choose the default:

| Mode | Behavior |
|---|---|
| `full` (default) | Sends the skill body in a `<skill-instruction>` block, followed by the arguments in `<user-request>`. |
| `reference` | Asks the model to load the exact skill ID using the native `skill` tool, followed by the original arguments. Skill loading is subject to the tool’s normal availability and permissions. |
| `none` | Omits the generated slash command. The skill remains available according to its native permissions. |

Override a skill’s mode in its `SKILL.md` YAML frontmatter:

```yaml
---
name: project-review
description: Review changes against project conventions.
slim:
  command: reference
---
```

An absent or invalid override inherits the plugin setting. A per-skill
`full` or `reference` override also works with a global default of `none`.
The `full` mode inlines the body directly in the submitted user prompt,
including when the session’s agent lacks access to the native skill tool.
The selected agent, tool permissions, user arguments, attachments and
delivery mode are carried through the native session invocation.

OpenCode skill and plugin inventory updates refresh the generated catalog
for the current location and workspace. Reload the plugin after changing
`skillCommandMode`, resource prefixes, or the set of supplemental project
skill files. The host editor is add-only for commands. If an earlier
transform adds an explicit command after the initial snapshot and under
the same generated name, a reload allows that definition to reclaim the
name.

## Available Skills

| Skill | Purpose | Default owner |
|---|---|---|
| `simplify` | Behavior-preserving readability/complexity reduction | Oracle |
| `codemap` | Hierarchical repository maps and change tracking | Orchestrator |
| `clonedeps` | Approved, pinned dependency-source mirrors | Orchestrator |
| `deepwork` | Heavy multi-pass coding workflow | Orchestrator |
| `delegation` | Guidance for scoping, handing off, and integrating work | Orchestrator |
| `verification-planning` | Design project-specific evidence before implementation | Orchestrator |
| `step-back` | Reassess snowballing patches and cleaner alternatives | Orchestrator |
| `deanchor` | Derive requirements without copying incidental examples | Orchestrator |
| `ai-estimates` | Estimate human-plus-AI work and external bottlenecks | Orchestrator |
| `reflect` | Evidence-based recurring workflow improvements | Orchestrator |
| `worktrees` | Safe isolated Git writer lanes | Orchestrator |
| `oh-my-opencode-slim` | Configure and improve this plugin | Orchestrator |

The Orchestrator's default wildcard permits all registered skills subject to
native `skill.use` policies and permissions. Specialist defaults are the named
grants above; open other installed skills with the native rules below. Full
workflow instructions have one source: the corresponding
[`src/skills/*/SKILL.md`](../src/skills/) files.

## Skills Assignment

OpenCode decides which skills each agent may activate. Skill registration owns
the ID, and native `agents.<id>.permissions` rules decide whether an agent uses
it. Put ordered rules in `opencode.json[c]`; the last matching rule wins:

```jsonc
{
  "agents": {
    "oracle": {
      "permissions": [
        { "action": "skill", "resource": "*", "effect": "deny" },
        { "action": "skill", "resource": "simplify", "effect": "allow" }
      ]
    }
  }
}
```

Slim registers each agent with the role default Skill grants above, so an agent
receives the skills its role expects without configuration. Native per-agent
rules can restrict those grants. A global allow can override registration
defaults, but [specific child denials](configuration.md#agent-permissions)
can still restrict a managed child. Use explicit role grants for exceptions.

Slim also accepts `skills`, `skills_add`, `skills_remove` and
`skills_include_local` to customize the role grants before native rules.

### Project-local discovery

`skills_include_local` considers `.opencode/skills/**/SKILL.md` and
`.agents/skills/**/SKILL.md` in the current directory and ancestors through the
host discovery limit. It honors `OPENCODE_DISABLE_PROJECT_CONFIG`; siblings,
global directories, URL sources and other external/compatibility roots are not
included. Duplicate names are granted once and OpenCode selects the actual
source.

Identity is read from frontmatter. On V2, keep the name equal to the directory's
path-derived native ID. Symlinked roots escaping their ancestor and symlinked
entries are skipped. Supplemental skills under configured `resource_prefixes`
are registered separately after containment and collision checks. Registration
does not automatically grant access; `skills_include_local` applies only to
native project skill discovery. See [Project-local Customization](project-local-customization.md)
for directory layout, precedence, and examples.

## codemap

Use for an unfamiliar repository or changed module layout. It creates
hierarchical `codemap.md` descriptions and `.local/.slim/codemap.json` hashes; agents
read the maps rather than repeatedly scanning unchanged source.

Ask the Orchestrator to run codemap. Manual commands from the bundled skill
directory, or with an explicit root:

```bash
node scripts/codemap.mjs init --root /repo --include "src/**/*.ts" --exclude "node_modules/**"
node scripts/codemap.mjs changes --root /repo
node scripts/codemap.mjs update --root /repo
```

The state tracks selected files and folder changes. Folder templates contain
responsibility, design, flow and integration sections for the writer to fill.
Generated maps live under `.local/.slim/codemaps/`, mirroring source directories.
The script can copy legacy codemap or cartography state into the new local
state path while retaining the original file. It is not a runtime plugin
lifecycle. Source: [Codemap skill](../src/skills/codemap/SKILL.md).

## clonedeps

Use when pinned dependency source answers a version-specific question better
than ordinary documentation. Read `.local/.slim/clonedeps.json` first, propose a small
clone plan for approval, then use direct Git operations. There is no helper
script or per-request dependency scanner.

- Clones live at `.local/.slim/clonedeps/repos/<owner>__<repo>/`, read-only and ignored.
  One repository path is shared by entries with different `packagePath` values;
  package/version suffixes do not create extra clone copies.
- The local `.local/.slim/clonedeps.json` records dependency name/version,
  repository URL, pinned ref/commit, path, package path and reason.
- Root `AGENTS.md` gets a concise **Cloned Dependency Source** section with
  paths and purposes.
- Prefer 0–3 recommendations and at most 3–5 core dependencies, HTTPS and pinned
  tags/commits. Never run install/build/test/lifecycle scripts from a clone.
- Ignore-file edits touch only owned marker blocks in
  `$GIT_COMMON_DIR/info/exclude` (leaving tracked `.gitignore` untouched) and
  ignore both clones and the local manifest. Skip trivial utilities, transitive
  inventories and ordinary docs lookups.

Source: [Clonedeps skill](../src/skills/clonedeps/SKILL.md).

## worktrees

Use isolated writer lanes for parallel/risky work or when another branch is
unfinished. The Orchestrator proposes slug, path, branch/base, purpose and owner,
checks workspace state, and coordinates validation/integration.

Worktrees live under `.local/.slim/worktrees/<slug>/`; the ignored
`.local/.slim/worktrees.json` records slug, branch, path, base, purpose, owner, status,
areas and creation time. Branches default to `omos/<slug>` unless the user
chooses another pattern. Specialists write and test only within their lane.

Mutating Git operations require confirmation. Cleanup refuses dirty worktrees
or unmerged branches without explicit approval. `reset --hard`, `clean`,
force-push and branch deletion are never automatic. Ignore updates touch owned
`$GIT_COMMON_DIR/info/exclude` markers only (leaving tracked `.gitignore`
untouched); there is no `.ignore` allowlist. Avoid this workflow
for tiny edits, non-Git projects or constrained disk space.

Source: [Worktrees skill](../src/skills/worktrees/SKILL.md). Native OpenCode
worktree tools can perform host operations; the skill adds writer ownership and
safe integration policy, not a second child execution system.

## deepwork

For a whole product, subsystem or heavy refactor, work in passes: thin end-to-end
outline, structure, then detail. Security and data correctness are not deferred.
Each pass uses disjoint lanes, focused evidence, proportionate final checks and
risk-triggered Oracle review. Small or routine changes do not need this workflow.

The resident skill is independently optional. `/deepwork <task>` is
self-contained and injects the bundled body; use `disabled_commands` to remove
the command.

Resume state stays small:

- `.local/.slim/deepwork/<session-id>.md`: status/slug router head.
- `.local/.slim/deepwork/<task-slug>/progress.md`: current pass, next step, decisions,
  lanes, ranked issues and project references; no activity log.
- Durable research/verdicts belong in existing tracked project documentation;
  generated or pinned assets stay at their producing paths.
- `.local/.slim/deepwork/` is ignored via `$GIT_COMMON_DIR/info/exclude` (leaving
  tracked `.gitignore` untouched). Obsolete receipt artifacts can be removed
  after review; do not bulk-migrate transient process notes into new archives.

Source: [Deepwork skill](../src/skills/deepwork/SKILL.md).

## reflect

`/reflect [focus]` reviews repeated work and suggests the smallest useful
workflow change: prompt/config rule, skill, command, agent, project playbook, or
nothing. `/reflect --sessions --last N` selects recent-session reflection.
Evidence beats one-off failures or speculative self-improvement. Ask before
changing user-owned configuration unless the exact edit was requested.

Use `disabled_commands: ["reflect"]` to remove the command independently of
the bundled Skill. The command requires a `reflect` Skill in the native
registry; a same-named user Skill satisfies this dependency. If none is
available, the command reports the missing dependency. See
[Session reflection ADR](adr/001-session-reflection-mode.md) for the design
reasoning and [Reflect skill](../src/skills/reflect/SKILL.md) for the workflow.

## Other workflows

- **simplify:** behavior-preserving clarity work, normally routed to Oracle;
  not feature implementation or a visual redesign.
- **verification-planning:** start from the claim and uncertainty, select the
  narrowest credible/repeatable evidence. Temporary verification scaffolding is
  removed; new dependencies or permanent debug surfaces need approval.
- **step-back:** pause snowballing patches, state the concern and cleaner
  alternative, then let the user decide. Not a ritual for small clear edits.
- **deanchor:** separate an example's requirements from its incidental wording;
  preserve exact reproduction when that is what the user asked for.
- **ai-estimates:** price AI-capable work at human-plus-AI speed while separately
  accounting for external waits/approvals. Do not use it for non-estimate tasks.
- **oh-my-opencode-slim:** inspect existing configuration first, change only
  recurring useful behavior, preserve user settings and explain activation/cost
  effects. See [Configuration](configuration.md).

Checks should establish the final state, not duplicate a default checklist in
every skill. Run repository/release-required commands and add independent review
only when the risk or uncertainty justifies it.
