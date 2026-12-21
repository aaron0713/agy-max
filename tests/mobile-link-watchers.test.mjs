import test from 'node:test';
import assert from 'node:assert/strict';
import { createLinkTransport, wrapConnection } from '../lib/mobile-link/transport.mjs';

test('relay and address watchers distinguish a successful event, an error and an empty list', async context => {
  const relay = 'https://relay.example.com:53340/';
  const address = { directAddresses: () => [], relayUrl: () => relay };
  let notifyRelay, notifyAddress;
  const endpoint = {
    id: () => null,
    addr: () => address,
    online: async () => {},
    acceptNext: async () => null,
    watchHomeRelay(callback) { notifyRelay = callback; },
    watchAddr(callback) { notifyAddress = callback; }
  };
  const transport = createLinkTransport({
    relayMode: 'custom', relays: [relay], secretKey: new Uint8Array(32),
    endpointFactory: async () => endpoint, discoverable: false, advertiser: { stop() {}, update() {} }
  });
  context.after(() => transport.stop());
  assert.equal((await transport.start()).status, 'online');
  notifyRelay(null, [relay]);
  assert.deepEqual(transport.getInfo().homeRelays, [relay]);
  notifyRelay(new Error('temporary'), []);
  notifyRelay(null, null);
  notifyRelay(new Error('temporary'));
  assert.equal(transport.getInfo().status, 'online');
  notifyRelay(null, []);
  assert.equal(transport.getInfo().status, 'degraded');
  notifyAddress(new Error('temporary'), address);
  assert.equal(transport.getInfo().status, 'degraded');
  notifyAddress(null, address);
  assert.equal(transport.getInfo().status, 'online');
  notifyRelay([]);
  notifyAddress(address);
  assert.equal(transport.getInfo().status, 'online');
  notifyRelay([]);
  notifyRelay([relay]);
  assert.equal(transport.getInfo().status, 'online');
  await transport.stop();
  notifyRelay(null, [relay]);
  assert.equal(transport.getInfo().status, 'off');
});

test('path watcher preserves the selected path and latency across callback formats and errors', () => {
  let notifyPaths;
  const connection = wrapConnection({
    remoteId: () => ({ toBytes: () => new Uint8Array(32) }),
    watchPaths(callback) { notifyPaths = callback; },
    acceptBi: async () => null
  });
  const paths = [{ isSelected:true, isRelay:true, rttMs:23, remoteAddr:'https://relay.example.com/' }];
  const events = [];
  connection.onPathChange(info => events.push([info.kind, info.rttMs]));
  notifyPaths(null, paths);
  notifyPaths(new Error('temporary'), []);
  notifyPaths(null, undefined);
  assert.deepEqual(events, [['relay', 23]]);
  notifyPaths([]);
  notifyPaths(paths);
  assert.deepEqual(events.slice(-2), [['none', null], ['relay', 23]]);
  connection.close();
});
