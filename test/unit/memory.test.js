import { it } from 'node:test';
import assert from 'node:assert/strict';
import { parseVmStat, parseSwapUsage, createMemoryMonitor } from '../../lib/memory.js';
const GB = 1024 ** 3;

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                 12343964.
Pages active:                                1106479.
Pages inactive:                              1100000.
Pages speculative:                             20000.
Pages wired down:                             200000.
Pages purgeable:                               50000.
"Translation faults":                     1234567890.
Anonymous pages:                              850000.
Pages stored in compressor:                  4000000.
Pages occupied by compressor:                1000000.
File-backed pages:                           1300000.
`;

it('computes used memory as app + wired + compressed pages, excluding cache and free pages', () => {
  assert.equal(parseVmStat(VM_STAT), (850000 - 50000 + 200000 + 1000000) * 16384);
  assert.throws(() => parseVmStat('Pages free: 12.'), /unavailable/);
  assert.throws(() => parseVmStat(VM_STAT.replace(/^Anonymous pages.*\n/m, '')), /unavailable/);
});

it('parses swap usage in megabytes or gigabytes', () => {
  assert.equal(parseSwapUsage('total = 21504.00M  used = 19830.00M  free = 1674.00M  (encrypted)'), 19830 * 1024 ** 2);
  assert.equal(parseSwapUsage('total = 2.00G  used = 0.50G  free = 1.50G'), 0.5 * GB);
  assert.equal(parseSwapUsage('total = 0.00M  used = 0.00M  free = 0.00M'), 0);
  assert.throws(() => parseSwapUsage('vm.swapusage: unknown'), /unavailable/);
});

it('reduces samples into an interval average and peak in gigabytes without retaining old windows', async () => {
  const samples = [{ usedBytes: 40 * GB, swapBytes: 2 * GB }, { usedBytes: 100 * GB, swapBytes: 4 * GB }];
  const monitor = createMemoryMonitor({ read: async () => samples.shift(), totalBytes: 256 * GB });
  await monitor.sample();
  await monitor.sample();
  const summary = await monitor.flush();
  assert.deepEqual(summary.readings, { mem_used: 70, mem_peak: 100, swap_used: 3 });
  assert.deepEqual(summary.meta.mem_used, { unit: 'GB', label: 'Memory used' });
  assert.equal(monitor.status().totalGb, 256);
  assert.deepEqual(monitor.status().current, { used: 100, swap: 4 });
  assert.deepEqual(monitor.recent().map(({ used, swap }) => [used, swap]), [[40, 2], [100, 4]]);
});

it('keeps memory when swap is unavailable and reports failed reads without inventing values', async () => {
  const reads = [async () => ({ usedBytes: 8 * GB, swapBytes: null }), async () => { throw new Error('vm_stat missing'); }];
  const monitor = createMemoryMonitor({ read: () => reads.shift()(), totalBytes: 16 * GB });
  await monitor.sample();
  assert.equal(monitor.status().lastError, null);
  await monitor.sample();
  assert.match(monitor.status().lastError, /Memory: vm_stat missing/);
  assert.deepEqual(monitor.status().current, { used: null, swap: null });
  assert.deepEqual((await monitor.flush()).readings, { mem_used: 8, mem_peak: 8 });
  assert.deepEqual(monitor.recent().map(row => row.used), [8, null]);
});

it('samples on demand so a storage interval with no timer sample still records memory', async () => {
  let calls = 0;
  const monitor = createMemoryMonitor({ read: async () => ({ usedBytes: ++calls * 10 * GB, swapBytes: 0 }), totalBytes: 64 * GB });
  assert.deepEqual((await monitor.flush()).readings, { mem_used: 10, mem_peak: 10, swap_used: 0 });
  assert.deepEqual((await monitor.flush()).readings, { mem_used: 20, mem_peak: 20, swap_used: 0 });
  assert.equal(calls, 2);
});

it('serializes pending samples and drains them before stopping', async () => {
  let resolve, calls = 0;
  const gate = new Promise(done => { resolve = done; });
  const monitor = createMemoryMonitor({ read: () => { calls++; return gate; }, totalBytes: 16 * GB });
  const first = monitor.sample();
  assert.equal(first, monitor.sample());
  let stopped = false;
  const stop = monitor.stop().then(() => { stopped = true; });
  await Promise.resolve();
  assert.equal(stopped, false);
  resolve({ usedBytes: 4 * GB, swapBytes: 0 });
  await stop;
  assert.equal(calls, 1);
  assert.deepEqual((await monitor.flush()).readings, { mem_used: 4, mem_peak: 4, swap_used: 0 });
});
