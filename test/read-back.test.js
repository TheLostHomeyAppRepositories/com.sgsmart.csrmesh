'use strict';

// The read-back after a command to a later device (lib/SGCsrDevice.js): one
// FF04 9 s after the last command. When no FF05 or FF50 from the device is
// heard within 3 s of it being written, a line in the log says so, with the
// link it went on (lib/MeshBridge.js, linkText); one heard, taken by the
// device or not, gives no line. Nothing is sent again for it, and what
// Homey shows is not changed: the level chosen stays until a status comes.
// The window counts from when the write of the FF04's last part began
// (MeshBridge, lastPartAt). A command MeshBridge gave up on ({ failed })
// shows what the device last reported again, with a line; nothing is sent
// again for it either.
// Made-up values: the mesh id, location id and names. Run with:
// node --test test/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const fake = require('./helpers/fake-homey');

fake.install();

const { decryptPayload, deriveNetworkKey } = require('../lib/csrmesh');
const { CsrNetwork, STATUS_LISTEN_MS } = require('../lib/CsrNetwork');
const SGCsrDevice = require('../lib/SGCsrDevice');

const KEY = deriveNetworkKey('test-only-pass');
const LOC = 0x5a3c;
const MESH_ID = 0x0123;
const tick = () => new Promise((resolve) => setImmediate(resolve));
const ext = (dst, opcode, bytes) => Buffer.from([dst & 0xff, dst >> 8, opcode >> 8, opcode & 0xff, ...bytes]);
const plainOf = (packet) => decryptPayload(KEY, packet.subarray(0, 3), packet.subarray(3, 5), packet.subarray(5, packet.length - 9));

function networkApp() {
  const app = {
    logs: [],
    errors: [],
    sent: [],
    seq: 0x800000,
    log(...args) { app.logs.push(args.join(' ')); },
    error(...args) { app.errors.push(args.join(' ')); },
    getNetworkKey: () => KEY,
    nextSeq() { app.seq += 1; return app.seq; },
    bridge: {
      send: async (packet, meta) => { app.sent.push({ plain: plainOf(packet), meta }); return { ok: true }; },
      linkText: () => 'link #4 via @MK1A2B, ready at 8.3 s',
    },
    _devices: () => [],
  };
  app.homey = fake.fakeHomey(app);
  return app;
}

const readBackLines = (app) => app.logs.filter((line) => line.includes('read-back of'));

test('a read-back that hears no FF05 in 3 s: a line with the link it went on; nothing sent again', async () => {
  const app = networkApp();
  const csr = new CsrNetwork(app);
  assert.equal(await csr.requestStatus(MESH_ID, LOC, STATUS_LISTEN_MS, { readBack: true }), true);
  assert.deepEqual(readBackLines(app), [], 'not before the 3 s are over');
  app.homey.runMs(STATUS_LISTEN_MS);
  assert.deepEqual(readBackLines(app), ['[CSR] read-back of 0x0123: no FF05 within 3 s after the write (link #4 via @MK1A2B, ready at 8.3 s)']);
  assert.equal(app.sent.length, 1, 'the FF04 once');
});

test('a read-back that hears the device\'s FF05, taken or not, has no line; nor does an FF04 that is not a read-back', async () => {
  const app = networkApp();
  const csr = new CsrNetwork(app);
  await csr.requestStatus(MESH_ID, LOC, STATUS_LISTEN_MS, { readBack: true });
  csr.handleFrame({ src: MESH_ID, plain: ext(0x8000, 0xff05, [0x5a, 0x3c, 1, 40, 7]) });
  // The device is in Homey, but does not take this one (another location id).
  const other = networkApp();
  const device = { getCsrMeshId: () => MESH_ID, getCsrLocationId: () => 0x1111, applyCsrStatus: () => false };
  other._devices = () => [device];
  const csr2 = new CsrNetwork(other);
  await csr2.requestStatus(MESH_ID, LOC, STATUS_LISTEN_MS, { readBack: true });
  csr2.handleFrame({ src: MESH_ID, plain: ext(0x8000, 0xff05, [0x5a, 0x3c, 1, 40, 7]) });
  await csr.requestStatus(0x0124, LOC);
  app.homey.runMs(STATUS_LISTEN_MS);
  other.homey.runMs(STATUS_LISTEN_MS);
  assert.deepEqual(readBackLines(app), []);
  assert.deepEqual(readBackLines(other), []);
});

test('a read-back that was not written (given up) has no line of its own', async () => {
  const app = networkApp();
  app.bridge.send = async () => ({ failed: true });
  const csr = new CsrNetwork(app);
  assert.equal(await csr.requestStatus(MESH_ID, LOC, STATUS_LISTEN_MS, { readBack: true }), false);
  app.homey.runMs(STATUS_LISTEN_MS);
  assert.deepEqual(readBackLines(app), []);
});

