# Changelog

## Unreleased — compatibility foundation

- `compatibility/registry.json`: one machine-readable record of every plugin,
  Stash and runtime implementation the family has verified, every owner version
  the companion accepts, the owner operations and envelope constants, the
  cleanup installation audit, and what is unresolved. Published, audited and
  installed versions are kept separate; installed state is never stored.
- Every runtime gate (owner reads, descriptor transactions, cleanup owner and
  environment, startup write eligibility, Codex pin) now reads the registry
  through `service/compatibility.mjs`. Answers are identical to the previous
  hard-coded tables, proven by a regression test over the old tables. An
  invalid or missing registry stops the companion at start.
- Owner operation calls pass the plugin ID as a GraphQL variable.
- Executable contract tests: the 0.9.20 descriptor-transaction and 0.9.21 and
  0.9.22 Character owner fixtures run through the companion's real adapters;
  Variant Sets' real Session Queue call runs against the real published Session
  Queue; the companion's GraphQL needs are checked against the published
  native-audio schema.
- `npm run compatibility:check` (offline report, `--installed`, `--strict`) and
  `npm run compatibility:fetch` (opt-in download of pinned public sources).
- Both installers deploy `compatibility/`. CI fetches the pinned sources and
  runs the check in strict mode.
- No owner version was added to or removed from any gate. The version stays
  0.13.2, so frozen cleanup plan environments remain valid.

## 0.13.2 — 2026-12-02

- Linux support for the companion and plugin with Claude as the provider:
  `linux/install.sh` (systemd user service, refuses to overwrite),
  `linux/pair.sh` and `linux/configure-claude.sh`.
- One shared state-directory rule. Windows is unchanged
  (`%LOCALAPPDATA%\StashAICommandCenter`); other systems use
  `$XDG_STATE_HOME/stash-ai-command-center`. `scripts/pairing.mjs` no longer
  requires `LOCALAPPDATA`.
- Interface messages name the Linux helpers alongside the Windows ones.
- On Linux the API key is stored unencrypted in the owner-only state folder;
  Windows continues to use DPAPI. Codex remains Windows-only.

GraphQL and database performance (no safety, approval or recovery change):

- In-memory performance monitor for every Stash GraphQL request and for the
  SQLite projection, an authenticated `/diagnostics` operation, and a manual
  **Performance diagnostics** panel in Advanced View. Aggregates only: no query
  text, variables, data, errors, credentials or paths are held.
- Exact Character Cleanup preparation reads scenes in aliased batches of 20
  (two at a time) instead of one request per scene. A failed batch is re-read
  scene by scene; per-scene outcomes and exclusion reasons are unchanged.
- Full-library audit pages no longer ask for a second, separate total count.
  The first page from cursor 0 establishes the total; the verification pass
  establishes it again independently.
- The approved `sceneUpdate` mutation returns only `id`. The independent
  readback that verifies the write is unchanged.
- Simultaneous plugin-inventory reads share one request (single-flight, not a
  cache). Every later read is live.
- Startup reads reachability and `SceneUpdateInput` compatibility in one
  request instead of two.
- SQLite projection: a table that loses no rows reuses its before-hash as its
  after-hash instead of hashing the identical rows twice. Digests are
  byte-identical to the previous implementation.
- `npm run bench` runs a fixture benchmark of all of the above.

Corrections after review (same version):

- Startup compatibility now fails closed. `startupCheck()` reported a
  compatible state when the response had no usable `version` object, as long as
  the schema fields were present, and that could enable writes. Compatibility
  now requires both a version string and the required input fields; the status
  reports a fixed reason (`stashCompatibility`). A failed startup check also
  disables writes instead of leaving the previous value. Still one request.
- The Linux installer could overwrite an existing systemd user unit. The unit
  path is now part of the refuse-to-overwrite check (files and symbolic links,
  including dangling ones), checked before anything is created, and the unit is
  written with an exclusive create.
- Three service test fixtures now answer both fields of the single startup
  request, as a real server does; they had been answering only the schema half.

## 0.13.1 — 2026-12-02

Reliability and recovery pass on the Claude provider. No architecture, tool
contract, permission or approval change.

- Fix the Windows CI failure: Anthropic request deadlines used an unreferenced
  timer, so a process with nothing else pending exited while a timeout was still
  awaited. Deadlines are now referenced, cleared on every outcome and counted;
  abort listeners are always removed.
