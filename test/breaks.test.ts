/* Apps that are broken while the expected words are on the page. Each must pass when it works, and fail when it doesn't. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { Browser } from 'playwright-core';

const home = mkdtempSync(path.join(tmpdir(), 'youbrokeit-home-'));
process.env.YOUBROKEIT_HOME = home;

const { launchBrowser } = await import('../src/browser.ts');
const { runSteps, wait } = await import('./mini.ts');
type App = import('./mini.ts').App;

let browser: Browser;
before(async () => {
  browser = await launchBrowser();
});
after(async () => {
  await browser.close();
  rmSync(home, { recursive: true, force: true });
});

const TASK = 'Task {{unique}}';
const ADD = [{ open: '/' }, { fill: 'Item', with: TASK }, { click: 'Add' }, { see: TASK }];
const list = (items: string[]) => items.map((item) => `<li>${item}</li>`).join('');

/** Shows a new item at once, and saves it afterwards. */
const showsFirstSavesLater = (broken: boolean): App => {
  const items: string[] = [];
  return ({ path: at, method, form, html }) => {
    if (at === '/save' && method === 'POST') {
      if (broken) return html('', 500);
      items.push(form.get('item')!);
      return html('ok');
    }
    html(`<label>Item <input id=i></label><button onclick="add()">Add</button><ul id=l>${list(items)}</ul>
      <script>function add(){l.append(i.value);fetch('/save',{method:'POST',body:new URLSearchParams({item:i.value})})}</script>`);
  };
};

