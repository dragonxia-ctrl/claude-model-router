import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyRequest } from '../src/classifier.mjs';
import { EVIDENCE_DEFAULTS, evidenceSettings, progressEscalations, scaleEvidence } from '../src/progress.mjs';

function conversation(steps, prefix = '') {
  const messages = [{ role: 'user', content: `修复实现并验证结果${prefix}` }];
  steps.forEach((step, index) => {
    messages.push({ role: 'assistant', content: [{ type: 'tool_use', id: `call-${index}`, name: step.name, input: step.input }] });
    messages.push({ role: 'user', content: [{
      type: 'tool_result', tool_use_id: `call-${index}`,
      content: step.content || 'ok', is_error: Boolean(step.error),
    }] });
  });
  return { model: 'auto', stream: true, messages };
}

const edit = (path = 'a.js', value = 'next') => ({
  name: 'Edit', input: { file_path: path, old_string: 'old', new_string: value },
});
const failingTest = () => ({ name: 'Bash', input: { command: 'npm test' }, error: true, content: 'FAIL suite' });
const classify = (body, config = {}) => classifyRequest(body, { config });

test('two failed verification cycles are not enough; three escalate', () => {
  const two = conversation([edit(), failingTest(), edit('a.js', 'fixed'), failingTest()]);
  const decision = classify(two);
  assert.equal(decision.stats.failedVerifications, 2);
  assert.equal(decision.provider, 'default');

  const three = conversation([edit(), failingTest(), edit('a.js', 'fixed'), failingTest(), edit('a.js', 'third'), failingTest()]);
  const escalated = classify(three);
  assert.equal(escalated.stats.failedVerifications, 3);
  assert.equal(escalated.provider, 'escalation');
  assert.equal(escalated.source, 'evidence');
});

test('one failed test and many reads remain on the default provider', () => {
  const steps = Array.from({ length: 30 }, (_, i) => ({ name: 'Read', input: { file_path: `f${i}.js` } }));
  steps.push(edit(), failingTest());
  const decision = classify(conversation(steps));
  assert.equal(decision.stats.failedVerifications, 1);
  assert.equal(decision.provider, 'default');
});

test('three consecutive tool errors are not enough; four escalate', () => {
  // Distinct commands: identical mutating calls would trip the repeat rule.
  const errors = count => Array.from({ length: count }, (_, i) => ({
    name: 'Bash', input: { command: `python worker${i}.py` }, error: true, content: 'Connection refused',
  }));
  assert.equal(classify(conversation(errors(3))).provider, 'default');
  const decision = classify(conversation(errors(4)));
  assert.equal(decision.stats.maxConsecutiveFailures, 4);
  assert.equal(decision.provider, 'escalation');
});

test('repeating the same mutation three times escalates', () => {
  const decision = classify(conversation([edit(), edit(), edit()]));
  assert.equal(decision.stats.maxInvocationRepeats, 3);
  assert.equal(decision.provider, 'escalation');
});

test('a long mutation sequence alone is not evidence', () => {
  const steps = Array.from({ length: 25 }, (_, i) => edit(`f${i}.js`));
  const decision = classify(conversation(steps));
  assert.equal(decision.stats.mutatingCalls, 25);
  assert.equal(decision.provider, 'default');
});

test('thresholds rise with the size of the conversation', () => {
  const three = [edit(), failingTest(), edit('a.js', 'fixed'), failingTest(), edit('a.js', 'third'), failingTest()];
  const filler = 'x'.repeat(400_000);
  const small = classify(conversation(three));
  assert.equal(small.provider, 'escalation');
  assert.ok(small.contextTokens < EVIDENCE_DEFAULTS.contextScaleTokens);

  const large = classify(conversation(three, filler));
  assert.ok(large.contextTokens > EVIDENCE_DEFAULTS.contextScaleTokens, `contextTokens=${large.contextTokens}`);
  assert.equal(large.stats.failedVerifications, 3);
  assert.equal(large.provider, 'default', 'three failures are below the scaled threshold of six');

  const six = [...three, ...three.map((step, i) => ({ ...step, input: { ...step.input, file_path: `g${i}.js` } }))];
  const largeEnough = classify(conversation(six, filler));
  assert.ok(largeEnough.stats.failedVerifications >= 6);
  assert.equal(largeEnough.provider, 'escalation');
});

test('evidence thresholds are configurable and can be disabled', () => {
  const settings = evidenceSettings({ routing: { evidence: { failedVerifications: 2, mutatingCalls: null, contextScale: 1 } } });
  assert.equal(settings.failedVerifications, 2);
  assert.equal(settings.repeatedErrorGroups, EVIDENCE_DEFAULTS.repeatedErrorGroups);
  assert.equal(settings.mutatingCalls, null);
  assert.equal(settings.contextScale, 1);
  // The v1.6.3 block name still works.
  assert.equal(evidenceSettings({ routing: { limits: { maxConsecutiveFailures: 3 } } }).maxConsecutiveFailures, 3);
  // An invalid value falls back to the default instead of failing the request.
  assert.equal(evidenceSettings({ routing: { evidence: { failedVerifications: 0 } } }).failedVerifications, EVIDENCE_DEFAULTS.failedVerifications);

  const two = conversation([edit(), failingTest(), edit('a.js', 'fixed'), failingTest()]);
  assert.equal(classify(two, { routing: { evidence: { failedVerifications: 2 } } }).provider, 'escalation');
  assert.equal(scaleEvidence({ ...EVIDENCE_DEFAULTS, mutatingCalls: null }, 2).failedVerifications, 6);
  assert.equal(scaleEvidence({ ...EVIDENCE_DEFAULTS, mutatingCalls: null }, 2).mutatingCalls, null);
  assert.deepEqual(progressEscalations({ failedVerifications: 0, repeatedErrorGroups: 0, maxConsecutiveFailures: 0, mutatingCalls: 30, maxInvocationRepeats: 0 }), []);
});
