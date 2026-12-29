'use strict';

// LEDDim Smart Pill 3.0 (drivers/sg3_pill) and Smart Plug 3.0
// (drivers/sg3_plug): drivers of their own for the SG Smart 3.0 Pills and
// the plug, which were listed in LEDDim Smart 3.0 (drivers/sg3_dimmer)
// before. Each driver lists its own products only, from the SG account; a
// Pill or a plug added in LEDDim Smart 3.0 is not listed again. What the
// device does with each type is in test/sg3-products.test.js. Made-up home
// key, names and addresses; the specification's sample network key.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const fake = require('./helpers/fake-homey');

fake.install();

const SG3Driver = require('../drivers/sg3_dimmer/driver');
const SG3PillDriver = require('../drivers/sg3_pill/driver');
const SG3PlugDriver = require('../drivers/sg3_plug/driver');
const SG3ThermostatDriver = require('../drivers/sg3_thermostat/driver');
const SG3Device = require('../lib/SG3Device');
const { sg3PairingDevices } = require('../lib/SG3Device');
const { SgAccount } = require('../lib/account');
const { SG3_PRODUCTS } = require('../lib/sgProducts');
const { NETWORK_ID } = require('./sg3/fake-homey');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const en = JSON.parse(read('locales/en.json'));
const no = JSON.parse(read('locales/no.json'));
const HOME_KEY = '0a1b2c3d4e5f';
const NET_KEY = '7dd7364cd842ad18c17c2b820c84c3d6';
const APP_KEY = '63964771734fbd76e3b40519d1d94a48';
const SIGNAL = ['measure_signal_strength', 'sg_connection'];
const id = (address) => `sig:${HOME_KEY}:${address.toString(16).padStart(4, '0')}`;

// One of each product in the account.
const ALL = [
  { meshId: 0x0003, type: 3080, name: 'Made-up tak' },
  { meshId: 0x0004, type: 3081, name: null },
  { meshId: 0x0005, type: 3023, name: null },
  { meshId: 0x0006, type: 3026, name: 'Made-up pille' },
  { meshId: 0x0007, type: 3007, name: null },
  { meshId: 0x0008, type: 3014, name: null },
  { meshId: 0x0009, type: 3016, name: 'Made-up vifte' },
  { meshId: 0x000a, type: 3002, name: null },
  { meshId: 0x5a01, type: 3021, name: 'Made-up bad' },
];

const accountWith = (devices, { fetched = true } = {}) => ({
  fetched: () => fetched,
  sg3Network: () => (devices ? { homeKey: HOME_KEY, netKey: NET_KEY, devices } : null),
  sg3FetchAgain: () => false,
});

// An advertisement of a 3.0 node of this network, as the pairing scan gives
// one: made-up manufacturer data with the address at 8 and the type byte at
// 18.
function nodeAdvert(address, typeByte) {
  const data = Buffer.alloc(29, 0x5a);
  data.writeUInt16LE(0x0ee8, 0);
  data.writeUInt16LE(address, 8);
  data[18] = typeByte;
  return {
    uuid: `made-up-${address}`,
    serviceData: [{ uuid: '00001828-0000-1000-8000-00805f9b34fb', data: Buffer.concat([Buffer.from([0x00]), Buffer.from(NETWORK_ID, 'hex')]) }],
    manufacturerData: data,
  };
}

// A device in Homey with this id, a 3.0 device (of lib/SG3Device.js or the
// thermostat's) or not.
const added = (deviceId, sg3 = true) => ({
  getData: () => ({ id: deviceId }),
  ...(sg3 ? { getSg3Address: () => 1 } : {}),
});

// The SG account as kept after a fetch of these homes (made-up), with these
// 3.0 devices in Homey.
async function fetchedAccount(homes, inHomey = []) {
  const app = { log() {}, error() {}, _devices: () => inHomey };
  app.homey = fake.fakeHomey(app);
  const account = new SgAccount(app, { fetch: async () => ({ homes, loggedOut: true }) });
  await account.login('made-up', 'made-up');
  return account;
}

const node = (meshId, type) => ({
  meshId, type, name: null, certain: true,
});
const home = (homeKey, devices) => ({
  homeKey, passphrase: null, netKey: NET_KEY, appKey: APP_KEY, locationId: null, devices,
});

