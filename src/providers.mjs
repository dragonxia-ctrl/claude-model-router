/**
 * Provider-specific request adaptation and capability facts.
 *
 * The router forwards Anthropic-shaped requests. The three upstreams accept
 * mostly the same shape but differ on a few fields, and an unsupported field
 * is a hard 400 rather than a warning. These rules are deliberately applied at
 * the edge, after routing, so the routing policy itself never builds a vendor
 * request.
 */

export const PROVIDER_ORDER = Object.freeze(['deepseek', 'minimax', 'kimi']);

export const PROVIDER_META = Object.freeze({
  deepseek: Object.freeze({
    displayName: 'DeepSeek V4.1 Flash',
    rank: 0,
    thinking: 'optional',
    video: false,
    image: true,
    effortValues: ['low', 'medium', 'high', 'xhigh', 'max'],
  }),
  minimax: Object.freeze({
    displayName: 'MiniMax M4',
    rank: 1,
    // M4 always thinks; `thinking: {type:"disabled"}` is rejected with 400.
    thinking: 'always',
    video: true,
    image: true,
    effortValues: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'max',
    toolChoice: ['auto'],
  }),
  kimi: Object.freeze({
    displayName: 'Kimi K3.1 Pro',
    rank: 2,
    thinking: 'always',
    video: true,
    image: true,
    effortValues: ['low', 'high', 'max'],
    defaultEffort: 'max',
  }),
});

export function providerNames(config = {}) {
  return Object.keys(config.providers || {});
}

export function isProviderConfigured(name, config = {}) {
  return Boolean(config.providers?.[name]?.apiKey);
}

export function configuredProviders(config = {}) {
  return PROVIDER_ORDER.filter(name => isProviderConfigured(name, config));
}

export function providerMeta(name) {
  return PROVIDER_META[name] || PROVIDER_META.deepseek;
}

export function providerRank(name) {
  return providerMeta(name).rank;
}

export function capabilitiesOf(name, config = {}) {
  const override = config.providers?.[name]?.capabilities || {};
  const meta = providerMeta(name);
  return {
    configured: isProviderConfigured(name, config),
    video: override.video ?? meta.video,
    image: override.image ?? meta.image,
    thinking: override.thinking ?? meta.thinking,
    effortValues: override.effortValues ?? meta.effortValues,
  };
}

/** Video-capable providers in preference order, configured only. */
export function videoProviders(config = {}) {
  return ['minimax', 'kimi'].filter(name => capabilitiesOf(name, config).video && isProviderConfigured(name, config));
}

function normalizeToolChoice(value) {
  if (value === undefined || value === null) return undefined;
  const type = typeof value === 'string' ? value : value?.type;
  return String(type || '').toLowerCase() === 'auto' ? 'auto' : null;
}

function clampEffort(value, allowed) {
  if (value === undefined || value === null) return undefined;
  const effort = String(value).toLowerCase();
  return allowed.includes(effort) ? effort : null;
}

function clone(value) {
  return typeof structuredClone === 'function' ? structuredClone(value) : JSON.parse(JSON.stringify(value));
}

/**
 * MiniMax M4 (Anthropic-compatible endpoint):
 * - thinking is always on; `disabled` is a 400.
 * - tool_choice supports only `auto`.
 * - temperature, top_p, top_k, stop_sequences and context_management are
 *   ignored by the API; send them and the request is rejected.
 * - depth is selected with output_config.effort.
 */
function adaptMiniMax(body) {
  if (body.thinking && String(body.thinking.type || '').toLowerCase() === 'disabled') {
    delete body.thinking;
  }
  const toolChoice = normalizeToolChoice(body.tool_choice);
  if (toolChoice === 'auto') body.tool_choice = 'auto';
  else if (toolChoice === null) delete body.tool_choice;
  for (const field of ['temperature', 'top_p', 'top_k', 'stop_sequences', 'context_management', 'reasoning_effort']) {
    delete body[field];
  }
  if (body.output_config && typeof body.output_config === 'object') {
    const effort = clampEffort(body.output_config.effort, PROVIDER_META.minimax.effortValues);
    if (effort) body.output_config.effort = effort;
    else delete body.output_config.effort;
    if (!Object.keys(body.output_config).length) delete body.output_config;
  }
}

/**
 * Kimi K3.1 always thinks as well. Its depth control is the top-level
 * `reasoning_effort` field (low/high/max), so an Anthropic-style
 * output_config.effort is translated rather than forwarded.
 */
function adaptKimi(body) {
  if (body.thinking && String(body.thinking.type || '').toLowerCase() === 'disabled') {
    delete body.thinking;
  }
  if (body.output_config && typeof body.output_config === 'object') {
    const mapped = { low: 'low', medium: 'high', high: 'high', xhigh: 'max', max: 'max' }[
      String(body.output_config.effort || '').toLowerCase()
    ];
    if (mapped) body.reasoning_effort = mapped;
    delete body.output_config.effort;
    if (!Object.keys(body.output_config).length) delete body.output_config;
  }
  const effort = clampEffort(body.reasoning_effort, PROVIDER_META.kimi.effortValues);
  if (effort) body.reasoning_effort = effort;
  else delete body.reasoning_effort;
}

export function adaptBodyForProvider(body, providerName, provider = {}) {
  const copy = clone(body);
  copy.model = provider.model;
  if (providerName === 'minimax') adaptMiniMax(copy);
  else if (providerName === 'kimi') adaptKimi(copy);
  return copy;
}

/**
 * Rough context estimate used only for a pre-request budget reservation and
 * the switch-cost gate. The next completed request replaces it with the
 * upstream usage count.
 */
export function estimateContextTokens(body = {}) {
  let chars = 0;
  if (typeof body.system === 'string') chars += body.system.length;
  else if (Array.isArray(body.system)) {
    chars += body.system.reduce((sum, block) => sum + (typeof block?.text === 'string' ? block.text.length : 0), 0);
  }
  if (Array.isArray(body.tools)) {
    // Claude Code sends large tool schemas; omitting them badly under-reserves.
    chars += JSON.stringify(body.tools).length;
  }
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (typeof message?.content === 'string') {
      chars += message.content.length;
      continue;
    }
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      if (typeof block?.text === 'string') chars += block.text.length;
      else if (block?.type === 'tool_use') chars += JSON.stringify(block.input || {}).length;
      else if (block?.type === 'tool_result') {
        if (typeof block.content === 'string') chars += block.content.length;
        else if (Array.isArray(block.content)) {
          chars += block.content.reduce((sum, item) => sum + (typeof item?.text === 'string' ? item.text.length : 0), 0);
        }
      }
      // Images and video are priced by the provider's own token accounting;
      // counting base64 bytes here would grotesquely over-reserve.
    }
  }
  return Math.ceil(chars / 4);
}
