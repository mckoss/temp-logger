import { it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { isTailscaleAddress, tailscaleAddresses, createRemoteAccess } from '../../lib/remote.js';

it('recognizes only Tailscale (100.64.0.0/10) addresses', () => {
  for (const address of ['100.64.0.0', '100.109.140.0', '100.127.255.255']) assert.equal(isTailscaleAddress(address), true, address);
  for (const address of ['100.63.255.255', '100.128.0.1', '192.168.1.20', '10.0.0.5', '127.0.0.1', '0.0.0.0', 'fd7a:115c:a1e0::1', '100.64.0', '']) assert.equal(isTailscaleAddress(address), false, address);
});

it('finds Tailscale IPv4 addresses and ignores LAN, loopback, and IPv6 interfaces', () => {
  assert.deepEqual(tailscaleAddresses({
    lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    en0: [{ address: '192.168.1.20', family: 'IPv4', internal: false }, { address: 'fe80::1', family: 'IPv6', internal: false }],
    utun4: [{ address: '100.109.140.0', family: 'IPv4', internal: false }, { address: 'fd7a:115c:a1e0::1', family: 'IPv6', internal: false }],
    utun5: undefined,
  }), ['100.109.140.0']);
  assert.deepEqual(tailscaleAddresses({ en0: [{ address: '192.168.1.20', family: 'IPv4', internal: false }] }), []);
});

function fakeNetwork() {
  const opened = [], closed = [];
  const listen = (app, port, address) => {
    const server = new EventEmitter();
    Object.assign(server, { address, port, listening: false, close(done) { closed.push(address); server.listening = false; done?.(); } });
    opened.push(server);
    return server;
  };
  return { opened, closed, listen, up(server) { server.listening = true; server.emit('listening'); } };
}

it('listens only on Tailscale addresses and follows them as they appear and disappear', async () => {
  const net = fakeNetwork();
  let addresses = [];
  const remote = createRemoteAccess({ app: {}, port: 7777, findAddresses: () => addresses, listen: net.listen, log() {}, intervalMs: 3600000 });
  remote.start();
  assert.deepEqual(net.opened, []);
  assert.deepEqual(remote.status().urls, []);
  addresses = ['100.109.140.0'];
  remote.reconcile();
  assert.deepEqual(net.opened.map(server => [server.address, server.port]), [['100.109.140.0', 7777]]);
  net.up(net.opened[0]);
  assert.deepEqual(remote.status().urls, ['http://100.109.140.0:7777']);
  assert.equal(remote.status().scope, 'Tailscale only');
  remote.reconcile();
  assert.equal(net.opened.length, 1);
  addresses = [];
  remote.reconcile();
  assert.deepEqual(net.closed, ['100.109.140.0']);
  assert.deepEqual(remote.status().urls, []);
  await remote.stop();
});

it('reports a busy port and retries it on the next pass', async () => {
  const net = fakeNetwork();
  const remote = createRemoteAccess({ app: {}, port: 7777, findAddresses: () => ['100.64.0.9'], listen: net.listen, log() {}, intervalMs: 3600000 });
  remote.start();
  net.opened[0].emit('error', Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' }));
  assert.match(remote.status().error, /Port 7777 is already in use on 100\.64\.0\.9/);
  assert.deepEqual(remote.status().urls, []);
  remote.reconcile();
  assert.equal(net.opened.length, 2);
  net.up(net.opened[1]);
  assert.equal(remote.status().error, null);
  assert.deepEqual(remote.status().addresses, ['100.64.0.9']);
  await remote.stop();
  assert.deepEqual(net.closed, ['100.64.0.9']);
});

it('stays off when the port is 0 and honors an explicit address', async () => {
  const net = fakeNetwork();
  const off = createRemoteAccess({ app: {}, port: 0, findAddresses: () => ['100.64.0.9'], listen: net.listen, log() {} });
  off.start();
  assert.deepEqual(net.opened, []);
  assert.deepEqual(off.status(), { enabled: false, port: null, scope: 'Tailscale only', addresses: [], urls: [], nameUrl: null, error: null });
  const custom = createRemoteAccess({ app: {}, port: 8123, host: '0.0.0.0', findAddresses: () => { throw new Error('unused'); }, listen: net.listen, log() {}, intervalMs: 3600000 });
  custom.start();
  net.up(net.opened[0]);
  assert.deepEqual(custom.status().urls, ['http://0.0.0.0:8123']);
  assert.equal(custom.status().scope, 'custom address');
  assert.equal(custom.status().nameUrl, null);
  await custom.stop();
});
