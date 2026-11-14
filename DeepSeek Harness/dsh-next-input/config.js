/**
 * Configuration for the next-input suggestion route.
 *
 * Every field is optional; the row's `config` mapping in the profile patch
 * provides overrides and no schema is declared, so unknown fields are ignored
 * and invalid values fail activation with the message below.
 */

/** Deployment defaults. */
export const DEFAULTS = {
  enabled: true,
  maxChars: 80,
  timeoutMs: 20000,
  predictOnOpen: true,
};

/**
 * Read and validate the row config.
 * @param raw - the Loader row's config mapping, possibly empty.
 * @returns resolved configuration.
 */
export function resolveConfig(raw) {
  const config = raw !== null && typeof raw === 'object' ? raw : {};
  return {
    enabled: config.enabled === undefined ? DEFAULTS.enabled : requireBoolean(config.enabled, 'enabled'),
    maxChars: boundedInteger(config.maxChars, DEFAULTS.maxChars, 16, 300, 'maxChars'),
    timeoutMs: boundedInteger(config.timeoutMs, DEFAULTS.timeoutMs, 1000, 120000, 'timeoutMs'),
    predictOnOpen: config.predictOnOpen === undefined
      ? DEFAULTS.predictOnOpen
      : requireBoolean(config.predictOnOpen, 'predictOnOpen'),
  };
}

/** @param value - candidate. @param name - field. @returns the boolean. */
function requireBoolean(value, name) {
  if (typeof value !== 'boolean') throw new Error(`next-input config ${name} must be a boolean`);
  return value;
}

/**
 * @param value - candidate.
 * @param fallback - default.
 * @param min - lower bound.
 * @param max - upper bound.
 * @param name - field.
 * @returns the integer.
 */
function boundedInteger(value, fallback, min, max, name) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`next-input config ${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}
