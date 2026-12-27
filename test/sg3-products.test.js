'use strict';

// More SG Smart 3.0 products in LEDDim Smart 3.0 (drivers/sg3_dimmer): three
// dimmers (LEDDim Smart Master 3.0, LEDDim Smart Pill 3.0 and LEDDim Smart
// Pill Micro 3.0) and three that are on and off only (Smart Plug 3.0 and the
// two Smart Pill ON-OFF Micro 3.0), listed without dim. All are set and read
// as LEDDim Smart 3.0, and none may carry Homey's link: assumed, not tried
// with a device. Made-up home key, names and addresses; the specification's
// sample network key.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');

const fake = require('./helpers/fake-homey');

fake.install();

const SG3Device = require('../lib/SG3Device');
const { SgAccount } = require('../lib/account');
const { SG3_PRODUCTS, sg3CanBeBridge } = require('../lib/sgProducts');

const { sg3PairingDevices } = SG3Device;

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const HOME_KEY = '0a1b2c3d4e5f';
const NET_KEY = '7dd7364cd842ad18c17c2b820c84c3d6';
const APP_KEY = '63964771734fbd76e3b40519d1d94a48';
const ON_WAIT_MS = 800;
const LEVEL_ON = 101;

const DIMMERS = { 3023: 'LEDDim Smart Master 3.0', 3026: 'LEDDim Smart Pill 3.0', 3007: 'LEDDim Smart Pill Micro 3.0' };
const ON_OFF = { 3002: 'Smart Plug 3.0', 3014: 'Smart Pill ON-OFF Micro PF 3.0', 3016: 'Smart Pill ON-OFF Micro 3.0' };
const SIGNAL = ['measure_signal_strength', 'sg_connection'];

test('the new 3.0 types: three dimmers and three that are on and off only, all in LEDDim Smart 3.0, none a bridge', () => {
  for (const [type, name] of Object.entries(DIMMERS)) {
    assert.deepEqual(SG3_PRODUCTS[type], { name, driver: 'sg3_dimmer', bridge: false }, type);
  }
  assert.deepEqual(SG3_PRODUCTS[3002], {
    name: 'Smart Plug 3.0', driver: 'sg3_dimmer', bridge: false, onOffOnly: true, deviceClass: 'socket',
  });
  for (const type of [3014, 3016]) {
    assert.deepEqual(SG3_PRODUCTS[type], {
      name: ON_OFF[type], driver: 'sg3_dimmer', bridge: false, onOffOnly: true,
    }, String(type));
  }
  for (const type of [...Object.keys(DIMMERS), ...Object.keys(ON_OFF)]) assert.equal(sg3CanBeBridge(Number(type)), false, type);
  // The ones before are as they were.
  assert.deepEqual(SG3_PRODUCTS[3080], { name: 'LEDDim Smart 3.0', driver: 'sg3_dimmer', bridge: true });
  assert.deepEqual(SG3_PRODUCTS[3081], { name: 'LEDDim Smart 2-pole 3.0', driver: 'sg3_dimmer', bridge: true });
  assert.deepEqual(SG3_PRODUCTS[3021], { name: 'HeatReg Smart 3.0', driver: 'sg3_thermostat', bridge: false });
  assert.deepEqual(Object.keys(SG3_PRODUCTS), ['3002', '3007', '3014', '3016', '3021', '3023', '3026', '3080', '3081']);
});

const account = (devices) => ({ fetched: () => true, sg3Network: () => ({ homeKey: HOME_KEY, netKey: NET_KEY, devices }) });