// A driver's pairing with that account: own are the devices added in the
// driver itself, others those added in the app's other drivers.
async function pairing(Driver, account, { own = [], others = [], adverts = [], drivers } = {}) {
  const app = {
    account,
    bridge: { pauseForScan: async () => () => {} },
    sg3PauseForScan: async () => () => {},
  };
  const homey = fake.fakeHomey(app, {
    ble: { discover: async () => adverts },
    __: (key, tokens) => (tokens ? `${key} ${JSON.stringify(tokens)}` : key),
  });
  const driver = new Driver({ homey });
  driver.getDevices = () => own;
  homey.drivers = drivers || { getDrivers: () => ({ this: { getDevices: () => own }, other: { getDevices: () => others } }) };
  const session = { handlers: {}, setHandler(name, handler) { this.handlers[name] = handler; } };
  await driver.onPair(session);
  return { driver, list: () => session.handlers.list_devices() };
}

const shown = (devices) => devices.map((device) => [device.name, device.store.sg3Type, device.capabilities]);

test('the drivers of the products: the Pills in LEDDim Smart Pill 3.0, the plug in Smart Plug 3.0, the rotary dimmers still in LEDDim Smart 3.0', () => {
  const driverOf = (type) => SG3_PRODUCTS[type].driver;
  assert.deepEqual([3026, 3007, 3014, 3016].map(driverOf), ['sg3_pill', 'sg3_pill', 'sg3_pill', 'sg3_pill']);
  assert.equal(driverOf(3002), 'sg3_plug');
  assert.deepEqual([3080, 3081, 3023].map(driverOf), ['sg3_dimmer', 'sg3_dimmer', 'sg3_dimmer']);
  assert.equal(driverOf(3021), 'sg3_thermostat');
  // Without dim as before: the two Smart Pill ON-OFF Micro 3.0 and the plug.
  assert.deepEqual(Object.keys(SG3_PRODUCTS).filter((type) => SG3_PRODUCTS[type].onOffOnly), ['3002', '3014', '3016']);
  assert.equal(SG3_PRODUCTS[3002].deviceClass, 'socket', 'for a plug added in LEDDim Smart 3.0');
});

test('each driver lists its own products only: the Pills with dim, the two that are on and off only without; the plug without dim', async () => {
  const account = accountWith(ALL);
  assert.deepEqual(shown(await (await pairing(SG3Driver, account)).list()), [
    ['Made-up tak', 3080, ['onoff', 'dim', ...SIGNAL]],
    ['LEDDim Smart 2-pole 3.0 0004', 3081, ['onoff', 'dim', ...SIGNAL]],
    ['LEDDim Smart Master 3.0 0005', 3023, ['onoff', 'dim', ...SIGNAL]],
  ]);
  const pills = await pairing(SG3PillDriver, account);
  assert.deepEqual(await pills.list(), [
    {
      name: 'Made-up pille',
      data: { id: id(0x0006) },
      capabilities: ['onoff', 'dim', ...SIGNAL],
      capabilitiesOptions: { measure_signal_strength: { title: { en: 'Signal to Homey', no: 'Signal til Homey' } } },
      store: { sg3Type: 3026 },
    },
    {
      name: 'LEDDim Smart Pill Micro 3.0 0007',
      data: { id: id(0x0007) },
      capabilities: ['onoff', 'dim', ...SIGNAL],
      capabilitiesOptions: { measure_signal_strength: { title: { en: 'Signal to Homey', no: 'Signal til Homey' } } },
      store: { sg3Type: 3007 },
    },
    {
      name: 'Smart Pill ON-OFF Micro PF 3.0 0008',
      data: { id: id(0x0008) },
      capabilities: ['onoff', ...SIGNAL],
      capabilitiesOptions: { measure_signal_strength: { title: { en: 'Signal to Homey', no: 'Signal til Homey' } } },
      store: { sg3Type: 3014 },
    },
    {
      name: 'Made-up vifte',
      data: { id: id(0x0009) },
      capabilities: ['onoff', ...SIGNAL],
      capabilitiesOptions: { measure_signal_strength: { title: { en: 'Signal to Homey', no: 'Signal til Homey' } } },
      store: { sg3Type: 3016 },
    },
  ]);
  assert.ok(pills.driver.logs.includes('pair: SG Smart 3.0: 4 LEDDim Smart Pill 3.0 in the SG account, 0 more found in the scan, 0 already added'),
    pills.driver.logs.join('\n'));
  const plugs = await pairing(SG3PlugDriver, account);
  assert.deepEqual(shown(await plugs.list()), [['Smart Plug 3.0 000A', 3002, ['onoff', ...SIGNAL]]]);
  assert.ok(plugs.driver.logs.includes('pair: SG Smart 3.0: 1 Smart Plug 3.0 in the SG account, 0 more found in the scan, 0 already added'),
    plugs.driver.logs.join('\n'));
  assert.deepEqual(shown(await (await pairing(SG3ThermostatDriver, account)).list()).map(([name, type]) => [name, type]), [['Made-up bad', 3021]]);
});

