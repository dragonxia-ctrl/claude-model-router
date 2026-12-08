import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConfigStore, loadConfig, normalizeConfig } from '../src/config-store.mjs';
import { deescalationSettings } from '../src/deescalation.mjs';

const valid = () => ({
  router: { host: '127.0.0.1', port: 17861, token: 'a'.repeat(64) },
  providers: {
    deepseek: { baseUrl: 'https://ds.invalid', model: 'ds', apiKey: 'one' },
    kimi: { baseUrl: 'https://k.invalid', model: 'k', apiKey: 'two' },
  },
});

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'router-config-'));
  const file = path.join(directory, 'config.json');
  fs.writeFileSync(file, JSON.stringify(valid()), { mode: 0o600 });
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return file;
}

test('valid config loads and provider-only reload does not require restart', t => {
  const file = fixture(t);
  const store = createConfigStore(file);
  assert.equal(store.revision, 1);
  assert.equal(loadConfig(file).providers.deepseek.model, 'ds');
  const next = valid();
  next.providers.deepseek.model = 'ds-next';
  fs.writeFileSync(file, JSON.stringify(next));
  assert.deepEqual(store.reload(), { ok: true, revision: 2, restartRequired: false });
  assert.equal(store.get().providers.deepseek.model, 'ds-next');
  assert.equal(store.get().revision, 2);
});

test('listener changes are reported and invalid reload preserves active config', t => {
  const file = fixture(t);
  const store = createConfigStore(file);
  const changed = valid();
  changed.router.port = 17862;
  fs.writeFileSync(file, JSON.stringify(changed));
  assert.deepEqual(store.reload(), { ok: true, revision: 2, restartRequired: true });
  const active = store.get();
  fs.writeFileSync(file, '{broken');
  const failed = store.reload();
  assert.equal(failed.ok, false);
  assert.equal(failed.revision, 2);
  assert.match(failed.error, /JSON/);
  assert.equal(store.get(), active);
  assert.equal(store.get().router.port, 17862);
});

test('de-escalation policy validates ranges and backoff consistency', t => {
  const file = fixture(t);
  const next = valid();
  next.routing = {
    deescalation: {
      enabled: true, minKimiRequests: 4, probeRequests: 2, maxAttempts: 3,
      maxBackoffRequests: 32, windowToolCalls: 24, minRecentToolCalls: 4,
      windowRequests: 6, windowMs: 300_000, retryAfterExhaustedRequests: 16,
      maxFailureRate: 0.1, maxMutationRepeats: 2,
    },
  };
  fs.writeFileSync(file, JSON.stringify(next));
  assert.equal(loadConfig(file).routing.deescalation.minKimiRequests, 4);

  next.routing.deescalation.maxBackoffRequests = 2;
  fs.writeFileSync(file, JSON.stringify(next));
  assert.throws(() => loadConfig(file), /maxBackoffRequests/);

  next.routing.deescalation.maxBackoffRequests = 32;
  next.routing.deescalation.probeRequests = 0;
  fs.writeFileSync(file, JSON.stringify(next));
  assert.throws(() => loadConfig(file), /probeRequests/);

  next.routing.deescalation.probeRequests = 2;
  next.routing.deescalation.maxFailureRate = 1.5;
  fs.writeFileSync(file, JSON.stringify(next));
  assert.throws(() => loadConfig(file), /maxFailureRate/);

  next.routing.deescalation.maxFailureRate = 0.1;
  next.routing.deescalation.windowRequests = 0;
  fs.writeFileSync(file, JSON.stringify(next));
  assert.throws(() => loadConfig(file), /windowRequests/);

  next.routing.deescalation.windowRequests = 6;
  next.routing.deescalation.retryAfterExhaustedRequests = 0;
  fs.writeFileSync(file, JSON.stringify(next));
  assert.equal(loadConfig(file).routing.deescalation.retryAfterExhaustedRequests, 0);
});

test('relapse confirmation and the latency checkpoint are validated and merged', t => {
  const file = fixture(t);
  const next = valid();
  next.routing = {
    deescalation: {
      relapseConfirmations: 3,
      minFailureDenominator: 8,
      latencyCheckpoint: { enabled: true, enterRatio: 0.5, exitRatio: 0.7, samples: 2 },
    },
  };
  fs.writeFileSync(file, JSON.stringify(next));
  const merged = deescalationSettings(loadConfig(file));
  assert.equal(merged.relapseConfirmations, 3);
  assert.equal(merged.minFailureDenominator, 8);
  assert.equal(merged.latencyCheckpoint.enabled, true);
  assert.equal(merged.latencyCheckpoint.exitRatio, 0.7);
  assert.equal(merged.latencyCheckpoint.fastWindowMs, 90_000, 'unspecified nested keys keep defaults');

  next.routing.deescalation.latencyCheckpoint = { enterRatio: 0.9, exitRatio: 0.8 };
  fs.writeFileSync(file, JSON.stringify(next));
  assert.throws(() => loadConfig(file), /enterRatio/);

  next.routing.deescalation.latencyCheckpoint = { enabled: true, samples: 0 };
  fs.writeFileSync(file, JSON.stringify(next));
  assert.throws(() => loadConfig(file), /samples/);

  next.routing.deescalation.latencyCheckpoint = { enabled: true, minReadOnlyShare: 1.5 };
  fs.writeFileSync(file, JSON.stringify(next));
  assert.throws(() => loadConfig(file), /minReadOnlyShare/);

  next.routing.deescalation.latencyCheckpoint = [];
  fs.writeFileSync(file, JSON.stringify(next));
  assert.throws(() => loadConfig(file), /latencyCheckpoint must be an object/);

  next.routing.deescalation.latencyCheckpoint = { enabled: false };
  next.routing.deescalation.relapseConfirmations = 0;
  fs.writeFileSync(file, JSON.stringify(next));
  assert.throws(() => loadConfig(file), /relapseConfirmations/);
});

