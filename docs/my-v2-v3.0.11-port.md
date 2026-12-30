# my-v2 v3.0.11 port

## Inputs and boundary

| Input | Immutable evidence |
| --- | --- |
| Previous release and unique graph base (B) | `623eb319b13be2dd62f36cf89874f24b17b178f1` (official v3.0.10) |
| Fork input (S) | `d03fc6b484c9995a09f68c8f064a8b612be61d45`, `refs/heads/my-v2/v3.0.10-fixes`; identical recovery tip at `refs/port-inputs/20261229-d03fc6b4-554b8af1/source` |
| Pinned target (T) | `e630bf1b89e033e7662d73b50f36868feb71df71`, peeled from `refs/port-inputs/20261229-d03fc6b4-554b8af1/upstream/tags/v3.0.11^{commit}` (annotated object `784b8cae8f186716736b6805ca9bb04c36c1011f`) |
| Release | Official stable [v3.0.11](https://github.com/alvinunreal/oh-my-opencode-slim/releases/tag/v3.0.11), GitHub release ID `498705919`, repository `alvinunreal/oh-my-opencode-slim`. The Companion has a separate release stream. |
| Destination | `my-v2/v3.0.11-fixes`, worktree `.local/.slim/worktrees/v3.0.11-fixes`, based directly on T. Evidence is labeled by the checkout on which it was obtained. |

`git merge-base --all S T` returned B. `git rev-list --left-right --count
S...T` returned 27 source-only and 15 target-only commits. All are on their
first-parent chains; there were no side parents or merge-resolution-only hunks
in either range. The source branch's creation reflog begins at B. The prior
port and regroupings explain the nearby refs: `c548f3dd` and `e8a1e974` have the
same tree, as do `3123dfb9` and `2b2a0d3f`. The original v3.0.10 port
`cd5bd74d` also descends directly from B. These are provenance, not additional
inputs. This supersedes no claims in the historical
[v3.0.8](my-v2-v3.0.8-port.md), [v3.0.9](my-v2-v3.0.9-port.md), or
[v3.0.10](my-v2-v3.0.10-port.md) records.

Pinned upstream `master` (`ea3476962b583660d4d0ff2438b8868c24b7cabb`) meets S
only at B; pinned `v3` (`1e677009f520d1e241e1fa436a548f1f4aab6a69`) meets S
at the older `64ac0ba3`. There is no imported unreleased upstream ancestry.
The 12 commits from T to the pinned `master` are not part of this port.
The initial accounting covered 3,543 source parent-relative hunks and 418 net
paths, 76 of them also changed in T. Matching hunks were only leads; the table
uses behavior at the pinned target. Source and recovery were not rewritten;
work was scoped to the destination. No release or installed configuration was
changed and nothing was published.

We reconstructed the overlapping policy and native lifecycle on T without
merging or replaying the old integration. T owns the v3.0.11 package identity,
build stamp, release guard, localizations and public Plugin 2 entries.

| Evidence checkpoint | Revision |
| --- | --- |
| C9, end of the initial 22-commit implementation series | `d6e506fa14cd0fabd2f6e986f14c1d4089d9a93e` |
| C10, initial port record and first settled validation | `088b8e9c9b70784bb2de5514c2bc6a8d592e54c6` |
| Compatibility test repairs and affected core rerun | `03e5c388c099f7496b45c302ce93755a8714bbb3` |
| Native continuation receipt fix and focused verification | `97f06e3dcb33f6a48ca719ff0dfae73ef9c8284c` |

## Target changes retained

- **#2094** (`890804e39004eeb87c3c02306529fb106b5c8023`): Keep the stock
  selector and owner-grant contract, exact old Explorer/Librarian preset
  repair and release-bump checks. [ADR-006](adr/006-per-agent-skill-and-mcp-selectors.md)
  describes **stock** behavior. The fork layers ordered registration policy,
  global disables and managed-child vetoes without ordinary session rule
  replay. Explicit owner Skill/MCP grants do not expand package core tools,
  and native grants alone cannot widen a package manifest ceiling.
- **#2074** (`df86948cbc10cc62cc98e5d897286961033b4097`): Keep native
  refusal/no-route correlation, request-local `CONTINUE`, hidden continuation
  wakes and prompt/profile capture. A reservation is tied to the exact observed
  failed execution, not shared error text. [Continuation evidence](#native-continuation-fix)
  distinguishes application, wake receipts and the matching native terminal.
  The native wake endpoint is not a guarded admission notice: a blocked dispatch
  holds the original call rather than returning an activation token or waking a
  stopped parent.
- **#2093** (`72ecedffa6481effada7c07c232965143e78ac75`): Keep the whole-line
  closing delimiter in `src/utils/frontmatter.ts` and status update handling in
  `src/interview/document.ts` alongside document caching and the new spec root.
- **#2078** (`bec0b177c3bb3faa40399cf40e0b4031f15f62e0`): Preserve the
  Orchestrator's native completion, continuation and compaction guidance.
  Render the fork's shared static layer through registration, not by
  rewriting previous system or user messages.
- **#2082** (`a86368921549bc6ecb9b17d765c87b007cfb86c1`): Rex admission still
  requires `REX_BLOCK`, not `REX_SESSION`. Its block-scoped viewer path stays
  client-owned while the fork adjusts shared viewer attachment. The native TUI
  `/queue` is a gated, read-only mirror scoped to the active conversation;
  a single run can still be expanded. The queue view is not a native Job ledger.
- Also keep #2075 empty AST-grep rewrite, #2085 charset metadata recognition,
  #2087 fallback Markdown relative links, contributor automation/data, the
  upstream verified badge, the Turkish README and the published README list.
  None requires replaying a source commit or importing a later upstream fix.

## Reconciliation

`S:path` and `T:path` refer to the immutable commits above. Eight-character
IDs identify commits in the exact ranges listed below. A row's validation
names focused evidence or its static equivalence check; no row certifies
final settled gates. "None" means no separate replay for that requirement.

| Local requirement | Source evidence | Target evidence | Decision | Final commit(s) | Validation |
| --- | --- | --- | --- | --- | --- |
| R01. Pin development and CI to Bun 1.5 | `088260e3`, `7805d6c6`: manifest, CI and Bun types | T manifest pins 1.3.14; CI has a separate 1.4.3 setup. Carry the 1.5.0 aligned pin and engine. | ADAPT | `ad6b5f66` | Frozen installs; `src/dependency-contract.test.ts`; foundation build |
| R02. Local TUI discovery without an extra public entry | `088260e3`: `S:package.json`, pack verifier | T builds `tui2.js` and exports `./tui` but has no local `dist/tui.js` alias. Keep T's release guard and README list. | ADAPT | `ad6b5f66` | Build and pack checked the relative alias and its absence from the artifact |
| R03. Isolated scratch leases, cleanup and misuse detection | `2f1fb967`, `2fe45f58`: helper, preload, scanner and fixtures | T still directly allocates in affected tests and the new release-bump fixture. Preserve lease/cleanup and the tripwire using the checkout's `.tmp/`, not S's OS-temp root or callback-only new async pattern. | ADAPT | `59b363e9`, `fd3ec71d`, `d6e506fa` | Scratch tripwire, helper/preload and migrated fixtures; C9 fixed eight tripwire failures |
| R04. Keep patch rescue bounded and conservative | `a4ef70bb`: `S:src/hooks/apply-patch/{matching,resolution}.ts` and cost oracles | T's production matching and resolution equal B; retain T's extra hook tests while limiting rescans, normalization work and ambiguous rescue. | PORT | `ce182aab` | Apply-patch tests: 198 passed; RED then GREEN |
| R05. Slim-local guided workflow artifacts and Delegation bundle | `c7a4b2ec`: Deepwork hooks, Codemap tools, Clonedeps, Worktrees, Reflect and pack assertions | T lacks the Slim-local layout and Delegation bundle. Keep its common-Git exclusion mechanism and preserve legacy state. | PORT | `44248337` | Artifact/Codemap/workflow checks and package payload |
| R06. Interview dashboard/parser/transcript reuse and native continuation identity | `a4c3e04c`, `e3fa363d`: document, dashboard, service and bridge fixtures | T lacks the local cache layer. T bridge recognizes native refusal from #2074 and T frontmatter handles #2093; keep both around the reused state. | ADAPT | `a7f3ce91`, `fd3ec71d` | Dashboard caching, sync cost, document and mocked Interview bridge groups |
| R07. New specs under `.local/.slim` with explicit legacy resumes | `b0612809`: `S:src/interview/document.ts#normalizeOutputFolder` and fixtures | T lacks the Slim root normalization; its same-file whole-line delimiter and status handling stay intact. Do not move existing specs. | ADAPT | `a7f3ce91` | Output normalization, explicit legacy paths, BOM/CRLF and frontmatter tests |
| R08. Keep the active Interview until replacement is ready | `a75b52b4`: `InterviewSelection`, `bindInterview`, `reopenInterview` and `selection.test.ts` | T service equals B; it lacks the prepared replacement handoff. | PORT | `a7f3ce91` | Interview selection fixtures in the Interview/installer/frontmatter group |
| R09. Store new images under `.local/.slim/images` safely | `d338c797`: `S:src/hooks/image-hook.ts` and fixtures, superseding `e3fa363d`'s earlier path | T still uses B's image hook; no Slim-local ignore or matching parent symlink guards. Existing references are not moved. | PORT | `934a55e8` | Image and workspace artifact tests; refuse symlinked writes |
| R10. Reuse Marketplace integrity reads only within a lease | `67c9b3eb`: `S:src/marketplace/store.ts#withLease` and `store-cost.test.ts` | T store equals B; lazy setup does not reuse verification within a lease. Preserve restore invalidation. | PORT | `9f820c00` | Marketplace suite: 282 passed, including store/lease/corruption cases |
| R11. Validate literal Skill IDs and preserve customized legacy copies | `4748058c`, `67c9b3eb`, `b950b177`, `e3fa363d`: policy ingress, manifests, bundled IDs and backup | T selectors lack the shared policy ingress validator and disabled-copy backup. Keep native autoinvoke and ensure Skill directives do not masquerade as IDs or MCP names. | ADAPT | `44248337`, `9f820c00`, `75ab8274`, `a6c74306`, `fd3ec71d` | Custom-skill, ingress, Marketplace preflight and mocked setup fixtures |
| R12. Canonical executable model refs, discovery and live inheritance | `02a8780f`, `b950b177`, `e3fa363d`: model schema, sentinel, catalog shim and `resolve_model` | T exposes a native model domain but does not have the fork resolver or full selectable-ID/variant normalization. Keep native selection and distinguish an empty catalog from an unavailable one. | ADAPT | `78275c4f`, `a6c74306`, `174e8e4c`, `fd3ec71d` | Resolver, live/draft model, profile and fallback groups |
| R13. Scoped fallback and exact retry-outcome admission attribution | `02a8780f`, `94351d60`, `9648d181`: `S:src/hooks/foreground-fallback/index.ts#pendingExecutionOutcome` and setup | T #2074 correlates host inputs but has no local reservation to settle. Match the raw failure and pending request; confirmed application does not require a synthetic receipt and does not itself settle admission. | ADAPT | `fd3ec71d`, `97f06e3d` | [Missing-receipt RED/GREEN and attribution tests](#native-continuation-fix); mutation unscored |
| R14. Project prefixes and file-triggered rule injection | `f782d5ed`, `e3fa363d`, `7805d6c6`: project-root resolver, rule hook, cache helpers and tool path shim | T lacks prefix-based rules and verified-result injection. #2074's new cache helper serves a different request-local purpose; keep both without rewriting output prefixes. | ADAPT | `94456194`, `a6c74306`, `fd3ec71d` | Project path, cache prefix, tool-result proof, budget and compaction/deletion fixtures |
| R15. Core registration selectors and explicit Marketplace owner grants | `b950b177`: `S:src/agents/registry.ts`, config/skills | `T:src/config/schema.ts`, `src/config/utils.ts`, `src/agents/registry.ts` and #2094 owner tests implement the five selectors, default manifest cap and explicit owner Skill/MCP additions without core-tool expansion. Fork residuals are R16 and R19. | UPSTREAM | None for core | Target owner/manifest, alias and MCP wildcard/exclusion fixtures preserved in the port's registry tests |
| R16. Fork-specific ordered policy, global disables and managed-child vetoes | `b950b177`, `e3fa363d`: ordered projections, registry child constraints and native guards | T #2094 retains selector defaults but omits global disables and ordinary vetoes. C7/C8 retain source constraints using native registration, a deny-only permission hook and whole-action check, not ordinary session writes. Package ceilings still restore owned baselines. | ADAPT | `a6c74306`, `fd3ec71d` | Registry, native policy and setup fixtures for order, consent, inherited rules, namespace/path checks and Marketplace restore |
| R17. Exact legacy Explorer/Librarian MCP repair | `b950b177`: `S:src/config/legacy-preset-defaults.ts#repairLegacyExplorerMcps` and registry fixture | T's same function, loader, doctor and preset editor recognize the exact old pair (empty Explorer MCPs and Librarian's research names), including wrapped presets; warn and repair only in memory. Do not rewrite files or generalize empty selectors. | UPSTREAM | None | Target migration and editor fixtures; inspect call order and exact old shape |
| R18. Scoped agents, prompt templates and Council fidelity | `b950b177`, `e3fa363d`: prompt layers/sections, `routingBlock`, scopes and Council injection | T owns native agent modes, completion guidance (#2078) and read-only Council; lacks fork scope/templates and the shared static layer. Legacy authored `primary` does not create a new primary. | ADAPT | `a6c74306`, `fd3ec71d` | Scoped registry, Council, mock setup and cache snapshots; [relay regression](#post-c10-test-repairs) and [static prompt-byte evidence](#r18-registered-prompt-bytes) |
| R19. Supplemental Skill discovery without automatic grant | `b950b177`, `29125627`, `e3fa363d`: project loader and native collisions | T discovers native project-local names for selector opt-in, not supplemental roots. Native identities win; register only verified fallback definitions and keep discovery separate from grants (R32). | ADAPT | `d6717094`, `a6c74306`, `fd3ec71d` | Project loader, changed/failed host inventory, non-grant and optional path fixtures |
| R20. Generated Skill commands with isolated modes and ownership | `0c586fde`, `bad606fd`, `e3fa363d`: mode/template/controller and refresh fixtures | T has native command support but no generated `full` / `reference` / `none` modes, explicit-name collision arbitration or refresh lifecycle. | ADAPT | `ccaed1d1`, `a6c74306`, `fd3ec71d` | Command conformance, setup, refresh and race fixtures; see [native prompt guard regression](#post-c10-test-repairs). |
| R21. Invocation-time date and opaque session-ID tools | `e691f436`, `e3fa363d`: `current_datetime`, `get_session_id` and native registration | T lacks both tools. Preserve disable behavior and health accounting. | PORT | `9743b979`, `67f8b348`, `fd3ec71d` | Tool/unit, mock registration, health and feature gates |
| R22. Parent-scoped admission/dependencies, queue and retained controls | `5b8b3107`, `e656d408`, `9648d181`: scheduler, mirrors, graph and task tools | T native Jobs and status do not enforce queue caps or dependencies. T rejects old positive limits; the fork admits supported queue caps without reclaiming execution ownership. | ADAPT | `e1414abc`, `30d44fba`, `a6c74306`, `fd3ec71d` | Scheduler/queue tests: mode matrix, ownership, wait, bounds, nested/resume capacity and dispatch revalidation |
| R23. Native admission state and recovery | `5b8b3107`, `e656d408`, `9648d181`: `S:src/v2/native-admission*.ts` and prompt/receipt bridge | T #2074 reworks prompt/profile capture, not reservations, occupancy or scope moves. An unresolved tracked wake stays charged until proof or lifecycle invalidation; after application, dependents still require the exact successful native terminal. No production guarded activation token. | ADAPT | `e1414abc`, `fd3ec71d`, `97f06e3d` | Native-admission mocks: census, Stop, parked prompts and moves; [exact terminal releases capacity and dependents](#native-continuation-fix) |
| R24. Lifecycle wiring, startup diagnostics, optional imports and loop behavior | `e3fa363d`, `9648d181`: setup/event bridges, inventory checks, task-loop resets and health | T has native lifecycle, not the queue/skill event union or local diagnostics. Keep #2074 fallback-only model-selection coverage without a queue. Later master loop-guard fix is not input. | ADAPT | `fd3ec71d` | Mock setup/health, event filters and loop fixtures; optional-loading probe passed at C10 and was reused at the test-only successor |
| R25. Scoped TUI queue, viewer attachment and single-run disclosure | `c9054e35`, `5b8b3107`, `e3fa363d`: TUI/queue mirror, frames, viewer wiring | T #2082 keeps block-only Rex and client lifecycle. T does not have scoped queue/disclosure or the fork's viewer routing. Keep target Rex code, pass only verified local or remote route data. | ADAPT | `30d44fba`, `983077ec`, `d6e506fa` | TUI, mirror and mock adapters; `src/v2/tui.test.ts:2144` checks route/directory loss and paused label |
| R26. Report partial installer writes and safe retry | `a75b52b4`: `InstallerConfigResult`, `runInstall`, stage-specific tests | T's installer equals B, losing distinction between completed registration, duplicate cleanup and Slim publication failure. | PORT | `d15e04e1` | Install/config-io tests cover safe no-reset rerun and failure stages |
| R27. Refresh native SDK, render peers, mutation runner and package contract | `7805d6c6`: manifests, locks, compatibility tests, AST-grep fallback and real mutation tsconfig | T pins native 2.6.0 and SDK 1.18.32, not fork native 2.6.7 / SDK 1.19.6 and render/tooling pins. Keep #2075 behavior and T packaging safeguards. | ADAPT | `ad6b5f66` (pins/contracts); `174e8e4c` (native model adapter) | Dependency contract, frozen install, typecheck and pack; Stryker instrumented 37 mutants but no score |
| R28. Resolve `lru-cache` 11.6.8 and align the notice | `d03fc6b4`: `S:package.json` / `bun.lock` resolve 11.6.8; S's notice still says 11.6.6 | T resolves 11.5.3. Keep the fork version and correct the stale version in notices. | PORT | `ad6b5f66` | Manifest, lock and `THIRD_PARTY_NOTICES.md` comparison plus frozen install |
| R29. User-facing docs, contributor guidance and provenance | `2b2a0d3f`, plus topic docs and `S:INSTRUCTION-LOADING-MAP.md` | T has newer ADR, release scripts, package list and locale links. Retain those and keep old records historical; describe the actual fork separately. | ADAPT | Topic commits above; C10, the commit introducing this record | Static decision/commit coverage, links, example/schema and Git checks |
| R30. Native public entry points, host-owned Jobs and 2.6.0 floor | `S:package.json`, native setup and v3.0.10 port record | T's exports, `engines.opencode` and setup already preserve the v2 entry points, host Job ownership and the 2.6.0 floor. SDK qualification is R27, not a larger runtime floor. | UPSTREAM | None | Package/engine and pinned export comparison; mock floor test, not live host validation |
| R31. Superseded intermediate variants | Source reflog, `088260e3`, `b0612809`, `d338c797` and prior records | Source already retired Bun 1.4.5, older host/SDK pins, earlier new artifact destinations and the literal-empty-vs-omitted native session-ID distinction. T's release identity and newer fixes are not downgraded. | OBSOLETE | None | Final manifest/path defaults, legacy explicit reads, exact native ID fixtures; tree equality across regroupings |
| R32. Automatic grants bound to the resolved supplemental source | Accepted deferral in [v3.0.9](my-v2-v3.0.9-port.md) and reiterated in [v3.0.10](my-v2-v3.0.10-port.md) | T can select native project names but cannot bind an automatic grant to a supplemental file independently of the mutable native catalog. No automatic grant added. R19 still preserves discovery and native precedence. | BLOCKED (previously accepted deferral) | None | Tests verify no supplemental-only automatic grant; explicit policy by ID is still available |

## Source commit coverage

Every source-only commit is assigned below in `B..S` order. Rows refer to
net requirements, so a shared path or superseded hunk can map to multiple
rows. No source-only commit represents a whole upstream import.

| Source commit | Requirement rows |
| --- | --- |
| `088260e310b4e03a8d1be1ec84aea5550c4adeee` | R01, R02 |
| `2f1fb9674176bfec0aac4fc8a7b912906cfa95fe` | R03 |
| `a4ef70bb14ca35d6f552a674f1e2fe540377ec6b` | R04 |
| `c7a4b2ecfb8b2ac31d566a20e61ce38a0ff6c224` | R05, R11, R29 |
| `a4c3e04c0639a5f0c4b6b2567373eb1c80aa662b` | R06, R07, R31 |
| `67c9b3eba031a10ada6a53fc715c7bfb704d5194` | R10, R11 |
| `02a8780f31b78c6eb49becde93c8a7d0c2c1d8a2` | R12, R13 |
| `94351d6025a7b620aaba28b09472155dab647caa` | R13, R23 |
| `f782d5edf2a76eab0aa18c7ee964d0a74bc0d2cb` | R14 |
| `4748058c9aa1a374a09f93dd4bd6c4820fb2dca7` | R11 |
| `0c586fde65b31304fbbd9b481f6d98cc66c4bdce` | R20 |
| `b950b17770dd033ccdd9750e74a17c19908d2b21` | R11, R12, R15, R16, R17, R18, R19, R22, R29, R30 |
| `2912562731ff1f54538f00af0386bb351dba03eb` | R19 |
| `bad606fd8c888e1f99eaf09786794fafedca6a7a` | R20 |
| `e691f436ddebaf88360bf64860e767e4b56ea398` | R21 |
| `5b8b31077eb0f963fae6476be7d5f68fa89002d0` | R22, R23, R25 |
| `e3fa363d6b7afc6a04fbaa2377837aa3f08f87a8` | R03, R05, R09, R11, R12, R13, R14, R16, R18, R19, R20, R21, R22, R23, R24, R25, R30, R31 |
| `7805d6c624bc412be7ff19d1a1f71eabab94419c` | R14, R27, R28, R31 |
| `b0612809973a627565651555fab18091cdec8d1e` | R07, R31 |
| `d338c7974d3f87a750ba0cfae43b1cee61278498` | R09, R29, R31 |
| `e656d408c32f6154fd7558ae2feebfccaf2625ce` | R22, R23 |
| `9648d181b1cb84acd1d8c42c3528a5ceb3c43065` | R13, R22, R23, R24 |
| `c9054e3551914b4fc900ee773a536cee05a68f7c` | R03, R25 |
| `2fe45f58d610376a95d2e1fa7c6f678bef7e27cc` | R03 |
| `2b2a0d3fbfc0b60edc3908a51777b32d830da6f6` | R01, R03, R16, R22, R29, R30, R31 |
| `a75b52b4f7e61b798749424baca6a8430cefbfab` | R08, R26, R29 |
| `d03fc6b484c9995a09f68c8f064a8b612be61d45` | R28, R31 |

## Actual implementation commits

C1–C9 identify accepted implementation scopes, not a promise that all scopes
landed in numerical order. The table is in Git order.

| Scope | Commit | Change |
| --- | --- | --- |
| C3 | `ce182aab469ac6215ed35894c8c39ad0a88e030d` | Bound patch rescue |
| C1 | `ad6b5f6655ae4b96cbeb8f4227e64cd74eb26730` | Build, package alias, dependencies and notices |
| C2 | `59b363e9d90b1d2f756b9ff2ff25ef8ca56eeb7f` | Scratch lease helper and guard |
| C4 | `4424833769ee522bf77d3983619a78f0af944165` | Guided workflow paths and Delegation payload |
| C4 | `934a55e845035fa425d797735c9c34b3a2f71bd8` | Guarded image storage |
| C5 | `a7f3ce9149ffe6d05d43dd3e78fe82a70fb9f11a` | Interview state, paths and handoff |
| C5 | `d15e04e12cecdd540ac86e375483f0ddf8efa621` | Installer stage recovery |
| C6 | `9f820c004b58cceea9b2190b681b711fa9c9b52e` | Marketplace reconciliation and Skill validation |
| C7 | `e1414abcf0dd99bf1a3bc71e505b5bdc1ddfc4ba` | Scheduler, parent and task contracts |
| C7 | `30d44fba1024cb0c536134a97f59acf9141b016c` | Read-only queue mirror |
| C7 | `ccaed1d168946cb2b9948a4ae178fd243789018f` | Skill command templates and mode metadata |
| C7 | `9743b9791a48f93cc1be92c0170025ee2985d6a5` | Date/time and session ID tools |
| C7 | `78275c4f2a1d4dd70b92501b9ea25bff678fe939` | Model identities and discovery |
| C7 | `94456194a60dca72ca3f3c638a1a43bc66aad51e` | Resource roots and verified file rules |
| C7 | `75ab8274a2d3094aa16a106f4694acdc8df78d2a` | Bundled Skill validation and backup |
| C7 | `d6717094b62d0f2263d993eb3881b5f2c2b57428` | Supplemental discovery without implicit grants |
| C7 | `a6c74306b2c2379f99ca6944bd178c393fca0b98` | Scoped configuration and policy |
| C8 | `174e8e4c5d40af1b90c40fbdf233103e87795774` | Selectable native model references and SDK shape |
| C8 | `67f8b34856f133bc2602a9f8829c8e706ae522c2` | Native invocation tool registration |
| C8 | `fd3ec71dd8b19b71afd0c3c12078209b7c8a92f2` | Native admission, fallback and scoped lifecycle wiring |
| C9 | `983077ecd4df5ff963b743d76cd684c7d1ce5a90` | Scoped pane viewer attachment |
| C9 | `d6e506fa14cd0fabd2f6e986f14c1d4089d9a93e` | Queue and single-run disclosure; scratch fixtures |

## Validation evidence and limits

These are worker checkpoint results, not reruns at C10:

- Through C6 (`9f820c00`): `bun run check:ci`, `bun run typecheck`,
  `bun run build` and `TMPDIR="$PWD/.tmp" bun run verify:release` passed.
  Foundation frozen installs passed. Pack verification included `dist/tui2.js`,
  the localized READMEs and Delegation payload, but not
  the local `dist/tui.js` alias. Focused counts: patch 198; workflows, artifacts,
  images and mock cache 107; Interview, installer and frontmatter 509;
  Marketplace 282.
- C7 (`a6c74306`): 1,735 passes across 91 focused files and five snapshots;
  changed-file Biome and schema drift checks passed. This checkpoint was not
  independently green for typecheck/unused code: two model type seams were
  completed by the next commit `174e8e4c`, and forward references were consumed
  in C8. Do not treat the series as verified bisect-clean at each commit.
- C8 (`fd3ec71d`): typecheck, Knip, changed-file Biome and diff checks passed.
  Focused mocked groups: setup e2e 233; feature/config/Interview 250; admission,
  delegation and loop 319; client/model/profiles/fallback 456; permissions,
  skills, commands and paths 326; cache/dependency 27; additional setup,
  health and tools 291; queue/Interview 66. Groups overlap; there is no unique
  total. The #2074 early-landing case reproduced before its fix and passed
  after it.
- C9 (`d6e506fa`): scratch tripwire 2 passes after eight red fixture cases;
  TUI/in-memory 326, client/shared/mock Herdr 302 and eight mock adapters 354
  (984 passes including tripwire). Typecheck, Knip, changed-file Biome and diff
  checks passed. No live multiplexer was used.

OpenCode 2.6.0 is the runtime floor. Type conformance uses installed native
`@opencode/plugin` and `@opencode/client` 2.6.7 declarations. The mock floor
check is not live certification; the exact 2.6.0 host clone was absent. No
live OpenCode, provider/cache, browser or multiplexer checks ran. No release
was published.

### C10 validation

At `088b8e9c9b70784bb2de5514c2bc6a8d592e54c6`, the 318-file host-free test
run exited 1: 7,100 passed, 2 failed, 1 Windows-only skip on Linux (native
Windows drive-relative search), 6 snapshots. The two affected files gave
159 pass / 2 fail versus 161 pass / 0 fail on pristine pinned T, with its
own frozen dependencies under the same Bun executable. The failures were a
stale boolean `routingBlock` rejection fixture and a missing guard exception
for the typed native Skill-command prompt adapter, not proven runtime
misrouting.

`check:ci`, typecheck, Knip, ordinary build, frozen dependency dry run,
generated schema/build-info byte checks, fake-client optional loading, fresh
installed release verification and the inspected pack passed at C10. The
pack included `dist/tui2.js` and excluded the local `dist/tui.js` symlink.
See `.tmp/final-validation-088b8e9/REPORT.md` and its
`H-focused-failures/test.log` and `T-focused-failures/test.log`.

### Post-C10 test repairs

`03e5c388c099f7496b45c302ce93755a8714bbb3` changed two test files and this
record, not production inputs. The [Companion relay case](../src/companion/manager.test.ts#L3102)
checks that a boolean survives a preset switch and a string is rejected with
unchanged bytes. The [prompt guard cases](../src/utils/prompt-agent.test.ts#L1135)
allow the proved bound native call, not lookalikes or agent-less v1 calls.

The same 90-file core bucket reran: 1,498 pass, 0 fail, 2 snapshots, exit 0,
including 117 Companion and 51 prompt-agent cases. `check:ci`, typecheck and
Knip reran and exited 0; the changed tests ran under Bun but are outside the
project `tsc` input set. The other 26 buckets (228 files, 5,611 passes, 4
snapshots and the Windows-only skip) were reused: production and shared
harness inputs were byte-identical, and broad scans touching these files
were in the rerun core bucket. Combined: **7,109 pass, 0 fail, 1 skip, 6
snapshots across 318 files**. Build, schema/build-info, frozen lock,
optional-loading, release and package checks were reused, not re-executed:
entry graphs, generated/declared inputs and the archive were unchanged, and
none of the three edits is packed. Evidence:
`.tmp/final-validation-03e5c388/REPORT.md`, `core/test.log`, `aggregate.tsv` and
`reuse-inputs.log` in that directory.

### Native continuation fix

`97f06e3dcb33f6a48ca719ff0dfae73ef9c8284c` changed the foreground fallback
implementation and two test files. The [application seam](../src/hooks/foreground-fallback/index.ts#L1047)
confirms recovery when the exact matching request appends `CONTINUE`, even
if the synthetic receipt is still missing. That is not admission completion:
[the integrated case](../src/v2/setup.e2e.test.ts#L3989) verifies stale and
unrelated terminals do not release capacity or start dependents. The exact
resumed success releases the slot and admits the dependent; the repeated
refusal case verifies failure does not launch dependent work.

[Receipt handling](../src/hooks/foreground-fallback/index.ts#L1163) bounds and
logs an unconfirmed receipt wait and ends local attribution without sending
a host interrupt. Without proof, a tracked operation stays charged until
matching proof or lifecycle invalidation. Neither timeout nor application
alone proves native success or completion. The host owns the execution and
terminal result.

The fix worker reported RED (0 pass, 1 fail) with the new integrated test
against the old runtime, then GREEN (1 pass, 0 fail) before and after the
fix commit using
`TMPDIR="$PWD/.tmp" CI=1 bun test src/v2/setup.e2e.test.ts -t 'applied CONTINUE settles without a synthetic receipt'`.
Focused setup: 93 pass, 0 fail, 141 filtered. Native fallback/setup/cache:
617 pass, 0 fail, 4 snapshots. Changed-file Biome, typecheck and Knip exited
0. These checks describe the fix revision only. The earlier aggregate and
package evidence do not certify this changed production build; affected
settled gate and independent review results are revision-specific and kept
separately.

### R18 registered prompt bytes

The sanitized Bun 1.5.0 render at `03e5c388` versus pinned T used the same
installer-generated preset inputs, an empty host snapshot and no project,
user or Marketplace overrides. It built the agent registry, applied native
draft adapters and counted UTF-8 bytes in the registered `system` strings.
The [shared layer](../src/agents/prompt-layers.ts), [registration site](../src/agents/index.ts#L1613)
and [native assignment](../src/v2/adapters.ts#L286) bound the measurement.
Reproduce using the literal host-free command, pinned input digests and
output in `.tmp/r18-prompt-size-evidence.md` (sections “Revisions and inputs,”
“Literal successful shell invocation” and “Retained combined output”). The
retained comparison exited 0. The path-limited Git comparison over the
recipe's renderer inputs is unchanged from `03e5c388` through `97f06e3d`.

| Installer-generated preset | T system bytes | Fork system bytes | Optional Orchestrator roster only |
| --- | ---: | ---: | ---: |
| OpenCode Go (6 agents, including Observer) | 9,134 | 11,624 | +95 |
| OpenAI (5 agents) | 8,346 | 10,421 | +83 |

Each registration adds 415 bytes (413 plus two LF bytes). Removing exactly
that prefix matches T's hashes for all 11 system strings; repeated complete
renders within each revision were identical. The optional roster is off by
default and measured separately. Go is a budget candidate, not a universal
billing order. The common layer gives every measured agent scope, evidence
and reporting/completion guidance without repeating it in each role prompt.
This measures registered bytes, not compliance, permission enforcement,
provider tokens or charges, full request sizes, or live cache behavior.

### Mutation and retained deferral

Mutation remains blocked and unscored. At C10 Stryker instrumented 37 mutants,
then sandbox copy hit `ENOTSUP` on a validation install-cache link before
mutant tests; separately the installed runner preflight rejected a writable
`0775` worktree ancestor with `UnsafeTempDirError`. Neither safeguard was
bypassed. See `mutation.log` and `mutation-guard-preflight.log` in the C10
evidence directory. R32 remains the separate, previously accepted deferral
of automatic grants for supplemental-only Skill IDs.
