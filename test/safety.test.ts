/* What must never happen: touching a real site, leaking a password, or protecting something the user didn't see. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import type { Browser } from 'playwright-core';

const home = mkdtempSync(path.join(tmpdir(), 'youbrokeit-home-'));
process.env.YOUBROKEIT_HOME = home;
delete process.env.CLAUDE_PROJECT_DIR;

const { launchBrowser } = await import('../src/browser.ts');
const { loadApprovals } = await import('../src/approvals.ts');
const { writeJson } = await import('../src/project.ts');
const { inspectPage } = await import('../src/runner.ts');
const { makeProject, runSteps, serve } = await import('./mini.ts');
type App = import('./mini.ts').App;

const cli = path.resolve('dist/youbrokeit.js');
let browser: Browser;
let server: Awaited<ReturnType<typeof serve>>;
let root: string;

const run = (args: string[], input = '', cwd = root): Promise<string> =>
  new Promise((resolve) => {
    execFile('node', [cli, ...args], { cwd }, (_error, out, problem) => resolve(out + problem)).stdin!.end(input);
  });
const pretool = async (tool_input: object, agent = 'claude', cwd = root) =>
  run(['hook', 'pretool', agent], JSON.stringify({ cwd, tool_name: 'Bash', tool_input }), cwd);
const saveCheck = (see: string) => writeJson(path.join(root, '.youbrokeit/checks/shop.json'), { must: 'Shows the shop', steps: [{ open: '/' }, { see }] });
const isProtected = () => 'shop' in loadApprovals(root);

before(async () => {
  browser = await launchBrowser();
  server = await serve(({ html }) => html('<h1>Our shop</h1>'));
});
after(async () => {
  await browser.close();
  await run(['stop'], '', home);
  await server.stop();
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => {
  root = makeProject(server.url, { shop: { steps: [{ open: '/' }, { see: 'Our shop' }] } });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

// 127.0.0.2 stands in for a real site: it is not an address we accept as this computer.
const ways: Record<string, (live: string) => App> = {
  'a redirect': (live) => ({ response }) => response.writeHead(302, { location: `${live}/login` }).end(),
  'a link': (live) => ({ html }) => html(`<a href="${live}/login">Go</a>`),
  'a form': (live) => ({ html }) => html(`<form method=post action="${live}/login"><button>Go</button></form>`),
  'a link in a new tab': (live) => ({ html }) => html(`<a target=_blank href="${live}/login">Go</a>`),
  'a form in a new tab': (live) => ({ html }) => html(`<form method=post target=_blank action="${live}/login"><button>Go</button></form>`),
  'a script that opens a new tab': (live) => ({ html }) => html(`<button onclick="open('${live}/login','_blank','noopener')">Go</button>`),
  'a new tab that moves on': (live) => ({ path: at, response, html }) =>
    at === '/go' ? response.writeHead(302, { location: `${live}/login` }).end() : html('<a target=_blank href=/go>Go</a>'),
  'a script': (live) => ({ html }) => html(`<button onclick="location='${live}/login'">Go</button>`),
};
for (const [way, app] of Object.entries(ways)) {
  test(`sends nothing to a site elsewhere that the app leads to through ${way}`, async () => {
    const received: string[] = [];
    const live = await serve(({ method, path: at, html }) => {
      received.push(`${method} ${at}`);
      html('<button>Go</button>Signed in');
    }, '127.0.0.2');
    const result = await runSteps(browser, app(live.url), [{ open: '/' }, { click: 'Go' }, { see: 'Signed in' }]);
    await live.stop();
    assert.deepEqual(received, []);
    assert.equal(result.status, 'not checked');
    assert.match(result.note!, /127\.0\.0\.2.*not on this computer/);
  });
}

test('leaves pages embedded in the app alone', async () => {
  const map = await serve(({ html }) => html('Map'), '127.0.0.2');
  const result = await runSteps(browser, ({ html }) => html(`<h1>Contact</h1><iframe src="${map.url}"></iframe>`), [{ open: '/' }, { see: 'Contact' }]);
  await map.stop();
  assert.equal(result.status, 'passed', result.note);
});

test('looking at a page does not leave this computer either', async () => {
  let received = 0;
  const live = await serve(({ html }) => ((received += 1), html('Elsewhere')), '127.0.0.2');
  const app = await serve(({ response }) => response.writeHead(302, { location: live.url }).end());
  const other = makeProject(app.url, {});
  await assert.rejects(inspectPage(browser, other, '/', true), /not on this computer/);
  assert.equal(received, 0);
  await live.stop();
  await app.stop();
  rmSync(other, { recursive: true, force: true });
});

test('takes only paths inside the app', async () => {
  await assert.rejects(inspectPage(browser, root, 'http://127.0.0.2/', false), /path in the app/);
  await assert.rejects(inspectPage(browser, root, '/\t/127.0.0.2/', false), /path in the app/);
});

test('protects only what the user was shown', async () => {
  assert.match(await run(['approve', 'shop']), /has not been asked/);
  assert.equal(isProtected(), false);

  assert.match(await pretool({ command: 'youbrokeit approve shop' }), /Our shop.*App: http/s);
  saveCheck('shop');
  assert.match(await run(['approve', 'shop']), /has not been asked/);
  assert.equal(isProtected(), false);

  await pretool({ command: 'youbrokeit approve shop' });
  assert.match(await run(['approve', 'shop']), /Protected/);
  // A yes counts once.
  saveCheck('Our');
  assert.match(await run(['approve', 'shop']), /has not been asked/);
  assert.match(await run(['remove', 'shop']), /has not been asked/);
  assert.equal(isProtected(), true);
});

test('Codex cannot show the question, so its question does not count as asked', async () => {
  assert.match(await pretool({ command: 'youbrokeit approve shop' }, 'codex'), /deny/);
  assert.match(await run(['approve', 'shop']), /has not been asked/);
});

test('asks about an approval however the command is written', async () => {
  for (const command of ['YBI=/x/youbrokeit; $YBI approve shop', 'node "/x/youbrokeit.js" \\\n  approve shop', 'cd . && youbrokeit approve shop']) {
    assert.match(await pretool({ command }), /Our shop/, command);
  }
  assert.match(await pretool({ command: 'youbrokeit approve shop && youbrokeit remove shop' }), /Protect this.*Stop protecting/s);
  assert.equal(await pretool({ command: 'git commit -m "approve the shop"' }), '');
});

test('asks about an edit through a linked folder too', async () => {
  await pretool({ command: 'youbrokeit approve shop' });
  await run(['approve', 'shop']);
  const link = path.join(realpathSync(home), 'link');
  symlinkSync(root, link);
  assert.match(await pretool({ file_path: path.join(link, '.youbrokeit/checks/shop.json') }), /change a check you approved/);
});

test('nonsense on the socket does not stop the background browser', async () => {
  await run(['inspect', '/']);
  const socket = path.join(home, readdirSync(home).find((file) => file.endsWith('.sock'))!);
  for (const text of ['null\n', 'hello\n', '{"type":"other"}\n']) {
    await new Promise<void>((resolve) => {
      const client = connect(socket, () => client.write(text));
      client.on('close', () => resolve());
      client.on('error', () => resolve());
    });
  }
  await new Promise<void>((resolve, reject) => connect(socket, resolve as () => void).on('error', reject).unref());
});

test('the question warns when a check could delete the wrong thing', async () => {
  const warns = async (click: string) => {
    const project = makeProject('http://localhost:1', { tidy: { steps: [{ open: '/' }, { click }, { see: 'Gone' }] } });
    const question = await pretool({ command: 'youbrokeit approve tidy' }, 'claude', project);
    rmSync(project, { recursive: true, force: true });
    return /could delete something else/.test(question);
  };
  assert.equal(await warns('Delete'), true);
  assert.equal(await warns('Delete Task {{unique}}'), false);
  assert.equal(await warns('Save'), false);
});
