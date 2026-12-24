import type { Locator, Page } from 'playwright-core';
import { isInReach, seenNow } from './seen.ts';
import type { Step, Target } from './types.ts';

type Role = Parameters<Page['getByRole']>[0];
const CLICKABLE: Role[] = [
  'button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'checkbox', 'radio', 'switch', 'option', 'combobox',
];
const FIELDS: Role[] = ['textbox', 'searchbox', 'combobox', 'spinbutton', 'listbox', 'slider'];
/** A label can also name a form or an icon button. These are the things that can hold a value. */
const FILLABLE = ['input', 'textarea', 'select', '[contenteditable]', ...FIELDS.map((role) => `[role=${role}]`)].join(', ');
const SLOW_OPEN_MS = 20_000;
/** Pictures and outside scripts that never finish must not hold up a page that can already be used. */
const FULLY_LOADED_MS = 5000;
const POLL_MS = 50;

export function describeTarget(target: Target): string {
  if (typeof target === 'string') return `"${target}"`;
  const { nth, role, name, label, placeholder, text, testid } = target;
  const what = role
    ? `${role}${name ? ` "${name}"` : ''}`
    : label
      ? `field "${label}"`
      : placeholder
        ? `field with hint "${placeholder}"`
        : text
          ? `"${text}"`
          : `test id "${testid}"`;
  return `${what}${nth ? ` (number ${nth})` : ''}`;
}

export function describeStep(step: Step): string {
  if ('open' in step) return `open ${step.open}`;
  if ('click' in step) return `click ${describeTarget(step.click)}${step.confirm ? ' and confirm' : ''}`;
  if ('fill' in step) return `fill ${describeTarget(step.fill)} with "${step.with}"`;
  if ('select' in step) return `choose "${step.option}" in ${describeTarget(step.select)}`;
  if ('press' in step) return `press ${step.press}`;
  if ('see' in step) return `see ${describeTarget(step.see)}${step.value === undefined ? '' : ` containing "${step.value}"`}`;
  if ('not-see' in step) return `no longer see ${describeTarget(step['not-see'])}`;
  return `be at ${step.at}`;
}

/** Replaces {{NAME}} everywhere in a step. */
export function fillIn(step: Step, values: Record<string, string>): Step {
  const replace = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return value.replace(/\{\{\s*(\w+)\s*\}\}/g, (_match, name: string) => {
        const found = values[name];
        if (found === undefined) throw new MissingValueError(name);
        return found;
      });
    }
    if (typeof value === 'object' && value !== null) {
      return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, replace(inner)]));
    }
    return value;
  };
  return replace(step) as Step;
}

export class MissingValueError extends Error {
  constructor(name: string) {
    super(`{{${name}}} has no value. Add ${name}=... to .youbrokeit/.env`);
  }
}

const visibleOnly = (found: Locator) => found.filter({ visible: true });
const anyRole = (page: Page, roles: Role[], name: string | RegExp) =>
  roles.map((role) => page.getByRole(role, { name, exact: true })).reduce((all, one) => all.or(one));
const escaped = (text: string) => text.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
/** The text as written, whatever its spacing, with something allowed after it. */
const asPattern = (text: string, after = '') => new RegExp(`^\\s*${escaped(text)}\\s*${after}$`);

function byObject(page: Page, target: Exclude<Target, string>): Locator {
  const { role, name, label, placeholder, text, testid, nth } = target;
  const found = role
    ? page.getByRole(role as Role, name ? { name, exact: true } : {})
    : label
      ? page.getByLabel(label, { exact: true })
      : placeholder
        ? page.getByPlaceholder(placeholder, { exact: true })
        : text
          ? page.getByText(text)
          : page.getByTestId(testid!);
  return nth ? visibleOnly(found).nth(nth - 1) : visibleOnly(found);
}

/** Fields with this label or hint, and apart from those the ones whose label is also marked as required ("Email *"). */
function fieldsNamed(page: Page, target: Target): { exact: Locator; marked?: Locator } {
  if (typeof target !== 'string') return { exact: byObject(page, target) };
  // By role as well: the label around a dropdown also contains its options, so its text alone doesn't match.
  const labelled = (name: string | RegExp) =>
    page.getByLabel(name, { exact: true }).and(page.locator(FILLABLE)).or(anyRole(page, FIELDS, name));
  const exact = visibleOnly(labelled(target).or(page.getByPlaceholder(target, { exact: true })));
  const marked = visibleOnly(labelled(asPattern(target, '[*:]\\s*')));
  return { exact, marked };
}

