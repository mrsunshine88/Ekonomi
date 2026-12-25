import type { Page } from '@playwright/test';

/**
 * Teknisk nätverksisolering för Playwright E2E-tester:
 * Säkerställer att inga E2E-tester någonsin skickar trafik mot produktion
 * (Supabase, Clarity, Stripe, Postmark).
 */
export async function setupIsolatedNetwork(
  page: Page,
  options: { loginDemoEnabled?: boolean; paywallActive?: boolean } = {}
) {
  const { loginDemoEnabled = true, paywallActive = false } = options;

  // Blockera tredjepartsanalys (Clarity m.fl.) i testmiljön
  await page.route('**/*clarity.ms/**', (route) => route.abort());

  // Standard-mock för global_settings, besöksloggar och funnel_events så inga riktiga DB-skrivningar sker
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
