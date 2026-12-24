import { mkdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { fingerprint, loadApprovals } from './approvals.ts';
import { FAILURES_FOLDER, FOLDER, loadChecks, loadConfig, loadSecrets } from './project.ts';
import { describeStep, explain, fillIn, holdsNow, MissingValueError, runStep, whenSettled, type StepOptions } from './steps.ts';
import type { Check, CheckResult, Config, Failure, Report, Status, Step } from './types.ts';
import { stayLocal } from './stay-local.ts';
import { isAppPath } from './validate.ts';
import { PageWatch } from './watch.ts';

const MAX_PARALLEL = 4;
const APP_WAIT_MS = 6000;
const MAX_MESSAGES = 3;
/** How much longer the patient attempt waits when the app still owes the page an answer. */
const UNANSWERED_WAIT_MS = 15_000;
/** How long the app may take to answer what the last step set off. */
const LAST_ANSWER_MS = 1500;
const RESTART_MS = 10_000;
const SNAPSHOT_CHARS = 4000;
const LONGEST_TIMER_MS = 2 ** 31 - 1;

export type RunOptions = {
  /** Only these checks; all of them when left out. */
  only?: string[];
  /** Also run checks the user has not approved yet (while writing them). */
  includeUnapproved?: boolean;
  /** Describe the page when a check fails, to help write the steps. */
  withSnapshot?: boolean;
  /** Look for signs that a check proves less than it seems to (while writing them). */
  withAdvice?: boolean;
  /** How long to wait for an app that does not answer. */
  appWaitMs?: number;
  /** Give an answer by this time (milliseconds since 1970), even if not everything could be checked. */
  deadline?: number;
};

type Session = { config: Config; secrets: Record<string, string>; root: string; deadline: number };
/** Browsers keep sessionStorage per tab, so it is not part of what Playwright saves. */
type TabStorage = { origin: string; items: Record<string, string> };
type StorageState = Awaited<ReturnType<BrowserContext['storageState']>> & {
  tab?: TabStorage;
  /** Where the sign-in form was, which is where the app sends people whose session has ended. */
  signInPath?: string;
};
/** `unsure` says why nothing can be concluded, which is different from a failure. */
type Outcome = {
  failure?: Failure;
  /** The server was gone for a moment meanwhile, so the failure may only be a restart. */
  outage?: boolean;
  unsure?: string;
  state?: StorageState;
  errors?: string[];
  advice?: string;
};

/** Any answer counts: the checks judge the content. */
function answersOnce(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const get = url.startsWith('https:') ? https.get : http.get;
    // Certificates made for local development are rarely trusted, and only this computer is ever contacted.
    const request = get(url, { rejectUnauthorized: false, timeout: APP_WAIT_MS }, (response) => {
      response.destroy();
      resolve(true);
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(false));
  });
}

/** Waits briefly, because dev servers restart after a change. */
async function appAnswers(url: string, waitMs = APP_WAIT_MS): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  while (!(await answersOnce(url))) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return true;
}

function hideSecrets(text: string, secrets: Record<string, string>): string {
  const spellings = Object.entries(secrets)
    .filter(([, value]) => value.length >= 4)
    .flatMap(([name, value]) => {
      const inAddress = encodeURIComponent(value);
      const inForm = new URLSearchParams({ value }).toString().slice('value='.length);
      return [value, inAddress, inForm, JSON.stringify(value).slice(1, -1)].map((spelling) => ({ name, spelling }));
    })
    .sort((a, b) => b.spelling.length - a.spelling.length); // one secret may contain another
  return spellings.reduce((result, { name, spelling }) => result.replaceAll(spelling, `{{${name}}}`), text);
}

