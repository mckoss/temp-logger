// Serves the dashboard to other devices on the Tailscale network.
// Listens only on this Mac's Tailscale addresses, never on the LAN or internet,
// and follows Tailscale as it connects, disconnects, or changes address.
import { createServer } from 'node:http';
import { networkInterfaces, hostname } from 'node:os';

// Tailscale assigns addresses from the carrier-grade NAT block 100.64.0.0/10.
export function isTailscaleAddress(address) {
  const parts = String(address).split('.').map(Number);
  return parts.length === 4 && parts.every(part => Number.isInteger(part) && part >= 0 && part <= 255)
    && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

export function tailscaleAddresses(interfaces = networkInterfaces()) {
  return [...new Set(Object.values(interfaces).flat()
    .filter(entry => entry && entry.family === 'IPv4' && !entry.internal && isTailscaleAddress(entry.address))
    .map(entry => entry.address))].sort();
}

export function createRemoteAccess({ app, port, host = null, intervalMs = 30000, findAddresses = tailscaleAddresses, listen = defaultListen, log = console.log }) {
  const servers = new Map(); // address -> http.Server
  const errors = new Map(); // address -> message
  let timer = null, running = false;
  const enabled = Number.isInteger(port) && port > 0;

  function reconcile() {
    if (!running) return;
    let wanted;
    try { wanted = host ? [host] : findAddresses(); } catch (err) { errors.set('*', err.message); return; }
    errors.delete('*');
    for (const [address, server] of servers) {
      if (wanted.includes(address)) continue;
      servers.delete(address);
      server.close();
      server.closeAllConnections?.();
      log(`[temp-logger] remote  : stopped http://${address}:${port}`);
    }
    for (const address of [...errors.keys()]) if (address !== '*' && !wanted.includes(address)) errors.delete(address);
    for (const address of wanted) {
      if (servers.has(address)) continue;
      const server = listen(app, port, address);
      servers.set(address, server);
      server.once('listening', () => {
        errors.delete(address);
        log(`[temp-logger] remote  : http://${address}:${port}`);
      });
      // A busy port or an address that vanished is retried on the next pass.
      server.once('error', err => {
        if (servers.get(address) === server) servers.delete(address);
        const message = err.code === 'EADDRINUSE' ? `Port ${port} is already in use on ${address}` : err.message;
        if (errors.get(address) !== message) log(`[temp-logger] remote  : ${message}`);
        errors.set(address, message);
      });
    }
  }

  return {
    start() {
      if (!enabled || running) return;
      running = true;
      reconcile();
      timer = setInterval(reconcile, intervalMs);
      timer.unref?.();
    },
    async stop() {
      running = false;
      clearInterval(timer);
      const closing = [...servers.values()].map(server => new Promise(resolve => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }));
      servers.clear();
      await Promise.all(closing);
    },
    reconcile,
    status() {
      const addresses = [...servers.entries()].filter(([, server]) => server.listening).map(([address]) => address).sort();
      const name = hostname().replace(/\.local$/i, '').toLowerCase();
      return {
        enabled, port: enabled ? port : null,
        scope: host ? 'custom address' : 'Tailscale only',
        addresses,
        urls: addresses.map(address => `http://${address}:${port}`),
        nameUrl: addresses.length && !host && name ? `http://${name}:${port}` : null,
        error: [...errors.values()].join('; ') || null,
      };
    },
  };
}

function defaultListen(app, port, address) {
  return createServer(app).listen(port, address);
}
