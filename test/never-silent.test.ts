/* A check that quietly doesn't run is worse than none: the user believes they are protected. */
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import type { Browser } from 'playwright-core';

const home = mkdtempSync(path.join(tmpdir(), 'youbrokeit-home-'));
process.env.YOUBROKEIT_HOME = home;
delete process.env.CLAUDE_PROJECT_DIR;

const { approve } = await import('../src/approvals.ts');
const { launchBrowser } = await import('../src/browser.ts');
const { initProject, loadChecks, loadConfig, writeJson } = await import('../src/project.ts');
const { runProject } = await import('../src/runner.ts');
const { startShop } = await import('./shop.ts');

const cli = path.resolve('dist/youbrokeit.js');
let browser: Browser;
let shop: Awaited<ReturnType<typeof startShop>>;
let work: string;
let app: string;

const runCli = (args: string[], cwd: string, input = ''): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = execFile('node', [cli, ...args], { cwd }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
    child.stdin!.end(input);
  });
const hook = async (event: string, cwd: string, input = {}, agent = 'claude') => {
  const output = await runCli(['hook', event, agent], cwd, JSON.stringify({ session_id: 's1', cwd, ...input }));
  return output ? JSON.parse(output) : null;
};
let edits = 0;
const edit = (file: string) => {
  edits += 1;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `// edit ${edits}`);
  utimesSync(file, new Date(), new Date(Date.now() - 60_000 + edits * 10));
};
const save = (name: string, see: string) =>
  writeJson(path.join(app, '.youbrokeit', 'checks', `${name}.json`), { must: `Shows ${name}`, loggedOut: true, steps: [{ open: '/login' }, { see }] });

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
  work = realpathSync(mkdtempSync(path.join(tmpdir(), 'youbrokeit-work-')));
  app = path.join(work, 'web');
  mkdirSync(app);
  initProject(app, shop.url);
  writeJson(path.join(app, '.youbrokeit', 'config.json'), { url: shop.url, stepTimeoutMs: 1200 });
  save('login', 'Sign in');
  for (const { check } of loadChecks(app)) approve(app, check!, loadConfig(app));
});
afterEach(async () => {
  await shop.stop();
  rmSync(work, { recursive: true, force: true });
});

test('works when the agent was opened in a folder above the app', async () => {
  await hook('prompt', work);
  edit(path.join(app, 'app.js'));
  assert.match((await hook('stop', work))?.systemMessage ?? 'silent', /1 check passed/);
});

test('notices a change next to the app folder, in the same repository', async () => {
  execFileSync('git', ['init', '-q'], { cwd: work });
  await hook('prompt', app);
  edit(path.join(work, 'api', 'server.js'));
  assert.match((await hook('stop', app))?.systemMessage ?? 'silent', /1 check passed/);
});

test('says so when the whole checks folder is gone', async () => {
  await hook('prompt', app);
  rmSync(path.join(app, '.youbrokeit'), { recursive: true });
  edit(path.join(app, 'app.js'));
  assert.match((await hook('stop', app))?.systemMessage ?? 'silent', /not checked.*config\.json/s);
});

test('a turn that was interrupted is checked at the end of the next one', async () => {
  await hook('prompt', app);
  edit(path.join(app, 'app.js')); // and then the user pressed Escape: no stop
  await hook('prompt', app);
  assert.match((await hook('stop', app))?.systemMessage ?? 'silent', /1 check passed/);
});

test('approving is never automatic, even before the project is known', async () => {
  const input = { tool_name: 'Bash', tool_input: { command: 'cd new-app && youbrokeit approve --all' } };
  const elsewhere = realpathSync(mkdtempSync(path.join(tmpdir(), 'youbrokeit-new-')));
  const answer = await hook('pretool', elsewhere, input);
  rmSync(elsewhere, { recursive: true });
  assert.equal(answer?.hookSpecificOutput.permissionDecision, 'ask');
});

test('our own trouble is reported in agents that cannot show messages, and only once', async () => {
  await hook('prompt', app, {}, 'cursor');
  writeFileSync(path.join(app, '.youbrokeit', 'config.json'), '{ broken');
  const first = await hook('stop', app, { status: 'completed', loop_count: 0 }, 'cursor');
  assert.match(first?.followup_message ?? 'silent', /not checked/);
  assert.equal(await hook('stop', app, { status: 'completed', loop_count: 1 }, 'cursor'), null);
});

test('answers before the agent stops listening, however much is broken', async () => {
  for (let index = 0; index < 12; index += 1) save(`missing-${index}`, 'This is nowhere');
  const started = Date.now();
  const report = await runProject(async () => browser, app, { includeUnapproved: true, deadline: Date.now() + 4000 });
  assert.ok(Date.now() - started < 7000, `took ${Date.now() - started} ms`);
  assert.notEqual(report.status, 'passed');
  assert.match(JSON.stringify(report), /ran out of time/);
});

test('works with a development certificate the computer does not trust', async () => {
  const [key, cert] = [path.join(work, 'key.pem'), path.join(work, 'cert.pem')];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=localhost'], { stdio: 'ignore' });
  const { readFileSync } = await import('node:fs');
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (_request, response) => response.end('<h1>Sign in</h1>'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  writeJson(path.join(app, '.youbrokeit', 'config.json'), { url: `https://localhost:${port}`, stepTimeoutMs: 1200 });
  const report = await runProject(async () => browser, app, { includeUnapproved: true });
  server.closeAllConnections();
  server.close();
  assert.equal(report.status, 'passed', JSON.stringify(report));
});

test('a password is hidden even where the page address encodes it', async () => {
  writeFileSync(path.join(app, '.youbrokeit', '.env'), 'PASSWORD=p@ss word\n');
  writeJson(path.join(app, '.youbrokeit', 'checks', 'login.json'), {
    must: 'x', loggedOut: true, steps: [{ open: '/login?p=p%40ss%20word' }, { see: 'This is nowhere' }],
  });
  const report = await runProject(async () => browser, app, { includeUnapproved: true });
  assert.doesNotMatch(report.results[0]!.failure!.pageUrl, /ss.*word/);
});