test('a node the scan finds that the account does not have is a dimmer\'s or a thermostat\'s: never listed as a Pill or a plug', async () => {
  // The type bytes the scan knows are those of LEDDim Smart 3.0, 2-pole and
  // HeatReg Smart 3.0 (lib/sg3/advert.js); 0x5a is none it knows.
  const adverts = [nodeAdvert(0x0020, 0xa5), nodeAdvert(0x0021, 0xb4), nodeAdvert(0x0022, 0x5a)];
  const account = accountWith([{ meshId: 0x0006, type: 3026, name: null }, { meshId: 0x000a, type: 3002, name: null }]);
  assert.deepEqual(shown(await (await pairing(SG3PillDriver, account, { adverts })).list()), [['LEDDim Smart Pill 3.0 0006', 3026, ['onoff', 'dim', ...SIGNAL]]]);
  assert.deepEqual(shown(await (await pairing(SG3PlugDriver, account, { adverts })).list()), [['Smart Plug 3.0 000A', 3002, ['onoff', ...SIGNAL]]]);
  assert.deepEqual(shown(await (await pairing(SG3Driver, account, { adverts })).list()), [['LEDDim Smart 3.0 0020', 3080, ['onoff', 'dim', ...SIGNAL]]]);
});

test('a Pill or a plug added in LEDDim Smart 3.0 is not listed again in the driver of its own', async () => {
  const account = accountWith(ALL);
  // The Pill at 0006 and the plug were added in LEDDim Smart 3.0.
  const others = [added(id(0x0006)), added(id(0x000a)), added(id(0x0003))];
  const pills = await pairing(SG3PillDriver, account, { others });
  assert.deepEqual((await pills.list()).map((device) => device.data.id), [id(0x0007), id(0x0008), id(0x0009)]);
  assert.ok(pills.driver.logs.includes('pair: SG Smart 3.0: 4 LEDDim Smart Pill 3.0 in the SG account, 0 more found in the scan, 1 already added'),
    pills.driver.logs.join('\n'));
  // The plug: the only one, so the list says that all are added.
  await assert.rejects((await pairing(SG3PlugDriver, account, { others })).list(),
    { message: 'pair.sg3Other.allAdded {"product":"Smart Plug 3.0"}' });
  // The id in capitals or not, and with this driver's own devices too.
  const mixed = await pairing(SG3PillDriver, account, { own: [added(id(0x0007).toUpperCase())], others: [added(id(0x0006))] });
  assert.deepEqual((await mixed.list()).map((device) => device.data.id), [id(0x0008), id(0x0009)]);
  // A device of another kind with the same id (none has one) does not count.
  const notSg3 = await pairing(SG3PillDriver, account, { others: [added(id(0x0006), false)] });
  assert.equal((await notSg3.list()).length, 4);
});

