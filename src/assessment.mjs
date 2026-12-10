import { buildCapabilityFeatures, buildTransitionFeatures } from './features.mjs';
import { applyCalibration, clampProbability, sigmoid } from './calibration.mjs';
import { createModelRegistry } from './model-registry.mjs';
import { initialRoute, recoveryAdjustment } from './policy.mjs';

export const ASSESSMENT_DEFAULTS = Object.freeze({
  enabled: false,
  mode: 'shadow',
  modelPath: null,
  horizonRequests: 20,
  minConfidence: 0.5,
  minSuccessProbability: 0.8,
  relapseRisk: 0.3,
  riskStep: 0.1,
  maxExtraCleanCheckpoints: 2,
  probeSuccess: 0.85,
  kimiSuccessPrior: 0.95,
  maxFeatureZ: 6,
  cost: Object.freeze({
    deepseekPerRequest: 1,
    kimiPerRequest: 4.2,
    failureCost: 12,
    switchCost: 1.5,
  }),
});

const MODES = new Set(['off', 'shadow', 'advisory_raise', 'advisory_two_sided']);

export function assessmentSettings(config) {
  const raw = config?.routing?.assessment || {};
  return {
    ...ASSESSMENT_DEFAULTS,
    ...raw,
    cost: { ...ASSESSMENT_DEFAULTS.cost, ...(raw.cost || {}) },
    mode: MODES.has(raw.mode) ? raw.mode : ASSESSMENT_DEFAULTS.mode,
    enabled: raw.enabled === true,
  };
}

/** Whether a proposal may change behaviour. Shadow and off never do. */
export function isActuating(mode) {
  return mode === 'advisory_raise' || mode === 'advisory_two_sided';
}

function featureValue(features, name) {
  const value = features.values[name];
  return Number.isFinite(value) ? value : null;
}

/**
 * Logistic head with a Laplace-style interval. The artifact may carry the
 * coefficient covariance; without it the interval collapses to the point
 * estimate and `confidence` is reduced by the caller.
 */
export function predictHead(head, features) {
  const missing = [];
  let logitValue = Number(head.intercept) || 0;
  const z = [];
  for (let index = 0; index < head.features.length; index += 1) {
    const name = head.features[index];
    const raw = featureValue(features, name);
    if (raw === null) {
      missing.push(name);
      z.push(0);
      continue;
    }
    const mean = Number(head.mean[index]) || 0;
    const std = Number(head.std[index]) || 1;
    const standardized = (raw - mean) / std;
    z.push(standardized);
    logitValue += Number(head.coef[index]) * standardized;
  }

  let standardError = 0;
  if (Array.isArray(head.cov) && head.cov.length === z.length) {
    let variance = 0;
    for (let row = 0; row < z.length; row += 1) {
      if (!z[row]) continue;
      let inner = 0;
      for (let column = 0; column < z.length; column += 1) {
        inner += Number(head.cov[row][column]) * z[column];
      }
      variance += z[row] * inner;
    }
    standardError = Math.sqrt(Math.max(0, variance));
  }

  const calibration = head.calibration || { type: 'identity' };
  const p = applyCalibration(calibration, sigmoid(logitValue));
  const lcb = applyCalibration(calibration, sigmoid(logitValue - 1.96 * standardError));
  const ucb = applyCalibration(calibration, sigmoid(logitValue + 1.96 * standardError));
  const maxAbsZ = z.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
  return {
    p: clampProbability(p),
    lcb: clampProbability(Math.min(lcb, p)),
    ucb: clampProbability(Math.max(ucb, p)),
    maxAbsZ,
    missing,
    standardError,
  };
}

function modelAgeDays(model, now) {
  if (!model?.trainedAt) return null;
  const trainedAt = Date.parse(model.trainedAt);
  if (!Number.isFinite(trainedAt)) return null;
  return Math.max(0, (now() - trainedAt) / 86_400_000);
}

/**
 * Creates the assessment layer. `assess()` is synchronous and pure apart from
 * the model registry cache. Any missing artifact or invalid head returns an
 * `available: false` assessment; callers must treat that as "use the FSM".
 */
