import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDecisionEngine } from '../src/decision-engine.mjs';
import { createAssessment, assessmentSettings, isActuating, predictHead } from '../src/assessment.mjs';
import { initialRoute, recoveryAdjustment } from '../src/policy.mjs';
import { MODEL_SCHEMA } from '../src/model-registry.mjs';
import { buildTransitionFeatures } from '../src/features.mjs';

const baseSettings = assessmentSettings({
  routing: {
    assessment: {
      enabled: true,
      mode: 'advisory_raise',
      minConfidence: 0.5,
      minSuccessProbability: 0.8,
      relapseRisk: 0.3,
      riskStep: 0.1,
      maxExtraCleanCheckpoints: 2,
      probeSuccess: 0.85,
    },
  },
});

const baseModel = {
  schema: MODEL_SCHEMA,
  version: 'test-1',
  trainedAt: new Date().toISOString(),
  metrics: { n: 500 },
  heads: {
    capability: {
      features: ['task_text_len_log'],
      coef: [0.4],
      intercept: 0,
      mean: [0],
      std: [1],
      cov: [[0.01]],
      calibration: { type: 'identity' },
    },
    transition: {
      features: ['attempts', 'clean_streak'],
      coef: [0.5, -0.3],
      intercept: -1,
      mean: [0, 0],
      std: [1, 1],
      cov: [[0.04, 0], [0, 0.04]],
      calibration: { type: 'identity' },
    },
  },
};

function writeModel(model = baseModel) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'router-assessment-'));
  const file = path.join(dir, 'model.json');
  fs.writeFileSync(file, JSON.stringify(model));
  return file;
}

function config(assessment = {}) {
  return {
    router: { token: 'a'.repeat(64), port: 17861 },
    routing: { semanticTriage: false, assessment },
    providers: {
      deepseek: { baseUrl: 'https://ds.invalid', model: 'ds', apiKey: 'x' },
      kimi: { baseUrl: 'https://k.invalid', model: 'k', apiKey: 'y' },
    },
  };
}

test('assessment settings default to disabled and off-mode never actuates', () => {
  const settings = assessmentSettings({});
  assert.equal(settings.enabled, false);
  assert.equal(isActuating('shadow'), false);
  assert.equal(isActuating('advisory_raise'), true);
});

test('cost-sensitive initial route escalates when the lower bound is too low', () => {
  const route = initialRoute({
    available: true, ood: false, confidence: 1,
    pSuccessLcb: 0.55, eCostDeepseek: 9, eCostKimi: 5,
  }, baseSettings);
  assert.equal(route.provider, 'kimi');
  const keep = initialRoute({
    available: true, ood: false, confidence: 1,
    pSuccessLcb: 0.9, eCostDeepseek: 1, eCostKimi: 5,
  }, baseSettings);
  assert.equal(keep.provider, 'deepseek');
});

test('recovery adjustment only raises the bar and respects the cap', () => {
  const adjustment = recoveryAdjustment({
    available: true, ood: false, confidence: 1,
    pRelapseUcb: 0.62, pProbeSuccess: 0.5,
  }, baseSettings);
  assert.equal(adjustment.extraCleanCheckpoints, 2);
  assert.equal(adjustment.probeAllowed, false);

  const safe = recoveryAdjustment({
    available: true, ood: false, confidence: 1,
    pRelapseUcb: 0.1, pProbeSuccess: 0.95,
  }, baseSettings);
  assert.equal(safe.extraCleanCheckpoints, 0);
  assert.equal(safe.probeAllowed, true);

  const unusable = recoveryAdjustment({
    available: false, ood: false, confidence: 0,
    pRelapseUcb: 0.9, pProbeSuccess: 0.1,
  }, baseSettings);
  assert.equal(unusable.extraCleanCheckpoints, 0);
  assert.equal(unusable.probeAllowed, true);
});

