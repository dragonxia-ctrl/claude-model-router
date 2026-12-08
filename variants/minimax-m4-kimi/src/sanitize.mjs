/**
 * Provider quirks are per-provider facts about an Anthropic-compatible
 * endpoint, declared in `providers.<name>.quirks`. The engine never hard-codes
 * a vendor.
 *
 * - `rejectThinkingDisabled`: the endpoint answers HTTP 400 to
 *   `thinking: { type: 'disabled' }` (MiniMax M4 and M3.1-Flash do). The
 *   parameter is dropped and a low effort is requested instead, which keeps
 *   the caller's intent: a fast side query without visible reasoning.
 * - `toolChoiceToolIncompatibleWithThinking`: forcing one named tool is
 *   rejected while thinking is on (Kimi K3.1 Pro). Thinking is turned off for
 *   that request.
 * - `requiresThinkingPlaceholder`: the endpoint rejects an assistant turn that
 *   has no thinking block (DeepSeek's thinking mode). A placeholder block is
 *   inserted on every request, not only after a switch.
 */
export function applyProviderQuirks(body, provider = {}) {
  const quirks = provider.quirks || {};
  if (quirks.rejectThinkingDisabled && body.thinking?.type === 'disabled') {
    delete body.thinking;
    body.output_config = { ...(body.output_config || {}), effort: body.output_config?.effort || 'low' };
  }
  if (quirks.toolChoiceToolIncompatibleWithThinking
    && body.tool_choice?.type === 'tool' && body.thinking?.type !== 'disabled') {
    body.thinking = { type: 'disabled' };
  }
  return body;
}

export function sanitizeForProvider(body, previousRole, nextRole, provider = {}) {
  const copy = structuredClone(body);
  const switched = Boolean(previousRole && previousRole !== nextRole);
  const placeholder = provider.quirks?.requiresThinkingPlaceholder === true;
  if (!switched && !placeholder) return applyProviderQuirks(copy, provider);
  for (const message of copy.messages || []) {
    if (message?.role !== 'assistant') continue;
    if (typeof message.content === 'string') {
      // An endpoint that wants a thinking block on every assistant turn sees
      // a client replaying turns as plain strings.
      if (placeholder) {
        message.content = [
          { type: 'thinking', thinking: ' ', signature: '' },
          { type: 'text', text: message.content },
        ];
      }
      continue;
    }
    if (!Array.isArray(message.content)) continue;
    message.content = message.content.filter(block => {
      if (block?.type === 'redacted_thinking') return false;
      // Signatures are provider-specific: after a switch they are not valid.
      if (block?.type === 'thinking' && switched) return false;
      return true;
    });
    if (!message.content.length) {
      message.content = [{ type: 'text', text: '[Prior reasoning omitted during provider routing.]' }];
    }
    if (placeholder && !message.content.some(block => block?.type === 'thinking')) {
      message.content.unshift({ type: 'thinking', thinking: ' ', signature: '' });
    }
  }
  return applyProviderQuirks(copy, provider);
}