test('and the other way: a device added in LEDDim Smart Pill 3.0 or Smart Plug 3.0 is not listed in another 3.0 driver', async () => {
  const account = accountWith([{ meshId: 0x0003, type: 3080, name: null }, { meshId: 0x0006, type: 3026, name: null }]);
  // A dimmer whose id is added in another 3.0 driver: not listed here.
  await assert.rejects((await pairing(SG3Driver, account, { others: [added(id(0x0003))] })).list(), { message: 'pair.sg3.allAdded' });
  // The app's drivers cannot be read: this driver's own devices alone.
  const broken = { getDrivers: () => { throw new Error('made-up'); } };
  const alone = await pairing(SG3PillDriver, account, { own: [added(id(0x0006))], drivers: broken });
  await assert.rejects(alone.list(), { message: 'pair.sg3Other.allAdded {"product":"LEDDim Smart Pill 3.0"}' });
  assert.ok(alone.driver.logs.includes("pair: the devices of the other 3.0 drivers not read (made-up): this driver's own only"), alone.driver.logs.join('\n'));
  assert.deepEqual((await (await pairing(SG3PillDriver, account, { drivers: broken })).list()).map((device) => device.data.id), [id(0x0006)]);
});

test('nothing to list: the text names the product of the driver; without an account, the login as for the dimmers', async () => {
  const dimmersOnly = accountWith([{ meshId: 0x0003, type: 3080, name: null }]);
  await assert.rejects((await pairing(SG3PillDriver, dimmersOnly)).list(), { message: 'pair.sg3Other.none {"product":"LEDDim Smart Pill 3.0"}' });
  await assert.rejects((await pairing(SG3PlugDriver, dimmersOnly)).list(), { message: 'pair.sg3Other.none {"product":"Smart Plug 3.0"}' });
  // A plug in the account is no Pill, and the other way.
  const plugOnly = accountWith([{ meshId: 0x000a, type: 3002, name: null }]);
  await assert.rejects((await pairing(SG3PillDriver, plugOnly)).list(), { message: 'pair.sg3Other.none {"product":"LEDDim Smart Pill 3.0"}' });
  for (const Driver of [SG3PillDriver, SG3PlugDriver]) {
    await assert.rejects((await pairing(Driver, accountWith(ALL, { fetched: false }))).list(), { message: 'pair.sg3.loginFirst' });
    await assert.rejects((await pairing(Driver, null)).list(), { message: 'pair.sg3.loginFirst' });
  }
  // The dimmers' and the thermostat's texts are as they were, with no name put in.
  await assert.rejects((await pairing(SG3Driver, plugOnly)).list(), { message: 'pair.sg3.none' });
  await assert.rejects((await pairing(SG3ThermostatDriver, plugOnly)).list(), { message: 'pair.sg3Thermostat.none' });
});

