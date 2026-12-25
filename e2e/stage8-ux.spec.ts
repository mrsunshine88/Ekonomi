import { test, expect } from '@playwright/test';
import { setupIsolatedNetwork } from './isolation';

test.describe('Etapp 8 – UX, Navigering, Kompatibilitet & PWA (SE-057, SE-067, SE-079, SE-080, SE-087, SE-088)', () => {
  test('SE-088: HTML har lang="sv" och tillåter zoom (WCAG 1.4.4)', async ({ page }) => {
    await setupIsolatedNetwork(page, { loginDemoEnabled: true });
    await page.goto('/');

    await expect(page.locator('html')).toHaveAttribute('lang', 'sv');
    const viewport = await page.locator('meta[name="viewport"]').getAttribute('content');
    expect(viewport).not.toContain('user-scalable=no');
    expect(viewport).not.toContain('maximum-scale=1.0');
  });

  test('SE-057: login_demo_enabled=false döljer samtliga demoknappar på inloggningssidan', async ({ page }) => {
    await setupIsolatedNetwork(page, { loginDemoEnabled: false });
    await page.goto('/');

    await expect(page.getByRole('heading', { name: 'Logga in' })).toBeVisible();
    await expect(page.getByRole('button', { name: /Testa demoläge/i })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Testa appen i Demoläge/i })).toHaveCount(0);
  });

  test('SE-067, SE-079 & SE-080: Demo-navigering med Bakåt/Framåt (popstate), dolda Mina sidor och Skapa konto öppnar Registrera-fliken', async ({ page }) => {
    await setupIsolatedNetwork(page, { loginDemoEnabled: true });
    await page.goto('/');

    await page.getByRole('button', { name: /Testa appen i Demoläge/i }).click();
    await expect(page.locator('.demo-banner').getByText('Demoläge aktivt.')).toBeVisible();

    // SE-067: Mina sidor saknas i demoläge
    await expect(page.getByText('Mina sidor')).toHaveCount(0);

    // SE-079: Navigera Startsida -> Gemensam -> Bakåt -> Statistik -> Bakåt -> Framåt (desktop & mobil)
    await page.locator('.start-page').getByRole('heading', { name: 'Gemensam ekonomi' }).click();
    await expect(page).toHaveURL(/\/month$/);

    await page.goBack();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.locator('.start-page')).toBeVisible();

    await page.locator('.start-page').getByRole('heading', { name: 'Statistik' }).click();
    await expect(page).toHaveURL(/\/stats$/);

    await page.goBack();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.locator('.start-page')).toBeVisible();

    await page.goForward();
    await expect(page).toHaveURL(/\/stats$/);

    // SE-080: Klicka "Skapa gratis konto" i DemoBanner -> landar direkt på Registrera-formuläret (inte Login!)
    await page.locator('.demo-banner').getByRole('button', { name: /Skapa gratis konto/i }).click();
    await expect(page.getByRole('heading', { name: /Skapa gratis konto/i })).toBeVisible();
    await expect(page.getByText('Bekräfta lösenord')).toBeVisible();
  });

  test('SE-087: /om är åtkomlig utloggad med fungerande Tillbaka-knapp', async ({ page }) => {
    await setupIsolatedNetwork(page, { loginDemoEnabled: true });
    await page.goto('/om');

    await expect(page.getByText(/Historien om SmartEkonomi/i)).toBeVisible();
    await page.getByRole('button', { name: /Tillbaka/i }).click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole('heading', { name: 'Logga in' })).toBeVisible();
  });
});
