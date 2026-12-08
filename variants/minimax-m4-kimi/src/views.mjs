import { ROUTER_VERSION } from './version.mjs';
import { roleProviders, rolesFor } from './roles.mjs';

export function health(config) {
  const roles = rolesFor(config);
  return {
    ok: true,
    version: 2,
    release: ROUTER_VERSION,
    revision: config.revision || 1,
    strategy: `${roles.default} default; failure evidence and hard capability escalate to ${roles.escalation}`,
    progressAware: true,
    semanticTriage: Boolean(config.routing?.semanticTriage),
    roles,
    providers: Object.fromEntries(Object.entries(config.providers).map(([name, p]) => [name, {
      model: p.model, configured: Boolean(p.apiKey),
    }])),
  };
}

export function models(config) {
  const roles = rolesFor(config);
  const data = [
    { id: 'auto', display_name: `Auto: ${roles.default} / ${roles.escalation}` },
    ...roleProviders(config).map(name => ({
      id: config.providers[name].model,
      display_name: config.providers[name].label || config.providers[name].model,
    })),
  ].map(model => ({ ...model, type: 'model', created_at: '2026-11-24T00:00:00Z' }));
  return { data, has_more: false, first_id: data[0].id, last_id: data.at(-1).id };
}
