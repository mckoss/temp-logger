import { test, expect } from '@playwright/test';

test('status confirms the live process and renders 30 days of logging counts', async ({ page, request }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'Status', exact: true }).click();
  await expect(page.locator('#process-status')).toHaveText('Logger running');
  await expect(page.locator('#process-id')).toHaveText(/^\d+$/);
  await expect(page.locator('#daily-table tbody tr')).toHaveCount(30);
  const { days } = await (await request.get('/api/activity')).json();
  expect(days).toHaveLength(30);
  expect(days.at(-1).datapoints).toBeGreaterThan(0);
  expect(days.at(-1).samples).toBeGreaterThan(0);
  expect(days[0].datapoints).toBe(0);
  await page.getByRole('link', { name: 'Dashboard', exact: true }).click();
  await expect(page.locator('#temperature-units')).toBeVisible();
});

test('status clearly reports an unreachable logger rather than stale running status', async ({ page }) => {
  await page.route('**/api/status', route => route.abort());
  await page.goto('/status');
  await expect(page.locator('#process-status')).toHaveText('Logger unreachable');
  await expect(page.locator('#status-checked')).toContainText('Cannot confirm');
});

test('status shows remote access and the app is installable from a phone home screen', async ({ page, request }) => {
  const status = await (await request.get('/api/status')).json();
  expect(status.remote).toEqual({ enabled: false, port: null, scope: 'Tailscale only', addresses: [], urls: [], nameUrl: null, error: null });
  await page.goto('/status');
  await expect(page.locator('#process-remote')).toHaveText('Off');
  await page.route('**/api/status', async route => {
    const response = await route.fetch();
    await route.fulfill({ json: { ...(await response.json()), remote: { enabled: true, port: 7777, scope: 'Tailscale only', addresses: ['100.64.0.9'], urls: ['http://100.64.0.9:7777'], nameUrl: 'http://mac-studio:7777', error: null } } });
  });
  await expect(page.locator('#process-remote')).toHaveText('Tailscale only · http://mac-studio:7777 · http://100.64.0.9:7777', { timeout: 15000 });
  await expect(page.locator('#process-remote a').first()).toHaveAttribute('href', 'http://mac-studio:7777');
  const manifest = await request.get('/manifest.webmanifest');
  expect(manifest.ok()).toBe(true);
  const body = await manifest.json();
  expect(body.display).toBe('standalone');
  for (const icon of body.icons) expect((await request.get(icon.src)).ok()).toBe(true);
  await page.goto('/');
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute('href', '/manifest.webmanifest');
  expect((await request.get('/icons/icon-180.png')).headers()['content-type']).toBe('image/png');
});