- Tool execution outcome is now recorded separately from result delivery. A
  Stash operation whose dispatcher returned is never relabelled `failed`
  because its result was too large, not serializable or could not be saved; it
  is `completed_result_unavailable`, and the model is told it did not fail.
- A rejected dispatch is `failed` only for a pure read tool or a known refusal
  raised before any effect. Every other rejection is `uncertain`.
- Dispatch intent is written before Stash is called; if that write fails, Stash
  is not called. Outcome and result are saved together in one write, and the
  combined `tool_result` message with its delivery marks in another.
- Interrupted turns stay interrupted. The recovery note now lists every
  requested call with its exact state, states that a missing result proves
  nothing, and states that the note authorizes nothing.
- Provider error bodies are read under a byte limit and cancelled when
  exceeded, instead of being buffered whole and measured afterwards.
- Model lifecycle is conservative: an unrecognized or missing lifecycle is
  reported as `unknown`, is never a default and cannot be selected.
- Fix the Windows key helper, found by the first real DPAPI run: Windows
  PowerShell 5.1 started from a PowerShell 7 session could not load
  `ConvertFrom-SecureString`. The helper and the companion now call DPAPI
  through .NET (`ProtectedData`, current user). The stored format is unchanged.
- `Configure-Claude.ps1` gains `-StateRoot` and `-FromStandardInput` so the real
  DPAPI round trip runs in Windows CI with a disposable key.
- Provider-neutral toolbar icon (`assets/stash-ai.png`) replaces `codex.png`.
- Three 0.13.0 test expectations changed to match the corrected behaviour
  (missing lifecycle, internal-failure wording, recovery-note wording) and one
  existing assertion follows the renamed toolbar asset.

## 0.13.0 — 2026-12-01

- Add Anthropic Claude as a first-class provider through the Messages API
  (`anthropic-version: 2026-10-21`), using built-in `fetch` and SSE. No SDK, no
  Claude Code CLI, no OpenAI-compatible shim, no new dependency.
- Claude is the default for new conversations once an API key is configured.
  Codex remains selectable. Each conversation records its provider and model
  and never changes them; a provider failure is never answered by the other.
- Providers start independently. A missing, unpinned or signed-out Codex no
  longer prevents a configured Claude backend from serving.
- Records without a `provider` field are Codex conversations. Their IDs,
  storage origins, catalogs and runtime-owned histories are not rewritten, and
  the Codex storage router is shown Codex records only.
- Claude uses the existing tool catalog (converted to `input_schema`), the
  existing dispatcher and every existing limit and approval path. No Anthropic
  server tool is declared. Tool calls run serially, at most 48 per message over
  at most 24 model requests.
