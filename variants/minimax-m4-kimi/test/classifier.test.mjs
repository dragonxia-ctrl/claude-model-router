import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyRequest } from '../src/classifier.mjs';
import { sanitizeForProvider } from '../src/sanitize.mjs';

const request = (text, extra = {}) => ({ model: 'auto', stream: true, messages: [{ role: 'user', content: text }], ...extra });
const tools = (count, mutating = false) => {
  const messages = [{ role: 'user', content: '修改一个函数' }];
  for (let i = 0; i < count; i++) {
    const name = mutating ? 'Edit' : 'Read';
    messages.push({ role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name, input: { file_path: `f${i}.js` } }] });
    messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: 'ok' }] });
  }
  return { model: 'auto', stream: true, messages };
};

// The pair this variant is designed for.
const M4_KIMI = {
  routing: { roles: { default: 'minimax', escalation: 'kimi', auxiliary: 'minimax-flash' } },
  providers: {
    minimax: { baseUrl: 'https://api.minimax.cn/anthropic', model: 'MiniMax-M4', apiKey: 'm', label: 'M4', maxOutput: 262_144 },
    kimi: { baseUrl: 'https://api.moonshot.cn/anthropic', model: 'kimi-k3.1-pro', apiKey: 'k', label: 'Kimi', maxOutput: 1_048_576 },
    'minimax-flash': { baseUrl: 'https://api.minimax.cn/anthropic', model: 'MiniMax-M3.1-Flash', apiKey: 'f' },
  },
};
const classify = (body, config = M4_KIMI, options = {}) => classifyRequest(body, { config, ...options });
const withRouting = routing => ({ ...M4_KIMI, routing: { ...M4_KIMI.routing, ...routing } });

test('routine and complex-sounding coding stay on the default provider', () => {
  for (const text of ['你好', '翻译这句话', '请进行架构设计', '重构整个模块', '修复这个报错', '设计分布式系统', '为 Kaggle 表格竞赛设计交叉验证和特征工程方案', '用 5 折交叉验证比较模型表现并分析分数波动', '训练一个端到端的深度学习模型并做交叉验证', 'Kaggle 环境搭建与数据预处理', '多阶段训练一个推荐模型', '设计一个完整的分布式系统']) {
    assert.equal(classify(request(text)).provider, 'default', text);
  }
});

test('a-priori categories stay off until a same-harness gap is verified', () => {
  const phrases = ['自主完成一个端到端完整项目', '从零构建一个端到端应用并交付', '做深度研究并交叉验证来源', '核对多个来源，交叉验证关键数据后撰写调查报告', '完成竞赛数学证明', '分析这个复杂图表的视觉推理'];
  // Nothing is verified: the v1.6.3 phrases no longer switch on their own.
  for (const text of phrases) assert.equal(classify(request(text)).provider, 'default', text);

  // Enabled, but the two scores come from different harnesses.
  const crossHarness = withRouting({ categories: { long_horizon: { enabled: true, gap: { default: 56.6, escalation: 68.2, sameHarness: false } } } });
  assert.equal(classify(request(phrases[0]), crossHarness).provider, 'default');

  // Enabled and same harness, but the lead is one point.
  const smallLead = withRouting({ categories: { long_horizon: { enabled: true, gap: { default: 5.3, escalation: 6.3, sameHarness: true } } } });
  assert.equal(classify(request(phrases[0]), smallLead).provider, 'default');

  // Enabled, same harness, lead of at least the margin.
  const verified = withRouting({ categories: { long_horizon: { enabled: true, gap: { default: 40, escalation: 70, sameHarness: true } } } });
  const decision = classify(request(phrases[0]), verified);
  assert.equal(decision.provider, 'escalation');
  assert.equal(decision.source, 'evidence');
  assert.equal(decision.hardCapability, false);
  assert.deepEqual(decision.capabilityKinds, ['long_horizon']);

  // A smaller margin can be configured explicitly.
  const smallMargin = withRouting({ minCategoryMargin: 0.5, categories: { long_horizon: { enabled: true, gap: { default: 5.3, escalation: 6.3, sameHarness: true } } } });
  assert.equal(classify(request(phrases[0]), smallMargin).provider, 'escalation');

  // Text heuristics describe interactive turns only.
  assert.equal(classify(request(phrases[0], { stream: false, tools: [{ name: 'Read' }] }), verified).provider, 'default');
});

