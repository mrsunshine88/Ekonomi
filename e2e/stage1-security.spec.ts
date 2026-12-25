import { test, expect } from '@playwright/test';
import { getSupabaseStorageKey, setupIsolatedNetwork } from './isolation';

const STORAGE_KEY = getSupabaseStorageKey();

function buildFakeSession(userId: string, email: string) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      sub: userId,
      email,
      role: 'authenticated',
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
  ).toString('base64url');
  return {
    access_token: `${header}.${payload}.synthetic`,
    refresh_token: 'synthetic-refresh-token',
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    user: {
      id: userId,
      aud: 'authenticated',
      role: 'authenticated',
      email,
      app_metadata: { provider: 'email', providers: ['email'] },
      user_metadata: {},
      created_at: new Date().toISOString(),
    },
  };
}

test.describe('Etapp 1 – E2E Säkerhets- & Integritetsverifiering (SE-088, SE-068, SE-056, SE-073)', () => {
  test('SE-088: 0 anrop till clarity.ms vid sidladdning och i appen', async ({ page }) => {
    const clarityRequests: string[] = [];
    page.on('request', (req) => {
      if (req.url().toLowerCase().includes('clarity.ms')) {
        clarityRequests.push(req.url());
      }
    });

    await setupIsolatedNetwork(page);
    await page.route('**/rest/v1/global_settings**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
    });

    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Logga in' })).toBeVisible({ timeout: 10000 });
    expect(clarityRequests).toEqual([]);

    const hasClarityFn = await page.evaluate(() => typeof (window as unknown as Record<string, unknown>).clarity);
    expect(hasClarityFn).toBe('undefined');
  });

  test('SE-068: Registrering visar neutralt meddelande utan kontouppräkning', async ({ page }) => {
    await setupIsolatedNetwork(page);
    await page.route('**/rest/v1/global_settings**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
    });

    let callNum = 0;
    await page.route('**/auth/v1/signup**', async (route) => {
      callNum += 1;
      if (callNum === 1) {
        // Befintligt konto (identities: [])
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: '11111111-1111-4111-8111-111111111111',
            email: 'existing@example.test',
            identities: [],
          }),
        });
      } else {
        // Nytt konto (obekräftad, session: null)
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: '22222222-2222-4222-8222-222222222222',
            email: 'newuser@example.test',
            identities: [{ id: 'id-1' }],
          }),
        });
      }
    });

    await page.goto('/');
    await page.getByRole('button', { name: /skapa gratis konto/i }).click();

    await page.locator('input[type="email"]').fill('existing@example.test');
    const pwInputs = page.locator('input[type="password"]');
    await pwInputs.nth(0).fill('Secret123!');
    await pwInputs.nth(1).fill('Secret123!');
    await page.locator('button[type="submit"]').click();

    const alert1 = page.locator('.login-alert.success');
    await expect(alert1).toBeVisible({ timeout: 5000 });
    const msg1 = await alert1.textContent();
    expect(msg1).not.toMatch(/används redan/i);

    await page.locator('input[type="email"]').fill('newuser@example.test');
    await page.locator('button[type="submit"]').click();

    await expect(alert1).toBeVisible({ timeout: 5000 });
    const msg2 = await alert1.textContent();
    expect(msg2).toBe(msg1);
  });

  test('SE-056: TermsModal stängs inte vid DB-500 och låter användaren försöka igen', async ({ page }) => {
    const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const session = buildFakeSession(userId, 'tos-test@example.test');

    await setupIsolatedNetwork(page);
    await page.addInitScript(
      ({ key, value }) => {
        localStorage.setItem(key, value);
      },
      { key: STORAGE_KEY, value: JSON.stringify(session) }
    );

    await page.route('**/rest/v1/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
    });
    await page.route('**/auth/v1/user**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(session.user) });
    });
    await page.route('**/rest/v1/global_settings**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
    });
    await page.route('**/rest/v1/rpc/is_user_admin**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: 'false' });
    });

    let patchAttempt = 0;
    await page.route('**/rest/v1/profiles**', async (route) => {
      if (route.request().method() === 'PATCH') {
        patchAttempt += 1;
        if (patchAttempt === 1) {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ message: 'Simulated DB failure' }),
          });
        } else {
          await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
        }
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          household_id: '11111111-1111-4111-8111-111111111111',
          role: 'owner',
          tos_accepted: false,
          setup_status: 'subscriber',
          chat_agent: false,
        }),
      });
    });

    await page.goto('/');
    await expect(page.getByText('Välkommen till SmartEkonomi!')).toBeVisible({ timeout: 10000 });

    const checkboxes = page.locator('input[type="checkbox"]');
    await checkboxes.nth(0).check();
    await checkboxes.nth(1).check();

    // Första klicket misslyckas (DB 500) -> felmeddelande syns & modalen stannar öppen
    await page.getByRole('button', { name: /jag godkänner/i }).click();
    await expect(page.getByRole('alert')).toBeVisible({ timeout: 5000 });
    await expect(page.getByText('Välkommen till SmartEkonomi!')).toBeVisible();

    // Andra klicket (retry) lyckas -> modalen stängs
    await page.getByRole('button', { name: /jag godkänner/i }).click();
    await expect(page.getByText('Välkommen till SmartEkonomi!')).toBeHidden({ timeout: 5000 });
  });
});
