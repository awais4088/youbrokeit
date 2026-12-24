import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { Browser, BrowserType } from 'playwright-core';

/** Installed plugins have no node_modules, so the build puts a copy of Playwright next to the bundle. */
function loadPlaywright(): { chromium: BrowserType } {
  const require = createRequire(import.meta.url);
  const vendored = new URL('./vendor/playwright-core/index.js', import.meta.url);
  return existsSync(vendored) ? require('./vendor/playwright-core/index.js') : require('playwright-core');
}

/** The user's own Chrome, or else a Chromium that Playwright installed earlier. */
export async function launchBrowser({ show = false } = {}): Promise<Browser> {
  const { chromium } = loadPlaywright();
  const options = { headless: !show, slowMo: show ? 600 : 0 };
  try {
    return await chromium.launch({ ...options, channel: 'chrome' });
  } catch (chromeError) {
    try {
      return await chromium.launch(options);
    } catch {
      const reason = (chromeError as Error).message.split('\n')[0];
      // Our own copy installs the exact version it can drive; any other might not start.
      const installer = fileURLToPath(new URL('./vendor/playwright-core/cli.js', import.meta.url));
      throw new Error(`No browser could be started. Install Google Chrome, or run: node "${installer}" install chromium (${reason})`);
    }
  }
}