type Field = { field: Locator; tag: string; type: string };

/** Waits for the field, and tells what kind it is. */
async function findField(page: Page, target: Target, timeout: number): Promise<Field> {
  const { exact, marked } = fieldsNamed(page, target);
  const kindOf = (found: Locator) =>
    found.evaluateAll((all) => all.map((element) => ({ tag: element.tagName, type: (element as HTMLInputElement).type })));
  let kinds = await kindOf(exact);
  let field = exact;
  if (kinds.length === 0) {
    await (marked ? exact.or(marked) : exact).first().waitFor({ timeout });
    kinds = await kindOf(exact);
    if (kinds.length === 0 && marked) {
      field = marked;
      kinds = await kindOf(marked);
    }
  }
  return { field, tag: kinds[0]?.tag ?? '', type: kinds[0]?.type ?? '' };
}

/** What the field contains at this moment, or null if there is no such field. */
async function valueNow(page: Page, target: Target): Promise<string | null> {
  const { exact, marked } = fieldsNamed(page, target);
  for (const found of marked ? [exact, marked] : [exact]) {
    if ((await found.count()) > 0) return found.first().inputValue({ timeout: 1000 }).catch(() => null);
  }
  return null;
}

/** What a person would click: any one of several links to the same place, or the label of a restyled checkbox. */
async function findClickable(page: Page, target: Target, timeout: number): Promise<Locator> {
  if (typeof target !== 'string') return byObject(page, target);
  const exact = visibleOnly(anyRole(page, CLICKABLE, target));
  const labels = page.locator('label').filter({ hasText: asPattern(target), visible: true });
  const look = () =>
    exact.evaluateAll((all) =>
      all.map((element) => {
        const box = element.getBoundingClientRect();
        return {
          href: element instanceof HTMLAnchorElement ? element.href : '',
          tiny: box.width <= 1 || box.height <= 1,
          onScreen: box.right > 0 && box.left < innerWidth,
        };
      }),
    );
  let found = await look();
  if (found.length === 0) {
    await exact.or(labels).first().waitFor({ timeout });
    found = await look();
  }
  if (found.length > 1 && found.every(({ href }) => href && href === found[0]!.href)) {
    return exact.nth(Math.max(0, found.findIndex(({ onScreen }) => onScreen)));
  }
  const boxIsHidden = found.length === 0 || (found.length === 1 && found[0]!.tiny);
  if (boxIsHidden && (await labels.count()) === 1) {
    const type = await labels.evaluate((label) => ((label as HTMLLabelElement).control as HTMLInputElement | null)?.type);
    if (type === 'checkbox' || type === 'radio') return labels;
  }
  return exact;
}

export type StepOptions = {
  timeoutMs: number;
  /** Second attempt: also wait for the page to go quiet, in case the first was only too early. */
  careful: boolean;
};

async function openPage(page: Page, address: string, careful: boolean): Promise<void> {
  const settings = { waitUntil: 'domcontentloaded', timeout: SLOW_OPEN_MS } as const;
  // No answer means that only the part after "#" changed, so the page was not really loaded again.
  const response = (await page.goto(address, settings)) ?? (await page.reload(settings));
  await page.waitForLoadState('load', { timeout: careful ? SLOW_OPEN_MS : FULLY_LOADED_MS }).catch(() => undefined);
  if (response?.status() === 404) throw new Error('The app has no such page (error 404).');
  if (careful) await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => undefined);
}

/** Playwright would use a button in a part that people can't get to, such as the next slide of a form. */
async function reachable(found: Locator): Promise<Locator> {
  if (await isInReach(found)) return found;
  throw new Error('It is on the page, but is not visible to a person.');
}

async function choose(page: Page, step: { select: Target; option: string }, timeout: number): Promise<void> {
  const { field: list, tag } = await findField(page, step.select, timeout);
  await reachable(list);
  if (tag === 'SELECT') {
    await list.selectOption({ label: step.option }, { timeout });
    return;
  }
  // A dropdown drawn by the app itself, as in shadcn/ui.
  await list.click({ timeout });
  await visibleOnly(page.getByRole('option', { name: step.option, exact: true })).click({ timeout, noWaitAfter: true });
}

async function fill(page: Page, step: { fill: Target; with: string }, timeout: number): Promise<void> {
  const { field: input, type } = await findField(page, step.fill, timeout);
  if (type === 'file') throw new Error('Choosing a file is not possible in a check yet.');
  await (await reachable(input)).fill(step.with, { timeout });
}

