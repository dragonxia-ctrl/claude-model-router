import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { validateCalibration } from './calibration.mjs';

export const MODEL_SCHEMA = 'claude-router-assessment-model/1';

export function expandHome(value) {
  if (typeof value !== 'string' || !value) return null;
  if (value === '~') return os.homedir();
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2));
  return value;
}

function assertHead(name, head) {
  if (!head || typeof head !== 'object' || Array.isArray(head)) {
    throw new Error(`head ${name} must be an object`);
  }
  const { features, coef, intercept, mean, std } = head;
  if (!Array.isArray(features) || features.length === 0) throw new Error(`head ${name}: features must be a non-empty array`);
  if (!features.every(item => typeof item === 'string' && item)) throw new Error(`head ${name}: feature names must be strings`);
  if (!Array.isArray(coef) || coef.length !== features.length) throw new Error(`head ${name}: coef length must match features`);
  if (!coef.every(item => Number.isFinite(Number(item)))) throw new Error(`head ${name}: coef must be finite numbers`);
  if (!Number.isFinite(Number(intercept))) throw new Error(`head ${name}: intercept must be finite`);
  if (!Array.isArray(mean) || mean.length !== features.length) throw new Error(`head ${name}: mean length must match features`);
  if (!Array.isArray(std) || std.length !== features.length) throw new Error(`head ${name}: std length must match features`);
  if (!mean.every(item => Number.isFinite(Number(item)))) throw new Error(`head ${name}: mean must be finite numbers`);
  if (!std.every(item => Number.isFinite(Number(item)) && Number(item) > 0)) throw new Error(`head ${name}: std must be positive`);
  if (head.cov !== undefined) {
    if (!Array.isArray(head.cov) || head.cov.length !== features.length
      || head.cov.some(row => !Array.isArray(row) || row.length !== features.length)) {
      throw new Error(`head ${name}: cov must be a square matrix matching features`);
    }
    if (head.cov.some(row => row.some(item => !Number.isFinite(Number(item))))) {
      throw new Error(`head ${name}: cov must be finite numbers`);
    }
  }
  validateCalibration(head.calibration);
}

export function validateModel(model) {
  if (!model || typeof model !== 'object' || Array.isArray(model)) throw new Error('model must be an object');
  if (model.schema !== MODEL_SCHEMA) throw new Error(`unsupported model schema: ${model.schema}`);
  if (typeof model.version !== 'string' || !model.version) throw new Error('model.version must be a non-empty string');
  if (!model.heads || typeof model.heads !== 'object' || Array.isArray(model.heads)) throw new Error('model.heads must be an object');
  const names = Object.keys(model.heads);
  if (!names.length) throw new Error('model must define at least one head');
  for (const name of names) assertHead(name, model.heads[name]);
  return model;
}

export function loadModelFile(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const model = validateModel(JSON.parse(raw));
  return {
    model,
    checksum: createHash('sha256').update(raw).digest('hex'),
    mtimeMs: fs.statSync(file).mtimeMs,
  };
}

/**
 * Loads the configured artifact and reloads it when the file changes.
 * Every failure is contained: `get()` returns null and the engine keeps its
 * existing behaviour.
 */
export function createModelRegistry({ getConfig, logger = console } = {}) {
  let cache = { path: null, mtimeMs: 0, model: null, checksum: null, error: null };
  let loggedError = null;

  function configuredPath() {
    return expandHome(getConfig?.()?.routing?.assessment?.modelPath || null);
  }

  function refresh(force = false) {
    const file = configuredPath();
    if (!file) {
      cache = { path: null, mtimeMs: 0, model: null, checksum: null, error: null };
      return cache;
    }
    let stat;
    try {
      stat = fs.statSync(file);
    } catch (error) {
      cache = { path: file, mtimeMs: 0, model: null, checksum: null, error: `missing: ${error.message}` };
      return cache;
    }
    if (!force && cache.path === file && cache.mtimeMs === stat.mtimeMs) return cache;
    try {
      const loaded = loadModelFile(file);
      cache = { path: file, ...loaded, error: null };
      loggedError = null;
    } catch (error) {
      cache = { path: file, mtimeMs: stat.mtimeMs, model: null, checksum: null, error: error.message };
      if (loggedError !== error.message) {
        loggedError = error.message;
        logger?.error?.(JSON.stringify({ event: 'assessment_model_load_error', file, message: error.message }));
      }
    }
    return cache;
  }

  return {
    get() {
      return refresh(false).model;
    },
    status() {
      const current = refresh(false);
      return {
        path: current.path,
        loaded: Boolean(current.model),
        version: current.model?.version || null,
        trainedAt: current.model?.trainedAt || null,
        checksum: current.checksum,
        error: current.error,
      };
    },
    refresh,
  };
}
