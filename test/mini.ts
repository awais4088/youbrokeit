import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Browser } from 'playwright-core';
import { initProject, writeJson } from '../src/project.ts';
import { runProject, type RunOptions } from '../src/runner.ts';
import type { CheckResult } from '../src/types.ts';

/** A one-page app per test, small enough to read next to the check that uses it. */
export type Call = {
  path: string;
  method: string;
  form: URLSearchParams;
  request: IncomingMessage;
  response: ServerResponse;
  html: (body: string, status?: number) => void;
  goTo: (path: string) => void;
};
export type App = (call: Call) => unknown;

export const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function serve(app: App, host = '127.0.0.1', port = 0) {
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    await app({
      path: request.url!.split('?')[0]!,
      method: request.method!,
      form: new URLSearchParams(body),
      request,
      response,
      html: (content, status = 200) => {
        response.writeHead(status, { 'content-type': 'text/html' });
        response.end(`<!doctype html><meta charset=utf-8><title>App</title><body>${content}</body>`);
      },
      goTo: (to) => response.writeHead(303, { location: to }).end(),
    });
  });
  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const address = server.address() as { port: number };
  return {
    url: `http://${host}:${address.port}`,
    port: address.port,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

export type Setup = { steps: unknown[]; loggedOut?: boolean };

export function makeProject(url: string, checks: Record<string, Setup>, config: object = {}): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'youbrokeit-app-')));
  initProject(root, url);
  writeJson(path.join(root, '.youbrokeit', 'config.json'), { url, stepTimeoutMs: 1500, ...config });
  for (const [name, check] of Object.entries(checks)) {
    writeJson(path.join(root, '.youbrokeit', 'checks', `${name}.json`), { must: `It does ${name}`, ...check });
  }
  return root;
}

/** Runs one list of steps against one app. */
export async function runSteps(browser: Browser, app: App, steps: unknown[], options: RunOptions = {}, config = {}): Promise<CheckResult> {
  const server = await serve(app);
  const root = makeProject(server.url, { check: { steps } }, config);
  try {
    const report = await runProject(async () => browser, root, { includeUnapproved: true, withSnapshot: true, ...options });
    return report.results[0]!;
  } finally {
    await server.stop();
    rmSync(root, { recursive: true, force: true });
  }
}
