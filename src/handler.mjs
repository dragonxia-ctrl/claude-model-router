import { randomUUID } from 'node:crypto';
import { sanitizeForProvider } from './sanitize.mjs';
import { forward } from './upstream.mjs';
import { authorized, json, error, readJson } from './http-utils.mjs';
import { health, models } from './views.mjs';
import { liveHealth, readinessHealth, deepHealth } from './health.mjs';
import { ROUTER_VERSION } from './version.mjs';
import { createDecisionEngine } from './decision-engine.mjs';
import { createTelemetry } from './telemetry.mjs';
import { createLatencyTracker } from './latency.mjs';
import { sessionTagFor } from './session.mjs';

export function createHandler(configSource, options = {}) {
  const getConfig = typeof configSource === 'function' ? configSource : () => configSource;
  const updateChecker = options.updateChecker || null;
  const telemetry = options.telemetry && typeof options.telemetry.recordRequest === 'function'
    ? options.telemetry
    : options.telemetry === false ? null : createTelemetry({
      ...(getConfig().telemetry || {}),
      ...(options.telemetryOptions || {}),
    });
  const latencyTracker = options.latencyTracker || createLatencyTracker(getConfig, { now: options.now });
  const engine = createDecisionEngine(getConfig, {
    ...options,
    latencyTracker,
    onTriage(record) {
      telemetry?.recordRequest?.({
        at: new Date().toISOString(),
        requestId: randomUUID(),
        provider: record.provider,
        model: record.model,
        purpose: 'semantic_triage',
        outcome: record.outcome,
        durationMs: record.durationMs,
        usage: record.usage,
        errorKind: record.errorKind,
      });
      options.onTriage?.(record);
    },
  });
  const handler = async (req, res) => {
    const requestId = randomUUID();
    try {
      const url = new URL(req.url, 'http://localhost');
      const pathname = url.pathname;
      if (req.method === 'GET' && pathname === '/health') { json(res, 200, health(getConfig())); return; }
      if (req.method === 'GET' && pathname === '/health/live') { json(res, 200, liveHealth()); return; }
      if (req.method === 'GET' && pathname === '/version') {
        const autoUpdate = getConfig().updates?.auto === true;
        if (updateChecker) {
          void updateChecker.refresh().catch(() => {});
          json(res, 200, { ...updateChecker.info(), autoUpdate });
        } else {
          json(res, 200, {
            current: ROUTER_VERSION,
            latest: null,
            status: 'unknown',
            updateAvailable: false,
            checkedAt: null,
            repository: 'dragonxia-ctrl/claude-model-router',
            autoUpdate,
          });
        }
        return;
      }
      if (req.method === 'GET' && pathname === '/health/ready') {
        const report = readinessHealth(getConfig());
        json(res, report.ok ? 200 : 503, report);
        return;
      }
      if (req.method === 'GET' && pathname === '/health/deep') {
        if (!authorized(req, getConfig().router.token)) { error(res, 401, 'authentication_error', 'Invalid local token'); return; }
        json(res, 200, deepHealth(getConfig(), telemetry));
        return;
      }
      if (req.method === 'GET' && (pathname === '/metrics' || pathname === '/metrics/json')) {
        if (!authorized(req, getConfig().router.token)) { error(res, 401, 'authentication_error', 'Invalid local token'); return; }
        if (!telemetry) { error(res, 503, 'telemetry_disabled', 'Telemetry is disabled'); return; }
        if (pathname === '/metrics/json') json(res, 200, telemetry.snapshot());
        else {
          res.statusCode = 200;
          res.setHeader('content-type', 'text/plain; version=0.0.4; charset=utf-8');
          res.end(telemetry.renderPrometheus());
        }
        return;
      }
      if (!authorized(req, getConfig().router.token)) {
        error(res, 401, 'authentication_error', 'Invalid local token'); return;
      }
      if (req.method === 'GET' && pathname === '/v1/models') { json(res, 200, models(getConfig())); return; }
      if (req.method === 'GET' && pathname === '/v1/router/state') {
        json(res, 200, { states: engine.routingState() });
        return;
      }
      if (req.method === 'POST' && pathname === '/v1/router/deescalate') {
        const request = await readJson(req);
        const all = request.all === true;
        const conversationKey = typeof request.conversationKey === 'string' ? request.conversationKey : null;
        if (!all && !conversationKey) {
          error(res, 400, 'invalid_request_error', 'Provide conversationKey or {"all":true}');
          return;
        }
        const changed = engine.requestDeescalation({ conversationKey, all });
        console.log(JSON.stringify({
          event: 'deescalation_requested', time: new Date().toISOString(),
          all, conversationKey: conversationKey || null, changed: changed.length,
        }));
        if (!all && changed.length === 0) {
          error(res, 404, 'not_found_error', 'No active Kimi state for this conversation');
          return;
        }
        json(res, 200, { ok: true, changed: changed.length, conversationKeys: changed });
        return;
      }
      if (req.method !== 'POST' || !['/v1/messages', '/v1/messages/count_tokens', '/v1/router/preview'].includes(pathname)) {
        error(res, 404, 'not_found_error', 'Unsupported endpoint'); return;
      }
      let body = await readJson(req);
      // Read before sanitizing; only the hashed tag is logged, never the uuid.
      const session = sessionTagFor(req.headers, body.metadata);
      // The client-facing model name is diagnostic only (auto, an alias, or a
      // Claude model id); it is replaced with the provider model below.
      const requestedModel = typeof body.model === 'string' ? body.model : null;
      const isPreview = pathname === '/v1/router/preview';
      const { decision, previousProvider, config, state, transition, checkpoint, audit } = await engine.resolve(body, {
        semantic: pathname === '/v1/messages' || isPreview,
        session,
      });
      const provider = { ...config.providers[decision.provider], name: decision.provider };
      if (isPreview) {
        json(res, 200, {
          provider: decision.provider, model: provider.model,
          reason: decision.reason, source: decision.source, stats: decision.stats || null,
        });
        return;
      }
      if (!provider.apiKey) {
        error(res, 503, 'configuration_error', `${provider.name} key missing; run claude-router configure`); return;
      }
      if (pathname === '/v1/messages') {
        body = sanitizeForProvider(body, previousProvider, decision.provider);
        engine.remember(decision, state);
      }
      body.model = provider.model;
      const blockers = transition?.blockers ?? audit?.entryBlockers ?? null;
      const assessment = audit?.assessment ?? null;
      const route = {
        selectedProvider: provider.name,
        source: decision.source,
        previousProvider: previousProvider || null,
        // Explicit override telemetry: only when the user selects a provider
        // that differs from the previously selected one.
        override: decision.source === 'explicit' && previousProvider
          && previousProvider !== provider.name ? 1 : 0,
        escalated: Boolean(previousProvider && previousProvider !== provider.name && provider.name === 'kimi'),
        deescalationOutcome: pathname === '/v1/messages' ? transition?.outcome || null : null,
        deescalationFailureClass: transition?.failureClass || null,
        deescalationCheckpoint: checkpoint || null,
        // Keep the checkpoint's own outcome separate from the observed probe
        // outcome that replaces `deescalationOutcome` after the response.
        deescalationCheckpointOutcome: pathname === '/v1/messages' ? transition?.outcome || null : null,
        deescalationEntryClean: audit?.entryClean ?? null,
        deescalationBlockers: blockers,
        deescalationHealth: audit?.health ?? null,
        deescalationChronic: audit?.chronic ?? null,
        deescalationCleanStreak: audit?.cleanStreak ?? state?.cleanStreak ?? null,
        deescalationRequiredCleanCheckpoints: audit?.requiredCleanCheckpoints ?? null,
        attempts: state?.attempts ?? null,
        probeSuccesses: state?.probeSuccesses ?? null,
        relapseStreak: state?.relapseStreak ?? null,
        availabilityFailures: state?.availabilityFailures ?? null,
        probation: state?.probation === true,
        probationClean: state?.probationClean ?? 0,
        probationReady: state?.probationReady === true,
        taskRequests: state?.taskRequests ?? 0,
        episodeId: decision.conversationKey ? `${decision.conversationKey}:${state?.taskIndex ?? 0}` : null,
        assessment: assessment ? {
          mode: assessment.mode,
          available: assessment.available,
          pSuccess: assessment.pSuccess,
          pSuccessLcb: assessment.pSuccessLcb,
          pRelapse: assessment.pRelapse,
          pRelapseUcb: assessment.pRelapseUcb,
          pProbeSuccess: assessment.pProbeSuccess,
          confidence: assessment.confidence,
          ood: assessment.ood,
          modelVersion: assessment.modelVersion,
        } : null,
      };
      res.setHeader('x-router-provider', provider.name);
      res.setHeader('x-router-source', decision.source);
      const latency = latencyTracker.snapshot();
      console.log(JSON.stringify({
        event: 'route_decision',
        time: new Date().toISOString(), requestId, provider: provider.name,
        model: provider.model, requestedModel, reason: decision.reason, source: decision.source,
        stream: Boolean(body.stream), stats: decision.stats || null,
        conversationKey: decision.conversationKey, taskKey: decision.taskKey,
        session,
        capabilityKinds: decision.capabilityKinds || null,
        hardCapability: decision.hardCapability ?? null,
        media: decision.media || null,
        deescalationOutcome: transition?.outcome || null,
        deescalationCheckpoint: checkpoint || null,
        deescalationEntryClean: audit?.entryClean ?? null,
        deescalationBlockers: blockers,
        deescalationHealth: audit?.health ?? null,
        deescalationChronic: audit?.chronic ?? null,
        deescalationCleanStreak: audit?.cleanStreak ?? state?.cleanStreak ?? null,
        deescalationRequiredCleanCheckpoints: audit?.requiredCleanCheckpoints ?? null,
        kimiRequests: state?.kimiRequests ?? null,
        requiredKimiRequests: state?.requiredKimiRequests ?? null,
        attempts: state?.attempts ?? null,
        probeSuccesses: state?.probeSuccesses ?? null,
        relapseStreak: state?.relapseStreak ?? null,
        availabilityFailures: state?.availabilityFailures ?? null,
        probation: state?.probation === true,
        probationClean: state?.probationClean ?? 0,
        probationReady: state?.probationReady === true,
        latencyPressure: latency.pressure,
        kimiTps: latency.kimiTps,
        deepseekTps: latency.deepseekTps,
      }));
      await forward({
        req, res, body, provider, requestId, telemetry, route,
        conversationKey: decision.conversationKey,
        taskKey: decision.taskKey,
        purpose: pathname === '/v1/messages/count_tokens' ? 'count_tokens' : 'main',
        onOutcome: pathname === '/v1/messages' ? record => engine.observe(decision, record) : null,
      });
    } catch (err) {
      if (!res.headersSent) error(res, 400, 'invalid_request_error', err.message);
      else res.destroy(err);
    }
  };
  handler.telemetry = telemetry;
  return handler;
}
