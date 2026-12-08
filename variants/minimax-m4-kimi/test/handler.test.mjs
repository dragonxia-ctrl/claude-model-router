import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHandler } from '../src/handler.mjs';
import { ROUTER_VERSION } from '../src/version.mjs';

const VERIFIED = { long_horizon: { enabled: true, gap: { default: 40, escalation: 70, sameHarness: true } } };

const listen = server => new Promise(resolve => {
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});
const close = server => new Promise(resolve => {
  server.closeAllConnections();
  server.close(resolve);
});

async function mockProvider(name, calls) {
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    calls.push({ name, body, authorization: req.headers.authorization });
    res.setHeader('content-type', body.stream ? 'text/event-stream' : 'application/json');
    res.end(body.stream
      ? 'event: message_stop\ndata: {"type":"message_stop"}\n\n'
      : JSON.stringify({ id: 'msg_test', model: body.model, provider: name }));
  });
  const port = await listen(server);
  return { server, url: `http://127.0.0.1:${port}` };
}

test('handler routes, authenticates, rewrites model and preserves SSE', async t => {
  const calls = [];
  const deepseek = await mockProvider('deepseek', calls);
  const kimi = await mockProvider('kimi', calls);
  const config = {
    router: { token: 'local-test-token' },
    routing: { categories: VERIFIED },
    providers: {
      deepseek: { baseUrl: deepseek.url, model: 'deepseek-flash', apiKey: 'ds-secret' },
      kimi: { baseUrl: kimi.url, model: 'kimi-k3.1-pro', apiKey: 'kimi-secret' },
    },
  };
  const router = http.createServer(createHandler(config));
  const port = await listen(router);
  t.after(async () => { await close(router); await close(deepseek.server); await close(kimi.server); });
  const post = (text, token = 'local-test-token', stream = false, query = '') => fetch(`http://127.0.0.1:${port}/v1/messages${query}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'auto', stream, messages: [{ role: 'user', content: text }] }),
  });

  let response = await post('重构整个模块');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).provider, 'deepseek');
  assert.equal(calls[0].body.model, 'deepseek-flash');
  assert.equal(calls[0].authorization, 'Bearer ds-secret');

  response = await post('你好', 'local-test-token', false, '?beta=true');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).provider, 'deepseek');

  response = await post('自主完成一个端到端完整项目', 'local-test-token', true);
  assert.equal(response.headers.get('x-router-provider'), 'kimi');
  await response.text();
  assert.equal(calls.at(-1).body.model, 'kimi-k3.1-pro');

  response = await post('你好', 'local-test-token', true);
  assert.match(await response.text(), /event: message_stop/);

  response = await post('你好', 'wrong-token');
  assert.equal(response.status, 401);
  assert.equal(calls.length, 4);

  response = await fetch(`http://127.0.0.1:${port}/v1/models?beta=true`, {
    headers: { authorization: 'Bearer local-test-token' },
  });
  assert.equal((await response.json()).data[0].id, 'auto');

  response = await fetch(`http://127.0.0.1:${port}/v1/messages/count_tokens?beta=true`, {
    method: 'POST',
    headers: { authorization: 'Bearer local-test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: '你好' }] }),
  });
  assert.equal(response.status, 200);
  assert.equal(calls.at(-1).body.model, 'deepseek-flash');
});

