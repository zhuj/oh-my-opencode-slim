# my-v2 v3.0.10 port

The input was `my-v2/v3.0.9-fixes` at `dd385203d351c572f476429a97ed50509602a877`.
Its first local commit follows `6123b1c7819ad70e629a1a9926b23c65a8e7f846`
(v3.0.9), also the unique merge base with the target. This agrees with the
branch creation reflog and the [previous port](my-v2-v3.0.9-port.md).
All 13 intervening commits are local. There were no merges, side histories,
merge-only edits or unreleased upstream changes to carry. The untracked
`.local.old/` archive was not an input.

The destination starts at the [official stable plugin release](https://github.com/alvinunreal/oh-my-opencode-slim/releases/tag/v3.0.10)
published December 22, 2026. Annotated tag `a6453deb94ad6ee2ee39e3564ccbdf995e4ba4af`
peels to `623eb319b13be2dd62f36cf89874f24b17b178f1`. The published tag,
not the moving `v3` or `master` head, defines the release. Companion has a
separate release stream. The port reconstructs topics over this tag rather
than replaying the previous release's integration code.

## Migration

Use OpenCode **2.6.0 or newer**. The runtime is v2 only. This port does not
change installed settings. The fork continues to support scoped Slim policy,
including `routingBlock` and resource selectors, where stock v3.0.10 does not.
See [project customization](project-local-customization.md) and
[background orchestration](background-orchestration.md). Native execution,
permission enforcement, session IDs and durable results remain host-owned.
Supplemental-only skill discovery is not itself an automatic grant. As in
the input, use explicit ID policy when appropriate; a registry refresh can
change which definition resolves for an ID. Managed queue state is in process.

Use the selectable model ID, not the provider’s API model name. Multiple
aliases can share that API name. For managed children, Slim checks whole
actions before tool execution and specific resources at permission
evaluation. Neither check can grant access. A lookup alias such as
`explore` does not authorize managing a native agent. Only Marketplace
packages need a saved session baseline for manifest limits.

OpenCode 2.6 [copies session rules and metadata to children](https://github.com/anomalyco/opencode/blob/9399e28ed575268f8fedd04d790b7c32c0352b54/packages/core/src/session.ts#L348-L351).
A parent’s session grants would therefore take precedence over a nested
agent’s own rules. The [native permission hook](https://github.com/anomalyco/opencode/blob/9399e28ed575268f8fedd04d790b7c32c0352b54/packages/core/src/permission.ts#L234-L272)
lets Slim restrict the current request without giving descendants any extra
permissions. The [pre-execution check](https://github.com/anomalyco/opencode/blob/9399e28ed575268f8fedd04d790b7c32c0352b54/packages/core/src/tool.ts#L720)
covers whole-action denials even for tools that do not ask for permission.
These checks affect execution, not tool visibility. A tool must submit its
resources for resource-specific checks to apply. When leaving a Marketplace
package, requests must not use the old policy during a pending or failed
restoration. Permission tests use mock host hooks and deterministic platform
cases. They cannot prove volume-specific casing or changes made by another
plugin after the pre-execution hook.

Council synthesis can now inspect evidence read-only. The previous text-only
default was inherited from v3.0.9, not a fork change. This port keeps the
v3.0.10 default (`ff1e9293`), including denials of edits, execution and
delegation. Explicit role denials still apply. See [Council](council.md)
and [agent permissions](configuration.md#agent-permissions).

## Dependency refresh

The runtime minimum stays at OpenCode 2.6.0. The follow-up dependency commit
checks the native plugin, client and utility types against 2.6.7 and keeps
the separate `@opencode-ai/plugin` and SDK pair on 1.19.6. The OpenTUI
pair and Solid pin must satisfy both plugin families. The release’s
OpenTUI 0.7.0 was below the native plugin’s optional peer minimum.

CI and `bun-types` pin Bun 1.5.0, the minimum supported version.
The root and isolated mutation runner use TypeScript 7.1 and separate lockfiles.
Biome stays on the 2.5 patch line to avoid unrelated repository-wide
formatting changes. See [mutation testing](mutation-testing.md).

## Reconciliation

Evidence names below are relative to the input and release above. The commit
IDs are from the original port (`cd5bd74d`). The regrouped commits carry
`Regrouped-from` trailers that map back to these IDs. Checks refer to repository
tests and mock host seams, not a live OpenCode process.

When porting individual topics, take the resource and policy prerequisites
before the native adapters. The shared v2 lifecycle commit wires those adapters
into OpenCode; pair task scheduling with that wiring and apply the queue TUI
afterward. The final artifact-path commit changes new workspace writes only.

| Local requirement | Source evidence | Target evidence | Decision | Original port commit(s) | Validation |
| --- | --- | --- | --- | --- | --- |
| Pinned development and CI environment | `04c8ac7d`, package manager and CI; user raised the minimum to Bun 1.5 | `package.json` still pins 1.3.14 | ADAPT | `0d6d49c4` and dependency refresh | Bun 1.5.0 frozen install, build and suite |
| Local TUI discovery without publishing an alias | `81ea4190`, build and pack check | Only `tui2.js` built for the package export | PORT | `d5123015` | Relative symlink and installed tarball checks |
| Managed test roots, cleanup and allocation guard | `2ef305ff`, `964b1862`, test helpers and scanner | Direct allocation remains, including new package-root and ast-grep fixtures | ADAPT | `a1544b77`, `13261680` and affected topic fixtures | Scratch tripwire, adapter and package-root tests; per-suite cleanup checked across patch suites |
| Bounded patch rescue without unsafe matches | `03358a7a`, apply-patch matching and cost oracles | `92626544` changes fixed-width matching and EOF behavior but not worst-case repeated scans | ADAPT | `42b1bb2b` | Exhaustive and adversarial matching, conservative budget rejection, hook tests |
| Interview parsing, dashboard and transcript reuse; continuation identity | `db9cfb3f`, `c9d183bb`, interview service and bridge | Retain CRLF, state and malformed-path fixes and native synthetic IDs (`bc2a471b`, `1b96b516`, `25762c6d`, `0ad30050`) | ADAPT | `7f9b4a7e`, `1bfe5b69` | Interview cache, parser, dashboard and bridge tests |
| Local artifacts and continuity for older state | `db9cfb3f`, interview, Deepwork, worktrees, clonedeps and codemap | Release defaults differ; retain `32b425d6` common Git exclusion for skill operations | PORT | `7f9b4a7e` | Path, legacy resume, codemap and cache snapshot tests |
| Project resources, instructions and file-triggered rules | `c217817b`, resource prefixes, directives and rules injector | No equivalent policy after `70a5ac21`; retain native paths, lazy loading and compaction lifecycle | ADAPT | `d042c414`, `c88ec431`, `1bfe5b69` | Discovery, rule lifecycle, cache-prefix and setup tests; regenerated schema and lock |
| Canonical model references, sentinels, inheritance, lookup and scoped fallback | `24c539af`, model schema, resolver and fallback | `2788e9b7` and `fee6eaa7` supply recovery and reprobes. Prefer selectable `id` over API `modelID`, support legacy rows and preserve providers, variants and discovery failures | ADAPT | `707de2fc`, `c88ec431`, `1bfe5b69` | Live and draft alias collisions, resolver, projection and fallback tests; mutation gate limited as noted below |
| Marketplace verification reuse and trustworthy skill IDs | `4f2ef54e`, `c217817b`, store, activation and skill schema | `7b931953` defers startup, not repeated verification. Reuse within a lease only, invalidate on restore and validate skill IDs separately from MCP names | ADAPT | `3f1bfeb2`, `d042c414`, `c88ec431` | Corrupt package, restore, read count, activation and policy tests |
| Managed admission, parent controls, dependencies, retained jobs and resume | `66127862`, scheduler, mirror, native bridge and task tools | Release native jobs and `027282bd` title lookup do not implement local queues. Keep native IDs, awaited admission, cancellation, occupancy reconciliation, nested reservations and managed/native/off modes | ADAPT | `7a8a3462`, `1bfe5b69` | Graph, scheduler, queue, native Effect, permission, resume and terminal replay tests |
| Agent identity, permissions, selectors, templates, migration and delegation | `c9d183bb`, config, registry and native setup | `70a5ac21` uses native policy. Preserve child denials and nesting stances before dispatch and at permission evaluation. Keep the release Marketplace metadata bridge, reject incomplete restoration, retain legacy migration, first-turn binding and overrides | ADAPT | `c88ec431`, `1bfe5b69` | Registry, inheritance, native `explore`, global allow, namespaced tools, tools without permission requests, Windows wildcard and exact-action exceptions, explicit denials under generated MCP grants, resource casing, concurrent prompts, restore races, restart, Companion, preset, doctor and setup tests |
| Registration order and narrow host ask exceptions | `c9d183bb`, registry key-order hashes and permission golden | Release tests check key order and freezing against the v2 shape. Do not transplant the old shape hashes. Native registration alone cannot preserve narrow asks when reapplying child restrictions | UPSTREAM for order; ADAPT for exceptions | Target, `c88ec431` | Registry order tests, byte-identical 972-case permission fixture, JSON round trips and adjacent denials |
| Scoped Council and prompt fidelity | `c9d183bb`, index and Council injector | Keep `ff1e9293` synthesis and `7627aea7` native primary support when Slim is disabled. Otherwise require the finalized visible orchestrator and authorized seats and synthesis | ADAPT | `c88ec431`, `1bfe5b69` | Council caller, compaction, catalog failure and prompt tests |
| Skill migration, supplemental discovery and isolated commands | `c217817b`, `c9d183bb`, CLI skills and v2 loader | Preserve `970978c2` exclusion precedence, marker handling and native autoinvoke; add backup, explicit supplemental policy and full/reference/none command lifecycles | ADAPT | `d042c414`, `c88ec431`, `1bfe5b69` | Legacy state, disabled skills, refresh, command conformance and race tests |
| Native entry points, SDK and minimum host | `c9d183bb`, v2 setup and compatibility checks | `2c3f7fca` removes old host paths; `0e13c268` raises the minimum from 2.4.3. Use the release gate with the refreshed 2.6 SDK, not the older branches | UPSTREAM for host floor; ADAPT for SDK | Target and dependency refresh | Engine, version, type, loading and packaging checks |
| Utility tools, lifecycle diagnostics and feature gates | `c9d183bb`, tool registration, session hooks and health | Release retains native events and lazy sidebar but lacks fork tools and local application diagnostics | ADAPT | `1bfe5b69` | Date, session, resolution, loop guard, feature-gate, health and diagnostic tests |
| Queue UI, bounded activity caches, viewer attachment and single-run expansion | `3cb3782a`, `dd385203`, TUI gates, panes and frames | Preserve release colors, reduced padding, snapshot validation, lazy gates and Zellij rename support; add scoped queue, retained history and expanded single run | ADAPT | `7a8a3462`, `1565bfe8` | Mirror, queue, v2 UI and multiplexer tests; reviewed 24 golden frames |
| Operational guidance, historical evidence and contributor constraints | Prior port notes, source READMEs, AGENTS, skills and instruction map | Reconcile v2-only installation, native policy and product docs with fork features, retaining historical versions as records | ADAPT | Documentation commit and topic guides | Links, examples and schema comparison |

The [previous port](my-v2-v3.0.9-port.md) already superseded the distinction
between omitted and literal-empty native session IDs after host normalization.
That distinction is **OBSOLETE**, not a newly removed check. No source behavior
was dropped solely because a patch conflicted.

The fork’s shared `<Base_Agent>` instructions retain the input’s scope,
evidence and reporting requirements. Rendering the default registry with
an empty host snapshot added 415 UTF-8 bytes per built-in prompt versus
the release (orchestrator: 1,894 to 2,309). No role-specific copy of this
shared text is needed.

## Validation limits

The required foreground-fallback mutation runner refused the group-writable
ancestor of the project temporary directory on both pristine v3.0.10 and the
port. No mutation score was obtained. Run `bun run mutation:foreground-fallback`
with a trusted private temporary path before treating that gate as passed.
Live OpenCode smoke and cache probes require separate authorization.