test('the list: the new dimmers with onoff and dim, the on and off ones without dim; named by the product when the account has no name', () => {
  const devices = [
    { meshId: 0x0003, type: 3080, name: 'Made-up stue' },
    { meshId: 0x0004, type: 3023, name: null },
    { meshId: 0x0005, type: 3026, name: 'Made-up pille' },
    { meshId: 0x0006, type: 3007, name: null },
    { meshId: 0x0007, type: 3002, name: null },
    { meshId: 0x0008, type: 3014, name: 'Made-up vifte' },
    { meshId: 0x0009, type: 3016, name: null },
    { meshId: 0x5a01, type: 3021, name: 'Made-up bad' }, // HeatReg Smart 3.0: its own driver
  ];
  const listed = sg3PairingDevices(account(devices), new Set());
  assert.deepEqual(listed.devices.map((device) => [device.name, device.store.sg3Type, device.capabilities]), [
    ['Made-up stue', 3080, ['onoff', 'dim', ...SIGNAL]],
    ['LEDDim Smart Master 3.0 0004', 3023, ['onoff', 'dim', ...SIGNAL]],
    ['Made-up pille', 3026, ['onoff', 'dim', ...SIGNAL]],
    ['LEDDim Smart Pill Micro 3.0 0006', 3007, ['onoff', 'dim', ...SIGNAL]],
    ['Smart Plug 3.0 0007', 3002, ['onoff', ...SIGNAL]],
    ['Made-up vifte', 3014, ['onoff', ...SIGNAL]],
    ['Smart Pill ON-OFF Micro 3.0 0009', 3016, ['onoff', ...SIGNAL]],
  ]);
  assert.equal(listed.inAccount, 7);
  for (const device of listed.devices) {
    assert.deepEqual(device.capabilitiesOptions, { measure_signal_strength: { title: { en: 'Signal to Homey', no: 'Signal til Homey' } } });
  }
});

// An app with an SG account fetched with these homes.
async function fetched(homes) {
  const app = { logs: [], log(...args) { this.logs.push(args.join(' ')); }, error() {}, _devices: () => [] };
  app.homey = fake.fakeHomey(app);
  app.account = new SgAccount(app, { fetch: async () => ({ homes, loggedOut: true }) });
  await app.account.login('made-up@example.invalid', 'made-up');
  return app;
}

const home = (devices) => ({
  homeKey: HOME_KEY, passphrase: null, netKey: NET_KEY, appKey: APP_KEY, locationId: null, devices,
});
const node = (meshId, type) => ({
  meshId, type, name: null, certain: true,
});

test('the network: the new products are its devices, and only LEDDim Smart 3.0 and 2-pole may carry the link', async () => {
  const app = await fetched([home([node(0x0003, 3080), node(0x0004, 3026), node(0x0005, 3002), node(0x0006, 3023), node(0x0007, 3016), node(0x0008, 3081)])]);
  const network = app.account.sg3Network();
  assert.deepEqual(network.devices.map((device) => [device.meshId, device.type]),
    [[0x0003, 3080], [0x0004, 3026], [0x0005, 3002], [0x0006, 3023], [0x0007, 3016], [0x0008, 3081]]);
  assert.deepEqual(network.bridges, [0x0003, 0x0008]);
  assert.ok(!app.logs.some((line) => line.includes('not known here')), app.logs.join('\n'));
});

test('a home with the new products alone has no 3.0 network: none of them may carry the link', async () => {
  const app = await fetched([home([node(0x0004, 3026), node(0x0005, 3002), node(0x0006, 3023), node(0x0007, 3007), node(0x0008, 3014)])]);
  assert.equal(app.account.sg3Network(), null);
  assert.deepEqual(app.account.summary().homes.map((shown) => shown.sg3State), ['needsDimmer'], 'and the settings page says what it needs');
});

