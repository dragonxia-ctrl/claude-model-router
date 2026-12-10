import type { EngineInterface, Register, TurnUsage } from 'claude-code'

import type { ModelBucket, SessionTotals, TokenCounts, TurnSummary } from '../types'

const EMPTY_TOKENS = (): TokenCounts => ({
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
})

function bucketFor(models: Map<string, ModelBucket>, model: string): ModelBucket {
  const existing = models.get(model)
  if (existing) return existing
  const bucket: ModelBucket = {
    model,
    requests: 0,
    requestsWithoutUsage: 0,
    durationMs: 0,
    tokens: EMPTY_TOKENS(),
  }
  models.set(model, bucket)
  return bucket
}

function addUsage(target: TokenCounts, usage: TurnUsage) {
  for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'] as const) {
    target[key] += Number(usage[key]) || 0
  }
}

function addBucket(target: ModelBucket, source: ModelBucket) {
  target.requests += source.requests
  target.requestsWithoutUsage += source.requestsWithoutUsage
  target.durationMs += source.durationMs
  for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'] as const) {
    target.tokens[key] += source.tokens[key]
  }
}

function emptyTotals(): SessionTotals {
  return { turnCount: 0, models: [] }
}

// The session accumulator only ever adds a turn once, on turn.complete, so a
// compaction between turns loses nothing: the earlier turns are already summed
// here, and compaction's own summarization runs as a fork with an agentId,
// never as a main-conversation turn.
function accumulateTurn(totals: SessionTotals, summary: TurnSummary): SessionTotals {
  const models = new Map<string, ModelBucket>()
  for (const bucket of totals.models) models.set(bucket.model, { ...bucket, tokens: { ...bucket.tokens } })
  for (const bucket of summary.models) addBucket(bucketFor(models, bucket.model), bucket)
  return { turnCount: totals.turnCount + 1, models: [...models.values()] }
}

function tokenTotal(tokens: TokenCounts): number {
  return tokens.input_tokens + tokens.output_tokens + tokens.cache_read_input_tokens + tokens.cache_creation_input_tokens
}

export function modelLabel(model: string): string {
  const id = model.toLowerCase()
  if (id.includes('deepseek')) return 'DeepSeek'
  if (id.includes('kimi')) return 'Kimi'
  return model
}

export function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (value >= 1000) return `${(value / 1000).toFixed(1).replace(/\.0$/, '')}k`
  return String(Math.round(value))
}

export function formatDuration(milliseconds: number): string {
  if (milliseconds >= 60_000) {
    const minutes = Math.floor(milliseconds / 60_000)
    const seconds = Math.floor((milliseconds % 60_000) / 1000)
    return `${minutes}m ${seconds}s`
  }
  return `${(milliseconds / 1000).toFixed(1)}s`
}

function percentage(value: number, total: number): string {
  return total > 0 ? `${Math.round((value / total) * 100)}%` : '0%'
}

// One row per model, the first prefixed by `label` and the rest aligned under
// its model column. Percentages are shares within this one set of rows.
function formatRows(models: ModelBucket[], label: string): string[] {
  const preferred = ['DeepSeek', 'Kimi']
  const ordered = [...models].sort((a, b) => {
    const aIndex = preferred.indexOf(modelLabel(a.model))
    const bIndex = preferred.indexOf(modelLabel(b.model))
    if (aIndex !== bIndex) return (aIndex < 0 ? 99 : aIndex) - (bIndex < 0 ? 99 : bIndex)
    return a.model.localeCompare(b.model)
  })
  const allTokens = ordered.reduce((sum, bucket) => sum + tokenTotal(bucket.tokens), 0)
  const allTime = ordered.reduce((sum, bucket) => sum + bucket.durationMs, 0)
  const indent = ' '.repeat(`${label} · `.length)
  return ordered.map((bucket, index) => {
    const tokens = tokenTotal(bucket.tokens)
    const missing = bucket.requestsWithoutUsage > 0
    const tokenText = missing && bucket.requests === bucket.requestsWithoutUsage
      ? 'usage unavailable'
      : `${formatTokens(tokens)} tok · ${percentage(tokens, allTokens)} tok`
    const timeText = `${formatDuration(bucket.durationMs)} · ${percentage(bucket.durationMs, allTime)} time`
    return `${index === 0 ? `${label} · ` : indent}${modelLabel(bucket.model).padEnd(8)} ${tokenText} · ${timeText}${missing ? ' · partial usage' : ''}`
  })
}

