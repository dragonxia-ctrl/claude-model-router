# MiniMax M4 ↔ Kimi routing variant

A variant of v1.6.3 for two providers: MiniMax-M4 by default, kimi-k3.1-pro only
when it is clearly the better choice. The state machine is unchanged; roles,
evidence and provider quirks are configuration.

Status: experimental variant, kept as a parallel design in
`variants/minimax-m4-kimi/`. It is not part of the release line, and the root
design (DeepSeek default, Kimi escalation) is unchanged.

## Running it

```bash
cd variants/minimax-m4-kimi
npm test                                   # offline suite
cp config/config.m4-kimi.example.json /path/to/data/config.json   # then fill in keys and token
CLAUDE_ROUTER_CONFIG=/path/to/data/config.json npm start
node scripts/verify-live.mjs --yes         # spends real tokens on both providers
```

Docker works from the same directory: `CLAUDE_ROUTER_DATA_DIR=/path/to/data docker compose up --build`.

## Why the escalation rules changed

Measured on 2026-12-08 with the same requests against both endpoints:

| | MiniMax-M4 | kimi-k3.1-pro |
|---|---|---|
| Time to first token | 0.9–1.2 s | 2.7–2.8 s |
| Output speed | 55–61 tok/s | 31–33 tok/s |
| Price in / out / cache read (USD per MTok) | 0.80 / 3.10 / 0.05 | 2.00 / 10.00 / 0.20 |
| Cache write | not billed | 2.00 (5 min), 4.00 (1 h) |
| Context / max output | 1,000,000 / 262,144 | 1,048,576 / 1,048,576 |
| Image input | answered in 2.8 s | 37 s, no answer within 60 tokens |
| Video input | described correctly in 8.3 s | described correctly in 11.9 s |
| `thinking: { type: 'disabled' }` | HTTP 400 | accepted |
| `tool_choice: { type: 'tool' }` with thinking on | accepted | HTTP 400 |

Published benchmarks show no same-harness category where Kimi leads by a large
margin. Where both were run on the same harness M4 is ahead on most (SWE-SWEEP
3.9 vs 2.9, Frontier SWE-v2 38.8 vs 34.4, Code++ 50.3 vs 46.5, FrontierCS 46.6
vs 32.0, Vals Tax Agent 44.5 vs 24.9, RSI-Infra 22.5 vs 10.0); Kimi leads GDPx
by 1.0 point and PMPP_Hard by 1.4. The one large-looking gap, Terminal-Bench
68.2 vs 56.6, compares different harnesses. The AA Intelligence Index is 47 for
both. Several of these figures are vendor-run.

So the a-priori categories of v1.6.3 (deep research, frontier math, complex
visual reasoning, long-horizon terminal work) are switched off, and the video
hard rule is gone: both models accept video.

## Roles

Decisions and state phases use role ids; `routing.roles` maps them to providers.

```json
"routing": { "roles": { "default": "minimax", "escalation": "kimi", "auxiliary": "minimax-flash" } }
```

A config without `routing.roles` keeps the v1.6.3 behaviour (DeepSeek default,
Kimi escalation).

`auxiliary` serves side queries: non-streaming requests without tools, which is
the shape of Claude Code's auto-mode safety classifier, titles and summaries.
A non-streaming request that carries tools is a real agent turn from another
client and routes normally. A side query the default provider cannot serve
(for example more output tokens than its limit) escalates instead.

## When a request escalates

1. **Hard capability.** `max_tokens` above the default provider's `maxOutput`,
   or media the default provider declares it cannot accept. Never de-escalated.
2. **Failure evidence** on the default provider, cumulative for the task:

   | evidence | v1.6.3 | here |
   |---|---|---|
   | failed verification cycles after edits | 2 | 3 |
   | repeated error signatures | 2 | 3 |
   | consecutive tool failures | 3 | 4 |
   | same mutating call repeated | 3 | 3 |
   | mutating calls ≥ 20 | escalates | off |

   Above `contextScaleTokens` (default 100,000 estimated tokens) every threshold
   is multiplied by `contextScale` (default 2): switching rewrites the whole
   context into the escalation provider's cache, which Kimi bills at
   $2.00/MTok while M4 reads its own cache at $0.05/MTok.