test('upstream probe failure is committed and exported as a de-escalation metric', async t => {
  const calls = [];
  const deepseek = await mockProvider('deepseek', calls);
  const kimi = await mockProvider('kimi', calls);
  let failDeepseek = true;
  const originalHandler = deepseek.server.listeners('request')[0];
  deepseek.server.removeListener('request', originalHandler);
  deepseek.server.on('request', async (req, res) => {
    if (failDeepseek) {
      failDeepseek = false;
      for await (const chunk of req) { /* drain request */ }
      res.statusCode = 503;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error: { message: 'temporary failure' } }));
      return;
    }
    originalHandler(req, res);
  });
  const config = {
    router: { token: 'local-test-token' },
    routing: {
      semanticTriage: false,
      categories: VERIFIED,
      deescalation: { minEscalationRequests: 1, probeRequests: 1, minRecentToolCalls: 0, noBenefitRequests: 0 },
    },
    providers: {
      deepseek: { baseUrl: deepseek.url, model: 'deepseek-flash', apiKey: 'ds-secret' },
      kimi: { baseUrl: kimi.url, model: 'kimi-k3.1-pro', apiKey: 'kimi-secret' },
    },
  };
  const router = http.createServer(createHandler(config));
  const port = await listen(router);
  t.after(async () => { await close(router); await close(deepseek.server); await close(kimi.server); });
  const post = messages => fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { authorization: 'Bearer local-test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'auto', stream: true, messages }),
  });
  const initial = [{ role: 'user', content: '自主完成一个端到端完整项目' }];
  const checkpoint = [...initial, { role: 'assistant', content: '第一阶段完成' }, { role: 'user', content: '继续' }];

  let response = await post(initial);
  assert.equal(response.headers.get('x-router-provider'), 'kimi');
  await response.text();
  response = await post(checkpoint);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('x-router-source'), 'deescalation_probe');
  await response.text();
  response = await post(checkpoint);
  assert.equal(response.headers.get('x-router-source'), 'sticky');
  assert.equal(response.headers.get('x-router-provider'), 'kimi');
  await response.text();

  response = await fetch(`http://127.0.0.1:${port}/metrics`, {
    headers: { authorization: 'Bearer local-test-token' },
  });
  const metrics = await response.text();
  assert.match(metrics, /claude_router_deescalation_total\{outcome="probe_unavailable"\} 1/);
});

test('route_decision log carries audit keys and de-escalation outcome', async t => {
  const calls = [];
  const deepseek = await mockProvider('deepseek', calls);
  const kimi = await mockProvider('kimi', calls);
  const config = {
    router: { token: 'local-test-token' },
    providers: {
      deepseek: { baseUrl: deepseek.url, model: 'deepseek-flash', apiKey: 'ds-secret' },
      kimi: { baseUrl: kimi.url, model: 'kimi-k3.1-pro', apiKey: 'kimi-secret' },
    },
  };
  const router = http.createServer(createHandler(config));
  const port = await listen(router);
  t.after(async () => { await close(router); await close(deepseek.server); await close(kimi.server); });

  const lines = [];
  const original = console.log;
  console.log = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { authorization: 'Bearer local-test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'auto', stream: true, metadata: { user_id: 'audit-test' }, messages: [{ role: 'user', content: '重构整个模块' }] }),
    });
    assert.equal(response.status, 200);
  } finally {
    console.log = original;
  }

  const decision = lines.map(line => { try { return JSON.parse(line); } catch { return null; } })
    .find(entry => entry?.event === 'route_decision');
  assert.ok(decision, 'route_decision line was logged');
  assert.match(decision.conversationKey, /^[a-f0-9]{64}$/);
  assert.match(decision.taskKey, /^[a-f0-9]{64}$/);
  assert.equal(decision.deescalationOutcome, null);
  assert.ok(decision.stats, 'tool statistics are logged alongside the decision');
  assert.deepEqual(decision.media, { video: false, image: false });
  assert.equal(decision.hardCapability, false);
  assert.deepEqual(decision.capabilityKinds, []);
  assert.equal(decision.deescalationCheckpoint, null);
  assert.equal(decision.deescalationEntryClean, null);
  assert.equal(decision.deescalationBlockers, null);
  assert.equal(decision.deescalationHealth, null);
  assert.equal(decision.deescalationChronic, null);
  assert.equal(decision.deescalationCleanStreak, 0);
  assert.equal(decision.deescalationRequiredCleanCheckpoints, null);
  assert.equal(decision.attempts, 0);
  assert.equal(decision.probeSuccesses, 0);
  assert.equal(decision.relapseStreak, 0);
  assert.equal(decision.availabilityFailures, 0);
  assert.equal(decision.probation, false);
  assert.equal(decision.probationClean, 0);
  assert.equal(decision.probationReady, false);
  assert.equal(decision.role, 'default');
  assert.equal(decision.provider, 'deepseek');
  assert.equal(decision.escalationRequests, 0);
  assert.equal(decision.requiredEscalationRequests, 0);
  assert.equal(decision.noBenefit, false);
  assert.equal(decision.latencyPressure, false);
  assert.equal(decision.escalationTps, null);
  assert.equal(decision.defaultTps, null);
});

