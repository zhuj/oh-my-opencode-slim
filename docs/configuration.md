# Configuration Reference

Core settings, feature switches, and configuration precedence for the current
OpenCode 2.6.0+ plugin. The generated
[`oh-my-opencode-slim.schema.json`](../oh-my-opencode-slim.schema.json) lists
accepted fields and types. Feature-specific settings live in the guides linked
below; they are not separate configuration systems.

## Config Files

| Location | Purpose |
|---|---|
| `<user-config>/opencode.json[c]` | Native OpenCode providers, permissions and `plugins` registration |
| `<user-config>/oh-my-opencode-slim.json[c]` | User-wide Slim agents, presets and optional features |
| `<directory>/.opencode/oh-my-opencode-slim.json[c]` | Project and ancestor overrides |

Slim looks first in `OPENCODE_CONFIG_DIR` when set, then in
`$XDG_CONFIG_HOME/opencode` (or `~/.config/opencode`). It reads the first user
file found, not both. Writes target the configured user directory. JSONC accepts
comments and trailing commas; `.jsonc` wins within a directory. Use
`{env:NAME}` for environment substitution; an unset value is empty.

Loading order is user configuration, then ancestor project configurations from
the filesystem root down to the current directory. Closer layers override
matching values, preserving unrelated settings. Objects merge; ordinary arrays
replace inherited arrays. Presets have the rules below.
Only ancestors are inherited, not siblings. Projects under `$HOME` also inherit
`~/.opencode`, which can override matching user-wide settings.

**Trust every inherited directory.** Project configurations and prompt files can
change agents, permissions and executable ACP commands. Set
`OPENCODE_DISABLE_PROJECT_CONFIG=true` or `1` to disable project configuration,
prompt and local-skill discovery while retaining user configuration.

Configuration writes preserve symlinks and update their resolved targets.
Dangling or unresolvable links make the write fail. Backups are written beside
the configuration path. Marketplace project-scoped writes target the current
project, never an ancestor.

| Environment variable | Effect |
|---|---|
| `OPENCODE_CONFIG_DIR` | Preferred user configuration directory |
| `XDG_CONFIG_HOME` | Base of the default user configuration directory |
| `OH_MY_OPENCODE_SLIM_PRESET` | Override the configured preset selection |
| `OPENCODE_DISABLE_PROJECT_CONFIG` | Skip project configuration, prompts and project Skill discovery |
| `OH_MY_OPENCODE_SLIM_DISABLE` | `1`, `true`, `yes` or `on` skips all Slim setup; OpenCode still loads the package |

