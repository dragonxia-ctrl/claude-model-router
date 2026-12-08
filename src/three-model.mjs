import { classifyRequest } from './classifier.mjs';
import { analyzeRecoveryWindow } from './progress.mjs';
import { inferStage } from './stage.mjs';
import { backoffRequests, probeFailureClass } from './deescalation.mjs';
import { estimateRequestCost, switchCost } from './pricing.mjs';
import { estimateContextTokens, isProviderConfigured, videoProviders } from './providers.mjs';

const STATE_KEY_SEPARATOR = '\u0000';
const DEFAULT_MAX_TOKENS = 8192;

export const THREE_MODEL_DEFAULTS = Object.freeze({
  // Opt in: the established two-model engine remains the default until a
  // deployment has a MiniMax key and has run the shadow decision log.
  enabled: false,
  // Shadow mode records what the policy would do but keeps the current model.
  // Turn it off only after the decision log has been reviewed.
  shadow: true,
  // Requests the current model must serve in the current stage before a
  // stall-driven switch is considered. Stage changes do not pay this gate.
  minStageRequests: 3,
  maxSwitchesPerStage: 1,
  // Optional hard caps. null means no cap.
  maxCostPerTask: null,
  maxCallsPerTask: null,
  switchCooldownRequests: 8,
  probationRequests: 2,
  stallConfirmations: 2,
  maxAttempts: 3,
});

export function threeModelSettings(config) {
  return { ...THREE_MODEL_DEFAULTS, ...(config.routing?.threeModel || {}) };
}

function stateKeyFor(decision) {
  return `${decision.conversationKey ?? ''}${STATE_KEY_SEPARATOR}${decision.taskKey ?? ''}`;
}

function conversationKeyOf(key, state) {
  return state?.conversationKey ?? key.split(STATE_KEY_SEPARATOR)[0];
}

function pickConfigured(config, ...names) {
  return names.find(name => isProviderConfigured(name, config)) || null;
}

/** Stage -> preferred model, with a cheaper fallback when a provider is absent. */
export function preferredModelForStage(stage, config = {}) {
  if (stage === 'design') return pickConfigured(config, 'minimax', 'deepseek', 'kimi');
  if (stage === 'terminal_diag') return pickConfigured(config, 'kimi', 'minimax', 'deepseek');
  return pickConfigured(config, 'deepseek', 'minimax', 'kimi');
}

function copyCooldowns(cooldowns = {}) {
  const next = {};
  for (const [edge, remaining] of Object.entries(cooldowns)) {
    const value = Math.max(0, (Number(remaining) || 0) - 1);
    if (value > 0) next[edge] = value;
  }
  return next;
}

function edgeKey(from, to) {
  return `${from}>${to}`;
}

function initialState(decision, stageInfo, model, at = Date.now()) {
  return {
    conversationKey: decision.conversationKey ?? null,
    taskKey: decision.taskKey,
    taskIndex: decision.task?.index ?? decision.lastUserIndex ?? 0,
    lastUserIndex: decision.lastUserIndex,
    model,
    stage: stageInfo.stage,
    stageConfidence: stageInfo.confidence,
    stageRequests: 0,
    stageSwitches: 0,
    attempts: 0,
    availabilityFailures: 0,
    probation: false,
    probationClean: 0,
    cooldowns: {},
    errorGroups: [],
    stallStreak: 0,
    lastSwitch: null,
    returnTo: null,
    lastFailure: null,
    forcedReview: false,
    shadow: false,
    contextTokens: null,
    at,
  };
}

