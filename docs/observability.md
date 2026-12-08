# Health, Metrics, and Usage Probe

## Health model

The router separates process liveness, configuration readiness, and detailed diagnostics. None of the health endpoints makes an active provider request or spends provider tokens.

| Endpoint | Authentication | Purpose | Failure status |
| --- | --- | --- | --- |
| `GET /health/live` | None | Process is running; includes version and uptime | Always 200 once the HTTP server is available |
| `GET /health/ready` | None | Configuration loaded and at least one provider has a key | 503 when no provider is configured |
| `GET /health/deep` | Local bearer token | Provider configuration, latest upstream result, routing revision, telemetry/persistence health | Reports `not_ready` when configuration is incomplete |
| `GET /health` | None | Legacy health summary | Kept for compatibility |

`ready` means both providers are configured; `degraded` means at least one is configured and another is missing. These checks do not claim that provider DNS, credentials, quotas, or networks are currently healthy. Latest upstream outcomes provide passive evidence without adding cost.

Examples:

```bash
curl http://127.0.0.1:17861/health/live
curl http://127.0.0.1:17861/health/ready
curl -H "Authorization: Bearer $CLAUDE_ROUTER_LOCAL_TOKEN" \
  http://127.0.0.1:17861/health/deep
```

Keep detailed endpoints on the loopback interface. They expose operational metadata and must not be published to a shared network.

## Request telemetry and Prometheus

Telemetry is enabled in memory by default. It records:

- request count, outcome, duration, upstream time to first byte, and response bytes;
- actual reported input, output, cache-read, and cache-creation tokens;
- generation speed (`genMs`, `tps`), and the TTFB penalty when a request switches providers;
- route provider/source, provider switches, escalations, relapses, and de-escalation outcomes (including the probe failure class);
- semantic-triage usage separately from main requests;
- persistence write/drop/error counts.

No response text, prompt text, file content, provider API key, local bearer token, or authorization header is recorded. Conversation/task identifiers are HMAC pseudonyms in persisted JSONL, using a private random salt. Metric labels are bounded and contain no task text.

| Endpoint | Authentication | Format |
| --- | --- | --- |
| `GET /metrics` | Local bearer token | Prometheus text exposition |
| `GET /metrics/json` | Local bearer token | JSON snapshot for local tooling |

Important metric families:

- `claude_router_requests_total{provider,model,purpose,outcome}`
- `claude_router_request_duration_seconds`
- `claude_router_upstream_ttfb_seconds`
- `claude_router_tokens_total{provider,model,type}`
- `claude_router_route_decisions_total{provider,source,purpose}`
- `claude_router_provider_switches_total{from_provider,to_provider,source}`
- `claude_router_escalations_total{from_provider,to_provider,source}`
- `claude_router_deescalation_total{outcome}`
- `claude_router_checkpoints_total{kind,outcome}` (`kind` is the checkpoint clock; `outcome` is the pre-request transition)
- `claude_router_checkpoint_evaluations_total{kind,result}` (`result` is `clean` or `blocked`)
- `claude_router_probation_total{outcome}` (`probation`, `probation_ready`, `probation_passed`, `probation_pending`, `probation_relapsed`, `probation_request_failed`)
- `claude_router_probe_failures_total{failure_class}` (`unavailable` or `invalid_request`)
- `claude_router_relapses_total{outcome}`
- `claude_router_output_tokens_per_second{provider,model,purpose}`
- `claude_router_switch_prefill_penalty_seconds{provider,model}`
- `claude_router_telemetry_dropped_records_total`

In-memory counters reset on restart. The usage tap reads provider-reported usage from JSON or SSE while forwarding every response byte unchanged.

### Route decision log fields

Each routed request writes one `route_decision` JSON line to `router.log`:

