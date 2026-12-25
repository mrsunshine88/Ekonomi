import { test, expect, type Page } from '@playwright/test';
import { getSupabaseStorageKey, setupIsolatedNetwork } from './isolation';

/**
 * E2E-tester för autentisering
 * Testar inloggning, felhantering, lösenordsåterställning och auth-uppstartsflöden.
 */

const STORAGE_KEY = getSupabaseStorageKey();

interface FakeUser {
  id: string;
  aud: string;
  role: string;
  email: string;
  app_metadata: { provider: string };
  user_metadata: Record<string, unknown>;
  created_at: string;
}

function makeFakeUser(id: string, email: string): FakeUser {
  return {
    id,
    aud: 'authenticated',
    role: 'authenticated',
    email,
    app_metadata: { provider: 'email' },
    user_metadata: {},
    created_at: '2026-01-01T00:00:00.000Z',
  };
}

function makeSession(user: FakeUser, expiresOffsetSec: number, token = 'jwt-token') {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    access_token: token,
    refresh_token: `refresh-${token}`,
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: nowSec + expiresOffsetSec,
    user,
  };
}

async function mockCommonRestRoutes(
  page: Page,
  options: {
    onAccountsRequest?: (url: string, authHeader: string) => void;
  } = {}
) {
  await page.route('**/dev-sw.js*', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/javascript', body: '' });
  });

  await page.route('**/rest/v1/**', async (route) => {
    const url = route.request().url();
    if (url.includes('/rest/v1/profiles') || url.includes('/rest/v1/rpc/is_user_admin')) {
      await route.fallback();
      return;
    }
    if (url.includes('/rest/v1/accounts') && options.onAccountsRequest) {
      options.onAccountsRequest(url, route.request().headers()['authorization'] || '');
    }
    const accept = route.request().headers()['accept'] || '';
    const isSingle = accept.includes('vnd.pgrst.object+json');
    if (url.includes('/rest/v1/households')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          isSingle
            ? { stripe_status: 'active', state_json: null }
            : [{ stripe_status: 'active', state_json: null }]
        ),
      });
      return;
    }
    if (url.includes('/rest/v1/global_settings')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(isSingle ? { value: 'false' } : [{ key: 'paywall_active', value: 'false' }]),
      });
      return;
    }
    if (url.includes('/rest/v1/household_settings')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(isSingle ? { show_summary: true } : [{ show_summary: true }]),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(isSingle ? null : []),
    });
  });

  await page.route('**/auth/v1/logout*', async (route) => {
    await route.fulfill({ status: 204, body: '' });
  });
}

