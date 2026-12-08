# Changelog

All notable changes are documented here. The format follows Keep a Changelog and the project uses semantic versioning.

The version area with the problem analysis and measured evidence lives in [VERSIONS.md](VERSIONS.md).

## [Unreleased]

## [2.0.1] - 2026-12-08

Runtime-audit release. No configuration key changes.

### Changed

- A task whose text mentions a terminal/environment failure is no longer pinned to Kimi after a clean verification. Once the most recent verification succeeds with no failed verification in the recovery window, the stage becomes `verify` and the ordinary stage policy can return the task to DeepSeek. Failing terminal evidence still takes precedence.
- `route_decision` now records `purpose`, `interactive`, `stageReasons`, `stageSignals`, `threeModelTransition`, `stageChanged`, `stalled` and `stallStreak`. These make an `unknown` stage attributable to an auxiliary request, weak text, or missing tool evidence without logging prompts.
- `request_complete` now carries `time`, `retryAfterMs` and `upstreamRequestId`; persisted records carry `retry_after_ms` and `upstream_request_id`. A 429 can be diagnosed from the log without reading provider bodies.

### Fixed

- Three-model responses no longer emit a `deescalation_probe_outcome` line for every request. State transitions and failures emit `provider_observation`; successful requests remain represented by `request_complete`. The two-model probe event is unchanged.
- The preview endpoint and `route_decision` expose the same stage reasons and bounded signals used by the decision.

### Evidence

- `npm test`: 194 tests, 0 failures. New coverage includes a clean verification releasing a `terminal_diag` task from Kimi and three-model 429 observations carrying `retry-after` and upstream request id.
- Live audit before the change: 255 requests in the current process — DeepSeek 199, Kimi 37, MiniMax 19; 94 of 103 `unknown` decisions were non-streaming auxiliary calls; one `terminal_diag` task served 37 Kimi requests and produced two 429s while the same task showed 17 successful mutations and zero failed verifications.

## [2.0.0] - 2026-12-08

Opt-in three-model release. The major version marks the new routing state machine; default behavior is unchanged, the established two-model engine remains the default, and no existing configuration key changes meaning. Enable the new policy only after configuring a MiniMax key and reviewing the shadow decision log.

### Fixed

- The status line activity strip now records and names MiniMax as a third provider (`M` and green in the default palette) instead of dropping MiniMax `route_decision` records. The usage probe labels MiniMax usage and seeds an explicit zero row, so all three router models stay visible in the turn footer and `/router-usage`.
- A terminal too narrow for the activity strip now omits the strip instead of forcing four cells and overflowing the status row.

### Added

- **Three-model stage routing** (`routing.threeModel.enabled`, default `false`): DeepSeek, MiniMax M4 and Kimi K3.1 Pro behind the same three-node directed graph. The policy infers `locate`, `local_edit`, `design`, `terminal_diag`, `verify` or `unknown` from task text and recent tool evidence, then chooses the stage's preferred model. `unknown` keeps the current model, and a new task may open directly on MiniMax or Kimi without spending a DeepSeek request first.
- **Switch gates instead of per-request score chasing.** A switch requires a configured target, a real stage change or confirmed stall, stage residency for stall-driven moves, at most `maxSwitchesPerStage` moves in a stage, budget for the target request plus the cache-rebuild penalty, and an unexpired per-edge cooldown. A switch enters probation; a failed switch returns to the previous model and backs off the failed edge (`8`, `16`, ... capped at 32 requests). Shadow mode (`shadow: true`, the default when enabled) records the target and gates without changing the route.
- **Cache-aware switch cost** in `src/pricing.mjs`: the one-off prefill penalty is `contextTokens × (input-miss price + cache-write price)`, using the 2026-12-08 list prices. DeepSeek peak/off-peak hours, Kimi 5-minute/1-hour cache writes, and MiniMax's automatic cache are priced explicitly.
- **Per-task budget ledger** (`routing.threeModel.maxCostPerTask`, `maxCallsPerTask`, both `null` by default): reservations are taken before each main request and settled from upstream usage. A cap breach returns `429 budget_exceeded` before the upstream call. `count_tokens` and preview never spend budget.
- **MiniMax Anthropic adapter**: use the host that matches the key's region — `https://api.minimax.io/anthropic` for global keys or `https://api.minimax.cn/anthropic` for China keys — with `MiniMax-M4`. The adapter strips `thinking: {type:"disabled"}` (a 400 on M4), non-`auto` `tool_choice`, and the ignored sampling/context fields; preserves `output_config.effort`. Kimi translates `output_config.effort` to `reasoning_effort`. Cross-provider history still drops foreign thinking blocks and keeps tool-use/result pairing.
- **Operator visibility**: `x-router-stage`, `x-router-shadow`, `x-router-switch` and `x-router-target` response headers; `route_decision` gains stage, target, would-switch/applied, gates, estimates and context tokens; `claude-router state` prints stage residency in three-model mode; `/v1/router/state` reports the active mode.
- New Prometheus families `claude_router_three_model_total{outcome,provider}`, `claude_router_cost_microusd_total{provider,model,purpose}` and `claude_router_context_tokens`; persisted request records gain `cost_usd` and `context_tokens`.
- `claude-router configure` and `npm run setup` accept an optional MiniMax key (hidden prompt, or `CLAUDE_ROUTER_MINIMAX_KEY` in non-interactive environments). The provider block is written only when a key exists, and a configure run preserves unrelated config sections.

