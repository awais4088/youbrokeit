/* Which edits count as a change, and what happens at the end of unusual turns. */
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';

const home = mkdtempSync(path.join(tmpdir(), 'youbrokeit-home-'));
process.env.YOUBROKEIT_HOME = home;
delete process.env.CLAUDE_PROJECT_DIR;

const { approve } = await import('../src/approvals.ts');
const { findRoot, loadChecks, loadConfig } = await import('../src/project.ts');
const { readTree } = await import('../src/tree.ts');
const { makeProject, serve } = await import('./mini.ts');

const cli = path.resolve('dist/youbrokeit.js');
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'protocol.file.allow=always', ...args], { cwd, stdio: 'ignore' });
const write = (file: string, text = 'x') => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};

describe('counts as a change', () => {
  let base: string;
  beforeEach(() => {
    base = realpathSync(mkdtempSync(path.join(tmpdir(), 'youbrokeit-tree-')));
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));
  const changes = (root: string, act: () => void): boolean => {
    const before = readTree(root).hash;
    act();
    return readTree(root).hash !== before;
  };

  for (const file of ['Todo.tsx', 'todo.py', 'agents.py', 'license.ts']) {
    test(`an edit in ${file}`, () => {
      write(path.join(base, 'src', file));
      assert.equal(changes(base, () => write(path.join(base, 'src', file), 'changed')), true);
    });
  }
  test('not an edit of the notes', () => {
    write(path.join(base, 'TODO.md'));
    assert.equal(changes(base, () => write(path.join(base, 'TODO.md'), 'changed')), false);
  });
  test('an edit in a repository inside this one', () => {
    git(base, 'init', '-q');
    const inner = path.join(base, 'web');
    write(path.join(inner, 'app.js'));
    git(inner, 'init', '-q');
    git(inner, 'add', '.');
    git(inner, 'commit', '-qm', 'x');
    assert.equal(changes(base, () => write(path.join(inner, 'app.js'), 'changed')), true);
  });
  test('an edit in a project that the repository around it ignores', () => {
    git(base, 'init', '-q');
    write(path.join(base, '.gitignore'), '*\n');
    const app = path.join(base, 'app');
    write(path.join(app, 'a.js'));
    assert.equal(changes(app, () => write(path.join(app, 'a.js'), 'changed')), true);
  });
  test('an edit of settings and checks that git ignores', () => {
    git(base, 'init', '-q');
    write(path.join(base, '.gitignore'), '.env*\n.youbrokeit\n');
    const app = path.join(base, 'apps', 'web', 'site');
    write(path.join(app, 'a.js'));
    for (const file of ['.env.local', '.youbrokeit/config.json', '.youbrokeit/checks/a.json']) {
      write(path.join(app, file));
      assert.equal(changes(app, () => write(path.join(app, file), 'changed')), true, file);
    }
  });
  for (const kind of ['two repositories', 'no repository']) {
    test(`an edit next to the project, seen from the folder that holds both, with ${kind}`, () => {
      const [web, api] = [path.join(base, 'web'), path.join(base, 'api')];
      for (const part of [web, api]) {
        write(path.join(part, 'a.js'));
        if (kind === 'two repositories') git(part, 'init', '-q');
      }
      const before = readTree(web, [base]).hash;
      assert.equal(readTree(web, [base]).hash, before);
      write(path.join(api, 'a.js'), 'changed');
      assert.notEqual(readTree(web, [base]).hash, before);
      // A folder full of projects is not one app.
      for (let index = 0; index < 9; index += 1) mkdirSync(path.join(base, `project-${index}`));
      const alone = readTree(web, [base]).hash;
      write(path.join(api, 'a.js'), 'changed again');
      assert.equal(readTree(web, [base]).hash, alone);
    });
  }
  test('an edit behind a linked folder', () => {
    write(path.join(base, 'shared', 'a.js'));
    const app = path.join(base, 'app');
    write(path.join(app, 'b.js'));
    symlinkSync(path.join(base, 'shared'), path.join(app, 'shared'));
    symlinkSync(app, path.join(app, 'circle'));
    assert.equal(changes(app, () => write(path.join(base, 'shared', 'a.js'), 'changed')), true);
  });
  test('a deleted or moved file, and it is as recent as any other edit', () => {
    for (const file of ['a.js', 'b.js', 'old/c.js']) {
      write(path.join(base, file));
      utimesSync(path.join(base, file), 1, 1);
    }
    for (const act of [() => rmSync(path.join(base, 'a.js')), () => rmSync(path.join(base, 'old'), { recursive: true })]) {
      utimesSync(base, 1, 1);
      assert.equal(changes(base, act), true);
      assert.ok(Date.now() - readTree(base).newestMs < 2000);
      assert.ok(statSync(base).mtimeMs > 1000);
    }
  });
  test('an edit next to a folder that may not be read', () => {
    write(path.join(base, 'data', 'x'));
    chmodSync(path.join(base, 'data'), 0);
    write(path.join(base, 'a.js'));
    assert.equal(changes(base, () => write(path.join(base, 'a.js'), 'changed')), true);
    chmodSync(path.join(base, 'data'), 0o700);
  });
});