/** Does a step. In the patient attempt, a slow app is waited for: slow is not the same as broken. */
async function doStep(page: Page, step: Step, options: StepOptions, watch: PageWatch): Promise<void> {
  const patienceMs = options.careful ? UNANSWERED_WAIT_MS : options.timeoutMs;
  if ('open' in step && page.url() !== 'about:blank') {
    // Leaving the page would cancel whatever it is still saving, including what the last click is about to send.
    await page.waitForTimeout(options.careful ? 500 : 100);
    await watch.untilAnswered(patienceMs);
  }
  if (isAboutAbsence(step) && !(await watch.untilQuiet(patienceMs)) && !options.careful) {
    throw new Error('The page was still loading.');
  }
  try {
    await runStep(page, step, options);
  } catch (error) {
    if (!options.careful || !watch.isWaiting(true)) throw error;
    await watch.untilAnswered(patienceMs, true);
    // Safe to repeat: a click or fill that ran out of time was never carried out.
    await runStep(page, step, options);
  }
  if ('open' in step || isJudging(step)) rejectErrorPage(watch);
}

const isJudging = (step: Step) => 'see' in step || 'not-see' in step || 'at' in step;
/** True on any page that hasn't loaded its content yet, so it says nothing until the page is ready. */
const isAboutAbsence = (step: Step) => 'not-see' in step || ('see' in step && step.value === '');
const isActing = (step: Step) => 'click' in step || 'press' in step;

/** The right words can be on a broken page: error pages repeat what was typed, and show the code around the mistake. */
function rejectErrorPage(watch: PageWatch): void {
  if (watch.pageStatus >= 500) throw new Error(`The server answered with error ${watch.pageStatus}.`);
}

/** The words often appear before the app has heard from its server, so the end of a check is not the end of the story. */
async function rejectAfterthoughts(page: Page, last: Step, options: StepOptions, watch: PageWatch, troublesBefore: number): Promise<void> {
  const errorsBefore = watch.pageErrors.length;
  const address = page.url();
  await page.waitForTimeout(50);
  await watch.untilAnswered(LAST_ANSWER_MS);
  rejectErrorPage(watch);
  if (watch.failedSaves.length > 0) throw new Error(`The page looked right, but the app could not save it: ${watch.failedSaves[0]}.`);
  if (watch.unansweredQuestion) throw new Error('The app no longer asks "are you sure?".');
  const { hasErrorScreen, isBlank } = await whenSettled(page, options.timeoutMs, () =>
    page.evaluate(() => ({
      hasErrorScreen: document.querySelector('vite-error-overlay') !== null,
      isBlank:
        !document.body?.innerText.trim() &&
        ![...(document.body?.querySelectorAll('*') ?? [])].some((item) => item.shadowRoot || item.matches('img, svg, canvas, video, iframe, input, button')),
    })),
  );
  if (hasErrorScreen) throw new Error('The dev server shows an error instead of the app.');
  if (isBlank) await untilNotBlank(page, options.timeoutMs, watch);
  // Something can be missing just because the page isn't ready yet. Now it is.
  if (isAboutAbsence(last)) await runStep(page, last, options);
  // A message may disappear by itself, so this counts only if something also went wrong meanwhile: a mistake in the page,
  // or an answer that made the app take it back or show an error instead. On a next page, only the first of these.
  const hadTrouble = page.url() === address && (watch.wasRefused || watch.troubles > troublesBefore);
  if (hadTrouble) await page.waitForTimeout(100);
  if ((watch.pageErrors.length > errorsBefore || hadTrouble) && isJudging(last)) {
    await runStep(page, last, { ...options, timeoutMs: 300 }).catch((error) => {
      throw 'see' in last ? new Error('It was there for a moment, and then disappeared again.') : error;
    });
  }
}

/** Pages are often empty for a moment, while the code of the next one loads. */
async function untilNotBlank(page: Page, limitMs: number, watch: PageWatch): Promise<void> {
  await watch.untilAnswered(limitMs, true);
  const hasContent = () => Boolean(document.body?.innerText.trim() || document.body?.querySelector('img, svg, canvas, video, iframe, input, button'));
  await page.waitForFunction(hasContent, undefined, { timeout: limitMs }).catch(() => {
    throw new Error('The page went blank.');
  });
}

