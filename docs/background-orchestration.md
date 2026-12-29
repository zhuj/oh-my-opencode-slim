# Background Orchestration

Slim is a specialist operating model over **native OpenCode 2.6.0+ subagents**.
OpenCode owns child execution, continuation, steering, durable Jobs, completion
admission and restart recovery. Slim supplies routing/coordination policy and
optional on-demand controls, not another job ledger.

## Lifecycle modes

`backgroundJobs.mode` selects Slim's tool surface. Native subagents are
available in every mode.

| Mode | Slim controls | Session-preset routing default |
|---|---|---|
| Omitted or legacy `managed` | Admission queue, retained listing, and native task controls | Enabled |
| `native` | `task_status`, `task_cancel`, `task_reply`, child `task_report` | Enabled |
| `off` | None | Disabled |

`backgroundJobs.queue.enabled` overrides queue enablement in the first two
rows. An explicit `native` mode also enables admission when
`backgroundJobs.concurrency` is present. `off` always disables the queue.

`sessionPresetRouting` independently selects session-only inference snapshots.
With routing off, native delegation uses the registered agent configuration.
The startup `preset` selects that configuration. Council
seat assembly and Observer do not depend on task controls or session routing.
See [Configuration](configuration.md#minimal-setup) for a minimal setup.

See [Upgrading](installation.md#upgrading) for the retired board, aliases,
reusable-session pool, watchdog and periodic wake settings.

## Coordination policy

The stock Orchestrator delegates non-trivial work and can do small, clear work
it already understands. A team can replace that policy with instructions to
delegate all work unless the user explicitly asks for direct execution. That is
a replacement policy, not Slim’s default. When admission is blocked, Slim
keeps the original native tool call open until it can dispatch or fails.

For delegated work:

1. Identify dependencies and the final evidence needed. Use only enough planning
   to avoid wasted work and conflicting edits.
2. Dispatch independent lanes in parallel. Each writer owns a disjoint scope;
   review the state a reviewer is actually being asked to assess.
3. Make each brief self-contained: goal, constraints, paths/lines, allowed edits,
   validation owner and expected evidence. Preserve a user-directed specialist
   request verbatim, separate from the caller's interpretation.
4. Name each delegation for the work it covers (e.g. `Billing webhook retries`).
   Admission may keep the original call open. Once it returns a session ID,
   keep that ID and wait for native completion rather than polling or
   resubmitting.
5. Check results against the request. For fixes and follow-ups, continue the
   child that did the work, not just the last child with the same role. If the
   ID is missing, [look it up by title](tools.md#background-task-control).
6. Reconcile every writer before final checks. Lanes run focused checks; final
   verification runs once at the settled state, proportionate to risk. Require
   commands, exit statuses, evidence and explicit skips; revalidate after edits.

Oracle and Council reviews are for material risk, unresolved uncertainty or
high-cost judgment, not an automatic extra lane on every task. Role-specific
routing lives in the agent prompts; [Council](council.md) describes independent
seat synthesis.

### Fresh scope vs. continuation (opt-in)

`freshForIndependentWork: true` appends one guideline to the native `subagent`
tool description: omit `sessionID` for a new deliverable, investigation, or
verification scope, and keep it for follow-ups or corrections on that same
deliverable and for an explicit resume. Whether work is independent is a
semantic call, so Slim neither guesses it nor rewrites arguments. The host starts
a fresh child when `sessionID` is absent and continues the exact child when it is
present. The setting is off by default and is read when Slim loads.

## Native completion and continuation

Native execution returns with a `sessionID` after admission. OpenCode reports
each settled child period through a `<background-result kind="subagent">`
message. The `sessionID` continues the same child, whether running or settled.
The host also reports later direct child prompts, not only calls through the
subagent tool. A busy parent receives a steer at its next step boundary; an idle
parent can receive a successor turn.

A returned ID or accepted report is not proof that work finished or that the
parent consumed the output. Treat specialist summaries as claims and verify the
produced artifacts. Slim adds no duplicate completion message.

[Tools](tools.md#background-task-control) owns the argument and result contracts
for optional controls. Their ownership is narrower than native APIs:

- A title search lists candidates. Reading status after a missing result requires
  an exact child ID; missing or ambiguous evidence stays `unknown`.
- Cancellation asks native interruption while retaining the session. Acceptance
  is not confirmed cleanup, rollback or deletion; an idle interrupt is a no-op.
- Parent replies answer **permissions**, not V2 question forms. Questions use
  the host UI; child question tools are denied by default unless configured.
- A child report is a bounded material milestone/blocker admitted to its owning
  parent's native inbox. It requests a wake unless that parent was interrupted;
  acceptance does not confirm processing.

## Admission and dependencies

With the queue enabled, use optional `id` and `depends_on` fields on native
`subagent`. Submit the prerequisite first.

```json
{"agent":"explorer","description":"Inspect API contract","prompt":"Inspect the API contract","id":"inspect-api"}
```

```json
{"agent":"fixer","description":"Implement API change","prompt":"Implement the approved API change","id":"implement-api","depends_on":["inspect-api"]}
```

The native call begins when every required admission succeeds and capacity is
available. Dependency-blocked admissions use no capacity. Errors and
cancellations fail dependent work unless that work was also cancelled in the
same clear operation. Supplying `id` or `depends_on` gives the follow-up a
separate admission. An eligible plain follow-up can instead share the slot
already charged for that child, with its own admission record and outcome.
Slim retains up to 16 recent observation spans per tracked child. An exact
inbox delivery and the first terminal on the same continuous event stream
can settle the admission, even if the child was already busy. Before delivery,
Slim can attribute a preparation failure only when an exact enqueue and its
first start were observed for a new child or a verified idle resume, without
competing input. A continuous feed that saw the exact enqueue can keep a
parked follow-up observable through other inputs' executions without settling
it. A terminal for that follow-up needs its own evidence. Same-scope moves
preserve stream continuity; across scopes, proof requires both sides of each
exact move. Native-mode locations with the queue disabled can still observe
tracked children. The host's live stream does not replay missed events. If
proof is lost, Slim retains the slot.

A native fallback retains the original admission only when the exact failed
execution owns that recovery. Repeated error text or a matching assistant
message ID is not enough. For a content-filter recovery, a confirmed resumed
request can retain admission even when the synthetic wake response has not
returned yet. The `CONTINUE` message belongs to that request, not to the
stored conversation.

Before starting the native executor, Slim keeps the original tool call open
until the admission can run. The supported host's synthetic endpoint can wake
an interrupted parent if Stop lands after a state read. It offers no guarded
wake for an admission notice, so Slim does not return a queue receipt, issue
an activation token, or wake the parent to dispatch its queued work.

An admission or `task_wait` fails explicitly when it cannot progress without
unconfirmed event receipts. An established observer can still drain a move,
and an exact receipt can establish coverage for a later observer. Neither
case by itself proves an outcome. The host gives Slim no subscription starting
watermark or replay. If only a silent new feed remains, Slim cannot tell a
queued move from a missed one and fails the affected waits even if that feed
is healthy. Slim keeps listening and retains the slot without starting
dependent work. If exact proof arrives later, callers can retry waits or
blocked submissions; failed submissions do not restart on their own. Waits
and admissions that can progress without the missing evidence still work.
Interrupting a parent cancels its unlaunched work from that round, including
submissions just promoted to capacity. Deleting the parent cancels all its
unlaunched work. Already-dispatched children stay native.
Plugin disposal also retires that generation's unlaunched submissions.

An agentless continuation requires verified child ownership and a verified
agent at dispatch. The preset check is read-only and bounded, including the
parent's preset and inherited-model read. The OpenCode 2.6.0 before-hook does
not expose caller cancellation to the plugin; Slim bounds that phase by a
deadline and stops it on plugin retirement. Slim supplies the verified agent;
`description` and `prompt` remain required. OpenCode still evaluates
permission. On 2.6.0, if the agent changes while approval is pending, the host
can switch back to the name verified at dispatch. This is not an atomic
identity or busy-period guard after the host call begins.
If Slim observes a conflicting agent or retained-model selection during
the final identity check, it rejects the queued resume. This also applies
to idle children with no active admission. Preset-only native resumes also
reject an observed agent change before dispatch, including when preset
routing is explicitly enabled with background jobs off. In that mode the
selection feed is not evidence for queue waits.

Plain follow-ups share a slot only with fresh proof of the matching owner,
agent, and running period, backed by an exact active admission in the same
scheduler. Slim holds that slot before entering native permission and does
not release it on the old run's terminal or on successful tool return.
A proven refusal or the follow-up's own terminal can release its hold. If
Slim cannot acquire the hold, it uses ordinary admission or refuses. This
neither wakes the parent nor prevents the host from starting a new round
if the child stops during an approved call. Pausing a parent blocks new
holds without interrupting admitted work. A follow-up submitted while
paused uses ordinary admission and still needs capacity after resume.

With model or provider limits, the forwarded model override (including a
preset override) or the verified retained model must match the charged
capacity lane to share a slot. A different lane uses ordinary admission. If
Slim cannot verify the retained model, or it changes while queued, Slim may
refuse the call rather than charge the wrong lane. This check is made before
native permission; it cannot freeze the selection after host entry. A held
follow-up with a forwarded model pins that lane during approval. If the live
child changes lanes, each distinct lane is charged once. The pin clears on
refusal or exact settlement, or when a durable model selection follows the
follow-up's exact inbox receipt. Progress alone does not clear it. A held
follow-up with no override follows the child's selected model.

If the native call rejects after Slim captures its prompt, enqueue may have
already committed. The original call still reports the error, but Slim keeps
the slot until it can verify the prompt’s native lifecycle.
A failed execution does not settle a different prompt still parked in the
inbox. Without delivery of the prompt, only an unambiguous first preparation
failure can settle its admission.

The public session read omits workspace ID. A resume does not inherit an older
admission's scope. Its waits can stay pending while the child-local prompt
hook can still confirm the scope; matching inbox receipts can also confirm
it. Slim does not substitute the caller's feed or use this scope to relocate
an older admission.
Preset, permission, and model-accounting failures can
reject a call before host validation. A working before hook still routes
presets if the after hook is unavailable; required permission and Council
guards fail closed.

Logical IDs and generated `admission-N` IDs are scoped to the calling parent.
Logical IDs start with an ASCII letter or digit and contain up to 128 letters,
digits, periods, underscores, colons or hyphens. The `admission-N` namespace is
reserved. Missing `id` uses the generated ID. Validation rejects duplicate IDs
or edges, forward or cross-parent references, self-references, cycles and
dependency arrays over 256 before starting native work. Native output retains
its `sessionID`. Slim adds `id` and `admission_id` to tool text and metadata.

| Tool | Use |
|---|---|
| `task_queue_list` | Inspect parent-owned admissions, queue positions, prerequisites, outcomes and native child IDs |
| `task_queue_manage` | Postpone or resume queued work, cancel or clear pending admissions, edit prerequisites, pause admission or set limits |
| `task_wait` | Wait for 1–128 parent-owned logical or admission IDs to all succeed. Aborting the wait leaves the tasks available |
| `task_dependency_tree` | Inspect up to 32 roots and depth 0–64. The result reports truncation when its 128-node, 512-edge or 65,536-byte budget is reached |
| `task_list` | Read retained native child sessions and their stored outcomes in bounded parent-filtered pages |

Dependency edits apply only to queued or postponed records. The same parent
can cancel or clear those records. A dispatched admission is no longer
queue-cancelable. The internal deferred handoff is not active on supported
hosts; on guarded test seams it allows up to 16 pending activations per parent
and 128 per directory. Notice delivery allows at most eight outstanding
calls per parent and 16 per process. At most 15 can be terminal notices,
leaving capacity for a ready notice unless ready calls also fill it. The
five-second deadline ends local attribution, but a host call counts until
it settles. Queue tools never expose an activation token.
Use the native session ID with `task_cancel` to interrupt running work.
`task_wait` wakes on admission changes and fails when a
requested record is unknown, errored or cancelled. `task_queue_manage`
requires `confirm_global: true` to change directory-wide limits. A lower cap
affects subsequent admissions.

The most specific configured cap wins in the order model, provider, default.
A value of 0 leaves that tier unlimited. Fresh native nested calls share the
initiating task's reservation. A nested resume can borrow only from a live
reservation in the same capacity lane; a different lane uses ordinary
admission. Parent-local prerequisites and pause checks still apply. OpenCode
applies its own nesting and permission rules.

With a positive cap, the first queued call reads up to 500 retained session
rows to reserve capacity for open native child executions. It pages from
oldest update to newest and charges a repeated row once, using its latest
read. This is not an atomic snapshot. An invalid or incomplete read rejects
that submission and allows a later read to retry. Recovered capacity has no
logical dependency ID. The directory census omits workspace IDs: a feed in
the caller's workspace does not prove coverage for a recovered child. An
exact start pulled during the census counts if the feed still covers the same
execution when its row is recovered. The continuous start feed can drain a
same-scope move before or after restoration, even if another feed reports it
first. A real departure, a later run, or loss of the start feed does not
preserve that coverage. Without a verified start on a live feed, the recovered
slot can block admissions or `task_wait` with an explicit observer error.
A live queue-off feed can supply exact evidence, including
a terminal after a move during the census. Once a slot is restored, Slim
keeps it until it has exact terminal evidence. Callers can then retry;
failed submissions do not restart automatically.

The census retains evidence for at most 512 sessions. If that limit is
exceeded, or if a model or occupancy conflict cannot be confirmed by one
shared batch of up to 16 exact child reads, Slim rejects the census before
restoring any slots. This includes an observed start for a child listed
idle on an earlier page or a move whose destination feed may already have
drained. A host read can verify occupancy, but does not replace exact live
feed coverage. The census does not rescan for unobserved changes. A later
submission can retry the census.

Slim retains terminal admissions for up to one hour under soft limits of 1,024
per parent and 4,096 per directory. Live dependency chains, open waiters and
pending call results pin their records. A retired logical ID can be reused
after eviction. Generated IDs increase for the life of the process. Admission
records and their dependency edges are process-local. Native Jobs and child
sessions retain the host's recovery behavior.

`task_list` projects native session IDs, agents, session titles, stored states
and ISO timestamps. Pages follow the host's oldest-updated-first ordering.
Include the returned `next_cursor` and `next_offset` to continue a bounded
search. The cursor belongs to the requesting parent and current server process.
Native state filters are `running`, `completed`, `error`, `cancelled` and
`unknown`. Historical board aliases and `stopped` / `reconciled` states have
no native listing fields.

The `observation_error` field indicates that Slim accepted a native child
without observing the exact prompt at admission. The session remains available
for status and continuation. For ordinary admissions, a terminal event and a
native idle read can end the admission with an error without claiming the
prompt ran. For a follow-up sharing an existing slot, neither the old run's
terminal nor an idle read can identify the follow-up. If its native handoff
ends without an exact prompt ID, Slim retains the slot and fails only waits
and admissions that cannot proceed without that evidence.

## Task-fit rejections

A specialist receiving work outside its role returns a brief reason instead of
attempting partial implementation. The Orchestrator reroutes or clarifies the
request; it does not resend the same unchanged work to that specialist.

Coordination needs only the facts supporting the request: child ID, specialist,
objective, write scope, dependencies and result. These belong to the task brief
and conversation, not a second plugin-side state machine.

## Cancellation, restart and uncertainty

OpenCode owns cleanup and terminal publication. Cancellation does not undo
partial edits. If a transport read or interruption request times out, it may
still land; retain that uncertainty instead of manufacturing a terminal state.

The native recovery sweep can resume running Jobs and deliver pending outbox
reports. It is **at-least-once**, not exactly-once for external effects. A saved
Job is not proof that recovery ran, and an embedding that does not run the sweep
gets no substitute from Slim. Do not blindly repeat an uncertain continuation.

Slim does not import old board records into Jobs or write a V2 tombstone/delivery
ledger. Native reload cancels pending permissions/forms; continued work may need
to ask again. When a result cannot be established, report the missing evidence.

## Verification

The end-to-end result is accepted only after relevant lanes are settled,
reconciled and supported by final-state evidence. Tool submission, a status read
and a host completion event each prove different things; none proves output
quality by itself.

`scripts/verify-v2-native-lifecycle.ts` exercises the packed plugin against its
specified real host with a mock provider, including off-mode Council/Observer
and host-default Build → Explorer → Observer depth. That validates routing and
request construction, not external model quality or all restart race windows.
Cache properties and optional-loading checks cover the separate invariants
described in [Runtime Efficiency](runtime-efficiency.md) and
[Cache Verification](cache-verification.md).