test('assessment loads the artifact and reports both heads', () => {
  const file = writeModel();
  const layer = createAssessment({
    getConfig: () => config({ enabled: true, mode: 'shadow', modelPath: file }),
  });
  const initial = layer.assess({
    decision: { taskText: 'refactor this module', provider: 'deepseek', source: 'default' },
    state: {}, phase: 'initial', taskRequests: 1,
  });
  assert.equal(initial.available, true);
  assert.ok(initial.pSuccess > 0 && initial.pSuccess < 1);
  assert.ok(initial.eCostDeepseek > 0);
  assert.equal(initial.mode, 'shadow');

  const recovery = layer.assess({
    decision: { taskText: 'x', source: 'sticky' },
    state: { attempts: 2, cleanStreak: 3 },
    recovery: { toolCalls: 10, failedResults: 1, readOnlyCalls: 5 },
    checkpointKind: 'request_window', entryClean: true, entryBlockers: [],
    phase: 'recovery', taskRequests: 40,
  });
  assert.equal(recovery.available, true);
  assert.ok(recovery.pRelapse > 0 && recovery.pRelapse < 1);
  assert.ok(recovery.pRelapseUcb >= recovery.pRelapse);
  assert.ok(recovery.adjustment);
});

test('a corrupt artifact degrades to unavailable instead of throwing', () => {
  const file = writeModel();
  fs.writeFileSync(file, '{broken');
  const layer = createAssessment({
    getConfig: () => config({ enabled: true, mode: 'shadow', modelPath: file }),
    logger: { error() {} },
  });
  const result = layer.assess({
    decision: { taskText: 'x', provider: 'deepseek', source: 'default' },
    state: {}, phase: 'initial', taskRequests: 1,
  });
  assert.equal(result.available, false);
  assert.equal(result.pSuccess, null);
});

test('shadow mode does not change any routing decision', async () => {
  const file = writeModel();
  const now = () => 1_700_000_000_000;
  const off = createDecisionEngine(() => config({ enabled: false }), { now });
  const shadow = createDecisionEngine(() => config({ enabled: true, mode: 'shadow', modelPath: file }), { now });
  const body = { model: 'auto', stream: true, messages: [{ role: 'user', content: 'analyze this data pipeline and fix the bug' }] };

  const a = await off.resolve(body, { semantic: false });
  const b = await shadow.resolve(body, { semantic: false });
  assert.equal(a.decision.provider, b.decision.provider);
  assert.equal(a.decision.source, b.decision.source);
  assert.equal(a.transition, b.transition);
  assert.equal(a.checkpoint, b.checkpoint);
  assert.deepEqual(a.state, b.state);
  assert.equal(b.audit.assessment.mode, 'shadow');
});

test('advisory_raise never lowers the FSM threshold below its base', async () => {
  const layer = {
    assess: () => ({
      mode: 'advisory_raise', available: true, ood: false, confidence: 1,
      pRelapseUcb: 0.9, pProbeSuccess: 0.1,
      adjustment: { extraCleanCheckpoints: 2, probeAllowed: false },
    }),
  };
  const engine = createDecisionEngine(() => ({
    ...config({}),
    routing: {
      semanticTriage: false,
      deescalation: { minKimiRequests: 1, probeRequests: 1, probationRequests: 1, maxAttempts: 2, maxBackoffRequests: 8, minRecentToolCalls: 0 },
    },
  }), { assessment: layer });
  const messages = [{ role: 'user', content: '自主完成一个端到端完整项目' }];
  let result = await engine.resolve({ model: 'auto', stream: true, messages }, { semantic: false });
  engine.remember(result.decision, result.state);
  engine.observe(result.decision, { outcome: 'success' });
  result = await engine.resolve({ model: 'auto', stream: true, messages: [...messages, { role: 'assistant', content: '完成' }, { role: 'user', content: '继续' }] }, { semantic: false });
  assert.equal(result.decision.provider, 'kimi');
  assert.equal(result.transition.outcome, 'recovery_stabilizing', 'a blocked probe must not start');
  assert.equal(result.audit.requiredCleanCheckpoints, 3);
});