/** Before the last click: is everything the check looks for afterwards already true? Then it can't notice a broken click. */
async function findWeakness(page: Page, steps: Step[], index: number): Promise<string | undefined> {
  if (index !== steps.findLastIndex(isActing)) return undefined;
  const after = steps.slice(index + 1).filter(isJudging);
  if (after.length === 0) return 'It ends with a click, and nothing looks at what the click did.';
  await page.waitForTimeout(300);
  for (const step of after) {
    if (!(await holdsNow(page, step).catch(() => false))) return undefined;
  }
  const what = after.map(describeStep).join(', ');
  return `Before the last click, this was already true: ${what}. So the check would pass even if the click did nothing. Look for something new, or use {{unique}}.`;
}

/** What the app itself is telling the user, such as "This email is already used". */
async function shownMessages(page: Page): Promise<string[]> {
  const alerts = page.locator('[role=alert], [aria-live=assertive]').filter({ visible: true });
  const texts = await alerts.allInnerTexts().catch(() => []);
  return texts.map((text) => text.replace(/\s+/g, ' ').trim().slice(0, 200)).filter(Boolean).slice(0, MAX_MESSAGES);
}

const OUT_OF_TIME = 'YouBrokeIt ran out of time before this could be checked.';

type AttemptOptions = {
  careful: boolean;
  state?: StorageState;
  keepState?: boolean;
  withSnapshot?: boolean;
  withAdvice?: boolean;
};

/** One try of a list of steps, in a browser window of its own. */
async function attempt(browser: Browser, session: Session, name: string, steps: Step[], options: AttemptOptions): Promise<Outcome> {
  const { config, deadline } = session;
  if (Date.now() >= deadline) return { unsure: OUT_OF_TIME };
  const context = await browser.newContext({
    baseURL: config.url,
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce', // clicks wait for animations to end
    ...(options.state ? { storageState: options.state } : {}),
  });
  let stop: (reason: string) => void = () => undefined;
  const stopped = new Promise<Outcome>((resolve) => (stop = (reason) => resolve({ unsure: reason })));
  const alarm = setTimeout(() => stop(OUT_OF_TIME), Math.min(deadline - Date.now(), LONGEST_TIMER_MS));
  try {
    const work = followSteps(browser, context, session, name, steps, options, (reason) => {
      stop(reason);
      void context.close().catch(() => undefined);
    });
    // Not just closing the window and waiting for the work to fail: opening a page never ends if its window closes meanwhile.
    work.catch(() => undefined);
    return await Promise.race([stopped, work]);
  } finally {
    clearTimeout(alarm);
    // Not waited for longer than this: a browser that hangs must not hang us.
    await Promise.race([context.close().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 2000).unref())]);
  }
}