test('a Pill or a plug in a home with no LEDDim Smart 3.0 or 2-pole 3.0: the text says it needs one, not that the SG account has none', async () => {
  const needs = (product) => ({ message: `pair.sg3Other.needsDimmer {"product":"${product}"}` });
  // One home, with a Pill, a plug and a thermostat: no network for Homey.
  const without = await fetchedAccount([home(HOME_KEY, [node(0x0006, 3026), node(0x000a, 3002), node(0x5a01, 3021)])]);
  assert.equal(without.sg3Network(), null);
  assert.equal(without.sg3NeedsBridge('sg3_pill'), true);
  assert.equal(without.sg3NeedsBridge('sg3_plug'), true);
  assert.equal(without.sg3NeedsBridge('sg3_dimmer'), false, 'none of its products there');
  await assert.rejects((await pairing(SG3PillDriver, without)).list(), needs('LEDDim Smart Pill 3.0'));
  await assert.rejects((await pairing(SG3PlugDriver, without)).list(), needs('Smart Plug 3.0'));
  // The dimmers' and the thermostat's texts are as they were.
  await assert.rejects((await pairing(SG3Driver, without)).list(), { message: 'pair.sg3.none' });
  await assert.rejects((await pairing(SG3ThermostatDriver, without)).list(), { message: 'pair.sg3Thermostat.none' });
  // A plug alone: the account has no Pill, and that is what the Pills' text says.
  const plugAlone = await fetchedAccount([home(HOME_KEY, [node(0x000a, 3002)])]);
  assert.equal(plugAlone.sg3NeedsBridge('sg3_pill'), false);
  await assert.rejects((await pairing(SG3PlugDriver, plugAlone)).list(), needs('Smart Plug 3.0'));
  await assert.rejects((await pairing(SG3PillDriver, plugAlone)).list(), { message: 'pair.sg3Other.none {"product":"LEDDim Smart Pill 3.0"}' });
  // The plug in another home than the one with the dimmer: needs one there.
  const twoHomes = await fetchedAccount([home(HOME_KEY, [node(0x0003, 3080)]), home('1b2c3d4e5f6a', [node(0x000a, 3002)])]);
  assert.equal(twoHomes.sg3Network().homeKey, HOME_KEY);
  await assert.rejects((await pairing(SG3PlugDriver, twoHomes)).list(), needs('Smart Plug 3.0'));
  // With a dimmer in the home the plug is listed, and nothing is needed:
  // one in the SG account, or one in Homey with the home's key.
  const withDimmer = await fetchedAccount([home(HOME_KEY, [node(0x0003, 3080), node(0x000a, 3002)])]);
  assert.equal(withDimmer.sg3NeedsBridge('sg3_plug'), false);
  assert.deepEqual((await (await pairing(SG3PlugDriver, withDimmer)).list()).map((device) => device.data.id), [id(0x000a)]);
  const inHomey = await fetchedAccount([home(HOME_KEY, [node(0x000a, 3002)])],
    [{ getSg3HomeKey: () => HOME_KEY, getSg3Address: () => 0x0003, canBeSg3Bridge: () => true }]);
  assert.equal(inHomey.sg3NeedsBridge('sg3_plug'), false);
  // A device the account is not certain of is not counted, and nothing kept says nothing.
  const uncertain = await fetchedAccount([home(HOME_KEY, [{ ...node(0x000a, 3002), certain: false }])]);
  assert.equal(uncertain.sg3NeedsBridge('sg3_plug'), false);
  const app = { log() {}, error() {}, _devices: () => [] };
  app.homey = fake.fakeHomey(app);
  assert.equal(new SgAccount(app, { fetch: async () => ({ homes: [] }) }).sg3NeedsBridge('sg3_plug'), false);
  // An account that cannot say: the text is as with none.
  const broken = { ...accountWith(null), sg3NeedsBridge: () => { throw new Error('made-up'); } };
  const unsure = await pairing(SG3PlugDriver, broken);
  await assert.rejects(unsure.list(), { message: 'pair.sg3Other.none {"product":"Smart Plug 3.0"}' });
  assert.ok(unsure.driver.logs.includes('pair: whether a home lacks a device to carry the link is not known (made-up)'), unsure.driver.logs.join('\n'));
});

test('the texts of the two drivers, in both languages: the product\'s name is put in, straight quotes, no dashes', () => {
  for (const locale of [en, no]) {
    assert.deepEqual(Object.keys(locale.pair.sg3Other), ['none', 'allAdded', 'needsDimmer']);
    assert.deepEqual(Object.keys(locale.pair.sg3OtherGuide), ['addFirst', 'near', 'dimmer']);
    for (const text of Object.values(locale.pair.sg3Other)) assert.equal(text.split('__product__').length, 2, text);
    for (const text of [...Object.values(locale.pair.sg3Other), ...Object.values(locale.pair.sg3OtherGuide)]) {
      assert.doesNotMatch(text, /[“”‘’«»…–—]/);
    }
  }
  assert.deepEqual(en.pair.sg3Other, {
    none: 'No __product__ found in the SG account. Add it in the SG app, then tap "Fetch again" in the SG LEDDim settings.',
    allAdded: 'All __product__ devices found have already been added.',
    needsDimmer: '__product__ needs a LEDDim Smart 3.0 or 2-pole 3.0 in the same home. Add one in the SG app, then tap "Fetch again" in the SG LEDDim settings.',
  });
  assert.deepEqual(no.pair.sg3Other, {
    none: 'Fant ingen __product__ i SG-kontoen. Legg den til i SG-appen, og trykk "Hent på nytt" i innstillingene til SG LEDDim.',
    allAdded: 'Alle __product__ som ble funnet, er allerede lagt til.',
    needsDimmer: '__product__ trenger en LEDDim Smart 3.0 eller 2-pol 3.0 i samme hjem. Legg til en i SG-appen, og trykk "Hent på nytt" i innstillingene til SG LEDDim.',
  });
  assert.deepEqual(en.pair.sg3OtherGuide, {
    addFirst: 'Add the device in the SG app first.',
    near: 'Keep Homey close to the SG Smart 3.0 devices. The search takes about 10 seconds.',
    dimmer: 'It needs a LEDDim Smart 3.0 or 2-pole 3.0 in the same home.',
  });
  assert.deepEqual(no.pair.sg3OtherGuide, {
    addFirst: 'Legg til enheten i SG-appen først.',
    near: 'Ha Homey nær SG Smart 3.0-enhetene. Søket tar rundt 10 sekunder.',
    dimmer: 'Den trenger en LEDDim Smart 3.0 eller 2-pol 3.0 i samme hjem.',
  });
  // The same words as the thermostat's where they say the same.
  for (const locale of [en, no]) {
    assert.equal(locale.pair.sg3OtherGuide.near, locale.pair.sg3ThermostatGuide.near);
    assert.equal(locale.pair.sg3Other.none.replace('__product__', 'HeatReg Smart 3.0'), locale.pair.sg3Thermostat.none);
    assert.equal(locale.pair.sg3Other.allAdded.replace('__product__', 'HeatReg Smart 3.0'), locale.pair.sg3Thermostat.allAdded);
  }
});

