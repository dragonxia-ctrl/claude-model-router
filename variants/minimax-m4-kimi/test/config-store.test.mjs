import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConfigStore, loadConfig } from '../src/config-store.mjs';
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
  assert.throws(() => loadConfig(file), /unknown provider: deepseek/);
  const unknownRole = valid();
  unknownRole.routing = { roles: { default: 'minimax' } };
  fs.writeFileSync(file, JSON.stringify(unknownRole));
  assert.throws(() => loadConfig(file), /routing\.roles\.default names unknown provider: minimax/);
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

test('roles, provider limits, quirks, evidence and categories are validated', t => {
  const file = fixture(t);
  const next = valid();
  next.providers['minimax-flash'] = { baseUrl: 'https://api.minimax.cn/anthropic', model: 'MiniMax-M3.1-Flash', apiKey: 'three' };
  next.routing = {
    roles: { default: 'deepseek', escalation: 'kimi', auxiliary: 'minimax-flash' },
    evidence: { failedVerifications: 3, mutatingCalls: null, contextScaleTokens: 100_000, contextScale: 2 },
    minCategoryMargin: 10,
    categories: { long_horizon: { enabled: false, gap: { default: 56.6, escalation: 68.2, sameHarness: false } } },
    deescalation: { noBenefitRequests: 12 },
  };
  fs.writeFileSync(file, JSON.stringify(next));
  const loaded = loadConfig(file);
  assert.equal(loaded.routing.roles.auxiliary, 'minimax-flash');
  assert.equal(deescalationSettings(loaded).noBenefitRequests, 12);

  next.providers.deepseek.maxOutput = 262_144;
  next.providers.deepseek.capabilities = { video: true, image: true };
  next.providers.deepseek.quirks = { rejectThinkingDisabled: true };
  fs.writeFileSync(file, JSON.stringify(next));
  assert.equal(loadConfig(file).providers.deepseek.maxOutput, 262_144);

  next.providers.deepseek.maxOutput = 0;
  fs.writeFileSync(file, JSON.stringify(next));
  assert.throws(() => loadConfig(file), /maxOutput/);
  next.providers.deepseek.maxOutput = 262_144;

  next.providers.deepseek.quirks = { rejectThinkingDisabled: 'yes' };
  fs.writeFileSync(file, JSON.stringify(next));
  assert.throws(() => loadConfig(file), /quirks\.rejectThinkingDisabled/);
  next.providers.deepseek.quirks = {};

  next.providers.deepseek.capabilities = { video: 'yes' };
  fs.writeFileSync(file, JSON.stringify(next));
  assert.throws(() => loadConfig(file), /capabilities\.video/);
  delete next.providers.deepseek.capabilities;

  next.routing.evidence = { failedVerifications: 0 };
  fs.writeFileSync(file, JSON.stringify(next));
  assert.throws(() => loadConfig(file), /evidence\.failedVerifications/);

  next.routing.evidence = { mutatingCalls: null };
  fs.writeFileSync(file, JSON.stringify(next));
  assert.equal(loadConfig(file).routing.evidence.mutatingCalls, null);

  next.routing.categories = { long_horizon: { enabled: 'yes' } };
  fs.writeFileSync(file, JSON.stringify(next));
  assert.throws(() => loadConfig(file), /categories\.long_horizon\.enabled/);

  next.routing.categories = { long_horizon: { enabled: true, gap: { default: 'x' } } };
  fs.writeFileSync(file, JSON.stringify(next));
  assert.throws(() => loadConfig(file), /gap\.default/);

  next.routing = { roles: { default: 'deepseek', escalation: 'kimi', auxiliary: 'nope' } };
  fs.writeFileSync(file, JSON.stringify(next));
  assert.throws(() => loadConfig(file), /routing\.roles\.auxiliary names unknown provider: nope/);

  next.routing = { roles: { default: 5 } };
  fs.writeFileSync(file, JSON.stringify(next));
  assert.throws(() => loadConfig(file), /routing\.roles\.default/);
});

test('the v1.6.3 de-escalation key name still applies', t => {
  const file = fixture(t);
  const next = valid();
  next.routing = { deescalation: { minKimiRequests: 6 } };
  fs.writeFileSync(file, JSON.stringify(next));
  const settings = deescalationSettings(loadConfig(file));
  assert.equal(settings.minEscalationRequests, 6);
  assert.equal(settings.minKimiRequests, 6);
});
