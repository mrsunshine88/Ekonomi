import type { Page } from '@playwright/test';

export const E2E_SUPABASE_URL =
  process.env.VITE_SUPABASE_URL || 'https://isolated-e2e.supabase.invalid';

/**
 * Härleder exakt samma localStorage/BroadcastChannel-nyckel som @supabase/supabase-js
 * (sb-<first-hostname-label>-auth-token) utan att hårdkoda produktionens projekt-ID.
 */
export function getSupabaseStorageKey(supabaseUrl: string = E2E_SUPABASE_URL): string {
  const hostPrefix = new URL(supabaseUrl).hostname.split('.')[0];
  return `sb-${hostPrefix}-auth-token`;
}

/**
 * Teknisk nätverksisolering för Playwright E2E-tester:
 * Registrerar först en strikt catch-all-blockerare (Playwright evaluerar routes i
 * LIFO-ordning) som avbryter ALLA anrop som inte går till localhost/127.0.0.1.
 * Specifika test-mocks som registreras efteråt (inkl. standard-mocks nedan) vinner
 * över blockeraren, medan oavsedd trafik mot produktion (Supabase, Clarity, Sentry,
 * Stripe, Postmark m.fl.) garanterat blockeras.
 */
export async function setupIsolatedNetwork(
  page: Page,
  options: { loginDemoEnabled?: boolean; paywallActive?: boolean } = {}
) {
  const { loginDemoEnabled = true, paywallActive = false } = options;

  // 1. STRIKT CATCH-ALL: avbryt ALLA externa anrop som inte explicit mockas
  await page.route('**/*', async (route) => {
    const url = route.request().url();
    if (
      url.startsWith('http://localhost:') ||
      url.startsWith('http://127.0.0.1:') ||
      url.startsWith('data:') ||
      url.startsWith('blob:')
    ) {
      await route.continue();
      return;
    }
    await route.abort('blockedbyclient');
  });

  // 2. Standard-mocks för harmlösa publika/analytics-anrop i testmiljön
  await page.route('**/rest/v1/global_settings*', async (route) => {
    const accept = route.request().headers()['accept'] || '';
    const url = route.request().url();
    const isSingle = accept.includes('vnd.pgrst.object+json');
    if (isSingle && url.includes('paywall_active')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ key: 'paywall_active', value: String(paywallActive) }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        { key: 'login_demo_enabled', value: String(loginDemoEnabled) },
        { key: 'paywall_active', value: String(paywallActive) },
      ]),
    });
  });

  await page.route('**/rest/v1/page_visits*', (route) =>
    route.fulfill({ status: 201, contentType: 'application/json', body: '[]' })
  );
  await page.route('**/rest/v1/demo_visits*', (route) =>
    route.fulfill({ status: 201, contentType: 'application/json', body: '[]' })
  );
  await page.route('**/rest/v1/funnel_events*', (route) =>
    route.fulfill({ status: 201, contentType: 'application/json', body: '[]' })
  );
}
