/**
 * Routing roles.
 *
 * Decisions and state phases use role ids, never provider names, so the engine
 * stays independent of which vendors are configured. v1.6.3 hard-coded Kimi as
 * the escalation provider and DeepSeek as the default; a config without
 * `routing.roles` keeps exactly that behaviour.
 */
export const ROLE_DEFAULT = 'default';
export const ROLE_ESCALATION = 'escalation';
export const ROLE_AUXILIARY = 'auxiliary';
export const ROLES = Object.freeze([ROLE_DEFAULT, ROLE_ESCALATION, ROLE_AUXILIARY]);

export const DEFAULT_ROLES = Object.freeze({
  default: 'deepseek',
  escalation: 'kimi',
  auxiliary: null,
});

function configuredName(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function rolesFor(config) {
  const configured = config?.routing?.roles || {};
  const fallback = DEFAULT_ROLES.default;
  const defaultName = configuredName(configured.default) || fallback;
  return {
    default: defaultName,
    escalation: configuredName(configured.escalation) || DEFAULT_ROLES.escalation,
    // Auxiliary calls fall back to the default provider when no cheaper model
    // is configured.
    auxiliary: configuredName(configured.auxiliary) || defaultName,
  };
}

export function providerForRole(config, role) {
  return rolesFor(config)[role] ?? null;
}

export function roleForProvider(config, name) {
  if (typeof name !== 'string' || !name) return null;
  const roles = rolesFor(config);
  return ROLES.find(role => roles[role] === name) ?? null;
}

/** Unique provider names in role order. */
export function roleProviders(config) {
  const roles = rolesFor(config);
  return [...new Set(ROLES.map(role => roles[role]).filter(Boolean))];
}
