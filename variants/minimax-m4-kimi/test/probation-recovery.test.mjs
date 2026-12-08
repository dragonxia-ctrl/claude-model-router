import test from 'node:test';
import assert from 'node:assert/strict';
import { createDecisionEngine } from '../src/decision-engine.mjs';

const VERIFIED = { long_horizon: { enabled: true, gap: { default: 40, escalation: 70, sameHarness: true } } };

const TASK = '自主完成一个端到端完整项目';

function config(policy = {}) {
  return {
    routing: {
      semanticTriage: false,
      categories: VERIFIED,
      deescalation: {
        noBenefitRequests: 0,
        minEscalationRequests: 1,
        probeRequests: 1,
        probationRequests: 2,
        maxAttempts: 5,
        maxBackoffRequests: 16,
        minRecentToolCalls: 0,
        windowRequests: 100,
        windowToolCalls: 100,
        windowMs: 600_000,
        ...policy,
      },
    },
    providers: {
      deepseek: { baseUrl: 'https://ds.invalid', model: 'ds', apiKey: 'dummy' },
      kimi: { baseUrl: 'https://k.invalid', model: 'k', apiKey: 'dummy' },
    },
  };
}

function followUp(messages, text = '继续') {
  return [...messages, { role: 'assistant', content: '本阶段已完成' }, { role: 'user', content: text }];
}

function failedRead(messages, id) {
  return [
    ...messages,
    { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: `${id}.js` } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'permission denied', is_error: true }] },
  ];
}

function cleanRead(messages, id) {
  return [
    ...messages,
    { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: `${id}.js` } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
  ];
}

async function plan(engine, messages) {
  const result = await engine.resolve({ model: 'auto', stream: true, messages }, { semantic: false });
  engine.remember(result.decision, result.state);
  return result;
}

async function round(engine, messages, record = { outcome: 'success' }) {
  const result = await engine.resolve({ model: 'auto', stream: true, messages }, { semantic: false });
  engine.remember(result.decision, result.state);
  const observed = engine.observe(result.decision, record);
  const stateNow = engine.routingState().find(state => state.taskKey === result.decision.taskKey);
  return { ...result, observed, stateNow };
}