test.describe('Autentisering', () => {
  test('Inloggningssidan visas korrekt', async ({ page }) => {
    await setupIsolatedNetwork(page);
    await page.goto('/');
    // Ska visa login-formuläret
    await expect(page.getByText(/logga in|välkommen|smartekonomi/i).first()).toBeVisible();
    // Ska ha ett e-postfält och ett lösenordsfält
    await expect(page.locator('input[type="email"]')).toBeVisible();
    await expect(page.locator('input[type="password"]')).toBeVisible();
  });

  test('Fel lösenord ger felmeddelande', async ({ page }) => {
    await setupIsolatedNetwork(page);
    await page.route('**/auth/v1/token*', async (route) => {
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid login credentials' }),
      });
    });

    await page.goto('/');
    await page.locator('input[type="email"]').fill('ingen@riktig.epost');
    await page.locator('input[type="password"]').fill('fel_lösenord_123');
    // Hitta och klicka på submit-knappen
    await page.locator('button[type="submit"]').click();
    // Ska visa ett tydligt felmeddelande och inte trigga ErrorBoundary
    await expect(page.getByText('Fel e-postadress eller lösenord.')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('body')).not.toContainText('Något gick fel!');
  });

  test('Lösenordsåterställning visar generiskt meddelande (säkert mönster)', async ({ page }) => {
    await setupIsolatedNetwork(page);
    let recoverEmail: string | null = null;
    await page.route('**/auth/v1/recover*', async (route) => {
      const body = route.request().postDataJSON() as { email?: string } | null;
      recoverEmail = body?.email ?? null;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({}),
      });
    });

    await page.goto('/');
    const forgotLink = page.getByRole('button', { name: /glömt lösenord/i });
    await expect(forgotLink).toBeVisible();
    await forgotLink.click();
    await page.locator('input[type="email"]').fill('test@example.com');
    await page.locator('button[type="submit"]').click();

    await expect.poll(() => recoverEmail, { timeout: 5000 }).toBe('test@example.com');
    await expect(page.getByText(/om e-postadressen finns i systemet/i)).toBeVisible({ timeout: 5000 });
  });

  test('Demo-läge går att starta utan inloggning', async ({ page }) => {
    await setupIsolatedNetwork(page, { loginDemoEnabled: true });
    await page.goto('/');
    const demoButton = page.getByRole('button', { name: /demo|prova/i }).first();
    await expect(demoButton).toBeVisible({ timeout: 5000 });
    await demoButton.click();

    // Verifiera både demo-bannern och att appens demodata/vyer faktiskt laddas utan krasch
    const banner = page.locator('.demo-banner');
    await expect(banner).toBeVisible({ timeout: 5000 });
    await expect(banner.getByText('Demoläge aktivt.')).toBeVisible();
    await expect(banner.getByRole('button', { name: 'Avsluta Demo' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Något gick fel!' })).toHaveCount(0);
  });
});

test.describe('Auth-uppstart och regressionstester', () => {
  test.use({ serviceWorkers: 'block' });

  test.beforeEach(async ({ page }) => {
    await setupIsolatedNetwork(page);
  });

  test('Sidladdning med utgången token fastnar inte i deadlock (Laddar...)', async ({ page }) => {
    const userId = '00000000-0000-4000-8000-000000000001';
    const fakeUser = makeFakeUser(userId, 'deadlock-test@example.com');
    const expiredSession = makeSession(fakeUser, -3600, 'expired-jwt');
    const freshSession = makeSession(fakeUser, 3600, 'fresh-jwt');

    let tokenRefreshCount = 0;
    let profileFetchCount = 0;

    await page.addInitScript(
      ({ key, session }) => {
        window.localStorage.setItem(key, JSON.stringify(session));
      },
      { key: STORAGE_KEY, session: expiredSession }
    );

    await page.route('**/auth/v1/token*', async (route) => {
      tokenRefreshCount += 1;
      await new Promise((r) => setTimeout(r, 300));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(freshSession),
      });
    });

    await page.route('**/rest/v1/profiles*', async (route) => {
      if (route.request().method() === 'GET') {
        profileFetchCount += 1;
        const accept = route.request().headers()['accept'] || '';
        const isSingle = accept.includes('vnd.pgrst.object+json');
        const profileRow = {
          id: userId,
          email: fakeUser.email,
          household_id: 'hh-test-1',
          role: 'owner',
          tos_accepted: true,
          setup_status: 'subscriber',
          chat_agent: false,
          share_private_economy: false,
          person_account_id: null,
        };
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(isSingle ? profileRow : [profileRow]),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });

    await page.route('**/rest/v1/rpc/is_user_admin*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(false) });
    });

    await mockCommonRestRoutes(page);

    await page.goto('/');

    // Token refresh ska ha skett och profilen måste hämtas utan deadlock (innan 10s failsafe)
    await expect.poll(() => tokenRefreshCount, { timeout: 4000 }).toBeGreaterThanOrEqual(1);
    await expect.poll(() => profileFetchCount, { timeout: 4000 }).toBeGreaterThanOrEqual(1);
    await expect(page.getByText('Laddar...', { exact: true })).toBeHidden({ timeout: 4000 });
    await expect(page.getByText('Laddar profil...', { exact: true })).toBeHidden({ timeout: 4000 });
  });

  test('Auth-timeout visar återhämtningsvy och återhämtar sig vid sen INITIAL_SESSION', async ({ page }) => {
    test.setTimeout(25_000);
    const userId = '00000000-0000-4000-8000-000000000002';
    const fakeUser = makeFakeUser(userId, 'timeout-test@example.com');
    const expiredSession = makeSession(fakeUser, -3600, 'expired-timeout-jwt');
    const freshSession = makeSession(fakeUser, 3600, 'late-fresh-jwt');

    let releaseTokenRefresh!: () => void;
    const tokenGate = new Promise<void>((r) => {
      releaseTokenRefresh = r;
    });
    let profileFetchCount = 0;

    await page.addInitScript(
      ({ key, session }) => {
        window.localStorage.setItem(key, JSON.stringify(session));
      },
      { key: STORAGE_KEY, session: expiredSession }
    );

    await page.route('**/auth/v1/token*', async (route) => {
      await tokenGate;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(freshSession),
      });
    });

    await page.route('**/rest/v1/profiles*', async (route) => {
      if (route.request().method() === 'GET') {
        profileFetchCount += 1;
        const accept = route.request().headers()['accept'] || '';
        const isSingle = accept.includes('vnd.pgrst.object+json');
        const profileRow = {
          id: userId,
          email: fakeUser.email,
          household_id: 'hh-timeout-1',
          role: 'owner',
          tos_accepted: true,
          setup_status: 'subscriber',
          chat_agent: false,
          share_private_economy: false,
          person_account_id: null,
        };
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(isSingle ? profileRow : [profileRow]),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });

    await page.route('**/rest/v1/rpc/is_user_admin*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(false) });
    });

    await mockCommonRestRoutes(page);

    await page.goto('/');

    // Efter 10s ska timeout-vyn visas och inga profilanrop får ha startats före INITIAL_SESSION
    await expect(page.getByText('Anslutningen tog för lång tid')).toBeVisible({ timeout: 13_000 });
    expect(profileFetchCount).toBe(0);

    // Släpp igenom det sena refresh-svaret -> INITIAL_SESSION anländer -> appen återhämtar sig automatiskt
    releaseTokenRefresh();
    await expect.poll(() => profileFetchCount, { timeout: 5000 }).toBeGreaterThanOrEqual(1);
    await expect(page.getByText('Anslutningen tog för lång tid')).toBeHidden({ timeout: 5000 });
    await expect(page.getByText('Laddar...', { exact: true })).toBeHidden({ timeout: 5000 });
  });

  test('Auth-timeout visar återhämtningsvy och blockerar initCloud även när user redan finns i state', async ({ page }) => {
    test.setTimeout(25_000);
    const userId = '00000000-0000-4000-8000-000000000022';
    const fakeUser = makeFakeUser(userId, 'timeout-with-user@example.com');
    const expiredSession = makeSession(fakeUser, -3600, 'expired-with-user-jwt');
    const freshSession = makeSession(fakeUser, 3600, 'fresh-with-user-jwt');

    let releaseTokenRefresh!: () => void;
    const tokenGate = new Promise<void>((r) => {
      releaseTokenRefresh = r;
    });
    let profileFetchCount = 0;
    let accountsFetchCount = 0;

    await page.addInitScript(
      ({ key, session }) => {
        window.localStorage.setItem(key, JSON.stringify(session));
      },
      { key: STORAGE_KEY, session: expiredSession }
    );

    await page.route('**/auth/v1/token*', async (route) => {
      await tokenGate;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(freshSession),
      });
    });

    await page.route('**/rest/v1/profiles*', async (route) => {
      if (route.request().method() === 'GET') {
        profileFetchCount += 1;
        const accept = route.request().headers()['accept'] || '';
        const isSingle = accept.includes('vnd.pgrst.object+json');
        const profileRow = {
          id: userId,
          email: fakeUser.email,
          household_id: 'hh-timeout-user-1',
          role: 'owner',
          tos_accepted: true,
          setup_status: 'subscriber',
          chat_agent: false,
        };
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(isSingle ? profileRow : [profileRow]) });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });

    await page.route('**/rest/v1/rpc/is_user_admin*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(false) });
    });

    await mockCommonRestRoutes(page, {
      onAccountsRequest: () => {
        accountsFetchCount += 1;
      },
    });

    await page.goto('/');
    await expect(page.getByText('Laddar...', { exact: true })).toBeVisible({ timeout: 3000 });

    // Populera user i state via SIGNED_IN-broadcast MEDAN initializePromise fortfarande hänger
    await page.evaluate(
      ({ key, sess }) => {
        const bc = new BroadcastChannel(key);
        bc.postMessage({ event: 'SIGNED_IN', session: sess });
        bc.close();
      },
      { key: STORAGE_KEY, sess: freshSession }
    );

    // Auth-timeout måste visas även när user finns i state, och varken profil eller initCloud får ha körts
    await expect(page.getByText('Anslutningen tog för lång tid')).toBeVisible({ timeout: 13_000 });
    await expect(page.getByRole('button', { name: 'Logga ut' })).toBeVisible();
    expect(profileFetchCount).toBe(0);
    expect(accountsFetchCount).toBe(0);

    // Sen INITIAL_SESSION löser upp authStatus = 'ready' och startar laddning rent
    releaseTokenRefresh();
    await expect.poll(() => profileFetchCount, { timeout: 5000 }).toBeGreaterThanOrEqual(1);
    await expect(page.getByText('Anslutningen tog för lång tid')).toBeHidden({ timeout: 5000 });
  });

  test('Misslyckad profilhämtning visar felvy och manuell retry återställer profil och admin', async ({ page }) => {
    const userId = '00000000-0000-4000-8000-000000000003';
    const fakeUser = makeFakeUser(userId, 'retry-test@example.com');
    const validSession = makeSession(fakeUser, 3600, 'valid-retry-jwt');

    let shouldFail = true;
    let adminChecks = 0;

    await page.addInitScript(
      ({ key, session }) => {
        window.localStorage.setItem(key, JSON.stringify(session));
      },
      { key: STORAGE_KEY, session: validSession }
    );

    await page.route('**/rest/v1/profiles*', async (route) => {
      if (route.request().method() === 'GET') {
        if (shouldFail) {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ message: 'Simulated database error' }),
          });
          return;
        }
        const accept = route.request().headers()['accept'] || '';
        const isSingle = accept.includes('vnd.pgrst.object+json');
        const profileRow = {
          id: userId,
          email: fakeUser.email,
          household_id: 'hh-retry-1',
          role: 'owner',
          tos_accepted: true,
          setup_status: 'subscriber',
          chat_agent: false,
          share_private_economy: false,
          person_account_id: null,
        };
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(isSingle ? profileRow : [profileRow]),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });

    await page.route('**/rest/v1/rpc/is_user_admin*', async (route) => {
      adminChecks += 1;
      if (shouldFail) {
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'Admin RPC error' }) });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(false) });
    });

    await mockCommonRestRoutes(page);

    await page.goto('/');

    await expect(page.getByText('Kunde inte ladda profil')).toBeVisible({ timeout: 6000 });
    const adminChecksBeforeRetry = adminChecks;

    // Låt servern svara igen och klicka "Försök igen"
    shouldFail = false;
    await page.getByRole('button', { name: 'Försök igen' }).click();

    await expect(page.getByText('Kunde inte ladda profil')).toBeHidden({ timeout: 5000 });
    await expect(page.getByText('Laddar profil...', { exact: true })).toBeHidden({ timeout: 5000 });
    // Manuell retry ska även ha kört om admin-initieringen
    await expect.poll(() => adminChecks, { timeout: 3000 }).toBeGreaterThan(adminChecksBeforeRetry);
  });

  test('Utloggning under pågående profilhämtning rensar session och ignorerar sent svar', async ({ page }) => {
    const userId = '00000000-0000-4000-8000-000000000004';
    const fakeUser = makeFakeUser(userId, 'logout-race@example.com');
    const validSession = makeSession(fakeUser, 3600, 'valid-logout-jwt');

    let failMode = true;
    let releaseSlowRetry!: () => void;
    const slowRetryGate = new Promise<void>((r) => {
      releaseSlowRetry = r;
    });

    await page.addInitScript(
      ({ key, session }) => {
        window.localStorage.setItem(key, JSON.stringify(session));
      },
      { key: STORAGE_KEY, session: validSession }
    );

    await page.route('**/rest/v1/profiles*', async (route) => {
      if (route.request().method() === 'GET') {
        if (failMode) {
          await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'Temporary error' }) });
          return;
        }
        await slowRetryGate;
        const accept = route.request().headers()['accept'] || '';
        const isSingle = accept.includes('vnd.pgrst.object+json');
        const profileRow = {
          id: userId,
          email: fakeUser.email,
          household_id: 'hh-logout-1',
          role: 'owner',
          tos_accepted: true,
          setup_status: 'subscriber',
          chat_agent: false,
          share_private_economy: false,
          person_account_id: null,
        };
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(isSingle ? profileRow : [profileRow]),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });

    await page.route('**/rest/v1/rpc/is_user_admin*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(false) });
    });

    await mockCommonRestRoutes(page);

    await page.goto('/');

    // Vänta på felvyn, starta långsam retry och logga sedan ut medan den pågår
    await expect(page.getByText('Kunde inte ladda profil')).toBeVisible({ timeout: 6000 });
    failMode = false;
    await page.getByRole('button', { name: 'Försök igen' }).click();
    await page.getByRole('button', { name: 'Logga ut' }).click();

    await expect(page.locator('input[type="email"]')).toBeVisible({ timeout: 5000 });

    // Släpp igenom det sena profilsvaret -> användaren måste förbli utloggad på LoginScreen
    releaseSlowRetry();
    await page.waitForTimeout(400);
    await expect(page.locator('input[type="email"]')).toBeVisible();
  });

  test('Användarbyte A till B nollställer A:s hushåll och laddar B utan korsläckage', async ({ page }) => {
    const userA = makeFakeUser('00000000-0000-4000-8000-00000000000a', 'user-a@example.com');
    const userB = makeFakeUser('00000000-0000-4000-8000-00000000000b', 'user-b@example.com');
    const sessionA = makeSession(userA, 3600, 'jwt-a');
    const sessionB = makeSession(userB, 3600, 'jwt-b');

    let switchedToB = false;
    let userAAccountRequests = 0;
    const accountsRequestsAfterSwitch: Array<{ url: string; authHeader: string }> = [];
    const crossUserLeaks: Array<{ url: string; authHeader: string }> = [];

    await page.addInitScript(
      ({ key, session }) => {
        window.localStorage.setItem(key, JSON.stringify(session));
      },
      { key: STORAGE_KEY, session: sessionA }
    );

    await page.route('**/rest/v1/profiles*', async (route) => {
      if (route.request().method() === 'GET') {
        const url = route.request().url();
        const isUserB = url.includes(userB.id);
        const accept = route.request().headers()['accept'] || '';
        const isSingle = accept.includes('vnd.pgrst.object+json');
        const profileRow = isUserB
          ? {
              id: userB.id,
              email: userB.email,
              household_id: 'hh-user-b',
              role: 'owner',
              tos_accepted: true,
              setup_status: 'subscriber',
              chat_agent: false,
              share_private_economy: false,
              person_account_id: null,
            }
          : {
              id: userA.id,
              email: userA.email,
              household_id: 'hh-user-a',
              role: 'owner',
              tos_accepted: true,
              setup_status: 'subscriber',
              chat_agent: false,
              share_private_economy: false,
              person_account_id: null,
            };
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(isSingle ? profileRow : [profileRow]),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });

    await page.route('**/rest/v1/rpc/is_user_admin*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(false) });
    });

    await mockCommonRestRoutes(page, {
      onAccountsRequest: (url, authHeader) => {
        if (url.includes('hh-user-a')) {
          userAAccountRequests += 1;
          if (authHeader.includes('jwt-b')) {
            crossUserLeaks.push({ url, authHeader });
          }
        }
        if (switchedToB) {
          accountsRequestsAfterSwitch.push({ url, authHeader });
        }
      },
    });

    await page.goto('/');
    await expect(page.getByText('Laddar...', { exact: true })).toBeHidden({ timeout: 5000 });
    await expect(page.getByText('Laddar profil...', { exact: true })).toBeHidden({ timeout: 5000 });
    // Vänta tills User A:s initiala initCloud (accCheck + huvudfråga) har skickats
    await expect.poll(() => userAAccountRequests, { timeout: 5000 }).toBeGreaterThanOrEqual(2);

    // Simulera direkt användarbyte A -> B via annan flik (BroadcastChannel + localStorage)
    switchedToB = true;
    await page.evaluate(
      ({ key, nextSession }) => {
        window.localStorage.setItem(key, JSON.stringify(nextSession));
        const bc = new BroadcastChannel(key);
        bc.postMessage({ event: 'SIGNED_IN', session: nextSession });
        bc.close();
      },
      { key: STORAGE_KEY, nextSession: sessionB }
    );

    // initCloud ska anropas med B:s household_id och ALDRIG med A:s household_id efter bytet
    await expect
      .poll(() => accountsRequestsAfterSwitch.some((r) => r.url.includes('hh-user-b')), { timeout: 5000 })
      .toBe(true);
    expect(crossUserLeaks).toHaveLength(0);
    expect(accountsRequestsAfterSwitch.some((r) => r.url.includes('hh-user-a'))).toBe(false);
  });

  test('Tokenförnyelse i bakgrunden ger ingen omladdning eller Laddar...-blink', async ({ page }) => {
    const userId = '00000000-0000-4000-8000-000000000005';
    const fakeUser = makeFakeUser(userId, 'refresh-silent@example.com');
    const session1 = makeSession(fakeUser, 3600, 'jwt-1');
    const session2 = makeSession(fakeUser, 7200, 'jwt-2');

    let profileFetchCount = 0;

    await page.addInitScript(
      ({ key, session }) => {
        window.localStorage.setItem(key, JSON.stringify(session));
      },
      { key: STORAGE_KEY, session: session1 }
    );

    await page.route('**/rest/v1/profiles*', async (route) => {
      if (route.request().method() === 'GET') {
        const accept = route.request().headers()['accept'] || '';
        const isSingle = accept.includes('vnd.pgrst.object+json');
        if (isSingle) profileFetchCount += 1;
        const profileRow = {
          id: userId,
          email: fakeUser.email,
          household_id: 'hh-refresh-1',
          role: 'owner',
          tos_accepted: true,
          setup_status: 'subscriber',
          chat_agent: false,
          share_private_economy: false,
          person_account_id: null,
        };
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(isSingle ? profileRow : [profileRow]),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });

    await page.route('**/rest/v1/rpc/is_user_admin*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(false) });
    });

    await mockCommonRestRoutes(page);

    await page.goto('/om');
    await expect(page.getByText('Laddar...', { exact: true })).toBeHidden({ timeout: 5000 });
    await expect(page.getByText('Laddar profil...', { exact: true })).toBeHidden({ timeout: 5000 });

    const countBeforeRefresh = profileFetchCount;
    expect(countBeforeRefresh).toBe(1);

    // Emittera TOKEN_REFRESHED för samma användare
    await page.evaluate(
      ({ key, nextSession }) => {
        window.localStorage.setItem(key, JSON.stringify(nextSession));
        const bc = new BroadcastChannel(key);
        bc.postMessage({ event: 'TOKEN_REFRESHED', session: nextSession });
        bc.close();
      },
      { key: STORAGE_KEY, nextSession: session2 }
    );

    await page.waitForTimeout(400);
    await expect(page.getByText('Laddar...', { exact: true })).toBeHidden();
    expect(profileFetchCount).toBe(countBeforeRefresh);
    expect(page.url()).toContain('/om');
  });

  test('Lösenordsåterställning (PASSWORD_RECOVERY) visar UpdatePassword och döljer bekräftelseruta', async ({ page }) => {
    const userId = '00000000-0000-4000-8000-000000000006';
    const fakeUser = makeFakeUser(userId, 'recovery@example.com');
    const validSession = makeSession(fakeUser, 3600, 'recovery-jwt');

    await page.addInitScript(
      ({ key, session }) => {
        window.localStorage.setItem(key, JSON.stringify(session));
      },
      { key: STORAGE_KEY, session: validSession }
    );

    await page.route('**/rest/v1/profiles*', async (route) => {
      const accept = route.request().headers()['accept'] || '';
      const isSingle = accept.includes('vnd.pgrst.object+json');
      const profileRow = {
        id: userId,
        email: fakeUser.email,
        household_id: 'hh-rec-1',
        role: 'owner',
        tos_accepted: true,
        setup_status: 'subscriber',
        chat_agent: false,
      };
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(isSingle ? profileRow : [profileRow]) });
    });

    await page.route('**/rest/v1/rpc/is_user_admin*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(false) });
    });

    await mockCommonRestRoutes(page);

    await page.goto('/?type=signup');
    await expect(page.getByText('Din e-post är bekräftad!')).toBeVisible({ timeout: 5000 });

    // PASSWORD_RECOVERY måste visa UpdatePassword och rensa isNewlyConfirmed
    await page.evaluate(
      ({ key, sess }) => {
        const bc = new BroadcastChannel(key);
        bc.postMessage({ event: 'PASSWORD_RECOVERY', session: sess });
        bc.close();
      },
      { key: STORAGE_KEY, sess: validSession }
    );

    await expect(page.getByText('Välj nytt lösenord')).toBeVisible({ timeout: 5000 });
    await expect(page.getByText('Din e-post är bekräftad!')).toBeHidden();
  });

  test('E-postbekräftelse (type=signup) visar ConfirmedModal', async ({ page }) => {
    const userId = '00000000-0000-4000-8000-000000000007';
    const fakeUser = makeFakeUser(userId, 'signup-confirm@example.com');
    const validSession = makeSession(fakeUser, 3600, 'signup-jwt');

    await page.addInitScript(
      ({ key, session }) => {
        window.localStorage.setItem(key, JSON.stringify(session));
      },
      { key: STORAGE_KEY, session: validSession }
    );

    await page.route('**/rest/v1/profiles*', async (route) => {
      const accept = route.request().headers()['accept'] || '';
      const isSingle = accept.includes('vnd.pgrst.object+json');
      const profileRow = {
        id: userId,
        email: fakeUser.email,
        household_id: 'hh-signup-1',
        role: 'owner',
        tos_accepted: true,
        setup_status: 'subscriber',
        chat_agent: false,
      };
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(isSingle ? profileRow : [profileRow]) });
    });

    await page.route('**/rest/v1/rpc/is_user_admin*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(false) });
    });

    await mockCommonRestRoutes(page);

    await page.goto('/?type=signup');
    await expect(page.getByText('Din e-post är bekräftad!')).toBeVisible({ timeout: 5000 });
  });

  test('TOS-spärr visas när tos_accepted är false och aldrig felaktigt när tos_accepted är true', async ({ page }) => {
    const userId = '00000000-0000-4000-8000-000000000008';
    const fakeUser = makeFakeUser(userId, 'tos-test@example.com');
    const validSession = makeSession(fakeUser, 3600, 'tos-jwt');

    await page.addInitScript(
      ({ key, session }) => {
        window.localStorage.setItem(key, JSON.stringify(session));
      },
      { key: STORAGE_KEY, session: validSession }
    );

    let tosAccepted = false;
    await page.route('**/rest/v1/profiles*', async (route) => {
      if (route.request().method() === 'GET') {
        await new Promise((r) => setTimeout(r, 250));
        const accept = route.request().headers()['accept'] || '';
        const isSingle = accept.includes('vnd.pgrst.object+json');
        const profileRow = {
          id: userId,
          email: fakeUser.email,
          household_id: 'hh-tos-1',
          role: 'owner',
          tos_accepted: tosAccepted,
          setup_status: 'subscriber',
          chat_agent: false,
        };
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(isSingle ? profileRow : [profileRow]) });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });

    await page.route('**/rest/v1/rpc/is_user_admin*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(false) });
    });

    await mockCommonRestRoutes(page);

    // 1. tos_accepted = false -> TermsModal ska visas
    await page.goto('/');
    await expect(page.getByText('För att fortsätta behöver du läsa och godkänna våra villkor.')).toBeVisible({ timeout: 5000 });

    // 2. tos_accepted = true -> TermsModal ska INTE visas (inte ens vid fördröjd profilhämtning)
    tosAccepted = true;
    await page.reload();
    await expect(page.getByText('Laddar...', { exact: true })).toBeHidden({ timeout: 5000 });
    await expect(page.getByText('Laddar profil...', { exact: true })).toBeHidden({ timeout: 5000 });
    await expect(page.getByText('För att fortsätta behöver du läsa och godkänna våra villkor.')).toBeHidden();
  });
});