test('the device\'s read-back asks for the line, once, 9 s after the command; with no answer, the level chosen stays and is not taken as unknown', async () => {
  const app = networkApp();
  app.sharedLocation = () => null;
  app.statusUnreadableText = () => null;
  const asked = [];
  app.csr = {
    requestNames: async () => true,
    requestStatus: async (...args) => { asked.push(args); return true; },
    isThermostat: () => false,
  };
  const device = new SGCsrDevice({
    homey: fake.fakeHomey(app),
    store: {
      meshId: MESH_ID, prefix: '@MK', kind: 'dimmable', locationId: LOC,
    },
    settings: { passphrase: 'test-only-pass' },
    data: { id: '@MK1A2B' },
    name: 'push',
  });
  await device.onInit();
  await device.setCapabilityValue('dim', 0.4);
  device._request(40);
  await tick();
  device.homey.runMs(9000);
  await tick();
  assert.deepEqual(asked, [[MESH_ID, LOC, STATUS_LISTEN_MS, { readBack: true }]]);
  assert.equal(app.sent.length, 1, 'one FF03, not sent again');
  device.homey.runMs(STATUS_LISTEN_MS * 10);
  await tick();
  assert.equal(app.sent.length, 1);
  assert.equal(device.getCapabilityValue('dim'), 0.4, 'as chosen');
  assert.equal(device._knownOn, true, 'not taken as unknown');
});

test('a read-back whose FF04 waited to be written: an FF05 heard before it was written does not count, and the line comes', async () => {
  const app = networkApp();
  let release = null;
  app.bridge.send = (packet, meta) => new Promise((resolve) => {
    release = () => {
      app.sent.push({ plain: plainOf(packet), meta });
      resolve({ ok: true });
    };
  });
  const c = { t: 1000000 };
  const csr = new CsrNetwork(app, { now: () => c.t });
  const asking = csr.requestStatus(MESH_ID, LOC, STATUS_LISTEN_MS, { readBack: true });
  await tick();
  // The device's FF05 to something else, heard while the FF04 waits.
  c.t += 2000;
  csr.handleFrame({ src: MESH_ID, plain: ext(0x8000, 0xff05, [0x5a, 0x3c, 1, 40, 7]) });
  c.t += 2000;
  release();
  assert.equal(await asking, true);
  app.homey.runMs(STATUS_LISTEN_MS);
  assert.deepEqual(readBackLines(app), ['[CSR] read-back of 0x0123: no FF05 within 3 s after the write (link #4 via @MK1A2B, ready at 8.3 s)']);
});

// A dimmer in Homey whose commands go through app.bridge (networkApp).
async function dimmer(app) {
  app.sharedLocation = () => null;
  app.statusUnreadableText = () => null;
  app.csr = {
    requestNames: async () => true,
    requestStatus: async () => true,
    isThermostat: () => false,
  };
  const device = new SGCsrDevice({
    homey: fake.fakeHomey(app),
    store: {
      meshId: MESH_ID, prefix: '@MK', kind: 'dimmable', locationId: LOC,
    },
    settings: { passphrase: 'test-only-pass' },
    data: { id: '@MK1A2B' },
    name: 'push',
  });
  await device.onInit();
  return device;
}

const givenUpLines = (device) => device.logs.filter((line) => line.startsWith('command given up'));

test('a command given up: the tile shows again what the device last reported, with a line; nothing is sent again', async () => {
  const app = networkApp();
  const device = await dimmer(app);
  assert.equal(device.applyCsrStatus({
    location: LOC, on: true, level: 70, white: null,
  }, 'FF05'), true);
  let sends = 0;
  app.bridge.send = async () => {
    sends += 1;
    return { failed: true };
  };
  await device.setCapabilityValue('dim', 0.4);
  device._request(40);
  await tick();
  await tick();
  assert.deepEqual(givenUpLines(device), ['command given up; showing the last reported state again']);
  assert.equal(device.getCapabilityValue('onoff'), true);
  assert.equal(device.getCapabilityValue('dim'), 0.7);
  assert.equal(sends, 1, 'not sent again');
  device.homey.runMs(9000);
  await tick();
  assert.equal(sends, 1, 'the read-back goes through the network, not as a command again');
});