### Changed

- `providers.minimax` is accepted and validated when present; `kimi` and `deepseek` remain required for compatibility. Provider-specific `pricing` and `capabilities` overrides are accepted.
- Video is no longer described as Kimi-only: MiniMax M4 accepts video through its Anthropic-compatible endpoint, so the hard capability selects the first configured video-capable provider.
- Explicit selection accepts `[minimax]`, `force minimax`, and model ids beginning with `minimax`.
- The three-model policy does not call semantic triage: stage rules and executable evidence are the signal. The two-model engine keeps triage unchanged.

### Documentation

- README.md and README.zh-CN.md replace the architecture and state-machine diagrams with four separately rendered mathematical-model figures, Markdown equations, and price, break-even, switch-gate and sample-size tables. The section explicitly separates the proposed v7 checkpoint-evidence model from v2.0.0 production behavior; `docs/model/render-figures.mjs` regenerates the dependency-free SVGs.
- The READMEs, `docs/routing-policy.md`, `docs/architecture.md`, `docs/security.md` and `config/config.example.json` document the three-model mode, its gate and budget settings, the provider adapters and the MiniMax key requirement.

### Evidence

- `npm test`: 192 tests, 0 failures. New coverage includes provider adaptation, peak/off-peak pricing and switch cost, conservative stage inference, MiniMax first-request routing, stage-boundary return to DeepSeek, shadow decisions and shadow exit, budget refusal and `count_tokens` exemption, stall-driven switching with residency, the switch-per-stage cap, failed-switch return/cooldown, priced usage export, optional MiniMax key handling in setup/configure, MiniMax activity/status rendering, and the narrow-terminal strip fallback.
- A live smoke test against MiniMax M4 through the China endpoint (`https://api.minimax.cn/anthropic`) returned HTTP 200 with text and usage. A streaming design-stage request with `shadow:false` also returned 200 from `MiniMax-M4` (`source=three_model_initial`, `stage=design`). A key issued for the global endpoint uses `https://api.minimax.io/anthropic`; a region-mismatched host returns 401. The adapter's field rules follow the MiniMax Anthropic API documentation captured on 2026-12-08.

## [1.6.3] - 2026-12-01

De-escalation probation release. Existing configuration keys keep their defaults; the new keys have defaults of their own, so no migration is required.

### Fixed

