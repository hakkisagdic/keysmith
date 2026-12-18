// Builds the server (container) config from environment variables.
//
// Only HTTP sources: tokenrouter and tokenrouter-2 (free models). Nothing that needs a Mac
// (CLI adapters, ollama, local-router, keyflipd, Keychain) is ever written. Provider keys stay
// references ({env:NAME}); client keys are stored as SHA-256 hashes, never as plaintext.
import fs from 'node:fs';
import path from 'node:path';
import { hashKey } from '../../src/keys.js';
import { getProfile, SOURCE_FACTS } from '../../src/profiles.js';

export const DEFAULT_MODELS = ['deepseek/deepseek-v4.1-flash-1214-free', 'z-ai/glm-5.3-flash-free'];
const CLIENT_PREFIX = 'KEYSMITH_CLIENT_KEY_';
const MIN_CLIENT_KEY = 24;

const intEnv = (env, name, fallback) => {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive integer`);
  return n;
};

/** Pure: env -> { config, catalogue, discovered }. Throws a message that never holds a value. */
export function buildServerConfig(env = process.env, { dataDir }) {
  const sources = [['tokenrouter', 'TOKENROUTER_API_KEY'], ['tokenrouter-2', 'TOKENROUTER_API_KEY_2']]
    .filter(([, name]) => env[name]);
  if (!sources.length) throw new Error('set TOKENROUTER_API_KEY (and optionally TOKENROUTER_API_KEY_2): no upstream source would be served');

  const models = (env.KEYSMITH_TOKENROUTER_MODELS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const modelList = models.length ? models : DEFAULT_MODELS;

  const keys = [];
  for (const name of Object.keys(env).filter((n) => n.startsWith(CLIENT_PREFIX)).sort()) {
    const label = name.slice(CLIENT_PREFIX.length).toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,30}$/.test(label)) throw new Error(`${name}: the part after ${CLIENT_PREFIX} must be a short word (letters, digits, - _)`);
    const value = env[name];
    if (!value) continue;
    if (value.length < MIN_CLIENT_KEY) throw new Error(`${name}: a client key must be at least ${MIN_CLIENT_KEY} characters`);
    keys.push({
      keyHash: hashKey(value),
      label,
      perDay: intEnv(env, `KEYSMITH_${label.toUpperCase()}_PER_DAY`, 200),
      perMinute: intEnv(env, `KEYSMITH_${label.toUpperCase()}_PER_MINUTE`, 10),
      // The sources are free (cost 0); 0.01 is the smallest cap keysmith accepts (usdPerMonth must be > 0).
      usdPerMonth: 0.01,
    });
  }
  if (!keys.length) throw new Error(`set ${CLIENT_PREFIX}WARP (at least one ${CLIENT_PREFIX}<NAME> client key): without one nobody could call the gateway`);

  const adapters = {};
  const catalogue = { version: 1, sources: [] };
  const discovered = {};
  const discovery = { enabled: true };
  for (const [id, envName] of sources) {
    const entry = structuredClone(getProfile('tokenrouter'));
    entry.apiKey = `{env:${envName}}`;
    entry.explicitOnly = true;
    entry.freeOnly = true;
    entry.modelsOnly = true;
    entry.models = [...modelList];
    adapters[id] = entry;
    discovery[id] = { ...SOURCE_FACTS.tokenrouter.prices };
    catalogue.sources.push({ id, reach: { keysmith: id }, limits: { ...SOURCE_FACTS.tokenrouter.limits }, models: modelList.map((m) => ({ id: m, tier: 'free' })) });
    // freeOnly checks this list on every request; seeded from the pinned models, so no upstream call is needed to start.
    discovered[id] = { version: 1, ids: [...modelList], source: 'pinned by KEYSMITH_TOKENROUTER_MODELS / defaults' };
  }

  const config = {
    host: '0.0.0.0',
    port: intEnv(env, 'PORT', 8787),
    auth: { enabled: true, keys },
    discovery,
    catalogue: path.join(dataDir, 'catalogue.json'),
    adapters,
  };
  return { config, catalogue, discovered };
}

/** Writes config, catalogue and discovered lists (0600). Returns the config path. */
export function writeServerConfig(env = process.env) {
  const configFile = env.KEYSMITH_CONFIG;
  const dataDir = env.KEYSMITH_DATA;
  if (!configFile || !dataDir) throw new Error('KEYSMITH_CONFIG and KEYSMITH_DATA must be set');
  const { config, catalogue, discovered } = buildServerConfig(env, { dataDir });
  const put = (file, doc) => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
  };
  put(configFile, config);
  put(config.catalogue, catalogue);
  for (const [id, doc] of Object.entries(discovered)) put(path.join(dataDir, 'discovered', `${id}.json`), doc);
  return configFile;
}
