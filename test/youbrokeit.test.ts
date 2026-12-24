import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import type { Browser } from 'playwright-core';

const home = mkdtempSync(path.join(tmpdir(), 'youbrokeit-home-'));
process.env.YOUBROKEIT_HOME = home;
delete process.env.CLAUDE_PROJECT_DIR;

const { approve } = await import('../src/approvals.ts');
const { launchBrowser } = await import('../src/browser.ts');
const { findRoot, initProject, loadChecks, loadConfig, writeJson } = await import('../src/project.ts');
const { runProject } = await import('../src/runner.ts');
const { startShop } = await import('./shop.ts');

const cli = path.resolve('dist/youbrokeit.js');
const LOGIN = [
  { open: '/login' },
  { fill: 'Email', with: 'ada' },
  { fill: 'Password', with: '{{PASSWORD}}' },
  { click: 'Sign in' },
  { see: 'Your list' },
];
const addAnd = (item: string, ...more: object[]) => [
  { open: '/' },
  { fill: 'Item', with: `${item} {{unique}}` },
  { click: 'Add' },
  { see: `${item} {{unique}}` },
  ...more,
];
const ADD = { must: 'You can add an item', steps: addAnd('Milk') };

let browser: Browser;
let shop: Awaited<ReturnType<typeof startShop>>;
let root: string;

const inFolder = (...parts: string[]) => path.join(root, '.youbrokeit', ...parts);
const save = (name: string, value: unknown) => writeJson(inFolder('checks', `${name}.json`), value);
const approveAll = () => loadChecks(root).forEach((item) => approve(root, item.check!, loadConfig(root)));
const run = (options = {}) => runProject(async () => browser, root, options);
const runCli = (args: string[], cwd: string, input = ''): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = execFile('node', [cli, ...args], { cwd }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
    child.stdin!.end(input);
  });
const hook = async (event: string, input = {}, agent = 'claude') => {
  const output = await runCli(['hook', event, agent], root, JSON.stringify({ session_id: 's1', cwd: root, ...input }));
  return output ? JSON.parse(output) : null;
};
/** Edits dated a minute ago, so the hook doesn't pause for a dev server to catch up. */
let edits = 0;
const editApp = () => {
  const file = path.join(root, 'app.js');
  edits += 1;
  writeFileSync(file, `// edit ${edits}`);
  utimesSync(file, new Date(), new Date(Date.now() - 60_000 + edits * 10));
};

before(async () => {
  browser = await launchBrowser();
});
after(async () => {
  await browser.close();
  await runCli(['stop'], home);
  rmSync(home, { recursive: true, force: true });
});
beforeEach(async () => {
  shop = await startShop();
  root = mkdtempSync(path.join(tmpdir(), 'youbrokeit-app-'));
  initProject(root, shop.url);
  root = findRoot(root)!;
  writeJson(inFolder('config.json'), { url: shop.url, login: LOGIN, stepTimeoutMs: 1200 });
  writeFileSync(inFolder('.env'), 'PASSWORD=secret-pass\n');
  save('add-item', ADD);
  approveAll();
});
afterEach(async () => {
  await shop.stop();
  rmSync(root, { recursive: true, force: true });
});

test('passes when the app works, signing in once for all checks', async () => {
  save('see-list', { must: 'You see your list', steps: [{ open: '/' }, { see: { role: 'heading', name: 'Your list' } }] });
  approveAll();
  const report = await run();
  assert.equal(report.status, 'passed', JSON.stringify(report));
  assert.equal(shop.logins(), 1);
});

