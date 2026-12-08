import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHandler } from '../src/handler.mjs';
import { adaptBodyForProvider } from '../src/providers.mjs';
import { costOfUsage, isDeepSeekPeak, switchCost } from '../src/pricing.mjs';
import { inferStage } from '../src/stage.mjs';

const listen = server => new Promise(resolve => {
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});
const close = server => new Promise(resolve => {
  server.closeAllConnections();
  server.close(resolve);
});

async function mockProvider(name, calls, { usage = null, status = 200, headers = {} } = {}) {
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    calls.push({ name, body, authorization: req.headers.authorization });
    res.statusCode = status;
    res.setHeader('content-type', 'application/json');
    for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
    if (status >= 400) {
      res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'rate limited' } }));
      return;
    }
    res.end(JSON.stringify({
      id: `msg_${name}`,
      model: body.model,
      provider: name,
      ...(usage ? { usage } : {}),
    }));
  });
  const port = await listen(server);
  return { server, url: `http://127.0.0.1:${port}` };
}

function configFor(deepseek, minimax, kimi, threeModel = {}, extra = {}) {
  return {
    router: { token: 'local-test-token' },
    routing: {
      semanticTriage: false,
      threeModel: {
        enabled: true,
        shadow: false,
        minStageRequests: 1,
        maxSwitchesPerStage: 1,
        switchCooldownRequests: 0,
        probationRequests: 1,
        ...threeModel,
      },
      ...extra,
    },
    providers: {
      deepseek: { baseUrl: deepseek.url, model: 'deepseek-flash', apiKey: 'ds-secret' },
      minimax: { baseUrl: minimax.url, model: 'MiniMax-M4', apiKey: 'mm-secret' },
      kimi: { baseUrl: kimi.url, model: 'kimi-k3.1-pro', apiKey: 'kimi-secret' },
    },
  };
}

test('MiniMax and Kimi request adaptation removes fields their APIs reject', () => {
  const body = {
    model: 'auto',
    thinking: { type: 'disabled' },
    tool_choice: { type: 'any' },
    temperature: 0.2,
    top_p: 0.9,
    top_k: 5,
    stop_sequences: ['STOP'],
    context_management: { edits: [] },
    output_config: { effort: 'xhigh' },
    messages: [{ role: 'user', content: 'hi' }],
  };
  const minimax = adaptBodyForProvider(body, 'minimax', { model: 'MiniMax-M4' });
  assert.equal(minimax.model, 'MiniMax-M4');
  assert.equal(minimax.thinking, undefined);
  assert.equal(minimax.tool_choice, undefined);
  for (const field of ['temperature', 'top_p', 'top_k', 'stop_sequences', 'context_management']) {
    assert.equal(minimax[field], undefined, `${field} is stripped for MiniMax`);
  }
  assert.deepEqual(minimax.output_config, { effort: 'xhigh' });

  const auto = adaptBodyForProvider({ ...body, model: 'auto', thinking: undefined, tool_choice: 'auto' }, 'minimax', { model: 'MiniMax-M4' });
  assert.equal(auto.tool_choice, 'auto');

  const kimi = adaptBodyForProvider({ ...body, output_config: { effort: 'high', format: { type: 'json' } } }, 'kimi', { model: 'kimi-k3.1-pro' });
  assert.equal(kimi.reasoning_effort, 'high');
  assert.deepEqual(kimi.output_config, { format: { type: 'json' } });
  assert.equal(kimi.thinking, undefined);
});