Run `oh-my-opencode-slim doctor` from the project to inspect discovered layers
and warnings. Unreadable or invalid layers are normally skipped without losing
other layers. Explicit unsupported host settings instead refuse startup with
the source path before merging; a nearer override cannot hide them. See
[Upgrading](installation.md#upgrading).

Configuration snapshots revalidate file identity and referenced environment
values. See [Runtime Efficiency](runtime-efficiency.md) for cold-loading and
refresh costs.

## Minimal Setup

Merge this into an existing Council/Observer configuration to use those
specialists with OpenCode's own primary agent. Keep your vision-capable
Observer model and `council.presets`:

```jsonc
{
  "backgroundJobs": { "mode": "off" },
  "tui": false,
  "autoUpdate": false,
  "liveConfigRefresh": false,
  "interview": { "enabled": false },
  "marketplace": { "enabled": false },
  "companion": { "enabled": false },
  "disabled_agents": [
    "orchestrator",
    "explorer",
    "oracle",
    "designer",
    "fixer",
    "councillor",
  ],
  "replaceBuiltinSubagents": false,
  "disabled_commands": ["deepwork", "reflect"],
  "disabled_hooks": [
    "phase-reminder",
    "foreground-fallback",
    "deepwork-goal",
    "chat-headers",
    "cache-monitor",
    "tool-loop-guard",
    "search-path-guard",
    "absolute-path-rescue",
    "apply-patch",
  ],
  "disabled_tools": [
    "webfetch",
    "ast_grep_search",
    "ast_grep_replace",
    "acp_run",
  ],
}
```

OpenCode selects the default primary. Set `default_agent` in `opencode.json[c]`
to choose it explicitly, and switch any existing session that still selects the
removed Slim Orchestrator. A native agent with the same ID is not removed.
Use [native delegation permissions](#native-delegation-permissions) to restrict
which specialists that primary can call. Keep `council-inject` for keyword
invocation. Observer's `auto` relay works from a non-vision primary; set
`image_routing: "direct"` to leave images inline and delegate files manually.
Restarts are required to measure cold-start savings: an already evaluated ESM
module stays loaded even after its hooks are disposed.

Observer, Council, and Councillor deny every Skill by default because they hold
no role grants. To deny a Skill or MCP for all agents, add an OpenCode
`skill.use` or `mcp.use` policy to `opencode.json[c]`; per-agent Skill and MCP
access uses native `agents.<id>.permissions` rules in `opencode.json[c]`. See
[Skills](skills.md#skills-assignment) and [MCPs](mcps.md).

### Implied switches

| Switch | Additional disables normally unnecessary |
|---|---|
| `tui: false` | `sidebar: false`, `/killall`, `/subagent`, `/queue`, TUI `/preset`, pane settings |
| `interview.enabled: false` | `/interview`, `/implement`, `interview_submit_state` |
| `marketplace.enabled: false` | `marketplace_inspect`, `marketplace_manage` |
| `backgroundJobs.mode: "off"` | Slim task tools, admission queue and `/queue`; session routing unless explicitly enabled |
| Disabled `foreground-fallback` hook | `fallback.enabled: false` |

These implications are one-way. Keep a granular disable if its feature remains
active, or as an explicit veto against a nearer layer enabling that feature.

## Full Option Reference

### Core and feature switches

| Option | Default | Purpose |
|---|---|---|
| `preset` | Unset | Select startup agent configuration from `presets` |
| `routingBlock` | `false` | Add a static agent inventory to the stock orchestrator prompt without exposing hidden Council seats. The native tool provides its permission-filtered roster independently |
| `presets` | Unset | Named agent configurations; optional single-parent `extends` |
| `agents` | Unset | Overrides shared across presets; unknown safe names define custom agents |
| `setDefaultAgent` | `true` | Use the enabled Slim Orchestrator as the default unless a native default supersedes it. This switch does not disable the agent |
| `backgroundJobs.mode` | Unset | Unset or legacy `managed` enables the admission queue and native task controls. Explicit `native` enables native task controls with an optional queue. `off` disables both |
| `backgroundJobs.queue.enabled` | Follows mode and limits | Override queue enablement. Explicit `native` enables the queue when `concurrency` is present unless this switch is `false`. `off` always disables it |
| `backgroundJobs.concurrency.defaultConcurrency` | `0` | Default cap on open native admissions in the directory. Limits accept integers from 0 to 1000. `0` means unlimited |
| `backgroundJobs.concurrency.providerConcurrency` | `{}` | Caps keyed by provider ID, overriding the default cap |
| `backgroundJobs.concurrency.modelConcurrency` | `{}` | Caps keyed by `provider/model` without a variant, overriding the provider cap |
| `sessionPresetRouting` | Follows task mode | Independently enable persisted per-session inference bindings; `native` defaults on, `off` defaults off |
| `replaceBuiltinSubagents` | `true` | Hide undeclared native `general`/`explore`; `false` keeps their host configuration |
| `freshForIndependentWork` | `false` | Native v2 `subagent` guidance: omit `sessionID` for a new deliverable, investigation, or verification scope; keep it for same-deliverable follow-ups and explicit resumes |
| `tui` | `true` | Enable all Slim TUI surfaces and server-side sidebar recording |
| `sidebar` | `true` | Sidebar switch (`boolean`) or object `{ enabled?, agentNameColor?, modelColor? }` for independent sidebar-local colors; other TUI features remain enabled when off |
| `compactSidebar` | `true` | Compact rather than expanded sidebar layout |
| `sidebarShowHiddenAgents` | `false` | Show Council internals as sidebar rows; registration and native agent visibility are unchanged |
| `liveConfigRefresh` | `true` | Watch configuration candidates for inference-profile refresh; no watcher is created without a consumer |
| `resource_prefixes` | `[".local", ".local/.slim", ".opencode"]` | Ordered project resource prefixes. An explicit empty array disables supplemental resource discovery |
| `skillCommandMode` | `"full"` | Control generated skill commands with `"full"`, `"reference"` or `"none"` |
| `stripOrchestratorModel` | `false` | Omit Orchestrator `model`/`variant` from agent registration unless the selected resolved preset defines `orchestrator.model`; session selections and configured fallback entries are unchanged |
| `autoUpdate` | `true` | Enable Slim TUI update checks and notices; host package management is separate |
| `questionTimeoutMs` | Unset/`0` | Opt-in automatic answer for eligible unanswered questions; enabled range 60,000–2,147,483,647 ms |
| `image_routing` | Observer-dependent | `auto` relays supported attachments when native vision is unavailable; `direct` leaves them inline |
| `interview.enabled` | `true` | Enable the Interview subsystem |
| `marketplace.enabled` | `true` | Enable Marketplace operations and activation |
| `companion.enabled` | `false` | Enable the optional desktop Companion |
| `multiplexer.type` | `"none"` | Select an optional child-pane backend |
| `multiplexer.agents` | `["*"]` | Filter which subagents open panes, not which can run; see [Multiplexer Configuration](multiplexer-integration.md#configuration) |

In both sidebar layouts, click an agent row to expand (`▸`) or collapse (`▾`)
its sessions, even for a single running, completed, or stopped session. Click
a session row to open it. Agents without sessions have no arrow.

`questionTimeoutMs` requires an attached Slim TUI with `tui` enabled. It answers
questions that permit custom responses, never permissions or closed-choice
requests. Restart the TUI after changing it; an already-open question is not
re-armed on restart.

`freshForIndependentWork` appends one guideline to the native v2 `subagent` tool
description. It never inspects or rewrites delegation arguments: the host starts
a fresh child when `sessionID` is omitted and continues the exact child when it
is present, so explicit resume keeps working. Reload the plugin after changing
this setting; starting a new session alone does not reload it.

Observer is disabled by default. Removing it from `disabled_agents` enables the
agent; configure a model that accepts images. When `image_routing` is omitted,
it resolves to `auto` with Observer enabled and `direct` otherwise. Explicit
`auto` requires Observer. Vision-capable request models keep their attachments
inline; `direct` leaves Observer available for manual delegation. Supported
pasted images saved under `.local/.slim/images/<session>/` remain until you remove
them. PDFs, remote-only images and tool-produced media are not automatically
saved by this relay.

### Disable lists

| Option | Effect |
|---|---|
| `disabled_agents` | Omits only Slim's registration for named agents; default `["observer"]`. A host agent with the same ID is not removed. Includes `orchestrator`; disabling bare `councillor` leaves `councillor-<seat>` agents available |
| `disabled_tools` | Skip Slim tool registration and implementation loading; native tools are unaffected |
| `disabled_hooks` | Stop the named interception/injection/observation hooks; see [Hooks](#hooks) |
| `disabled_commands` | Remove only the named Slim command; see [Slash Commands](#slash-commands) |
| `autoinvoke_skills` | Control whether registered bundled skills are advertised in the model's `<available_skills>` prompt list (`boolean`, `"*"` / `"!name"` filter list, or `{ "<skill>": boolean }`); `false` entries remain manually invocable |

Disabling Slim `webfetch` preserves the native tool. Disabling `acp_run` also
removes wrapper agents that cannot execute. Council is absent when unconfigured;
explicitly disabling `council` removes its seat chain too. Individual dynamic
`councillor-<seat>` agents can be disabled by exact name.

`disabled_mcps` filters Slim built-ins and MCP selections. `disabled_skills`
filters bundled skills and agent grants. For global enforcement across sources,
use native `mcp.use` and `skill.use` policies in `opencode.json[c]`.

`disabled_agents` omits only Slim's registration; it does not remove a native
agent with the same ID. To recreate a disabled agent as a primary, define the
exact registered ID (for example `observer`) in a host `agent/<id>.md` and add
`agents.<id>.permissions` rules in `opencode.json[c]`. The last native
definition for an ID wins, and Markdown frontmatter in a directory is applied
after JSON in that same directory; put `disabled: true` in the last definition
you want to suppress. Run `/reload`, then verify the registry at `/api/agent`.

## Agent Settings and Presets

The same agent fields work under root `agents` and a preset. Put a value inside
presets when it should vary by lineup; root `agents` overrides every preset.

| Field | Meaning |
|---|---|
| `model` | Scalar `provider/model`, or a non-empty ordered chain of IDs / `{ id, variant }` entries |
| `variant` | Provider-specific variant; overrides the first chain entry's variant |
| `temperature` | Number 0–2; omission retains the host default |
| `options` | Provider-specific inference options |
| `inheritModelFrom` | `session` or `orchestrator`; follow the live model instead of a configured primary |
| `prompt` | Nonempty inline replacement; wins over a prompt file |
| `orchestratorPrompt` | Additional routing guidance for a non-Orchestrator specialist |
| `description` | Short description of when to delegate, shown in the native `subagent` roster |
| `displayName` | Unique user-facing alias, not a new canonical agent name |
| `color` | Six-digit hex or `primary`, `secondary`, `accent`, `success`, `warning`, `error`, `info` |

Use `permission` for Slim role overrides, `skills`, `skills_add`,
`skills_remove`, `skills_include_local` and `mcps` for resource selection.
Host rules in `agents.<id>.permissions` apply separately. See
[Agent Permissions](#agent-permissions), [Skills](skills.md#skills-assignment)
and [MCPs](mcps.md).

### Preset inheritance

```jsonc
{
  "preset": "review",
  "presets": {
    "base": {
      "oracle": { "model": "provider/model-a" },
      "fixer": { "model": "provider/model-b" }
    },
    "review": {
      "extends": "base",
      "oracle": { "model": "provider/model-c" }
    }
  }
}
```

One parent is supported. Overlapping agent fields follow:

**ancestor preset < child preset < root `agents` < native host configuration**.

Inheritance cycles and missing parents are errors. New preset names use letters,
digits, `-` and `_`; reserved JavaScript properties and `__omo_*` are rejected.
Existing names outside that syntax remain selectable.

### Runtime Preset Switching

The configured `preset` selects startup agent settings. With session routing
enabled, `/preset <name>` applies resolved subagent inference settings to the
current session, not the global default. The TUI manager also offers **Global
default**, which writes configuration for sessions that have not yet bound.
Root sessions save the effective default before their first prompt unless you
already applied a preset. Those bindings survive configuration edits and
restarts. To adopt an edited definition, run `/preset <name>` again.
See [Preset Switching](presets/preset-switching.md) for scope and failure rules.

`sessionPresetRouting: false` skips the binding store, session RPC and native
executor wrapper without disabling static presets or global editing. With
routing off, children use registered agent settings. `disabled_commands:
["preset"]` removes command/RPC/editor entry points but is not the internal
routing switch. Live refresh only updates inference fields, not prompts,
permissions or registration; those require a new host generation.

For Orchestrator model precedence and session overrides, see
[Orchestrator model selection](#orchestrator-model-selection).

### Model references and inheritance

Qualified model references use `provider/model[#variant]`. The first slash
separates the provider. Further slashes and literal colons belong to the model
ID. For example, `openrouter/team/model:free#high` selects the
`team/model:free` model from `openrouter` with variant `high`. Use
`resolve_model` to check available references before adding them to a preset.
Use the selectable OpenCode ID, not the provider’s API model name. Two
different IDs can point to the same API model.

- `model: { "dynamic": "selected" }` asks OpenCode to use the current session
  model. It clears a configured agent model and its fallback chain, preserving
  an explicit nonempty agent variant. Scalar `"opencode_model"` and
  `"inherit"` are accepted as legacy spellings.
- A concrete scalar `model` wins over `inheritModelFrom` in the same effective override.
- Inheritance without a model clears a lower-layer model, including a host
  model. Both sources follow the live session/Orchestrator selection.
- An array plus inheritance follows the live model while retaining the array as
  its fallback chain. The followed model is not retried as a chain candidate.
- An inline chain-head variant belongs to that model and is cleared during
  inheritance; set an agent-level variant when it should apply regardless.
- Without either field, normal precedence applies; unconfigured Fixer retains
  its Explorer-model default.
- Do not combine an array `model` with `inheritModelFrom: "session"` on
  Orchestrator if you want the array to set its agent default: the combined
  policy leaves the array for fallback rather than using its head as the agent
  default.

Independent specialists use their own chains. When choosing a model for a
new delegation, Slim skips models and variants missing from a known chat
catalog. It also skips providers abandoned by a confirmed parent fallback.
An unavailable inherited choice can use the specialist's chain if fallback is
enabled. With `foreground-fallback` in `disabled_hooks`, Slim still checks
the initial choice but never walks the chain.
Request/content-policy failures and manual selections do not mark a provider
as down. Explicit tool model overrides still go to OpenCode unchanged.

### Orchestrator model selection

By default, the first entry of Orchestrator's resolved `model` array is its
agent default. OpenCode uses an existing session selection first, then the
agent default if available, then its own default. For a new TUI session, a
valid pick remembered for the location and agent takes precedence over the
agent default. Applying a session preset changes delegation settings without
changing the running root's model.

The same array supplies ordered fallback candidates. If the selected model is
outside the chain, failover scans from the first configured entry, skipping
models already tried. The chain does not cap spending.

`/api/agent` shows the registered agent default, not the session's model. The
plugin's `foreground-fallback` logs show model switches, not a complete usage
history.

When `stripOrchestratorModel` applies, it can suppress a host-configured agent
default in the registered agent. It does not edit the config file.

### Agent Display Names

Aliases are normalized by trimming whitespace and an optional `@`. They must be
unique and cannot collide with canonical agent names. Mentions in the final
Orchestrator prompt and custom routing snippets use the configured display name;
TUI history, models and click targets stay keyed by canonical identity. Aliases
and configured colors are frozen until reload. Councillor color overrides
Council color for seats.

On OpenCode v2, the sidebar uses the visible agent's explicit `#RRGGBB` color
or the host's categorical palette in its default TUI design. An agent with
`displayName` uses the color of that visible host entry. Use a hex value to
set an explicit color in both places. Explicit hex colors also survive hidden
rows and configured rows missing from the live roster. V2 does not accept agent
color tokens such as `info` or `primary`. The v2 plugin API does not expose the
legacy design setting (`experimental.new-designs: false`), so automatic shades
may differ from native colors in that mode.

To style sidebar agent names and model labels independently without changing
OpenCode's prompt status line, set `sidebar` to an object with
`agentNameColor` and/or `modelColor` (e.g.
`{ "agentNameColor": "#f5a742", "modelColor": "muted" }`). Each field accepts
`#RRGGBB`, `"agent"` (default: follow each agent's resolved color), `"text"`,
`"muted"`, or a theme token (`primary`, `secondary`, `accent`, `success`,
`warning`, `error`, `info`). Omitting a field keeps the agent's color for that
surface.

## Prompt Overriding

Create replacement or append files under
`<user-config>/oh-my-opencode-slim/` or
`<directory>/.opencode/oh-my-opencode-slim/`:

| File | Effect |
|---|---|
| `<agent>.md` | Default replacement when no inline `prompt` exists |
| `<agent>_append.md` | Append after whichever base prompt wins |

### Prompt Lookup Precedence

Replacement and append files are resolved **independently**:

1. Current project's `<preset>/<agent>.md`, then `<agent>.md`.
2. Repeat that order in each ancestor, nearest first.
3. Preset files in the user search directories, in [config lookup order](#config-files).
4. Root prompt files in the same user search order.

The corresponding `_append.md` uses the same search. A nearer root file beats a
farther preset-specific file. Only the first file of each kind is used; ancestor
append files are not concatenated. A preset without an inline prompt can share
a root prompt file across lineups. Project discovery obeys the trust/disable
rules in [Config Files](#config-files).

### Prompt Composition Rules

The base is **inline `prompt` > resolved file > agent default**. When inline and
file prompts coexist, Slim warns that inline wins. Append text follows that
base, separated by two newlines. File and append inputs can come from different
locations. Slim prepends its shared agent instructions to the resulting prompt.

For selective reuse, put `<!-- slim-prompt-template:v1 -->` on the first line of
a replacement or append input. References such as `{{slim.section.agents}}`
render the supported section in place. The available sections are
`intent_gate`, `agents`, `task_management`, `verification`, `orchestration`,
`delegation` and `result_synthesis`. Escape a reference with a leading
backslash to keep it literal. Unknown or malformed references in a marked
template fail load with the template source. Plain prompts keep their text.

When a primary declares `subagents`, the `agents` section uses the same
normalized allowlist as the projected permission. If an explicit delegation
permission takes precedence, the section is empty and OpenCode supplies the
effective roster through its native tool.

OpenCode owns the final registered `system` and renders the request. A native
`agent/orchestrator.md` replacement does not get Slim's prompt appended again.
Replacing the Slim base prompt leaves configured routing hints in place.
Neither form of replacement changes the keyword-triggered Council hook.

### Host Vocabulary in Custom Prompts

Use native `subagent`, `agent` and `sessionID` names in every supplied prompt:
inline strings, files, append files, custom/ACP routing and Council seat
guidance. Slim does not rewrite delegation vocabulary. Display-name substitution
is separate: it rewrites `@<internalName>` mentions in the final Orchestrator
prompt and routing snippets.

Put role-specific delegation criteria in the agent's `description`. OpenCode
includes it in the native `subagent` roster. Slim separately identifies hidden
Council seats, which are not in that roster.

### Custom Routing Guidance (`orchestratorPrompt`)

Non-Orchestrator agents can add routing guidance under a project-specific
section of the Orchestrator prompt. Use this for cross-agent policy rather than
repeating `description`. It is omitted for disabled agents. Start the guidance
with `@<agent-name>`; setting it on Orchestrator is rejected.

For an ACP wrapper, `acpAgents.<name>.orchestratorPrompt` accepts a string to
replace the default routing block, or `false` to omit it while keeping the
wrapper and `acp_run` available.

## Custom Agents

Unknown safe names under `agents` create specialists by default:

```jsonc
{
  "agents": {
    "reviewer": {
      "model": "provider/model",
      "prompt": "Review the named code; report evidence and risks, do not edit.",
      "description": "Use for focused code-risk reviews, not routine edits."
    }
  }
}
```

Custom agents need a model or `inheritModelFrom` and cannot collide with built-in, ACP, display or
reserved Council-seat identities. Missing models are reported and skipped.
`librarian` remains a reserved alias for Explorer: explicit Explorer fields win;
use `explorer` in new configuration. Declare the custom agent's native
permissions separately under `agents.<id>.permissions` in `opencode.json[c]`.

Slim treats the legacy `primary` field in custom agent settings as removed;
those agents still register as specialists. Configure additional selectable
primaries in native OpenCode agent settings.
Use `subagents: ["fixer", "@researcher"]` on the Slim orchestrator to scope
its delegation. The entries accept registered names or configured
display aliases. Slim compiles the list to ordered native rules with a
wildcard deny followed by exact allows. An empty list denies all delegation.
A configured `permission.task` or `permission.subagent` takes precedence,
and native OpenCode user permissions still apply. Use native rules directly
for wildcard patterns or delegates registered outside Slim.

## Agent Permissions

Slim registers each agent with role default rules at registration. After that,
OpenCode evaluates native global rules, then `agents.<id>.permissions`, then
session rules; the last matching rule wins. To configure native permissions,
declare ordered rules in `opencode.json[c]`:

```jsonc
{
  "agents": {
    "oracle": {
      "permissions": [
        { "action": "skill", "resource": "*", "effect": "deny" },
        { "action": "skill", "resource": "simplify", "effect": "allow" },
        { "action": "context7_*", "resource": "*", "effect": "allow" },
        { "action": "subagent", "resource": "*", "effect": "deny" }
      ]
    }
  }
}
```

Each rule has `action`, `resource`, and `effect` (`allow`, `ask`, or `deny`).
Use native action names: `shell`, `subagent`, `skill`, `read`, `edit`,
`external_directory`, or `<server>_*` for an MCP namespace. `resource` is `*`,
a Skill ID, an agent ID, or a command/path pattern. Slim's internal `bash` and
`task` names map to native `shell` and `subagent` in its role defaults only.

**Root and child sessions differ.** A native global allow can override role
defaults at registration. When OpenCode evaluates a managed child's permission
request, Slim checks the role's specific denials. A global allow cannot
let a leaf agent delegate or a read-only agent edit. A permission map that
omits both `task` and `subagent` keeps the role's nesting policy.

Before a tool runs, Slim also blocks actions the role denies for every
resource. This covers tools that never ask for permission, even if the host
offers them to the model. A rule with a narrower exception is not a blanket
ban: resource checks depend on the tool submitting the resource to OpenCode.

The action is the tool’s explicit permission key or, by default, its full
registered ID including the namespace. Action patterns ignore case on
Windows only. File resources follow the host’s platform defaults: Windows
paths ignore case and POSIX workspace paths preserve it, even on a Windows
host. The hook does not expose volume settings.
For paired machines with unknown path casing, Slim denies the request if
either interpretation denies it.

Slim does not append the wildcard-action default or replace an explicit
consent exception with a blanket deny. Allowed exceptions cannot bypass a
narrower native denial or consent requirement. Root sessions, foreign agents
and children without a ceiling keep native rules. A retained native `explore`
is not Slim's `explorer`. Unlike a registered display name, a lookup alias
does not give Slim authority over another agent.

Ordinary child checks can deny an action but never grant one. They do not
write session permissions: OpenCode copies those to descendants, which may
have different native restrictions. Only [Marketplace packages](marketplace.md#customize-an-installed-agent)
use session rules and a saved baseline for their manifest limits.

### Slim registration

1. Explicit `permission` supplies the base.
2. Resolved skill directives, explicit skill permission rules and local
   discoveries are merged in order. Explicit selections, removals and disabled
   skill IDs keep their configured effect. Automatic additions honor author
   rules.
3. MCP selections fill only missing `<mcp>_*` keys; explicit action entries win.
4. Native host rules and role/package capability ceilings can further restrict
   the resulting grants.

### Evaluation order

1. Slim's role defaults are registered with the agent.
2. Native global `permissions` rules follow.
3. Native `agents.<id>.permissions` rules follow.
4. Native session rules follow.
5. At permission evaluation, specific child denials can further restrict the result.

The last matching native rule wins within steps 1 to 4. Native policies for
`skill.use` and `mcp.use` still deny use at the final registry or inventory.
Use `skill` for Skill IDs and `<mcp>_*` for MCP server namespaces. Other
actions cover files, shell commands and delegation. See [MCPs](mcps.md) and
[Marketplace](marketplace.md#customize-an-installed-agent) for package
ceilings.

### Native Delegation Permissions

Set ordered `subagent` rules in **OpenCode's** `opencode.json[c]`. For example,
permit only `fixer` when the active agent is `orchestrator`:

```jsonc
{
  "agents": {
    "orchestrator": {
      "permissions": [
        { "action": "subagent", "resource": "*", "effect": "deny" },
        { "action": "subagent", "resource": "fixer", "effect": "allow" }
      ]
    }
  }
}
```

Use the exact registered IDs, including a configured visible alias where used.
To keep Council under a restrictive policy, allow its synthesis agent and the
configured `councillor-<seat>` IDs as well. OpenCode enforces the rules even for
hidden seats. Slim's role defaults deny nested dispatch for most agents.
To change a managed child's stance, configure its Slim delegation permission
explicitly rather than relying on a global allow.

### Local skills and skill policies

`skills_include_local: true` adds discovered native project skills. Supplemental
skills from `resource_prefixes` are still discovered and registered, but are not
automatically granted: OpenCode authorizes by ID and can refresh the
winning definition independently of agent policy. Use explicit skill policies
when you intend to grant access by ID. Native skills win name collisions.
Overlapping supplemental roots are searched nearest ancestor first, then in
prefix order. Hidden directories and skill names are skipped. An empty
`resource_prefixes` list leaves native skill discovery to OpenCode. See
[Skills](skills.md) for command modes and resource layout.

In skill selection arrays, `*` allows all, `!name` denies a name, and `?name`
asks before use. Names may be patterns where the host permission language
supports them. `skills_add` and `skills_remove` adjust the inherited list. An
actual discovered or disabled skill ID must be literal and cannot contain
`*` or `?`. Exact decimal IDs from `0` through `4294967294` are rejected in
skill policy because JavaScript would reorder those keys and change the
decision. For example, `123*` is a valid rule pattern, and `01` is a valid
literal ID.

## Model fallback

Each entry in an agent's `model` array needs a `provider/model` ID. Slim warns
and drops invalid entries from agent and preset chains. If none remain, Slim
ignores that model override and keeps the rest of the configuration layer.

| Setting | Default | Effect |
|---|---|---|
| `fallback.enabled` | `true` | Enable automatic model-chain intervention |
| `fallback.maxRetries` | `3` | Host retries tolerated before advancing the chain; `0` advances immediately |
| `fallback.retryDelayMs` | `500` | Delay placed on the host retry decision after a model switch; `0` disables that delay |
| `fallback.reprobe.afterHours` | omitted | On v2, hold a confirmed fallback for this many hours, then try the original model on the next internal continuation |

`fallback.reprobe.afterHours` is opt-in and accepts any positive finite number.
Its clock is per session (so agents and sessions do not share probe attempts).
The original model is retried at the next internal continuation, including a
tool-call boundary, after the hold expires. An external user turn on the held
fallback restarts the hold when OpenCode runs it, not when it enters the queue.
An explicit model or variant selection clears the hold.
Transient provider failures return to the fallback and start another hold.
Permanent billing and policy/content-filter failures block further probes. No
background probe runs while the session is idle. This option is supported only
on OpenCode v2.

This is not native provider retry configuration or a wall-clock deadline. Slim
switches the model in place, leaving the host to retry the same turn. Request
rejections and spent allowance skip the retry budget; a host-announced wait
over 30 minutes bypasses it too. Authentication 401 gets one same-model retry
per turn before failover.

The chain is scanned from its head, excluding tried/request-rejected models and
providers abandoned by this session or its parent. Provider marks expire after
30 minutes; another provider-level switch refreshes the age. Independent children
keep their own chain. When no candidate remains, one last-entry retry may run;
otherwise the host decision is left unchanged. Spent-allowance providers do not
get that sticky retry. Short retry/per-minute wording is treated as a rate
limit, not permanent allowance exhaustion; free-tier billing errors remain
permanent billing errors.

The retry budget remains spent across model switches and new user turns. A
successful `stop`, `tool-calls` or `length` step, successful execution, session
deletion, or fresh descent from the configured primary re-arms it. Returning
through a fallback restore or landing on an exhausted primary is not itself
fresh recovery. Request-rejected models stay excluded until the next external
prompt even if other recovery resets occur.

When OpenCode sends a content-filter refusal to `session.retry`, Slim can
switch models and continue the same turn directly. Failed-step recovery remains
available when the host ends the step without retrying. The host reports child
completions; Slim adds no second completion notifier. A late switch is reconciled
only when the observed selection still matches its source or target; a newer
user-selected model is untouched.

`fallback.enabled: false` stops intervention but retains retry bookkeeping for
live/session-applied configuration. `disabled_hooks: ["foreground-fallback"]`
is the cold disable and removes the manager/hook entirely. Explicit retired
`continuationPolicy` or `initialRetryDelayMs` keys refuse startup with their
source path, even when the hook/task controls are off. Failed live refresh keeps
the last valid profiles. Remove the keys; see [Upgrading](installation.md#upgrading).

## Background Job Management

`backgroundJobs.mode` selects Slim's admission and task tools. OpenCode owns
spawn, continuation, steering, completion delivery and restart recovery. The
queue gates native calls with parent-scoped dependencies and directory-wide
admission limits. See [Background Orchestration](background-orchestration.md)
for queue controls, retained listing and native lifecycle behavior.

## Hooks

| `disabled_hooks` value | What is stopped |
|---|---|
| `phase-reminder` | Fixed-anchor workflow reminder on the first eligible Orchestrator message |
| `council-inject` | First-keyword injection of the seat names and procedure; automatic seat assembly remains active |
| `deepwork-goal` | Disk progress-pointer reminder, once per compaction epoch |
| `foreground-fallback` | Model-chain manager and retry intervention |
| `chat-headers` | Slim Copilot internal-initiator HTTP header |
| `cache-monitor` | Observation-only prompt-cache warnings |
| `tool-loop-guard` | Repeated-call warning/blocking |
| `search-path-guard` | Search path preflight |
| `absolute-path-rescue` | Unambiguous recovery of guessed absolute paths |
| `apply-patch` | Native patch input validation/recovery |

Guards are optional protections: disabling them exposes raw host behavior.
Dedicated subsystem switches are not hook names. Unknown hook/command names
are stripped with warnings; a list consisting only of unknown names is treated
as unset so a lower layer's list still applies.

## Slash Commands

`disabled_commands` accepts `interview`, `implement`, `deepwork`, `reflect`,
`preset`, `killall`, `subagent` and `queue`. A disabled command is neither registered nor
intercepted, leaving a same-named user command alone. Disabling the `reflect`
skill also disables its command; disabling `deepwork` skill alone does not
remove its self-contained command.

`killall`, `subagent` and `queue` are TUI commands. `tui: false` removes the entire Slim
TUI surface; granular command disables leave other TUI features active. See
[Skills](skills.md) for workflow commands and [Preset Switching](presets/preset-switching.md)
for `/preset`.

### Generated skill commands

Set `skillCommandMode` to `"full"` to inline skill content, `"reference"` to
direct the agent to load the exact skill by ID, or `"none"` to omit generic
skill commands. A skill can override the global choice with `slim.command`
in its `SKILL.md` frontmatter. Explicit commands and skill availability are
independent of this setting. See [Skill Slash Commands](skills.md#skill-slash-commands).

## Feature Guides

| Feature | Authoritative details |
|---|---|
| Council lineup, synthesis and failures | [Council](council.md) |
| Skills and per-agent Skill permissions | [Skills](skills.md) |
| MCP servers and per-agent MCP permissions | [MCPs](mcps.md) |
| ACP process configuration and inner models | [ACP Agents](acp-agents.md) |
| Interview server/dashboard and questions | [Interview](interview.md) |
| Marketplace activation and package restrictions | [Marketplace](marketplace.md) |
| TUI panes, layouts and deployment modes | [Multiplexer Integration](multiplexer-integration.md) |
| Companion appearance, binary and compositor rules | [Companion](companion.md) |
| Enhanced fetch and extraction | [Webfetch](webfetch.md) |
| Native integration and verification | [OpenCode 2 adapter](../src/v2/codemap.md) |

## Invalid or Retired Settings

The option tables above contain active settings only. `doctor` reports retired
keys and unsupported host limits with their source paths. Positive legacy
wall-clock watchdog limits refuse startup. The legacy `managed` mode retains
admission settings and runs child sessions through OpenCode's native Jobs.
See [Upgrading](installation.md#upgrading) for retired board, alias,
reusable-session and periodic wake settings.