test('a command given up after "off": the tile is on again when the device last reported on; one given up after a status of off is off, the dim as it was', async () => {
  const app = networkApp();
  const device = await dimmer(app);
  device.applyCsrStatus({
    location: LOC, on: true, level: 55, white: null,
  }, 'FF05');
  app.bridge.send = async () => ({ failed: true });
  await device.setCapabilityValue('onoff', false);
  device._request(0);
  await tick();
  await tick();
  assert.equal(device.getCapabilityValue('onoff'), true);
  assert.equal(device.getCapabilityValue('dim'), 0.55);

  const off = networkApp();
  const second = await dimmer(off);
  second.applyCsrStatus({
    location: LOC, on: false, level: 0, white: null,
  }, 'FF05');
  await second.setCapabilityValue('dim', 0.3);
  off.bridge.send = async () => ({ failed: true });
  await second.setCapabilityValue('onoff', true);
  second._request(30);
  await tick();
  await tick();
  assert.equal(second.getCapabilityValue('onoff'), false);
  assert.equal(second.getCapabilityValue('dim'), 0.3, 'a status of off has no level to show');
});

test('a command given up with no state reported since the start: a line of its own, and the tile stays as chosen', async () => {
  const app = networkApp();
  const device = await dimmer(app);
  app.bridge.send = async () => ({ failed: true });
  await device.setCapabilityValue('dim', 0.4);
  device._request(40);
  await tick();
  await tick();
  assert.deepEqual(givenUpLines(device), ['command given up; no state reported since the start, so the tile stays as chosen']);
  assert.equal(device.getCapabilityValue('dim'), 0.4);
});

test('a command given up after a newer one was asked: the tile is left to the newer one, no line', async () => {
  const app = networkApp();
  const device = await dimmer(app);
  device.applyCsrStatus({
    location: LOC, on: true, level: 70, white: null,
  }, 'FF05');
  const pending = [];
  app.bridge.send = (packet, meta) => new Promise((resolve) => pending.push({ meta, resolve }));
  await device.setCapabilityValue('dim', 0.4);
  device._request(40);
  await tick();
  await device.setCapabilityValue('dim', 0.5);
  device._request(50);
  await tick();
  pending[0].resolve({ failed: true });
  await tick();
  await tick();
  assert.deepEqual(givenUpLines(device), []);
  assert.equal(device.getCapabilityValue('dim'), 0.5);
});

test('a command written that hears no FF05: no line of a command given up, and the tile keeps the level chosen', async () => {
  const app = networkApp();
  const device = await dimmer(app);
  device.applyCsrStatus({
    location: LOC, on: true, level: 70, white: null,
  }, 'FF05');
  await device.setCapabilityValue('dim', 0.4);
  device._request(40);
  await tick();
  await tick();
  device.homey.runMs(9000);
  await tick();
  device.homey.runMs(STATUS_LISTEN_MS);
  await tick();
  assert.deepEqual(givenUpLines(device), []);
  assert.equal(device.getCapabilityValue('dim'), 0.4);
});

test('a read-back counts from when the write of its last part began: an FF05 heard while that write was not yet done is its answer, and no line comes', async () => {
  const app = networkApp();
  let release = null;
  const c = { t: 1000000 };
  app.bridge.send = (packet) => new Promise((resolve) => {
    release = () => {
      app.sent.push({ plain: plainOf(packet) });
      resolve({ ok: true, lastPartAt: 1000000 });
    };
  });
  const csr = new CsrNetwork(app, { now: () => c.t });
  const asking = csr.requestStatus(MESH_ID, LOC, STATUS_LISTEN_MS, { readBack: true });
  await tick();
  // The last part's write began at 1000000 and took 400 ms; the answer came
  // 200 ms in.
  c.t += 200;
  csr.handleFrame({ src: MESH_ID, plain: ext(0x8000, 0xff05, [0x5a, 0x3c, 1, 40, 7]) });
  c.t += 200;
  release();
  assert.equal(await asking, true);
  app.homey.runMs(STATUS_LISTEN_MS);
  assert.deepEqual(readBackLines(app), []);
});

test('a command written counts as what the device has until a status comes: one given up after it shows the written level, not an older status', async () => {
  const app = networkApp();
  const device = await dimmer(app);
  device.applyCsrStatus({
    location: LOC, on: true, level: 70, white: null,
  }, 'FF05');
  const answers = [{ ok: true }, { failed: true }];
  app.bridge.send = async () => answers.shift();
  await device.setCapabilityValue('dim', 0.4);
  device._request(40);
  await tick();
  await tick();
  await device.setCapabilityValue('dim', 0.2);
  device._request(20);
  await tick();
  await tick();
  assert.deepEqual(givenUpLines(device), ['command given up; showing the last reported state again']);
  assert.equal(device.getCapabilityValue('onoff'), true);
  assert.equal(device.getCapabilityValue('dim'), 0.4, 'the level written, not the 70 of the status');
});

