import { test, expect } from '@playwright/test';

test('live memory gauge shows used and installed memory, and missing data honestly', async ({ page }) => {
  let current = { used: 47.04, swap: 19.36 };
  await page.route('**/api/memory', route => route.fulfill({ json: {
    intervalMs: 5000, totalGb: 256, lastSampleAt: Date.now(), lastError: null, current,
  } }));
  await page.goto('/');
  await expect(page.locator('#mem-live-value')).toHaveText('47.0 GB');
  await expect(page.locator('#mem-live-meter')).toHaveAttribute('max', '256');
  await expect(page.locator('#mem-live-note')).toHaveText('of 256 GB installed · swap 19.4 GB');
  const tops = await page.locator('.workload-gauge').evaluateAll(elements => elements.map(element => element.getBoundingClientRect().top));
  expect(tops).toHaveLength(3);
  expect(new Set(tops).size).toBe(1);
  current = { used: null, swap: null };
  await expect(page.locator('#mem-live-value')).toHaveText('Unavailable', { timeout: 15000 });
  await expect(page.locator('#mem-live-meter')).toBeHidden();
});

test('memory summaries are stored with thermal readings in gigabytes', async ({ request }) => {
  await expect.poll(async () => {
    const { latest } = await (await request.get('/api/current')).json();
    return latest.some(row => row.sensor === 'mem_used');
  }).toBe(true);
  const { latest } = await (await request.get('/api/current')).json();
  const used = latest.find(row => row.sensor === 'mem_used'), peak = latest.find(row => row.sensor === 'mem_peak');
  expect(used.value_c).toBeGreaterThan(0);
  expect(peak.value_c).toBeGreaterThanOrEqual(used.value_c);
  expect(latest.some(row => row.sensor === 'swap_used' && row.ts === used.ts)).toBe(true);
  expect(latest.some(row => row.sensor === 'cpu' && row.ts === used.ts)).toBe(true);
  const { sensors } = await (await request.get('/api/sensors')).json();
  expect(sensors.find(row => row.sensor === 'mem_used')).toEqual({ sensor: 'mem_used', unit: 'GB', label: 'Memory used' });
  const status = await (await request.get('/api/status')).json();
  expect(status.memory.totalGb).toBe(64);
});

test('memory history merges saved averages with live samples and trends on a gigabyte axis', async ({ page }) => {
  const now = Date.now(), ts = now - 600000;
  await page.route('**/api/live', route => route.fulfill({ json: { power: {}, series: {
    mem_used: [{ ts: now - 20000, value_c: 60 }, { ts: now - 10000, value_c: null }, { ts: now - 5000, value_c: 62 }],
    swap_used: [{ ts: now - 20000, value_c: 3 }],
  } } }));
  await page.route('**/api/history?*', route => route.fulfill({ json: { series: {
    mem_used: [{ ts, value_c: 40 }, { ts: ts + 300000, value_c: 48 }], swap_used: [{ ts, value_c: 2 }],
  } } }));
  await page.route('**/api/aggregate?*', route => route.fulfill({ json: { bucket: 'day', series: {
    mem_used: [{ ts: now - 86400000, min: 30, max: 90, avg: 45, n: 288 }],
  } } }));
  await page.goto('/');
  await expect.poll(() => page.evaluate(() => Chart.getChart('history-memory')?.data.datasets[0]?.data.map(p => p.y))).toEqual([40, 48, 60, null, 62]);
  const history = await page.evaluate(() => {
    const chart = Chart.getChart('history-memory');
    return { labels: chart.data.datasets.map(d => d.label), units: chart.data.datasets.map(d => d.unit), min: chart.scales.memory.min, max: chart.scales.memory.max, title: chart.options.scales.memory.title.text };
  });
  expect(history.labels).toEqual(['Memory used', 'Swap used']);
  expect(history.units).toEqual(['GB', 'GB']);
  expect(history.min).toBe(0);
  expect(history.max).toBe(64);
  expect(history.title).toBe('Memory (GB)');
  await expect.poll(() => page.evaluate(() => Chart.getChart('trend-memory')?.data.datasets.filter(d => d.sensor === 'mem_used').map(d => d.data[0]?.y))).toEqual([90, 30, 45]);
  await expect(page.locator('#chips-history-memory .chip')).toHaveText(['Memory used', 'Swap used']);
  await expect(page.locator('#stats-table')).not.toContainText('NaN');
});