test('price book distinguishes DeepSeek peak hours and prices cache rebuilds', () => {
  const peak = Date.UTC(2026, 11, 8, 2, 0, 0); // Tuesday 02:00 UTC
  const offPeak = Date.UTC(2026, 11, 8, 5, 0, 0); // Tuesday 05:00 UTC
  assert.equal(isDeepSeekPeak(peak), true);
  assert.equal(isDeepSeekPeak(offPeak), false);

  const usage = { input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  assert.equal(costOfUsage('deepseek', usage, { at: peak }).usd, 1.5);
  assert.equal(costOfUsage('deepseek', usage, { at: offPeak }).usd, 0.75);
  assert.equal(costOfUsage('minimax', usage).usd, 3.9);
  assert.equal(costOfUsage('kimi', usage).usd, 12);

  // 200k context into Kimi: $2 miss + $2 cache write per MTok.
  assert.equal(switchCost('kimi', 200_000), 0.8);
  assert.equal(switchCost('minimax', 200_000), 0.16);
});

test('stage inference is conservative and evidence-driven', () => {
  assert.equal(inferStage({ text: '设计跨文件接口，统一三个模块的字段语义', interactive: true }).stage, 'design');
  assert.equal(inferStage({ text: '依赖冲突，构建时报找不到动态库', interactive: true }).stage, 'terminal_diag');
  assert.equal(inferStage({ text: '普通问题', interactive: false }).stage, 'unknown');
  assert.equal(inferStage({
    text: '看看实现',
    interactive: true,
    recovery: { toolCalls: 2, readOnlyCalls: 2, mutatingCalls: 0, verificationCalls: 0, failedVerifications: 0 },
  }).stage, 'locate');
  assert.equal(inferStage({
    text: '跑回归',
    interactive: true,
    recovery: { toolCalls: 1, readOnlyCalls: 0, mutatingCalls: 0, verificationCalls: 1, failedVerifications: 0 },
  }).stage, 'verify');
  assert.equal(inferStage({
    text: '依赖冲突，构建时报找不到动态库',
    interactive: true,
    recovery: { toolCalls: 1, verificationCalls: 1, failedVerifications: 1, readOnlyCalls: 0, mutatingCalls: 0 },
  }).stage, 'terminal_diag');
  assert.equal(inferStage({
    text: '依赖冲突，构建时报找不到动态库',
    interactive: true,
    recovery: {
      toolCalls: 2, verificationCalls: 1, failedVerifications: 0, successfulVerifications: 1,
      readOnlyCalls: 0, mutatingCalls: 1, lastToolKind: 'verification',
    },
  }).stage, 'verify', 'a clean verification releases a terminal-diagnosis task');
});

test('design work opens on MiniMax and the adapted body is what the upstream receives', async t => {
  const calls = [];
  const deepseek = await mockProvider('deepseek', calls);
  const minimax = await mockProvider('minimax', calls);
  const kimi = await mockProvider('kimi', calls);
  const router = http.createServer(createHandler(configFor(deepseek, minimax, kimi)));
  const port = await listen(router);
  t.after(async () => { await close(router); await close(deepseek.server); await close(minimax.server); await close(kimi.server); });

  const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { authorization: 'Bearer local-test-token', 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'auto',
      stream: true,
      thinking: { type: 'disabled' },
      tool_choice: { type: 'any' },
      temperature: 0.3,
      output_config: { effort: 'xhigh' },
      messages: [{ role: 'user', content: '设计并实现跨文件的接口层，统一字段语义' }],
    }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-router-provider'), 'minimax');
  assert.equal(response.headers.get('x-router-stage'), 'design');
  assert.equal(response.headers.get('x-router-shadow'), 'false');
  await response.text();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'minimax');
  assert.equal(calls[0].authorization, 'Bearer mm-secret');
  assert.equal(calls[0].body.model, 'MiniMax-M4');
  assert.equal(calls[0].body.thinking, undefined);
  assert.equal(calls[0].body.tool_choice, undefined);
  assert.equal(calls[0].body.temperature, undefined);
  assert.deepEqual(calls[0].body.output_config, { effort: 'xhigh' });
});