| Field | Meaning |
| --- | --- |
| `provider`, `model`, `source`, `reason` | Chosen upstream and why |
| `requestedModel` | The client-facing model name before the provider model replaces it (`auto`, a router alias, or a Claude model id); diagnostic only, never a prompt |
| `purpose` | `main` or `count_tokens` |
| `stream` | Whether the client asked for a streaming response |
| `interactive` | Whether the request is eligible for stage inference; non-interactive auxiliary calls remain `unknown` |
| `stats` | Tool-history counters behind progress escalation |
| `stage`, `stageConfidence`, `stageReasons`, `stageSignals` | Inferred work stage, its confidence, the human-readable reasons, and the bounded counts (tools, reads, mutations, verifications, failures) behind it; no task text |
| `threeModelTarget`, `threeModelWouldSwitch`, `threeModelSwitched`, `threeModelShadow`, `threeModelReview`, `threeModelTransition` | Desired and applied model, shadow state, review trigger, and whether the request stayed or switched |
| `stageChanged`, `stalled`, `stallStreak` | Whether stage evidence changed, whether a repeated blocker was confirmed, and the consecutive blocker count |
| `conversationKey`, `taskKey` | Pseudonymous session/task identifiers for replay and correlation |
| `session` | A 16-hex hash of the Claude Code session uuid, taken from the `x-claude-code-session-id` header or `metadata.user_id`. `null` when the client sends neither. The uuid and device id are never logged; the status line uses this to show one terminal's activity |
| `capabilityKinds`, `hardCapability`, `media` | Which benchmark/capability rules fired, whether any of them blocks de-escalation, and which media block kinds were actually present (`video`, `image`) |
| `deescalationOutcome` | Probe, relapse, relapse-pending, blocked-window, stabilizing-window (`recovery_stabilizing`), probation, or capability-block outcome for this request |
| `deescalationCheckpoint` | Which checkpoint opened this review: `user`, `tool_window`, `request_window`, `idle_window`, `latency_window` (only when enabled), `manual`, or `null` |
| `deescalationEntryClean`, `deescalationBlockers`, `deescalationHealth` | Whether the recent window passed the strict entry gate, the exact blockers if it did not, and the `clean`/`serious`/`soft` evaluation used during probes and probation |
| `deescalationChronic`, `deescalationCleanStreak`, `deescalationRequiredCleanCheckpoints` | Whether the task is chronic, its current consecutive clean-checkpoint streak, and how many it needs before the next probe |
| `kimiRequests`, `requiredKimiRequests` | Kimi requests served in the current residency, and the residency still required before a probe |
| `attempts`, `probeSuccesses`, `relapseStreak`, `availabilityFailures` | Recovery-attempt budget, successful probe count, soft-failure confirmation streak, and consecutive availability failures |
| `probation`, `probationClean`, `probationReady` | Whether the task is in post-probe probation, how many consecutive clean requests it has, and whether the current request can close probation if it succeeds |
| `latencyPressure`, `kimiTps`, `deepseekTps` | Whether the optional latency clock is currently under pressure, and the smoothed provider tokens/second baselines |

In two-model mode, each failed or successful DeepSeek probe and each probation request writes a `deescalation_probe_outcome` line with `outcome`, `httpStatus`, `errorKind`, `failureClass`, `attempts`, `probeSuccesses`, `requiredKimiRequests`, `availabilityFailures`, `relapseStreak`, `probation`, `probationClean`, `requiredProbationRequests`, `entryClean`, `health`, and any blocking evidence, so probe and probation failures are attributable without recording response bodies. In three-model mode, non-success outcomes and state transitions write `provider_observation` with `mode: "three_model"`; successful requests are not duplicated because `request_complete` already carries them.