async function followSteps(
  browser: Browser,
  context: BrowserContext,
  session: Session,
  name: string,
  steps: Step[],
  options: AttemptOptions,
  abandon: (reason: string) => void,
): Promise<Outcome> {
  const { config, secrets } = session;
  const values = { ...secrets, unique: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}` };
  let page = await context.newPage();
  await stayLocal(browser, context, page, abandon);
  let watch = new PageWatch(page);
  let newTab: Page | undefined;
  context.on('page', (opened) => (newTab = opened));
  const restored = options.state?.tab && (await restoreTab(page, options.state.tab));
  const stepOptions = { timeoutMs: options.careful ? config.stepTimeoutMs : config.stepTimeoutMs / 3, careful: options.careful };
  let advice: string | undefined;
  let signInPath: string | undefined;

  for (const [index, step] of steps.entries()) {
    const troublesBefore = watch.troubles;
    try {
      const filled = fillIn(step, values);
      if (options.withAdvice) advice ??= await findWeakness(page, steps.map((item) => fillIn(item, values)), index);
      if (!('open' in step)) watch.acted = true;
      if ('click' in step && step.confirm) watch.expectQuestion();
      await doStep(page, filled, stepOptions, watch).catch(async (error) => {
        // The last click may have opened its result in a new tab.
        if (!newTab || newTab === page || newTab.isClosed()) throw error;
        page = newTab;
        watch = new PageWatch(page);
        await doStep(page, filled, stepOptions, watch);
      });
      if (index === 0) await restored?.dispose();
      if (options.keepState && 'fill' in step) signInPath ??= new URL(page.url()).pathname;
      // Not after signing in: the checks that follow show whether that worked.
      if (index === steps.length - 1 && !options.keepState) await rejectAfterthoughts(page, filled, stepOptions, watch, troublesBefore);
    } catch (error) {
      if (error instanceof MissingValueError) return { unsure: error.message };
      if (watch.limited) return { unsure: 'The app is limiting requests (error 429). Raise its rate limit for local development.' };
      return { failure: await describeFailure(page, session, name, step, index, error, watch, options), outage: watch.outage };
    }
  }
  if (options.keepState) return { state: { ...(await saveSession(context, page)), ...(signInPath ? { signInPath } : {}) } };
  return { errors: watch.allErrors().map((text) => hideSecrets(text, secrets)), ...(advice ? { advice: hideSecrets(advice, secrets) } : {}) };
}

async function describeFailure(
  page: Page,
  { secrets, root }: Session,
  name: string,
  step: Step,
  index: number,
  error: unknown,
  watch: PageWatch,
  options: AttemptOptions,
): Promise<Failure> {
  const failure: Failure = {
    step: describeStep(step),
    stepNumber: index + 1,
    problem: hideSecrets(explain(error, step), secrets),
    pageUrl: hideSecrets(page.url(), secrets),
    messages: (await shownMessages(page)).map((text) => hideSecrets(text, secrets)),
    pageErrors: watch.pageErrors.map((text) => hideSecrets(text, secrets)),
    serverErrors: watch.refused.map((text) => hideSecrets(text, secrets)),
  };
  // The first attempt is always retried, so only the last one is worth the time of a screenshot.
  if (!options.careful) return failure;
  const file = path.join(root, FOLDER, FAILURES_FOLDER, `${name}.png`);
  mkdirSync(path.dirname(file), { recursive: true });
  const saved = await page.screenshot({ path: file, timeout: 5000 }).then(() => true, () => false);
  if (saved) failure.screenshot = file;
  if (options.withSnapshot) {
    const snapshot = await page.locator('body').ariaSnapshot({ timeout: 3000 }).catch(() => '');
    failure.snapshot = hideSecrets(snapshot, secrets).slice(0, SNAPSHOT_CHARS);
  }
  return failure;
}

async function saveSession(context: BrowserContext, page: Page): Promise<StorageState> {
  const tab = await page
    .evaluate(() => ({ origin: location.origin, items: { ...sessionStorage } as Record<string, string> }))
    .catch(() => undefined);
  return { ...(await context.storageState({ indexedDB: true })), ...(tab ? { tab } : {}) };
}

/** Until disposed of, so that it doesn't undo signing out later on. */
const restoreTab = (page: Page, tab: TabStorage) =>
  page.addInitScript((saved) => {
    if (location.origin !== saved.origin) return;
    for (const [key, value] of Object.entries(saved.items)) sessionStorage.setItem(key, value);
  }, tab);

/** Runs once quickly; if that fails, once more with patience. Only a second failure is reported. */
async function attemptTwice(
  browser: Browser,
  session: Session,
  name: string,
  steps: Step[],
  options: Omit<AttemptOptions, 'careful'>,
): Promise<Outcome & { retried: boolean }> {
  const first = await attempt(browser, session, name, steps, { ...options, careful: false });
  if (!first.failure) return { ...first, retried: false };
  return { ...(await attemptPatiently(browser, session, name, steps, options)), retried: true };
}

/** The second chance. A server that is restarting gets some time to come back before a failure counts. */
async function attemptPatiently(
  browser: Browser,
  session: Session,
  name: string,
  steps: Step[],
  options: Omit<AttemptOptions, 'careful'>,
): Promise<Outcome> {
  const giveUpAt = Math.min(Date.now() + RESTART_MS, session.deadline - 2 * RESTART_MS);
  for (;;) {
    const outcome = await attempt(browser, session, name, steps, { ...options, careful: true });
    if (!outcome.failure || !outcome.outage || Date.now() > giveUpAt) return outcome;
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await appAnswers(session.config.url, RESTART_MS);
  }
}

async function inParallel<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const worker = async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** One word for the whole run. The most serious result wins, and nothing unsure ever counts as passed. */
export function overall(results: CheckResult[]): Status {
  for (const status of ['failed', 'needs approval', 'not checked'] as const) {
    if (results.some((result) => result.status === status)) return status;
  }
  return results.length > 0 ? 'passed' : 'not checked';
}

/** Splits the checks into those to run and those that already have an answer. */
function sortOut(root: string, config: Config, options: RunOptions): { toRun: Check[]; results: CheckResult[] } {
  const approvals = loadApprovals(root);
  const loaded = loadChecks(root);
  const wanted = (name: string) => !options.only || options.only.includes(name);
  const toRun: Check[] = [];
  const results: CheckResult[] = [];
  const add = (name: string, must: string, status: Status, note: string) =>
    results.push({ name, must, status, note, ms: 0, retried: false });

  for (const { name, check, error } of loaded.filter((item) => wanted(item.name))) {
    if (!check) add(name, name, approvals[name] ? 'needs approval' : 'not checked', `The check file is broken. ${error}`);
    else if (options.includeUnapproved || approvals[name] === fingerprint(check, config)) toRun.push(check);
    else add(name, check.must, 'needs approval', approvals[name] ? 'It changed since you approved it.' : 'You have not approved it yet.');
  }
  for (const name of Object.keys(approvals).filter(wanted)) {
    if (!loaded.some((item) => item.name === name)) add(name, name, 'needs approval', 'An approved check was removed.');
  }
  for (const name of options.only ?? []) {
    if (!loaded.some((item) => item.name === name) && !approvals[name]) add(name, name, 'not checked', 'There is no such check.');
  }
  return { toRun, results };
}

export async function runProject(getBrowser: () => Promise<Browser>, root: string, options: RunOptions = {}): Promise<Report> {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  let config: Config;
  try {
    config = loadConfig(root);
  } catch (error) {
    return { status: 'not checked', ms: elapsed(), results: [], note: `config.json: ${(error as Error).message}` };
  }
  const { toRun, results } = sortOut(root, config, options);
  const finish = (note?: string): Report => ({
    status: overall(results),
    ms: elapsed(),
    results: results.sort((a, b) => a.name.localeCompare(b.name)),
    ...(note ? { note } : {}),
  });
  if (toRun.length === 0) return finish(results.length === 0 ? 'There are no checks yet.' : undefined);

  const skipAll = (note: string): Report => {
    for (const { name, must } of toRun) results.push({ name, must, status: 'not checked', note, ms: 0, retried: false });
    return finish(note);
  };
  if (!(await appAnswers(config.url, options.appWaitMs))) return skipAll(`The app is not answering at ${config.url}.`);

  let browser: Browser;
  try {
    browser = await getBrowser();
  } catch (error) {
    return skipAll((error as Error).message);
  }

  const session: Session = { config, secrets: loadSecrets(root), root, deadline: options.deadline ?? Infinity };
  rmSync(path.join(root, FOLDER, FAILURES_FOLDER), { recursive: true, force: true });

  const signIn = (steps: Step[]) =>
    attemptTwice(browser, session, 'login', steps, { keepState: true, withSnapshot: options.withSnapshot });
  // Signing in once per run, not once ever: a saved login would hide a broken login page.
  const sharedLogin = config.login && toRun.some((check) => !check.loggedOut) ? signIn(config.login) : undefined;

  const add = (check: Check, status: Status, ms: number, retried: boolean, extra: Partial<CheckResult> = {}) =>
    results.push({ name: check.name, must: check.must, status, ms: Math.round(ms), retried, ...extra });
  type Retry = { check: Check; ms: number };
  const toRetry: Retry[] = [];
  /** Failed while signed out. Some apps allow one session per person, so these get theirs one at a time. */
  const signedOut: Retry[] = [];
  const run = async (check: Check, careful: boolean, earlierMs = 0): Promise<void> => {
    const checkStarted = performance.now();
    const ms = () => earlierMs + performance.now() - checkStarted;
    try {
      let state: StorageState | undefined;
      if (config.login && sharedLogin && !check.loggedOut) {
        // A second chance gets its own sign-in: many apps cancel a session that is reused a while later.
        const signedIn = await (careful ? signIn(config.login) : sharedLogin);
        if (signedIn.unsure) return void add(check, 'not checked', ms(), false, { note: signedIn.unsure });
        if (signedIn.failure) {
          const failure = { ...signedIn.failure, step: `sign in (${signedIn.failure.step})` };
          return void add(check, 'failed', ms(), true, { failure });
        }
        state = signedIn.state;
      }
      const tryIt = careful ? attemptPatiently : attempt;
      const outcome = await tryIt(browser, session, check.name, check.steps, {
        careful,
        state,
        withSnapshot: options.withSnapshot,
        withAdvice: options.withAdvice,
      });
      if (outcome.unsure) add(check, 'not checked', ms(), careful, { note: outcome.unsure });
      else if (!outcome.failure) add(check, 'passed', ms(), careful, { errors: outcome.errors, advice: outcome.advice });
      else if (careful) add(check, 'failed', ms(), true, { failure: outcome.failure });
      else {
        const isSignedOut = state?.signInPath !== undefined && new URL(outcome.failure.pageUrl, config.url).pathname === state.signInPath;
        (isSignedOut ? signedOut : toRetry).push({ check, ms: ms() });
      }
    } catch (error) {
      const note = `The browser had a problem: ${(error as Error).message.split('\n')[0]}`;
      add(check, 'not checked', ms(), careful, { note });
    }
  };
  // Logged-out checks go first: they can run while the login is still in progress.
  const ordered = [...toRun].sort((a, b) => Number(Boolean(b.loggedOut)) - Number(Boolean(a.loggedOut)));
  await inParallel(ordered, MAX_PARALLEL, (check) => run(check, false));
  // Second chances come after everything else, when a stalled or restarting app has had time to recover.
  await inParallel(toRetry, MAX_PARALLEL, ({ check, ms }) => run(check, true, ms));
  await inParallel(signedOut, 1, ({ check, ms }) => run(check, true, ms));

  // If the app went down half-way, the failures say nothing about the change.
  if (results.some((result) => result.status === 'failed') && !(await appAnswers(config.url))) {
    for (const result of results) {
      if (result.status !== 'failed') continue;
      result.status = 'not checked';
      result.note = `The app stopped answering at ${config.url}.`;
      delete result.failure;
    }
  }
  return finish();
}

/** What a page offers, in the words steps can use. Optionally signed in, and after a check's steps. */
export async function inspectPage(browser: Browser, root: string, pagePath: string, loggedOut: boolean): Promise<string> {
  if (!isAppPath(pagePath)) throw new Error('Give a path in the app, such as /login.');
  const config = loadConfig(root);
  const session: Session = { config, secrets: loadSecrets(root), root, deadline: Infinity };
  let state: StorageState | undefined;
  if (config.login && !loggedOut) {
    const signedIn = await attemptTwice(browser, session, 'login', config.login, { keepState: true });
    if (signedIn.unsure) throw new Error(signedIn.unsure);
    if (signedIn.failure) throw new Error(`Signing in failed at "${signedIn.failure.step}": ${signedIn.failure.problem}`);
    state = signedIn.state;
  }
  const context = await browser.newContext({ baseURL: config.url, ignoreHTTPSErrors: true, ...(state ? { storageState: state } : {}) });
  let left: string | undefined;
  try {
    const page = await context.newPage();
    await stayLocal(browser, context, page, (reason) => (left = reason));
    await runStep(page, { open: pagePath }, { timeoutMs: config.stepTimeoutMs, careful: true }).catch((error) => {
      throw left ? new Error(left.replace('the check was stopped there', 'it was not opened')) : error;
    });
    const snapshot = await page.locator('body').ariaSnapshot();
    return `Page: ${new URL(page.url()).pathname}\n${hideSecrets(snapshot, session.secrets).slice(0, SNAPSHOT_CHARS * 3)}`;
  } finally {
    await context.close();
  }
}
