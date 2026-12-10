import { classifyRequest } from './classifier.mjs';
import { classifySemantically } from './semantic.mjs';
import { analyzeRecoveryWindow } from './progress.mjs';
import { backoffRequests, chronicRecoveryTask, deescalationSettings, evaluateRecovery, probeFailureClass } from './deescalation.mjs';
import { createAssessment, isActuating } from './assessment.mjs';
import { assessTaskConfidence } from './confidence.mjs';

const STATE_KEY_SEPARATOR = '\u0000';

/**
 * A conversation can contain several tasks. One state per conversation let an
 * interleaved task overwrite another task's residency and probe state, which
 * produced phantom K->D->K pulses. Keep one state per (conversation, task).
 */
function stateKeyFor(decision) {
  return `${decision.conversationKey ?? ''}${STATE_KEY_SEPARATOR}${decision.taskKey ?? ''}`;
}

function conversationKeyOf(key, state) {
  return state?.conversationKey ?? key.split(STATE_KEY_SEPARATOR)[0];
}

function initialState(decision, settings, at = Date.now()) {
  const kimi = decision.provider === 'kimi';
  return {
    provider: decision.provider,
    conversationKey: decision.conversationKey ?? null,
    taskKey: decision.taskKey,
    taskIndex: decision.task?.index ?? decision.lastUserIndex,
    lastUserIndex: decision.lastUserIndex,
    phase: kimi ? 'kimi' : 'deepseek',
    kimiRequests: kimi ? 1 : 0,
    requiredKimiRequests: kimi ? settings.minKimiRequests : 0,
    attempts: 0,
    probeSuccesses: 0,
    recovered: false,
    // A successful probe only starts probation; it is not yet proof that the
    // task is stable on DeepSeek. `probationRequests` counts subsequent main
    // requests and `probationReady` means the current clean request can close
    // probation once its upstream outcome is known.
    probation: false,
    taskRequests: 1,
    probationClean: 0,
    probationReady: false,
    cleanStreak: 0,
    relapseStreak: 0,
    latencyCooldown: 0,
    availabilityFailures: 0,
    lastProbeFailure: null,
    toolCallsAtCheck: decision.stats?.toolCalls ?? 0,
    requestsAtCheck: kimi ? 1 : 0,
    checkpointAt: at,
    forceCheckpoint: false,
    at,
  };
}

function kimiState(decision, previous, settings, attempts = 0, at = Date.now()) {
  return {
    ...initialState({ ...decision, provider: 'kimi' }, settings, at),
    attempts,
    requiredKimiRequests: attempts ? backoffRequests(settings, attempts) : settings.minKimiRequests,
    // Turning back to Kimi after a probe failure also starts the latency
    // cooldown, so a fast DeepSeek period cannot immediately bounce back.
    latencyCooldown: attempts > 0 ? settings.latencyCheckpoint?.cooldownRequests ?? 0 : 0,
    lastUserIndex: decision.lastUserIndex,
    taskIndex: previous?.taskIndex ?? decision.task?.index ?? decision.lastUserIndex,
    taskRequests: (previous?.taskRequests || 0) + 1,
  };
}

