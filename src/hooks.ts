import { existsSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { isOurOwnMessage, readInput, writeAnswer } from './agents.ts';
import type { Agent, HookAnswer, HookInput, RawInput } from './agents.ts';
import { fingerprint, loadApprovals, rememberShown } from './approvals.ts';
import { requestRun, warmUp } from './daemon.ts';
import { findProjects, FOLDER, loadChecks, loadConfig, projectStateDir, readJson, writeJson } from './project.ts';
import { forAgent, summary } from './report.ts';
import { describeStep } from './steps.ts';
import { readTree, repositoryOf } from './tree.ts';
import type { Report, Step } from './types.ts';

/*
 * The three moments a coding agent calls us:
 *   prompt  - the user sent a message: remember what the code looks like now, and wake the browser
 *   stop    - the agent wants to finish: run the checks if the code changed
 *   pretool - the agent is about to edit an approved check or approve one: ask the user first
 */

const MAX_SEND_BACKS = 3;
/** Dev servers notice an edit up to a second late, and answer with the old code until then. */
const SETTLE_MS = 2500;
/** Must end well before the agent stops waiting for us (180 seconds, see hooks/), or the result is lost. */
const TIME_LIMIT_MS = 140_000;
const MAX_KNOWN_ERRORS = 50;
const FORGET_SESSION_MS = 7 * 24 * 60 * 60 * 1000;

type SessionState = {
  /** The code as it was when last dealt with. */
  promptTree?: string;
  sendBacks: number;
  failedTree?: string;
  /** What the user was last told during this turn, to not repeat it. */
  told?: string;
};

/** Kept per project, not per session: after an interruption, people often start a new session. */
type Unchecked = {
  /** The code as it was before the first change that has not been checked. */
  since: string;
  /** The code for which the user already knows that it could not be checked. */
  toldFor?: string;
};

type Passed = { tree?: string; errors?: string[] };

const sessionFile = (dir: string, id = 'unknown') => path.join(dir, `session-${id.replace(/[^\w-]/g, '')}.json`);
const passedFile = (dir: string) => path.join(dir, 'passed.json');
const uncheckedFile = (dir: string) => path.join(dir, 'unchecked.json');

function forgetOldSessions(dir: string): void {
  for (const file of readdirSync(dir).filter((name) => name.startsWith('session-'))) {
    const full = path.join(dir, file);
    if (Date.now() - statSync(full).mtimeMs > FORGET_SESSION_MS) rmSync(full, { force: true });
  }
}

function onPrompt(root: string, input: HookInput): void {
  const dir = projectStateDir(root);
  forgetOldSessions(dir);
  // A turn that never got as far as its check left changes behind, and those still count.
  const unchecked = readJson<Unchecked | null>(uncheckedFile(dir), null) ?? { since: readTree(root, input.folders).hash };
  writeJson(uncheckedFile(dir), unchecked);
  writeJson(sessionFile(dir, input.sessionId), { promptTree: unchecked.since, sendBacks: 0 } satisfies SessionState);
}

type StopAnswer = { answer: HookAnswer; alreadyTold?: boolean };

async function onStop(root: string, input: HookInput, deadline: number): Promise<StopAnswer> {
  if (input.interrupted) return { answer: null };
  const dir = projectStateDir(root);
  const file = sessionFile(dir, input.sessionId);
  const session = readJson<SessionState>(file, { sendBacks: 0 });
  const unchecked = readJson<Unchecked | null>(uncheckedFile(dir), null);
  const passedBefore = readJson<Passed>(passedFile(dir), {});
  const tree = readTree(root, input.folders);
  const settle = (told?: string) => {
    writeJson(file, { promptTree: tree.hash, sendBacks: 0, told } satisfies SessionState);
    rmSync(uncheckedFile(dir), { force: true });
  };

  const untouched = session.sendBacks === 0 && tree.hash === session.promptTree;
  if (untouched || tree.hash === passedBefore.tree) {
    settle(session.told);
    return { answer: null };
  }

  // Give the dev server a moment to pick up an edit made just now, so we don't test the old code.
  const age = Date.now() - tree.newestMs;
  if (age >= 0 && age < SETTLE_MS) await new Promise((resolve) => setTimeout(resolve, SETTLE_MS - age));

  // The user knows the app was not running. Look again, but don't wait for it or keep saying so.
  const knownToBeDown = unchecked?.toldFor === tree.hash && session.sendBacks === 0;
  const report = await requestRun(root, { deadline, ...(knownToBeDown ? { appWaitMs: 300 } : {}) });
  if (report.status === 'passed') {
    const errors = report.results.flatMap((result) => result.errors ?? []);
    const known = passedBefore.errors ?? errors;
    const newErrors = errors.filter((error) => !known.some((other) => alike(error, other)));
    writeJson(passedFile(dir), { tree: tree.hash, errors: [...known, ...newErrors].slice(-MAX_KNOWN_ERRORS) } satisfies Passed);
    settle();
    return { answer: { do: 'tell user', summary: summary(report, newErrors), passed: newErrors.length === 0 } };
  }

  const nothingChecked = report.status === 'not checked' && report.results.length > 0;
  if (nothingChecked && knownToBeDown) return { answer: null };
  const worthSendingBack = report.status === 'failed' || (nothingChecked && session.sendBacks === 0);
  // Nothing changed since the last failure: the agent has said its piece, so the user decides.
  const gaveUp = session.sendBacks >= MAX_SEND_BACKS || tree.hash === session.failedTree;
  if (!worthSendingBack || gaveUp) {
    const told = tellable(report);
    settle(told);
    if (nothingChecked) {
      // Still to be done, once the app runs again.
      const since = unchecked?.since ?? session.promptTree ?? '';
      writeJson(uncheckedFile(dir), { since, toldFor: tree.hash } satisfies Unchecked);
      writeJson(file, { promptTree: since, sendBacks: 0, told } satisfies SessionState);
    }
    return { answer: { do: 'tell user', summary: summary(report), passed: false }, alreadyTold: session.sendBacks > 0 || session.told === told };
  }
  // Read again: running the checks may itself have touched files, such as a local database.
  writeJson(file, { ...session, sendBacks: session.sendBacks + 1, failedTree: readTree(root, input.folders).hash });
  return { answer: { do: 'send back', reason: forAgent(report), summary: summary(report) } };
}

/** The outcome without the parts that differ on every run. */
const tellable = ({ note, results }: Report) => JSON.stringify([note, results.map(({ name, status, note: why }) => [name, status, why])]);

/** The same error about another record is not a new error. */
const alike = (one: string, other: string) => one.replace(/[\da-f-]{4,}|\d+/gi, '#') === other.replace(/[\da-f-]{4,}|\d+/gi, '#');

const askUser = (question: string, command?: string): HookAnswer => ({ do: 'ask user', question: `YouBrokeIt: ${question}`, command });

/** Also when the program's name is in a variable. Whatever slips through is refused by the command itself. */
const OUR_COMMAND = /(?:youbrokeit(?:\.m?js)?|\$\{?\w+\}?)["']?\s+(approve|remove)\b([^\n;&|]*)/g;

/** Approving is the user's decision, so this asks even when the project is not known yet. */
function onCommand(agent: Agent, roots: string[], command: string): HookAnswer {
  const actions = [...command.replace(/\\\r?\n/g, ' ').matchAll(OUR_COMMAND)];
  if (actions.length === 0) return null;
  const questions = actions.map(([, action, rest = '']) => {
    const words = rest.split(/\s+/).map((word) => word.replace(/^["']|["']$/g, ''));
    const about = roots.flatMap((root) => {
      const { lines, items } = action === 'approve' ? forApproval(root, words) : forRemoval(root, words);
      // Remember exactly what the user gets to see, because only that can be approved. Codex can't show a question.
      if (agent !== 'codex') rememberShown(root, action as 'approve' | 'remove', items);
      return lines;
    });
    const question = action === 'approve' ? 'Protect this from now on?' : 'Stop protecting this, and delete the check?';
    return `${question}\n${about.join('\n') || rest.trim()}`;
  });
  return askUser(questions.join('\n\n'), command);
}

/** In a broken app, a button may belong to another record than the check thinks. One that names its record is safe. */
const mayDeleteTheWrongThing = (step: Step) => 'click' in step && /\b(delete|remove)\b/i.test(describeStep(step)) && !/\{\{\s*unique\s*\}\}/.test(describeStep(step));

type Question = { lines: string[]; items: Record<string, string> };

function forApproval(root: string, words: string[]): Question {
  const chosen = loadChecks(root).filter(({ name }) => words.includes('--all') || words.includes(name));
  if (chosen.length === 0) return { lines: [], items: {} };
  const config = loadConfig(root);
  const steps = (list: Step[]) => list.map(describeStep).join(' → ');
  const signsIn = config.login && chosen.some(({ check }) => check && !check.loggedOut);
  return {
    lines: [
      ...chosen.map(({ name, check, error }) => (check ? `• ${check.must}\n  (${steps(check.steps)})` : `• ${name}: ${error}`)),
      ...(chosen.some(({ check }) => check?.steps.some(mayDeleteTheWrongThing))
        ? ['Careful: this clicks a delete button. If the app is broken, that could delete something else. Only use it with test data.']
        : []),
      `App: ${config.url}${signsIn ? `, after signing in (${steps(config.login!)})` : ''}`,
    ],
    items: Object.fromEntries(chosen.flatMap(({ name, check }) => (check ? [[name, fingerprint(check, config)]] : []))),
  };
}

function forRemoval(root: string, words: string[]): Question {
  const checks = loadChecks(root);
  const all = [...new Set([...Object.keys(loadApprovals(root)), ...checks.map(({ name }) => name)])];
  const chosen = all.filter((name) => words.includes('--all') || words.includes(name));
  return {
    lines: chosen.map((name) => `• ${checks.find((item) => item.name === name)?.check?.must ?? name}`),
    items: Object.fromEntries(chosen.map((name) => [name, name])),
  };
}

/** The real place of a file that may not exist yet, so that a linked folder can't hide what is edited. */
function realPath(file: string): string {
  if (existsSync(file)) return realpathSync(file);
  const parent = path.dirname(file);
  return parent === file ? file : path.join(realPath(parent), path.basename(file));
}

function onEdit(root: string, input: HookInput): HookAnswer {
  const edited = input.editedFile;
  if (!edited) return null;
  const [folder, section, file] = path.relative(root, realPath(path.resolve(input.folders.at(-1) ?? root, edited))).split(path.sep);
  if (folder !== FOLDER) return null;
  const approvals = loadApprovals(root);
  if (section === 'config.json' && Object.keys(approvals).length > 0) {
    return askUser('The AI wants to change how your checks sign in or which app they test.');
  }
  const name = section === 'checks' ? file?.replace(/\.json$/, '') : undefined;
  if (!name || !approvals[name]) return null;
  const must = loadChecks(root).find((item) => item.name === name)?.check?.must ?? name;
  return askUser(`The AI wants to change a check you approved: "${must}"`);
}

/** One answer for all projects of this session. Usually there is only one. */
function together(answers: StopAnswer[]): StopAnswer {
  const given = answers.flatMap(({ answer }) => (answer ? [answer] : []));
  const summaries = given.map((answer) => ('summary' in answer ? answer.summary : '')).join('\n');
  const reasons = given.flatMap((answer) => (answer.do === 'send back' ? [answer.reason] : []));
  if (reasons.length > 0) {
    const others = given.flatMap((answer) => (answer.do === 'tell user' && !answer.passed ? [answer.summary] : []));
    if (others.length > 0) reasons.push(`Also tell the user about this other project:\n${others.join('\n')}`);
    return { answer: { do: 'send back', reason: reasons.join('\n\n'), summary: summaries } };
  }
  if (given.length === 0) return { answer: null };
  const passed = given.every((answer) => answer.do === 'tell user' && answer.passed);
  return { answer: { do: 'tell user', summary: summaries, passed }, alreadyTold: answers.every(({ answer, alreadyTold }) => !answer || alreadyTold || (answer.do === 'tell user' && answer.passed)) };
}

/** The projects an agent could be changing. In a repository, that includes the website next to the folder it works in. */
function projectsFor(folders: string[]): string[] {
  const near = folders.flatMap(findProjects);
  if (near.length > 0) return [...new Set(near)];
  const repositories = folders.flatMap((folder) => (existsSync(folder) ? (repositoryOf(folder) ?? []) : []));
  return [...new Set(repositories.flatMap(findProjects))];
}

const notChecked = (error: unknown) => `YouBrokeIt: not checked. ${(error as Error).message}`;

async function handle(event: string, agent: Agent, input: HookInput): Promise<StopAnswer> {
  const folders = input.folders.length > 0 ? input.folders : [process.cwd()];
  if (event === 'pretool') {
    if (input.command !== undefined) {
      // This runs before every command, so look for our own first and for projects only then.
      return { answer: /approve|remove/.test(input.command) ? onCommand(agent, projectsFor(folders), input.command) : null };
    }
    return { answer: projectsFor(folders).map((root) => onEdit(root, input)).find((answer) => answer !== null) ?? null };
  }
  const roots = projectsFor(folders);
  if (roots.length === 0) return { answer: null };
  if (event === 'prompt') {
    if (isOurOwnMessage(input.prompt)) return { answer: null };
    // Trouble with one project is reported when the turn ends, and must not keep the others from being checked.
    for (const root of roots) {
      try {
        onPrompt(root, input);
      } catch {
        continue;
      }
    }
    await warmUp();
    return { answer: null };
  }
  if (event !== 'stop') throw new Error(`Unknown hook "${event}".`);
  const deadline = Date.now() + TIME_LIMIT_MS;
  const answers: StopAnswer[] = [];
  for (const root of roots) {
    const answer = await onStop(root, input, deadline).catch(
      (error): StopAnswer => ({ answer: { do: 'tell user', summary: notChecked(error), passed: false }, alreadyTold: input.sentBackBefore }),
    );
    answers.push(answer);
  }
  return together(answers);
}

export async function runHook(event: string, agent: Agent, raw: RawInput): Promise<object | null> {
  const input = readInput(raw);
  try {
    const { answer, alreadyTold } = await handle(event, agent, input);
    return writeAnswer(agent, answer, alreadyTold);
  } catch (error) {
    // Our own trouble must never block someone's work, but it must not look like a pass either.
    if (event !== 'stop') return { systemMessage: notChecked(error) };
    return writeAnswer(agent, { do: 'tell user', summary: notChecked(error), passed: false }, input.sentBackBefore);
  }
}
