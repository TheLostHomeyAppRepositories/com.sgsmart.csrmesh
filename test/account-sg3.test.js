'use strict';

// The SG Smart 3.0 network from the SG account (2.8.0, lib/account.js,
// sg3Network): the first home with its key (interface 4), both 3.0 keys and
// a certain device of a type this build adds (3080 or 3081) with an id in
// the node range. Made-up keys, ids and names.

const test = require('node:test');
const assert = require('node:assert/strict');

const fake = require('./helpers/fake-homey');

fake.install();

const { SETTING, SgAccount } = require('../lib/account');
const { SG3_PRODUCTS } = require('../lib/sgProducts');

const EMAIL = 'tester@example.invalid';
const PASSWORD = 'made-up pass 7';
const NET_KEY = '0F1E2D3C4B5A69788796A5B4C3D2E1F0';
const APP_KEY = 'f0e1d2c3b4a5968778695a4b3c2d1e0f';
const HOME_KEY = '0a1b2c3d4e5f';
const OTHER_HOME_KEY = 'ffeeddccbbaa';

function sg3App({ kept } = {}) {
  const app = {
    logs: [],
    errors: [],
    log(...args) { app.logs.push(args.join(' ')); },
    error(...args) { app.errors.push(args.join(' ')); },
    _devices: () => [],
    recentlyHeard: () => false,
    knownLocations: () => [],
  };
  app.csr = { nodes: new Map(), queueStatusAll: fake.queueAtOnce() };
  const values = new Map(kept ? [[SETTING, kept]] : []);
  const settings = { values, get: (k) => (values.has(k) ? values.get(k) : null), set: (k, v) => values.set(k, v), unset: (k) => values.delete(k) };
  app.homey = fake.fakeHomey(app, { settings, __: (key) => key });
  return app;
}

const home = (extra = {}) => ({
  homeKey: HOME_KEY,
  passphrase: null,
  netKey: NET_KEY,
  appKey: APP_KEY,
  locationId: null,
  devices: [
    { meshId: 0x0003, type: 3080, name: 'Made-up stue', certain: true },
    { meshId: 0x0004, type: 3081, name: null, certain: true },
    { meshId: 0x0005, type: 3099, name: 'Made-up other', certain: true },    // a 3.0 type not known here
    { meshId: 0x8001, type: 3080, name: null, certain: false },              // no id of its own
    { meshId: 0x8006, type: 3080, name: null, certain: true },               // outside the node range
    { meshId: 0x0007, type: 3080, name: null, certain: true },
    { meshId: 0x0007, type: 3081, name: null, certain: true },               // the same id twice
    { meshId: 0x8010, type: 101, name: null, certain: true },
  ],
  ...extra,
});

async function fetchedApp(homes) {
  const app = sg3App();
  app.account = new SgAccount(app, { fetch: async () => ({ homes, loggedOut: true }) });
  await app.account.login(EMAIL, PASSWORD);
  return app;
}

test('the 3.0 types this build adds: HeatReg Smart 3.0, in its own driver, never a bridge; the Pills and the plug in theirs, the rotary dimmers in LEDDim Smart 3.0 (test/sg3-products.test.js)', () => {
  assert.deepEqual(Object.keys(SG3_PRODUCTS), ['3002', '3007', '3014', '3016', '3021', '3023', '3026', '3080', '3081']);
  assert.deepEqual(Object.fromEntries(Object.entries(SG3_PRODUCTS).map(([type, product]) => [type, product.driver])), {
    3002: 'sg3_plug', 3007: 'sg3_pill', 3014: 'sg3_pill', 3016: 'sg3_pill', 3021: 'sg3_thermostat', 3023: 'sg3_dimmer', 3026: 'sg3_pill', 3080: 'sg3_dimmer', 3081: 'sg3_dimmer',
  });
  assert.deepEqual(SG3_PRODUCTS[3021], { name: 'HeatReg Smart 3.0', driver: 'sg3_thermostat', bridge: false });
});

test('the network: the home\'s key, both keys in small letters, and only its certain dimmers with an id from 0x0001 to 0x7F7F', async () => {
  const app = await fetchedApp([home()]);
  assert.deepEqual(app.account.sg3Network(), {
    homeKey: HOME_KEY,
    netKey: NET_KEY.toLowerCase(),
    appKey: APP_KEY,
    devices: [{ meshId: 0x0003, type: 3080, name: 'Made-up stue' }, { meshId: 0x0004, type: 3081, name: null }],
    addresses: [0x0003, 0x0004, 0x0005, 0x0007, 0x8001, 0x8006],
    // The dimmers may carry the link; type 3099 is not a type this build
    // knows, and the uncertain ones say nothing.
    bridges: [0x0003, 0x0004],
  });
  assert.ok(app.logs.includes('[SG account] SG Smart 3.0: 7 device(s), 3 certain with an id from 0x0001 to 0x7f7f, '
    + '2 of a type this build adds; 1 home(s) with a 3.0 network, 1 home key(s)'), app.logs.join('\n'));
  // The certain dimmer outside the node range is left out, and the log says
  // so; the uncertain ones, the type not known here and the type 101 device
  // are not named.
  assert.deepEqual(app.logs.filter((line) => line.includes('left out')),
    ['[SG account] SG Smart 3.0: type 3080 with 0x8006 left out: not from 0x0001 to 0x7f7f']);
});