/** Whether a "see", "not-see" or "at" step is true at this moment. */
export async function holdsNow(page: Page, step: Step): Promise<boolean> {
  if ('see' in step) {
    if (step.value === undefined) return seenNow(page, step.see, (target) => byObject(page, target));
    return hasValue(await valueNow(page, step.see), step.value);
  }
  if ('not-see' in step) return !(await seenNow(page, step['not-see'], (target) => byObject(page, target)));
  if ('at' in step) return isAt(new URL(page.url()), step.at);
  return false;
}

/** "1" is not in "10", and an empty value means that the field is empty. */
function hasValue(current: string | null, wanted: string): boolean {
  if (current === null) return false;
  if (wanted === '') return current === '';
  const inside = (char: string | undefined) => /[\p{L}\p{N}]/u.test(char ?? '');
  for (let at = current.indexOf(wanted); at >= 0; at = current.indexOf(wanted, at + 1)) {
    const cutsStart = inside(wanted[0]) && inside(current[at - 1]);
    const cutsEnd = inside(wanted.at(-1)) && inside(current[at + wanted.length]);
    if (!cutsStart && !cutsEnd) return true;
  }
  return false;
}

function isAt(url: URL, wanted: string): boolean {
  const [, path, search, hash] = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(wanted)!;
  const tidy = (text: string) => text.replace(/(.)\/$/, '$1');
  return tidy(url.pathname) === tidy(path!) && (!search || url.search === search) && (!hash || tidy(url.hash) === tidy(hash));
}

async function waitUntilHolds(page: Page, step: Step, timeout: number): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!(await holdsNow(page, step).catch(duringNavigation))) {
    if (Date.now() > deadline) throw new Error(await whatIsWrong(page, step));
    await page.waitForTimeout(POLL_MS);
  }
}

/** While a new page replaces the old one, neither can be asked. */
function duringNavigation(error: Error): false {
  if (/context was destroyed|navigation|frame was detached/i.test(error.message)) return false;
  throw error;
}

async function whatIsWrong(page: Page, step: Step): Promise<string> {
  if ('not-see' in step) return 'It is still on the page.';
  if ('at' in step) return 'The page address never changed to that.';
  if ('see' in step && step.value !== undefined) {
    const current = await valueNow(page, step.see);
    if (current !== null) return `It contains "${current}" instead.`;
  }
  return 'It never appeared.';
}

/** Two things alike may be an old one on its way out. A page that is being replaced can't be asked anything. */
const NOT_YET = /strict mode violation|Execution context was destroyed|is not visible to a person/;

/** Tries again while the page is only changing. Safe to repeat: these problems arise before anything is done. */
export async function whenSettled<T>(page: Page, timeoutMs: number, act: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await act();
    } catch (error) {
      if (!NOT_YET.test((error as Error).message) || Date.now() > deadline) throw error;
      await page.waitForTimeout(POLL_MS);
    }
  }
}

export const runStep = (page: Page, step: Step, options: StepOptions): Promise<void> =>
  whenSettled(page, options.timeoutMs, () => runOnce(page, step, options));

async function runOnce(page: Page, step: Step, { timeoutMs: timeout, careful }: StepOptions): Promise<void> {
  if ('open' in step) return openPage(page, step.open, careful);
  if ('fill' in step) return fill(page, step, timeout);
  if ('select' in step) return choose(page, step, timeout);
  if ('press' in step) return page.keyboard.press(step.press);
  if ('click' in step) {
    // Done once clicked. Waiting here for a slow next page would make a click that worked look failed.
    return (await reachable(await findClickable(page, step.click, timeout))).click({ timeout, noWaitAfter: true });
  }
  return waitUntilHolds(page, step, timeout);
}

/** Playwright's error as one short sentence. */
export function explain(error: unknown, step: Step): string {
  const message = (error as Error).message ?? String(error);
  const clashes = /strict mode violation.*resolved to (\d+) elements/s.exec(message);
  if (clashes) return `${clashes[1]} things on the page match, so it is unclear which one the check means. If the app is fine, tell the user that this check must be more specific.`;
  if (/ERR_CONNECTION|ECONNREFUSED/.test(message)) return 'The app did not answer.';
  if (/intercepts pointer events/.test(message)) return 'Something else on the page is covering it.';
  if (/element is not enabled/.test(message)) return 'It is there but disabled.';
  if (/Timeout .*exceeded/.test(message)) {
    if ('open' in step) return 'The page did not finish loading.';
    return 'It never appeared.';
  }
  return message.split('\n')[0]!.slice(0, 300);
}
