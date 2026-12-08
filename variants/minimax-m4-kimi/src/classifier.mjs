import { hash, userEntries, selectTask, estimateContextTokens } from './task-text.mjs';
import {
  analyzeProgress, evidenceSettings, progressEscalations, scaleEvidence,
} from './progress.mjs';
import {
  ROLES, ROLE_AUXILIARY, ROLE_DEFAULT, ROLE_ESCALATION, rolesFor, roleForProvider,
} from './roles.mjs';

/**
 * Task-text patterns for the a-priori categories. None of them is active
 * unless the config enables the category AND records a same-harness gap of at
 * least `routing.minCategoryMargin` points in favour of the escalation
 * provider. See `activeCategories`.
 */
export const CATEGORY_PATTERNS = Object.freeze({
  visual_reasoning: /(?:复杂视觉|视觉推理|图表推理|复杂图表|visual reasoning|chart reasoning|complex diagram)/i,
  long_horizon: /(?:长程|自主完成|(?:端到端|完整)(?:项目|应用|交付)|自动完成|long[- ]horizon|autonomous|(?:complete|end[- ]to[- ]end) (?:project|application|system|delivery|agent))/i,
  deep_research: /(?:深度研究|复杂调研|多步检索|系统性文献|deep research|multi[- ]step research|literature review|(?:来源|信息源|证据|说法).{0,8}交叉(?:验证|核验)|交叉(?:验证|核验).{0,8}(?:来源|信息源|证据|说法))/i,
  frontier_math: /(?:数学证明|竞赛数学|前沿数学|形式化证明|olympiad|frontier ?math|theorem prov|research-grade math)/i,
});

export const DEFAULT_MIN_CATEGORY_MARGIN = 10;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Explicit intent only. A marker must lead the message: otherwise a quoted
 * `[kimi]` inside a document or a background prompt copied from the
 * conversation would redirect an unrelated request. A leading `[minimax]`
 * therefore cannot be flipped by later discussion ("为什么要使用 kimi").
 * Natural-language mentions such as `使用 kimi` are deliberately not
 * instructions: they appear in normal questions and in conversation text
 * copied into background requests.
 */
function explicitRole(body, text, config) {
  const roles = rolesFor(config);
  const names = [...new Set(Object.values(roles))];
  if (!names.length) return null;
  const alternatives = names.map(escapeRegExp).join('|');
  const marker = new RegExp(`^\\s*\\[(${alternatives})\\]`, 'i').exec(text);
  if (marker) return roleForProvider(config, marker[1].toLowerCase());
  const command = new RegExp(`^\\s*(?:force|强制)\\s*(${alternatives})\\b`, 'i').exec(text);
  if (command) return roleForProvider(config, command[1].toLowerCase());

  // The client-facing model name is diagnostic: the router replaces it. A
  // Claude model id still names a role, and an exact provider model id names
  // that provider's role.
  const model = String(body.model || '').toLowerCase();
  if (!model) return null;
  if (model.startsWith('claude-opus') || model.startsWith('claude-fable')) return ROLE_ESCALATION;
  if (model.startsWith('claude-haiku')) return ROLE_AUXILIARY;
  for (const role of ROLES) {
    const providerModel = String(config?.providers?.[roles[role]]?.model || '').toLowerCase();
    if (providerModel && model === providerModel) return role;
  }
  for (const role of ROLES) {
    if (model.startsWith(roles[role].toLowerCase())) return role;
  }
  return null;
}

// Media blocks are the only evidence that a request really carries video.
// A text mention ("analyze this mp4") is not a capability requirement.
export function mediaKinds(messages) {
  const kinds = { video: false, image: false };
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role !== 'user' || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      const type = typeof block?.type === 'string' ? block.type : '';
      const mediaType = typeof block?.source?.media_type === 'string' ? block.source.media_type : '';
      if (type === 'video' || mediaType.startsWith('video/')) kinds.video = true;
      else if (type === 'image' || mediaType.startsWith('image/')) kinds.image = true;
    }
  }
  return kinds;
}

/**
 * Categories the config has verified. A category qualifies only when it is
 * enabled, its two scores come from the same harness, and the escalation
 * provider leads by at least the configured margin. A cross-harness pair or a
 * small lead can therefore not be switched on by editing one boolean.
 */
export function activeCategories(config) {
  const categories = config?.routing?.categories || {};
  const margin = Number.isFinite(config?.routing?.minCategoryMargin)
    ? config.routing.minCategoryMargin
    : DEFAULT_MIN_CATEGORY_MARGIN;
  const active = [];
  for (const [id, definition] of Object.entries(categories)) {
    const pattern = CATEGORY_PATTERNS[id];
    if (!pattern || !definition || definition.enabled !== true) continue;
    const gap = definition.gap || {};
    if (gap.sameHarness !== true) continue;
    const lead = Number(gap.escalation) - Number(gap.default);
    if (!Number.isFinite(lead) || lead < margin) continue;
    active.push({
      id,
      pattern,
      reason: definition.reason || `${id} (verified same-harness lead ${lead.toFixed(1)})`,
    });
  }
  return active;
}

