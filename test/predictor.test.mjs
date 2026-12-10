import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sigmoid, applyCalibration, validateCalibration } from '../src/calibration.mjs';
import { createModelRegistry, validateModel, MODEL_SCHEMA } from '../src/model-registry.mjs';
import { predictHead } from '../src/assessment.mjs';
import { buildTransitionFeatures } from '../src/features.mjs';

const head = {
  features: ['attempts', 'clean_streak'],
  coef: [0.5, -0.3],
  intercept: -1,
  mean: [0, 0],
  std: [1, 1],
  cov: [[0.04, 0], [0, 0.04]],
  calibration: { type: 'platt', a: 1.2, b: -0.1 },
};

const model = {
  schema: MODEL_SCHEMA,
  version: 'test-1',
  trainedAt: new Date().toISOString(),
  metrics: { n: 500 },
  heads: { transition: head },
};

test('sigmoid is bounded and monotone', () => {
  assert.ok(sigmoid(-100) > 0 && sigmoid(-100) < 0.01);
  assert.ok(sigmoid(100) > 0.99 && sigmoid(100) <= 1);
  assert.ok(sigmoid(-1) < sigmoid(1));
});

test('calibration types validate and apply', () => {
  assert.deepEqual(validateCalibration(null), { type: 'identity' });
  assert.throws(() => validateCalibration({ type: 'bogus' }), /unknown calibration/);
  const p = applyCalibration({ type: 'platt', a: 1, b: 0 }, 0.3);
  assert.ok(Math.abs(p - 0.3) < 1e-9);
  const mono = applyCalibration({ type: 'isotonic', points: [[0, 0], [0.5, 0.4], [1, 1]] }, 0.5);
  assert.ok(Math.abs(mono - 0.4) < 1e-9);
});

test('model validation rejects malformed artifacts', () => {
  assert.throws(() => validateModel({ schema: 'nope', version: '1', heads: {} }), /unsupported model schema/);
  assert.throws(() => validateModel({ ...model, heads: { transition: { ...head, coef: [1] } } }), /coef length/);
  assert.throws(() => validateModel({ ...model, heads: { transition: { ...head, std: [0, 1] } } }), /std must be positive/);
});

test('predictHead returns point, bounds and out-of-distribution distance', () => {
  const features = buildTransitionFeatures({ state: { attempts: 2, cleanStreak: 3 } });
  const result = predictHead(head, features);
  assert.ok(result.p > 0 && result.p < 1);
  assert.ok(result.lcb <= result.p && result.p <= result.ucb);
  assert.ok(result.maxAbsZ >= 3, 'attempts=2 is three standard deviations out');
});

test('registry loads, validates and survives a corrupt artifact', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'router-model-'));
  const file = path.join(dir, 'model.json');
  fs.writeFileSync(file, JSON.stringify(model));
  const registry = createModelRegistry({ getConfig: () => ({ routing: { assessment: { modelPath: file } } }) });
  assert.equal(registry.get()?.version, 'test-1');
  assert.equal(registry.status().loaded, true);
  fs.writeFileSync(file, '{not json');
  const reloaded = registry.refresh(true);
  assert.equal(reloaded.model, null);
  assert.match(reloaded.error, /JSON/);
  assert.equal(registry.get(), null);
});

test('registry accepts a missing path without throwing', () => {
  const registry = createModelRegistry({ getConfig: () => ({}) });
  assert.equal(registry.get(), null);
  assert.equal(registry.status().loaded, false);
});
