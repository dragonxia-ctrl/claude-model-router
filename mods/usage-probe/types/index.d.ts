export type TokenCounts = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
}

export type ModelBucket = {
  model: string
  requests: number
  requestsWithoutUsage: number
  durationMs: number
  tokens: TokenCounts
}

export type TurnSummary = {
  turnId: string
  durationMs: number
  isAborted: boolean
  models: ModelBucket[]
}

export type SessionTotals = {
  turnCount: number
  models: ModelBucket[]
}

export type TurnSnapshot = TurnSummary & {
  sessionAfter: SessionTotals
}