test('a command written: "on" without a level keeps the level last known; "off" written then one given up shows off, the dim as it was; with no status since the start, the written one counts', async () => {
  const app = networkApp();
  const device = await dimmer(app);
  const answers = [{ ok: true }, { failed: true }];
  app.bridge.send = async () => answers.shift();
  // No status since the start: the written "off" is what the device has.
  await device.setCapabilityValue('onoff', false);
  device._request(0);
  await tick();
  await tick();
  await device.setCapabilityValue('dim', 0.6);
  await device.setCapabilityValue('onoff', true);
  device._request(60);
  await tick();
  await tick();
  assert.deepEqual(givenUpLines(device), ['command given up; showing the last reported state again']);
  assert.equal(device.getCapabilityValue('onoff'), false);
  assert.equal(device.getCapabilityValue('dim'), 0.6, 'off has no level to show');

  const on = networkApp();
  const second = await dimmer(on);
  second.applyCsrStatus({
    location: LOC, on: true, level: 35, white: null,
  }, 'FF05');
  const more = [{ ok: true }, { ok: true }, { failed: true }];
  on.bridge.send = async () => more.shift();
  second._request(0);
  await tick();
  await tick();
  second._request('on'); // "on" without a level, written
  await tick();
  await tick();
  await second.setCapabilityValue('dim', 0.5);
  second._request(50);
  await tick();
  await tick();
  assert.equal(second.getCapabilityValue('onoff'), true);
  assert.equal(second.getCapabilityValue('dim'), 0.35, 'the level last known, from the status');
});

test('a status after a written command takes its place: one given up then shows the status', async () => {
  const app = networkApp();
  const device = await dimmer(app);
  const answers = [{ ok: true }, { failed: true }];
  app.bridge.send = async () => answers.shift();
  device._request(40);
  await tick();
  await tick();
  device._quietUntil = 0;
  device.applyCsrStatus({
    location: LOC, on: true, level: 55, white: null,
  }, 'FF05');
  await device.setCapabilityValue('dim', 0.2);
  device._request(20);
  await tick();
  await tick();
  assert.equal(device.getCapabilityValue('dim'), 0.55);
});

test('"off" written after a status with a level, then one given up: the tile shows off, and the dim is left as it is', async () => {
  const app = networkApp();
  const device = await dimmer(app);
  device.applyCsrStatus({
    location: LOC, on: true, level: 35, white: null,
  }, 'FF05');
  const answers = [{ ok: true }, { failed: true }];
  app.bridge.send = async () => answers.shift();
  await device.setCapabilityValue('onoff', false);
  device._request(0);
  await tick();
  await tick();
  await device.setCapabilityValue('dim', 0.5);
  await device.setCapabilityValue('onoff', true);
  device._request(50);
  await tick();
  await tick();
  assert.equal(device.getCapabilityValue('onoff'), false);
  assert.equal(device.getCapabilityValue('dim'), 0.5, 'not the 35 kept for the next "on"');
});

test('a command replaced while its packet was still written counts as written: status 70, 40 written, 20 given up, the tile shows 40', async () => {
  const app = networkApp();
  const device = await dimmer(app);
  device.applyCsrStatus({
    location: LOC, on: true, level: 70, white: null,
  }, 'FF05');
  const calls = [];
  app.bridge.send = (packet, meta) => new Promise((resolve) => calls.push({ meta, resolve }));
  await device.setCapabilityValue('dim', 0.4);
  device._request(40);
  await tick();
  await device.setCapabilityValue('dim', 0.2);
  device._request(20);
  await tick();
  // The bridge: 40 is replaced, but its packet was being written, and that
  // is done; then 20 is given up.
  calls[0].resolve({ superseded: true });
  await tick();
  if (typeof calls[0].meta.onWritten === 'function') calls[0].meta.onWritten();
  calls[1].resolve({ failed: true });
  await tick();
  await tick();
  assert.deepEqual(givenUpLines(device), ['command given up; showing the last reported state again']);
  assert.equal(device.getCapabilityValue('onoff'), true);
  assert.equal(device.getCapabilityValue('dim'), 0.4, 'the 40 written, not the status 70');
});

test('a status of off keeps the level last known: on/70, then off, "on" without a level written, 20 given up: the tile shows on/70', async () => {
  const app = networkApp();
  const device = await dimmer(app);
  device.applyCsrStatus({
    location: LOC, on: true, level: 70, white: null,
  }, 'FF05');
  device.applyCsrStatus({
    location: LOC, on: false, level: 0, white: null,
  }, 'FF05');
  const answers = [{ ok: true }, { failed: true }];
  app.bridge.send = async () => answers.shift();
  device._request('on');
  await tick();
  await tick();
  await device.setCapabilityValue('dim', 0.2);
  device._request(20);
  await tick();
  await tick();
  assert.equal(device.getCapabilityValue('onoff'), true);
  assert.equal(device.getCapabilityValue('dim'), 0.7);
});
