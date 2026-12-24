import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, statSync, unlinkSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser } from 'playwright-core';
import { launchBrowser } from './browser.ts';
import { stateHome } from './project.ts';
import { inspectPage, runProject, type RunOptions } from './runner.ts';
import type { Report } from './types.ts';

/*
 * A small background process that keeps one browser open, so a run doesn't pay for starting it.
 * It is reached through a socket only this user can open, and quits after ten quiet minutes.
 */

const IDLE_MS = 10 * 60 * 1000;
const START_WAIT_MS = 8000;
/** How long after its time limit a run may still answer. */
const GRACE_MS = 10_000;
/** For runs started by hand, which have no time limit of their own. */
const LONGEST_RUN_MS = 10 * 60 * 1000;

type Request =
  | { type: 'stop' }
  | { type: 'run'; root: string; options: RunOptions }
  | { type: 'inspect'; root: string; path: string; loggedOut: boolean };
type Reply = { ok: true; value: unknown } | { ok: false; error: string };

const deadlineOf = (request: Request) => (request.type === 'run' ? request.options.deadline : undefined);

function readRequest(text: string): Request | null {
  try {
    const request = JSON.parse(text) as Request | null;
    return request && ['stop', 'run', 'inspect'].includes(request.type) ? request : null;
  } catch {
    return null;
  }
}

const entry = fileURLToPath(import.meta.url);

/** The name includes the program's own version, so an update never talks to an old process. */
function socketPath(): string {
  const id = createHash('sha256').update(`${entry}:${statSync(entry).mtimeMs}:${stateHome()}`).digest('hex').slice(0, 12);
  if (process.platform === 'win32') return `\\\\.\\pipe\\youbrokeit-${id}`;
  mkdirSync(stateHome(), { recursive: true, mode: 0o700 });
  return path.join(stateHome(), `${id}.sock`);
}

function open(): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath());
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

function startInBackground(): void {
  spawn(process.execPath, [...process.execArgv, process.argv[1]!, 'daemon'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

async function ask(request: Request): Promise<unknown> {
  let socket: Socket;
  try {
    socket = await open();
  } catch {
    if (request.type === 'stop') return null;
    startInBackground();
    socket = await openWhenReady();
  }
  return new Promise((resolve, reject) => {
    const deadline = deadlineOf(request);
    const limit = deadline ? deadline + GRACE_MS - Date.now() : 0;
    if (limit > 0) setTimeout(() => socket.destroy(new Error('The checks took too long.')), limit).unref();
    let answer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => (answer += chunk));
    socket.on('error', reject);
    socket.on('close', () => {
      try {
        const reply = JSON.parse(answer) as Reply;
        if (reply.ok) resolve(reply.value);
        else reject(new Error(reply.error));
      } catch {
        reject(new Error('The background browser stopped unexpectedly.'));
      }
    });
    socket.write(`${JSON.stringify(request)}\n`);
  });
}

async function openWhenReady(): Promise<Socket> {
  const deadline = Date.now() + START_WAIT_MS;
  for (;;) {
    try {
      return await open();
    } catch (error) {
      if (Date.now() > deadline) throw new Error(`The background browser did not start: ${(error as Error).message}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

export const requestRun = (root: string, options: RunOptions = {}) => ask({ type: 'run', root, options }) as Promise<Report>;
export const requestInspect = (root: string, pagePath: string, loggedOut: boolean) =>
  ask({ type: 'inspect', root, path: pagePath, loggedOut }) as Promise<string>;
export const requestStop = () => ask({ type: 'stop' });

/** Starts the background process if needed, without waiting for it, so the next run finds a browser ready. */
export async function warmUp(): Promise<void> {
  try {
    (await open()).destroy();
  } catch {
    startInBackground();
  }
}

export async function serve(): Promise<void> {
  let browser: Promise<Browser> | undefined;
  const getBrowser = async (): Promise<Browser> => {
    const current = await browser?.catch(() => undefined);
    if (current?.isConnected()) return current;
    browser = launchBrowser();
    return browser;
  };

  let idle: NodeJS.Timeout;
  const quit = async (): Promise<never> => {
    setTimeout(() => process.exit(0), 3000); // if the browser refuses to close
    const current = await browser?.catch(() => undefined);
    await current?.close().catch(() => undefined);
    server.close();
    process.exit(0);
  };
  const stayAwake = () => {
    clearTimeout(idle);
    idle = setTimeout(() => void quit(), IDLE_MS);
  };

  const handle = async (request: Request): Promise<unknown> => {
    if (request.type === 'run') return runProject(getBrowser, request.root, request.options);
    if (request.type === 'inspect') return inspectPage(await getBrowser(), request.root, request.path, request.loggedOut);
    return null;
  };

  // One run at a time: two at once would slow each other down and cause false timeouts.
  let line: Promise<unknown> = Promise.resolve();
  const server = createServer((socket) => {
    stayAwake();
    let received = '';
    socket.setEncoding('utf8');
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => {
      received += chunk;
      if (!received.endsWith('\n')) return;
      const request = readRequest(received);
      if (!request) return void socket.destroy();
      if (request.type === 'stop') {
        // Not in line behind the others: this must also work while a run hangs.
        socket.end(JSON.stringify({ ok: true, value: null } satisfies Reply));
        return void quit();
      }
      line = line.then(async () => {
        clearTimeout(idle);
        // Whatever hangs here would block every later run too, so then it is better to start afresh.
        const limitMs = (deadlineOf(request) ?? Date.now() + LONGEST_RUN_MS) + GRACE_MS - Date.now();
        const hanging = setTimeout(() => process.exit(1), Math.max(limitMs, GRACE_MS));
        const reply: Reply = await handle(request).then(
          (value) => ({ ok: true, value }) as const,
          (error: Error) => ({ ok: false, error: error.message }) as const,
        );
        clearTimeout(hanging);
        socket.end(JSON.stringify(reply));
        stayAwake();
      });
    });
  });

  server.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EADDRINUSE') throw error;
    // Either another process is already serving, or a crashed one left its socket behind.
    open().then(
      () => process.exit(0),
      () => {
        unlinkSync(socketPath());
        server.listen(socketPath());
      },
    );
  });
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => void quit());
  server.listen(socketPath(), () => {
    stayAwake();
    void getBrowser().catch(() => undefined);
  });
}
