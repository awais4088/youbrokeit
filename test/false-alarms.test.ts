/* Apps that work, in ways that are easy to mistake for broken. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { Browser } from 'playwright-core';

const home = mkdtempSync(path.join(tmpdir(), 'youbrokeit-home-'));
process.env.YOUBROKEIT_HOME = home;

const { launchBrowser } = await import('../src/browser.ts');
const { runProject } = await import('../src/runner.ts');
const { makeProject, runSteps: runQuickly, serve, wait } = await import('./mini.ts');
type App = import('./mini.ts').App;

/** With nearly the time users get, so that a busy computer is not taken for a false alarm. */
const runSteps = (browser: Browser, app: App, steps: unknown[]) => runQuickly(browser, app, steps, {}, { stepTimeoutMs: 4500 });

let browser: Browser;
before(async () => {
  browser = await launchBrowser();
});
after(async () => {
  await browser.close();
  rmSync(home, { recursive: true, force: true });
});

const page = (body: string): App => ({ html }) => html(body);
const typed = `oninput="p.textContent='typed '+value"`;

const cases: Record<string, { steps: unknown[]; app: App }> = {
  'the same link twice': {
    steps: [{ open: '/' }, { click: 'Products' }, { see: 'Our products' }],
    app: ({ path: at, html }) => html(at === '/p' ? 'Our products' : '<nav><a href=/p>Products</a></nav><footer><a href=/p>Products</a></footer>'),
  },
  'a label now marked as required': {
    steps: [{ open: '/' }, { fill: 'Email', with: 'a' }, { see: 'typed a' }],
    app: page(`<label>Email * <input ${typed}></label><p id=p></p>`),
  },
  'an icon button with the same name as the field': {
    steps: [{ open: '/' }, { fill: 'Search', with: 'a' }, { see: 'typed a' }],
    app: page(`<input placeholder=Search ${typed}><button aria-label=Search>?</button><p id=p></p>`),
  },
  'a dropdown drawn by the app': {
    steps: [{ open: '/' }, { select: 'Country', option: 'Peru' }, { see: 'Chosen Peru' }],
    app: page(`<label for=c>Country</label><button id=c role=combobox onclick="l.hidden=false">Kenya</button>
      <div id=l role=listbox hidden><div role=option onclick="p.textContent='Chosen Peru'">Peru</div></div><p id=p></p>`),
  },
  'a restyled checkbox': {
    steps: [{ open: '/' }, { click: 'Dark mode' }, { see: 'Dark' }],
    app: page(`<label><input type=checkbox style="position:absolute;width:1px;height:1px;opacity:0" onchange="p.textContent='Dark'">Dark mode</label><p id=p></p>`),
  },
  'a result in a new tab': {
    steps: [{ open: '/' }, { click: 'Invoice' }, { see: 'Invoice 7' }],
    app: ({ path: at, html }) => html(at === '/i' ? 'Invoice 7' : '<a href=/i target=_blank>Invoice</a>'),
  },
  'a picture that never loads': {
    steps: [{ open: '/' }, { see: 'Welcome' }],
    app: ({ path: at, html }) => (at === '/slow.png' ? undefined : html('<h1>Welcome</h1><img src=/slow.png>')),
  },
  'a stream that stays open': {
    steps: [{ open: '/' }, { see: 'Welcome' }, { open: '/two' }, { see: 'Welcome' }],
    app: ({ path: at, response, html }) => {
      if (at === '/live') return void response.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: x\n\n');
      html(`<h1>Welcome</h1><script>fetch('/live')</script>`);
    },
  },
  'words next to each other without a space': {
    steps: [{ open: '/' }, { see: 'Paid' }, { see: 'Total (incl. tax): $10' }],
    app: page('<span>Invoice</span><span>Paid</span><span>today</span><p>Total (incl. tax): $10. Thanks</p>'),
  },
  'writing without spaces between words': { steps: [{ open: '/' }, { see: '保存' }], app: page('<p>設定を保存しました</p>') },
  'an address with a query and a #': {
    steps: [{ open: '/' }, { click: 'Next' }, { at: '/list?page=2#top' }],
    app: page('<a href="/list?page=2#top">Next</a>'),
  },
  'a harmless mistake in the page': {
    steps: [{ open: '/' }, { see: 'Welcome' }],
    app: page('<h1>Welcome</h1><script>setTimeout(()=>{null.x},20)</script>'),
  },
  'a message that disappears by itself': {
    steps: [{ open: '/' }, { click: 'Save' }, { see: 'Saved' }],
    app: page(`<h1>Profile</h1><button onclick="p.textContent='Saved';setTimeout(()=>p.textContent='',200)">Save</button><p id=p></p>`),
  },
  'a page that is empty until its code has loaded': {
    steps: [{ open: '/' }, { click: 'Next' }, { at: '/next' }],
    app: async ({ path: at, response, html }) => {
      if (at !== '/next.js') return html(`<div id=root><button onclick="history.pushState(0,'','/next');root.innerHTML='';import('/next.js')">Next</button></div>`);
      await wait(1000);
      response.writeHead(200, { 'content-type': 'text/javascript' }).end("root.innerHTML='<h1>Next page</h1>'");
    },
  },
  'an old button that is still fading out': {
    steps: [{ open: '/' }, { click: 'Next' }, { click: 'Next' }, { see: 'Step 3' }],
    app: page(`<div id=a><button onclick="b.hidden=false;setTimeout(()=>a.remove(),300)">Next</button></div>
      <div id=b hidden><button onclick="p.textContent='Step 3'">Next</button></div><p id=p></p>`),
  },
  'pages that follow each other quickly': {
    steps: [{ open: '/' }, { click: 'Go' }, { click: 'Finish' }, { see: 'Done' }],
    app: ({ path: at, html }) => {
      if (at === '/done') return html('Done');
      if (at === '/') return html('<a href=/1>Go</a>');
      const number = Number(at.slice(1));
      html(number < 5 ? `<p>Moving on</p><script>location='/${number + 1}'</script>` : '<a href=/done>Finish</a>');
    },
  },
  'something further down in a fixed area that scrolls': {
    steps: [{ open: '/' }, { see: 'Far below' }, { click: 'Send' }, { see: 'Sent' }],
    app: page(`<div style="position:fixed;inset:0;overflow:auto"><p id=p></p><div style="height:3000px"></div><p>Far below</p><button onclick="p.textContent='Sent'">Send</button></div>`),
  },
  'a menu that sticks out of a box that cuts things off': {
    steps: [{ open: '/' }, { see: 'Sign out' }],
    app: page('<div style="position:relative"><div style="overflow:hidden;height:20px"><nav style="position:absolute;top:60px">Sign out</nav></div></div>'),
  },
  'a dialog on top, inside a box that cuts things off': {
    steps: [{ open: '/' }, { see: 'Really?' }, { click: 'Yes' }, { see: 'Done' }],
    app: page(`<div style="overflow:hidden;height:5px;width:5px;transform:translateX(0)"><dialog id=d><p id=p>Really?</p><button onclick="p.textContent='Done'">Yes</button></dialog></div><script>d.showModal()</script>`),
  },
  'a message, then a next page with a harmless error': {
    steps: [{ open: '/' }, { click: 'Sign in' }, { see: 'Welcome' }],
    app: ({ path: at, html }) =>
      html(at === '/home' ? '<h1>Home</h1><script>console.error("a warning")</script>' : `<button onclick="p.textContent='Welcome';setTimeout(()=>location='/home',60)">Sign in</button><p id=p></p>`),
  },
  'an app inside its own component': {
    steps: [{ open: '/' }, { see: 'Welcome' }],
    app: page(`<my-app></my-app><script>document.querySelector('my-app').attachShadow({mode:'open'}).innerHTML='<h1>Welcome</h1>'</script>`),
  },
  'a full-screen layout': {
    steps: [{ open: '/' }, { see: 'Welcome' }],
    app: page('<style>body{margin:0;overflow:hidden}#root{position:absolute;inset:0}</style><div id=root><h1>Welcome</h1></div>'),
  },
  'a refused save that the app explains': {
    steps: [{ open: '/' }, { click: 'Save' }, { see: 'Name is taken' }],
    app: ({ method, html }) =>
      method === 'POST' ? html('', 409) : html(`<button onclick="fetch('/',{method:'POST'}).then(()=>p.textContent='Name is taken')">Save</button><p id=p></p>`),
  },
};

