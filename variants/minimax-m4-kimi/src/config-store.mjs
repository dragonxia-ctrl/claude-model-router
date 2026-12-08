import fs from 'node:fs';
import { DEESCALATION_DEFAULTS, LATENCY_CHECKPOINT_DEFAULTS } from './deescalation.mjs';
import { ROLES, rolesFor } from './roles.mjs';

export const ROUTING_DEFAULTS = Object.freeze({
  // Off unless a config turns it on: semantic triage only exists to pick an
  // a-priori category, and a deployment without verified categories has
  // nothing for it to decide.
  semanticTriage: false,
  triageMinChars: 40,
  triageConfidence: 0.8,
  triageTimeoutMs: 8000,
  triageMaxInputChars: 6000,
});

const QUIRK_KEYS = Object.freeze([
  'rejectThinkingDisabled',
  'toolChoiceToolIncompatibleWithThinking',
  'requiresThinkingPlaceholder',
]);

const EVIDENCE_KEYS = Object.freeze([
  'failedVerifications', 'repeatedErrorGroups', 'maxConsecutiveFailures',
  'mutatingCalls', 'repeatedMutatingCalls',
]);

// v1.6.3 name for `routing.evidence`.
const LEGACY_EVIDENCE_KEY = 'limits';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertProvider(name, provider) {
  assert(isPlainObject(provider), `providers.${name} must be an object`);
  for (const key of ['baseUrl', 'model', 'apiKey']) {
    assert(typeof provider[key] === 'string', `providers.${name}.${key} must be a string`);
  }
  assert(provider.model.trim().length > 0, `providers.${name}.model must not be empty`);
  let url;
  try { url = new URL(provider.baseUrl); } catch { throw new Error(`providers.${name}.baseUrl must be a valid URL`); }
  assert(['http:', 'https:'].includes(url.protocol), `providers.${name}.baseUrl must use http or https`);
  if (provider.label !== undefined) {
    assert(typeof provider.label === 'string' && provider.label.trim().length > 0, `providers.${name}.label must be a non-empty string`);
  }
  if (provider.maxOutput !== undefined) {
    assert(Number.isInteger(provider.maxOutput) && provider.maxOutput > 0, `providers.${name}.maxOutput must be a positive integer`);
  }
  if (provider.capabilities !== undefined) {
    assert(isPlainObject(provider.capabilities), `providers.${name}.capabilities must be an object`);
    for (const key of ['image', 'video']) {
      if (provider.capabilities[key] !== undefined) {
        assert(typeof provider.capabilities[key] === 'boolean', `providers.${name}.capabilities.${key} must be a boolean`);
      }
    }
  }
  if (provider.quirks !== undefined) {
    assert(isPlainObject(provider.quirks), `providers.${name}.quirks must be an object`);
    for (const key of QUIRK_KEYS) {
      if (provider.quirks[key] !== undefined) {
        assert(typeof provider.quirks[key] === 'boolean', `providers.${name}.quirks.${key} must be a boolean`);
      }
    }
  }
}

