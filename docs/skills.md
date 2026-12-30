# Skills

Skills are prompt-based workflows, not running MCP servers. OpenCode lists
eligible skill metadata and loads the full body when invoked. Slim assigns
permissions and registers bundled skills in-process; it does not maintain a
second skill catalog or copy new skills into the user directory.

Plugin changes apply after reload. Slim skips disabled bundled Skills.
`autoinvoke_skills` controls advertisement in `<available_skills>`, not manual
invocation of an otherwise available skill. Same-named native user skills can
shadow bundled ones. Legacy verified unedited copies are cleaned up; managed
customized copies are kept, or backed up outside the host skill scan when
their bundled Skill is disabled and the move succeeds.

To deny a Skill from every source, use a native `skill.use` policy. The fork's
`disabled_skills` list instead disables bundled registration and suppresses
Slim grants; it does not remove native definitions from the host inventory:

```jsonc
{
  "policies": [
    { "action": "skill.use", "resource": "simplify", "effect": "deny" }
  ]
}
```

OpenCode applies this policy to the final Skill registry. Slim's Marketplace
dependency checks use that same native inventory, so a policy-denied required
Skill still prevents package use. Per-agent permissions are separate.

## Skill Slash Commands

For a generated command, use `/<skill-id> <arguments>`, not the skill's display
name. An existing explicit command takes precedence. Configure `skillCommandMode`
in Slim or override it per skill with `slim.command` in `SKILL.md` frontmatter:

| Mode | Behavior |
|---|---|
| `full` (default) | Inlines the skill body in the submitted prompt, followed by the user arguments. It does not require access to the native Skill tool. |
| `reference` | Asks the model to load the exact skill ID with the native Skill tool and includes the arguments. Normal tool permissions apply. |
| `none` | Omits the generated command, not the underlying skill or an explicit command. |

For example, put `command: reference` under `slim:` in YAML frontmatter.
A missing or invalid override inherits the global mode. A valid override
also works when the global mode is `none`. Invocation keeps
the session's agent, attachments and delivery mode. Inventory events refresh
the current location's registrations. Reload after changing the global mode,
resource prefixes or which supplemental files are present.

## Available Skills

| Skill | Purpose | Default owner |
|---|---|---|
| `simplify` | Behavior-preserving readability/complexity reduction | Oracle |
| `codemap` | Hierarchical repository maps and change tracking | Orchestrator |
| `clonedeps` | Approved, pinned dependency-source mirrors | Orchestrator |
| `delegation` | Scope and hand off specialist work; integrate the results | Orchestrator |
| `deepwork` | Heavy multi-pass coding workflow | Orchestrator |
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

You can assign Skills per agent in two complementary ways:

1. **In `oh-my-opencode-slim.json[c]` (registration defaults and presets):**
   Use `skills`, `skills_add`, `skills_remove`, and `skills_include_local` on
   any agent under root `agents` or a preset. Slim compiles these into the
   agent's registration rules. Use `"*"` to allow all, `"!name"` to deny, and
   `"?name"` to ask; `skills_remove` wins over `skills_add`. These directive
   tokens are not literal skill IDs:

   ```jsonc
   {
     "agents": {
       "oracle": { "skills_add": ["my-review-skill"] },
       "fixer": { "skills": [], "skills_include_local": true }
     }
   }
   ```

   `skills_include_local: true` adds native project names from eligible
   `.opencode/skills` and `.agents/skills` trees. It does not grant supplemental,
   global or external Skills. See [Project-local Customization](project-local-customization.md#supplemental-project-skills).

2. **In `opencode.json[c]` (authoritative native rules):**
   OpenCode evaluates native global rules and `agents.<id>.permissions` after
   Slim's registration defaults; the last matching rule wins:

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

Native rules govern access after registration. For managed children, specific
declared denials can additionally veto execution without writing native
session rules. See [Agent Permissions](configuration.md#agent-permissions).
Explicit Marketplace owner selectors can grant Skills beyond the default
manifest set; native rules and global policies can still narrow access. See
[Marketplace customization](marketplace.md#customize-an-installed-agent) and
[ADR-006](adr/006-per-agent-skill-and-mcp-selectors.md).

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
The existing script can migrate old cartography state; it is not a runtime
plugin lifecycle. Source: [Codemap skill](../src/skills/codemap/SKILL.md).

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
  ignore the repositories, not the manifest. Skip trivial utilities, transitive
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