test('a verified stage returns to DeepSeek after MiniMax design work', async t => {
  const calls = [];
  const deepseek = await mockProvider('deepseek', calls);
  const minimax = await mockProvider('minimax', calls);
  const kimi = await mockProvider('kimi', calls);
  const router = http.createServer(createHandler(configFor(deepseek, minimax, kimi)));
  const port = await listen(router);
  t.after(async () => { await close(router); await close(deepseek.server); await close(minimax.server); await close(kimi.server); });
  const post = messages => fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { authorization: 'Bearer local-test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'auto', stream: true, messages }),
  });
  const task = [{ role: 'user', content: '设计并实现跨文件的接口层，统一字段语义' }];

  let response = await post(task);
  assert.equal(response.headers.get('x-router-provider'), 'minimax');
  await response.text();

  response = await post(task);
  assert.equal(response.headers.get('x-router-provider'), 'minimax', 'same stage stays on MiniMax');
  await response.text();

  const verified = [
    ...task,
    { role: 'assistant', content: [{ type: 'tool_use', id: 'test-1', name: 'Bash', input: { command: 'pytest -q' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'test-1', content: 'all tests passed', is_error: false }] },
  ];
  response = await post(verified);
  assert.equal(response.headers.get('x-router-stage'), 'verify');
  assert.equal(response.headers.get('x-router-provider'), 'deepseek');
  assert.equal(response.headers.get('x-router-switch'), '1');
  await response.text();
  assert.equal(calls.at(-1).name, 'deepseek');

  response = await post(verified);
  assert.equal(response.headers.get('x-router-provider'), 'deepseek', 'the new stage is sticky');
  await response.text();
});

test('a clean verification releases a terminal-diagnosis task from Kimi', async t => {
  const calls = [];
  const deepseek = await mockProvider('deepseek', calls);
  const minimax = await mockProvider('minimax', calls);
  const kimi = await mockProvider('kimi', calls);
  const router = http.createServer(createHandler(configFor(deepseek, minimax, kimi)));
  const port = await listen(router);
  t.after(async () => { await close(router); await close(deepseek.server); await close(minimax.server); await close(kimi.server); });
  const post = messages => fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { authorization: 'Bearer local-test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'auto', stream: true, messages }),
  });
  const task = [{ role: 'user', content: '依赖冲突，构建时报找不到动态库，修好后回归' }];

  let response = await post(task);
  assert.equal(response.headers.get('x-router-provider'), 'kimi');
  assert.equal(response.headers.get('x-router-stage'), 'terminal_diag');
  await response.text();

  const verified = [
    ...task,
    { role: 'assistant', content: [{ type: 'tool_use', id: 'build-1', name: 'Bash', input: { command: 'make test' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'build-1', content: 'all tests passed', is_error: false }] },
  ];
  response = await post(verified);
  assert.equal(response.headers.get('x-router-stage'), 'verify');
  assert.equal(response.headers.get('x-router-provider'), 'deepseek');
  assert.equal(response.headers.get('x-router-switch'), '1');
  await response.text();
  assert.equal(calls.at(-1).name, 'deepseek');
});

test('three-model failures log provider observations with retry metadata', async t => {
  const calls = [];
  const deepseek = await mockProvider('deepseek', calls);
  const minimax = await mockProvider('minimax', calls);
  const kimi = await mockProvider('kimi', calls, {
    status: 429,
    headers: { 'retry-after': '2', 'x-request-id': 'upstream-kimi-429' },
  });
  const router = http.createServer(createHandler(configFor(deepseek, minimax, kimi)));
  const port = await listen(router);
  t.after(async () => { await close(router); await close(deepseek.server); await close(minimax.server); await close(kimi.server); });

  const lines = [];
  const original = console.log;
  console.log = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { authorization: 'Bearer local-test-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'auto', stream: true,
        messages: [{ role: 'user', content: '依赖冲突，构建时报找不到动态库' }],
      }),
    });
    assert.equal(response.status, 429);
    await response.text();
  } finally {
    console.log = original;
  }

  const events = lines.map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  const observation = events.find(entry => entry.event === 'provider_observation');
  assert.ok(observation, 'three-model mode uses provider_observation');
  assert.equal(observation.mode, 'three_model');
  assert.equal(observation.outcome, 'availability_failure');
  assert.equal(observation.retryAfterMs, 2000);
  assert.equal(observation.upstreamRequestId, 'upstream-kimi-429');
  assert.equal(events.some(entry => entry.event === 'deescalation_probe_outcome'), false);

  const complete = events.find(entry => entry.event === 'request_complete');
  assert.ok(complete.time);
  assert.equal(complete.retryAfterMs, 2000);
  assert.equal(complete.upstreamRequestId, 'upstream-kimi-429');
});

