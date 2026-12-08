import { error } from './http-utils.mjs';
import { createUsageTap } from './usage.mjs';
import { costOfUsage } from './pricing.mjs';

function parseRetryAfterMs(value) {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

export async function forward({
  req, res, body, provider, requestId, telemetry, route, config,
  conversationKey, taskKey, purpose = 'main', onOutcome,
}) {
  const controller = new AbortController();
  const startedAt = new Date().toISOString();
  const start = performance.now();
  let clientClosed = false;
  let status = 0;
  let ttfbMs = null;
  let retryAfterMs = null;
  let upstreamRequestId = null;
  let usage = null;
  let outcome = 'unknown';
  let failureKind = null;
  let responseBytes = 0;
  let finished = false;
  let tap = null;

  const finish = () => {
    if (finished) return;
    finished = true;
    const contextTokens = usage
      ? (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0)
      : null;
    const cost = usage
      ? costOfUsage(provider.name, usage, { config: config || {}, at: startedAt })
      : null;
    const record = {
      at: startedAt,
      requestId,
      provider: provider.name,
      model: provider.model,
      purpose,
      outcome,
      httpStatus: status || null,
      ttfbMs,
      durationMs: Math.round(performance.now() - start),
      responseBytes,
      retryAfterMs,
      upstreamRequestId,
      usage,
      costUsd: cost?.usd ?? null,
      costBreakdown: cost?.breakdown ?? null,
      contextTokens,
      errorKind: failureKind,
      route,
      conversationKey,
      taskKey,
    };
    let observed = null;
    try { observed = onOutcome?.(record); } catch (err) {
      console.error(JSON.stringify({ event: 'outcome_observer_error', requestId, message: err.message }));
    }
    if (observed?.outcome) {
      const threeModelMode = route?.threeModelMode === true;
      record.route = {
        ...route,
        deescalationOutcome: observed.outcome,
        deescalationFailureClass: observed.failureClass || null,
        deescalationBlockers: observed.blockers ?? route.deescalationBlockers ?? null,
        probation: observed.probation ?? route.probation ?? null,
      };
      // request_complete already carries every successful three-model request.
      // The extra observation line exists for transitions and failures, where
      // it adds evidence that request_complete does not. In the two-model
      // engine, a successful probe is itself the transition, so it is kept.
      if (!threeModelMode || observed.outcome !== 'success') {
        console.log(JSON.stringify({
          event: threeModelMode ? 'provider_observation' : 'deescalation_probe_outcome',
          mode: threeModelMode ? 'three_model' : 'two_model',
          time: new Date().toISOString(), requestId,
          provider: provider.name, outcome: observed.outcome, httpStatus: status || null,
          errorKind: failureKind, failureClass: observed.failureClass ?? null,
          attempts: observed.attempts ?? null,
          probeSuccesses: observed.probeSuccesses ?? null,
          requiredKimiRequests: observed.requiredKimiRequests ?? null,
          availabilityFailures: observed.availabilityFailures ?? null,
          relapseStreak: observed.relapseStreak ?? observed.streak ?? null,
          probation: observed.probation ?? null,
          probationClean: observed.probationClean ?? null,
          requiredProbationRequests: observed.requiredProbationRequests ?? null,
          entryClean: observed.entryClean ?? null,
          health: observed.health ?? null,
          blockers: observed.blockers ?? null,
          retryAfterMs,
          upstreamRequestId,
        }));
      }
    }
    telemetry?.recordRequest?.(record);
  };

  res.on('close', () => {
    if (!res.writableEnded) {
      clientClosed = true;
      controller.abort();
    }
  });

  const headers = {
    'content-type': 'application/json', accept: req.headers.accept || 'application/json',
    'accept-encoding': 'identity', authorization: `Bearer ${provider.apiKey}`,
    'x-api-key': provider.apiKey, 'x-client-request-id': requestId,
    'anthropic-version': req.headers['anthropic-version'] || '2023-06-01',
  };
  if (req.headers['anthropic-beta']) headers['anthropic-beta'] = req.headers['anthropic-beta'];

  let upstream;
  try {
    upstream = await fetch(`${provider.baseUrl.replace(/\/$/, '')}${req.url}`, {
      method: 'POST', headers, body: JSON.stringify(body),
      signal: controller.signal, redirect: 'error',
    });
  } catch (err) {
    if (clientClosed) {
      outcome = 'client_aborted';
      failureKind = 'client_aborted';
    } else {
      outcome = 'upstream_error';
      failureKind = err?.name === 'AbortError' ? 'timeout' : 'connection';
      if (!res.headersSent) error(res, 502, 'upstream_connection_error', err.message);
    }
    finish();
    return;
  }

  status = upstream.status;
  ttfbMs = Math.round(performance.now() - start);
  retryAfterMs = parseRetryAfterMs(upstream.headers.get('retry-after'));
  upstreamRequestId = upstream.headers.get('x-request-id');
  outcome = status >= 200 && status < 300
    ? 'success'
    : status >= 500 ? 'upstream_5xx' : status >= 400 ? 'upstream_4xx' : 'upstream_other';
  if (outcome !== 'success') failureKind = `http_${status}`;
  tap = createUsageTap(upstream.headers.get('content-type'));

  res.statusCode = upstream.status;
  for (const name of ['content-type', 'cache-control', 'retry-after', 'x-request-id', 'x-should-retry']) {
    const value = upstream.headers.get(name);
    if (value) res.setHeader(name, value);
  }
  res.flushHeaders();
  try {
    for await (const chunk of upstream.body || []) {
      const bytes = Buffer.from(chunk);
      responseBytes += bytes.length;
      tap.push(bytes);
      if (!res.write(bytes)) {
        await new Promise(resolve => {
          const done = () => {
            res.off('drain', done);
            res.off('close', done);
            resolve();
          };
          res.once('drain', done);
          res.once('close', done);
        });
        if (clientClosed) break;
      }
    }
    usage = tap.end();
    if (clientClosed) {
      outcome = 'client_aborted';
      failureKind = 'client_aborted';
    }
    res.end();
  } catch (err) {
    usage = tap.end();
    if (clientClosed || controller.signal.aborted) {
      outcome = 'client_aborted';
      failureKind = 'client_aborted';
    } else {
      outcome = 'stream_error';
      failureKind = 'stream_error';
    }
    res.destroy(err);
  } finally {
    finish();
  }
}
