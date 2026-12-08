/**
 * Per-task budget ledger.
 *
 * A reservation is taken before an upstream call and settled once after it, so
 * concurrent branches of the same task cannot each spend the full cap. When
 * the actual cost is unknown (a billable response without usage), the
 * reservation is charged as a conservative fallback.
 */

function emptyEntry() {
  return { spentUsd: 0, calls: 0, reservedUsd: 0, reservedCalls: 0, updatedAt: Date.now() };
}

function round(value) {
  return Math.round(value * 1e6) / 1e6;
}

export function createBudgetLedger({ maxEntries = 2000, now = Date.now } = {}) {
  const tasks = new Map();

  function entryFor(key) {
    let entry = tasks.get(key);
    if (!entry) {
      entry = emptyEntry();
      tasks.set(key, entry);
      if (tasks.size > maxEntries) tasks.delete(tasks.keys().next().value);
    }
    // Refresh LRU order.
    tasks.delete(key);
    tasks.set(key, entry);
    return entry;
  }

  function snapshot(key) {
    const entry = tasks.get(key);
    if (!entry) return null;
    return {
      spentUsd: round(entry.spentUsd),
      calls: entry.calls,
      reservedUsd: round(entry.reservedUsd),
      reservedCalls: entry.reservedCalls,
      remainingUsd: undefined,
      updatedAt: new Date(entry.updatedAt).toISOString(),
    };
  }

  /**
   * @returns {{ok:boolean, reason?:string, reservation?:object, state:object}}
   */
  function reserve(key, { costUsd = 0, calls = 1, maxCostUsd = null, maxCalls = null } = {}) {
    const entry = entryFor(key);
    const cost = Math.max(0, Number(costUsd) || 0);
    const callCount = Math.max(1, Number(calls) || 1);
    const state = {
      spentUsd: round(entry.spentUsd),
      calls: entry.calls,
      reservedUsd: round(entry.reservedUsd),
      reservedCalls: entry.reservedCalls,
      maxCostUsd,
      maxCalls,
    };
    if (maxCostUsd !== null && maxCostUsd !== undefined
      && entry.spentUsd + entry.reservedUsd + cost > maxCostUsd + 1e-9) {
      return { ok: false, reason: 'budget_exceeded', state };
    }
    if (maxCalls !== null && maxCalls !== undefined
      && entry.calls + entry.reservedCalls + callCount > maxCalls) {
      return { ok: false, reason: 'call_limit_exceeded', state };
    }
    entry.reservedUsd += cost;
    entry.reservedCalls += callCount;
    entry.updatedAt = now();
    return {
      ok: true,
      reservation: { key, costUsd: cost, calls: callCount },
      state: {
        ...state,
        reservedUsd: round(entry.reservedUsd),
        reservedCalls: entry.reservedCalls,
      },
    };
  }

  function commit(reservation, actualCostUsd = null) {
    if (!reservation) return null;
    const entry = entryFor(reservation.key);
    entry.reservedUsd = Math.max(0, entry.reservedUsd - reservation.costUsd);
    entry.reservedCalls = Math.max(0, entry.reservedCalls - reservation.calls);
    const actual = actualCostUsd === null || actualCostUsd === undefined
      ? reservation.costUsd
      : Math.max(0, Number(actualCostUsd) || 0);
    entry.spentUsd += actual;
    entry.calls += reservation.calls;
    entry.updatedAt = now();
    return {
      spentUsd: round(entry.spentUsd),
      calls: entry.calls,
      chargedUsd: round(actual),
      reservationUsd: reservation.costUsd,
    };
  }

  function release(reservation, chargeUsd = 0) {
    return commit(reservation, chargeUsd);
  }

  function reset(key) {
    tasks.delete(key);
  }

  return { reserve, commit, release, snapshot, reset };
}