Each completed request writes a `request_complete` line with `time`, `genMs` (duration minus TTFB), `tps` (output tokens per generation second), `switchPrefillPenaltyMs` (TTFB above the target provider's own baseline after a switch), `retryAfterMs` and `upstreamRequestId` when supplied by the provider, and `probeFailureClass` when a probe failed. These are the inputs used by the optional latency checkpoint and remain numeric metadata only.

### Routing-state control endpoints

| Endpoint | Authentication | Purpose |
| --- | --- | --- |
| `GET /v1/router/state` | Local bearer token | In-memory residency/probe state per `(conversationKey, taskKey)` task (no task text) |
| `POST /v1/router/deescalate` | Local bearer token | Schedule a recovery checkpoint (`conversationKey`, or `all: true`) |

Both require the local bearer token and are intended for the loopback/private interface only; they are not part of the Anthropic-compatible API surface.

Prompts, file contents, and API keys are never logged. `media` is a boolean pair, not a media payload, so the log answers "did this request really contain video" without storing it.

### Optional JSONL persistence

Manual Node deployments can set:

```json
{
  "telemetry": {
    "persist": true,
    "directory": "/absolute/private/telemetry-directory",
    "retentionDays": 30,
    "maxFileBytes": 33554432
  }
}
```

`CLAUDE_ROUTER_TELEMETRY_DIR` overrides the directory and enables persistence. Set `CLAUDE_ROUTER_TELEMETRY=0` to disable telemetry collection. The supplied Compose deployment sets `CLAUDE_ROUTER_TELEMETRY_DIR=/telemetry`, so it persists to the `router-telemetry` named volume by default.

Files are named `requests-YYYY-MM-DD[-n].jsonl`, created with owner-only permissions on POSIX (Windows uses the private data directory's ACL), rotated at `maxFileBytes`, and cleaned by age according to `retentionDays`. Rotation limits each file, not the total daily volume. A bounded write buffer drops records rather than blocking request traffic; drops and write errors are visible in telemetry. If the salt or directory cannot be initialized, persistence is disabled instead of crashing the router.

## Version and update visibility

`GET /version` answers without authentication and without waiting on the network:

```json
{
  "current": "1.6.3",
  "latest": "v1.6.3",
  "status": "current",
  "updateAvailable": false,
  "checkedAt": "2026-11-26T13:50:00.000Z",
  "repository": "dragonxia-ctrl/claude-model-router",
  "autoUpdate": false
}
```

`status` is `current` when the running release matches the latest release, `available` when a newer release exists, `ahead` when the running build is newer than anything published, and `unknown` when no release information has been fetched yet. `GET /health` also carries the running release as `release`.

The router checks the public GitHub `releases/latest` endpoint of its own repository (falling back to the `package.json` version on `main` through the GitHub contents API, then its tag list) at startup and at most once every 30 minutes, caches the result in `version-cache.json` next to `config.json` (override with `CLAUDE_ROUTER_VERSION_CACHE`), and serves the cached answer to `/version`. A failed or unreachable lookup is silent and keeps the last known release: the endpoint still reports `status: "unknown"` only when nothing has ever been fetched, and a failed attempt is recorded so an offline machine does not retry in a loop. The cache is written atomically by three writers (the router, the status line refresher, and the updater), and each write merges rather than replacing the fields it does not own. No prompts, tool history, keys, or local identifiers are sent — the update check is a single unauthenticated GitHub read, exactly like an application checking its own release feed. `claude-router version` prints the same state outside Claude Code.

### Automatic updates

`updates.auto` (default `false`) lets the running router install a newer published release by itself. `claude-router update --auto on|off` changes the switch; the bare command prints the switch and the last attempt. When it is on, a periodic tick reuses the cached release check and starts `router-update.mjs --auto-install` as a detached process, so the launchd restart cannot kill the verifier. It records state in `auto-update-state.json` (`running`, `ok`, or `failed`), appends the updater's output to `auto-update.log`, and backs off for an hour after a failure. A live run is not started twice, and a release that is already deployed but awaits a restart is not deployed again. The update itself is the same verified path as a manual `claude-router update`: clean `main` checkout, matching `package.json` and `src/version.mjs`, offline tests, backup, restart, health/`/version`/preview verification, and rollback on failure. The source can be set with `updates.source`; Docker installs are not updated automatically.

### Status line inside Claude Code

`scripts/version-status.mjs` formats that cache for Claude Code's native status line, which is where Claude Code itself shows its version and upgrade notices:

```json
"statusLine": {
  "type": "command",
  "command": "node \"$HOME/.claude/model-router/version-status.mjs\""
}
```

It prints `router v1.6.3 · latest v1.6.3` dimmed, `router v1.6.3 · v1.6.4 available` in amber when an upgrade exists, and `router v1.6.3 · update installed, restart to update` in amber when the deployed `version.mjs` is newer than the running process. With automatic updates on, an upgrade notice ends with `· auto-update on`, `· auto-update running`, or `· auto-update failed`. It prints nothing when the router has never written a version cache.

The render reads only local files, so it is safe on every status line refresh. When the cached check is older than ten minutes, it starts a detached `--refresh` child that performs one GitHub lookup and updates the cache; a stamp file limits the whole machine to one attempt every two minutes, so several Claude Code windows share a single refresh. The child is silent on failure. Mods such as the usage probe run in a sandbox without `fetch`, `process`, or filesystem access, which is why version visibility uses the status line rather than the turn footer.

## Terminal usage probe

`mods/usage-probe` is a Claude Code terminal mod. It renders real per-model token consumption and model-request time immediately above the native `TurnDuration` footer (for example, `Churned for 22s · done ...`). It also provides `/router-usage` for a detailed breakdown.

```text
Usage · DeepSeek 0 tok   · 0% tok   · 0.0s  · 0% time
        MiniMax  0 tok   · 0% tok   · 0.0s  · 0% time
        Kimi     500 tok · 100% tok · 2.1s  · 100% time
Session · DeepSeek 6.5k tok · 93% tok · 18.4s · 71% time
          MiniMax  0 tok    · 0% tok  · 0.0s  · 0% time
          Kimi     500 tok  · 7% tok  · 7.4s  · 29% time
Churned for 22s · done Tuesday 22:53
```

The `Usage` rows are the last completed turn alone; the `Session` rows, shown from the second completed turn on, sum the same figures over every turn of the session. A context compaction or a continuation starts a new turn, so the turn rows then cover only the latest segment while the session rows keep the earlier ones. `/router-usage` prints both breakdowns. A cleared or resumed session, or reloading the mod mid-session, starts the totals over.

The displayed token total is the sum of input, output, cache-read, and cache-creation tokens. It is an accounted token-volume ratio, **not a price or billed-cost ratio**. Model time is measured around each `turn.step`; turn wall time also includes tools and other non-model work. All three router models are shown, including an explicit zero for an unused model. Missing usage is labeled `usage unavailable`/`partial usage`, and interrupted turns are labeled partial rather than silently treated as complete. Subagent traffic is excluded from the main-conversation summary.

The footer integration is terminal-only; desktop and IDE surfaces do not use the terminal `TurnDuration` renderer. Plugin tests verify component ordering, but rendering can remain version-dependent across Claude Code releases.

Install it from the repository marketplace, then restart Claude Code:

```text
/plugin marketplace add dragonxia-ctrl/claude-model-router
/plugin install usage-probe@claude-model-router
```

Development and validation:

```bash
claude plugin validate mods/usage-probe
claude plugin test mods/usage-probe
claude --plugin-dir "$PWD/mods/usage-probe"
```

The mod observes usage already returned to Claude Code. It does not need provider keys, does not call the router management endpoints, and does not persist prompts or responses.