type Case = { steps: unknown[]; app: (broken: boolean) => App; because: RegExp };
const cases: Record<string, Case> = {
  'an error page that repeats what was typed': {
    steps: ADD,
    because: /error 500/,
    app: (broken) => {
      const items: string[] = [];
      return ({ method, form, html, goTo }) => {
        if (method === 'POST' && broken) return html(`<h1>IntegrityError</h1>item = ${form.get('item')}`, 500);
        if (method === 'POST') return items.push(form.get('item')!), goTo('/');
        html(`<form method=post><label>Item <input name=item></label><button>Add</button></form>${list(items)}`);
      };
    },
  },
  'something shown at once but never saved': { steps: ADD, because: /could not save/, app: showsFirstSavesLater },
  'the same address opened again, with a # in it': {
    steps: [{ open: '/#/tasks' }, ...ADD.slice(1), { open: '/#/tasks' }, { see: TASK }],
    because: /never appeared|could not save/,
    app: showsFirstSavesLater,
  },
  'a page that goes blank just after loading': {
    steps: [{ open: '/' }, { see: 'Your orders' }],
    because: /blank|never appeared/,
    app: (broken) => async ({ path: at, html }) => {
      if (at === '/data') return wait(500).then(() => html(''));
      html(`<div id=root><h1>Your orders</h1></div><script>fetch('/data').then(()=>{if(${broken}){root.innerHTML='';null.x}})</script>`);
    },
  },
  'a delete that ends on an error page': {
    steps: [{ open: '/' }, { see: 'Milk' }, { click: 'Delete' }, { 'not-see': 'Milk' }],
    because: /error 500/,
    app: (broken) => ({ path: at, html }) =>
      at === '/delete' ? html(broken ? 'Internal Server Error' : 'Deleted', broken ? 500 : 200) : html('<p>Milk</p><a href=/delete>Delete</a>'),
  },
  'the right address with an error page': {
    steps: [{ open: '/' }, { click: 'Order' }, { at: '/thanks' }],
    because: /error 500/,
    app: (broken) => ({ path: at, html }) => (at === '/thanks' ? html('Thanks', broken ? 500 : 200) : html('<a href=/thanks>Order</a>')),
  },
  '"Unpaid" instead of "Paid"': {
    steps: [{ open: '/' }, { see: 'Paid' }],
    because: /never appeared/,
    app: (broken) => ({ html }) => html(`<b>${broken ? 'Unpaid' : 'Paid'}</b>`),
  },
  '"$100" instead of "$10"': {
    steps: [{ open: '/' }, { see: 'Total: $10' }],
    because: /never appeared/,
    app: (broken) => ({ html }) => html(`<p>Total: <b>$${broken ? '100' : '10.00'}</b></p>`),
  },
  '"$10.50" instead of "$10"': {
    steps: [{ open: '/' }, { see: '$10' }],
    because: /never appeared/,
    app: (broken) => ({ html }) => html(`<p>$10${broken ? '.50' : '.'}</p>`),
  },
  'a box that should be empty': {
    steps: [{ open: '/' }, { fill: 'Message', with: 'hi' }, { click: 'Send' }, { see: 'Message', value: '' }],
    because: /contains "hi"/,
    app: (broken) => ({ html }) => html(`<label>Message <input id=m></label><button onclick="${broken ? '' : "m.value=''"}">Send</button>`),
  },
  'a box with 10 instead of 1': {
    steps: [{ open: '/' }, { see: 'Amount', value: '1' }],
    because: /contains "10"/,
    app: (broken) => ({ html }) => html(`<label>Amount <input value=${broken ? 10 : 1}></label>`),
  },
  'a question that is no longer asked': {
    steps: [{ open: '/' }, { click: 'Clear', confirm: true }, { see: 'Empty' }],
    because: /no longer asks/,
    app: (broken) => ({ html }) => html(`<p id=p></p><button onclick="if(${broken}||confirm('Sure?'))p.textContent='Empty'">Clear</button>`),
  },
  'see-through text': {
    steps: [{ open: '/' }, { see: 'Price' }],
    because: /never appeared/,
    app: (broken) => ({ html }) => html(`<div style="opacity:${broken ? 0 : 1}"><p>Price</p></div>`),
  },
  'a panel that stays folded': {
    steps: [{ open: '/' }, { click: 'Details' }, { see: 'Ships today' }],
    because: /never appeared/,
    app: (broken) => ({ html }) =>
      html(`<button onclick="${broken ? '' : "d.style.height='auto'"}">Details</button><div id=d style="height:0;overflow:hidden"><p>Ships today</p></div>`),
  },
  'a menu that stays off the screen': {
    steps: [{ open: '/' }, { click: 'Menu' }, { see: 'Sign out' }],
    because: /never appeared/,
    app: (broken) => ({ html }) =>
      html(`<button onclick="${broken ? '' : "m.style.left=0"}">Menu</button><nav id=m style="position:fixed;top:50px;left:-300px;width:200px">Sign out</nav>`),
  },
  'a form that no longer slides to its next part': {
    steps: [{ open: '/' }, { click: 'Continue' }, { fill: 'City', with: 'Nairobi' }, { click: 'Finish' }, { see: 'Welcome' }],
    because: /not visible to a person/,
    app: (broken) => ({ html }) =>
      html(`<div style="width:400px;overflow:hidden"><div id=s style="display:flex;width:800px">
        <div style="width:400px"><button onclick="${broken ? '' : "s.style.transform='translateX(-400px)'"}">Continue</button></div>
        <div style="width:400px"><label>City <input></label><button onclick="p.textContent='Welcome'">Finish</button></div></div></div><p id=p></p>`),
  },
  'a heading that shows while loading, then an error screen': {
    steps: [{ open: '/' }, { see: 'Your orders' }],
    because: /appeared/,
    app: (broken) => async ({ path: at, html }) => {
      if (at === '/api') return wait(200).then(() => html('', broken ? 500 : 200));
      html(`<div id=p><h1>Your orders</h1>Loading</div><script>fetch('/api').then(r=>{if(!r.ok)p.textContent='Something went wrong'})</script>`);
    },
  },
  'a message left only for screen readers': {
    steps: [{ open: '/' }, { click: 'Save' }, { see: 'Settings saved' }],
    because: /never appeared/,
    app: (broken) => ({ html }) =>
      html(`<div style="padding:20px"><button onclick="p.textContent='Settings saved'">Save</button><p id=p ${broken ? 'style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)"' : ''}></p></div>`),
  },
  'an item shown at once and taken back when the server refuses it': {
    steps: [{ open: '/' }, { click: 'Add' }, { see: 'Milk' }],
    because: /disappeared again/,
    app: (broken) => async ({ method, html }) => {
      if (method === 'POST') return wait(100).then(() => html('', broken ? 422 : 200));
      html(`<h1>List</h1><button onclick="p.textContent='Milk';fetch('/',{method:'POST'}).then(r=>{if(!r.ok)p.textContent=''})">Add</button><p id=p></p>`);
    },
  },
  'a page that no longer exists': {
    steps: [{ open: '/products' }, { see: 'Products' }],
    because: /404/,
    app: (broken) => ({ html }) => html('<nav>Products</nav>', broken ? 404 : 200),
  },
  'text that is only still in the form': {
    steps: [{ open: '/' }, { fill: 'Note', with: TASK }, { click: 'Post' }, { see: TASK }],
    because: /never appeared/,
    app: (broken) => ({ form, html }) => {
      const note = form.get('note') ?? '';
      html(`<form method=post><label>Note <textarea name=note>${broken ? note : ''}</textarea></label><button>Post</button></form>${broken ? '' : `<p>${note}</p>`}`);
    },
  },
  'a price that can no longer be seen, next to words that can': {
    steps: [{ open: '/' }, { see: 'Total to pay: $42.00' }],
    because: /never appeared/,
    app: (broken) => ({ html }) => html(`<p>Total to pay: <span style="${broken ? 'display:none' : ''}">$42.00</span></p>`),
  },
  'an amount below zero': {
    steps: [{ open: '/' }, { see: '$15.00' }],
    because: /never appeared/,
    app: (broken) => ({ html }) => html(`<p>Balance: ${broken ? '-' : ''}$15.00</p>`),
  },
  'a delete that did nothing, in a list that loads after the page': {
    steps: [{ open: '/' }, { see: 'My tasks' }, { 'not-see': 'Milk' }],
    because: /still on the page|still loading/,
    app: (broken) => async ({ path: at, html }) => {
      if (at === '/list') return wait(150).then(() => html(broken ? 'Milk' : 'Bread'));
      html(`<h1>My tasks</h1><p id=l></p><script>fetch('/list').then(r=>r.text()).then(t=>{l.textContent=t})</script>`);
    },
  },
  'the same list, loaded slowly in two steps': {
    steps: [{ open: '/' }, { see: 'My tasks' }, { 'not-see': 'Milk' }, { see: 'My tasks' }],
    because: /still on the page/,
    app: (broken) => async ({ path: at, html }) => {
      if (at !== '/') return wait(700).then(() => html(at === '/list' && broken ? 'Milk' : 'Bread'));
      html(`<h1>My tasks</h1><p id=l></p><script>fetch('/me').then(()=>fetch('/list')).then(r=>r.text()).then(t=>{l.textContent=t})</script>`);
    },
  },
  "the dev server's own error screen": {
    steps: [{ open: '/' }, { see: 'Welcome' }],
    because: /dev server shows an error/,
    app: (broken) => ({ html }) => html(`${broken ? '<vite-error-overlay>' : ''}<h1>Welcome</h1>`),
  },
};

describe('notices', { concurrency: 4 }, () => {
  for (const [name, { steps, app, because }] of Object.entries(cases)) {
    test(name, async () => {
      const working = await runSteps(browser, app(false), steps);
      assert.equal(working.status, 'passed', `the working app: ${working.failure?.problem ?? working.note}`);
      const broken = await runSteps(browser, app(true), steps);
      assert.equal(broken.status, 'failed');
      assert.match(broken.failure!.problem, because);
    });
  }
});

test('while writing a check, says so when it would pass whatever the click does', async () => {
  const app: App = ({ html }) => html('<h1>Orders</h1><button onclick="p.textContent=\'Done\'">Go</button><p id=p></p>');
  const weak = await runSteps(browser, app, [{ open: '/' }, { click: 'Go' }, { see: 'Orders' }], { withAdvice: true });
  assert.match(weak.advice ?? 'none', /already true/);
  const good = await runSteps(browser, app, [{ open: '/' }, { click: 'Go' }, { see: 'Done' }], { withAdvice: true });
  assert.equal(good.advice, undefined);
});
