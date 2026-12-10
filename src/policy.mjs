/**
 * Cost-sensitive decision rules.
 *
 * The assessment layer produces probabilities; this module turns them into
 * bounded proposals. It never selects a provider directly: the decision engine
 * remains the only actuator and keeps every hard safety gate.
 */

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function usable(assessment, settings) {
  return Boolean(
    assessment
    && assessment.available
    && !assessment.ood
    && Number.isFinite(assessment.confidence)
    && assessment.confidence >= settings.minConfidence,
  );
}

/**
 * Initial route proposal. DeepSeek is kept only when its lower-bound success
 * probability is high enough and its expected cost does not exceed Kimi's.
 */
export function initialRoute(assessment, settings) {
  if (!usable(assessment, settings)) return null;
  const pSuccessLcb = assessment.pSuccessLcb;
  const eCostDeepseek = assessment.eCostDeepseek;
  const eCostKimi = assessment.eCostKimi;
  if (!Number.isFinite(pSuccessLcb) || !Number.isFinite(eCostDeepseek) || !Number.isFinite(eCostKimi)) return null;
  const useKimi = pSuccessLcb < settings.minSuccessProbability || eCostDeepseek > eCostKimi;
  return {
    provider: useKimi ? 'kimi' : 'deepseek',
    action: useKimi ? 'escalate' : 'stay',
    reason: useKimi
      ? `assessment: p_lcb ${pSuccessLcb.toFixed(2)} < ${settings.minSuccessProbability.toFixed(2)} or cost ${eCostDeepseek.toFixed(1)} > ${eCostKimi.toFixed(1)}`
      : `assessment: p_lcb ${pSuccessLcb.toFixed(2)} and cost ${eCostDeepseek.toFixed(1)} <= ${eCostKimi.toFixed(1)}`,
  };
}

/**
 * Recovery proposal. `extraCleanCheckpoints` can only raise the bar; a low
 * probe-success estimate can delay a probe. Both are bounded by config.
 */
export function recoveryAdjustment(assessment, settings) {
  if (!assessment) return null;
  if (!usable(assessment, settings)) {
    return { extraCleanCheckpoints: 0, probeAllowed: true, action: 'fallback', reason: 'assessment unusable' };
  }
  const risk = Number.isFinite(assessment.pRelapseUcb)
    ? assessment.pRelapseUcb
    : assessment.pRelapse;
  if (!Number.isFinite(risk)) {
    return { extraCleanCheckpoints: 0, probeAllowed: true, action: 'fallback', reason: 'no relapse estimate' };
  }
  const extra = clamp(
    Math.ceil((risk - settings.relapseRisk) / settings.riskStep),
    0,
    settings.maxExtraCleanCheckpoints,
  );
  const probeAllowed = !Number.isFinite(assessment.pProbeSuccess)
    || assessment.pProbeSuccess >= settings.probeSuccess;
  return {
    extraCleanCheckpoints: extra,
    probeAllowed,
    action: extra > 0 || !probeAllowed ? 'hold' : 'continue',
    reason: `assessment: relapse_ucb ${risk.toFixed(2)}, probe_success ${Number.isFinite(assessment.pProbeSuccess) ? assessment.pProbeSuccess.toFixed(2) : 'n/a'}`,
  };
}