test('shadow mode records the target but keeps the current model', async t => {
  const calls = [];
  const deepseek = await mockProvider('deepseek', calls);
  const minimax = await mockProvider('minimax', calls);
  const kimi = await mockProvider('kimi', calls);
  const config = configFor(deepseek, minimax, kimi, { shadow: true });
  const router = http.createServer(createHandler(config));
  const port = await listen(router);
  t.after(async () => { await close(router); await close(deepseek.server); await close(minimax.server); await close(kimi.server); });

  const lines = [];
  const original = console.log;
  console.log = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { authorization: 'Bearer local-test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: '设计并实现跨文件的接口层' }] }),
    });
    assert.equal(response.headers.get('x-router-provider'), 'deepseek');
    assert.equal(response.headers.get('x-router-shadow'), 'true');
    assert.equal(response.headers.get('x-router-target'), 'minimax');
    await response.text();
  } finally {
    console.log = original;
  }
  const decision = lines.map(line => { try { return JSON.parse(line); } catch { return null; } })
    .find(entry => entry?.event === 'route_decision');
  assert.equal(decision.threeModelWouldSwitch, true);
  assert.equal(decision.threeModelSwitched, false);
  assert.equal(decision.threeModelTarget, 'minimax');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'deepseek');
});

test('turning shadow mode off reviews the observed stage once', async t => {
  const calls = [];
  const deepseek = await mockProvider('deepseek', calls);
  const minimax = await mockProvider('minimax', calls);
  const kimi = await mockProvider('kimi', calls);
  const config = configFor(deepseek, minimax, kimi, { shadow: true });
  const router = http.createServer(createHandler(config));
  const port = await listen(router);
  t.after(async () => { await close(router); await close(deepseek.server); await close(minimax.server); await close(kimi.server); });
  const post = () => fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { authorization: 'Bearer local-test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: '设计并实现跨文件的接口层' }] }),
  });

  let response = await post();
  assert.equal(response.headers.get('x-router-provider'), 'deepseek');
  await response.text();

  config.routing.threeModel.shadow = false;
  response = await post();
  assert.equal(response.headers.get('x-router-provider'), 'minimax');
  assert.equal(response.headers.get('x-router-switch'), '1');
  await response.text();
  assert.equal(calls.at(-1).name, 'minimax');
});

test('a failed switch returns to the previous model and cools the edge', async t => {
  const calls = [];
  let failDeepseek = false;
  const deepseek = await mockProvider('deepseek', calls);
  const original = deepseek.server.listeners('request')[0];
  deepseek.server.removeListener('request', original);
  deepseek.server.on('request', async (req, res) => {
    if (failDeepseek) {
      for await (const chunk of req) { /* drain */ }
      res.statusCode = 400;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'bad field' } }));
      return;
    }
    original(req, res);
  });
  const minimax = await mockProvider('minimax', calls);
  const kimi = await mockProvider('kimi', calls);
  const router = http.createServer(createHandler(configFor(deepseek, minimax, kimi)));
  const port = await listen(router);
  t.after(async () => { await close(router); await close(deepseek.server); await close(minimax.server); await close(kimi.server); });
  const post = messages => fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { authorization: 'Bearer local-test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'auto', stream: true, messages }),
  });
  const task = [{ role: 'user', content: '设计并实现跨文件的接口层，统一字段语义' }];
  const verified = [
    ...task,
    { role: 'assistant', content: [{ type: 'tool_use', id: 'test-1', name: 'Bash', input: { command: 'pytest -q' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'test-1', content: 'all tests passed', is_error: false }] },
  ];

  let response = await post(task);
  assert.equal(response.headers.get('x-router-provider'), 'minimax');
  await response.text();

  failDeepseek = true;
  response = await post(verified);
  assert.equal(response.headers.get('x-router-provider'), 'deepseek');
  assert.equal(response.status, 400);
  await response.text();

  failDeepseek = false;
  response = await post(verified);
  assert.equal(response.headers.get('x-router-provider'), 'minimax', 'the failed switch returns to the previous model');
  assert.equal(response.headers.get('x-router-switch'), '1');
  await response.text();
  assert.equal(calls.at(-1).name, 'minimax');
});