test('probe success preserves attempts and a failed probation escalates backoff', async () => {
  const engine = createDecisionEngine(() => config({
    minEscalationRequests: 4,
    probeRequests: 1,
    probationRequests: 2,
    maxBackoffRequests: 16,
  }));
  const messages = [{ role: 'user', content: TASK }];
  await round(engine, messages); // Kimi request 1
  for (let i = 0; i < 3; i += 1) await round(engine, messages); // residency

  const checkpoint = followUp(messages);
  const started = await plan(engine, checkpoint);
  assert.equal(started.transition.outcome, 'probe_started');

  const failedProbe = await round(engine, checkpoint, {
    outcome: 'upstream_4xx', httpStatus: 400, errorKind: 'http_400',
  });
  assert.equal(failedProbe.observed.outcome, 'probe_invalid_request');
  assert.equal(failedProbe.stateNow.attempts, 1);
  assert.equal(failedProbe.stateNow.requiredEscalationRequests, 8);

  // Serve the eight Kimi requests required by the first backoff.
  for (let i = 0; i < 8; i += 1) await round(engine, checkpoint);

  const nextCheckpoint = followUp(checkpoint);
  const restarted = await plan(engine, nextCheckpoint);
  assert.equal(restarted.transition.outcome, 'probe_started');

  const probe = await round(engine, nextCheckpoint);
  assert.equal(probe.observed.outcome, 'probe_succeeded');
  assert.equal(probe.stateNow.probation, true);
  assert.equal(probe.stateNow.recovered, false);
  assert.equal(probe.stateNow.attempts, 1, 'a successful probe must not reset attempts');

  const failedVerification = [
    ...nextCheckpoint,
    { role: 'assistant', content: [{ type: 'tool_use', id: 'verify-1', name: 'Bash', input: { command: 'npm test' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'verify-1', content: 'FAIL suite', is_error: true }] },
  ];
  const relapsed = await round(engine, failedVerification);
  assert.equal(relapsed.transition.outcome, 'probation_relapsed');
  assert.equal(relapsed.stateNow.attempts, 2);
  assert.equal(relapsed.stateNow.requiredEscalationRequests, 16);
});

test('probation needs consecutive clean requests and only then resets attempts', async () => {
  const engine = createDecisionEngine(() => config({ probationRequests: 3 }));
  const messages = [{ role: 'user', content: TASK }];
  await round(engine, messages);

  const checkpoint = followUp(messages);
  assert.equal((await plan(engine, checkpoint)).transition.outcome, 'probe_started');
  const probe = await round(engine, checkpoint);
  assert.equal(probe.observed.outcome, 'probe_succeeded');
  assert.equal(probe.stateNow.probation, true);

  let result = await round(engine, checkpoint);
  assert.equal(result.transition.outcome, 'probation');
  assert.equal(result.stateNow.probationClean, 1);
  assert.equal(result.stateNow.recovered, false);

  // A transport failure breaks the streak but is not quality evidence and does
  // not consume a bounded attempt.
  result = await round(engine, checkpoint, { outcome: 'upstream_5xx', httpStatus: 503 });
  assert.equal(result.observed.outcome, 'probation_request_failed');
  assert.equal(result.stateNow.probationClean, 0);
  assert.equal(result.stateNow.attempts, 0);

  for (let i = 1; i <= 2; i += 1) {
    result = await round(engine, checkpoint);
    assert.equal(result.stateNow.probationClean, i);
    assert.equal(result.stateNow.recovered, false);
  }

  result = await round(engine, checkpoint);
  assert.equal(result.transition.outcome, 'probation_ready');
  assert.equal(result.observed.outcome, 'probation_passed');
  assert.equal(result.stateNow.recovered, true);
  assert.equal(result.stateNow.probation, false);
  assert.equal(result.stateNow.attempts, 0);

  result = await round(engine, checkpoint);
  assert.equal(result.decision.source, 'deescalated');
});

test('a chronic task needs consecutive clean checkpoints before probing', async () => {
  const active = config({
    minEscalationRequests: 1,
    probeRequests: 1,
    probationRequests: 1,
    windowToolCalls: 2,
    minRecentToolCalls: 2,
    chronicFailureThreshold: 2,
    chronicRepeatedErrorGroups: 2,
    chronicConsecutiveFailures: 99,
  });
  // This test is about chronic recovery, not about evidence thresholds: two
  // repeated error signatures must be enough to escalate.
  active.routing.evidence = { repeatedErrorGroups: 1 };
  const engine = createDecisionEngine(() => active);
  let messages = [{ role: 'user', content: TASK }];
  messages = failedRead(messages, 'fail-1');
  messages = failedRead(messages, 'fail-2');
  assert.equal((await round(engine, messages)).decision.provider, 'escalation');

  messages = cleanRead(messages, 'ok-1');
  messages = cleanRead(messages, 'ok-2');
  let result = await round(engine, messages);
  assert.equal(result.transition.outcome, 'recovery_stabilizing');
  assert.equal(result.audit.chronic, true);
  assert.equal(result.audit.cleanStreak, 1);

  messages = cleanRead(messages, 'ok-3');
  messages = cleanRead(messages, 'ok-4');
  result = await round(engine, messages);
  assert.equal(result.transition.outcome, 'probe_started');
  assert.equal(result.transition.cleanStreak, 2);
  assert.equal(result.audit.cleanStreak, 0, 'starting the probe clears the checkpoint streak');
});

test('fault-injected probe failures use the availability and invalid-request paths', async () => {
  const cases = [
    [{ outcome: 'upstream_5xx', httpStatus: 503 }, 'probe_unavailable', 0, 1],
    [{ outcome: 'upstream_4xx', httpStatus: 429 }, 'probe_unavailable', 0, 1],
    [{ outcome: 'upstream_error', errorKind: 'timeout' }, 'probe_unavailable', 0, 1],
    [{ outcome: 'upstream_error', errorKind: 'connection' }, 'probe_unavailable', 0, 1],
    [{ outcome: 'stream_error', errorKind: 'stream_error' }, 'probe_unavailable', 0, 1],
    [{ outcome: 'upstream_4xx', httpStatus: 400, errorKind: 'http_400' }, 'probe_invalid_request', 1, 0],
  ];
  for (const [record, outcome, attempts, availabilityFailures] of cases) {
    const engine = createDecisionEngine(() => config({ probeRequests: 2 }));
    const messages = [{ role: 'user', content: TASK }];
    await round(engine, messages);
    const checkpoint = followUp(messages);
    assert.equal((await round(engine, checkpoint)).transition.outcome, 'probe_started');
    const result = await round(engine, checkpoint, record);
    assert.equal(result.observed.outcome, outcome, JSON.stringify(record));
    assert.equal(result.stateNow.attempts, attempts, JSON.stringify(record));
    assert.equal(result.stateNow.availabilityFailures, availabilityFailures, JSON.stringify(record));
    assert.equal(result.stateNow.phase, 'escalation');
  }
});