export function createDecisionEngine(getConfig, options = {}) {
  const history = new Map();
  const assessmentLayer = options.assessment
    || createAssessment({ getConfig, logger: options.logger });
  // Per-task state cannot answer "which provider produced the assistant turns
  // already in this conversation". A new task in the same session would then
  // look like a first request (previousProvider null), so Kimi thinking blocks
  // with Kimi signatures could reach DeepSeek and be rejected. Keep the last
  // routed provider per conversation for sanitization, escalation attribution,
  // switch metrics, and the latency switch flag.
  const lastProviders = new Map();
  const triageCache = new Map();
  const now = options.now || Date.now;
  const triage = options.semanticTriage || (args => classifySemantically({ ...args, onComplete: options.onTriage }));

  async function semanticResolve(decision, config) {
    if (!config.routing?.semanticTriage || !decision.triageCandidate) return decision;
    const minChars = config.routing.triageMinChars || 40;
    if (decision.taskText.length < minChars) return decision;
    let semanticDecision = triageCache.get(decision.taskKey);
    if (!semanticDecision) {
      try {
        semanticDecision = await triage({ text: decision.taskText, config });
        triageCache.set(decision.taskKey, semanticDecision);
        if (triageCache.size > 1000) triageCache.delete(triageCache.keys().next().value);
      } catch (error) {
        console.error(JSON.stringify({ event: 'semantic_triage_fallback', message: error.message }));
      }
    }
    if (!semanticDecision) return decision;
    const threshold = config.routing.triageConfidence ?? 0.8;
    const useKimi = semanticDecision.provider === 'kimi' && semanticDecision.confidence >= threshold;
    return {
      ...decision,
      provider: useKimi ? 'kimi' : 'deepseek',
      source: 'semantic',
      reason: `semantic ${semanticDecision.provider} (${semanticDecision.category}, confidence ${semanticDecision.confidence})`,
    };
  }

  function recoveryFor(decision, previous, body, settings) {
    return analyzeRecoveryWindow(
      Array.isArray(body.messages) ? body.messages : [],
      previous.taskIndex ?? decision.task?.index ?? 0,
      settings.windowToolCalls,
    );
  }

  /**
   * Plan a transition without changing history. Preview therefore has no state
   * side effects. `remember` commits the plan only when forwarding a main
   * request; count_tokens never advances the state machine.
   */
  function planRecovery(decision, previous, body, settings) {
    const state = {
      ...previous,
      lastUserIndex: decision.lastUserIndex,
      forceCheckpoint: false,
      at: now(),
    };
    const latency = settings.latencyCheckpoint || {};
    const latencyCooldown = previous.phase === 'kimi' ? Math.max(0, (previous.latencyCooldown || 0) - 1) : 0;
    state.latencyCooldown = latencyCooldown;
    const recovery = recoveryFor(decision, previous, body, settings);
    const toolCallsNow = decision.stats?.toolCalls || 0;
    const toolCallsSinceCheck = toolCallsNow - (previous.toolCallsAtCheck || 0);
    const newUser = previous.lastUserIndex !== decision.lastUserIndex;
    const residencyServed = previous.kimiRequests >= (previous.requiredKimiRequests ?? 0);
    // A long turn used to lock Kimi until the next user message. Tool progress
    // is one checkpoint clock; request count and elapsed time are independent
    // exits for turns whose tool calls arrive slowly.
    const midTurn = previous.phase === 'kimi' && !newUser
      && toolCallsSinceCheck >= settings.windowToolCalls
      && residencyServed;
    const nextKimiRequests = previous.kimiRequests + 1;
    const requestWindow = previous.phase === 'kimi' && !newUser && !midTurn
      && nextKimiRequests - (previous.requestsAtCheck ?? 0) >= settings.windowRequests
      && residencyServed;
    const idleWindow = previous.phase === 'kimi' && !newUser && !midTurn && !requestWindow
      && now() - (previous.checkpointAt ?? previous.at ?? 0) >= settings.windowMs
      && residencyServed;
    // Latency is an optional fourth checkpoint clock. It only applies in a
    // mechanical phase (reads and test runs) where a faster provider helps,
    // and only after the cooldown that follows a return to Kimi.
    const mechanicalCalls = (recovery.readOnlyCalls || 0) + (recovery.verificationCalls || 0);
    const mechanicalShare = recovery.toolCalls ? mechanicalCalls / recovery.toolCalls : 0;
    // Without recent tool evidence we cannot tell a mechanical phase from a
    // design-heavy one, so the latency clock stays closed.
    const mechanicalPhase = recovery.toolCalls > 0 && mechanicalShare >= (latency.minReadOnlyShare ?? 0.5);
    const latencyPressure = Boolean(latency.enabled && options.latencyTracker?.pressure?.());
    const latencyWindow = previous.phase === 'kimi' && !newUser && !midTurn && !requestWindow && !idleWindow
      && residencyServed
      && latencyPressure && mechanicalPhase
      && (previous.latencyCooldown || 0) <= 0
      && now() - (previous.checkpointAt ?? previous.at ?? 0) >= (latency.fastWindowMs ?? 0);
    const manual = previous.phase === 'kimi' && previous.forceCheckpoint === true;
    const checkpoint = newUser || midTurn || requestWindow || idleWindow || latencyWindow || manual;
    const checkpointKind = manual ? 'manual'
      : newUser ? 'user'
        : midTurn ? 'tool_window'
          : requestWindow ? 'request_window'
            : idleWindow ? 'idle_window'
              : latencyWindow ? 'latency_window' : null;
    const entry = evaluateRecovery(recovery, settings);
    // During a half-open probe, too little tool activity is not itself a
    // relapse. New failures, repeated errors and failed verification are.
    const health = evaluateRecovery(recovery, { ...settings, minRecentToolCalls: 0 });
    // Tasks with substantial cumulative failure evidence must pass more than
    // one clean checkpoint before another probe; a single quiet window is not
    // proof that an unstable task has actually recovered.
    const chronic = chronicRecoveryTask(decision.stats, settings);
    // The assessment layer is advisory: it can raise the number of clean
    // checkpoints or delay a probe, never remove a safety gate. Shadow mode is
    // pure observation and must not change a single routing decision.
    const transitionAssessment = assessmentLayer.assess({
      decision,
      state: previous,
      recovery,
      checkpointKind,
      entryClean: entry.clean,
      entryBlockers: entry.blockers,
      taskRequests: (previous.taskRequests || 0) + 1,
      phase: 'recovery',
    });
    const adjustment = transitionAssessment && isActuating(transitionAssessment.mode)
      ? transitionAssessment.adjustment
      : null;
    const baseCleanCheckpoints = chronic
      ? Math.max(1, settings.chronicCleanCheckpoints ?? 2)
      : 1;
    // Optional guard for very long tasks. Disabled by default: at a clean
    // checkpoint, elapsed task length has not predicted the next relapse on
    // the measured telemetry (bench/task-length.mjs). Keep this opt-in.
    const longTaskThreshold = Number(settings.longTaskRequests) || 0;
    const longTask = longTaskThreshold > 0 && (previous.taskRequests || 0) >= longTaskThreshold;
    const requiredCleanCheckpoints = (longTask ? Math.max(baseCleanCheckpoints, 2) : baseCleanCheckpoints)
      + (adjustment?.extraCleanCheckpoints || 0);
    let transition = null;

    const confirmations = Math.max(1, settings.relapseConfirmations ?? 1);
    if (previous.phase === 'probe') {
      if (decision.hardCapability || health.serious) {
        const attempts = (previous.attempts || 0) + 1;
        Object.assign(state, kimiState(decision, previous, settings, attempts, now()));
        decision = {
          ...decision,
          provider: 'kimi',
          source: decision.hardCapability ? 'probe_blocked' : 'probe_relapsed',
          reason: decision.hardCapability
            ? 'hard capability requires Kimi'
            : `DeepSeek probe relapsed: ${health.blockers.join('; ')}`,
        };
        transition = { outcome: decision.hardCapability ? 'probe_blocked' : 'probe_relapsed', attempts, blockers: health.blockers };
      } else if (health.soft) {
        const streak = (previous.relapseStreak || 0) + 1;
        if (streak >= confirmations) {
          const attempts = (previous.attempts || 0) + 1;
          Object.assign(state, kimiState(decision, previous, settings, attempts, now()));
          decision = {
            ...decision,
            provider: 'kimi',
            source: 'probe_relapsed',
            reason: `DeepSeek probe relapsed after ${streak} reviews: ${health.blockers.join('; ')}`,
          };
          transition = { outcome: 'probe_relapsed', attempts, streak, blockers: health.blockers };
        } else {
          state.relapseStreak = streak;
          state.provider = 'deepseek';
          decision = {
            ...decision,
            provider: 'deepseek',
            source: 'probe',
            reason: `probe failure pending confirmation ${streak}/${confirmations}: ${health.blockers.join('; ')}`,
          };
          transition = { outcome: 'probe_relapse_pending', streak, confirmations, blockers: health.blockers };
        }
      } else {
        state.relapseStreak = 0;
        state.provider = 'deepseek';
        decision = {
          ...decision,
          provider: 'deepseek',
          source: 'probe',
          reason: `DeepSeek recovery probe ${state.probeSuccesses + 1}/${settings.probeRequests}`,
        };
        transition = { outcome: 'probe_continue' };
      }
    } else if (previous.probation) {
      // A probe only buys a probation trial. The task becomes recovered after
      // `probationRequests` consecutive clean main requests. The final request
      // is closed in observe(), so an upstream failure cannot pass probation.
      const probationTarget = Math.max(1, settings.probationRequests ?? 1);
      const nextClean = entry.clean && health.clean ? (previous.probationClean || 0) + 1 : 0;
      if (decision.hardCapability || health.serious) {
        const attempts = (previous.attempts || 0) + 1;
        Object.assign(state, kimiState(decision, previous, settings, attempts, now()));
        decision = {
          ...decision,
          provider: 'kimi',
          source: decision.hardCapability ? 'probation_blocked' : 'probation_relapsed',
          reason: decision.hardCapability
            ? 'hard capability requires Kimi'
            : `DeepSeek probation relapsed: ${health.blockers.join('; ')}`,
        };
        transition = {
          outcome: decision.hardCapability ? 'probation_blocked' : 'probation_relapsed',
          attempts,
          blockers: health.blockers,
        };
      } else if (health.soft) {
        const streak = (previous.relapseStreak || 0) + 1;
        if (streak >= confirmations) {
          const attempts = (previous.attempts || 0) + 1;
          Object.assign(state, kimiState(decision, previous, settings, attempts, now()));
          decision = {
            ...decision,
            provider: 'kimi',
            source: 'probation_relapsed',
            reason: `DeepSeek probation relapsed after ${streak} reviews: ${health.blockers.join('; ')}`,
          };
          transition = { outcome: 'probation_relapsed', attempts, streak, blockers: health.blockers };
        } else {
          state.relapseStreak = streak;
          state.provider = 'deepseek';
          state.phase = 'deepseek';
          state.probation = true;
          state.probationClean = 0;
          state.probationReady = false;
          decision = {
            ...decision,
            provider: 'deepseek',
            source: 'probation',
            reason: `probation failure pending confirmation ${streak}/${confirmations}: ${health.blockers.join('; ')}`,
          };
          transition = { outcome: 'probation_pending', streak, confirmations, blockers: health.blockers };
        }
      } else if (nextClean >= probationTarget) {
        state.provider = 'deepseek';
        state.phase = 'deepseek';
        state.probation = true;
        state.probationClean = nextClean;
        state.probationReady = true;
        state.relapseStreak = 0;
        decision = {
          ...decision,
          provider: 'deepseek',
          source: 'probation',
          reason: `DeepSeek probation clean ${nextClean}/${probationTarget}; awaiting request outcome`,
        };
        transition = { outcome: 'probation_ready', streak: nextClean, required: probationTarget };
      } else {
        state.provider = 'deepseek';
        state.phase = 'deepseek';
        state.probation = true;
        state.probationClean = nextClean;
        state.probationReady = false;
        state.relapseStreak = 0;
        decision = {
          ...decision,
          provider: 'deepseek',
          source: 'probation',
          reason: `DeepSeek probation clean window ${nextClean}/${probationTarget}`,
        };
        transition = {
          outcome: 'probation',
          streak: nextClean,
          required: probationTarget,
          blockers: entry.clean ? null : entry.blockers,
        };
      }
    } else if (previous.recovered) {
      // The original soft capability/progress reasons are cumulative. After a
      // successful probe they must not immediately re-escalate the same task.
      // Serious evidence still relapses at once; soft evidence must persist for
      // relapseConfirmations consecutive reviews, so one trailing tool failure
      // cannot undo a clean probe.
      if (decision.hardCapability || health.serious) {
        const attempts = (previous.attempts || 0) + 1;
        Object.assign(state, kimiState(decision, previous, settings, attempts, now()));
        decision = {
          ...decision,
          provider: 'kimi',
          source: 'relapse',
          reason: decision.hardCapability ? 'hard capability requires Kimi' : `new recovery failures: ${health.blockers.join('; ')}`,
        };
        transition = { outcome: 'relapse', attempts, blockers: health.blockers };
      } else if (health.soft) {
        const streak = (previous.relapseStreak || 0) + 1;
        if (streak >= confirmations) {
          const attempts = (previous.attempts || 0) + 1;
          Object.assign(state, kimiState(decision, previous, settings, attempts, now()));
          decision = {
            ...decision,
            provider: 'kimi',
            source: 'relapse',
            reason: `confirmed recovery failures (${streak}): ${health.blockers.join('; ')}`,
          };
          transition = { outcome: 'relapse', attempts, streak, blockers: health.blockers };
        } else {
          state.relapseStreak = streak;
          state.provider = 'deepseek';
          decision = {
            ...decision,
            provider: 'deepseek',
            source: 'deescalated',
            reason: `recovery failure pending confirmation ${streak}/${confirmations}: ${health.blockers.join('; ')}`,
          };
          transition = { outcome: 'relapse_pending', streak, confirmations, blockers: health.blockers };
        }
      } else {
        state.relapseStreak = 0;
        state.provider = 'deepseek';
        decision = {
          ...decision,
          provider: 'deepseek',
          source: 'deescalated',
          reason: 'recovery probe passed and the recent window remains clean',
        };
      }
    } else {
      state.phase = 'kimi';
      state.provider = 'kimi';
      state.kimiRequests += 1;
      // A chronic task must show consecutive clean checkpoints, not one quiet
      // sample. Ordinary tasks keep the one-clean-checkpoint behaviour.
      if (checkpoint) {
        state.cleanStreak = entry.clean ? (previous.cleanStreak || 0) + 1 : 0;
      }
      decision = {
        ...decision,
        provider: 'kimi',
        source: 'sticky',
        reason: 'same task remains on Kimi until a safe recovery checkpoint',
      };
      if (decision.hardCapability) {
        if (checkpoint) transition = { outcome: 'capability_blocked' };
      } else if (previous.attempts >= settings.maxAttempts
        && (!settings.retryAfterExhaustedRequests
          || previous.kimiRequests < settings.retryAfterExhaustedRequests)) {
        if (checkpoint) transition = { outcome: 'attempts_exhausted' };
      } else if (previous.kimiRequests < state.requiredKimiRequests) {
        if (checkpoint) transition = { outcome: 'backoff' };
      } else if (checkpoint && entry.clean && state.cleanStreak >= requiredCleanCheckpoints
        && adjustment?.probeAllowed !== false) {
        const cleanStreakAtProbe = state.cleanStreak;
        state.kimiRequests = previous.kimiRequests;
        state.phase = 'probe';
        state.provider = 'deepseek';
        state.probeSuccesses = 0;
        // A new probe cycle starts a new confirmation series. Without this a
        // pending soft failure from the previous cycle could relapse after one
        // review of the new cycle.
        state.relapseStreak = 0;
        state.cleanStreak = 0;
        decision = {
          ...decision,
          provider: 'deepseek',
          source: 'deescalation_probe',
          reason: `clean recent window at ${checkpointKind === 'user' ? 'a new user' : `a ${checkpointKind}`} checkpoint`,
        };
        transition = {
          outcome: 'probe_started',
          cleanStreak: cleanStreakAtProbe,
          requiredCleanCheckpoints,
          chronic,
        };
      } else if (checkpoint && entry.clean) {
        transition = {
          outcome: 'recovery_stabilizing',
          cleanStreak: state.cleanStreak,
          requiredCleanCheckpoints,
          chronic,
          blockers: [`${state.cleanStreak}/${requiredCleanCheckpoints} consecutive clean checkpoints`],
        };
      } else if (checkpoint && !entry.clean) {
        state.cleanStreak = 0;
        transition = {
          outcome: 'recovery_blocked',
          cleanStreak: 0,
          requiredCleanCheckpoints,
          chronic,
          blockers: entry.blockers,
        };
      }
    }

    // Every evaluated checkpoint resets all checkpoint baselines, so a blocked
    // window is retried on the next request/tool/time interval.
    if (checkpoint) {
      state.toolCallsAtCheck = toolCallsNow;
      state.requestsAtCheck = state.kimiRequests;
      state.checkpointAt = now();
    }
    const audit = {
      checkpoint: checkpoint ? checkpointKind : null,
      entryClean: checkpoint ? entry.clean : null,
      entryBlockers: checkpoint ? entry.blockers : null,
      health: checkpoint ? {
        clean: health.clean,
        serious: health.serious,
        soft: health.soft,
        blockers: health.blockers,
      } : null,
      chronic,
      requiredCleanCheckpoints,
      cleanStreak: state.cleanStreak || 0,
      attempts: state.attempts || 0,
      probeSuccesses: state.probeSuccesses || 0,
      relapseStreak: state.relapseStreak || 0,
      availabilityFailures: state.availabilityFailures || 0,
      probation: state.probation === true,
      probationClean: state.probationClean || 0,
      probationReady: state.probationReady === true,
      requiredProbationRequests: Math.max(1, settings.probationRequests ?? 1),
    };
    state.taskRequests = (previous.taskRequests || 0) + 1;
    audit.assessment = transitionAssessment;
    return { decision, state, transition, checkpoint: checkpoint ? checkpointKind : null, audit };
  }

  async function resolve(body, { semantic = true, session = null } = {}) {
    const config = getConfig();
    let decision = classifyRequest(body, { limits: config.routing?.limits, session });
    const previous = history.get(stateKeyFor(decision));
    const sameTask = Boolean(previous);
    const settings = deescalationSettings(config);
    let state = null;
    let transition = null;
    let checkpoint = null;
    let audit = null;
    const initialAssessment = assessmentLayer.assess({
      decision,
      state: previous,
      recovery: null,
      checkpointKind: null,
      taskRequests: (previous?.taskRequests || 0) + 1,
      phase: 'initial',
    });

    if (sameTask && settings.enabled && config.providers?.deepseek?.apiKey && decision.source !== 'explicit'
      && (previous.phase === 'kimi' || previous.phase === 'probe' || previous.recovered || previous.probation)) {
      const plan = planRecovery(decision, previous, body, settings);
      decision = plan.decision;
      state = plan.state;
      transition = plan.transition;
      checkpoint = plan.checkpoint;
      audit = plan.audit;
    } else {
      if (sameTask && decision.source !== 'explicit' && previous.provider === 'kimi') {
        decision = {
          ...decision,
          provider: 'kimi',
          source: 'sticky',
          reason: settings.enabled && !config.providers?.deepseek?.apiKey
            ? 'same task remains on Kimi because DeepSeek is not configured'
            : 'same task remains on Kimi; de-escalation is disabled',
        };
      } else if (semantic && decision.source !== 'explicit') {
        decision = await semanticResolve(decision, config);
      }
      // Optional self-confidence assessment for ambiguous tasks. It is its own
      // multi-sample probe, so it does not depend on the `semantic` flag above.
      const assessmentSettings = config.routing?.assessment;
      if (assessmentSettings?.enabled && decision.triageCandidate
        && !decision.hardCapability && decision.provider === 'deepseek') {
        try {
          const confidence = await assessTaskConfidence({ taskText: decision.taskText, config, fetchImpl: fetch });
          decision.assessment = {
            ...initialAssessment,
            confidence: confidence.triage.confidence,
            entropy: confidence.entropy,
            category: confidence.triage.category,
          };
          audit = { ...(audit || {}), assessment: decision.assessment };
        } catch (error) {
          console.error(JSON.stringify({ event: 'confidence_assessment_error', message: error.message }));
        }
      }
      // Initial routing is the only place the assessment may choose a provider.
      // It runs after semantic triage so a calibrated assessment cannot be
      // silently undone, and only when no task residency exists yet.
      if (initialAssessment && !sameTask && isActuating(initialAssessment.mode)
        && decision.source !== 'explicit' && !decision.hardCapability
        && initialAssessment.route?.provider
        && (initialAssessment.route.provider === 'kimi'
          || initialAssessment.mode === 'advisory_two_sided')
        && initialAssessment.route.provider !== decision.provider) {
        decision = {
          ...decision,
          provider: initialAssessment.route.provider,
          source: 'assessment',
          reason: initialAssessment.route.reason,
        };
      }
      if (sameTask && decision.source !== 'explicit' && decision.provider === previous.phase
        && !previous.recovered && !previous.probation) {
        state = {
          ...previous,
          provider: decision.provider,
          lastUserIndex: decision.lastUserIndex,
          taskRequests: (previous.taskRequests || 0) + 1,
          at: now(),
        };
        if (decision.provider === 'kimi') state.kimiRequests += 1;
      } else {
        state = decision.provider === 'kimi'
          ? kimiState(decision, sameTask ? previous : null, settings, 0, now())
          : initialState(decision, settings, now());
      }
    }

    return {
      decision,
      previousProvider: lastProviders.get(decision.conversationKey) ?? previous?.provider,
      config,
      state,
      transition,
      checkpoint,
      audit: audit ?? (initialAssessment ? { assessment: initialAssessment } : null),
    };
  }

  function remember(decision, proposedState) {
    const settings = deescalationSettings(getConfig());
    history.set(stateKeyFor(decision), {
      ...(proposedState || initialState(decision, settings, now())),
      provider: decision.provider,
      conversationKey: decision.conversationKey ?? null,
      taskKey: decision.taskKey,
      lastUserIndex: decision.lastUserIndex,
      at: now(),
    });
    if (decision.conversationKey) {
      // Refresh insertion order so the cap evicts the least recently routed
      // conversation, matching the task-state cap below.
      lastProviders.delete(decision.conversationKey);
      lastProviders.set(decision.conversationKey, decision.provider);
      if (lastProviders.size > 2000) lastProviders.delete(lastProviders.keys().next().value);
    }
    if (history.size > 2000) history.delete(history.keys().next().value);
  }

  /** Commit request outcomes after upstream I/O, including failed probe requests. */
  function observe(decision, record) {
    // Latency samples are global provider measurements, so record them even
    // when this request is not part of a probe.
    options.latencyTracker?.observe?.(record);
    const previous = history.get(stateKeyFor(decision));
    if (!previous) return null;
    const settings = deescalationSettings(getConfig());
    if (previous.probation) {
      if (decision.source === 'explicit' || decision.provider !== 'deepseek') return null;
      const state = { ...previous, at: now() };
      // A clean request was already counted in planRecovery. Any non-success
      // breaks the probation streak; a transport failure says nothing about
      // task quality, so it does not consume a quality attempt or return to Kimi.
      if (record.outcome !== 'success') {
        state.probationClean = 0;
        state.probationReady = false;
        if (record.outcome === 'client_aborted') {
          history.set(stateKeyFor(decision), state);
          return null;
        }
        const failureClass = probeFailureClass(record);
        state.lastProbationFailure = {
          at: record.at || new Date(now()).toISOString(),
          class: failureClass,
          outcome: record.outcome ?? null,
          httpStatus: record.httpStatus ?? null,
          errorKind: record.errorKind ?? null,
        };
        history.set(stateKeyFor(decision), state);
        return {
          outcome: 'probation_request_failed',
          failureClass,
          attempts: state.attempts || 0,
          probeSuccesses: state.probeSuccesses || 0,
          relapseStreak: 0,
          availabilityFailures: state.availabilityFailures || 0,
          requiredKimiRequests: state.requiredKimiRequests || 0,
          probation: true,
          probationClean: 0,
          requiredProbationRequests: Math.max(1, settings.probationRequests ?? 1),
          httpStatus: record.httpStatus ?? null,
          errorKind: record.errorKind ?? null,
        };
      }
      if (!previous.probationReady) return null;
      // The final clean probation request succeeded. Only now is the task
      // recovered; a successful HTTP probe alone was not enough.
      state.probation = false;
      state.probationClean = 0;
      state.probationReady = false;
      state.phase = 'deepseek';
      state.provider = 'deepseek';
      state.recovered = true;
      state.attempts = 0;
      state.relapseStreak = 0;
      state.cleanStreak = 0;
      state.requestsAtCheck = 0;
      state.checkpointAt = now();
      state.forceCheckpoint = false;
      history.set(stateKeyFor(decision), state);
      return {
        outcome: 'probation_passed',
        attempts: 0,
        probeSuccesses: state.probeSuccesses || 0,
        relapseStreak: 0,
        availabilityFailures: state.availabilityFailures || 0,
        requiredKimiRequests: 0,
        probation: false,
        probationClean: 0,
        requiredProbationRequests: Math.max(1, settings.probationRequests ?? 1),
      };
    }
    if (previous.phase !== 'probe') return null;
    if (decision.source === 'explicit' || decision.provider !== 'deepseek') return null;
    const state = { ...previous, at: now() };
    let transition = null;

    if (record.outcome !== 'success' && record.outcome !== 'client_aborted') {
      const failureClass = probeFailureClass(record);
      state.phase = 'kimi';
      state.kimiRequests = 0;
      state.probeSuccesses = 0;
      state.recovered = false;
      state.probation = false;
      state.probationClean = 0;
      state.probationReady = false;
      state.cleanStreak = 0;
      // The failed probe ends the current confirmation series; the next probe
      // must collect its own evidence. Without this, a pending soft failure
      // survives a 5xx/400 probe failure and can relapse the next cycle early.
      state.relapseStreak = 0;
      state.requestsAtCheck = 0;
      state.checkpointAt = now();
      state.forceCheckpoint = false;
      state.latencyCooldown = settings.latencyCheckpoint?.cooldownRequests ?? 0;
      state.lastProbeFailure = {
        at: record.at || new Date(now()).toISOString(),
        class: failureClass,
        outcome: record.outcome ?? null,
        httpStatus: record.httpStatus ?? null,
        errorKind: record.errorKind ?? null,
      };
      if (failureClass === 'unavailable') {
        // A transient outage is not evidence that DeepSeek cannot do the task.
        // Do not consume the quality attempt budget; after three consecutive
        // availability failures apply a separate bound so we still stop paying
        // for a doomed probe on every residency cycle.
        state.availabilityFailures = (previous.availabilityFailures || 0) + 1;
        state.requiredKimiRequests = state.availabilityFailures >= 3
          ? backoffRequests(settings, state.availabilityFailures - 2)
          : settings.minKimiRequests;
        transition = {
          outcome: 'probe_unavailable',
          failureClass,
          attempts: state.attempts || 0,
          probeSuccesses: 0,
          relapseStreak: 0,
          probation: false,
          availabilityFailures: state.availabilityFailures,
          requiredKimiRequests: state.requiredKimiRequests,
          httpStatus: record.httpStatus ?? null,
          errorKind: record.errorKind ?? null,
        };
      } else {
        // invalid_request (typically our own 400) is not availability either.
        // It consumes a bounded retry attempt so a persistent configuration
        // bug stops probing instead of retrying forever.
        state.availabilityFailures = 0;
        state.attempts = (previous.attempts || 0) + 1;
        state.requiredKimiRequests = backoffRequests(settings, state.attempts);
        transition = {
          outcome: 'probe_invalid_request',
          failureClass,
          attempts: state.attempts,
          probeSuccesses: 0,
          relapseStreak: 0,
          probation: false,
          requiredKimiRequests: state.requiredKimiRequests,
          httpStatus: record.httpStatus ?? null,
          errorKind: record.errorKind ?? null,
        };
      }
    } else if (record.outcome === 'success') {
      state.probeSuccesses += 1;
      state.availabilityFailures = 0;
      state.lastProbeFailure = null;
      if (state.probeSuccesses >= settings.probeRequests) {
        state.phase = 'deepseek';
        state.kimiRequests = 0;
        state.requiredKimiRequests = 0;
        // Do not reset attempts here. A probe proves reachability; attempts are
        // cleared only when the post-probe probation window is clean, so a
        // repeated recovery/relapse cycle inherits its exponential backoff.
        state.recovered = false;
        state.probation = true;
        state.probationClean = 0;
        state.probationReady = false;
        state.cleanStreak = 0;
        state.relapseStreak = 0;
        state.latencyCooldown = 0;
        state.requestsAtCheck = 0;
        state.checkpointAt = now();
        state.forceCheckpoint = false;
        transition = {
          outcome: 'probe_succeeded',
          attempts: state.attempts || 0,
          probeSuccesses: state.probeSuccesses,
          probation: true,
          probationClean: 0,
          requiredProbationRequests: Math.max(1, settings.probationRequests ?? 1),
          relapseStreak: 0,
          availabilityFailures: 0,
          requiredKimiRequests: 0,
        };
      } else {
        transition = {
          outcome: 'probe_continue',
          attempts: state.attempts || 0,
          probeSuccesses: state.probeSuccesses,
          requiredProbeRequests: settings.probeRequests,
        };
      }
    }
    if (transition?.failureClass) {
      record.probeFailureClass = transition.failureClass;
      record.probeOutcome = transition.outcome;
    }

    // provider remains the actual upstream used by this request. phase records
    // what the next non-explicit request should do after a failed probe.
    history.set(stateKeyFor(decision), state);
    return transition;
  }

  /** Non-sensitive in-memory routing state; task text and message bodies are absent. */
  function routingState() {
    return [...history.entries()].map(([stateKey, state]) => ({
      conversationKey: conversationKeyOf(stateKey, state),
      taskKey: state.taskKey,
      taskIndex: state.taskIndex,
      taskRequests: state.taskRequests || 0,
      provider: state.provider,
      phase: state.phase,
      kimiRequests: state.kimiRequests,
      requiredKimiRequests: state.requiredKimiRequests,
      attempts: state.attempts,
      probeSuccesses: state.probeSuccesses,
      recovered: state.recovered,
      probation: state.probation === true,
      probationClean: state.probationClean || 0,
      probationReady: state.probationReady === true,
      cleanStreak: state.cleanStreak || 0,
      relapseStreak: state.relapseStreak || 0,
      latencyCooldown: state.latencyCooldown || 0,
      availabilityFailures: state.availabilityFailures || 0,
      lastProbeFailure: state.lastProbeFailure || null,
      lastProbationFailure: state.lastProbationFailure || null,
      toolCallsAtCheck: state.toolCallsAtCheck,
      requestsAtCheck: state.requestsAtCheck,
      checkpointAt: state.checkpointAt ? new Date(state.checkpointAt).toISOString() : null,
      forced: state.forceCheckpoint === true,
      at: state.at ? new Date(state.at).toISOString() : null,
    }));
  }

  /**
   * Schedule an operator-requested recovery checkpoint. The next main request
   * still has to pass the ordinary clean-window and hard-capability gates.
   */
  function requestDeescalation({ conversationKey, all = false } = {}) {
    const settings = deescalationSettings(getConfig());
    const changed = [];
    for (const [key, previous] of history) {
      const keyConversation = conversationKeyOf(key, previous);
      if (!all && keyConversation !== conversationKey) continue;
      if (previous.provider !== 'kimi' && previous.phase !== 'probe') continue;
      history.set(key, {
        ...previous,
        phase: 'kimi',
        provider: 'kimi',
        kimiRequests: Math.max(previous.kimiRequests || 0, settings.minKimiRequests),
        requiredKimiRequests: 0,
        attempts: 0,
        probeSuccesses: 0,
        recovered: false,
        probation: false,
        probationClean: 0,
        probationReady: false,
        cleanStreak: 0,
        relapseStreak: 0,
        latencyCooldown: 0,
        lastProbationFailure: null,
        forceCheckpoint: true,
        checkpointAt: 0,
        at: now(),
      });
      if (!changed.includes(keyConversation)) changed.push(keyConversation);
    }
    return changed;
  }

  return { resolve, remember, observe, routingState, requestDeescalation };
}