function assertDeescalation(policy) {
  assert(isPlainObject(policy), 'routing.deescalation must be an object');
  if (policy.enabled !== undefined) assert(typeof policy.enabled === 'boolean', 'routing.deescalation.enabled must be a boolean');
  for (const key of ['minEscalationRequests', 'probeRequests', 'probationRequests', 'maxAttempts', 'maxBackoffRequests', 'windowToolCalls', 'windowRequests', 'windowMs', 'retryAfterExhaustedRequests', 'minRecentToolCalls', 'maxMutationRepeats', 'relapseConfirmations', 'minFailureDenominator', 'chronicFailureThreshold', 'chronicRepeatedErrorGroups', 'chronicConsecutiveFailures', 'chronicCleanCheckpoints', 'minKimiRequests']) {
    if (policy[key] !== undefined) assert(Number.isInteger(policy[key]) && policy[key] >= 0, `routing.deescalation.${key} must be a non-negative integer`);
  }
  for (const key of ['minEscalationRequests', 'probeRequests', 'probationRequests', 'maxAttempts', 'maxBackoffRequests', 'windowToolCalls', 'windowRequests', 'minRecentToolCalls', 'maxMutationRepeats', 'relapseConfirmations', 'minFailureDenominator', 'chronicFailureThreshold', 'chronicRepeatedErrorGroups', 'chronicConsecutiveFailures', 'chronicCleanCheckpoints', 'minKimiRequests']) {
    if (policy[key] !== undefined) assert(policy[key] >= 1, `routing.deescalation.${key} must be at least 1`);
  }
  if (policy.noBenefitRequests !== undefined) assert(Number.isInteger(policy.noBenefitRequests) && policy.noBenefitRequests >= 0, 'routing.deescalation.noBenefitRequests must be a non-negative integer');
  if (policy.maxFailureRate !== undefined) assert(typeof policy.maxFailureRate === 'number' && policy.maxFailureRate >= 0 && policy.maxFailureRate <= 1, 'routing.deescalation.maxFailureRate must be between 0 and 1');
  if (policy.latencyCheckpoint !== undefined) {
    assert(isPlainObject(policy.latencyCheckpoint), 'routing.deescalation.latencyCheckpoint must be an object');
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
  const merged = { ...DEESCALATION_DEFAULTS, ...policy, minEscalationRequests: policy.minEscalationRequests ?? policy.minKimiRequests ?? DEESCALATION_DEFAULTS.minEscalationRequests };
  assert(merged.maxBackoffRequests >= merged.minEscalationRequests, 'routing.deescalation.maxBackoffRequests must be at least minEscalationRequests');
  assert(merged.minRecentToolCalls <= merged.windowToolCalls, 'routing.deescalation.minRecentToolCalls must not exceed windowToolCalls');
}

function assertEvidence(evidence, name) {
  assert(isPlainObject(evidence), `${name} must be an object`);
  for (const key of EVIDENCE_KEYS) {
    if (evidence[key] === undefined || evidence[key] === null) continue;
    assert(Number.isInteger(evidence[key]) && evidence[key] >= 1, `${name}.${key} must be an integer of at least 1, or null to disable it`);
  }
  if (evidence.contextScaleTokens !== undefined) assert(Number.isInteger(evidence.contextScaleTokens) && evidence.contextScaleTokens >= 0, `${name}.contextScaleTokens must be a non-negative integer`);
  if (evidence.contextScale !== undefined) assert(typeof evidence.contextScale === 'number' && evidence.contextScale >= 1, `${name}.contextScale must be a number of at least 1`);
}

function assertCategories(categories) {
  assert(isPlainObject(categories), 'routing.categories must be an object');
  for (const [id, definition] of Object.entries(categories)) {
    assert(isPlainObject(definition), `routing.categories.${id} must be an object`);
    if (definition.enabled !== undefined) assert(typeof definition.enabled === 'boolean', `routing.categories.${id}.enabled must be a boolean`);
    if (definition.reason !== undefined) assert(typeof definition.reason === 'string', `routing.categories.${id}.reason must be a string`);
    if (definition.gap !== undefined) {
      assert(isPlainObject(definition.gap), `routing.categories.${id}.gap must be an object`);
      for (const key of ['default', 'escalation']) {
        if (definition.gap[key] !== undefined) assert(typeof definition.gap[key] === 'number', `routing.categories.${id}.gap.${key} must be a number`);
      }
      if (definition.gap.sameHarness !== undefined) assert(typeof definition.gap.sameHarness === 'boolean', `routing.categories.${id}.gap.sameHarness must be a boolean`);
    }
  }
}

export function normalizeConfig(raw) {
  assert(isPlainObject(raw), 'Config must be a JSON object');
  assert(isPlainObject(raw.router), 'Missing router configuration');
  const router = raw.router;
  router.host = router.host || '127.0.0.1';
  assert(typeof router.host === 'string' && router.host.length > 0, 'router.host must be a string');
  assert(Number.isInteger(router.port) && router.port > 0 && router.port <= 65535, 'router.port must be an integer from 1 to 65535');
  assert(/^[a-f0-9]{32,}$/i.test(router.token || ''), 'router.token is missing or too short');

  assert(isPlainObject(raw.providers), 'Missing providers configuration');
  for (const [name, provider] of Object.entries(raw.providers)) assertProvider(name, provider);

  if (raw.routing !== undefined) {
    assert(isPlainObject(raw.routing), 'routing must be an object');
    const routing = raw.routing;
    if (routing.semanticTriage !== undefined) assert(typeof routing.semanticTriage === 'boolean', 'routing.semanticTriage must be a boolean');
    if (routing.triageMinChars !== undefined) assert(Number.isInteger(routing.triageMinChars) && routing.triageMinChars >= 0, 'routing.triageMinChars must be a non-negative integer');
    if (routing.triageConfidence !== undefined) assert(typeof routing.triageConfidence === 'number' && routing.triageConfidence >= 0 && routing.triageConfidence <= 1, 'routing.triageConfidence must be between 0 and 1');
    if (routing.triageTimeoutMs !== undefined) assert(Number.isInteger(routing.triageTimeoutMs) && routing.triageTimeoutMs >= 250, 'routing.triageTimeoutMs must be at least 250');
    if (routing.triageMaxInputChars !== undefined) assert(Number.isInteger(routing.triageMaxInputChars) && routing.triageMaxInputChars >= 500, 'routing.triageMaxInputChars must be at least 500');
    if (routing.roles !== undefined) {
      assert(isPlainObject(routing.roles), 'routing.roles must be an object');
      for (const role of ROLES) {
        if (routing.roles[role] !== undefined) assert(typeof routing.roles[role] === 'string' && routing.roles[role].trim().length > 0, `routing.roles.${role} must be a non-empty string`);
      }
    }
    if (routing.evidence !== undefined) assertEvidence(routing.evidence, 'routing.evidence');
    if (routing[LEGACY_EVIDENCE_KEY] !== undefined) assertEvidence(routing[LEGACY_EVIDENCE_KEY], 'routing.limits');
    if (routing.categories !== undefined) assertCategories(routing.categories);
    if (routing.minCategoryMargin !== undefined) assert(typeof routing.minCategoryMargin === 'number' && routing.minCategoryMargin >= 0, 'routing.minCategoryMargin must be a non-negative number');
    if (routing.deescalation !== undefined) assertDeescalation(routing.deescalation);
  }

  // Every role must name a provider that exists. Without `routing.roles` this
  // is the v1.6.3 requirement of Kimi and DeepSeek.
  const roles = rolesFor(raw);
  for (const role of ROLES) {
    assert(raw.providers[roles[role]], `routing.roles.${role} names unknown provider: ${roles[role]}`);
  }

  if (raw.updates !== undefined) {
    assert(isPlainObject(raw.updates), 'updates must be an object');
    const updates = raw.updates;
    if (updates.auto !== undefined) assert(typeof updates.auto === 'boolean', 'updates.auto must be a boolean');
    if (updates.source !== undefined) assert(typeof updates.source === 'string' && updates.source.trim().length > 0, 'updates.source must be a non-empty string');
    if (updates.launchdLabel !== undefined) assert(typeof updates.launchdLabel === 'string' && updates.launchdLabel.trim().length > 0, 'updates.launchdLabel must be a non-empty string');
  }
  if (raw.telemetry !== undefined) {
    assert(isPlainObject(raw.telemetry), 'telemetry must be an object');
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
