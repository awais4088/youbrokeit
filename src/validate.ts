import type { Check, Config, Step, Target } from './types.ts';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0']);
const TARGET_KEYS = new Set(['role', 'name', 'label', 'placeholder', 'text', 'testid', 'nth']);
const FINDERS = ['role', 'label', 'placeholder', 'text', 'testid'] as const;
const DEFAULT_STEP_TIMEOUT_MS = 6000;

/** Which other keys each step may have. */
const STEP_KEYS: Record<string, { required: string[]; optional: string[] }> = {
  open: { required: [], optional: [] },
  click: { required: [], optional: ['confirm'] },
  fill: { required: ['with'], optional: [] },
  select: { required: ['option'], optional: [] },
  press: { required: [], optional: [] },
  see: { required: [], optional: ['value'] },
  'not-see': { required: [], optional: [] },
  at: { required: [], optional: [] },
};
const TARGET_STEPS = new Set(['click', 'fill', 'select', 'see', 'not-see']);

type Fields = Record<string, unknown>;

function asObject(value: unknown, what: string): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${what} must be an object.`);
  return value as Fields;
}

function requireText(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${what} must be non-empty text.`);
  return value;
}

export function isLocalUrl(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    return /^https?:$/.test(protocol) && (LOCAL_HOSTS.has(hostname) || /\.(localhost|test)$/.test(hostname));
  } catch {
    return false;
  }
}

/** A path inside the app. Browsers drop tabs and line breaks, which could turn "/<tab>/other.site" into another address. */
export const isAppPath = (value: string): boolean => /^\/(?![/\\])[^\t\r\n]*$/.test(value);

function parseTarget(value: unknown, where: string): Target {
  if (typeof value === 'string') return requireText(value, where);
  const target = asObject(value, where);
  for (const key of Object.keys(target)) {
    if (!TARGET_KEYS.has(key)) throw new Error(`${where} has an unknown key "${key}".`);
    if (key === 'nth') {
      if (!Number.isInteger(target.nth) || (target.nth as number) < 1) throw new Error(`${where}: nth starts at 1.`);
    } else requireText(target[key], `${where}.${key}`);
  }
  if (FINDERS.filter((key) => key in target).length !== 1) {
    throw new Error(`${where} needs exactly one of: ${FINDERS.join(', ')}.`);
  }
  if ('name' in target && !('role' in target)) throw new Error(`${where}: "name" only works together with "role".`);
  return target as Target;
}

function parseStep(value: unknown, where: string): Step {
  const step = asObject(value, where);
  const kinds = Object.keys(step).filter((key) => key in STEP_KEYS);
  if (kinds.length !== 1) throw new Error(`${where} needs exactly one of: ${Object.keys(STEP_KEYS).join(', ')}.`);
  const kind = kinds[0]!;
  const { required, optional } = STEP_KEYS[kind]!;
  for (const key of required) {
    if (typeof step[key] !== 'string') throw new Error(`${where}: "${kind}" also needs "${key}" (text).`);
  }
  for (const key of Object.keys(step)) {
    if (key !== kind && !required.includes(key) && !optional.includes(key)) {
      throw new Error(`${where}: "${kind}" does not take "${key}".`);
    }
  }
  if ('confirm' in step && typeof step.confirm !== 'boolean') throw new Error(`${where}: "confirm" is true or false.`);
  if ('value' in step && typeof step.value !== 'string') throw new Error(`${where}: "value" must be text.`);
  if (TARGET_STEPS.has(kind)) parseTarget(step[kind], `${where}.${kind}`);
  else requireText(step[kind], `${where}.${kind}`);
  if ((kind === 'open' || kind === 'at') && !isAppPath(step[kind] as string)) {
    throw new Error(`${where}: "${kind}" takes a path in the app, such as "/login".`);
  }
  return step as Step;
}

function parseSteps(value: unknown, what: string): Step[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${what} must be a non-empty list.`);
  const steps = value.map((step, index) => parseStep(step, `${what}[${index + 1}]`));
  if (!('open' in steps[0]!)) throw new Error(`${what} must start with an "open" step.`);
  if (!steps.some((step) => 'see' in step || 'at' in step)) {
    throw new Error(`${what} must include "see" or "at"; without one it proves nothing.`);
  }
  // On a page that is still loading nothing is visible yet, so a lone "not-see" would always pass.
  let hasSeenSomething = false;
  steps.forEach((step, index) => {
    if ('open' in step) hasSeenSomething = false;
    if ('see' in step) hasSeenSomething = true;
    if ('not-see' in step && !hasSeenSomething) {
      throw new Error(`${what}[${index + 1}]: put a "see" before "not-see", so the page has loaded first.`);
    }
  });
  return steps;
}

export function parseCheck(name: string, value: unknown): Check {
  const raw = asObject(value, 'The check');
  for (const key of Object.keys(raw)) {
    if (!['must', 'loggedOut', 'steps'].includes(key)) throw new Error(`Unknown key "${key}".`);
  }
  if ('loggedOut' in raw && typeof raw.loggedOut !== 'boolean') throw new Error('"loggedOut" is true or false.');
  return {
    name,
    must: requireText(raw.must, '"must"').replace(/\s+/g, ' ').trim(),
    ...(raw.loggedOut ? { loggedOut: true } : {}),
    steps: parseSteps(raw.steps, 'steps'),
  };
}

export function parseConfig(value: unknown): Config {
  const raw = asObject(value, 'config.json');
  const url = requireText(raw.url, '"url"').replace(/\/+$/, '');
  if (!isLocalUrl(url)) {
    throw new Error(`"url" must be on this computer, such as http://localhost:3000. Checks create data, so ${url} is refused.`);
  }
  if (new URL(url).pathname !== '/') {
    throw new Error('"url" is only the address, such as http://localhost:3000. Put the path in the steps, such as "/app/login".');
  }
  const timeout = raw.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  if (typeof timeout !== 'number' || timeout < 500 || timeout > 60_000) {
    throw new Error('"stepTimeoutMs" must be between 500 and 60000.');
  }
  return {
    url,
    stepTimeoutMs: timeout,
    ...(raw.login === undefined ? {} : { login: parseSteps(raw.login, 'login') }),
  };
}