test('a blocked recovery checkpoint logs its exact blockers', async t => {
  const calls = [];
  const deepseek = await mockProvider('deepseek', calls);
  const kimi = await mockProvider('kimi', calls);
  const config = {
    router: { token: 'local-test-token' },
    routing: {
      semanticTriage: false,
      categories: VERIFIED,
      deescalation: {
        minEscalationRequests: 1, probeRequests: 1, probationRequests: 1,
        windowRequests: 1, windowToolCalls: 100, windowMs: 600_000,
        minRecentToolCalls: 0, noBenefitRequests: 0,
      },
    },
    providers: {
      deepseek: { baseUrl: deepseek.url, model: 'deepseek-flash', apiKey: 'ds-secret' },
      kimi: { baseUrl: kimi.url, model: 'kimi-k3.1-pro', apiKey: 'kimi-secret' },
    },
  };
  const router = http.createServer(createHandler(config));
  const port = await listen(router);
  t.after(async () => { await close(router); await close(deepseek.server); await close(kimi.server); });
  const post = messages => fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { authorization: 'Bearer local-test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'auto', stream: true, messages }),
  });
  const task = [{ role: 'user', content: '自主完成一个端到端完整项目' }];
  let response = await post(task);
  assert.equal(response.headers.get('x-router-provider'), 'kimi');
  await response.text();

  const dirty = [
    ...task,
    { role: 'assistant', content: [{ type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: 'a.js' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read-1', content: 'permission denied', is_error: true }] },
  ];
  const lines = [];
  const original = console.log;
  console.log = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    response = await post(dirty);
    assert.equal(response.headers.get('x-router-provider'), 'kimi');
    await response.text();
  } finally {
    console.log = original;
  }
  const decision = lines.map(line => { try { return JSON.parse(line); } catch { return null; } })
    .find(entry => entry?.event === 'route_decision');
  assert.ok(decision, 'route_decision line was logged');
  assert.equal(decision.deescalationOutcome, 'recovery_blocked');
  assert.equal(decision.deescalationCheckpoint, 'request_window');
  assert.equal(decision.deescalationEntryClean, false);
  assert.ok(decision.deescalationBlockers.some(blocker => /trailing tool failures/.test(blocker)));
  assert.equal(decision.deescalationHealth.clean, false);
  assert.equal(decision.deescalationHealth.soft, true);
});

test('preview is side-effect free and sticky routing avoids repeated triage', async t => {
  const calls = [];
  const deepseek = await mockProvider('deepseek', calls);
  const kimi = await mockProvider('kimi', calls);
  let triageCalls = 0;
  const config = {
    router: { token: 'local-test-token' },
    routing: { semanticTriage: true, triageMinChars: 20, triageConfidence: 0.8, categories: VERIFIED },
    providers: {
      deepseek: { baseUrl: deepseek.url, model: 'deepseek-flash', apiKey: 'ds-secret' },
      kimi: { baseUrl: kimi.url, model: 'kimi-k3.1-pro', apiKey: 'kimi-secret' },
    },
  };
  const router = http.createServer(createHandler(config, {
    semanticTriage: async () => {
      triageCalls += 1;
      return { role: 'escalation', confidence: 0.95, category: 'long_horizon' };
    },
  }));
  const port = await listen(router);
  t.after(async () => { await close(router); await close(deepseek.server); await close(kimi.server); });
  const task = '分析现有实现中的偶发状态不一致，提出可复现步骤并验证最小修复方案。';
  const metadata = { user_id: 'sticky-handler-test' };
  const post = (messages, pathname = '/v1/messages') => fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: 'POST',
    headers: { authorization: 'Bearer local-test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'auto', stream: true, metadata, messages }),
  });

  let response = await post([{ role: 'user', content: task }], '/v1/router/preview?beta=true');
  assert.equal(response.status, 200);
  const preview = await response.json();
  assert.equal(preview.role, 'escalation');
  assert.equal(preview.provider, 'kimi');
  assert.equal(preview.model, 'kimi-k3.1-pro');
  assert.equal(calls.length, 0, 'preview must not call an upstream model');

  response = await post([{ role: 'user', content: task }]);
  assert.equal(response.headers.get('x-router-source'), 'semantic');
  assert.equal(response.headers.get('x-router-provider'), 'kimi');
  await response.text();

  response = await post([
    { role: 'user', content: task },
    { role: 'assistant', content: '第一步已完成' },
    { role: 'user', content: '继续' },
  ], '/v1/messages?beta=true');
  assert.equal(response.headers.get('x-router-source'), 'sticky');
  assert.equal(response.headers.get('x-router-provider'), 'kimi');
  await response.text();
  assert.equal(triageCalls, 1, 'preview result is cached; sticky follow-up does not re-triage');
});

