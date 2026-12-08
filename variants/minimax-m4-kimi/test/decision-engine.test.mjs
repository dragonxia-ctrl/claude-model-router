import test from 'node:test';
import assert from 'node:assert/strict';
import { createDecisionEngine } from '../src/decision-engine.mjs';
import { classifySemantically } from '../src/semantic.mjs';

const VERIFIED = { long_horizon: { enabled: true, gap: { default: 40, escalation: 70, sameHarness: true } } };
const config = (enabled, routing = {}) => ({
  router: { token: 'a'.repeat(64), port: 17861 },
  routing: { semanticTriage: enabled, triageMinChars: 20, triageConfidence: 0.8, categories: VERIFIED, ...routing },
  providers: { deepseek: { baseUrl: 'https://ds.invalid', model: 'ds', apiKey: 'x' }, kimi: { baseUrl: 'https://k.invalid', model: 'k', apiKey: 'y' } },
});
const task = '分析这个数据管道中偶发的不一致，设计可复现的实验并验证最小修改方案。';
const body = (text = task) => ({ model: 'auto', stream: true, messages: [{ role: 'user', content: text }] });

test('semantic triage is cached and the same task stays on the escalation provider', async () => {
  let calls = 0;
  const engine = createDecisionEngine(() => config(true), {
    semanticTriage: async () => { calls += 1; return { role: 'escalation', confidence: 0.93, category: 'long_horizon' }; },
  });
  const first = await engine.resolve(body());
  assert.equal(first.decision.provider, 'escalation');
  assert.equal(first.decision.source, 'semantic');
  engine.remember(first.decision);
  const followUp = { model: 'auto', stream: true, messages: [...body().messages, { role: 'assistant', content: '已完成第一步' }, { role: 'user', content: '继续' }] };
  const second = await engine.resolve(followUp);
  assert.equal(second.decision.provider, 'escalation');
  assert.equal(second.decision.source, 'sticky');
  assert.equal(calls, 1);
});

test('semantic errors and low confidence safely fall back to the default provider', async () => {
  const failing = createDecisionEngine(() => config(true), { semanticTriage: async () => { throw new Error('offline'); } });
  assert.equal((await failing.resolve(body())).decision.provider, 'default');
  const uncertain = createDecisionEngine(() => config(true), {
    semanticTriage: async () => ({ role: 'escalation', confidence: 0.2, category: 'unclear' }),
  });
  assert.equal((await uncertain.resolve(body())).decision.provider, 'default');
});

test('disabled semantic triage makes no classifier call', async () => {
  let calls = 0;
  const engine = createDecisionEngine(() => config(false), { semanticTriage: async () => { calls += 1; } });
  await engine.resolve(body());
  assert.equal(calls, 0);
});

test('semantic triage is skipped when no category is verified', async () => {
  let calls = 0;
  const engine = createDecisionEngine(() => config(true, { categories: {} }), {
    semanticTriage: async () => { calls += 1; return { role: 'escalation', confidence: 0.99, category: 'long_horizon' }; },
  });
  assert.equal((await engine.resolve(body())).decision.provider, 'default');
  assert.equal(calls, 0);
});

test('semantic parser accepts fenced JSON and rejects invalid labels', async () => {
  let posted;
  const fetchImpl = async (url, options) => {
    posted = JSON.parse(options.body);
    return {
      ok: true,
      json: async () => ({ content: [{ type: 'text', text: '```json\n{"role":"escalation","confidence":0.91,"category":"long_horizon"}\n```' }] }),
    };
  };
  const result = await classifySemantically({ text: task, config: config(true), fetchImpl });
  assert.equal(result.role, 'escalation');
  assert.ok(posted.max_tokens >= 384, 'reasoning-capable classifier needs room to finish its JSON');
  assert.equal(posted.thinking?.type, 'disabled', 'classification must not spend tokens on free-form reasoning');
  const invalid = async () => ({ ok: true, json: async () => ({ content: [{ type: 'text', text: '{"role":"other"}' }] }) });
  await assert.rejects(() => classifySemantically({ text: task, config: config(true), fetchImpl: invalid }), /invalid role/);
});

test('the triage call adapts to the auxiliary provider and its quirks', async () => {
  const m4 = config(true, { roles: { default: 'minimax', escalation: 'kimi', auxiliary: 'minimax-flash' } });
  m4.providers = {
    minimax: { baseUrl: 'https://api.minimax.cn/anthropic', model: 'MiniMax-M4', apiKey: 'm' },
    kimi: { baseUrl: 'https://api.moonshot.cn/anthropic', model: 'kimi-k3.1-pro', apiKey: 'k' },
    'minimax-flash': { baseUrl: 'https://api.minimax.cn/anthropic', model: 'MiniMax-M3.1-Flash', apiKey: 'f', quirks: { rejectThinkingDisabled: true } },
  };
  let url;
  let posted;
  const fetchImpl = async (requestUrl, options) => {
    url = requestUrl;
    posted = JSON.parse(options.body);
    return { ok: true, json: async () => ({ content: [{ type: 'text', text: '{"role":"default","confidence":0.9,"category":"ordinary_coding"}' }] }) };
  };
  const result = await classifySemantically({ text: task, config: m4, fetchImpl });
  assert.equal(result.role, 'default');
  assert.equal(url, 'https://api.minimax.cn/anthropic/v1/messages');
  assert.equal(posted.model, 'MiniMax-M3.1-Flash');
  // The endpoint answers 400 to `thinking: disabled`, so the parameter is gone
  // and a low effort keeps the call cheap.
  assert.equal(posted.thinking, undefined);
  assert.equal(posted.output_config.effort, 'low');
});

test('an auxiliary call does not touch the task state', async () => {
  const engine = createDecisionEngine(() => config(false));
  const messages = [{ role: 'user', content: '自主完成一个端到端完整项目' }];
  const main = await engine.resolve({ model: 'auto', stream: true, messages });
  assert.equal(main.decision.provider, 'escalation');
  engine.remember(main.decision, main.state);
  const before = engine.routingState();

  const side = await engine.resolve({ model: 'claude-sonnet-5', stream: false, messages });
  assert.equal(side.decision.provider, 'auxiliary');
  assert.equal(side.decision.source, 'auxiliary');
  assert.equal(side.state, null);
  assert.equal(side.transition, null);
  engine.remember(side.decision, side.state);
  assert.equal(engine.observe(side.decision, { outcome: 'success' }), null);
  assert.deepEqual(engine.routingState(), before);

  // The next main request is still in the escalation residency.
  const next = await engine.resolve({ model: 'auto', stream: true, messages });
  assert.equal(next.decision.provider, 'escalation');
  assert.equal(next.decision.source, 'sticky');
});

test('token counting follows the provider that serves the task', async () => {
  const engine = createDecisionEngine(() => config(false));
  const messages = [{ role: 'user', content: '自主完成一个端到端完整项目' }];
  const main = await engine.resolve({ model: 'auto', stream: true, messages });
  engine.remember(main.decision, main.state);

  const counted = await engine.resolve({ model: 'auto', messages }, { purpose: 'count_tokens' });
  assert.equal(counted.decision.provider, 'escalation');
  assert.equal(counted.decision.source, 'count_tokens');
  assert.equal(counted.state, null);
  const fresh = await engine.resolve({ model: 'auto', messages: [{ role: 'user', content: '修一个函数' }] }, { purpose: 'count_tokens' });
  assert.equal(fresh.decision.provider, 'default');
});
