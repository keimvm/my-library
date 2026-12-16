import { test as base, type BrowserContext, type BrowserContextOptions, type Page } from '@playwright/test';
import { loginOwnerContext } from './helpers.js';

export const desktop = { viewport: { width: 1280, height: 820 } };
export const mobile = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };

type OwnerFixtures = {
  ownerPage: Page;
  newOwnerContext: (options?: BrowserContextOptions) => Promise<BrowserContext>;
};

export const test = base.extend<OwnerFixtures>({
  ownerPage: async ({ page }, use) => {
    await loginOwnerContext(page.context());
    await use(page);
  },
  newOwnerContext: async ({ browser }, use) => {
    const contexts: BrowserContext[] = [];
    try {
      await use(async (options) => {
        const context = await browser.newContext(options);
        contexts.push(context);
        await loginOwnerContext(context);
        return context;
      });
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
    }
  },
});