/**
 * Requests the default provider cannot serve at all. These escalate
 * unconditionally and are never de-escalated.
 */
function hardCapabilities(body, media, config) {
  const roles = rolesFor(config);
  const fallback = config?.providers?.[roles.default] || {};
  const escalation = config?.providers?.[roles.escalation] || {};
  const reasons = [];
  const maxTokens = Number(body.max_tokens);
  const fallbackMax = Number(fallback.maxOutput);
  const escalationMax = Number(escalation.maxOutput);
  if (Number.isFinite(maxTokens) && Number.isFinite(fallbackMax) && maxTokens > fallbackMax
    && (!Number.isFinite(escalationMax) || escalationMax >= maxTokens)) {
    reasons.push({
      kind: 'max_output',
      hard: true,
      reason: `max_tokens ${maxTokens} exceeds the default provider's ${fallbackMax} output limit`,
    });
  }
  for (const kind of ['video', 'image']) {
    if (media[kind] && fallback.capabilities?.[kind] === false && escalation.capabilities?.[kind] !== false) {
      reasons.push({ kind, hard: true, reason: `${kind} input is not supported by the default provider` });
    }
  }
  return reasons;
}

export function classifyRequest(body, options = {}) {
  const config = options.config || {};
  const purpose = options.purpose || 'main';
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const entries = userEntries(messages);
  const task = selectTask(messages);
  const forced = explicitRole(body, task.text, config);
  const firstTask = entries[0]?.text || '';
  const latestUser = entries.at(-1);
  const media = mediaKinds(messages);
  // Only explicitly streaming requests are interactive agent turns. Auxiliary
  // calls usually omit `stream` or set it to false. A preview asks what an
  // interactive turn would do, whatever the sample body carries.
  const interactive = body.stream === true || purpose === 'preview';
  const toolCount = Array.isArray(body.tools) ? body.tools.length : 0;
  // A non-streaming call without tools is a side query (safety classifier,
  // title, summary). A non-streaming call that carries tools is a real agent
  // turn from another client and keeps the normal routing.
  const auxiliary = purpose === 'main' && !interactive && toolCount === 0;
  const stats = task.stats || analyzeProgress(messages, task.index);
  const evidence = evidenceSettings(config);
  const contextTokens = estimateContextTokens(body);
  const thresholds = contextTokens > evidence.contextScaleTokens
    ? scaleEvidence(evidence, evidence.contextScale)
    : evidence;
  const progressReasons = progressEscalations(stats, thresholds);
  const base = {
    // Scope the conversation to the terminal session. Without the session,
    // two new conversations whose first message is the same text (for example
    // "hi" or a reused prompt) shared one key and inherited each other's
    // escalation residency, so a fresh conversation could open on the
    // escalation provider.
    conversationKey: hash(`${body.metadata?.user_id || ''}\0${options.session || ''}\0${firstTask}`),
    taskKey: hash(task.keyText || task.text), followUp: task.followUp,
    lastUserIndex: latestUser?.index ?? 0,
    latestUserText: latestUser?.text || '',
    capabilityReasons: [],
    capabilityKinds: [],
    hardCapability: false,
    media,
    interactive,
    contextTokens,
  };
  if (forced) {
    return {
      ...base, provider: forced, reason: 'explicit model selection', source: 'explicit',
      taskText: task.text, triageCandidate: false, progressReasons, stats,
    };
  }
  // A request the default provider cannot serve is never a side query: a
  // summary that asks for more output than the default provider can produce
  // must reach a provider that can.
  const hard = hardCapabilities(body, media, config);
  if (auxiliary && hard.length === 0) {
    return {
      ...base, provider: ROLE_AUXILIARY,
      reason: 'non-streaming auxiliary call without tools', source: 'auxiliary',
      taskText: task.text, triageCandidate: false, progressReasons, stats,
    };
  }
  // Benchmark text heuristics describe interactive agent turns. Non-streaming
  // auxiliary calls can contain the same words without being that kind of
  // task, so they keep the default provider.
  const categories = interactive
    ? activeCategories(config)
      .filter(category => category.pattern.test(task.text))
      .map(category => ({ kind: category.id, hard: false, reason: category.reason }))
    : [];
  const advantages = [...hard, ...categories];
  const reasons = [...advantages.map(item => item.reason), ...progressReasons];
  return {
    ...base,
    task, stats,
    capabilityReasons: advantages.map(item => item.reason),
    capabilityKinds: advantages.map(item => item.kind),
    hardCapability: advantages.some(item => item.hard),
    provider: reasons.length ? ROLE_ESCALATION : ROLE_DEFAULT,
    reason: reasons.join('; ') || 'default: no verified gap and no failure evidence',
    source: reasons.length ? 'evidence' : 'default',
    taskText: task.text,
    triageCandidate: interactive && !reasons.length && task.text.trim().length > 0,
    progressReasons,
  };
}