describe('at the end of a turn', () => {
  let words = 'Welcome';
  let server: Awaited<ReturnType<typeof serve>>;
  let app: string;
  const run = (args: string[], cwd: string, input = ''): Promise<string> =>
    new Promise((resolve) => {
      execFile('node', [cli, ...args], { cwd }, (_error, out) => resolve(out)).stdin!.end(input);
    });
  const hook = async (event: string, { cwd = app, session = 's1', agent = 'claude', ...rest } = {}) =>
    run(['hook', event, agent], cwd, JSON.stringify({ session_id: session, cwd, ...rest }));
  const start = async (port = 0) => {
    server = await serve(({ html }) => html(words), '127.0.0.1', port);
  };
  const protect = (root: string) => {
    for (const { check } of loadChecks(root)) approve(root, check!, loadConfig(root));
  };

  before(() => start());
  after(async () => {
    await run(['stop'], home);
    await server.stop();
    rmSync(home, { recursive: true, force: true });
  });
  beforeEach(() => {
    words = 'Welcome';
    app = makeProject(server.url, { welcome: { steps: [{ open: '/' }, { see: 'Welcome' }] } });
    protect(app);
  });
  afterEach(() => rmSync(app, { recursive: true, force: true }));
  const breakIt = (root = app) => {
    words = 'Oops';
    write(path.join(root, 'app.js'), String(Math.random()));
  };

  test('an interrupted turn is checked in the next session too', async () => {
    await hook('prompt');
    breakIt();
    await hook('prompt', { session: 's2' });
    assert.match(await hook('stop', { session: 's2' }), /no longer works/);
  });

  test('a change made while the app was not running is checked once it runs, without repeating itself meanwhile', async () => {
    await hook('prompt');
    breakIt();
    await server.stop();
    assert.match(await hook('stop'), /"block".*not answering/s);
    assert.match(await hook('stop'), /systemMessage.*Not checked/s);
    await hook('prompt');
    assert.equal(await hook('stop'), '');
    await start(server.port);
    await hook('prompt');
    assert.match(await hook('stop'), /no longer works/);
  });

  test('an agent opened in the folder next to the app', async () => {
    const top = realpathSync(mkdtempSync(path.join(tmpdir(), 'youbrokeit-top-')));
    git(top, 'init', '-q');
    mkdirSync(path.join(top, 'api'));
    execFileSync('cp', ['-r', app, path.join(top, 'web')]);
    const web = findRoot(path.join(top, 'web'))!;
    protect(web);
    const cwd = path.join(top, 'api');
    await hook('prompt', { cwd });
    breakIt(cwd);
    assert.match(await hook('stop', { cwd }), /no longer works/);
    rmSync(top, { recursive: true, force: true });
  });

  test('agents without messages of ours hear the same thing only once in a turn', async () => {
    write(path.join(app, '.youbrokeit/checks/new.json'), JSON.stringify({ must: 'New', steps: [{ open: '/' }, { see: 'Welcome' }] }));
    await hook('prompt', { agent: 'cursor' });
    write(path.join(app, 'data.json'), '1');
    assert.match(await hook('stop', { agent: 'cursor' }), /Needs your approval/);
    write(path.join(app, 'data.json'), '22');
    assert.equal(await hook('stop', { agent: 'cursor' }), '');
  });

  test('mentions an error that is new, once, although the checks pass', async () => {
    await hook('prompt');
    write(path.join(app, 'app.js'), '1');
    assert.match(await hook('stop'), /1 check passed \([\d.]+s\)"/);
    words = 'Welcome<script>null.price</script>';
    write(path.join(app, 'app.js'), '22');
    assert.match(await hook('stop'), /1 check passed.*New since the last check.*price/s);
    write(path.join(app, 'app.js'), '333');
    assert.doesNotMatch(await hook('stop'), /New since/);
  });
});
