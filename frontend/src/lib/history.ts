export const DEFAULT_MAX_HISTORY_STEPS = 50

export interface HistoryState<T> {
  past: T[]
  present: T
  future: T[]
  coalesceKey: string | null
}

export interface HistoryLimitOptions {
  maxSteps?: number
}

export interface PushHistoryOptions extends HistoryLimitOptions {
  coalesceKey?: string | null
}

function normalizeMaxSteps(maxSteps: number | undefined): number {
  if (maxSteps === undefined || !Number.isFinite(maxSteps)) {
    return DEFAULT_MAX_HISTORY_STEPS
  }
  return Math.max(0, Math.floor(maxSteps))
}

function trimPast<T>(entries: T[], limit: number): T[] {
  if (limit === 0) return []
  if (entries.length <= limit) return entries
  return entries.slice(entries.length - limit)
}

function trimFuture<T>(entries: T[], limit: number): T[] {
  if (limit === 0) return []
  if (entries.length <= limit) return entries
  return entries.slice(0, limit)
}

export function createHistoryState<T>(initialPresent: T): HistoryState<T> {
  return {
    past: [],
    present: initialPresent,
    future: [],
    coalesceKey: null,
  }
}

export function pushHistoryState<T>(
  state: HistoryState<T>,
  nextPresent: T,
  options?: PushHistoryOptions,
): HistoryState<T> {
  const limit = normalizeMaxSteps(options?.maxSteps)
  const coalesceKey = options?.coalesceKey || null
  const shouldCoalesce = coalesceKey !== null && state.coalesceKey === coalesceKey
  const past = shouldCoalesce
    ? trimPast(state.past, limit)
    : trimPast([...state.past, state.present], limit)

  return {
    past,
    present: nextPresent,
    future: [],
    coalesceKey,
  }
}

export function undoHistoryState<T>(
  state: HistoryState<T>,
  options?: HistoryLimitOptions,
): HistoryState<T> {
  if (state.past.length === 0) return state
  const limit = normalizeMaxSteps(options?.maxSteps)
  const previous = state.past[state.past.length - 1]
  return {
    past: state.past.slice(0, -1),
    present: previous,
    future: trimFuture([state.present, ...state.future], limit),
    coalesceKey: null,
  }
}

export function redoHistoryState<T>(
  state: HistoryState<T>,
  options?: HistoryLimitOptions,
): HistoryState<T> {
  if (state.future.length === 0) return state
  const limit = normalizeMaxSteps(options?.maxSteps)
  const next = state.future[0]
  return {
    past: trimPast([...state.past, state.present], limit),
    present: next,
    future: state.future.slice(1),
    coalesceKey: null,
  }
}

export function resetHistoryState<T>(present: T): HistoryState<T> {
  return createHistoryState(present)
}
