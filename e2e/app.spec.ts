import { test, expect } from '@playwright/test';
import { setupIsolatedNetwork } from './isolation';

test.describe('SmartEkonomi App E2E', () => {
  test('should load the app and show login page without chunk load errors', async ({ page }) => {
    await setupIsolatedNetwork(page);
    await page.goto('/');

    const errorHeading = page.getByRole('heading', { name: 'Något gick fel!' });
    await expect(errorHeading).toHaveCount(0);

    const loginButton = page.locator('button[type="submit"]');
    await expect(loginButton).toBeVisible();
  });
});