- **A successful probe enters probation instead of declaring recovery.** The previous implementation set `recovered` after `probeRequests` HTTP successes and immediately reset `attempts`. In the deployed log after the 1.6.2 restart and through 2026-12-01T10:10Z, 23 probes succeeded; 12 were later followed by `relapse_pending` and 4 by `relapse`, sometimes seconds after `probe_succeeded`. DeepSeek now must pass `probationRequests` (default `4`) consecutive clean main requests, using the ordinary recovery window and `minRecentToolCalls` evidence. Serious evidence relapses immediately; soft evidence uses `relapseConfirmations`; a failed upstream probation request breaks the streak without consuming a quality attempt. Only a clean probation pass sets `recovered` and clears `attempts`.
- **Repeated recovery/relapse cycles now inherit exponential backoff.** `probe_succeeded` no longer clears `attempts`; failed probation and later relapses advance it. In the historical replay, the two tasks that produced four relapses would have required 16 Kimi requests after the second failure instead of repeating the 8-request cycle.
- **Chronic tasks need consecutive clean checkpoints.** Tasks with cumulative failure evidence (`chronicFailureThreshold`, `chronicRepeatedErrorGroups`, or `chronicConsecutiveFailures`) must pass `chronicCleanCheckpoints` (default `2`) consecutive clean recovery checkpoints before a probe. The first clean review reports `recovery_stabilizing`; a dirty review resets the streak. Ordinary tasks still probe on the first clean checkpoint.

### Changed

- `route_decision` now logs `deescalationEntryClean`, `deescalationBlockers`, `deescalationHealth`, `deescalationChronic`, `deescalationCleanStreak`, `deescalationRequiredCleanCheckpoints`, `attempts`, `probeSuccesses`, `relapseStreak`, `availabilityFailures`, `probation`, `probationClean`, and `probationReady`, so a blocked recovery window and the probation phase no longer require inference from later events.
- `deescalation_probe_outcome` adds `probeSuccesses`, `probation`, `probationClean`, `requiredProbationRequests`, `entryClean`, and `health`; `recovery_blocked` transitions now carry the exact blockers.
- New Prometheus families: `claude_router_checkpoints_total{kind,outcome}`, `claude_router_checkpoint_evaluations_total{kind,result}`, and `claude_router_probation_total{outcome}`. `claude_router_relapses_total` includes `probation_relapsed`.
- `routing.deescalation` accepts `probationRequests`, `chronicFailureThreshold`, `chronicRepeatedErrorGroups`, `chronicConsecutiveFailures`, and `chronicCleanCheckpoints`. `config/config.example.json`, the READMEs, and the routing/observability docs document the new keys. The latency checkpoint remains opt-in and disabled by default.

### Evidence

- `npm test`: 173 tests, 0 failures, including fault-injected 400/429/5xx/timeout/connection/stream probe failures and a chronic-checkpoint integration test.
- Historical replay of the deployed log after the 1.6.2 restart, cut at 2026-12-01T10:10Z (23 successful probes, joined to their task by `requestId`, with `relapse_pending` requiring two consecutive pending reviews and a new `probe_started` ending the window): a four-request probation would have failed 3 probes that immediately relapsed (both `bc99a3d5` cycles and the second `a4b081d4` cycle), passed 16 clean recoveries, and left 4 probes without enough subsequent requests to judge. The first `a4b081d4` recovery passed after four clean requests and relapsed only after eleven more, which is a legitimate stable window rather than a false recovery. The live log has grown since the cutoff; the same replay rule is reproducible against a log snapshot.

## [1.6.2] - 2026-11-27

De-escalation correctness release. Existing configuration keys keep their defaults (new keys have defaults of their own); the correctness fixes below apply immediately, and the latency checkpoint is opt-in.

### Added

