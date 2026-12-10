# Assessment layer (world model + calibrated confidence)

The assessment layer is an optional, fail-open addition to the de-escalation state machine. It implements the architecture discussed in the design conversation:

- **World model / transition model**: `P(relapse within H requests | state, recent evidence)` and `P(probe succeeds | state)`. These are environment models, not a policy; the finite state machine stays the safety layer.
- **Confidence / self-assessment**: each prediction carries an interval from the coefficient covariance, a calibration map, and an out-of-distribution score. The initial-routing head can be combined with semantic triage and a small task-level entropy probe.
- **Policy**: converts calibrated probabilities into a *proposal*. In advisory modes it may only raise a clean-checkpoint requirement, block a probe, or choose the initial route. It can never skip a probe, reset `attempts`, or force a transition.

If the model is absent, corrupt, or the feature schema does not match, `assess()` returns `available: false` and the router behaves exactly as before. `enabled: false` (the default) and `mode: 'shadow'` never change routing.

## Configuration

Add to `config.json`:

```json
{
  "routing": {
    "assessment": {
      "enabled": true,
      "mode": "shadow",
      "modelPath": "~/.claude/model-router/models/transition-model.json",
      "horizonRequests": 20,
      "minConfidence": 0.5,
      "minSuccessProbability": 0.8,
      "relapseRisk": 0.3,
      "riskStep": 0.1,
      "maxExtraCleanCheckpoints": 2,
      "probeSuccess": 0.85,
      "cost": {
        "deepseekPerRequest": 1,
        "kimiPerRequest": 4.2,
        "failureCost": 12,
        "switchCost": 1.5
      }
    }
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Master switch. `false` or `mode: "off"` short-circuits the layer. |
| `mode` | `shadow` | `off`, `shadow`, `advisory_raise`, `advisory_two_sided`. |
| `modelPath` | `null` | JSON artifact. Re-read when its mtime changes; bad files fail open. |
| `horizonRequests` | `20` | Horizon the transition label was trained on. |
| `minConfidence` | `0.5` | Below this, no proposal is used. |
| `relapseRisk` | `0.3` | UCB of relapse risk that triggers one extra clean checkpoint. |
| `riskStep` | `0.1` | Risk increment per additional checkpoint, capped by `maxExtraCleanCheckpoints`. |
| `probeSuccess` | `0.85` | If a probe-success head exists, probes below this are delayed. |
| `minSuccessProbability` | `0.8` | Initial-route head must be at least this confident (LCB) to choose a provider. |
| `cost` | see example | Relative request costs used by the initial-route head only. |

`routing.deescalation.longTaskRequests` (default `0`, disabled) is an independent opt-in rule: after that many requests in a task, two clean checkpoints are required instead of one.

## Training and evaluation

All training code is dependency-free JavaScript in `bench/`; the runtime never imports it.

```sh
# 1. Label clean checkpoints and probe starts from telemetry.
node bench/transitions.mjs ~/.claude/model-router/telemetry bench/out/transitions.json 20

# 2. Fit the transition head (grouped CV, Platt calibration, covariance).
node bench/train-assessment.mjs bench/out/transitions.json bench/out/transition-model.json 2

# 3. Report held-out metrics, risk tertiles and a decision curve.
node bench/eval-assessment.mjs bench/out/transitions.json bench/out/transition-model.json bench/out/report.md

# 4. Check whether task length is event distribution or per-checkpoint hazard.
node bench/task-length.mjs ~/.claude/model-router/telemetry bench/out/task-length.md
```

The dataset contains no task text: only a pseudonymous task id and numeric features from `src/features.mjs`. Telemetry v2 adds `episode_id`, `step`, and the `assessment` summary so the model can later be scored against its own decisions.

## Measured result (2026-12-10, local telemetry)

- 23,378 main requests, 10,889 task keys.
- 110 clean checkpoints, 22 relapses within 20 requests (20.0%).
- 45 probes, 42 successes (93.3%).
- Out-of-fold, grouped by task: **AUC 0.522**, Brier 0.159, log loss 0.495, ECE 0.038. The base-rate Brier is 0.160.
- Risk tertiles (mean predicted / observed): 0.16/0.14, 0.20/0.31, 0.24/0.16 — no ordering.
- Decision curve: every threshold that skips a probe has negative expected value under the stated cost model.
- Task length: at a clean checkpoint, relapsed tasks do not separate by elapsed request count (>=100 requests: 2/17; 50–99: 7/28; 20–49: 12/54). Long tasks hold most relapse *events* because they have many more checkpoints, not because each checkpoint is riskier.

**Conclusion:** the learned transition model is not good enough to enable advisory modes on this data. The architecture is in place and shadow-logging is safe to run, but the model is a calibration-only improvement (it shrinks towards the base rate) rather than a useful predictor. The blockers are features and labels, not model capacity: task-level tool statistics are not persisted, positive events are few, and `task_key` is not stable across a long conversation.

### Next steps

1. Keep `enabled: false` or `mode: "shadow"` until AUC and calibration improve on held-out tasks.
2. Persist task-level recovery statistics and a stable episode id; `episode_id` currently uses the conversation key plus the task index and can split one long task.
3. Collect enough checkpoints (target: hundreds, tens of positive events) before retraining; grouped CV on 22 positives is noisy.
4. If a later model reaches AUC >= 0.65 with ECE <= 0.05 on held-out tasks, test `advisory_raise` first (it can only delay probes), then consider `advisory_two_sided` for initial routing.

## Files

- `src/features.mjs` — versioned feature extraction.
- `src/calibration.mjs` — Platt / isotonic calibration.
- `src/model-registry.mjs` — artifact loading, validation, mtime reload.
- `src/assessment.mjs` — synchronous prediction and confidence.
- `src/policy.mjs` — proposal rules.
- `src/entropy.mjs` — Jaccard semantic entropy for the confidence probe.
- `src/confidence.mjs` — optional multi-sample task confidence probe.
- `bench/` — offline dataset builder, trainer, evaluator.