export function formatSummary(summary: TurnSummary): string[] {
  return formatRows(summary.models, summary.isAborted ? 'Usage (partial)' : 'Usage')
}

// A single completed turn would print the same numbers twice, so the session
// block starts at the second turn.
export function formatSession(totals: SessionTotals): string[] {
  if (totals.turnCount < 2) return []
  return formatRows(totals.models, 'Session')
}

function appendBucketDetails(lines: string[], models: ModelBucket[]) {
  for (const bucket of models) {
    lines.push(
      '',
      `${modelLabel(bucket.model)} (${bucket.model})`,
      `  Requests: ${bucket.requests}`,
      `  Input: ${bucket.tokens.input_tokens}`,
      `  Output: ${bucket.tokens.output_tokens}`,
      `  Cache read: ${bucket.tokens.cache_read_input_tokens}`,
      `  Cache creation: ${bucket.tokens.cache_creation_input_tokens}`,
      `  Total tokens: ${tokenTotal(bucket.tokens)}`,
      `  Model request time: ${formatDuration(bucket.durationMs)}`,
    )
    if (bucket.requestsWithoutUsage > 0) lines.push(`  Requests without reported usage: ${bucket.requestsWithoutUsage}`)
  }
}

export function formatDetailed(summary: TurnSummary | null, totals: SessionTotals = emptyTotals()): string {
  if (!summary && totals.turnCount === 0) return 'No completed main-conversation turn has been recorded yet.'
  const lines: string[] = []
  if (totals.turnCount > 0) {
    lines.push(`Session: ${totals.turnCount} completed main-conversation turn${totals.turnCount === 1 ? '' : 's'}, summed across context compactions`)
    appendBucketDetails(lines, totals.models)
  }
  if (summary) {
    if (lines.length) lines.push('', '---')
    lines.push(
      `Last turn ${summary.turnId}${summary.isAborted ? ' (partial: interrupted)' : ''}`,
      `Turn wall time: ${formatDuration(summary.durationMs)} (includes tools and other non-model work)`,
    )
    appendBucketDetails(lines, summary.models)
  }
  return lines.join('\n')
}

// Each conversation keeps its own snapshot in the plugin's cross-session store,
// keyed by the transcript's id. A single value shared by the process (module
// variable, or a plain $.state) is overwritten by whichever conversation wrote
// last, so opening an older conversation showed the newest one's numbers.
const STORE_PREFIX = 'usage-probe:session:'
const RECORD_KIND = 'usage-probe/1'

type ConversationRecord = {
  kind: typeof RECORD_KIND
  lastTurn: TurnSummary | null
  session: SessionTotals
  updatedAt: number
}

function emptyRecord(): ConversationRecord {
  return { kind: RECORD_KIND, lastTurn: null, session: emptyTotals(), updatedAt: 0 }
}

function isTokenCounts(value: unknown): value is TokenCounts {
  if (!value || typeof value !== 'object') return false
  const tokens = value as Record<string, unknown>
  return ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']
    .every(key => typeof tokens[key] === 'number')
}

function isModelBucket(value: unknown): value is ModelBucket {
  if (!value || typeof value !== 'object') return false
  const bucket = value as Record<string, unknown>
  return typeof bucket.model === 'string'
    && typeof bucket.requests === 'number'
    && typeof bucket.requestsWithoutUsage === 'number'
    && typeof bucket.durationMs === 'number'
    && isTokenCounts(bucket.tokens)
}

function isTotals(value: unknown): value is SessionTotals {
  if (!value || typeof value !== 'object') return false
  const totals = value as Record<string, unknown>
  return typeof totals.turnCount === 'number'
    && Array.isArray(totals.models)
    && totals.models.every(isModelBucket)
}

function isTurn(value: unknown): value is TurnSummary {
  if (!value || typeof value !== 'object') return false
  const turn = value as Record<string, unknown>
  return typeof turn.turnId === 'string'
    && typeof turn.durationMs === 'number'
    && typeof turn.isAborted === 'boolean'
    && Array.isArray(turn.models)
    && turn.models.every(isModelBucket)
}