test('at most five lines for 3.0 dimmers left out for their id, then one with how many more', async () => {
  const outside = Array.from({ length: 7 }, (_, i) => ({ meshId: 0x8100 + i, type: 3080, name: null, certain: true }));
  const app = await fetchedApp([home({ devices: [...home().devices, ...outside] })]);
  const lines = app.logs.filter((line) => line.includes('left out'));
  assert.equal(lines.length, 6);
  assert.equal(lines[5], '[SG account] SG Smart 3.0: and 3 more left out for the id');
});

test('the 3.0 types not known here, counted in a line of their own, only as a check: most first, at most eight, no names or ids', async () => {
  const unknown = (types) => types.map((type, i) => ({ meshId: 0x0100 + i, type, name: `Made-up ${i}`, certain: i % 2 === 0 }));
  // home() has one device of a type not known here (3099); the dimmers are known.
  const one = await fetchedApp([home()]);
  assert.deepEqual(one.logs.filter((line) => line.includes('not known here')),
    ['[SG account] SG Smart 3.0 types not known here (only counted): 1 of type 3099'], one.logs.join('\n'));
  // Every home's, certain or not; by how many, then by type; eight shown.
  const other = {
    homeKey: OTHER_HOME_KEY, passphrase: null, netKey: null, appKey: null, locationId: null,
    devices: unknown([3008, 3009, 3006, 3005]),
  };
  const many = await fetchedApp([home({ devices: [...home().devices, ...unknown([3090, 3085, 3090, 3001, 3085, 3090, 3010, 3003, 3004])] }), other]);
  const lines = many.logs.filter((line) => line.includes('not known here'));
  assert.deepEqual(lines, ['[SG account] SG Smart 3.0 types not known here (only counted): 3 of type 3090, 2 of type 3085, '
    + '1 of type 3001, 1 of type 3003, 1 of type 3004, 1 of type 3005, 1 of type 3006, 1 of type 3008, and 3 more of 3 other type(s)'],
  many.logs.join('\n'));
  assert.doesNotMatch(lines[0], /Made-up|0x/);
  // The line before it is as in 2.8.0.
  const at = many.logs.indexOf(lines[0]);
  assert.match(many.logs[at - 1], /^\[SG account\] SG Smart 3\.0: 20 device\(s\), /);
  // None when every 3.0 type is known here, and no 3.0 line at all without 3.0.
  const known = await fetchedApp([home({ devices: home().devices.filter((device) => device.type !== 3099) })]);
  assert.ok(!known.logs.some((line) => line.includes('not known here')), known.logs.join('\n'));
  const none = await fetchedApp([home({ devices: [{ meshId: 0x8010, type: 101, name: null, certain: true }] })]);
  assert.ok(!none.logs.some((line) => line.startsWith('[SG account] SG Smart 3.0')), none.logs.join('\n'));
});

test('no network without the home\'s key (interface 3), a key that is not 32 hex digits, or a dimmer that would do', async () => {
  for (const extra of [
    { homeKey: undefined },
    { homeKey: 'not-a-key' },
    { homeKey: HOME_KEY.toUpperCase() },
    { netKey: null },
    { appKey: '' },
    { netKey: NET_KEY.slice(2) },
    { appKey: `${APP_KEY.slice(2)}zz` },
    { devices: home().devices.filter((device) => ![0x0003, 0x0004].includes(device.meshId)) },
  ]) {
    const app = await fetchedApp([home(extra)]);
    assert.equal(app.account.sg3Network(), null, JSON.stringify(Object.keys(extra)));
  }
});

test('two homes with a network: the first is used, and the log says so', async () => {
  const app = await fetchedApp([home({ devices: [{ meshId: 0x8010, type: 101, name: null, certain: true }] }),
    home({ homeKey: OTHER_HOME_KEY }), home()]);
  assert.equal(app.account.sg3Network().homeKey, OTHER_HOME_KEY);
  assert.ok(app.logs.some((line) => line.endsWith('2 home(s) with a 3.0 network, only one is used, 3 home key(s)')), app.logs.join('\n'));
});

const THIRD_HOME_KEY = '112233445566';
// A 3.0 device in Homey, of the home with this key (in its id).
const inHomey = (homeKey, address = 0x0003) => ({ getSg3Address: () => address, getSg3HomeKey: () => homeKey });

