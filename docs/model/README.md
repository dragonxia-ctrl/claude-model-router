# Routing-model figures

These figures accompany the **Routing model** sections in [`README.md`](../../README.md) and [`README.zh-CN.md`](../../README.zh-CN.md). They describe the proposed v7 checkpoint-evidence design, not a claim that every design rule is implemented by v2.0.0. See [Routing policy](../routing-policy.md#three-model-stage-routing-opt-in) for current production behavior.

## Regenerate

```bash
node docs/model/render-figures.mjs
```

The generator uses only Node.js built-ins and writes static SVG files into `assets/`.

## Figures

| File | Quantity shown |
| --- | --- |
| `assets/cost-components.svg` | Cache-miss, cache-read, cache-write, and output components of one request |
| `assets/break-even.svg` | Cumulative cost of keeping a warm model versus switching to a warm or cold model |
| `assets/switch-penalty.svg` | One-off cache-rebuild cost as context grows |
| `assets/power.svg` | Power and required sample size of the paired binary acceptance test |

## Assumptions

| Assumption | Value |
| --- | --- |
| Price snapshot | 2026-12-08 public list prices |
| Context / output in cost examples | 100,000 / 2,000 tokens |
| DeepSeek price tier | Off-peak |
| Cost hysteresis | USD 0.001 |
| Break-even context growth | Zero; subsequent cache reuse is assumed |
| Paired-test discordance / target power | 0.30 / 0.80 |
| Power-curve acceptance margin | $\delta_h=0$ |

Prices are configuration, not permanent facts. Override them with `providers.<name>.pricing` when a deployment's contract differs. The statistical curves are a normal approximation; they do not establish a real quality difference between providers.
