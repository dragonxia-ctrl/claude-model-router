import { hash, userEntries, selectTask } from './task-text.mjs';
import { analyzeProgress, progressEscalations } from './progress.mjs';

/**
 * Explicit intent only. A marker must lead the message: otherwise a quoted
 * `[kimi]` inside a document or a background prompt copied from the
 * conversation would redirect an unrelated request. A leading `[deepseek]`
 * therefore cannot be flipped by later discussion ("为什么要使用 kimi").
 * Natural-language mentions such as `使用 kimi` are deliberately not
 * instructions: they appear in normal questions and in conversation text
 * copied into background requests.
 */
function explicitProvider(body, text) {
  const model = String(body.model || '').toLowerCase();
  const marker = /^\s*\[(kimi|deepseek|minimax)\]/i.exec(text);
  if (marker) return marker[1].toLowerCase();
  const command = /^\s*(?:force|强制)\s*(kimi|deepseek|minimax)\b/i.exec(text);
  if (command) return command[1].toLowerCase();
  if (model.startsWith('minimax')) return 'minimax';
  if (model.startsWith('kimi') || model.startsWith('claude-opus') || model.startsWith('claude-fable')) return 'kimi';
  if (model.startsWith('deepseek') || model.startsWith('claude-haiku')) return 'deepseek';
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

function benchmarkAdvantages(text, media, interactive) {
  const reasons = [];
  if (media.video) {
    reasons.push({ kind: 'video', hard: true, reason: 'video input requires a video-capable provider' });
  }
  // Benchmark text heuristics describe interactive agent turns. Non-streaming
  // auxiliary calls (classifiers, summaries) can contain the same words without
  // being that kind of task, so they keep the default provider.
  if (!interactive) return reasons;
  if (/(?:复杂视觉|视觉推理|图表推理|复杂图表|visual reasoning|chart reasoning|complex diagram)/i.test(text)) {
    reasons.push({ kind: 'visual_reasoning', hard: false, reason: 'complex visual reasoning (ZeroBench advantage)' });
  }
  if (/(?:长程|自主完成|(?:端到端|完整)(?:项目|应用|交付)|自动完成|long[- ]horizon|autonomous|(?:complete|end[- ]to[- ]end) (?:project|application|system|delivery|agent))/i.test(text)) {
    reasons.push({ kind: 'long_horizon', hard: false, reason: 'long-horizon terminal/agent task (Terminal-Bench advantage)' });
  }
  if (/(?:深度研究|复杂调研|多步检索|系统性文献|deep research|multi[- ]step research|literature review|(?:来源|信息源|证据|说法).{0,8}交叉(?:验证|核验)|交叉(?:验证|核验).{0,8}(?:来源|信息源|证据|说法))/i.test(text)) {
    reasons.push({ kind: 'deep_research', hard: false, reason: 'difficult tool-assisted research (HLE advantage)' });
  }
  if (/(?:数学证明|竞赛数学|前沿数学|形式化证明|olympiad|frontier ?math|theorem prov|research-grade math)/i.test(text)) {
    reasons.push({ kind: 'frontier_math', hard: false, reason: 'advanced mathematics (FrontierMath advantage)' });
  }
  return reasons;
}

export function classifyRequest(body, options = {}) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const entries = userEntries(messages);
  const task = selectTask(messages);
  const forced = explicitProvider(body, task.text);
  const firstTask = entries[0]?.text || '';
  const latestUser = entries.at(-1);
  const media = mediaKinds(messages);
  // Only explicitly streaming requests are interactive agent turns. Auxiliary
  // calls usually omit `stream` or set it to false; both default to DeepSeek.
  const interactive = body.stream === true;
  const advantages = benchmarkAdvantages(task.text, media, interactive);
  const progressReasons = progressEscalations(task.stats || analyzeProgress(messages, task.index), options.limits);
  const base = {
    // Scope the conversation to the terminal session. Without the session,
    // two new conversations whose first message is the same text (for example
    // "hi" or a reused prompt) shared one key and inherited each other's Kimi
    // residency, so a fresh conversation could open on Kimi.
    conversationKey: hash(`${body.metadata?.user_id || ''}\0${options.session || ''}\0${firstTask}`),
    taskKey: hash(task.keyText || task.text), followUp: task.followUp,
    lastUserIndex: latestUser?.index ?? 0,
    latestUserText: latestUser?.text || '',
    capabilityReasons: advantages.map(item => item.reason),
    capabilityKinds: advantages.map(item => item.kind),
    hardCapability: advantages.some(item => item.hard),
    media,
    interactive,
  };
  if (forced) return {
    ...base, provider: forced, reason: 'explicit model selection', source: 'explicit', taskText: task.text,
    triageCandidate: false, progressReasons,
  };
  const stats = task.stats || analyzeProgress(messages, task.index);
  const reasons = [...advantages.map(item => item.reason), ...progressReasons];
  return {
    ...base, task, stats,
    provider: reasons.length ? 'kimi' : 'deepseek',
    reason: reasons.join('; ') || 'default: comparable or better benchmark value',
    source: reasons.length ? 'evidence' : 'default',
    taskText: task.text,
    triageCandidate: interactive && !reasons.length && task.text.trim().length > 0,
    progressReasons,
  };
}