test('a task over its configured cost cap is refused before the upstream call', async t => {
  const calls = [];
  const usage = { input_tokens: 10_000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const deepseek = await mockProvider('deepseek', calls, { usage });
  const minimax = await mockProvider('minimax', calls, { usage });
  const kimi = await mockProvider('kimi', calls, { usage });
  const config = configFor(deepseek, minimax, kimi, { maxCostPerTask: 0.000001 });
  const router = http.createServer(createHandler(config));
  const port = await listen(router);
  t.after(async () => { await close(router); await close(deepseek.server); await close(minimax.server); await close(kimi.server); });

  const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { authorization: 'Bearer local-test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: '设计并实现跨文件的接口层' }] }),
  });
  assert.equal(response.status, 429);
  const body = await response.json();
  assert.equal(body.error.type, 'budget_exceeded');
  assert.equal(calls.length, 0);
});

test('count_tokens never spends budget or trips the cap', async t => {
  const calls = [];
  const deepseek = await mockProvider('deepseek', calls);
  const minimax = await mockProvider('minimax', calls);
  const kimi = await mockProvider('kimi', calls);
  const config = configFor(deepseek, minimax, kimi, { maxCostPerTask: 0.000001 });
  const router = http.createServer(createHandler(config));
  const port = await listen(router);
  t.after(async () => { await close(router); await close(deepseek.server); await close(minimax.server); await close(kimi.server); });

  const response = await fetch(`http://127.0.0.1:${port}/v1/messages/count_tokens`, {
    method: 'POST',
    headers: { authorization: 'Bearer local-test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: '设计并实现跨文件的接口层' }] }),
  });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1, 'the auxiliary call still reaches an upstream');
});

test('a repeated blocker switches only after stage residency is served and the switch budget allows it', async t => {
  const calls = [];
  const deepseek = await mockProvider('deepseek', calls);
  const minimax = await mockProvider('minimax', calls);
  const kimi = await mockProvider('kimi', calls);
  const config = configFor(deepseek, minimax, kimi, { minStageRequests: 2, stallConfirmations: 2 });
  const router = http.createServer(createHandler(config));
  const port = await listen(router);
  t.after(async () => { await close(router); await close(deepseek.server); await close(minimax.server); await close(kimi.server); });
  const post = (messages, model = 'auto') => fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { authorization: 'Bearer local-test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model, stream: true, messages }),
  });
  const task = [{ role: 'user', content: '设计并实现跨文件的接口层，统一字段语义' }];
  const failing = [
    ...task,
    { role: 'assistant', content: [{ type: 'tool_use', id: 'test-1', name: 'Bash', input: { command: 'pytest -q' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'test-1', content: 'AssertionError: expected 1', is_error: true }] },
  ];

  // Force the first request onto DeepSeek without an explicit prompt marker.
  let response = await post(task, 'deepseek');
  assert.equal(response.headers.get('x-router-provider'), 'deepseek');
  await response.text();

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    response = await post(failing);
    await response.text();
  }
  assert.equal(response.headers.get('x-router-provider'), 'minimax', 'same blocker after residency switches to the design model');
  assert.equal(response.headers.get('x-router-switch'), '1');
  assert.equal(calls.at(-1).name, 'minimax');
});