test('probation and chronic recovery thresholds are validated and merged', t => {
  const file = fixture(t);
  const next = valid();
  next.routing = {
    deescalation: {
      probationRequests: 6,
      chronicFailureThreshold: 8,
      chronicRepeatedErrorGroups: 3,
      chronicConsecutiveFailures: 4,
      chronicCleanCheckpoints: 3,
    },
  };
  fs.writeFileSync(file, JSON.stringify(next));
  const merged = deescalationSettings(loadConfig(file));
  assert.equal(merged.probationRequests, 6);
  assert.equal(merged.chronicCleanCheckpoints, 3);

  next.routing.deescalation.probationRequests = 0;
  fs.writeFileSync(file, JSON.stringify(next));
  assert.throws(() => loadConfig(file), /probationRequests/);

  next.routing.deescalation.probationRequests = 4;
  next.routing.deescalation.chronicCleanCheckpoints = 0;
  fs.writeFileSync(file, JSON.stringify(next));
  assert.throws(() => loadConfig(file), /chronicCleanCheckpoints/);

  next.routing.deescalation.chronicCleanCheckpoints = 2;
  next.routing.deescalation.chronicFailureThreshold = 0;
  fs.writeFileSync(file, JSON.stringify(next));
  assert.throws(() => loadConfig(file), /chronicFailureThreshold/);
});

test('missing providers and short tokens are rejected', t => {
  const file = fixture(t);
  fs.writeFileSync(file, JSON.stringify({ router: { port: 17861, token: 'a'.repeat(64) }, providers: {} }));
  assert.throws(() => loadConfig(file), /Missing provider/);
  const missingToken = valid();
  missingToken.router.token = 'short';
  fs.writeFileSync(file, JSON.stringify(missingToken));
  assert.throws(() => loadConfig(file), /token/);
});

test('the auto-update toggle and its paths are validated', t => {
  const file = fixture(t);
  const next = valid();
  next.updates = { auto: true, source: '/srv/claude-model-router' };
  fs.writeFileSync(file, JSON.stringify(next));
  assert.equal(loadConfig(file).updates.auto, true);

  next.updates = { auto: 'yes' };
  fs.writeFileSync(file, JSON.stringify(next));
  assert.throws(() => loadConfig(file), /updates\.auto/);

  next.updates = { auto: false, source: '' };
  fs.writeFileSync(file, JSON.stringify(next));
  assert.throws(() => loadConfig(file), /updates\.source/);

  next.updates = [];
  fs.writeFileSync(file, JSON.stringify(next));
  assert.throws(() => loadConfig(file), /updates must be an object/);

  next.updates = { auto: false, launchdLabel: 'com.example.router' };
  fs.writeFileSync(file, JSON.stringify(next));
  assert.equal(loadConfig(file).updates.launchdLabel, 'com.example.router');
});

test('minimax is optional and three-model settings are range-checked', () => {
  const next = valid();
  next.providers.minimax = { baseUrl: 'https://mm.invalid', model: 'MiniMax-M4', apiKey: 'three' };
  next.routing = {
    threeModel: {
      enabled: true, shadow: true, minStageRequests: 3,
      maxSwitchesPerStage: 0, switchCooldownRequests: 0,
      maxCostPerTask: 5, maxCallsPerTask: 200,
    },
  };
  assert.doesNotThrow(() => normalizeConfig(next));

  const badStage = valid();
  badStage.routing = { threeModel: { minStageRequests: 0 } };
  assert.throws(() => normalizeConfig(badStage), /minStageRequests/);

  const badCost = valid();
  badCost.routing = { threeModel: { maxCostPerTask: -1 } };
  assert.throws(() => normalizeConfig(badCost), /maxCostPerTask/);

  const badProvider = valid();
  badProvider.providers.minimax = { model: 'MiniMax-M4', apiKey: 'three' };
  assert.throws(() => normalizeConfig(badProvider), /providers\.minimax\.baseUrl/);
});