test('media blocks are not capability requirements when both providers support them', () => {
  for (const text of ['分析这个 mp4 视频', 'how do I analyze video understanding benchmarks', '整理 .mov 文件名列表']) {
    const decision = classify(request(text));
    assert.equal(decision.provider, 'default', text);
    assert.equal(decision.hardCapability, false, text);
    assert.deepEqual(decision.media, { video: false, image: false });
  }
  const video = request('处理这个附件', {
    messages: [{ role: 'user', content: [
      { type: 'text', text: '处理这个附件' },
      { type: 'video', source: { type: 'base64', media_type: 'video/mp4', data: 'AAAA' } },
    ] }],
  });
  const decision = classify(video);
  assert.equal(decision.provider, 'default');
  assert.equal(decision.hardCapability, false);
  assert.deepEqual(decision.media, { video: true, image: false });

  const image = request('这个截图里的报错怎么修', {
    messages: [{ role: 'user', content: [
      { type: 'text', text: '这个截图里的报错怎么修' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    ] }],
  });
  assert.equal(classify(image).provider, 'default');
  assert.deepEqual(classify(image).media, { video: false, image: true });
});

test('media the default provider cannot accept is a hard capability', () => {
  const config = { ...M4_KIMI, providers: { ...M4_KIMI.providers, minimax: { ...M4_KIMI.providers.minimax, capabilities: { video: false } } } };
  const video = request('处理这个附件', {
    messages: [{ role: 'user', content: [
      { type: 'text', text: '处理这个附件' },
      { type: 'video', source: { type: 'base64', media_type: 'video/mp4', data: 'AAAA' } },
    ] }],
  });
  const decision = classify(video, config);
  assert.equal(decision.provider, 'escalation');
  assert.equal(decision.hardCapability, true);
  assert.deepEqual(decision.capabilityKinds, ['video']);
});

test('max_tokens above the default provider limit is a hard capability', () => {
  const over = classify(request('写一份很长的报告', { max_tokens: 300_000 }));
  assert.equal(over.provider, 'escalation');
  assert.equal(over.hardCapability, true);
  assert.deepEqual(over.capabilityKinds, ['max_output']);
  assert.equal(classify(request('写一份很长的报告', { max_tokens: 262_144 })).provider, 'default');

  // No point escalating to a provider that cannot serve it either.
  const capped = { ...M4_KIMI, providers: { ...M4_KIMI.providers, kimi: { ...M4_KIMI.providers.kimi, maxOutput: 100_000 } } };
  assert.equal(classify(request('写一份很长的报告', { max_tokens: 300_000 }), capped).provider, 'default');
});

test('non-streaming calls without tools are auxiliary; tool calls route normally', () => {
  for (const stream of [false, undefined]) {
    const auxiliary = classify(request('自主完成一个端到端完整项目', { stream }));
    assert.equal(auxiliary.provider, 'auxiliary', String(stream));
    assert.equal(auxiliary.source, 'auxiliary', String(stream));
    assert.equal(auxiliary.interactive, false, String(stream));
    assert.equal(auxiliary.triageCandidate, false, String(stream));
  }
  // A non-streaming agent turn from another client keeps the normal routing.
  assert.equal(classify(request('修复这个报错', { stream: false, tools: [{ name: 'Read' }] })).provider, 'default');
  assert.equal(classify(request('修复这个报错', { stream: true })).provider, 'default');
  // A side query the default provider cannot serve is not a side query.
  const oversized = classify(request('总结这段对话', { stream: false, max_tokens: 300_000 }));
  assert.equal(oversized.provider, 'escalation');
  assert.equal(oversized.hardCapability, true);
  // Token counting must reach the provider that serves the task.
  const counted = classify(request('修复这个报错', { stream: false }), M4_KIMI, { purpose: 'count_tokens' });
  assert.equal(counted.provider, 'default');
  // A preview answers for an interactive turn even when the sample omits `stream`.
  const previewed = classify(request('修复这个报错', { stream: false }), M4_KIMI, { purpose: 'preview' });
  assert.equal(previewed.provider, 'default');
  assert.equal(previewed.interactive, true);
});

test('read-only work never escalates and long mutation sequences no longer do', () => {
  assert.equal(classify(tools(30)).provider, 'default');
  assert.equal(classify(tools(19, true)).provider, 'default');
  assert.equal(classify(tools(25, true)).provider, 'default');
  // The rule is available, but off unless a config sets it.
  assert.equal(classify(tools(25, true), withRouting({ evidence: { mutatingCalls: 20 } })).provider, 'escalation');
});

test('follow-up inherits the current task', () => {
  const verified = withRouting({ categories: { long_horizon: { enabled: true, gap: { default: 40, escalation: 70, sameHarness: true } } } });
  const body = { model: 'auto', stream: true, messages: [
    { role: 'user', content: '自主完成一个端到端完整项目' },
    { role: 'assistant', content: '好的' },
    { role: 'user', content: '继续' },
  ] };
  assert.equal(classify(body, verified).provider, 'escalation');
});

test('repeated follow-ups retain the last substantive task', () => {
  const verified = withRouting({ categories: { long_horizon: { enabled: true, gap: { default: 40, escalation: 70, sameHarness: true } } } });
  const body = { model: 'auto', stream: true, messages: [
    { role: 'user', content: '自主完成一个端到端完整项目' },
    { role: 'assistant', content: '第一阶段完成' },
    { role: 'user', content: '继续' },
    { role: 'assistant', content: '第二阶段完成' },
    { role: 'user', content: '请继续' },
  ] };
  assert.equal(classify(body, verified).provider, 'escalation');
});

test('explicit model choice wins', () => {
  assert.equal(classify(request('你好', { model: 'kimi-k3.1-pro' })).provider, 'escalation');
  assert.equal(classify(request('你好', { model: 'MiniMax-M4' })).provider, 'default');
  assert.equal(classify(request('你好', { model: 'MiniMax-M3.1-Flash' })).provider, 'auxiliary');
  assert.equal(classify(request('你好', { model: 'claude-opus-5-5' })).provider, 'escalation');
  assert.equal(classify(request('你好', { model: 'claude-haiku-5-5' })).provider, 'auxiliary');
  // A sonnet-class id is not a vendor choice: it routes normally.
  const sonnet = classify(request('你好', { model: 'claude-sonnet-5' }));
  assert.equal(sonnet.provider, 'default');
  assert.equal(sonnet.source, 'default');
});

test('a bracketed marker is the only prompt-level override', () => {
  // A leading [minimax] must win even when the same message discusses Kimi.
  assert.equal(classify(request('[minimax] 为什么有时会使用kimi？')).provider, 'default');
  assert.equal(classify(request('[kimi] 日常改一个函数')).provider, 'escalation');
  assert.equal(classify(request('[minimax-flash] 日常改一个函数')).provider, 'auxiliary');
  assert.equal(classify(request('强制 kimi 跑这个任务')).provider, 'escalation');
  // Talking about the phrase is not an instruction to switch.
  assert.equal(classify(request('为什么要使用kimi？')).provider, 'default');
  assert.equal(classify(request('use kimi in the docs, but explain it')).provider, 'default');
  // A marker inside quoted material is not a leading instruction.
  assert.equal(classify(request('请解释文档里的 [kimi] 标记')).provider, 'default');
});

test('the conversation key is scoped to the session', () => {
  const body = request('hi');
  const a = classifyRequest(body, { session: 'session-a' }).conversationKey;
  const b = classifyRequest(body, { session: 'session-b' }).conversationKey;
  assert.notEqual(a, b);
  assert.equal(a, classifyRequest(body, { session: 'session-a' }).conversationKey);
});

test('a provider switch drops foreign thinking without inventing a placeholder', () => {
  const body = { messages: [{ role: 'assistant', content: [
    { type: 'thinking', thinking: 'reasoning', signature: 'sig' },
    { type: 'redacted_thinking', data: 'opaque' },
    { type: 'text', text: 'answer' },
  ] }] };
  assert.equal(sanitizeForProvider(body, 'escalation', 'escalation').messages[0].content.length, 3);
  const switched = sanitizeForProvider(body, 'escalation', 'default');
  assert.deepEqual(switched.messages[0].content, [{ type: 'text', text: 'answer' }]);
  const unchanged = sanitizeForProvider(body, 'default', 'default');
  assert.equal(unchanged.messages[0].content[0].thinking, 'reasoning');
  // A tool_use turn that loses its thinking block keeps the tool call.
  const toolTurn = { messages: [
    { role: 'user', content: 'read' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'plan', signature: 'sig' }, { type: 'tool_use', id: 't1', name: 'Read', input: {} }] },
  ] };
  assert.deepEqual(sanitizeForProvider(toolTurn, 'escalation', 'default').messages[1].content, [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }]);
  const empty = { messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'plan', signature: 'sig' }] }] };
  assert.deepEqual(sanitizeForProvider(empty, 'escalation', 'default').messages[0].content, [{ type: 'text', text: '[Prior reasoning omitted during provider routing.]' }]);
});

