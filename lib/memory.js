// Memory samples are reduced in memory; only interval summaries persist.
import { totalmem, freemem } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
const GB = 1024 ** 3;
const round = value => Math.round(value * 100) / 100;

export const MEMORY_META = {
  mem_used: { unit: 'GB', label: 'Memory used' },
  mem_peak: { unit: 'GB', label: 'Memory peak' },
  swap_used: { unit: 'GB', label: 'Swap used' },
};

// Matches Activity Monitor's "Memory Used": app memory + wired + compressed.
// Cached files and free pages are excluded because macOS reclaims them on demand.
export function parseVmStat(output) {
  const pageSize = Number(output.match(/page size of (\d+) bytes/)?.[1]);
  const pages = name => {
    const match = output.match(new RegExp(`^${name}:\\s+(\\d+)\\.?\\s*$`, 'm'));
    return match ? Number(match[1]) : NaN;
  };
  const anonymous = pages('Anonymous pages'), purgeable = pages('Pages purgeable');
  const wired = pages('Pages wired down'), compressed = pages('Pages occupied by compressor');
  const used = (anonymous - purgeable + wired + compressed) * pageSize;
  if (!Number.isFinite(used) || used < 0) throw new Error('Memory statistics are unavailable');
  return used;
}

export function parseSwapUsage(output) {
  const match = output.match(/used\s*=\s*(\d+(?:\.\d+)?)([KMG])/);
  if (!match) throw new Error('Swap usage is unavailable');
  return Number(match[1]) * { K: 1024, M: 1024 ** 2, G: GB }[match[2]];
}

export async function readMemory() {
  if (process.platform !== 'darwin') return { usedBytes: totalmem() - freemem(), swapBytes: null };
  const options = { timeout: 4000, maxBuffer: 1024 * 1024 };
  const [vm, swap] = await Promise.all([
    execFileAsync('/usr/bin/vm_stat', [], options),
    execFileAsync('/usr/sbin/sysctl', ['-n', 'vm.swapusage'], options).catch(() => null),
  ]);
  let swapBytes = null;
  try { if (swap) swapBytes = parseSwapUsage(swap.stdout); } catch { /* Swap is optional detail. */ }
  return { usedBytes: parseVmStat(vm.stdout), swapBytes };
}

export function createMemoryMonitor({ intervalMs = 5000, demo = false, read = readMemory, totalBytes = totalmem() } = {}) {
  const totalGb = round((demo ? 64 * GB : totalBytes) / GB);
  let timer = null, running = false, pending = null;
  let buckets = {};
  let recentSamples = [];
  let lastSampleAt = null, lastError = null;
  let current = { used: null, swap: null };

  function add(sensor, value) {
    if (!Number.isFinite(value) || value < 0) return;
    const bucket = buckets[sensor] ||= { sum: 0, peak: 0, count: 0 };
    bucket.sum += value;
    bucket.peak = Math.max(bucket.peak, value);
    bucket.count++;
  }

  async function sampleOnce() {
    const live = { used: null, swap: null };
    lastError = null;
    try {
      if (demo) {
        const t = Date.now() / 1000;
        live.used = 26 + 10 * Math.sin(t / 140);
        live.swap = 1.5 + 1.5 * Math.sin(t / 200);
      } else {
        const { usedBytes, swapBytes } = await read();
        if (!Number.isFinite(usedBytes) || usedBytes < 0) throw new Error('Invalid memory reading');
        live.used = usedBytes / GB;
        if (Number.isFinite(swapBytes) && swapBytes >= 0) live.swap = swapBytes / GB;
      }
      add('mem', live.used);
      add('swap', live.swap);
    } catch (err) { lastError = `Memory: ${err.message}`; }
    current = live;
    lastSampleAt = Date.now();
    recentSamples.push({ ts: lastSampleAt, ...live });
    recentSamples = recentSamples.filter(row => row.ts >= lastSampleAt - 3600000).slice(-3600);
  }

  // Reuse the active read when a storage tick and memory tick coincide.
  function sample() {
    if (!pending) pending = sampleOnce().finally(() => { pending = null; });
    return pending;
  }
  function schedule(delay = intervalMs) {
    timer = setTimeout(async () => {
      const started = Date.now();
      await sample();
      if (running) schedule(Math.max(0, intervalMs - (Date.now() - started)));
    }, delay);
  }

  return {
    sample,
    start() {
      if (running) return;
      running = true;
      schedule(0);
    },
    async stop() {
      running = false;
      clearTimeout(timer);
      await pending;
    },
    async flush() {
      await pending;
      // Timers can drift past a short storage interval; never save an interval without memory.
      if (!buckets.mem) await sample();
      const readings = {};
      if (buckets.mem) {
        readings.mem_used = round(buckets.mem.sum / buckets.mem.count);
        readings.mem_peak = round(buckets.mem.peak);
      }
      if (buckets.swap) readings.swap_used = round(buckets.swap.sum / buckets.swap.count);
      buckets = {};
      return { readings, meta: MEMORY_META };
    },
    recent() { return recentSamples.map(row => ({ ...row })); },
    status() {
      return { intervalMs, totalGb, lastSampleAt, lastError, current: { ...current } };
    },
  };
}
