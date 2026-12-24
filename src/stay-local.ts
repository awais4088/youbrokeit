import type { Browser, BrowserContext, CDPSession, Page } from 'playwright-core';
import { isLocalUrl } from './validate.ts';

/*
 * Checks sign in and create things, so they must never do that on a real site that the app happens to lead to.
 * The browser as a whole is asked to hold back every page address before anything is sent there: links, redirects,
 * forms and new tabs alike. Pages embedded in another page (such as a map) are left alone.
 */

type Guard = { session: CDPSession; abandon: Map<string, (reason: string) => void> };
const guards = new WeakMap<Browser, Promise<Guard>>();

const leadsAway = (url: string) => /^https?:/.test(url) && !isLocalUrl(url);

async function startGuard(browser: Browser): Promise<Guard> {
  const session = await browser.newBrowserCDPSession();
  const abandon: Guard['abandon'] = new Map();
  session.on('Fetch.requestPaused', async ({ requestId, frameId, request }) => {
    try {
      if (leadsAway(request.url)) {
        const { targetInfo } = await session.send('Target.getTargetInfo', { targetId: frameId }).catch(() => ({ targetInfo: null }));
        if (targetInfo?.type === 'page') {
          await session.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
          const host = new URL(request.url).host;
          abandon.get(targetInfo.browserContextId ?? '')?.(`The app led to ${host}, which is not on this computer, so the check was stopped there.`);
          return;
        }
      }
      await session.send('Fetch.continueRequest', { requestId });
    } catch {
      // The page was closed meanwhile.
    }
  });
  await session.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] });
  return { session, abandon };
}

/** Calls `abandon` instead of letting any page of this window leave this computer. */
export async function stayLocal(browser: Browser, context: BrowserContext, page: Page, abandon: (reason: string) => void): Promise<void> {
  let guard = guards.get(browser);
  if (!guard) {
    guard = startGuard(browser);
    guards.set(browser, guard);
  }
  const { abandon: abandons } = await guard;
  const own = await context.newCDPSession(page);
  const { targetInfo } = await own.send('Target.getTargetInfo');
  const id = targetInfo.browserContextId!;
  abandons.set(id, abandon);
  context.on('close', () => abandons.delete(id));
}