function parseRecord(value: unknown): ConversationRecord {
  if (!value || typeof value !== 'object' || (value as { kind?: unknown }).kind !== RECORD_KIND) return emptyRecord()
  const raw = value as Record<string, unknown>
  return {
    kind: RECORD_KIND,
    lastTurn: isTurn(raw.lastTurn) ? raw.lastTurn : null,
    session: isTotals(raw.session) ? raw.session : emptyTotals(),
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
  }
}

async function conversationKey($: EngineInterface): Promise<string> {
  let id = ''
  try {
    id = await $.session.id()
  } catch {
    // Older builds without $.session.id fall back to the host's id.
  }
  if (!id) {
    try {
      id = (await $.env.get('CLAUDE_CODE_HOST_SESSION_ID')) ?? ''
    } catch {
      // Neither id is available; keep one shared bucket rather than failing.
    }
  }
  return `${STORE_PREFIX}${id || 'unknown'}`
}

// The id changes when another conversation is opened, so the cache is keyed by
// id: on a switch the record is read back for that conversation, and after a
// reload of this module the cache starts empty and is read back too.
let cachedKey: string | undefined
let cachedRecord: ConversationRecord = emptyRecord()

async function loadConversation($: EngineInterface): Promise<ConversationRecord> {
  const key = await conversationKey($)
  if (key !== cachedKey) {
    cachedKey = key
    try {
      cachedRecord = parseRecord(await $.store.get(key))
    } catch {
      cachedRecord = emptyRecord()
    }
  }
  return cachedRecord
}

async function saveConversation($: EngineInterface, record: ConversationRecord) {
  cachedRecord = { ...record, updatedAt: Date.now() }
  if (cachedKey === undefined) return
  try {
    await $.store.set(cachedKey, cachedRecord)
  } catch {
    // Keep the in-memory copy: the footer still works for this load even when
    // the store is unavailable or full.
  }
}

export const register: Register = on => {
  let active: { turnId: string; models: Map<string, ModelBucket> } | null = null

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'router-usage',
      description: 'Show real token usage and model request time for the session and the last turn',
    })
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (!e.agentId) {
      await loadConversation($)
      const models = new Map<string, ModelBucket>()
      // This plugin belongs to the DeepSeek/Kimi router. Keep both models
      // visible, including an explicit zero when one was not selected.
      bucketFor(models, 'deepseek-flash')
      bucketFor(models, 'kimi-k3.1-pro')
      active = { turnId: e.turnId, models }
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const started = Date.now()
    const result = yield* next(e)
    const durationMs = Math.max(0, Date.now() - started)
    if (!e.agentId && active?.turnId === e.turnId) {
      const bucket = bucketFor(active.models, result.usage?.model || e.model)
      bucket.requests += 1
      bucket.durationMs += durationMs
      if (result.usage) addUsage(bucket.tokens, result.usage)
      else bucket.requestsWithoutUsage += 1
    }
    return result
  })

  on('turn.complete', async ($, e, next) => {
    if (!e.agentId && active?.turnId === e.turnId) {
      const previous = await loadConversation($)
      const summary: TurnSummary = {
        turnId: e.turnId,
        durationMs: e.durationMs,
        isAborted: e.isAborted,
        models: [...active.models.values()],
      }
      active = null
      await saveConversation($, {
        kind: RECORD_KIND,
        lastTurn: summary,
        session: accumulateTurn(previous.session, summary),
        updatedAt: 0,
      })
      $.ui.invalidate('ui.render')
    }
    return next(e)
  })

  on('ui.render', { component: 'TurnDuration' }, async ($, e, next) => {
    const original = await next(e)
    if (e.surface !== 'terminal') return original
    const record = await loadConversation($)
    if (!record.lastTurn) return original
    const { Box, Text } = $.ui.resolve(e)
    const lines = [...formatSummary(record.lastTurn), ...formatSession(record.session)]
    if (!lines.length) return original
    return Box({
      flexDirection: 'column',
      children: [
        ...lines.map((line, index) => Text({ children: [line], dimColor: true })),
        original,
      ],
    })
  })

  on('command.run', { command: 'router-usage' }, async $ => {
    const record = await loadConversation($)
    return { text: formatDetailed(record.lastTurn, record.session) }
  })
}