export function createThreeModelPolicy(getConfig, options = {}) {
  const states = new Map();
  const lastProviders = new Map();
  const now = options.now || Date.now;
  const ledger = options.budgetLedger || null;

  function contextFor(previous, body) {
    if (previous?.contextTokens) return previous.contextTokens;
    return estimateContextTokens(body);
  }

  function budgetCheck(key, quote, settings) {
    const snapshot = ledger?.snapshot?.(key) || { spentUsd: 0, reservedUsd: 0, calls: 0, reservedCalls: 0 };
    const maxCost = settings.maxCostPerTask;
    const maxCalls = settings.maxCallsPerTask;
    if (maxCalls !== null && maxCalls !== undefined
      && snapshot.calls + snapshot.reservedCalls + 1 > maxCalls) {
      return { ok: false, reason: 'call_limit_exceeded', snapshot };
    }
    if (maxCost !== null && maxCost !== undefined
      && snapshot.spentUsd + snapshot.reservedUsd + quote.usd + quote.switchUsd > maxCost + 1e-9) {
      return { ok: false, reason: 'budget_exceeded', snapshot };
    }
    return { ok: true, snapshot };
  }

  function gateList({ key, target, current, previous, reviewReason, quote, settings, config, shadow, stageChanged, initial }) {
    const gates = [];
    const add = (id, ok, detail) => gates.push({ id, ok, detail });
    add('configured', isProviderConfigured(target, config), target);
    add('stage_or_stall', Boolean(reviewReason), reviewReason || 'no stage change or confirmed stall');
    // A stage change is itself the justification for moving; the minimum
    // residency gate exists to stop stall-driven churn inside one stage.
    const residency = reviewReason === 'stall'
      ? (previous?.stageRequests || 0) >= settings.minStageRequests
      : true;
    add('min_stage_requests', residency,
      `${previous?.stageRequests || 0}/${settings.minStageRequests}`);
    const switches = previous?.stageSwitches || 0;
    // A new stage starts a new switch budget; only same-stage churn is capped.
    const switchBudget = initial || reviewReason === 'return' || stageChanged
      ? true
      : switches < settings.maxSwitchesPerStage;
    add('max_switches_per_stage', switchBudget, `${switches}/${settings.maxSwitchesPerStage}`);
    const cooldown = previous?.cooldowns?.[edgeKey(current, target)] || 0;
    add('cooldown', cooldown <= 0, `${cooldown} requests`);
    const budget = settings.maxCostPerTask === null && settings.maxCallsPerTask === null
      ? { ok: true }
      : budgetCheck(key, quote, settings);
    add('budget', budget.ok, budget.reason || 'within cap');
    // Shadow is not a failure: it is the P1 observation mode.
    if (shadow) add('shadow', true, 'would switch is recorded, not applied');
    return gates;
  }

  function buildQuote(target, contextTokens, body, config, at) {
    const maxTokens = Number(body.max_tokens) > 0 ? Math.min(Number(body.max_tokens), 128_000) : DEFAULT_MAX_TOKENS;
    const estimate = estimateRequestCost(target, { contextTokens, maxTokens, config, at });
    return {
      target,
      contextTokens,
      maxTokens,
      usd: estimate.usd,
      switchUsd: 0,
      priceVersion: estimate.priceVersion,
    };
  }

  async function resolve(body, { semantic = true, session = null } = {}) {
    const config = getConfig();
    const settings = threeModelSettings(config);
    let decision = classifyRequest(body, { limits: config.routing?.limits, session });
    const key = stateKeyFor(decision);
    const previous = states.get(key);
    const at = now();
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const recovery = analyzeRecoveryWindow(
      messages,
      decision.task?.index ?? decision.lastUserIndex ?? 0,
      config.routing?.deescalation?.windowToolCalls ?? 12,
    );
    const stats = decision.stats || null;
    const stageInfo = inferStage({
      text: decision.taskText || '',
      interactive: decision.interactive === true,
      stats,
      recovery,
      previous: previous?.stage || null,
    });

    // Explicit choice is a hard constraint. It never enters the policy or
    // consumes the automatic switch budget.
    if (decision.source === 'explicit') {
      const model = decision.provider;
      const state = {
        ...(previous || initialState(decision, stageInfo, model, at)),
        model,
        stage: stageInfo.stage,
        stageConfidence: stageInfo.confidence,
        shadow: settings.shadow === true,
        lastUserIndex: decision.lastUserIndex,
        at,
      };
      const quote = buildQuote(model, contextFor(previous, body), body, config, at);
      quote.budgetOk = true;
      return {
        decision: {
          ...decision,
          stage: stageInfo.stage,
          stageConfidence: stageInfo.confidence,
          stageReasons: stageInfo.reasons,
          stageSignals: stageInfo.signals,
          threeModel: { explicit: true },
        },
        previousProvider: lastProviders.get(decision.conversationKey) ?? previous?.model ?? null,
        config,
        state,
        transition: { outcome: 'explicit', from: previous?.model || null, to: model },
        checkpoint: null,
        audit: { stage: stageInfo.stage, stageConfidence: stageInfo.confidence, stageReasons: stageInfo.reasons, gates: [] },
        quote,
      };
    }

    const configuredDefault = pickConfigured(config, 'deepseek', 'minimax', 'kimi');
    const current = previous?.model && isProviderConfigured(previous.model, config)
      ? previous.model
      : configuredDefault;
    const initial = !previous;

    const groups = recovery.errorGroupKeys || [];
    const newEvidence = groups.some(group => !(previous?.errorGroups || []).includes(group));
    const sameBlocker = groups.length > 0 && !newEvidence;
    const stallStreak = sameBlocker ? (previous?.stallStreak || 0) + 1 : 0;
    const stalled = Boolean(previous) && stallStreak >= settings.stallConfirmations;
    const stageChanged = Boolean(previous)
      && stageInfo.stage !== 'unknown'
      && stageInfo.confidence >= 0.6
      && stageInfo.stage !== previous.stage;

    const videoTarget = decision.hardCapability
      ? videoProviders(config)[0] || null
      : null;
    let target = current;
    let reviewReason = null;
    if (videoTarget && videoTarget !== current) {
      target = videoTarget;
      reviewReason = 'capability';
    } else if (initial) {
      target = preferredModelForStage(stageInfo.stage, config) || current;
      reviewReason = target !== current ? 'initial' : null;
    } else if (previous.returnTo && isProviderConfigured(previous.returnTo, config)) {
      target = previous.returnTo;
      reviewReason = 'return';
    } else if (previous.shadow === true && !settings.shadow && !stageChanged) {
      // P1 -> P2: a task that was only observed in shadow mode gets one review
      // when shadowing is switched off, so its preferred stage can take over.
      target = preferredModelForStage(stageInfo.stage, config) || current;
      reviewReason = target !== current ? 'shadow_exit' : null;
    } else if (stalled) {
      target = preferredModelForStage(stageInfo.stage, config) || current;
      reviewReason = target !== current ? 'stall' : null;
    } else if (stageChanged) {
      target = preferredModelForStage(stageInfo.stage, config) || current;
      reviewReason = target !== current ? 'stage_change' : null;
    } else if (previous.forcedReview) {
      target = preferredModelForStage(stageInfo.stage, config) || current;
      reviewReason = target !== current ? 'forced_review' : null;
    }

    const contextTokens = contextFor(previous, body);
    const quote = buildQuote(target, contextTokens, body, config, at);
    if (target !== current) {
      quote.switchUsd = switchCost(target, contextTokens, { config, at });
      quote.switchUsd = Math.max(0, quote.switchUsd);
    }
    quote.budgetOk = true;
    let gates = [];
    let allowed = target === current;
    if (target !== current) {
      gates = gateList({
        key, target, current, previous, reviewReason, quote, settings, config,
        shadow: settings.shadow, stageChanged, initial,
      });
      allowed = gates.every(gate => gate.ok);
    }

    const shadow = settings.shadow === true;
    const wouldSwitch = target !== current && allowed;
    let model = current;
    let switched = false;
    if (wouldSwitch && !shadow) {
      model = target;
      switched = true;
    }

    // The reservation gate is about the request that will actually be sent.
    const actualQuote = model === target ? quote : buildQuote(model, contextTokens, body, config, at);
    const budget = budgetCheck(key, actualQuote, settings);
    actualQuote.budgetOk = budget.ok;

    const newStage = stageChanged ? stageInfo.stage : (previous?.stage || stageInfo.stage);
    const state = {
      ...(previous || initialState(decision, stageInfo, model, at)),
      model,
      stage: newStage,
      stageConfidence: stageInfo.confidence,
      stageRequests: stageChanged ? 1 : switched ? 1 : (previous?.stageRequests || 0) + 1,
      stageSwitches: stageChanged ? (switched ? 1 : 0) : (previous?.stageSwitches || 0) + (switched ? 1 : 0),
      attempts: previous?.attempts || 0,
      probation: switched ? true : Boolean(previous?.probation),
      probationClean: switched ? 0 : (previous?.probationClean || 0),
      cooldowns: copyCooldowns(previous?.cooldowns),
      errorGroups: groups.slice(0, 20),
      stallStreak,
      lastSwitch: switched ? { from: current, to: target, at, reason: reviewReason } : (previous?.lastSwitch || null),
      returnTo: null,
      forcedReview: false,
      shadow,
      contextTokens,
      lastUserIndex: decision.lastUserIndex,
      taskIndex: previous?.taskIndex ?? decision.task?.index ?? 0,
      at,
    };

    const transitionOutcome = switched ? 'switch' : wouldSwitch && shadow ? 'shadow_switch' : 'stay';
    const source = switched
      ? (reviewReason === 'initial' ? 'three_model_initial'
        : reviewReason === 'capability' ? 'three_model_capability'
          : 'three_model_switch')
      : shadow && wouldSwitch ? 'three_model_shadow' : 'three_model';
    decision = {
      ...decision,
      provider: model,
      source,
      reason: '',
      stage: stageInfo.stage,
      stageConfidence: stageInfo.confidence,
      stageReasons: stageInfo.reasons,
      stageSignals: stageInfo.signals,
      threeModel: {
        target,
        wouldSwitch,
        switched,
        shadow,
        reviewReason,
        gates,
        stallStreak,
        stalled,
        stageChanged,
      },
    };
    // reasonText expects the pre-switch current; rebuild the final sentence so
    // a shadow target is not reported as the active model.
    if (wouldSwitch && !switched) {
      decision.reason = `stage ${stageInfo.stage}(${stageInfo.confidence.toFixed(2)}); shadow would switch ${current} -> ${target}`;
    } else if (!switched && target !== current) {
      const blocked = gates.filter(gate => !gate.ok).map(gate => gate.id);
      decision.reason = `stage ${stageInfo.stage}(${stageInfo.confidence.toFixed(2)}); ${target} blocked by ${blocked.join(', ')}`;
    } else if (!switched) {
      decision.reason = `stage ${stageInfo.stage}(${stageInfo.confidence.toFixed(2)}); stay on ${model}`;
    } else {
      decision.reason = `stage ${stageInfo.stage}(${stageInfo.confidence.toFixed(2)}); ${reviewReason || 'switch'} ${current} -> ${target}`;
    }

    return {
      decision,
      previousProvider: lastProviders.get(decision.conversationKey) ?? previous?.model ?? null,
      config,
      state,
      transition: {
        outcome: transitionOutcome,
        from: current,
        to: target,
        applied: switched,
        reviewReason,
        gates,
      },
      checkpoint: null,
      audit: {
        stage: stageInfo.stage,
        stageConfidence: stageInfo.confidence,
        stageReasons: stageInfo.reasons,
        stageChanged,
        stalled,
        stallStreak,
        reviewReason,
        gates,
        contextTokens,
        budget,
      },
      quote: actualQuote,
    };
  }

  function remember(decision, proposedState) {
    const state = proposedState || initialState(decision, { stage: 'unknown', confidence: 0 }, decision.provider, now());
    states.set(stateKeyFor(decision), {
      ...state,
      model: decision.provider,
      conversationKey: decision.conversationKey ?? null,
      taskKey: decision.taskKey,
      lastUserIndex: decision.lastUserIndex,
      at: now(),
    });
    if (decision.conversationKey) {
      lastProviders.delete(decision.conversationKey);
      lastProviders.set(decision.conversationKey, decision.provider);
      if (lastProviders.size > 2000) lastProviders.delete(lastProviders.keys().next().value);
    }
    if (states.size > 2000) states.delete(states.keys().next().value);
  }

  function observe(decision, record) {
    const key = stateKeyFor(decision);
    const previous = states.get(key);
    if (!previous) return null;
    const settings = threeModelSettings(getConfig());
    const state = { ...previous, at: now() };
    const totalPrompt = record.usage
      ? (record.usage.input_tokens || 0)
        + (record.usage.cache_read_input_tokens || 0)
        + (record.usage.cache_creation_input_tokens || 0)
      : 0;
    if (totalPrompt > 0) state.contextTokens = totalPrompt;

    if (record.outcome === 'success') {
      state.availabilityFailures = 0;
      state.lastFailure = null;
      let outcome = 'success';
      if (state.probation) {
        state.probationClean = (state.probationClean || 0) + 1;
        const target = Math.max(1, settings.probationRequests);
        if (state.probationClean >= target) {
          state.probation = false;
          state.probationClean = 0;
          state.attempts = 0;
          state.lastSwitch = null;
          outcome = 'probation_passed';
        } else {
          outcome = 'probation';
        }
      }
      states.set(key, state);
      return {
        outcome,
        attempts: state.attempts || 0,
        probation: state.probation === true,
        probationClean: state.probationClean || 0,
        requiredProbationRequests: Math.max(1, settings.probationRequests),
        availabilityFailures: state.availabilityFailures || 0,
      };
    }

    if (record.outcome === 'client_aborted') {
      states.set(key, state);
      return null;
    }

    const failureClass = probeFailureClass(record);
    state.lastFailure = {
      at: record.at || new Date(now()).toISOString(),
      class: failureClass,
      outcome: record.outcome ?? null,
      httpStatus: record.httpStatus ?? null,
      errorKind: record.errorKind ?? null,
    };
    // A transport outage says nothing about the model's task quality.
    if (failureClass === 'unavailable') {
      state.availabilityFailures = (state.availabilityFailures || 0) + 1;
      states.set(key, state);
      return {
        outcome: 'availability_failure',
        attempts: state.attempts || 0,
        availabilityFailures: state.availabilityFailures,
        probation: state.probation === true,
        probationClean: state.probationClean || 0,
      };
    }

    state.availabilityFailures = 0;
    state.attempts = (state.attempts || 0) + 1;
    state.probationClean = 0;
    const lastSwitch = state.lastSwitch;
    if (lastSwitch) {
      const cooldown = Math.min(32, Math.max(1, settings.switchCooldownRequests)
        * 2 ** Math.max(0, state.attempts - 1));
      state.cooldowns = {
        ...state.cooldowns,
        [edgeKey(lastSwitch.from, lastSwitch.to)]: cooldown,
      };
      state.returnTo = lastSwitch.from;
      state.probation = false;
      state.lastSwitch = null;
    }
    states.set(key, state);
    return {
      outcome: state.returnTo ? 'switch_failed' : 'quality_failure',
      failureClass,
      attempts: state.attempts,
      availabilityFailures: 0,
      probation: state.probation === true,
      probationClean: 0,
      returnTo: state.returnTo || null,
      cooldown: state.returnTo ? state.cooldowns[edgeKey(state.returnTo, decision.provider)] : null,
    };
  }

  function routingState() {
    return [...states.entries()].map(([key, state]) => ({
      conversationKey: conversationKeyOf(key, state),
      taskKey: state.taskKey,
      taskIndex: state.taskIndex,
      model: state.model,
      // Compatibility aliases for the existing operator CLI and tooling.
      provider: state.model,
      phase: state.stage,
      stage: state.stage,
      stageConfidence: state.stageConfidence,
      stageRequests: state.stageRequests,
      stageSwitches: state.stageSwitches,
      attempts: state.attempts,
      availabilityFailures: state.availabilityFailures || 0,
      probation: state.probation === true,
      probationClean: state.probationClean || 0,
      cooldowns: state.cooldowns || {},
      stallStreak: state.stallStreak || 0,
      lastSwitch: state.lastSwitch || null,
      returnTo: state.returnTo || null,
      lastFailure: state.lastFailure || null,
      contextTokens: state.contextTokens || null,
      shadow: state.shadow === true,
      forced: state.forcedReview === true,
      at: state.at ? new Date(state.at).toISOString() : null,
    }));
  }

  /**
   * Three-model analogue of the operator de-escalation request: schedule a
   * policy review. The next main request still has to pass the ordinary gates.
   */
  function requestDeescalation({ conversationKey, all = false } = {}) {
    const changed = [];
    for (const [key, previous] of states) {
      const keyConversation = conversationKeyOf(key, previous);
      if (!all && keyConversation !== conversationKey) continue;
      states.set(key, {
        ...previous,
        forcedReview: true,
        stageSwitches: 0,
        at: now(),
      });
      if (!changed.includes(keyConversation)) changed.push(keyConversation);
    }
    return changed;
  }

  return { resolve, remember, observe, routingState, requestDeescalation };
}
