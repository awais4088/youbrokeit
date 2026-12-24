import { createServer, type IncomingMessage } from 'node:http';

/** A tiny shop to test against. Tests break it on purpose through `faults`. */
export type Faults = Partial<{
  addDoesNothing: boolean;
  loginBroken: boolean;
  tooManyRequests: boolean;
  serverError: boolean;
  /** The first sign-in stops working right after it was made. */
  sessionExpiresOnce: boolean;
  /** Adding an item is answered only after this long. */
  slowAddMs: number;
  /** The next this many requests get a 502, as while a server restarts behind a proxy. */
  restarting: number;
  /** The next list page shows its content only after this long. */
  slowPageMs: number;
}>;

async function readBody(request: IncomingMessage): Promise<URLSearchParams> {
  let body = '';
  for await (const chunk of request) body += chunk;
  return new URLSearchParams(body);
}

export async function startShop() {
  const faults: Faults = {};
  const items: string[] = [];
  let logins = 0;
  let session = 0;
  let firstSessionViews = 0;
  const server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url!, 'http://localhost');
    const html = (body: string, script = '', status = 200) => {
      response.writeHead(status, { 'content-type': 'text/html' });
      response.end(`<!doctype html><title>Shop</title><body>${body}<script>${script}</script></body>`);
    };
    const redirect = (to: string, headers = {}) => response.writeHead(303, { location: to, ...headers }).end();

    if (faults.restarting) {
      faults.restarting -= 1;
      return html('Bad gateway', '', 502);
    }
    if (pathname === '/login' && request.method === 'POST') {
      const form = await readBody(request);
      logins += 1;
      if (faults.tooManyRequests) return html('Slow down', '', 429);
      if (faults.loginBroken || form.get('password') !== 'secret-pass') return redirect('/login');
      session += 1;
      return redirect('/', { 'set-cookie': `user=ada${session}; Path=/` });
    }
    if (pathname === '/login') {
      return html(`<h1>Sign in</h1><form method=post><label>Email <input name=email></label>
        <label>Password <input type=password name=password></label><button>Sign in</button></form>`);
    }
    if (!request.headers.cookie?.includes('user=ada')) return redirect('/login');
    // The first session works only for the sign-in itself.
    if (faults.sessionExpiresOnce && request.headers.cookie.includes('user=ada1') && (firstSessionViews += 1) > 1) {
      return redirect('/login');
    }
    if (pathname === '/items' && request.method === 'POST') {
      if (faults.serverError) return html('Oops', '', 500);
      const form = await readBody(request);
      if (faults.slowAddMs) await new Promise((resolve) => setTimeout(resolve, faults.slowAddMs));
      if (!faults.addDoesNothing) items.push(form.get('item') ?? '');
      return redirect('/');
    }
    if (pathname === '/slow') {
      const wait = faults.slowPageMs ?? 0;
      faults.slowPageMs = 0;
      return html('<h1 hidden>Ready</h1>', `setTimeout(() => { document.querySelector('h1').hidden = false }, ${wait})`);
    }
    return html(`<h1>Your list</h1><form method=post action=/items><label>Item <input name=item></label>
      <label>Size <select name=size><option>Small</option><option>Large</option></select></label>
      <button>Add</button></form><ul>${items.map((item) => `<li>${item}</li>`).join('')}</ul>
      <button onclick="if (confirm('Sure?')) document.querySelector('ul').remove()">Clear</button>
      <button>Twin</button><button>Twin</button>`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    faults,
    logins: () => logins,
    items,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
