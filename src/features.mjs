/**
 * Feature extraction for the assessment layer.
 *
 * Two heads share one versioned namespace:
 *   - transition: P(relapse within H | state, recent evidence)
 *   - capability: P(success on the selected provider | task, history)
 *
 * Every function is pure and returns finite numbers. Missing inputs become 0
 * and are listed in `missing`; the predictor rejects a head whose feature list
 * does not match the artifact, so a schema drift cannot silently mis-order a
 * vector.
 */

export const FEATURE_VERSION = 1;

const num = (value, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};
const flag = value => (value === true ? 1 : 0);
const log1p = value => Math.log1p(Math.max(0, num(value)));
const clamp01 = value => Math.min(1, Math.max(0, num(value)));

export const TRANSITION_FEATURES = Object.freeze([
  'task_requests_log',
  'attempts',
  'probe_successes',
  'clean_streak',
  'relapse_streak',
  'probation',
  'probation_clean',
  'availability_failures',
  'chronic',
  'entry_clean',
  'entry_blocker_count',
  'tool_calls_norm',
  'failed_results_norm',
  'failed_verifications',
  'repeated_error_groups',
  'trailing_failures',
  'max_mutation_repeats',
  'read_only_share',
  'verification_calls',
  'checkpoint_user',
  'checkpoint_tool',
  'checkpoint_request',
  'checkpoint_idle',
  'source_semantic',
  'source_evidence',
  'hard_capability',
]);

export const CAPABILITY_FEATURES = Object.freeze([
  'task_text_len_log',
  'code_block_count_log',
  'test_words',
  'architecture_words',
  'algorithm_words',
  'research_words',
  'hard_capability',
  'semantic_confidence',
  'semantic_kimi_vote',
  'task_requests_log',
  'prior_relapses',
  'chronic',
  'provider_kimi',
]);

const CODE_BLOCK = /```[\s\S]*?```/g;
const TEST_WORDS = /\b(?:test|tests|pytest|jest|vitest|unittest|spec|coverage|验证|测试|回归)\b/i;
const ARCHITECTURE_WORDS = /\b(?:architecture|refactor|design|module|interface|api|schema|架构|重构|设计|模块|接口)\b/i;
const ALGORITHM_WORDS = /\b(?:algorithm|complexity|optimize|performance|concurrency|algorithm|算法|复杂度|并发|优化)\b/i;
const RESEARCH_WORDS = /\b(?:research|literature|survey|paper|benchmark|citation|研究|文献|调研|论文|基准)\b/i;

function textOf(decision) {
  return typeof decision?.taskText === 'string' ? decision.taskText : '';
}

/**
 * @param {object} input
 * @param {object} [input.state] routing state (history entry)
 * @param {object} [input.recovery] analyzeRecoveryWindow output
 * @param {object} [input.decision] classifier decision
 * @param {string|null} [input.checkpointKind]
 * @param {boolean|null} [input.entryClean]
 * @param {string[]} [input.entryBlockers]
 * @param {number} [input.taskRequests]
 */
export function buildTransitionFeatures({
  state = {},
  recovery = {},
  decision = {},
  checkpointKind = null,
  entryClean = null,
  entryBlockers = [],
  taskRequests = 0,
} = {}) {
  state = state || {};
  recovery = recovery || {};
  decision = decision || {};
  entryBlockers = Array.isArray(entryBlockers) ? entryBlockers : [];
  const values = {
    task_requests_log: log1p(taskRequests),
    attempts: num(state.attempts),
    probe_successes: num(state.probeSuccesses),
    clean_streak: num(state.cleanStreak),
    relapse_streak: num(state.relapseStreak),
    probation: flag(state.probation),
    probation_clean: num(state.probationClean),
    availability_failures: num(state.availabilityFailures),
    chronic: flag(state.chronic),
    entry_clean: entryClean === null ? 0 : flag(entryClean),
    entry_blocker_count: Array.isArray(entryBlockers) ? entryBlockers.length : 0,
    tool_calls_norm: Math.min(1, num(recovery.toolCalls) / 200),
    failed_results_norm: Math.min(1, num(recovery.failedResults) / 50),
    failed_verifications: num(recovery.failedVerifications),
    repeated_error_groups: num(recovery.repeatedErrorGroups),
    trailing_failures: num(recovery.trailingFailures),
    max_mutation_repeats: num(recovery.maxMutationRepeats),
    read_only_share: clamp01(recovery.toolCalls ? num(recovery.readOnlyCalls) / num(recovery.toolCalls) : 0),
    verification_calls: num(recovery.verificationCalls),
    checkpoint_user: flag(checkpointKind === 'user'),
    checkpoint_tool: flag(checkpointKind === 'tool_window'),
    checkpoint_request: flag(checkpointKind === 'request_window'),
    checkpoint_idle: flag(checkpointKind === 'idle_window'),
    source_semantic: flag(decision.source === 'semantic'),
    source_evidence: flag(decision.source === 'evidence'),
    hard_capability: flag(decision.hardCapability),
  };
  return finalize(values, TRANSITION_FEATURES);
}

/**
 * @param {object} input
 * @param {object} [input.decision]
 * @param {object} [input.state]
 * @param {object|null} [input.taskCard]
 * @param {number} [input.taskRequests]
 */
export function buildCapabilityFeatures({
  decision = {},
  state = {},
  taskCard = null,
  taskRequests = 0,
} = {}) {
  const text = textOf(decision);
  const codeBlocks = (text.match(CODE_BLOCK) || []).length;
  const semanticConfidence = taskCard && Number.isFinite(Number(taskCard.confidence))
    ? clamp01(taskCard.confidence)
    : clamp01(decision.semanticConfidence);
  const values = {
    task_text_len_log: log1p(text.length),
    code_block_count_log: log1p(codeBlocks),
    test_words: TEST_WORDS.test(text) ? 1 : 0,
    architecture_words: ARCHITECTURE_WORDS.test(text) ? 1 : 0,
    algorithm_words: ALGORITHM_WORDS.test(text) ? 1 : 0,
    research_words: RESEARCH_WORDS.test(text) ? 1 : 0,
    hard_capability: flag(decision.hardCapability),
    semantic_confidence: semanticConfidence,
    semantic_kimi_vote: flag(taskCard?.provider === 'kimi'),
    task_requests_log: log1p(taskRequests),
    prior_relapses: num(state.priorRelapses ?? state.relapseEvents),
    chronic: flag(state.chronic),
    provider_kimi: flag(decision.provider === 'kimi'),
  };
  return finalize(values, CAPABILITY_FEATURES);
}

function finalize(values, names) {
  const ordered = {};
  const missing = [];
  for (const name of names) {
    const value = values[name];
    if (!Number.isFinite(value)) {
      ordered[name] = 0;
      missing.push(name);
    } else {
      ordered[name] = value;
    }
  }
  return { version: FEATURE_VERSION, names, values: ordered, missing };
}
