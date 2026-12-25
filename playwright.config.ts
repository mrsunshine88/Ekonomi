import { defineConfig, devices } from '@playwright/test';

const ISOLATED_SUPABASE_URL =
  process.env.VITE_SUPABASE_URL || 'https://isolated-e2e.supabase.invalid';
const ISOLATED_SUPABASE_ANON_KEY =
  process.env.VITE_SUPABASE_ANON_KEY || 'e2e-isolated-anon-key-not-production';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: [['html', { open: 'never' }]],
  use: {
    baseURL: 'http://localhost:5173',
    trace: 'on-first-retry',
    serviceWorkers: 'block',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'firefox',
      use: { ...devices['Desktop Firefox'] },
    },
    {
      name: 'webkit',
      use: { ...devices['Desktop Safari'] },
    },
    {
      name: 'mobile-chrome',
      use: { ...devices['Pixel 5'] },
    },
  ],
  webServer: {
    command: 'node node_modules/vite/bin/vite.js --port 5173',
    url: 'http://localhost:5173',
    reuseExistingServer: false,
    env: {
      ...process.env,
      VITE_SUPABASE_URL: ISOLATED_SUPABASE_URL,
      VITE_SUPABASE_ANON_KEY: ISOLATED_SUPABASE_ANON_KEY,
    },
  },
});