3. **Verified categories.** A text category escalates only when its config entry
   is `enabled`, its two scores are marked `sameHarness`, and the escalation
   provider leads by at least `minCategoryMargin` (default 10). No category
   qualifies today. Semantic triage makes no call when no category is verified.

Explicit selection still wins: a leading `[kimi]`, `[minimax]`,
`[minimax-flash]` or `强制 <name>` marker, or a client model id that names a
provider.

## State machine

Identical to v1.6.3 with the phases renamed: `default`, `escalation`, `probe`.
Sticky escalation, the four checkpoint clocks (new user, tool window, request
window, idle window, plus the optional latency window), probes, probation,
exponential backoff and the chronic-task rule are unchanged.

One addition: `noBenefitRequests` (default 12). If the escalation provider has
served the task for that many requests and the recent window is still failing,
the task returns to the default provider and is marked `noBenefit`; the same
evidence does not escalate it again. A hard capability still does. Set it to 0
to disable.

Side queries and `count_tokens` do not read or advance the state.

## Provider quirks

Declared per provider in `providers.<name>.quirks`; the engine hard-codes no
vendor.

- `rejectThinkingDisabled` (M4, M3.1-Flash): `thinking: { type: 'disabled' }` is
  removed and `output_config.effort` defaults to `low`. This is what lets the
  auto-mode classifier reach MiniMax at all: the CLI sends that parameter on
  side queries and the endpoint answers 400 to it.
- `toolChoiceToolIncompatibleWithThinking` (Kimi): a forced named tool turns
  thinking off for that request.
- `requiresThinkingPlaceholder` (DeepSeek): kept for anyone who configures
  DeepSeek as a provider.

Thinking blocks are dropped on a provider switch, as before. Neither M4 nor
Kimi needs a placeholder, and both accept a foreign signature.

## Cost and limits

- M4: 200 RPM / 10M TPM, no tier gating. Kimi's lowest tier is 3 RPM / 500k
  TPM; the account used here served four concurrent requests, with the fourth
  queued to 11 s.
- One escalation of a 200k-token conversation costs about $0.40 in Kimi cache
  writes that M4 would not have charged.

## Files changed against v1.6.3

`src/roles.mjs` (new), `classifier`, `progress`, `task-text`, `decision-engine`,
`deescalation`, `sanitize`, `semantic`, `latency`, `handler`, `views`,
`activity`, `status-line`, `upstream`, `config-store`; `scripts/lib/install-core`,
`scripts/lib/doctor`, `scripts/router-control`, `scripts/verify-live`,
`bin/claude-router`; `config/config.m4-kimi.example.json` (new).

Renamed in state, logs and telemetry: `kimiRequests` → `escalationRequests`,
`requiredKimiRequests` → `requiredEscalationRequests`, `kimiTps`/`deepseekTps` →
`escalationTps`/`defaultTps`. Route decisions now also log `role` and
`contextTokens`. The config key `minKimiRequests` and the block `routing.limits`
are still accepted.

## Verification

- 190 offline tests pass, including new coverage for the category gate, hard
  capability, side queries, quirks, the no-benefit exit and role mapping.
- Live on port 17862 with real keys: 14 checks pass (`scripts/verify-live.mjs`),
  covering both providers, the auxiliary model with thinking disabled, tool
  round-trips on both, hard-capability escalation and the switch back with a
  sanitized context.
- Live failure evidence: three failed verification cycles escalate to Kimi, two
  do not, a new task in the same conversation returns to M4, and three failures
  inside a 400k-character context stay on M4.

## Not verified

- Whether auto mode stops prompting through the router. The headless CLI never
  calls the classifier, so this needs an interactive session.
- Long-context behaviour beyond the estimate: no request near 1M tokens was
  sent.
- Escalation quality. Nothing here shows Kimi fixes a task M4 cannot; the
  no-benefit exit exists because that is the expected outcome.