test('the manifests: LEDDim Smart Pill 3.0 a light with dim, Smart Plug 3.0 a socket without; the guide and the list, no settings, the device of the dimmers', () => {
  const app = JSON.parse(read('app.json'));
  const expected = {
    sg3_pill: {
      name: 'LEDDim Smart Pill 3.0', class: 'light', capabilities: ['onoff', 'dim', ...SIGNAL], Driver: SG3PillDriver,
    },
    sg3_plug: {
      name: 'Smart Plug 3.0', class: 'socket', capabilities: ['onoff', ...SIGNAL], Driver: SG3PlugDriver,
    },
  };
  const dimmer = JSON.parse(read('drivers/sg3_dimmer/driver.compose.json'));
  for (const [driver, want] of Object.entries(expected)) {
    const manifest = JSON.parse(read(`drivers/${driver}/driver.compose.json`));
    assert.deepEqual(manifest.name, { en: want.name, no: want.name }, driver);
    assert.equal(manifest.class, want.class, driver);
    assert.deepEqual(manifest.capabilities, want.capabilities, driver);
    assert.deepEqual(manifest.capabilitiesOptions, dimmer.capabilitiesOptions, driver);
    assert.deepEqual(manifest.platforms, ['local']);
    assert.deepEqual(manifest.connectivity, ['ble']);
    assert.deepEqual(manifest.pair, [
      { id: 'guide', options: { product: want.name }, navigation: { next: 'list_devices' } },
      { id: 'list_devices', template: 'list_devices', navigation: { prev: 'guide', next: 'add_devices' } },
      { id: 'add_devices', template: 'add_devices' },
    ], driver);
    assert.equal(manifest.settings, undefined);
    assert.ok(!fs.existsSync(path.join(ROOT, `drivers/${driver}/driver.settings.compose.json`)));
    assert.equal(require(`../drivers/${driver}/device`), SG3Device, driver);
    // What the driver lists: its own id, and for each of its products no
    // capability its manifest lacks.
    assert.equal(want.Driver.LISTING.driver, driver);
    const listed = sg3PairingDevices(accountWith(ALL), new Set(), [], want.Driver.LISTING).devices;
    assert.deepEqual(listed.map((one) => one.store.sg3Type).sort(),
      Object.keys(SG3_PRODUCTS).map(Number).filter((type) => SG3_PRODUCTS[type].driver === driver).sort(), driver);
    for (const one of listed) {
      for (const capability of one.capabilities) assert.ok(manifest.capabilities.includes(capability), `${driver} ${one.store.sg3Type} ${capability}`);
    }
    assert.equal(new want.Driver({ homey: fake.fakeHomey({}) })._pairing().tokens.product, want.name);
    const built = app.drivers.find((one) => one.id === driver);
    assert.ok(built, `${driver} in app.json`);
    assert.equal(built.class, want.class);
    assert.deepEqual(built.capabilities, want.capabilities);
    assert.deepEqual(built.pair[0].options, { product: want.name });
    assert.equal(built.settings, undefined);
  }
  // LEDDim Smart 3.0 is as it was.
  assert.deepEqual(dimmer.name, { en: 'LEDDim Smart 3.0', no: 'LEDDim Smart 3.0' });
  assert.deepEqual(dimmer.capabilities, ['onoff', 'dim', ...SIGNAL]);
  assert.equal(dimmer.pair[0].options, undefined);
});

