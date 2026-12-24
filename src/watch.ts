import type { Page, Request } from 'playwright-core';
import { isLocalUrl } from './validate.ts';

const MAX_NOTED = 3;
const QUIET_MS = 100;
const describe = (request: Request) => `${request.method()} ${new URL(request.url()).pathname}`;
const endpoint = (request: Request) => `${request.method()} ${request.url().split('?')[0]}`;
const isAppRequest = (request: Request) => ['document', 'fetch', 'xhr', 'script'].includes(request.resourceType());

/** Keeps an eye on what a page and its server do behind the scenes while a check runs. */
export class PageWatch {
  /** Mistakes in the page's own code that nothing caught. */
  readonly pageErrors: string[] = [];
  /** Requests the app's server refused or failed. They explain many failures. */
  readonly refused: string[] = [];
  /** Saves that failed after the check first did something. */
  readonly failedSaves: string[] = [];
  /** Requests that failed inside the server. */
  private readonly crashes: string[] = [];
  /** What the server said about the page itself, such as 200 or 500. */
  pageStatus = 0;
  /** The server asked us to slow down. */
  limited = false;
  /** The server was gone for a moment, as while it restarts. */
  outage = false;
  /** The check has done more than open a page. */
  acted = false;
  /** The server said no to something the check did. */
  wasRefused = false;
  /** How many signs of trouble there were, harmless ones included. */
  troubles = 0;
  /** An "are you sure?" that the check answers has not come up. */
  unansweredQuestion = false;
  private readonly unanswered = new Set<Request>();
  /** Requests that stay open for as long as the page does, waiting for news. */
  private readonly endless = new Set<string>();
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
    page.on('console', (message) => (this.troubles += Number(message.type() === 'error')));
    page.on('pageerror', () => (this.troubles += 1));
    page.on('pageerror', (error) => this.note(this.pageErrors, error.message.split('\n')[0]!.slice(0, 300)));
    page.on('request', (request) => {
      if (isAppRequest(request) && !this.endless.has(endpoint(request))) this.unanswered.add(request);
    });
    page.on('requestfinished', (request) => this.unanswered.delete(request));
    page.on('requestfailed', (request) => {
      this.unanswered.delete(request);
      const reason = request.failure()?.errorText ?? '';
      if (isAppRequest(request) && isLocalUrl(request.url()) && /CONNECTION_|EMPTY_RESPONSE/.test(reason)) this.outage = true;
      // Leaving a page aborts its requests, which says nothing about the server.
      if (this.isSave(request) && !/ABORTED/.test(reason)) this.note(this.failedSaves, `no answer to ${describe(request)}`);
    });
    page.on('response', (response) => {
      const request = response.request();
      const status = response.status();
      if (response.headers()['content-type']?.includes('text/event-stream')) this.unanswered.delete(request);
      if (status === 429) this.limited = true;
      if (status >= 502 && status <= 504 && isAppRequest(request) && isLocalUrl(request.url())) this.outage = true;
      if (request.isNavigationRequest() && request.frame() === page.mainFrame() && (status < 300 || status >= 400)) this.pageStatus = status;
      // A missing icon or picture explains nothing.
      if (status < 400 || !isAppRequest(request)) return;
      this.troubles += 1;
      const text = `${status} from ${describe(request)}`;
      this.note(this.refused, text);
      if (this.isSave(request)) this.wasRefused = true;
      if (status < 500 || !isLocalUrl(request.url())) return;
      this.note(this.crashes, text);
      if (this.isSave(request)) this.note(this.failedSaves, text);
    });
  }

  private note(list: string[], text: string): void {
    if (list.length < MAX_NOTED && !list.includes(text)) list.push(text);
  }

  private isSave(request: Request): boolean {
    return this.acted && isAppRequest(request) && !['GET', 'HEAD', 'OPTIONS'].includes(request.method()) && isLocalUrl(request.url());
  }

  expectQuestion(): void {
    this.unansweredQuestion = true;
    this.page.once('dialog', (dialog) => {
      this.unansweredQuestion = false;
      dialog.accept().catch(() => undefined);
    });
  }

  /** Parts of the app's code that are still loading count only if asked: some dev servers send hundreds. */
  isWaiting(alsoForCode = false): boolean {
    return [...this.unanswered].some((request) => alsoForCode || request.resourceType() !== 'script');
  }

  /** Waits until nothing has been asked or loaded for a moment. False if that didn't happen in time. */
  async untilQuiet(limitMs: number): Promise<boolean> {
    const deadline = Date.now() + limitMs;
    let quietSince = Date.now();
    while (Date.now() - quietSince < QUIET_MS) {
      if (Date.now() > deadline) return false;
      await this.page.waitForTimeout(25);
      if (this.isWaiting(true)) quietSince = Date.now();
    }
    return true;
  }

  async untilAnswered(limitMs: number, alsoForCode = false): Promise<void> {
    const deadline = Date.now() + limitMs;
    while (this.isWaiting(alsoForCode) && Date.now() < deadline) await this.page.waitForTimeout(50);
    // Waited for in full once: a page listening for news, not a slow answer. Something being saved always counts.
    if (!this.isWaiting(alsoForCode)) return;
    for (const request of this.unanswered) {
      if (request.method() !== 'GET' || request.resourceType() === 'script') continue;
      this.endless.add(endpoint(request));
      this.unanswered.delete(request);
    }
  }

  allErrors(): string[] {
    return [...this.pageErrors.map((text) => `The page reported: ${text}`), ...this.crashes.map((text) => `The server failed: ${text}`)];
  }
}
