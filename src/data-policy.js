import { dataPolicyError } from './config.js';
import { LlmError, own } from './util.js';

const validators = {
  trainsOnData: (value) => typeof value === 'boolean',
  retentionDays: (value) => Number.isFinite(value) && value >= 0,
  region: (value) => typeof value === 'string' && value.trim().length > 0,
};

export function parseDataPolicyRequirement(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) {
    throw new LlmError('requireDataPolicy must be a non-empty object', { status: 400, type: 'invalid_request_error' });
  }
  for (const field of Object.keys(value)) {
    if (!Object.hasOwn(validators, field)) {
      throw new LlmError('requireDataPolicy supports only trainsOnData, retentionDays and region', { status: 400, type: 'invalid_request_error' });
    }
    if (!validators[field](value[field])) {
      throw new LlmError(`requireDataPolicy.${field} is invalid`, { status: 400, type: 'invalid_request_error' });
    }
  }
  return Object.fromEntries(Object.keys(validators).filter((field) => Object.hasOwn(value, field)).map((field) => [field, value[field]]));
}

/** Remove the gateway-only field before a body can reach a verbatim relay. */
export function readDataPolicy(body, keyPolicy) {
  const dataPolicies = keyPolicy ? [keyPolicy] : [];
  if (!own(body, 'requireDataPolicy')) return { body, dataPolicies };
  const { requireDataPolicy, ...upstreamBody } = body;
  dataPolicies.push(parseDataPolicyRequirement(requireDataPolicy));
  return { body: upstreamBody, dataPolicies };
}

export function dataPolicyAllows(cfg, adapterId, requirements) {
  if (!requirements?.length) return true;
  const label = own(cfg?.adapters, adapterId) ? cfg.adapters[adapterId]?.dataPolicy : undefined;
  if (label === undefined) {
    if (cfg?.routing?.allowUnknownDataPolicy !== true) return false;
    // An exception for missing labels cannot make mutually exclusive requirements satisfiable.
    return ['trainsOnData', 'region'].every((field) =>
      new Set(requirements.filter((r) => Object.hasOwn(r, field)).map((r) => r[field])).size <= 1);
  }
  if (dataPolicyError(label)) return false;
  return requirements.every((r) =>
    (r.trainsOnData === undefined || r.trainsOnData === label.trainsOnData) &&
    (r.retentionDays === undefined || (label.retentionDays >= 0 && label.retentionDays <= r.retentionDays)) &&
    (r.region === undefined || r.region === label.region));
}

export function dataPolicyRefusal(message = 'no eligible source satisfies requireDataPolicy') {
  return new LlmError(message, { status: 403, type: 'permission_error', code: 'policy_unsatisfied' });
}