test('the thinking placeholder is a declared quirk, not built-in behaviour', () => {
  const deepseekLike = { quirks: { requiresThinkingPlaceholder: true } };
  const stringTurn = { messages: [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'Hello.' },
  ] };
  assert.equal(sanitizeForProvider(stringTurn, 'escalation', 'escalation').messages[1].content, 'Hello.');
  assert.deepEqual(sanitizeForProvider(stringTurn, 'default', 'default', deepseekLike).messages[1].content, [
    { type: 'thinking', thinking: ' ', signature: '' },
    { type: 'text', text: 'Hello.' },
  ]);
  const toolTurn = { messages: [
    { role: 'user', content: 'read' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] },
  ] };
  const fixed = sanitizeForProvider(toolTurn, 'default', 'default', deepseekLike);
  assert.deepEqual(fixed.messages[1].content[0], { type: 'thinking', thinking: ' ', signature: '' });
  assert.equal(fixed.messages[1].content[1].type, 'tool_use');
  const valid = { messages: [{ role: 'assistant', content: [
    { type: 'thinking', thinking: 'reason', signature: 'sig' },
    { type: 'text', text: 'ok' },
  ] }] };
  const kept = sanitizeForProvider(valid, 'default', 'default', deepseekLike);
  assert.equal(kept.messages[0].content[0].thinking, 'reason');
  assert.equal(kept.messages[0].content.length, 2);
});