- **Per-task routing state.** Kimi residency and probe state are now keyed by `(conversationKey, taskKey)`. A second task in the same terminal session no longer overwrites the first task's state, so returning to the first task cannot produce a phantom Kimi → DeepSeek → Kimi pulse. `GET /v1/router/state` exposes one entry per task and the existing `conversationKey` field is preserved; manual de-escalation still addresses every task of a conversation. The last routed provider is also tracked per conversation, so a new DeepSeek task still strips the previous task's Kimi thinking signatures instead of sending invalid thinking blocks upstream.
- **Probe failure classification.** Failed DeepSeek probes are now `unavailable` (408/425/429/5xx, connection/timeout/stream failure) or `invalid_request` (other 4xx). Availability failures no longer consume the quality attempt budget; three consecutive availability failures apply a separate capped backoff. A success resets the counter. A client abort still changes nothing.
- **Relapse confirmation and backoff.** Failed verification and repeated normalized error groups relapse immediately. Trailing failures, failure-rate breaches, repeated mutations, and edits without a successful verification are soft evidence: they must be seen on `relapseConfirmations` consecutive reviews (default 2); the intermediate review reports `relapse_pending`. A failed probe or confirmed relapse now advances `attempts`, so relapses inherit exponential backoff instead of restarting a 4-request probe cycle. The same rule applies during a half-open probe. A failed probe and a newly started probe reset the pending confirmation streak, so evidence from one cycle cannot prematurely relapse the next.
- **Minimum failure-rate denominator.** The recovery failure rate now uses `max(toolCalls, minFailureDenominator)` as its denominator and requires at least two failures, so one failure in a one- or two-call window is no longer treated as a rate breach.
- **Latency measurement.** Completed main requests record `genMs` (duration minus TTFB), `tps` (output tokens per generation second), a per-provider smoothed speed and TTFB baseline, and `switchPrefillPenaltyMs` (the extra TTFB on a provider switch compared with the target provider's own baseline). New Prometheus families: `claude_router_output_tokens_per_second`, `claude_router_switch_prefill_penalty_seconds`, `claude_router_provider_switches_total`, `claude_router_probe_failures_total`, and `claude_router_relapses_total`.
- **Optional latency checkpoint (off by default).** When `routing.deescalation.latencyCheckpoint.enabled` is true, sustained Kimi slowness against the DeepSeek baseline can open a `latency_window` recovery checkpoint. It requires residency, a clean window, a mechanical recent tool phase (reads/test runs), a minimum time since the last checkpoint, and a cooldown after returning to Kimi. A byte-identical DeepSeek task stays on DeepSeek after a clean probe; only serious or confirmed execution failures, a hard capability, or an operator request bring it back. See `docs/routing-policy.md`.

### Changed

- `route_decision` logs `latencyPressure`, `kimiTps`, and `deepseekTps`. `request_complete` logs `genMs`, `tps`, `switchPrefillPenaltyMs`, and `probeFailureClass`. `deescalation_probe_outcome` adds `failureClass`, `availabilityFailures`, `relapseStreak`, and blocking evidence. Routing state adds `relapseStreak`, `latencyCooldown`, `availabilityFailures`, `lastProbeFailure`, and `taskIndex`.
- `routing.deescalation` accepts `relapseConfirmations`, `minFailureDenominator`, and a validated `latencyCheckpoint` block. `config/config.example.json`, the READMEs, and the routing/observability docs document the new keys.

### Documentation

- README.md and README.zh-CN.md now show the complete request and side-channel map: `config.json` plus SIGHUP reload, the DeepSeek recovery-probe path, health/version/metrics, optional telemetry persistence, all status-line inputs, the detached version refresh, and `auto-update-state.json`. Their component tables add health/http-utils/telemetry/usage/views and the control/version/verification scripts, and the request lifecycle covers session-scoped conversation keys and DeepSeek thinking placeholders.
- `docs/architecture.md` now lists every current endpoint with its authentication, describes the native/launchd/container process model and session-scoped `conversationKey`, and documents leading-marker overrides, DeepSeek thinking placeholders, status-line/update side channels, and probe/version/update failure behavior.

## [1.6.1] - 2026-11-26

### Fixed

- The status line no longer shows an idle timer. A freshly started terminal inherited the timestamp of the last untagged request in the log and could display `○ idle 28m` before it had done anything. Idle now renders as `○ idle`; an active request still shows its elapsed time.
- The activity strip keeps a fixed start column. Its label varies in width (`○ idle`, `● Kimi 12s`, `● DeepSeek 1m 05s`), so the strip used to shift horizontally and the narrow-terminal trim changed with it. The label is now padded to 18 columns, and the strip starts at the same position for every provider and elapsed time.
- A leading `[deepseek]` marker now always wins. The old rule tested Kimi phrases first and treated ordinary prose such as `使用 kimi` or `use kimi` as a force-Kimi command, so `[deepseek] 为什么有时会使用kimi？` routed to Kimi — including every background request that copied the conversation text. Prompt-level overrides are now only a leading bracketed marker (or a leading `force …`); ordinary mentions and quoted markers no longer switch providers.
- A new conversation starts on DeepSeek even when another conversation began with the same text. The conversation key now includes the terminal session tag; previously identical first messages shared one key and inherited each other's Kimi residency.
- Activity cells are sampled on a fixed 2-second grid instead of from the drifting render clock, so a block sitting on a request boundary no longer flips colour between refreshes.
- DeepSeek recovery probes no longer fail with HTTP 400 when an assistant turn has no thinking block. DeepSeek's thinking mode requires one on every assistant turn; plain-string turns were skipped entirely, and tool-only turns were only patched after a provider switch. Every DeepSeek request now guarantees a placeholder thinking block, so a clean de-escalation checkpoint can actually complete. A synthetic tool-use conversation that reproduced the 400 now returns 200.

### Changed

- `route_decision` now logs `requestedModel` (the client-facing name such as `auto` or `claude-sonnet-5`) next to the resolved provider model, so a false override can be attributed without logging prompts.

### Documentation

- README.md and README.zh-CN.md now name v1.6.1 as the current release instead of the stale `v2 (1.2.0)` label, and their architecture diagram shows the status line, version checker, auto-updater, and usage-probe side channels.
- CONTRIBUTING.md records the versioning rule: small changes increment only the third number, and the first two are the maintainer's decision.

## [1.6.0] - 2026-11-26

Consolidated release of the four capabilities that landed on `main` today. Routing policy is unchanged; this release makes them compose correctly and fixes the per-terminal status view.

### Added

- **Model activity strip in the native status line** (1.5.1): the model serving the current request, its elapsed time, an 80-second DeepSeek/Kimi sample in model colors, and the release segment.
- **Automatic updates** (1.4.0): a detached, verified updater with a backup, offline tests, health/preview checks, rollback, and status-line states.
- **Independent Kimi exit clocks** (1.5.0): recovery reviews now open on tool-call, request, or time windows instead of tool calls alone.
- **Session-scoped Usage totals** in the usage-probe mod: the `Session` rows keep the whole session's numbers across context compactions instead of showing only the latest turn.

### Fixed

- The status strip now really is per terminal. 1.5.1 shipped the per-session view but `src/handler.mjs` never wrote the tag, so every `route_decision` was untagged and every terminal showed the whole router. The handler now logs `session`, a 16-hex hash of the Claude Code session uuid (header `x-claude-code-session-id`, falling back to `metadata.user_id`'s `session_id`), read before the body is sanitized. Only the hash is logged — never the uuid or device id — and clients that send neither identifier still log `session: null` and render the global view.
- A restart no longer leaves phantom activity in the status strip. `readStatusState` filtered the log down to `route_decision` and `request_complete`, which dropped the `started` record that closes the previous process's unfinished requests. Those orphans looked active for ten minutes in every view. `started` is now ingested too.

## [1.5.1] - 2026-11-26

### Added

- **Activity strip in the native status line** (`src/status-line.mjs`). It renders the model serving the current request, its elapsed time, an 80-second sample of DeepSeek/Kimi traffic, and the router release segment. It reads `session_id` from the JSON Claude Code passes on stdin, so it shows one terminal's activity when the router logs session tags; older logs render the global view. `CLAUDE_ROUTER_CELLS` and `CLAUDE_ROUTER_CELL_MS` widen the window. `claude-router update` deploys it together with `src/activity.mjs` and `src/session.mjs`.
- `versionState()` in `src/version.mjs` now produces the release segment for both the activity strip and `scripts/version-status.mjs`, so the two helpers cannot drift. The strip also starts the same throttled `version-status.mjs --refresh` child when the cached release check is older than ten minutes.

## [1.5.0] - 2026-11-26

### Changed

- Mid-turn recovery reviews no longer depend on tool-call count alone. While a task is on Kimi, the clean-window review now runs after `windowToolCalls` (12, was 24) new tool calls, `windowRequests` (6) Kimi requests, or `windowMs` (5 minutes), whichever comes first. Replayed against the live log, 28 of 38 sticky runs would have had at least one checkpoint opportunity instead of 5, with 68 opportunities instead of 6.
- `maxBackoffRequests` is capped at 16 (was 32), halving the longest post-failure Kimi residency a failed probe can require.
- Exhausting `maxAttempts` now ends the backoff cycle rather than permanently stopping recovery: after `retryAfterExhaustedRequests` (16) Kimi requests, a clean checkpoint may start a new probe cycle. Set it to `0` to keep the previous stop-after-attempts behaviour.
- The recovery window size and mid-turn review interval share `windowToolCalls`; with 12, the clean-window judgement uses the most recent 12 tool calls instead of the most recent 24.

### Added

- `GET /v1/router/state` and `POST /v1/router/deescalate` (local bearer token), with `claude-router state` and `claude-router deescalate --conversation <key> | --all`: inspect in-memory residency and schedule a recovery checkpoint. A manual request still has to pass the clean-window and hard-capability gates.
- `route_decision` logs carry `deescalationCheckpoint` (`user`, `tool_window`, `request_window`, `idle_window`, `manual`), `kimiRequests`, and `requiredKimiRequests`; probe requests write a `deescalation_probe_outcome` line with `outcome`, `httpStatus`, `errorKind`, `attempts`, and `requiredKimiRequests`.
- `docs/versions/v4-to-v5.md`, `docs/versions/data/v4-v5.json`, and `docs/versions/replay-v5.mjs`: the v4→v5 report, its replay data, and the script that regenerates it from `router.log`.

Unchanged: escalation evidence, the default provider, explicit model selection, hard video capability, probe length (2), clean-window thresholds, and the 4-request minimum residency. See [docs/versions/v4-to-v5.md](docs/versions/v4-to-v5.md).

## [1.4.0] - 2026-11-26

### Added

- **Automatic updates.** `updates.auto` (default off) and `claude-router update --auto on|off` let the running router install a newer published release by itself. The install runs as a detached updater — clean `main` checkout, version agreement, offline tests, backup, restart, health/`/version`/preview verification, rollback on failure — so the launchd restart cannot interrupt verification. Output goes to `auto-update.log`, state to `auto-update-state.json`, and a failure backs off for an hour. `claude-router update --auto` prints the switch, the last attempt, and its error.
- **"update installed, restart to update" in the status line.** When the deployed `version.mjs` is newer than the running process (a `--restart none` install, or the moment before a service restart), the status line shows it in amber instead of claiming the old version is current.
- The status line names the automatic-update state when an upgrade exists: `· auto-update on`, `· auto-update running`, or `· auto-update failed`.

### Fixed

- The latest release no longer lags a published GitHub version. The router checks at most every 30 minutes instead of every six hours, and when the cached check is older than ten minutes the status line starts a throttled, detached refresh; several Claude Code windows share one GitHub read.
- A restarted router now writes its release into the cache immediately, even when the cached release check is still fresh, so the status line never shows the previous process's version.
- A failed or offline release check keeps the last known latest release and records the attempt instead of forgetting the release or retrying on every render. Cache writes are atomic and merge fields owned by other writers.

## [1.3.0] - 2026-11-26

### Fixed

- "Video input is Kimi-only" no longer comes from a text pattern. A video media block (`type: video` or `source.media_type: video/*`) is now the only hard Kimi-only capability, so a task that merely mentions video, `.mp4`, or "video understanding" no longer locks onto Kimi.
- Complex visual reasoning text is ordinary evidence instead of a hard lock, so a clean recovery window can probe back to DeepSeek. An image block on its own never hard-locks.
- Non-streaming auxiliary calls (requests that omit `stream` or set it to `false`) keep the default provider: benchmark text heuristics and semantic triage now apply only to interactive streaming requests. Two measured auxiliary channels had run 100% on Kimi (18.7M tokens) because their text matched those heuristics and the hard lock blocked every recovery probe. Explicit model selection and real video media still win.

### Added

- `route_decision` logs now carry `capabilityKinds`, `hardCapability`, and `media: {video, image}`.
- `docs/versions/v2-to-v3.md`, `docs/versions/data/v2-v3.json`, and `docs/versions/replay-v3.mjs`: the v2→v3 report, its measurements, and the script that regenerates them from `router.log`. Two new figures cover Kimi share and per-channel token totals.
- Four regression tests for media-based capability detection and the interactive scope of text heuristics (80 tests total).

On the measured 2026-11-25 session window (772 requests, 69.5M tokens), Kimi's share moves from 61.3% to 21.2% of requests (52.4% → 25.5% of tokens); interactive channels are unchanged. See [docs/versions/v2-to-v3.md](docs/versions/v2-to-v3.md).

## [1.2.0] - 2026-11-25

### Fixed

- Read-only command shapes no longer count toward the cumulative mutating-call escalation rule: `echo`/`printf` chains, read-only CLI queries (`kaggle … status|list|files|leaderboard|submissions`, `pip list|show`), and inline Python with no write operation. Real writes, script files, and any write marker still count.
- A task that escalated to Kimi can now recover inside a single long turn. The same 24-tool-call recovery window is evaluated every 24 new tool calls, in addition to new user messages; backoff, probe length, hard-capability locks, and relapse behavior are unchanged.

### Added

- `route_decision` logs now carry `conversationKey`, `taskKey`, and `deescalationOutcome`, so a routing decision can be attributed to a session and a de-escalation attempt.
- `GET /version` reports the running release, the latest published release, and update availability; `/health` also carries `release`. The router checks its own GitHub releases at startup and at most every six hours (falling back to the `package.json` version on `main` through the GitHub contents API, then tags), caches the answer, and stays silent when offline.
- `scripts/version-status.mjs` shows `router v<current> · latest v<published>` in Claude Code's native status line and highlights the line when an update is available; `claude-router version` prints the same state outside Claude Code. The status line helper reads only the local cache file.
- `claude-router update` (`scripts/router-update.mjs`) updates a service install from GitHub in one step: pull `main`, verify the commit and release, run the offline tests, deploy with a backup, restart, and verify health, `/version`, and a routing preview; roll back on failure.
- `VERSIONS.md` and `docs/versions/`: per-version reports with reproducible measurements and generated figures.
- Five regression tests for command classification and mid-turn recovery, plus one for the log fields.

### Changed

- One existing de-escalation test now probes mid-turn instead of waiting for the next user message.

On the measured 63-request task, Kimi's share moves from 82.5% to 42.9% of requests (86.5% → 49.2% of tokens). See [docs/versions/v1-to-v2.md](docs/versions/v1-to-v2.md).

## [1.1.0] - 2026-11-25

### Added

- Liveness, readiness, and authenticated passive deep-health endpoints.
- Real JSON/SSE token-usage capture, request metrics, Prometheus export, and optional pseudonymous JSONL persistence with retention and rotation.
- Terminal usage-probe mod that places per-model token/time ratios above the native turn-duration footer, plus `/router-usage` details.
- Bounded Kimi residency with clean-window DeepSeek probes, hard-capability locks, relapse detection, and capped exponential backoff.
- Regression and integration tests for health, telemetry, usage formatting, and de-escalation transitions.

### Changed

- Same-task Kimi stickiness is limited to tool-loop stability by default; it is no longer a permanent task-lifetime pin unless de-escalation is explicitly disabled.

## [1.0.0] - 2026-11-24

### Added

- Local Anthropic-compatible proxy for Claude Code.
- DeepSeek default routing and evidence-based Kimi escalation.
- Progress-aware escalation and bounded semantic triage with safe fallback.
- Sticky provider selection and cross-provider thinking-block sanitization.
- Streaming and non-streaming forwarding for Messages and token-count endpoints.
- Dry-run-by-default installer, managed settings merge, timestamped backups, automatic rollback, and manifest-based uninstall.
- Hardened Docker Compose deployment with loopback-only networking and read-only configuration.
- Cross-platform Node.js CLI, doctor, status, configuration, logs, and verification commands.
- Offline test suite, isolated container tests, and opt-in real-provider verification.
- English and Simplified Chinese documentation.

### Scope

- Supports DeepSeek and Kimi only.
