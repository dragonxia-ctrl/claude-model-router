import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTransitionFeatures, buildCapabilityFeatures, FEATURE_VERSION } from '../src/features.mjs';

test('transition features are finite, versioned and ordered', () => {
  const features = buildTransitionFeatures({
    state: { attempts: 1, probeSuccesses: 2, probation: false, cleanStreak: 3 },
    recovery: { toolCalls: 12, failedResults: 1, readOnlyCalls: 6 },
    decision: { source: 'semantic', hardCapability: false },
    checkpointKind: 'request_window',
    entryClean: true,
    entryBlockers: [],
    taskRequests: 120,
  });
  assert.equal(features.version, FEATURE_VERSION);
  assert.equal(features.missing.length, 0);
  for (const value of Object.values(features.values)) assert.ok(Number.isFinite(value));
  assert.equal(features.values.attempts, 1);
  assert.equal(features.values.checkpoint_request, 1);
  assert.equal(features.values.entry_clean, 1);
  assert.ok(Math.abs(features.values.read_only_share - 0.5) < 1e-9);
});

test('missing inputs become zero and are reported', () => {
  const features = buildCapabilityFeatures({ decision: {}, state: {}, taskCard: null });
  assert.equal(features.missing.length, 0);
  assert.equal(features.values.task_text_len_log, 0);
});

test('capability features reflect task text signals', () => {
  const decision = {
    taskText: 'Refactor the module and add tests. Test coverage matters.',
    provider: 'deepseek',
    hardCapability: false,
  };
  const features = buildCapabilityFeatures({ decision, state: { chronic: true }, taskCard: null });
  assert.equal(features.values.test_words, 1);
  assert.equal(features.values.architecture_words, 1);
  assert.equal(features.values.chronic, 1);
  assert.ok(features.values.task_text_len_log > 0);
});