test('a provider that rejects disabled thinking gets the parameter removed', () => {
  const minimax = { quirks: { rejectThinkingDisabled: true } };
  const body = { thinking: { type: 'disabled' }, messages: [] };
  const fixed = sanitizeForProvider(body, 'default', 'default', minimax);
  assert.equal(fixed.thinking, undefined);
  assert.equal(fixed.output_config.effort, 'low');
  // An explicit effort is the caller's choice and is kept.
  const explicit = sanitizeForProvider({ thinking: { type: 'disabled' }, output_config: { effort: 'high' }, messages: [] }, 'default', 'default', minimax);
  assert.equal(explicit.thinking, undefined);
  assert.equal(explicit.output_config.effort, 'high');
  // Enabled thinking is left alone, and a provider without the quirk too.
  const enabled = sanitizeForProvider({ thinking: { type: 'enabled', budget_tokens: 1024 }, messages: [] }, 'default', 'default', minimax);
  assert.deepEqual(enabled.thinking, { type: 'enabled', budget_tokens: 1024 });
  const untouched = sanitizeForProvider(body, 'default', 'default', {});
  assert.deepEqual(untouched.thinking, { type: 'disabled' });
  assert.equal(untouched.output_config, undefined);
});

test('forcing one named tool turns thinking off where the provider requires it', () => {
  const kimi = { quirks: { toolChoiceToolIncompatibleWithThinking: true } };
  const fixed = sanitizeForProvider({ tool_choice: { type: 'tool', name: 'get_weather' }, messages: [] }, 'default', 'default', kimi);
  assert.deepEqual(fixed.thinking, { type: 'disabled' });
  const auto = sanitizeForProvider({ tool_choice: { type: 'auto' }, messages: [] }, 'default', 'default', kimi);
  assert.equal(auto.thinking, undefined);
});