export function createAssessment({ getConfig, modelRegistry = null, logger = console, now = Date.now } = {}) {
  const registry = modelRegistry || createModelRegistry({ getConfig, logger });

  function assess({
    decision = {},
    state = {},
    recovery = null,
    checkpointKind = null,
    entryClean = null,
    entryBlockers = [],
    taskRequests = 0,
    phase = 'initial',
  } = {}) {
    const config = getConfig?.() || {};
    const settings = assessmentSettings(config);
    if (!settings.enabled || settings.mode === 'off') return null;

    const features = phase === 'recovery'
      ? buildTransitionFeatures({ state, recovery, decision, checkpointKind, entryClean, entryBlockers, taskRequests })
      : buildCapabilityFeatures({ decision, state, taskRequests });
    const model = registry.get();
    const headName = phase === 'recovery' ? 'transition' : 'capability';
    const head = model?.heads?.[headName] || null;
    const base = {
      enabled: true,
      mode: settings.mode,
      phase,
      available: false,
      modelVersion: model?.version || null,
      featureVersion: features.version,
      missingFeatures: features.missing,
      pSuccess: null,
      pSuccessLcb: null,
      pRelapse: null,
      pRelapseUcb: null,
      pProbeSuccess: null,
      eCostDeepseek: null,
      eCostKimi: null,
      confidence: 0,
      ood: false,
      route: null,
      adjustment: null,
      reasons: [],
    };

    if (!model) {
      return { ...base, reasons: [registry.status().error || 'no assessment model loaded'] };
    }
    if (!head) {
      return { ...base, reasons: [`model has no ${headName} head`] };
    }

    let prediction;
    try {
      prediction = predictHead(head, features);
    } catch (error) {
      logger?.error?.(JSON.stringify({ event: 'assessment_predict_error', message: error.message }));
      return { ...base, reasons: [`prediction failed: ${error.message}`] };
    }

    const missing = [...new Set([...features.missing, ...prediction.missing])];
    const ood = prediction.maxAbsZ > settings.maxFeatureZ;
    const ageDays = modelAgeDays(model, now);
    let confidence = 1;
    confidence *= Math.max(0.35, 1 - 0.02 * missing.length);
    if (ageDays !== null && ageDays > 30) confidence *= Math.max(0.5, 1 - (ageDays - 30) / 180);
    if (ood) confidence *= 0.5;
    const trainedOn = Number(model.metrics?.n);
    if (Number.isFinite(trainedOn) && trainedOn > 0) confidence *= Math.min(1, trainedOn / 200);
    confidence = clampProbability(confidence);

    const probeHead = model.heads?.probe_success;
    let pProbeSuccess = null;
    if (probeHead) {
      try {
        pProbeSuccess = predictHead(probeHead, features).p;
      } catch {
        pProbeSuccess = null;
      }
    }

    const assessment = {
      ...base,
      available: true,
      missingFeatures: missing,
      pProbeSuccess,
      confidence,
      ood,
      reasons: [`model ${model.version}`],
    };

    if (phase === 'recovery') {
      // The transition head emits P(relapse within the horizon); it is not a
      // success probability, so the cost model is intentionally left unset.
      assessment.pRelapse = prediction.p;
      assessment.pRelapseUcb = prediction.ucb;
      assessment.adjustment = recoveryAdjustment(assessment, settings);
      return assessment;
    }

    const pSuccess = prediction.p;
    const pSuccessLcb = prediction.lcb;
    const cost = settings.cost;
    assessment.pSuccess = pSuccess;
    assessment.pSuccessLcb = pSuccessLcb;
    assessment.eCostDeepseek = cost.deepseekPerRequest
      + (1 - pSuccess) * (cost.failureCost + cost.kimiPerRequest);
    assessment.eCostKimi = cost.kimiPerRequest
      + (1 - settings.kimiSuccessPrior) * cost.failureCost;
    assessment.route = initialRoute(assessment, settings);
    return assessment;
  }

  return {
    assess,
    settings: () => assessmentSettings(getConfig?.() || {}),
    status: () => registry.status(),
  };
}