- Companion-owned Claude transcripts in `claude-history\`, one atomic file per
  conversation, with a write-ahead record before each tool dispatch. A call
  interrupted mid-dispatch is recorded as uncertain and never replayed.
- Only completed turns are sent back to the model. A failed or interrupted
  turn stays visible in history and is summarised to the model in the next
  message; nothing is truncated silently.
- Model discovery from `GET /v1/models` with pagination and lifecycle; no
  hard-coded model list.
- New authenticated `/providers` operation (status, refresh, set default) and
  an Advanced View provider panel. It returns no credential or fragment.
- `windows/Configure-Claude.ps1` stores the key with Windows DPAPI.
- Provider-specific, sanitized error codes for key, billing, model, rate
  limit, overload, network, timeout, stream, context and output-limit failures.
- Tool contract 10, proposal, cleanup, presentation and review schemas are
  unchanged. The Codex runtime pin is unchanged.

## 0.12.0 — 2026-10-22

- Frontend inspection hotfix: complete-plan reviews now scroll into view and
  receive keyboard focus after React renders the selected plan. Show a labeled
  loading status and the actual read error; reject mismatched or stale responses
  and reset acknowledgement on inspection. No manifest, challenge, approval,
  runtime or version changes; existing frozen plans remain valid.
- Separate exact-manifest Character Tag removal admission and UI review; no
  change to Franchise cleanup eligibility or native proposal limits.
- One authenticated immutable-scope approval, five-scene verified batches,
  durable intent/audit records, pause/resume and conservative restart recovery.
- Private operator staging only; no model approval/execution tool or arbitrary
  mutation endpoint. Export includes separately approved recovery guidance.
- Focused engine, real-auth fixture and UI race regression coverage.
- Read-only plan inspection remains available when runtime/write checks block
  execution. Approval and resume remain disabled until those checks pass.
- With separate operator authorization, revalidated the already-installed Codex
  0.163.0-alpha.11 and pinned its exact executable hashes. Controlled catalog,
  restart/resume, authenticated streaming, cancellation and separate-home
  persistence passed; no relaxed tool or approval restrictions.

## 0.11.1 — 2026-10-20

- Chronology hotfix: unify messages, attached results, audits, cleanup plans,
  ordinary proposals and review confirmations in an oldest-first transcript.
  Status refreshes do not reorder old cards; expanded evidence stays beside its
  originating card. Read-only history timestamps; no saved-record migration.
- Extend exact cleanup eligibility to six additional user-confirmed Franchise Tags,
  requiring explicit decisions and matching Auto-Tagger 0.9.24 recurrence policy.
- Carry saved decisions into fresh audits only within the same authenticated owner
  and conversation and when native/owner evidence matches. Changed evidence remains
  excluded; edits during an audit fail the refresh rather than losing a keep decision.
- Add classification-only controls to exact identity lookup and visible carryover counts.
- Preserve historical audits/plans, tool contract 10, isolated runtime, REMOVE-only
  execution, native metadata preservation guards and separate full-plan approval.

## 0.11.0 — 2026-10-20

- Feedback hotfix: plan-local approval messages survive background refresh; immediate
  submission feedback, verified progress/counts, disconnect/uncertain-response guidance,
  read-only status refresh, newest plans before candidates. Outdated decision revisions
  are visibly blocked. Authorization and executor semantics are unchanged.
- Contract 10: five narrowly typed background audit/preview/status tools, 24 total
  with compatible owners; previous chats keep their saved catalogs.
- Durable two-pass scene-ID audit, exact Tag groups, owner-grounded evidence,
  explicit classification decisions, dependency/recurrence blocks.
- Separate immutable REMOVE-only cleanup manifest and one authenticated full-plan
  approval. Sequential executor, durable intent, preflight/readback, pause/stop,
  conservative restart/reconciliation and no uncertain-write retry.
- Scoped conversation UI for progress, paginated candidates and before/after rows.
- Independently versioned Auto-Tagger 0.9.23 distinct-tag read extension and explicit
  Tag 1008 scene-writer prevention. Classifier/Descriptor semantics unchanged.
- Existing ordinary proposals, review decisions, isolated home and rich collections
  remain separate. Production execution requires actual user UI approval.

## 0.10.2 — 2026-10-20

- Fixed evidence-based Recommended actions at the bottom of every rich card.
- Editable investigation/explanation drafts and existing scene-specific Descriptor Review link.
- Exact finding/evidence-scoped No action needed and Reopen with explicit authenticated UI confirmation.
- Protected schema-1 audit log, restart/cross-chat persistence, stale evidence and replay safeguards.
- Contract 9 adds prepare-only review confirmation requests; no new metadata writer or owner change.
- Preserve existing catalogs, immutable historical results, journal 3, sidecar 1 and runtime isolation.

## 0.10.0 — 2026-10-20

- Read-only selected-scene review, fixed authoritative checks and explicit uncertainty.
- Draft-only per-finding correction workflow using existing previews and approvals.
- Historical/current verification and separate per-scene operation feedback.
- Local search-capability preflight; exact, bounded and unsupported criteria retained.
- Contract 8 adds one bounded read tool; no new writer, migration or runtime upgrade.
- Harden expired/excluded/unexecuted operation display and failed-refresh wording.
- Preserve existing chats, owner integrations and isolated runtime; validated installed
  rejection-only workflow with zero production metadata writes.

## 0.9.0 — 2026-10-20

- Local AND filters for Character state/completeness, Author, Franchise, owner
  review, current verified conditions and separately labeled original findings.
- Stable local ID/duration sorting with original-order restoration.
- Bounded card selection, explicit hidden selections, draft-only follow-ups and
  distinct Search Stash again action.
- Validate optional collection context before Send side effects; no new model
  tools, mutation authority, sidecar migration or owner-plugin changes.
- Preserve Simple/Advanced state and the contained responsive chat layout.

## 0.8.1 — 2026-10-20

- Concise task/evidence/next-step guidance for persisted final answers.
- Fixed per-scene "Why this scene" reasons, with separate original/current
  states and safe legacy fallbacks. Unknown Character classification is not
  absence or a suspected incorrect tag.
- Preserve contract 7, journal 3, sidecar 1, approvals and storage isolation.
- Fit Simple/Advanced chat to viewport; contain accessibility-label overflow
  and retain transcript/input scrolling without modifying global page styles.
- Respect Stash's mobile bottom toolbar and remeasure after view switching.
- Security fixture now defaults to a separate credential-free scratch home,
  preventing future test conversations from appearing in the desktop list.

## 0.8.0 — 2026-10-20

- Contract 7 adds `present_scene_results`, restricted to current-turn tool-result
  references. No new write tools. Old chats/catalogs and proposal schema 3 retained.
- Version-1 sidecar binds owner, thread, turn, source call and final message.
  Atomic, serialized writes; failed/cancelled turns do not publish collections.
- Shared responsive grid/list cards, local lazy screenshots, bounded batched
  metadata, expandable details, explicit refresh and draft-only questions.
- Historical findings and current state remain distinct; unknown owner identity
  is never a Character gap. UI metadata is not sent back to Codex implicitly.
- Preserve auto-growing composer, focus styling, exact empty-chat recovery,
  native toolbar, pairing, startup and isolated Codex-home routing.

## 0.7.0 empty-chat recovery fix — 2026-10-20

- Diagnose pinned App Server's non-durable, never-started chats after companion
  restart. Map its exact missing-rollout response to `EMPTY_CHAT_EXPIRED` only
  for pristine isolated records with no `startedAt`.
- On that pre-dispatch error only, the composer starts a fresh isolated chat and
  retries the unchanged draft once. Old index records remain intact; started,
  legacy, renamed and uncertain histories are never replaced. Generic errors
  and timeouts are not automatically resent; failed drafts remain editable.

## 0.7.0 UI follow-up — 2026-10-20

- Message composer grows/shrinks with typed, pasted or prefilled text in both
  views; width changes reflow automatically. Very long drafts scroll within a
  40vh cap, keeping the Send controls accessible. No manual resize needed.
- Scoped ResizeObserver disconnects on unmount; no new global event handlers,
  transport changes, conversation changes or metadata operations.

## 0.7.0 — 2026-10-20

- Add contract-6 `get_scene_characters`, backed by Auto-Tagger 0.9.21's bounded
  explicit Character identity API. Present/absent/unknown and completeness are
  distinct; unclassified tags never become false absence.
- Add Character-aware attention intersections with descriptor presence, review
  state and native metadata, retaining candidate paging/unknown global totals.
- Keep contract-5 attention semantics, saved tool catalogs, separate-home
  isolation, journal 3 and existing approval-only write authority.
- Reuse the four-card prefill-only UI; no toolbar/player/CSS redesign.
- Bind descriptor previews to the actual audited owner version; reject version
  drift before applying, without rewriting historical journal records.
- Exact global Character coverage remains unavailable; rootless runtime inference
  is not promoted to authoritative taxonomy. See `REPORT-0.7.0.md`.

## 0.6.0 — 2026-10-20

- Add contract-5 bounded native health summary with metric definitions, independent
  failures, observation windows, stale cache and explicit refresh.
- Add evidence-bearing metadata/review shortlists and bounded intersections.
- Diversify existing suggestion cards, retaining prefill-only behavior; invalidate
  cached evidence after approval attempts.
- Preserve contract-4 and earlier chats, isolated storage, exact-ID legacy routing,
  journal 3 and all approval/owner boundaries.
- No owner runtime, media, player, core, dependency or permission changes.
- Record the pre-existing user deletion of eight legacy test sessions separately
  from release preservation checks. See `REPORT-0.6.0.md`.

Earlier milestones are documented in the versioned REPORT files and Git history.

# Auto-Tagger 0.9.27 compatibility

- Accept the audited private reviewed-identity owner without changing Stash AI's
  version, metadata permissions or approval scopes.
- Publish the sanitized owner integration delta and policy regression fixtures.
- Keep private identity decisions, native inventory and migration drafts local.
