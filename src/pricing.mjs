/**
 * Public list prices in USD per million tokens, captured 2026-12-08.
 *
 * Prices are configuration, not truth: they change, and a deployment can
 * override them with `providers.<name>.pricing`. The router uses them only for
 * budget accounting and for the switch-cost gate; neither decision depends on
 * a provider's advertised quality.
 */
export const PRICE_VERSION = '2026-12-08';

export const DEFAULT_PRICING = Object.freeze({
  deepseek: Object.freeze({
    // Peak: weekdays 01:00-04:00 and 06:00-10:00 UTC. Off-peak is half.
    inputMissPeak: 0.30,
    inputMissOffPeak: 0.15,
    cacheReadPeak: 0.006,
    cacheReadOffPeak: 0.003,
    outputPeak: 1.20,
    outputOffPeak: 0.60,
    cacheWrite: 0,
  }),
  minimax: Object.freeze({
    inputMiss: 0.80,
    cacheRead: 0.05,
    output: 3.10,
    // MiniMax caching is automatic and has no separate write fee.
    cacheWrite: 0,
  }),
  kimi: Object.freeze({
    inputMiss: 2.00,
    cacheRead: 0.20,
    output: 10.00,
    // 5-minute cache is the default. The 1-hour tier costs $4.00/MTok write.
    cacheWrite: 2.00,
    cacheWrite1h: 4.00,
  }),
});

function finite(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

export function pricingFor(providerName, config = {}) {
  const base = DEFAULT_PRICING[providerName];
  const override = config.providers?.[providerName]?.pricing || {};
  const merged = { ...(base || DEFAULT_PRICING.deepseek), ...override };
  for (const [key, value] of Object.entries(merged)) {
    merged[key] = finite(value, finite((base || {})[key], 0));
  }
  return merged;
}

/** DeepSeek discounts weekdays outside 01:00-04:00 and 06:00-10:00 UTC. */
export function isDeepSeekPeak(at = Date.now()) {
  const date = at instanceof Date ? at : new Date(at);
  const day = date.getUTCDay();
  if (day === 0 || day === 6) return false;
  const hour = date.getUTCHours();
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
}

export function priceBook(providerName, config = {}, at = Date.now()) {
  const table = pricingFor(providerName, config);
  if (providerName !== 'deepseek') return table;
  const peak = isDeepSeekPeak(at);
  return {
    ...table,
    inputMiss: peak ? table.inputMissPeak : table.inputMissOffPeak,
    cacheRead: peak ? table.cacheReadPeak : table.cacheReadOffPeak,
    output: peak ? table.outputPeak : table.outputOffPeak,
    peak,
  };
}

function roundUsd(value) {
  return Math.round(value * 1e6) / 1e6;
}

/**
 * Cost of one completed request from normalized Anthropic usage fields.
 * `input_tokens` excludes cache reads and cache writes, so it is the
 * cache-miss portion for all three providers.
 */
export function costOfUsage(providerName, usage, { config = {}, at = Date.now(), ttl = '5m' } = {}) {
  const price = priceBook(providerName, config, at);
  const inputMiss = finite(usage?.input_tokens, 0);
  const cacheRead = finite(usage?.cache_read_input_tokens, 0);
  const cacheCreation = finite(usage?.cache_creation_input_tokens, 0);
  const output = finite(usage?.output_tokens, 0);
  const cacheWritePrice = providerName === 'kimi' && ttl === '1h'
    ? finite(price.cacheWrite1h, price.cacheWrite)
    : finite(price.cacheWrite, 0);
  const breakdown = {
    inputMissUsd: (inputMiss * finite(price.inputMiss, 0)) / 1e6,
    cacheReadUsd: (cacheRead * finite(price.cacheRead, 0)) / 1e6,
    cacheWriteUsd: (cacheCreation * cacheWritePrice) / 1e6,
    outputUsd: (output * finite(price.output, 0)) / 1e6,
  };
  return {
    usd: roundUsd(Object.values(breakdown).reduce((sum, value) => sum + value, 0)),
    breakdown: Object.fromEntries(Object.entries(breakdown).map(([key, value]) => [key, roundUsd(value)])),
    priceVersion: PRICE_VERSION,
    peak: price.peak ?? null,
  };
}

/**
 * Conservative pre-request estimate. Cache hits are assumed absent so the
 * reservation covers the worst case; the completed request reconciles it.
 */
export function estimateRequestCost(providerName, {
  contextTokens = 0, maxTokens = 8192, config = {}, at = Date.now(), cacheHitRatio = 0,
} = {}) {
  const price = priceBook(providerName, config, at);
  const hit = Math.max(0, Math.min(1, cacheHitRatio));
  const missTokens = Math.max(0, contextTokens) * (1 - hit);
  const readTokens = Math.max(0, contextTokens) * hit;
  const cacheWritePrice = finite(price.cacheWrite, 0);
  const usd = (
    missTokens * finite(price.inputMiss, 0)
    + readTokens * finite(price.cacheRead, 0)
    + missTokens * cacheWritePrice
    + Math.max(0, maxTokens) * finite(price.output, 0)
  ) / 1e6;
  return {
    usd: roundUsd(usd),
    contextTokens: Math.max(0, Math.round(contextTokens)),
    maxTokens: Math.max(0, Math.round(maxTokens)),
    priceVersion: PRICE_VERSION,
    peak: price.peak ?? null,
  };
}

/** The one-off cache-rebuild penalty of moving a context to another model. */
export function switchCost(providerName, contextTokens, { config = {}, at = Date.now() } = {}) {
  const price = priceBook(providerName, config, at);
  return roundUsd(
    Math.max(0, contextTokens)
    * (finite(price.inputMiss, 0) + finite(price.cacheWrite, 0))
    / 1e6,
  );
}