test('maxSwitchesPerStage blocks the stalled switch', async t => {
  const calls = [];
  const deepseek = await mockProvider('deepseek', calls);
  const minimax = await mockProvider('minimax', calls);
  const kimi = await mockProvider('kimi', calls);
  const config = configFor(deepseek, minimax, kimi, { minStageRequests: 2, maxSwitchesPerStage: 0 });
  const router = http.createServer(createHandler(config));
  const port = await listen(router);
  t.after(async () => { await close(router); await close(deepseek.server); await close(minimax.server); await close(kimi.server); });
  const post = (messages, model = 'auto') => fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { authorization: 'Bearer local-test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model, stream: true, messages }),
  });
  const task = [{ role: 'user', content: '设计并实现跨文件的接口层，统一字段语义' }];
  const failing = [
    ...task,
    { role: 'assistant', content: [{ type: 'tool_use', id: 'test-1', name: 'Bash', input: { command: 'pytest -q' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'test-1', content: 'AssertionError: expected 1', is_error: true }] },
  ];

  let response = await post(task, 'deepseek');
  await response.text();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    response = await post(failing);
    await response.text();
  }
  assert.equal(response.headers.get('x-router-provider'), 'deepseek');
  assert.equal(response.headers.get('x-router-switch'), '0');
});

test('explicit [minimax] selection wins and is adapted', async t => {
  const calls = [];
  const deepseek = await mockProvider('deepseek', calls);
  const minimax = await mockProvider('minimax', calls);
  const kimi = await mockProvider('kimi', calls);
  const router = http.createServer(createHandler(configFor(deepseek, minimax, kimi)));
  const port = await listen(router);
  t.after(async () => { await close(router); await close(deepseek.server); await close(minimax.server); await close(kimi.server); });

  const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { authorization: 'Bearer local-test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: '[minimax] 随便问一句' }] }),
  });
  assert.equal(response.headers.get('x-router-provider'), 'minimax');
  assert.equal(response.headers.get('x-router-source'), 'explicit');
  await response.text();
  assert.equal(calls.at(-1).name, 'minimax');
});

test('completed usage is priced and exported', async t => {
  const calls = [];
  const usage = { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const deepseek = await mockProvider('deepseek', calls, { usage });
  const minimax = await mockProvider('minimax', calls, { usage });
  const kimi = await mockProvider('kimi', calls, { usage });
  const router = http.createServer(createHandler(configFor(deepseek, minimax, kimi)));
  const port = await listen(router);
  t.after(async () => { await close(router); await close(deepseek.server); await close(minimax.server); await close(kimi.server); });

  const lines = [];
  const original = console.log;
  console.log = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { authorization: 'Bearer local-test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: '设计并实现跨文件的接口层' }] }),
    });
    await response.text();
  } finally {
    console.log = original;
  }
  const complete = lines.map(line => { try { return JSON.parse(line); } catch { return null; } })
    .find(entry => entry?.event === 'request_complete' && entry.provider === 'minimax');
  assert.ok(complete.costUsd > 0);
  assert.equal(complete.contextTokens, 1000);
  assert.ok(complete.time, 'request_complete carries its timestamp');
  assert.equal(complete.retryAfterMs, null);

  const decision = lines.map(line => { try { return JSON.parse(line); } catch { return null; } })
    .find(entry => entry?.event === 'route_decision');
  assert.equal(decision.purpose, 'main');
  assert.equal(decision.interactive, true);
  assert.ok(decision.stageReasons.length > 0);
  assert.equal(decision.stageSignals.toolCalls, 0);
  assert.equal(decision.threeModelTransition, 'switch');

  const metrics = await (await fetch(`http://127.0.0.1:${port}/metrics`, {
    headers: { authorization: 'Bearer local-test-token' },
  })).text();
  assert.match(metrics, /claude_router_cost_microusd_total\{model="MiniMax-M4",provider="minimax",purpose="main"\} [1-9]/);
});