test('reports what broke, with a screenshot and without the password', async () => {
  shop.faults.addDoesNothing = true;
  const [result] = (await run()).results;
  assert.equal(result!.status, 'failed');
  assert.match(result!.failure!.step, /see "Milk/);
  assert.ok(existsSync(result!.failure!.screenshot!));

  shop.faults.loginBroken = true;
  const report = await run({ withSnapshot: true });
  assert.match(report.results[0]!.failure!.step, /sign in/);
  assert.ok(!JSON.stringify(report).includes('secret-pass'));
});

test('mentions errors from the server', async () => {
  shop.faults.serverError = true;
  assert.deepEqual((await run()).results[0]!.failure!.serverErrors, ['500 from POST /items']);
});

test('a slow moment is retried, not reported', async () => {
  save('slow', { must: 'It gets ready', steps: [{ open: '/slow' }, { see: 'Ready' }] });
  shop.faults.slowPageMs = 3000;
  const report = await run({ only: ['slow'], includeUnapproved: true });
  assert.equal(report.status, 'passed', JSON.stringify(report));
  assert.equal(report.results[0]!.retried, true);
});

test('a stalled app is waited for, not reported', async () => {
  shop.faults.slowAddMs = 4000; // far beyond the 1.2 seconds a step may take
  const report = await run();
  assert.equal(report.status, 'passed', JSON.stringify(report));
  assert.equal(new Set(shop.items).size, shop.items.length, 'nothing was submitted twice');
});

test('a second chance signs in again, in case the session was cancelled', async () => {
  shop.faults.sessionExpiresOnce = true;
  const report = await run();
  assert.equal(report.status, 'passed', JSON.stringify(report));
  assert.equal(shop.logins(), 2);
});

test('moving to another page does not cancel a save in progress', async () => {
  const steps = [...addAnd('Tea').slice(0, 3), { open: '/' }, { see: 'Tea {{unique}}' }];
  save('add-and-leave', { must: 'An item is saved', steps });
  shop.faults.slowAddMs = 250;
  const report = await run({ only: ['add-and-leave'], includeUnapproved: true });
  assert.equal(report.status, 'passed', JSON.stringify(report));
});

test('a server that is still restarting is given a second chance', async () => {
  save('see-list', { must: 'The sign-in page opens', loggedOut: true, steps: [{ open: '/login' }, { see: 'Sign in' }] });
  shop.faults.restarting = 2; // one for the "is it up?" question, one for the page
  const report = await run({ only: ['see-list'], includeUnapproved: true });
  assert.equal(report.status, 'passed', JSON.stringify(report));
  assert.equal(report.results[0]!.retried, true);
});

test('never says passed or failed when unsure', async () => {
  shop.faults.tooManyRequests = true;
  const limited = await run();
  assert.equal(limited.status, 'not checked');
  assert.match(limited.results[0]!.note!, /429/);

  writeFileSync(inFolder('.env'), '');
  const missing = await run();
  assert.equal(missing.status, 'not checked');
  assert.match(missing.results[0]!.note!, /PASSWORD/);

  await shop.stop();
  assert.equal((await run()).status, 'not checked');
  shop = await startShop();
});

test('a changed, broken or removed check needs approval', async () => {
  save('add-item', { ...ADD, steps: [{ open: '/' }, { see: 'Your list' }] });
  assert.equal((await run()).status, 'needs approval');
  writeFileSync(inFolder('checks', 'add-item.json'), '{');
  assert.equal((await run()).status, 'needs approval');
  rmSync(inFolder('checks', 'add-item.json'));
  assert.equal((await run()).status, 'needs approval');
});

test('changing how checks sign in needs approval too', async () => {
  writeJson(inFolder('config.json'), { url: shop.url, login: [{ open: '/login' }, { see: 'Sign in' }] });
  assert.equal((await run()).status, 'needs approval');
});

test('unclear steps fail with a useful reason', async () => {
  save('twin', { must: 'Twin', steps: [{ open: '/' }, { click: 'Twin' }, { see: 'x' }] });
  const report = await run({ only: ['twin'], includeUnapproved: true });
  assert.match(report.results[0]!.failure!.problem, /2 things on the page match/);
});

test('chooses from a dropdown inside its label', async () => {
  const steps = [{ open: '/' }, { select: 'Size', option: 'Large' }, { see: 'Your list' }];
  save('size', { must: 'You can choose a size', steps });
  const report = await run({ only: ['size'], includeUnapproved: true });
  assert.equal(report.status, 'passed', JSON.stringify(report));
});

test('answers a confirmation box', async () => {
  const steps = addAnd('Egg', { click: 'Clear', confirm: true }, { 'not-see': 'Egg {{unique}}' });
  save('clear', { must: 'You can clear the list', steps });
  const report = await run({ only: ['clear'], includeUnapproved: true });
  assert.equal(report.status, 'passed', JSON.stringify(report));
});

test('stop hook: silent when nothing changed, one line when all is well', async () => {
  await hook('prompt');
  assert.equal(await hook('stop'), null);
  editApp();
  assert.match((await hook('stop')).systemMessage, /1 check passed/);
  assert.equal(await hook('stop'), null);
});

test('stop hook: sends the agent back, at most three times', async () => {
  await hook('prompt');
  shop.faults.addDoesNothing = true;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    editApp();
    const output = await hook('stop');
    assert.equal(output.decision, 'block');
    assert.match(output.reason, /You can add an item/);
  }
  editApp();
  const last = await hook('stop');
  assert.equal(last.decision, undefined);
  assert.match(last.systemMessage, /Broken: You can add an item\n {2}Could not see "Milk"\./);
});

test('stop hook: hands over to the user when the agent changes nothing more', async () => {
  await hook('prompt');
  shop.faults.addDoesNothing = true;
  editApp();
  assert.equal((await hook('stop')).decision, 'block');
  assert.equal((await hook('stop')).decision, undefined);
});

test('stop hook: an agent that echoes our message as a prompt still stops after three', async () => {
  await hook('prompt', {}, 'cursor');
  shop.faults.addDoesNothing = true;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    editApp();
    const { followup_message } = await hook('stop', { status: 'completed' }, 'cursor');
    assert.match(followup_message, /You can add an item/);
    await hook('prompt', { prompt: followup_message }, 'cursor');
  }
  editApp();
  assert.equal(await hook('stop', { status: 'completed' }, 'cursor'), null);
});

test('stop hook: does nothing in projects that are not set up', async () => {
  const plain = mkdtempSync(path.join(tmpdir(), 'youbrokeit-plain-'));
  assert.equal(await runCli(['hook', 'stop'], plain, JSON.stringify({ cwd: plain })), '');
  rmSync(plain, { recursive: true });
});

test('pretool hook: asks before touching approved checks, and only those', async () => {
  const decision = async (input: object) =>
    (await hook('pretool', { tool_input: input }))?.hookSpecificOutput.permissionDecision;
  assert.equal(await decision({ file_path: inFolder('checks', 'add-item.json') }), 'ask');
  assert.equal(await decision({ file_path: inFolder('config.json') }), 'ask');
  assert.equal(await decision({ command: 'youbrokeit approve add-item' }), 'ask');
  assert.equal(await decision({ command: 'youbrokeit try add-item' }), undefined);
  assert.equal(await decision({ file_path: path.join(root, 'app.js') }), undefined);
  assert.equal(await decision({ file_path: inFolder('checks', 'new-one.json') }), undefined);
});

test('keeps the password file out of git', () => {
  assert.match(readFileSync(inFolder('.gitignore'), 'utf8'), /^\.env$/m);
});
