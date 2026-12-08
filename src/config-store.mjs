import fs from 'node:fs';
import { DEESCALATION_DEFAULTS, LATENCY_CHECKPOINT_DEFAULTS } from './deescalation.mjs';

export const ROUTING_DEFAULTS = Object.freeze({
  semanticTriage: true,
  triageMinChars: 40,
  triageConfidence: 0.8,
  triageTimeoutMs: 8000,
  triageMaxInputChars: 6000,
});

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

export function normalizeConfig(raw) {
  assert(raw && typeof raw === 'object' && !Array.isArray(raw), 'Config must be a JSON object');
  assert(raw.router && typeof raw.router === 'object', 'Missing router configuration');
  const router = raw.router;
  router.host = router.host || '127.0.0.1';
  assert(typeof router.host === 'string' && router.host.length > 0, 'router.host must be a string');
  assert(Number.isInteger(router.port) && router.port > 0 && router.port <= 65535, 'router.port must be an integer from 1 to 65535');
  assert(/^[a-f0-9]{32,}$/i.test(router.token || ''), 'router.token is missing or too short');

  for (const [name, provider] of Object.entries(raw.providers || {})) {
    assert(provider && typeof provider === 'object' && !Array.isArray(provider), `providers.${name} must be an object`);
    for (const key of ['baseUrl', 'model', 'apiKey']) {
      assert(typeof provider[key] === 'string', `providers.${name}.${key} must be a string`);
    }
    assert(provider.model.trim().length > 0, `providers.${name}.model must not be empty`);
    let url;
    try { url = new URL(provider.baseUrl); } catch { throw new Error(`providers.${name}.baseUrl must be a valid URL`); }
    assert(['http:', 'https:'].includes(url.protocol), `providers.${name}.baseUrl must use http or https`);
    for (const key of ['pricing', 'capabilities']) {
      if (provider[key] !== undefined) {
        assert(provider[key] && typeof provider[key] === 'object' && !Array.isArray(provider[key]), `providers.${name}.${key} must be an object`);
      }
    }
  }
  for (const name of ['kimi', 'deepseek']) {
    assert(raw.providers?.[name] && typeof raw.providers[name] === 'object', `Missing provider: ${name}`);
  }

  if (raw.routing !== undefined) {
    assert(raw.routing && typeof raw.routing === 'object' && !Array.isArray(raw.routing), 'routing must be an object');
    const routing = raw.routing;
    if (routing.semanticTriage !== undefined) assert(typeof routing.semanticTriage === 'boolean', 'routing.semanticTriage must be a boolean');
    if (routing.triageMinChars !== undefined) assert(Number.isInteger(routing.triageMinChars) && routing.triageMinChars >= 0, 'routing.triageMinChars must be a non-negative integer');
    if (routing.triageConfidence !== undefined) assert(typeof routing.triageConfidence === 'number' && routing.triageConfidence >= 0 && routing.triageConfidence <= 1, 'routing.triageConfidence must be between 0 and 1');
    if (routing.triageTimeoutMs !== undefined) assert(Number.isInteger(routing.triageTimeoutMs) && routing.triageTimeoutMs >= 250, 'routing.triageTimeoutMs must be at least 250');
    if (routing.triageMaxInputChars !== undefined) assert(Number.isInteger(routing.triageMaxInputChars) && routing.triageMaxInputChars >= 500, 'routing.triageMaxInputChars must be at least 500');
    if (routing.deescalation !== undefined) {
      assert(routing.deescalation && typeof routing.deescalation === 'object' && !Array.isArray(routing.deescalation), 'routing.deescalation must be an object');
      const policy = routing.deescalation;
      if (policy.enabled !== undefined) assert(typeof policy.enabled === 'boolean', 'routing.deescalation.enabled must be a boolean');
      for (const key of ['minKimiRequests', 'probeRequests', 'probationRequests', 'maxAttempts', 'maxBackoffRequests', 'windowToolCalls', 'windowRequests', 'windowMs', 'retryAfterExhaustedRequests', 'minRecentToolCalls', 'maxMutationRepeats', 'relapseConfirmations', 'minFailureDenominator', 'chronicFailureThreshold', 'chronicRepeatedErrorGroups', 'chronicConsecutiveFailures', 'chronicCleanCheckpoints']) {
        if (policy[key] !== undefined) assert(Number.isInteger(policy[key]) && policy[key] >= 0, `routing.deescalation.${key} must be a non-negative integer`);
      }
      for (const key of ['minKimiRequests', 'probeRequests', 'probationRequests', 'maxBackoffRequests', 'windowToolCalls', 'windowRequests', 'windowMs', 'maxMutationRepeats', 'relapseConfirmations', 'minFailureDenominator', 'chronicFailureThreshold', 'chronicRepeatedErrorGroups', 'chronicConsecutiveFailures', 'chronicCleanCheckpoints']) {
        if (policy[key] !== undefined) assert(policy[key] >= 1, `routing.deescalation.${key} must be at least 1`);
      }
      if (policy.maxFailureRate !== undefined) assert(typeof policy.maxFailureRate === 'number' && policy.maxFailureRate >= 0 && policy.maxFailureRate <= 1, 'routing.deescalation.maxFailureRate must be between 0 and 1');
      if (policy.latencyCheckpoint !== undefined) {
        assert(policy.latencyCheckpoint && typeof policy.latencyCheckpoint === 'object' && !Array.isArray(policy.latencyCheckpoint), 'routing.deescalation.latencyCheckpoint must be an object');
        const latency = policy.latencyCheckpoint;
        if (latency.enabled !== undefined) assert(typeof latency.enabled === 'boolean', 'routing.deescalation.latencyCheckpoint.enabled must be a boolean');
        for (const key of ['samples', 'fastWindowMs', 'cooldownRequests', 'minOutputTokens', 'minBaselineSamples']) {
          if (latency[key] !== undefined) assert(Number.isInteger(latency[key]) && latency[key] >= 0, `routing.deescalation.latencyCheckpoint.${key} must be a non-negative integer`);
        }
        for (const key of ['samples', 'fastWindowMs', 'minOutputTokens', 'minBaselineSamples']) {
          if (latency[key] !== undefined) assert(latency[key] >= 1, `routing.deescalation.latencyCheckpoint.${key} must be at least 1`);
        }
        for (const key of ['enterRatio', 'exitRatio', 'minReadOnlyShare', 'emaAlpha']) {
          if (latency[key] !== undefined) assert(typeof latency[key] === 'number' && latency[key] >= 0 && latency[key] <= 1, `routing.deescalation.latencyCheckpoint.${key} must be between 0 and 1`);
        }
        const mergedLatency = { ...LATENCY_CHECKPOINT_DEFAULTS, ...latency };
        assert(mergedLatency.enterRatio < mergedLatency.exitRatio, 'routing.deescalation.latencyCheckpoint.enterRatio must be less than exitRatio');
      }
      const merged = { ...DEESCALATION_DEFAULTS, ...policy };
      assert(merged.maxBackoffRequests >= merged.minKimiRequests, 'routing.deescalation.maxBackoffRequests must be at least minKimiRequests');
      assert(merged.minRecentToolCalls <= merged.windowToolCalls, 'routing.deescalation.minRecentToolCalls must not exceed windowToolCalls');
    }
    if (routing.threeModel !== undefined) {
      assert(routing.threeModel && typeof routing.threeModel === 'object' && !Array.isArray(routing.threeModel), 'routing.threeModel must be an object');
      const policy = routing.threeModel;
      for (const key of ['enabled', 'shadow']) {
        if (policy[key] !== undefined) assert(typeof policy[key] === 'boolean', `routing.threeModel.${key} must be a boolean`);
      }
      for (const key of ['minStageRequests', 'probationRequests', 'stallConfirmations', 'maxAttempts']) {
        if (policy[key] !== undefined) assert(Number.isInteger(policy[key]) && policy[key] >= 1, `routing.threeModel.${key} must be a positive integer`);
      }
      for (const key of ['maxSwitchesPerStage', 'switchCooldownRequests']) {
        if (policy[key] !== undefined) assert(Number.isInteger(policy[key]) && policy[key] >= 0, `routing.threeModel.${key} must be a non-negative integer`);
      }
      for (const key of ['maxCostPerTask', 'maxCallsPerTask']) {
        if (policy[key] !== undefined && policy[key] !== null) {
          assert(Number.isFinite(policy[key]) && policy[key] > 0, `routing.threeModel.${key} must be a positive number or null`);
        }
      }
    }
  }
  if (raw.updates !== undefined) {
    assert(raw.updates && typeof raw.updates === 'object' && !Array.isArray(raw.updates), 'updates must be an object');
    const updates = raw.updates;
    if (updates.auto !== undefined) assert(typeof updates.auto === 'boolean', 'updates.auto must be a boolean');
    if (updates.source !== undefined) assert(typeof updates.source === 'string' && updates.source.trim().length > 0, 'updates.source must be a non-empty string');
    if (updates.launchdLabel !== undefined) assert(typeof updates.launchdLabel === 'string' && updates.launchdLabel.trim().length > 0, 'updates.launchdLabel must be a non-empty string');
  }
  if (raw.telemetry !== undefined) {
    assert(raw.telemetry && typeof raw.telemetry === 'object' && !Array.isArray(raw.telemetry), 'telemetry must be an object');
    const telemetry = raw.telemetry;
    if (telemetry.persist !== undefined) assert(typeof telemetry.persist === 'boolean', 'telemetry.persist must be a boolean');
    if (telemetry.directory !== undefined) assert(typeof telemetry.directory === 'string' && telemetry.directory.length > 0, 'telemetry.directory must be a non-empty string');
    if (telemetry.retentionDays !== undefined) assert(Number.isInteger(telemetry.retentionDays) && telemetry.retentionDays >= 1 && telemetry.retentionDays <= 3650, 'telemetry.retentionDays must be between 1 and 3650');
    if (telemetry.maxFileBytes !== undefined) assert(Number.isInteger(telemetry.maxFileBytes) && telemetry.maxFileBytes >= 1024 * 1024, 'telemetry.maxFileBytes must be at least 1 MiB');
  }
  return raw;
}

export function loadConfig(path) {
  return normalizeConfig(JSON.parse(fs.readFileSync(path, 'utf8')));
}

export function createConfigStore(path) {
  let config = loadConfig(path);
  let revision = 1;
  return {
    get: () => config,
    get revision() { return revision; },
    reload() {
      try {
        const next = loadConfig(path);
        const restartRequired = next.router.host !== config.router.host || next.router.port !== config.router.port;
        config = { ...next, revision: revision + 1 };
        revision += 1;
        return { ok: true, revision, restartRequired };
      } catch (error) {
        return { ok: false, revision, error: error.message };
      }
    },
  };
}