describe('is fine with', { concurrency: 4 }, () => {
  for (const [name, { steps, app }] of Object.entries(cases)) {
    test(name, async () => {
      const result = await runSteps(browser, app, steps);
      assert.equal(result.status, 'passed', result.failure?.problem ?? result.note);
      assert.equal(result.retried, false, 'passed only on the second try');
    });
  }
});

test('says how to pick one when several things have the same name', async () => {
  const result = await runSteps(browser, page('<button>Delete</button><button>Delete</button>'), [{ open: '/' }, { click: 'Delete' }, { see: 'Deleted' }]);
  assert.match(result.failure!.problem, /more specific/);
});

test('works when the app keeps the login in the tab, and when it allows one session per person', async () => {
  let current = 0;
  const app: App = async ({ path: at, method, request, html }) => {
    if (at === '/login' && method === 'POST') return html(String((current += 1)));
    if (at === '/who') return html(request.headers['x-session'] === String(current) ? 'yes' : 'no');
    if (at === '/login') {
      return html(`<label>Name <input></label><button onclick="fetch('/login',{method:'POST'}).then(r=>r.text()).then(t=>{sessionStorage.s=t.match(/<body>(\\d+)/)[1];location='/'})">Sign in</button>`);
    }
    html(`<p id=p></p><script>fetch('/who',{headers:{'x-session':sessionStorage.s||''}}).then(r=>r.text()).then(t=>{if(t.includes('yes'))p.textContent='Hello Ada';else location='/login'})</script>`);
  };
  const login = [{ open: '/' }, { fill: 'Name', with: 'Ada' }, { click: 'Sign in' }, { see: 'Hello Ada' }];
  const server = await serve(app);
  const home = { steps: [{ open: '/' }, { see: 'Hello Ada' }] };
  const root = makeProject(server.url, { one: home, two: home, signin: { loggedOut: true, steps: login } }, { login });
  const report = await runProject(async () => browser, root, { includeUnapproved: true });
  assert.deepEqual(report.results.map((result) => result.failure?.problem ?? result.status), ['passed', 'passed', 'passed']);
  await server.stop();
  rmSync(root, { recursive: true, force: true });
});

test('a server that restarts during the run is not a broken app', async () => {
  const app = page(`<button onclick="setTimeout(()=>location='/',400)">Go</button><p>Ready</p>`);
  let server = await serve(app);
  const root = makeProject(server.url, { go: { steps: [{ open: '/' }, { click: 'Go' }, { open: '/' }, { see: 'Ready' }, { open: '/' }, { see: 'Ready' }] } });
  const run = runProject(async () => browser, root, { includeUnapproved: true });
  await wait(250);
  await server.stop();
  await wait(2500);
  server = await serve(app, '127.0.0.1', server.port);
  const report = await run;
  assert.equal(report.results[0]!.status, 'passed', report.results[0]!.failure?.problem);
  await server.stop();
  rmSync(root, { recursive: true, force: true });
});