test('the pictures and the icon are those of LEDDim Smart Pill and of Smart Plug, as files of the driver\'s own', () => {
  for (const [driver, from] of [['sg3_pill', 'sg_pill'], ['sg3_plug', 'sg_plug']]) {
    for (const file of ['assets/icon.svg', 'assets/images/small.png', 'assets/images/large.png', 'assets/images/xlarge.png', 'assets/guide/guide.png']) {
      assert.ok(fs.readFileSync(path.join(ROOT, 'drivers', driver, file)).equals(fs.readFileSync(path.join(ROOT, 'drivers', from, file))), `${driver} ${file}`);
      assert.equal(fs.statSync(path.join(ROOT, 'drivers', driver, file)).mode & 0o777, 0o644, `${driver} ${file}`);
    }
  }
});

test('the guide: one view for both drivers, the title from the manifest, its points from the SG account as in LEDDim Smart 3.0', () => {
  const guide = read('drivers/sg3_pill/pair/guide.html');
  assert.equal(read('drivers/sg3_plug/pair/guide.html'), guide);
  assert.ok(guide.includes('if (options && options.product) Homey.setTitle(options.product);'));
  for (const key of Object.keys(en.pair.sg3OtherGuide)) assert.ok(guide.includes(`Homey.__('pair.sg3OtherGuide.${key}')`), key);
  for (const key of ['loginFirst', 'fetchAgain', 'closeApp', 'names']) assert.ok(guide.includes(`Homey.__('pair.sg3Guide.${key}')`), key);
  assert.doesNotMatch(guide, /sg3ThermostatGuide|thermostat/i);
  // The points in the order shown.
  assert.deepEqual([...guide.matchAll(/<li data-step="(\w+)"/g)].map((m) => m[1]), ['addFirst', 'account', 'closeApp', 'dimmer', 'near', 'names']);
  assert.ok(guide.includes("Homey.emit('account')"));
});

test('the settings page says where each product in the SG account is added: by the name of its driver', async () => {
  const account = await fetchedAccount([home(HOME_KEY,
    [node(0x0003, 3080), node(0x0005, 3023), node(0x0006, 3026), node(0x0007, 3007), node(0x0009, 3016), node(0x000a, 3002)])]);
  const groups = account.summary().homes[0].sg3Groups;
  assert.deepEqual(Object.fromEntries(groups.map((group) => [group.product, group.driver])), {
    'LEDDim Smart 3.0': 'LEDDim Smart 3.0',
    'LEDDim Smart Master 3.0': 'LEDDim Smart 3.0',
    'LEDDim Smart Pill 3.0': 'LEDDim Smart Pill 3.0',
    'LEDDim Smart Pill Micro 3.0': 'LEDDim Smart Pill 3.0',
    'Smart Pill ON-OFF Micro 3.0': 'LEDDim Smart Pill 3.0',
    'Smart Plug 3.0': 'Smart Plug 3.0',
  });
  for (const group of groups) assert.equal(group.state, 'add', group.product);
});

test('the wall switch cards are for LEDDim Smart Pill 3.0 too, by dim: not for Smart Plug 3.0, whose driver is not in the filter', () => {
  const app = JSON.parse(read('app.json'));
  for (const cardId of ['sg_wall_on', 'sg_wall_off']) {
    const { filter } = app.flow.triggers.find((card) => card.id === cardId).args[0];
    assert.equal(filter, 'driver_id=sg_mesh|sg3_dimmer|sg3_pill&capabilities=dim', cardId);
    assert.equal(JSON.parse(read(`.homeycompose/flow/triggers/${cardId}.json`)).args[0].filter, filter);
  }
});
