import { ROUTER_VERSION } from './version.mjs';

export function health(config) {
  const threeModel = config.routing?.threeModel?.enabled === true;
  return {
    ok: true,
    version: 2,
    release: ROUTER_VERSION,
    revision: config.revision || 1,
    strategy: threeModel
      ? 'Three-model stage routing: DeepSeek execution, MiniMax design, Kimi terminal diagnosis'
      : 'DeepSeek default; evidence, progress, and optional semantic escalation to Kimi',
    progressAware: true,
    semanticTriage: Boolean(config.routing?.semanticTriage),
    threeModel: {
      enabled: threeModel,
      shadow: threeModel ? config.routing?.threeModel?.shadow !== false : false,
      minStageRequests: config.routing?.threeModel?.minStageRequests ?? 3,
      maxSwitchesPerStage: config.routing?.threeModel?.maxSwitchesPerStage ?? 1,
    },
    providers: Object.fromEntries(Object.entries(config.providers).map(([name, p]) => [name, {
      model: p.model, configured: Boolean(p.apiKey),
    }])),
  };
}

export function models(config) {
  const data = [
    { id: 'auto', display_name: 'Auto: DeepSeek / MiniMax / Kimi' },
    { id: config.providers.deepseek.model, display_name: 'DeepSeek V4.1 Flash' },
    ...(config.providers.minimax ? [{ id: config.providers.minimax.model, display_name: 'MiniMax M4' }] : []),
    { id: config.providers.kimi.model, display_name: 'Kimi K3.1 Pro' },
  ].map(model => ({ ...model, type: 'model', created_at: '2026-11-24T00:00:00Z' }));
  return { data, has_more: false, first_id: data[0].id, last_id: data.at(-1).id };
}