// A 3.0 device of a type, with or without dim, its controller and what it
// was sent.
async function device({ type, dim, kept, deviceClass = 'light', accountDevices = null } = {}) {
  const sent = [];
  const asked = [];
  const controller = Object.assign(new EventEmitter(), {
    start() {},
    setLevel: async (address, level) => { sent.push(level); return {}; },
    getStatus: async (address) => { asked.push(address); return controller.answer; },
    answer: { on: false, level: 0 },
    proxyNode: null,
  });
  const app = { sg3: () => controller, sg3HomeKey: () => HOME_KEY };
  if (accountDevices) app.account = { sg3Network: () => ({ homeKey: HOME_KEY, devices: accountDevices }) };
  const homey = fake.fakeHomey(app);
  const d = new SG3Device({ homey, data: { id: `sig:${HOME_KEY}:0007` }, store: { sg3Type: type } });
  const capabilities = dim ? ['onoff', 'dim', ...SIGNAL] : ['onoff', ...SIGNAL];
  d.hasCapability = (capability) => capabilities.includes(capability);
  if (kept !== undefined) d._capabilities.onoff = kept;
  d.classes = [];
  d.currentClass = deviceClass;
  d.getClass = () => d.currentClass;
  d.setClass = async (value) => {
    d.classes.push(value);
    d.currentClass = value;
  };
  d.set = [];
  const setValue = d.setCapabilityValue.bind(d);
  d.setCapabilityValue = async (capability, value) => {
    d.set.push(capability);
    return setValue(capability, value);
  };
  d.registerMultipleCapabilityListener = (listened, listener) => {
    d.listened = listened;
    d.listener = listener;
  };
  await d.onInit();
  const waitOver = async () => {
    homey.runMs(ON_WAIT_MS);
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  return {
    device: d, controller, sent, asked, waitOver,
  };
}

test('a device that is on and off only: it listens to onoff alone; off is 0, and "on" asks first and is sent as to a dimmer', async () => {
  const { device: d, sent, asked, waitOver } = await device({ type: 3016, dim: false });
  assert.deepEqual(d.listened, ['onoff'], 'no listener for a capability it does not have');
  assert.ok(d.logs.includes('SG Smart 3.0 on and off device ready (3016, address 0x0007)'), d.logs.join('\n'));
  await d.listener({ onoff: true });
  assert.deepEqual(asked, [0x0007], 'what it has is not known at start: asked first');
  assert.deepEqual(sent, []);
  await waitOver();
  assert.deepEqual(sent, [LEVEL_ON]);
  await d.listener({ onoff: false });
  assert.deepEqual(sent, [LEVEL_ON, 0]);
  assert.equal(d.getCapabilityValue('onoff'), false);
});

test('a device that is on and off only: a status sets onoff, and never dim', async () => {
  const { device: d } = await device({ type: 3002, dim: false, deviceClass: 'socket' });
  d.set.length = 0;
  d.applyStatus({ on: true, level: 100 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(d.set, ['onoff']);
  assert.equal(d.getCapabilityValue('onoff'), true);
  d.applyStatus({ on: false, level: 100 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(d.set, ['onoff', 'onoff']);
  assert.equal(d.getCapabilityValue('onoff'), false);
});

// The line names the device by its address in the mesh and its type: the
// controller's own line with the address comes only for a status the device
// sends by itself, not for an answer.
const POWER_LINE = (power, type = 3002) => `status from 0x0007 (type ${type}): power byte ${power}, level 0: read as off, as a dimmer's `
  + '(how a device that is on and off only reports "on" is assumed, not tried with a device)';
const powerLines = (d) => d.logs.filter((line) => line.startsWith('status from ') && line.includes(': power byte'));

test('a device that is on and off only and reports its power byte above 0 with level 0: one line with both values, not again until the values change; read as before', async () => {
  const { device: d } = await device({ type: 3002, dim: false, deviceClass: 'socket' });
  assert.notEqual(d.homey.settings.get('debugLogging'), true, 'without "Detailed logging"');
  d.applyStatus({ on: false, level: 0, power: 1 });
  d.applyStatus({ on: false, level: 0, power: 1 });
  d.applyStatus({ on: false, level: 0, power: 1 });
  assert.deepEqual(powerLines(d), [POWER_LINE(1)]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(d.getCapabilityValue('onoff'), false, 'read as off, as before');
  // Other values in between: said again when it comes back.
  d.applyStatus({ on: false, level: 0, power: 0 });
  assert.equal(powerLines(d).length, 1, 'power 0 with level 0 is off, no line');
  d.applyStatus({ on: false, level: 0, power: 1 });
  assert.deepEqual(powerLines(d), [POWER_LINE(1), POWER_LINE(1)]);
  // Another power byte is another value.
  d.applyStatus({ on: false, level: 0, power: 100 });
  d.applyStatus({ on: false, level: 0, power: 100 });
  assert.deepEqual(powerLines(d).slice(2), [POWER_LINE(100)]);
  // On with a level: no line, and the one after is said again.
  d.applyStatus({ on: true, level: 100, power: 1 });
  assert.equal(powerLines(d).length, 3);
  d.applyStatus({ on: false, level: 0, power: 100 });
  assert.equal(powerLines(d).length, 4);
});

test('that line also for the answer asked before "on", and never for a dimmer or a status without the byte', async () => {
  const { device: d, controller, sent, waitOver } = await device({ type: 3016, dim: false });
  controller.answer = { on: false, level: 0, power: 1 };
  await d.listener({ onoff: true });
  await waitOver();
  assert.deepEqual(powerLines(d), [POWER_LINE(1, 3016)]);
  assert.deepEqual(sent, [LEVEL_ON], 'and "on" is sent as before');
  d.applyStatus({ on: false, level: 0, power: 1 });
  assert.equal(powerLines(d).length, 1, 'the same values: not again');
  const dimmer = await device({ type: 3026, dim: true });
  dimmer.device.applyStatus({ on: false, level: 0, power: 1 });
  const old = await device({ type: 3080, dim: true });
  old.device.applyStatus({ on: false, level: 0, power: 1 });
  const without = await device({ type: 3014, dim: false });
  without.device.applyStatus({ on: false, level: 0 });
  assert.deepEqual([...powerLines(dimmer.device), ...powerLines(old.device), ...powerLines(without.device)], []);
});

test('a new dimmer is a dimmer as LEDDim Smart 3.0: onoff and dim, a level is sent as it is, and a status sets both', async () => {
  const { device: d, sent } = await device({ type: 3026, dim: true });
  assert.deepEqual(d.listened, ['onoff', 'dim']);
  assert.ok(d.logs.includes('SG Smart 3.0 dimmer ready (3026, address 0x0007)'), d.logs.join('\n'));
  assert.equal(d.canBeSg3Bridge(), false);
  await d.listener({ dim: 0.4 });
  assert.deepEqual(sent, [40]);
  d.applyStatus({ on: true, level: 70 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(d.getCapabilityValue('dim'), 0.7);
  assert.equal(d.getCapabilityValue('onoff'), true);
});

test('Smart Plug 3.0 is a socket in Homey, set once; the others keep the driver\'s class', async () => {
  const plug = await device({ type: 3002, dim: false });
  assert.deepEqual(plug.device.classes, ['socket']);
  assert.ok(plug.device.logs.includes('class set to socket'), plug.device.logs.join('\n'));
  const already = await device({ type: 3002, dim: false, deviceClass: 'socket' });
  assert.deepEqual(already.device.classes, [], 'not set again');
  for (const [type, dim] of [[3014, false], [3016, false], [3023, true], [3026, true], [3007, true], [3080, true]]) {
    const other = await device({ type, dim });
    assert.deepEqual(other.device.classes, [], String(type));
  }
});

test('a type from the SG account that is a socket: the class follows at once, not at the next start', async () => {
  const plug = await device({ type: 3016, dim: false, accountDevices: [{ meshId: 0x0007, type: 3002, name: null }] });
  assert.equal(plug.device.getStoreValue('sg3Type'), 3002);
  assert.deepEqual(plug.device.classes, ['socket']);
});

test('the type from the SG account never turns a dimmer into an on and off device, or the other way; within its kind it is taken', async () => {
  const dimmer = await device({ type: 3080, dim: true, accountDevices: [{ meshId: 0x0007, type: 3002, name: null }] });
  assert.equal(dimmer.device.getStoreValue('sg3Type'), 3080);
  const onOff = await device({ type: 3016, dim: false, accountDevices: [{ meshId: 0x0007, type: 3026, name: null }] });
  assert.equal(onOff.device.getStoreValue('sg3Type'), 3016);
  const within = await device({ type: 3016, dim: false, accountDevices: [{ meshId: 0x0007, type: 3014, name: null }] });
  assert.equal(within.device.getStoreValue('sg3Type'), 3014);
  assert.ok(within.device.logs.includes('type from the SG account: 3014 (was 3016)'), within.device.logs.join('\n'));
  const dimmers = await device({ type: 3080, dim: true, accountDevices: [{ meshId: 0x0007, type: 3023, name: null }] });
  assert.equal(dimmers.device.getStoreValue('sg3Type'), 3023);
});

test('README.md names the new products in the row of LEDDim Smart 3.0, as experimental', () => {
  const row = read('README.md').split('\n').find((line) => line.startsWith('| `sg3_dimmer`'));
  for (const name of [...Object.values(DIMMERS), ...Object.values(ON_OFF)]) assert.ok(row.includes(name), name);
  assert.match(row, /experimental/);
  assert.match(row, /LEDDim Smart 3\.0 \(tested\)/);
});