test('authenticated state and deescalate endpoints provide an operator exit', async t => {
  const calls = [];
  const deepseek = await mockProvider('deepseek', calls);
  const kimi = await mockProvider('kimi', calls);
  const config = {
    router: { token: 'local-test-token' },
    routing: {
      semanticTriage: false,
      categories: VERIFIED,
      deescalation: {
        minEscalationRequests: 1, probeRequests: 1, probationRequests: 1, minRecentToolCalls: 0,
        windowRequests: 100, windowMs: 600_000, noBenefitRequests: 0,
      },
    },
    providers: {
      deepseek: { baseUrl: deepseek.url, model: 'deepseek-flash', apiKey: 'ds-secret' },
      kimi: { baseUrl: kimi.url, model: 'kimi-k3.1-pro', apiKey: 'kimi-secret' },
    },
  };
  const router = http.createServer(createHandler(config));
  const port = await listen(router);
  t.after(async () => { await close(router); await close(deepseek.server); await close(kimi.server); });
  const url = `http://127.0.0.1:${port}`;
  const auth = { authorization: 'Bearer local-test-token', 'content-type': 'application/json' };
  const messages = [{ role: 'user', content: '自主完成一个端到端完整项目' }];

  let response = await fetch(`${url}/v1/messages`, {
    method: 'POST', headers: auth, body: JSON.stringify({ model: 'auto', stream: true, messages }),
  });
  assert.equal(response.headers.get('x-router-provider'), 'kimi');
  await response.text();

  assert.equal((await fetch(`${url}/v1/router/state`)).status, 401);
  let state = await (await fetch(`${url}/v1/router/state`, { headers: auth })).json();
  assert.equal(state.states.length, 1);
  assert.equal(state.states[0].phase, 'escalation');
  const conversationKey = state.states[0].conversationKey;

  response = await fetch(`${url}/v1/router/deescalate`, {
    method: 'POST', headers: auth, body: JSON.stringify({ conversationKey }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).conversationKeys, [conversationKey]);

  response = await fetch(`${url}/v1/messages`, {
    method: 'POST', headers: auth, body: JSON.stringify({ model: 'auto', stream: true, messages }),
  });
  assert.equal(response.headers.get('x-router-provider'), 'deepseek');
  assert.equal(response.headers.get('x-router-source'), 'deescalation_probe');
  await response.text();

  // A probe only opens probation; the next clean request completes it.
  response = await fetch(`${url}/v1/messages`, {
    method: 'POST', headers: auth, body: JSON.stringify({ model: 'auto', stream: true, messages }),
  });
  assert.equal(response.headers.get('x-router-source'), 'probation');
  await response.text();
  state = await (await fetch(`${url}/v1/router/state`, { headers: auth })).json();
  assert.equal(state.states[0].recovered, true);

  response = await fetch(`${url}/v1/router/deescalate`, {
    method: 'POST', headers: auth, body: JSON.stringify({ conversationKey }),
  });
  assert.equal(response.status, 404);
});

test('version endpoint reports the running release and update state without auth', async t => {
  const config = { router: { token: 'local-test-token' }, providers: {} };
  const info = {
    current: ROUTER_VERSION,
    latest: '1.3.0',
    status: 'available',
    updateAvailable: true,
    checkedAt: '2026-11-25T00:00:00.000Z',
    repository: 'dragonxia-ctrl/claude-model-router',
  };
  let refreshes = 0;
  const updateChecker = { info: () => info, refresh: async () => { refreshes += 1; return info; } };
  const router = http.createServer(createHandler(config, { updateChecker }));
  const port = await listen(router);
  t.after(async () => { await close(router); });

  let response = await fetch(`http://127.0.0.1:${port}/version`);
  assert.equal(response.status, 200);
  let body = await response.json();
  assert.equal(body.current, ROUTER_VERSION);
  assert.equal(body.latest, '1.3.0');
  assert.equal(body.updateAvailable, true);
  assert.equal(refreshes, 1, 'reading the endpoint asks the checker to refresh in the background');

  response = await fetch(`http://127.0.0.1:${port}/health`);
  body = await response.json();
  assert.equal(body.release, ROUTER_VERSION);

  const plain = http.createServer(createHandler(config));
  const plainPort = await listen(plain);
  t.after(async () => { await close(plain); });
  body = await (await fetch(`http://127.0.0.1:${plainPort}/version`)).json();
  assert.equal(body.current, ROUTER_VERSION);
  assert.equal(body.latest, null);
  assert.equal(body.status, 'unknown');
});

test('roles select the provider and side queries reach the auxiliary model', async t => {
  const calls = [];
  const minimax = await mockProvider('minimax', calls);
  const kimi = await mockProvider('kimi', calls);
  const flash = await mockProvider('minimax-flash', calls);
  const config = {
    router: { token: 'local-test-token' },
    routing: { semanticTriage: false, roles: { default: 'minimax', escalation: 'kimi', auxiliary: 'minimax-flash' } },
    providers: {
      minimax: { baseUrl: minimax.url, model: 'MiniMax-M4', apiKey: 'm-secret', maxOutput: 262_144, quirks: { rejectThinkingDisabled: true } },
      kimi: { baseUrl: kimi.url, model: 'kimi-k3.1-pro', apiKey: 'k-secret', maxOutput: 1_048_576, quirks: { toolChoiceToolIncompatibleWithThinking: true } },
      'minimax-flash': { baseUrl: flash.url, model: 'MiniMax-M3.1-Flash', apiKey: 'f-secret', quirks: { rejectThinkingDisabled: true } },
    },
  };
  const router = http.createServer(createHandler(config));
  const port = await listen(router);
  t.after(async () => { await close(router); await close(minimax.server); await close(kimi.server); await close(flash.server); });
  const url = `http://127.0.0.1:${port}`;
  const auth = { authorization: 'Bearer local-test-token', 'content-type': 'application/json' };
  const post = body => fetch(`${url}/v1/messages`, { method: 'POST', headers: auth, body: JSON.stringify(body) });
  const task = [{ role: 'user', content: '修复这个报错' }];

  // A streaming agent turn goes to the default provider.
  let response = await post({ model: 'auto', stream: true, messages: task });
  assert.equal(response.headers.get('x-router-provider'), 'minimax');
  assert.equal(response.headers.get('x-router-source'), 'default');
  await response.text();
  assert.equal(calls.at(-1).body.model, 'MiniMax-M4');
  assert.equal(calls.at(-1).authorization, 'Bearer m-secret');

  // The auto-mode classifier shape: non-streaming, no tools, thinking off. It
  // reaches the auxiliary model, and the parameter the endpoint rejects is gone.
  response = await post({ model: 'claude-sonnet-5', thinking: { type: 'disabled' }, messages: task });
  assert.equal(response.headers.get('x-router-provider'), 'minimax-flash');
  assert.equal(response.headers.get('x-router-source'), 'auxiliary');
  await response.json();
  assert.equal(calls.at(-1).body.model, 'MiniMax-M3.1-Flash');
  assert.equal(calls.at(-1).body.thinking, undefined);
  assert.equal(calls.at(-1).body.output_config.effort, 'low');

  // The side query left no task state behind.
  let state = await (await fetch(`${url}/v1/router/state`, { headers: auth })).json();
  assert.equal(state.states.length, 1);
  assert.equal(state.states[0].provider, 'default');

  // A non-streaming agent turn with tools is main work, not a side query.
  response = await post({ model: 'auto', tools: [{ name: 'Read' }], messages: task });
  assert.equal(response.headers.get('x-router-provider'), 'minimax');
  await response.json();

  // A request the default provider cannot serve goes to the escalation
  // provider, and that provider's quirk is applied on the way.
  response = await post({
    model: 'auto', stream: true, max_tokens: 400_000, thinking: { type: 'enabled', budget_tokens: 1024 },
    tool_choice: { type: 'tool', name: 'Read' }, tools: [{ name: 'Read' }], messages: task,
  });
  assert.equal(response.headers.get('x-router-provider'), 'kimi');
  assert.equal(response.headers.get('x-router-source'), 'evidence');
  await response.text();
  assert.equal(calls.at(-1).body.model, 'kimi-k3.1-pro');
  assert.deepEqual(calls.at(-1).body.thinking, { type: 'disabled' });

  // Preview names both the role and the provider. The escalated task stays on
  // the escalation provider, so a fresh task shows the default.
  const otherTask = [{ role: 'user', content: '写一个单元测试' }];
  const preview = await (await fetch(`${url}/v1/router/preview`, {
    method: 'POST', headers: auth, body: JSON.stringify({ model: 'auto', stream: true, messages: otherTask }),
  })).json();
  assert.equal(preview.role, 'default');
  assert.equal(preview.provider, 'minimax');
  assert.equal(preview.model, 'MiniMax-M4');
  state = await (await fetch(`${url}/v1/router/state`, { headers: auth })).json();
  assert.equal(state.states.length, 1, 'preview must not create state');
  assert.equal(state.states[0].phase, 'escalation');
  // A preview sample without `stream` still previews an interactive turn.
  const nonStreaming = await (await fetch(`${url}/v1/router/preview`, {
    method: 'POST', headers: auth, body: JSON.stringify({ model: 'auto', messages: otherTask }),
  })).json();
  assert.equal(nonStreaming.role, 'default');
  assert.equal(nonStreaming.provider, 'minimax');
});

test('an unconfigured role is a configuration error, not a crash', async t => {
  const calls = [];
  const minimax = await mockProvider('minimax', calls);
  const config = {
    router: { token: 'local-test-token' },
    routing: { roles: { default: 'minimax', escalation: 'kimi' } },
    providers: { minimax: { baseUrl: minimax.url, model: 'MiniMax-M4', apiKey: 'm-secret' } },
  };
  const router = http.createServer(createHandler(config));
  const port = await listen(router);
  t.after(async () => { await close(router); await close(minimax.server); });
  const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { authorization: 'Bearer local-test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: '[kimi] 写报告' }] }),
  });
  assert.equal(response.status, 503);
  assert.match((await response.json()).error.message, /No provider configured for role escalation/);
  assert.equal(calls.length, 0);
});