test('the home of the 3.0 devices in Homey is used, else the first with a device that can carry the link; never one with HeatReg Smart 3.0 alone', async () => {
  const thermostatOnly = home({ homeKey: THIRD_HOME_KEY, devices: [{ meshId: 0x0005, type: 3021, name: null, certain: true }] });
  const app = await fetchedApp([thermostatOnly, home({ homeKey: OTHER_HOME_KEY }), home()]);
  assert.equal(app.account.sg3Network().homeKey, OTHER_HOME_KEY, 'not the first, which has the thermostat alone');
  assert.ok(app.logs.some((line) => line.endsWith('2 home(s) with a 3.0 network, only one is used, 3 home key(s)')), app.logs.join('\n'));
  app._devices = () => [inHomey(HOME_KEY)];
  assert.equal(app.account.sg3Network().homeKey, HOME_KEY, 'the home of the dimmer in Homey');
  const ready = app.account.summary().homes.map((shown) => shown.sg3State);
  assert.deepEqual(ready, ['needsDimmer', 'later', 'ready'], 'the page says the same home, and the home with the thermostat alone needs a dimmer');
  app._devices = () => [inHomey(THIRD_HOME_KEY, 0x0005)];
  assert.equal(app.account.sg3Network().homeKey, OTHER_HOME_KEY, 'a thermostat in Homey does not make its home the one');
  app._devices = () => [{ getSg3Address: () => null, getSg3HomeKey: () => HOME_KEY }];
  assert.equal(app.account.sg3Network().homeKey, OTHER_HOME_KEY, 'one being deleted does not count');
  const alone = await fetchedApp([thermostatOnly]);
  assert.equal(alone.account.sg3Network(), null);
  alone._devices = () => [inHomey(THIRD_HOME_KEY, 0x0005)];
  assert.equal(alone.account.sg3Network(), null, 'not even with the thermostat in Homey');
});

// A 3.0 device in Homey that can carry the link (a dimmer), of the home with
// this key.
const bridgeInHomey = (homeKey, address = 0x0006) => ({ ...inHomey(homeKey, address), canBeSg3Bridge: () => true });

test('a dimmer in Homey with the home\'s key makes a home with HeatReg Smart 3.0 alone in the account a network: added in the SG app after the last fetch, paired from the scan', async () => {
  const thermostatOnly = home({ homeKey: THIRD_HOME_KEY, devices: [{ meshId: 0x0005, type: 3021, name: null, certain: true }] });
  const alone = await fetchedApp([thermostatOnly]);
  alone._devices = () => [inHomey(THIRD_HOME_KEY, 0x0005), bridgeInHomey(THIRD_HOME_KEY)];
  const network = alone.account.sg3Network();
  assert.equal(network && network.homeKey, THIRD_HOME_KEY);
  assert.deepEqual(network.devices, [{ meshId: 0x0005, type: 3021, name: null }]);
  assert.deepEqual(network.bridges, [], 'the account does not know the dimmer: the controller takes it from Homey');
  assert.deepEqual(alone.account.summary().homes.map((shown) => shown.sg3State), ['ready'], 'not needsDimmer');
  // With two homes: the one of the devices in Homey.
  const app = await fetchedApp([home({ homeKey: OTHER_HOME_KEY }), thermostatOnly]);
  app._devices = () => [bridgeInHomey(THIRD_HOME_KEY)];
  assert.equal(app.account.sg3Network().homeKey, THIRD_HOME_KEY);
  assert.deepEqual(app.account.summary().homes.map((shown) => shown.sg3State), ['later', 'ready']);
  // A dimmer of another home, or one being deleted, does not count.
  app._devices = () => [bridgeInHomey(HOME_KEY)];
  assert.equal(app.account.sg3Network().homeKey, OTHER_HOME_KEY);
  assert.deepEqual(app.account.summary().homes.map((shown) => shown.sg3State), ['ready', 'needsDimmer']);
  app._devices = () => [{ ...bridgeInHomey(THIRD_HOME_KEY), getSg3Address: () => null }];
  assert.equal(app.account.sg3Network().homeKey, OTHER_HOME_KEY);
});

test('kept before the home\'s key: no network, and the log says to fetch again; "Forget SG account" leaves none', async () => {
  const { homeKey, ...old } = home();
  const app = sg3App({ kept: { fetchedAt: '2026-11-04T05:40:00.000Z', homes: [old], check: null } });
  app.account = new SgAccount(app, { fetch: async () => ({ homes: [home()], loggedOut: true }) });
  assert.equal(app.account.sg3Network(), null);
  assert.ok(app.logs.includes('[SG account] kept without the home\'s key: fetch again to use SG Smart 3.0'));
  await app.account.login(EMAIL, PASSWORD);
  assert.equal(app.account.sg3Network().homeKey, HOME_KEY);
  app.account.forget();
  assert.equal(app.account.sg3Network(), null);
});

test('no key, home key or name is in the log', async () => {
  const app = await fetchedApp([home(), home({ homeKey: OTHER_HOME_KEY })]);
  app.account.sg3Network();
  const logged = [...app.logs, ...app.errors].join('\n').toLowerCase();
  for (const word of [NET_KEY, APP_KEY, HOME_KEY, OTHER_HOME_KEY, 'made-up stue', 'made-up pill']) {
    assert.ok(!logged.includes(word.toLowerCase()), word);
  }
});
