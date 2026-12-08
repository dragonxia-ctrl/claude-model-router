import test from 'node:test';
import assert from 'node:assert/strict';
import { createDecisionEngine } from '../src/decision-engine.mjs';
import { rolesFor, roleForProvider, roleProviders, providerForRole } from '../src/roles.mjs';

test('roles default to the v1.6.3 pair and name providers from the config', () => {
  assert.deepEqual(rolesFor({}), { default: 'deepseek', escalation: 'kimi', auxiliary: 'deepseek' });
  assert.deepEqual(rolesFor({ routing: { roles: { default: 'minimax', escalation: 'kimi' } } }), {
    default: 'minimax', escalation: 'kimi', auxiliary: 'minimax',
  });
  const config = { routing: { roles: { default: 'minimax', escalation: 'kimi', auxiliary: 'minimax-flash' } } };
  assert.equal(providerForRole(config, 'auxiliary'), 'minimax-flash');
  assert.equal(roleForProvider(config, 'kimi'), 'escalation');
  assert.equal(roleForProvider(config, 'minimax'), 'default');
  assert.equal(roleForProvider(config, 'deepseek'), null);
  assert.equal(roleForProvider(config, ''), null);
  assert.deepEqual(roleProviders(config), ['minimax', 'kimi', 'minimax-flash']);
  assert.deepEqual(roleProviders({ routing: { roles: { default: 'minimax', escalation: 'kimi' } } }), ['minimax', 'kimi']);
});

const VERIFIED = { long_horizon: { enabled: true, gap: { default: 40, escalation: 70, sameHarness: true } } };
const TASK = '自主完成一个端到端完整项目';

function config(policy = {}) {
  return {
    routing: {
      semanticTriage: false,
      categories: VERIFIED,
      deescalation: {
        minEscalationRequests: 1,
        probeRequests: 1,
        probationRequests: 1,
        minRecentToolCalls: 0,
        windowRequests: 100,
        windowToolCalls: 100,
        windowMs: 600_000,
        noBenefitRequests: 4,
        ...policy,
      },
    },
    providers: {
      deepseek: { baseUrl: 'https://ds.invalid', model: 'ds', apiKey: 'dummy', maxOutput: 262_144 },
      kimi: { baseUrl: 'https://k.invalid', model: 'k', apiKey: 'dummy', maxOutput: 1_048_576 },
    },
  };
}

async function round(engine, messages, extra = {}) {
  const result = await engine.resolve({ model: 'auto', stream: true, messages, ...extra }, { semantic: false });
  engine.remember(result.decision, result.state);
  engine.observe(result.decision, { outcome: 'success' });
  return result;
}

function failedRead(messages, id) {
  return [
    ...messages,
    { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: `${id}.js` } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'permission denied', is_error: true }] },
  ];
}

test('escalation that does not help returns the task to the default provider for good', async () => {
  const engine = createDecisionEngine(() => config());
  let messages = [{ role: 'user', content: TASK }];
  const first = await round(engine, messages);
  assert.equal(first.decision.provider, 'escalation');

  // Four requests on the escalation provider, each with a fresh tool failure:
  // the recent window never clears, so the escalation is not paying for itself.
  let result;
  for (let i = 1; i <= 3; i += 1) {
    messages = failedRead(messages, `fail-${i}`);
    result = await round(engine, messages);
    assert.equal(result.decision.provider, 'escalation', `request ${i + 1}`);
  }
  messages = failedRead(messages, 'fail-4');
  result = await round(engine, messages);
  assert.equal(result.decision.provider, 'default');
  assert.equal(result.decision.source, 'no_benefit');
  assert.equal(result.transition.outcome, 'no_benefit');
  assert.equal(result.transition.escalationRequests, 4);
  assert.equal(engine.routingState()[0].noBenefit, true);

  // The same evidence does not escalate again.
  messages = failedRead(messages, 'fail-5');
  result = await round(engine, messages);
  assert.equal(result.decision.provider, 'default');
  assert.equal(result.decision.source, 'no_benefit');
  assert.equal(result.transition, null);

  // A request the default provider cannot serve still escalates.
  result = await round(engine, messages, { max_tokens: 400_000 });
  assert.equal(result.decision.provider, 'escalation');
  assert.equal(result.decision.hardCapability, true);
});

test('a clean window on the escalation provider is not mistaken for no benefit', async () => {
  const engine = createDecisionEngine(() => config());
  let messages = [{ role: 'user', content: TASK }];
  await round(engine, messages);
  for (let i = 1; i <= 6; i += 1) {
    messages = [
      ...messages,
      { role: 'assistant', content: [{ type: 'tool_use', id: `ok-${i}`, name: 'Read', input: { file_path: `ok-${i}.js` } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: `ok-${i}`, content: 'ok' }] },
    ];
    const result = await round(engine, messages);
    assert.equal(result.decision.provider, 'escalation');
    assert.notEqual(result.transition?.outcome, 'no_benefit');
  }
  assert.equal(engine.routingState()[0].noBenefit, false);
});

test('the no-benefit exit can be switched off', async () => {
  const engine = createDecisionEngine(() => config({ noBenefitRequests: 0 }));
  let messages = [{ role: 'user', content: TASK }];
  await round(engine, messages);
  for (let i = 1; i <= 6; i += 1) {
    messages = failedRead(messages, `fail-${i}`);
    const result = await round(engine, messages);
    assert.equal(result.decision.provider, 'escalation');
  }
  assert.equal(engine.routingState()[0].noBenefit, false);
});
