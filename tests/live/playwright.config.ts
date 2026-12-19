import { defineConfig, devices } from '@playwright/test';

/**
 * Tests against the live Cloud (https://cloud.portable.parts), signed in as the test logins.
 * Run: npm run test:live (desktop Chromium; add --project=mobile-chromium for the phone).
 * The logins' session cookies live outside the repo (tests/live/session.ts); nothing here is served locally.
 */
const chromePath = process.env.PW_CHROME_PATH;
const launchOptions = {
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
  ...(chromePath ? { executablePath: chromePath } : {}),
};

export default defineConfig({
  testDir: '.',
  timeout: 120_000,
  // The tests share the test logins and their sessions' current account: one at a time.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  reporter: [['list']],
  use: { baseURL: 'https://cloud.portable.parts', trace: 'retain-on-failure' },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], launchOptions } },
    { name: 'mobile-chromium', use: { ...devices['Pixel 7'], launchOptions } },
  ],
});
