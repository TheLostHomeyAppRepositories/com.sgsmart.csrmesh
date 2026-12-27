'use strict';

// What the SG Smart 3.0 switches send, in the log (lib/sg3/switch-log.js):
// Smart Wireless, Smart Switch and Smart Switch DK are not added in Homey,
// but while the 3.0 link is up each message from one is a line: the switch's
// type and address, whether it went to a device, a group or all, the opcode,
// the length and the content. Also a message that is not read. At most 20
// lines a minute. Never a key, a name or a Bluetooth address, and nothing is
// sent to a switch. Whether a switch sends from more addresses than its own
// is assumed, not tried with a device. Made-up home key, names and
// addresses; the specification's sample keys.

const test = require('node:test');
const assert = require('node:assert/strict');

const fake = require('../helpers/fake-homey');

fake.install();

const { EventEmitter } = require('events');

const SGSmartApp = require('../../app');
const { SgAccount } = require('../../lib/account');
const { SG3_PRODUCTS, SG3_SWITCHES } = require('../../lib/sgProducts');
const { Sg3Controller } = require('../../lib/sg3/controller');
const {
  CONTENT_MAX, LINES_PER_MINUTE, PART_WAIT_MS, SwitchLog, destinationOf,
} = require('../../lib/sg3/switch-log');
const { encodeAccessMessage } = require('../../lib/sigmesh/access');
const { encodeMeshMessage } = require('../../lib/sigmesh/message');
const { decodeNetworkPdu, encodeNetworkPdu } = require('../../lib/sigmesh/network');
const { SimulatedSgNode } = require('./simulated-node');
const { advert, fakeHomey } = require('./fake-homey');

const hex = (s) => Buffer.from(s, 'hex');
const NET_KEY = '7dd7364cd842ad18c17c2b820c84c3d6';
const APP_KEY = '63964771734fbd76e3b40519d1d94a48';
const OTHER_APP_KEY = '0f1e2d3c4b5a69788796a5b4c3d2e1f0';
const HOME_KEY = '0a1b2c3d4e5f';
const HOMEY = 0x7f9a;
const SG_COMMAND = 0xe00ee8; // E0 E8 0E on air
const SG_STATUS = 0xf00ee8; // F0 E8 0E on air

test('the switch types: Smart Wireless, Smart Switch and Smart Switch DK; none is a product this build adds', () => {
  assert.deepEqual(SG3_SWITCHES, { 3018: 'Smart Wireless', 3019: 'Smart Switch', 3020: 'Smart Switch DK' });
  for (const type of Object.keys(SG3_SWITCHES)) assert.ok(!Object.prototype.hasOwnProperty.call(SG3_PRODUCTS, type), type);
});

// ------------------------------------------------------------ the account

async function fetched(homes, devicesInHomey = []) {
  const app = { logs: [], log(...args) { this.logs.push(args.join(' ')); }, error() {}, _devices: () => devicesInHomey };
  app.homey = fake.fakeHomey(app);
  app.account = new SgAccount(app, { fetch: async () => ({ homes, loggedOut: true }) });
  await app.account.login('made-up@example.invalid', 'made-up');
  return app;
}

const node = (meshId, type, extra = {}) => ({
  meshId, type, name: `Made-up ${meshId}`, certain: true, ...extra,
});
const home = (devices, extra = {}) => ({
  homeKey: HOME_KEY, passphrase: null, netKey: NET_KEY, appKey: APP_KEY, locationId: null, devices, ...extra,
});

test('the account: the switches of the home of the 3.0 network, with their type and how many addresses are taken as theirs; no names', async () => {
  const app = await fetched([home([
    node(0x0003, 3080),
    node(0x0007, 3019), // the next device is 4 addresses on
    node(0x000b, 3018), // the next is the one after it
    node(0x000c, 3026),
    node(0x0010, 3020), // the last: 4 at most
    node(0x8020, 3019), // outside the node range
    node(0x0020, 3019, { certain: false }), // no id of its own
    node(0x0030, 3080),
  ])]);
  assert.deepEqual(app.account.sg3Switches(), [
    { meshId: 0x0007, type: 3019, span: 4 },
    { meshId: 0x000b, type: 3018, span: 1 },
    { meshId: 0x0010, type: 3020, span: 4 },
  ]);
  // The network is as before: the switches are not its devices.
  assert.deepEqual(app.account.sg3Network().devices.map((device) => device.meshId), [0x0003, 0x000c, 0x0030]);
});

test('the account: only a 3.0 device after the switch ends its addresses, and they never go past the node range', async () => {
  const app = await fetched([home([
    node(0x0003, 3080),
    node(0x0007, 3019),
    node(0x0008, 1080), // not 3.0: its id is not an address in this mesh
    node(0x7f7e, 3018), // two addresses left in the node range
  ])]);
  assert.deepEqual(app.account.sg3Switches(), [
    { meshId: 0x0007, type: 3019, span: 4 },
    { meshId: 0x7f7e, type: 3018, span: 2 },
  ]);
});

test('the account: no switches without a 3.0 network, in a home that is not the network\'s, or before a fetch', async () => {
  const alone = await fetched([home([node(0x0007, 3019), node(0x0008, 3018)])]);
  assert.equal(alone.account.sg3Network(), null, 'a switch does not make a network');
  assert.deepEqual(alone.account.sg3Switches(), []);
  const two = await fetched([
    home([node(0x0003, 3080), node(0x0007, 3019)]),
    home([node(0x0004, 3080), node(0x0009, 3020)], { homeKey: 'ffeeddccbbaa' }),
  ]);
  assert.deepEqual(two.account.sg3Switches(), [{ meshId: 0x0007, type: 3019, span: 4 }], 'the first home is the network');
  const app = { log() {}, error() {}, _devices: () => [] };
  app.homey = fake.fakeHomey(app);
  assert.deepEqual(new SgAccount(app, { fetch: async () => ({ homes: [] }) }).sg3Switches(), []);
});

// ------------------------------------------------------------ the lines

function switchLog({ switches = [{ meshId: 0x0007, type: 3019, span: 4 }], inHomey = [0x0003] } = {}) {
  const lines = [];
  const clock = { at: 1000000 };
  const log = new SwitchLog({
    ownAddress: HOMEY, inHomey: () => inHomey, now: () => clock.at, log: (line) => lines.push(line),
  });
  log.update(switches);
  lines.length = 0; // the line about how many switches there are has its own test
  return { log, lines, clock };
}

test('where a message went: a device, in Homey or not, or Homey itself; a group; all', () => {
  const own = { ownAddress: HOMEY, inHomey: [0x0003] };
  assert.equal(destinationOf(0x0003, own), 'to a device (0x0003, in Homey)');
  assert.equal(destinationOf(0x0005, own), 'to a device (0x0005)');
  assert.equal(destinationOf(HOMEY, own), 'to a device (0x7f9a, Homey)');
  assert.equal(destinationOf(0x7fff, own), 'to a device (0x7fff)');
  assert.equal(destinationOf(0xc001, own), 'to a group (0xc001)');
  assert.equal(destinationOf(0xfffe, own), 'to a group (0xfffe)');
  assert.equal(destinationOf(0x8000, own), 'to a group (0x8000)');
  assert.equal(destinationOf(0xffff, own), 'to all (0xffff)');
  assert.equal(destinationOf(0x0000, own), 'to no address (0x0000)');
});

test('a line per message from a switch: its type and address, where it went, the opcode, the length and the content', () => {
  const { log, lines } = switchLog();
  assert.equal(log.note(0x0007, 0x0003, { kind: 'access', opcode: SG_COMMAND, parameters: hex('07a1030003640fffffffff') }), true);
  assert.equal(log.note(0x0007, 0xc001, { kind: 'access', opcode: SG_STATUS, parameters: hex('41') }), true);
  assert.equal(log.note(0x0007, 0xffff, { kind: 'access', opcode: 0x8204, parameters: Buffer.alloc(0) }), true);
  assert.deepEqual(lines, [
    'switch type 3019 at 0x0007: to a device (0x0003, in Homey), op e0e80e, 11 byte(s): 07a1030003640fffffffff',
    'switch type 3019 at 0x0007: to a group (0xc001), op f0e80e, 1 byte(s): 41',
    'switch type 3019 at 0x0007: to all (0xffff), op 8204, 0 byte(s)',
  ]);
});

test('a message that is not read is a line too: a control message with its content, and one that does not open with why and its length', () => {
  const { log, lines } = switchLog();
  log.note(0x0007, 0x0003, { kind: 'control', opcode: 0x0a, parameters: hex('0003e8'), length: 4 });
  log.note(0x0007, 0x0003, { kind: 'control', opcode: null, parameters: null, length: 9 });
  log.note(0x0007, 0xc001, { kind: 'unreadable', reason: 'AID does not match our AppKey', length: 12 });
  assert.deepEqual(lines, [
    'switch type 3019 at 0x0007: to a device (0x0003, in Homey), control 0x0a, 3 byte(s): 0003e8',
    'switch type 3019 at 0x0007: to a device (0x0003, in Homey), control segmented, not read, 9 byte(s)',
    'switch type 3019 at 0x0007: to a group (0xc001), not read (AID does not match our AppKey), 12 byte(s) encrypted',
  ]);
});

test('an address after the switch\'s own, up to the next device, is taken as the switch\'s and said; any other sender gives no line', () => {
  const { log, lines } = switchLog({ switches: [{ meshId: 0x0007, type: 3019, span: 4 }, { meshId: 0x000b, type: 3018, span: 1 }] });
  assert.equal(log.note(0x0009, 0xffff, { kind: 'access', opcode: SG_STATUS, parameters: hex('41') }), true);
  assert.equal(log.note(0x000b, 0xffff, { kind: 'access', opcode: SG_STATUS, parameters: hex('42') }), true);
  for (const src of [0x0003, 0x0006, 0x000c, HOMEY]) {
    assert.equal(log.note(src, 0xffff, { kind: 'access', opcode: SG_STATUS, parameters: hex('43') }), false, String(src));
  }
  assert.deepEqual(lines, [
    'switch type 3019 at 0x0007 (from 0x0009): to all (0xffff), op f0e80e, 1 byte(s): 41',
    'switch type 3018 at 0x000b: to all (0xffff), op f0e80e, 1 byte(s): 42',
  ]);
  assert.equal(log.sentBySwitch(0x0009), true);
  assert.equal(log.sentBySwitch(0x000c), false);
});

test('an address after the switch\'s own that is a device in Homey is that device, not the switch', () => {
  const { log, lines } = switchLog({ inHomey: [0x0003, 0x0008] });
  assert.equal(log.note(0x0008, 0xffff, { kind: 'access', opcode: SG_STATUS, parameters: hex('41') }), false);
  assert.equal(log.sentBySwitch(0x0008), false);
  assert.equal(log.sentBySwitch(0x0009), true);
  assert.equal(log.sentBySwitch(0x0007), true);
  assert.deepEqual(lines, []);
});

test('a control message that is not read is shown with its bytes, and a message in parts that does not open says so', () => {
  const { log, lines } = switchLog();
  log.note(0x0007, 0x0003, {
    kind: 'control', opcode: null, parameters: null, raw: hex('80a1b2c3d4'), length: 5,
  });
  log.note(0x0007, 0xc001, {
    kind: 'unreadable', reason: 'TransMIC does not verify', length: 7, segmented: true,
  });
  assert.deepEqual(lines, [
    'switch type 3019 at 0x0007: to a device (0x0003, in Homey), control segmented, not read, 5 byte(s): 80a1b2c3d4',
    'switch type 3019 at 0x0007: to a group (0xc001), not read (TransMIC does not verify), in parts, the last 7 byte(s) encrypted',
  ]);
});

const part = (seqAuth) => ({ kind: 'incomplete', length: 16, seqAuth });
const whole = (seqAuth, byte = '41') => ({
  kind: 'access', opcode: SG_STATUS, parameters: hex(byte), seqAuth,
});

test('a message in parts is one line when it is whole, and its parts are none', () => {
  const { log, lines } = switchLog();
  assert.equal(log.note(0x0007, 0xffff, part(0x100)), true);
  assert.equal(log.note(0x0007, 0xffff, part(0x100)), true);
  assert.deepEqual(lines, []);
  log.note(0x0007, 0xffff, whole(0x100));
  assert.deepEqual(lines, ['switch type 3019 at 0x0007: to all (0xffff), op f0e80e, 1 byte(s): 41']);
  log.flush({ all: true });
  assert.equal(lines.length, 1, 'nothing left to give up');
  assert.deepEqual(log.counts(), { messages: 1, notLogged: 0 });
});

test('a message in parts that never gets whole is a line: 10 s after its last part, with the next message in from anyone, or at once when a newer one starts', () => {
  const { log, lines, clock } = switchLog();
  log.note(0x0007, 0xc001, part(0x100));
  log.note(0x0007, 0xc001, part(0x100));
  clock.at += PART_WAIT_MS - 1;
  log.note(0x0003, 0xffff, whole(0x50)); // a dimmer: not a switch, but time is looked at
  // Another message from the switch, not in parts, does not end the wait.
  log.note(0x0007, 0xffff, whole(0x180, '42'));
  assert.deepEqual(lines, ['switch type 3019 at 0x0007: to all (0xffff), op f0e80e, 1 byte(s): 42']);
  clock.at += 1;
  log.note(0x0003, 0xffff, whole(0x51));
  assert.deepEqual(lines.slice(1), [
    'switch type 3019 at 0x0007: to a group (0xc001), a message in parts that never got whole, 2 part(s) heard, 32 byte(s) encrypted',
  ]);
  // A newer message in parts from the same sender: the one before is given up at once.
  log.note(0x0008, 0xffff, part(0x200));
  log.note(0x0008, 0xffff, part(0x210));
  assert.deepEqual(lines.slice(2), [
    'switch type 3019 at 0x0007 (from 0x0008): to all (0xffff), a message in parts that never got whole, 1 part(s) heard, 16 byte(s) encrypted',
  ]);
  log.note(0x0008, 0xffff, whole(0x210, '43'));
  assert.equal(lines.length, 4);
  assert.match(lines[3], /: 43$/);
  assert.deepEqual(log.counts(), { messages: 4, notLogged: 0 });
});

test('a message in parts that does not open ends the wait for it, and the link going down gives up what is left', () => {
  const { log, lines } = switchLog();
  log.note(0x0007, 0xffff, part(0x100));
  log.note(0x0007, 0xffff, {
    kind: 'unreadable', reason: 'TransMIC does not verify', length: 7, segmented: true, seqAuth: 0x100, done: true,
  });
  log.flush({ all: true });
  assert.equal(lines.length, 1);
  log.note(0x0007, 0xffff, part(0x300));
  log.flush();
  assert.equal(lines.length, 1, 'not yet');
  log.flush({ all: true });
  assert.deepEqual(lines.slice(1), [
    'switch type 3019 at 0x0007: to all (0xffff), a message in parts that never got whole, 1 part(s) heard, 16 byte(s) encrypted',
  ]);
});

// A part that adds nothing to the message being put together: one heard
// before, or one of another message.
const notTaken = (seqAuth, reason) => ({
  kind: 'unreadable', reason, length: 16, segmented: true, seqAuth, done: false,
});

test('a part that comes once more has no line of its own, and the message it is a part of is still one line', () => {
  const { log, lines } = switchLog();
  log.note(0x0007, 0xffff, part(0x100));
  assert.equal(log.note(0x0007, 0xffff, notTaken(0x100, 'segment 0 already received')), true);
  assert.deepEqual(lines, [], 'no line for the part that came again');
  log.note(0x0007, 0xffff, whole(0x100));
  assert.deepEqual(lines, ['switch type 3019 at 0x0007: to all (0xffff), op f0e80e, 1 byte(s): 41']);
  log.flush({ all: true });
  assert.equal(lines.length, 1, 'the parts were kept until the message was whole');
  assert.deepEqual(log.counts(), { messages: 1, notLogged: 0 });
});

test('a part that comes once more does not use the lines of the minute, and a message that never gets whole still counts its parts once', () => {
  const { log, lines } = switchLog();
  log.note(0x0007, 0xc001, part(0x100));
  for (let i = 0; i < LINES_PER_MINUTE + 5; i += 1) log.note(0x0007, 0xc001, notTaken(0x100, 'segment 0 already received'));
  assert.deepEqual(lines, []);
  log.flush({ all: true });
  assert.deepEqual(lines, [
    'switch type 3019 at 0x0007: to a group (0xc001), a message in parts that never got whole, 1 part(s) heard, 16 byte(s) encrypted',
  ]);
  assert.deepEqual(log.counts(), { messages: 1, notLogged: 0 });
});

test('a part of an older message is a line, and does not end the wait for the message being put together', () => {
  const { log, lines } = switchLog();
  log.note(0x0007, 0xffff, part(0x200));
  log.note(0x0007, 0xc001, notTaken(0x100, 'segment of an older message'));
  assert.deepEqual(lines, [
    'switch type 3019 at 0x0007: to a group (0xc001), not read (segment of an older message), in parts, the last 16 byte(s) encrypted',
  ]);
  log.note(0x0007, 0xffff, part(0x200));
  log.flush({ all: true });
  assert.deepEqual(lines.slice(1), [
    'switch type 3019 at 0x0007: to all (0xffff), a message in parts that never got whole, 2 part(s) heard, 32 byte(s) encrypted',
  ]);
});

test('a part that makes the message whole 10 s or more after the one before gives the whole line only', () => {
  const { log, lines, clock } = switchLog();
  log.note(0x0007, 0xffff, part(0x100));
  log.note(0x0008, 0xc001, part(0x300)); // another sender's, also waiting
  clock.at += PART_WAIT_MS + 5;
  log.note(0x0007, 0xffff, part(0x100)); // a late part: the message is still being put together
  assert.deepEqual(lines, [
    'switch type 3019 at 0x0007 (from 0x0008): to a group (0xc001), a message in parts that never got whole, 1 part(s) heard, 16 byte(s) encrypted',
  ], 'only the other sender\'s is given up');
  clock.at += PART_WAIT_MS + 5;
  log.note(0x0007, 0xffff, whole(0x100));
  assert.deepEqual(lines.slice(1), ['switch type 3019 at 0x0007: to all (0xffff), op f0e80e, 1 byte(s): 41']);
  log.flush({ all: true });
  assert.equal(lines.length, 2);
  assert.deepEqual(log.counts(), { messages: 2, notLogged: 0 });
});

test('a part that comes once more 10 s or more after the one before keeps the message waiting, 10 s more', () => {
  const { log, lines, clock } = switchLog();
  log.note(0x0007, 0xffff, part(0x100));
  clock.at += PART_WAIT_MS + 5;
  log.note(0x0007, 0xffff, notTaken(0x100, 'segment 0 already received'));
  assert.deepEqual(lines, []);
  clock.at += PART_WAIT_MS - 1;
  log.flush();
  assert.deepEqual(lines, [], 'not yet');
  clock.at += 1;
  log.flush();
  assert.deepEqual(lines, [
    'switch type 3019 at 0x0007: to all (0xffff), a message in parts that never got whole, 1 part(s) heard, 16 byte(s) encrypted',
  ]);
});

test('the first part of a newer message 10 s or more after the one before gives up the older message once, and the newer one still gets whole', () => {
  const { log, lines, clock } = switchLog();
  log.note(0x0007, 0xc001, part(0x100));
  clock.at += PART_WAIT_MS;
  log.note(0x0007, 0xffff, part(0x200));
  assert.deepEqual(lines, [
    'switch type 3019 at 0x0007: to a group (0xc001), a message in parts that never got whole, 1 part(s) heard, 16 byte(s) encrypted',
  ], 'one line for the older message');
  assert.deepEqual(log.counts(), { messages: 1, notLogged: 0 });
  log.note(0x0007, 0xffff, part(0x200));
  log.note(0x0007, 0xffff, whole(0x200, '44'));
  assert.deepEqual(lines.slice(1), ['switch type 3019 at 0x0007: to all (0xffff), op f0e80e, 1 byte(s): 44']);
  log.flush({ all: true });
  assert.equal(lines.length, 2, 'nothing left to give up');
  assert.deepEqual(log.counts(), { messages: 2, notLogged: 0 });
});

test('a clock set back does not give up a message in parts: the wait starts again, and one made whole then is one line', () => {
  const { log, lines, clock } = switchLog();
  log.note(0x0007, 0xffff, part(0x100));
  clock.at -= 1;
  log.note(0x0007, 0xffff, whole(0x100));
  assert.deepEqual(lines, ['switch type 3019 at 0x0007: to all (0xffff), op f0e80e, 1 byte(s): 41']);
  // With a message from another node in between: still waiting, 10 s from then.
  log.note(0x0007, 0xc001, part(0x200));
  clock.at -= 5000;
  log.note(0x0003, 0xffff, whole(0x50));
  assert.equal(lines.length, 1, 'not given up');
  clock.at += PART_WAIT_MS - 1;
  log.flush();
  assert.equal(lines.length, 1, 'not yet');
  clock.at += 1;
  log.flush();
  assert.deepEqual(lines.slice(1), [
    'switch type 3019 at 0x0007: to a group (0xc001), a message in parts that never got whole, 1 part(s) heard, 16 byte(s) encrypted',
  ]);
});

test('the devices in Homey cannot be read: the lines come without "in Homey", and still at most 20 a minute', () => {
  const lines = [];
  const log = new SwitchLog({
    ownAddress: HOMEY, inHomey: () => { throw new Error('made-up'); }, now: () => 1000000, log: (line) => lines.push(line),
  });
  log.update([{ meshId: 0x0007, type: 3019, span: 4 }]);
  lines.length = 0;
  for (let n = 0; n < 25; n += 1) log.note(0x0008, 0x0003, { kind: 'access', opcode: SG_STATUS, parameters: Buffer.from([n]) });
  assert.equal(lines.length, 20);
  assert.equal(lines[0], 'switch type 3019 at 0x0007 (from 0x0008): to a device (0x0003), op f0e80e, 1 byte(s): 00');
});

test('a long content is cut, with how many bytes more', () => {
  const { log, lines } = switchLog();
  log.note(0x0007, 0xffff, { kind: 'access', opcode: SG_STATUS, parameters: Buffer.alloc(CONTENT_MAX + 7, 0x5a) });
  assert.equal(lines[0], `switch type 3019 at 0x0007: to all (0xffff), op f0e80e, ${CONTENT_MAX + 7} byte(s): ${'5a'.repeat(CONTENT_MAX)} (and 7 more)`);
});

test('at most 20 lines in any minute: the rest are counted, and the next line says how many before it had none', () => {
  const { log, lines, clock } = switchLog();
  const press = (n) => log.note(0x0007, 0xffff, { kind: 'access', opcode: SG_STATUS, parameters: Buffer.from([n]) });
  assert.equal(LINES_PER_MINUTE, 20);
  for (let n = 0; n < 27; n += 1) {
    clock.at += 1000;
    assert.equal(press(n), true, 'counted as a switch\'s also when it has no line');
  }
  assert.equal(lines.length, 20);
  assert.match(lines[19], /: 13$/);
  assert.deepEqual(log.counts(), { messages: 27, notLogged: 7 });
  clock.at += 34000; // the first line is a minute old, the second is not
  press(0x30);
  assert.deepEqual(lines.slice(20), [
    'switch type 3019 at 0x0007: to all (0xffff), op f0e80e, 1 byte(s): 30; 7 message(s) before it had no line (at most 20 lines a minute)',
  ]);
  for (let n = 0; n < 30; n += 1) press(n);
  assert.equal(lines.length, 21, 'one line became a minute old, so one line');
  // Long after: the count is said with the next line, whenever it comes.
  clock.at += 7200000;
  press(0x31);
  assert.equal(lines[21], 'switch type 3019 at 0x0007: to all (0xffff), op f0e80e, 1 byte(s): 31; 30 message(s) before it had no line (at most 20 lines a minute)');
  clock.at += 61000;
  press(0x32);
  assert.match(lines[22], /: 32$/, 'nothing left out, nothing said');
  assert.deepEqual(log.counts(), { messages: 60, notLogged: 37 });
});

test('the minute is any 60 s, not one that starts with the first line', () => {
  const { log, lines, clock } = switchLog();
  const press = () => log.note(0x0007, 0xffff, { kind: 'access', opcode: SG_STATUS, parameters: hex('41') });
  const at = [];
  const pressAt = (ms) => {
    clock.at = 1000000 + ms;
    const before = lines.length;
    press();
    if (lines.length > before) at.push(ms);
  };
  pressAt(0);
  for (let n = 0; n < 19; n += 1) pressAt(59000);
  for (let n = 0; n < 20; n += 1) pressAt(60000);
  for (let n = 0; n < 20; n += 1) pressAt(118999);
  for (const from of at) {
    assert.ok(at.filter((ms) => ms >= from && ms < from + 60000).length <= 20, `from ${from}: ${at.join(' ')}`);
  }
  assert.equal(lines.length, 21, 'the 20, and one when the first was a minute old');
});

test('a clock set back does not stop the lines', () => {
  const { log, lines, clock } = switchLog();
  const press = () => log.note(0x0007, 0xffff, { kind: 'access', opcode: SG_STATUS, parameters: hex('41') });
  for (let n = 0; n < 25; n += 1) press();
  assert.equal(lines.length, 20);
  clock.at -= 3600000;
  press();
  assert.equal(lines.length, 21);
  assert.match(lines[20], /: 41; 5 message\(s\) before it had no line/);
});

test('the switches change with a fetch: said once when the number changes, and never an address', () => {
  const { log, lines } = switchLog({ switches: [] });
  assert.deepEqual(lines, []);
  log.update([{ meshId: 0x0007, type: 3019, span: 4 }, { meshId: 0x000b, type: 3018, span: 1 }]);
  log.update([{ meshId: 0x0007, type: 3019, span: 4 }, { meshId: 0x000b, type: 3018, span: 1 }]);
  assert.deepEqual(lines, ['switches in the SG account: 2 (were 0); each message heard from one is a line here while the link is up, at most 20 a minute']);
  assert.doesNotMatch(lines[0], /0x0007|0x000b/);
  log.update(null);
  assert.equal(lines.length, 2);
  assert.equal(log.sentBySwitch(0x0007), false);
});

// ------------------------------------------------------------ on a link

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const switchLines = (logs) => logs.filter((line) => line.startsWith('switch type '));

function setUp(extra = {}) {
  const proxyNode = new SimulatedSgNode({
    netKey: hex(NET_KEY), appKey: hex(APP_KEY), address: 0x0003, on: true, level: 40, statusGroup: 0xffff,
  });
  const wall = new SimulatedSgNode({
    netKey: hex(NET_KEY), appKey: hex(APP_KEY), address: 0x0007, via: proxyNode, statusGroup: 0xffff,
  });
  const homey = fakeHomey({ adverts: (calls) => [advert(proxyNode, { calls })] });
  homey.devices.push(0x0003);
  const logs = [];
  const controller = new Sg3Controller({
    homey,
    network: { netKey: NET_KEY, appKey: APP_KEY, addresses: [0x0003, 0x0007] },
    switches: [{ meshId: 0x0007, type: 3019, span: 4 }],
    deviceAddresses: () => homey.devices,
    log: (line) => logs.push(line),
    randomInt: () => 0,
    ...extra,
  });
  return {
    homey, proxyNode, wall, controller, logs,
  };
}

test('on a link: what a switch sends to a device, a group and all is logged with its content, without "Detailed logging"; nothing is sent to it', async () => {
  const {
    controller, proxyNode, wall, logs,
  } = setUp();
  await controller.setLevel(0x0003, 25); // a link
  // What the client has written so far, and what the switch has heard of it
  // (the switch hears every acknowledgement the client writes).
  const before = [proxyNode.frames.length, wall.received.length, wall.acksFromClient.length];
  wall.publish(0x0003, hex('07a1030003640fffffffff'), SG_COMMAND);
  wall.publish(0xc001, hex('41020304'));
  wall.publish(0xffff, hex('4201'));
  await settle();
  assert.deepEqual(switchLines(logs), [
    'switch type 3019 at 0x0007: to a device (0x0003, in Homey), op e0e80e, 11 byte(s): 07a1030003640fffffffff',
    'switch type 3019 at 0x0007: to a group (0xc001), op f0e80e, 4 byte(s): 41020304',
    'switch type 3019 at 0x0007: to all (0xffff), op f0e80e, 2 byte(s): 4201',
  ]);
  assert.deepEqual([proxyNode.frames.length, wall.received.length, wall.acksFromClient.length], before, 'nothing written to the link because of them');
  assert.ok(!logs.some((line) => line.startsWith('in: SG kind')), 'not the line of other SG messages as well');
  controller.logSummary();
  assert.ok(logs.some((line) => line.endsWith(', from switches 3 (0 without a line)')), logs.join('\n'));
  await controller.stop();
});

test('on a link: a message from a switch that does not open with the home\'s key, and a control message, are lines too', async () => {
  const { controller, proxyNode, wall, logs } = setUp();
  await controller.setLevel(0x0003, 25);
  const stranger = new SimulatedSgNode({
    netKey: hex(NET_KEY), appKey: hex(OTHER_APP_KEY), address: 0x0008, via: proxyNode, statusGroup: 0xffff,
  });
  stranger.publish(0xc001, hex('4102'));
  wall.sendAck(0x0003, { seqZero: 5, blockAck: 1 });
  await settle();
  assert.deepEqual(switchLines(logs), [
    'switch type 3019 at 0x0007 (from 0x0008): to a group (0xc001), not read (AID does not match our AppKey), 10 byte(s) encrypted',
    'switch type 3019 at 0x0007: to a device (0x0003, in Homey), control 0x00, 6 byte(s): 001400000001',
  ]);
  await controller.stop();
});

test('on a link: a dimmer\'s messages give no switch line, and without switches in the account there are none', async () => {
  const { controller, proxyNode, logs } = setUp();
  await controller.setLevel(0x0003, 25);
  proxyNode.localChange({ on: true, level: 30 });
  await settle();
  assert.deepEqual(switchLines(logs), []);
  controller.logSummary();
  assert.ok(!logs.some((line) => line.includes('from switches')), 'the summary is as before');
  await controller.stop();
  const none = setUp({ switches: [] });
  await none.controller.setLevel(0x0003, 25);
  none.wall.publish(0xffff, hex('4201'));
  await settle();
  assert.deepEqual(switchLines(none.logs), []);
  assert.ok(none.logs.some((line) => line.startsWith('in: SG kind 0x42')), 'as any other node\'s');
  await none.controller.stop();
});

test('on a link: a new fetch gives the switches as they are now', async () => {
  const { controller, wall, logs } = setUp({ switches: [] });
  await controller.setLevel(0x0003, 25);
  controller.updateSwitches([{ meshId: 0x0007, type: 3020, span: 1 }]);
  wall.publish(0xffff, hex('4201'));
  await settle();
  assert.deepEqual(switchLines(logs), ['switch type 3020 at 0x0007: to all (0xffff), op f0e80e, 2 byte(s): 4201']);
  await controller.stop();
});

test('no key or peripheral id in a line about a switch', async () => {
  const { controller, wall, logs } = setUp();
  await controller.setLevel(0x0003, 25);
  wall.publish(0xffff, hex('4201'));
  await settle();
  const about = logs.filter((line) => line.startsWith('switch'));
  for (const line of about) {
    assert.doesNotMatch(line, new RegExp(`${NET_KEY}|${APP_KEY}|proxy-a`, 'i'));
  }
  assert.equal(about.length, 2, 'how many switches there are, and the message');
  await controller.stop();
});

test('on a link: a device in Homey with an address right after a switch\'s is itself, with the line any other node has', async () => {
  const { homey, controller, proxyNode, logs } = setUp();
  await controller.setLevel(0x0003, 25);
  homey.devices.push(0x0008);
  const added = new SimulatedSgNode({
    netKey: hex(NET_KEY), appKey: hex(APP_KEY), address: 0x0008, via: proxyNode, statusGroup: 0xffff,
  });
  added.publish(0xffff, hex('4101'));
  await settle();
  assert.deepEqual(switchLines(logs), []);
  assert.ok(logs.includes('in: SG kind 0x41, 2 byte(s), from 0x0008 (in Homey) to 0xffff'), logs.join('\n'));
  await controller.stop();
});

// What publish() of the simulated node sends, as network PDUs: in parts
// when it is longer than one takes.
function pdusFrom(sender, dst, parameters) {
  return encodeMeshMessage({
    accessPayload: encodeAccessMessage({ opcode: SG_STATUS, parameters }),
    key: sender.appKey,
    keyKind: 'application',
    src: sender.address,
    dst,
    netKey: sender.netKey,
    ivIndex: sender.txIvIndex,
    ttl: sender.ttl,
    allocateSeq: () => sender.seq++,
    long: false,
  });
}

test('on a link: a message in parts is one line when it is whole; one that never gets whole is a line when a newer one starts, and when the link goes down', async () => {
  const { controller, wall, logs } = setUp();
  await controller.setLevel(0x0003, 25);
  const parameters = Buffer.alloc(20, 0x5a);
  const lost = pdusFrom(wall, 0xffff, parameters);
  assert.equal(lost.length, 3);
  wall.forward(0xffff, lost[0]); // the rest never comes
  await settle();
  assert.deepEqual(switchLines(logs), []);
  for (const pdu of pdusFrom(wall, 0xffff, parameters)) wall.forward(0xffff, pdu);
  await settle();
  assert.deepEqual(switchLines(logs), [
    'switch type 3019 at 0x0007: to all (0xffff), a message in parts that never got whole, 1 part(s) heard, 16 byte(s) encrypted',
    `switch type 3019 at 0x0007: to all (0xffff), op f0e80e, 20 byte(s): ${'5a'.repeat(20)}`,
  ]);
  const again = pdusFrom(wall, 0xc001, parameters);
  wall.forward(0xc001, again[0]);
  wall.forward(0xc001, again[1]);
  await settle();
  await controller.stop();
  assert.deepEqual(switchLines(logs).slice(2), [
    'switch type 3019 at 0x0007: to a group (0xc001), a message in parts that never got whole, 2 part(s) heard, 32 byte(s) encrypted',
  ]);
});

// A part once more, as its sender sends it again: the same part with a new SEQ.
function onceMore(sender, dst, pdu) {
  const net = decodeNetworkPdu({ networkKey: sender.netKey, ivIndex: sender.txIvIndex, pdu });
  return encodeNetworkPdu({
    networkKey: sender.netKey, ivIndex: sender.txIvIndex, ctl: false, ttl: sender.ttl, seq: sender.seq++, src: sender.address, dst, transportPdu: net.transportPdu,
  });
}

test('on a link: a part that comes once more gives no line, and the message is one line when it is whole', async () => {
  const { controller, wall, logs } = setUp();
  await controller.setLevel(0x0003, 25);
  const parameters = Buffer.alloc(20, 0x5a);
  const pdus = pdusFrom(wall, 0xffff, parameters);
  assert.equal(pdus.length, 3);
  wall.forward(0xffff, pdus[0]);
  wall.forward(0xffff, pdus[1]);
  wall.forward(0xffff, onceMore(wall, 0xffff, pdus[0]));
  wall.forward(0xffff, onceMore(wall, 0xffff, pdus[1]));
  await settle();
  assert.deepEqual(switchLines(logs), []);
  wall.forward(0xffff, pdus[2]);
  // And once more after it is whole: nothing either.
  wall.forward(0xffff, onceMore(wall, 0xffff, pdus[2]));
  await settle();
  assert.deepEqual(switchLines(logs), [`switch type 3019 at 0x0007: to all (0xffff), op f0e80e, 20 byte(s): ${'5a'.repeat(20)}`]);
  await controller.stop();
  assert.equal(switchLines(logs).length, 1, 'nothing left to give up when the link goes down');
});

test('on a link: a part of an older message is a line, and the newer message in parts is still one line when it is whole', async () => {
  const { controller, wall, logs } = setUp();
  await controller.setLevel(0x0003, 25);
  const older = pdusFrom(wall, 0xc001, Buffer.alloc(20, 0x11));
  const newer = pdusFrom(wall, 0xffff, Buffer.alloc(20, 0x22));
  wall.forward(0xffff, newer[0]);
  wall.forward(0xc001, onceMore(wall, 0xc001, older[1]));
  wall.forward(0xffff, newer[1]);
  wall.forward(0xffff, newer[2]);
  await settle();
  assert.deepEqual(switchLines(logs), [
    'switch type 3019 at 0x0007: to a group (0xc001), not read (segment of an older message), in parts, the last 16 byte(s) encrypted',
    `switch type 3019 at 0x0007: to all (0xffff), op f0e80e, 20 byte(s): ${'22'.repeat(20)}`,
  ]);
  await controller.stop();
  assert.equal(switchLines(logs).length, 2);
});

test('on a link: a message in parts that does not open says so, and a control message in parts is shown with its bytes', async () => {
  const { controller, proxyNode, wall, logs } = setUp();
  await controller.setLevel(0x0003, 25);
  const stranger = new SimulatedSgNode({
    netKey: hex(NET_KEY), appKey: hex(OTHER_APP_KEY), address: 0x0008, via: proxyNode, statusGroup: 0xffff,
  });
  for (const pdu of pdusFrom(stranger, 0xc001, Buffer.alloc(20, 0x5a))) stranger.forward(0xc001, pdu);
  wall.forward(0x0003, encodeNetworkPdu({
    networkKey: wall.netKey, ivIndex: wall.txIvIndex, ctl: true, ttl: wall.ttl, seq: wall.seq++, src: wall.address, dst: 0x0003, transportPdu: hex('8a00112233'),
  }));
  await settle();
  const lines = switchLines(logs);
  assert.match(lines[lines.length - 2], /^switch type 3019 at 0x0007 \(from 0x0008\): to a group \(0xc001\), not read \(.+\), in parts, the last \d+ byte\(s\) encrypted$/);
  assert.equal(lines[lines.length - 1], 'switch type 3019 at 0x0007: to a device (0x0003, in Homey), control segmented, not read, 5 byte(s): 8a00112233');
  await controller.stop();
});

test('on a link: what a switch sends to Homey\'s own address says so, and a HeatReg Smart 3.0 in Homey is "in Homey" too', async () => {
  const { controller, wall, logs } = setUp({ homeyAddresses: () => [0x0003, 0x0005] });
  await controller.setLevel(0x0003, 25);
  wall.publish(controller.address, hex('4201'));
  wall.publish(0x0005, hex('4301'));
  await settle();
  const own = `0x${controller.address.toString(16)}`;
  assert.deepEqual(switchLines(logs), [
    `switch type 3019 at 0x0007: to a device (${own}, Homey), op f0e80e, 2 byte(s): 4201`,
    'switch type 3019 at 0x0007: to a device (0x0005, in Homey), op f0e80e, 2 byte(s): 4301',
  ]);
  await controller.stop();
});

// ------------------------------------------------------------ the app

test('the app gives the controller the home\'s switches and every 3.0 device in Homey, and the switches again after a fetch', () => {
  const dimmer = { getSg3Address: () => 0x0003, getSg3HomeKey: () => HOME_KEY, canBeSg3Bridge: () => true };
  const heatReg = {
    getSg3Address: () => 0x0005, getSg3HomeKey: () => HOME_KEY, canBeSg3Bridge: () => false, sg3ListensOnly: () => true,
  };
  const app = Object.create(SGSmartApp.prototype);
  app.homey = fake.fakeHomey(app, { drivers: { getDrivers: () => ({ a: { getDevices: () => [dimmer, heatReg] } }) } });
  const logs = [];
  app.log = (line) => logs.push(line);
  app.error = () => {};
  let switches = [{ meshId: 0x0007, type: 3019, span: 4 }];
  app.account = {
    sg3Network: () => ({
      homeKey: HOME_KEY, netKey: NET_KEY, appKey: APP_KEY, devices: [], addresses: [0x0003, 0x0005, 0x0007], bridges: [0x0003],
    }),
    sg3Switches: () => switches,
  };
  const controller = app.sg3();
  assert.ok(controller instanceof EventEmitter);
  assert.deepEqual(controller.switchLog.switches, switches);
  assert.equal(controller.switchLog.ownAddress, controller.address);
  assert.deepEqual(controller.switchLog.inHomey(), [0x0003, 0x0005], 'also the thermostat, which the controller does not ask');
  assert.deepEqual(controller.deviceAddresses(), [0x0003]);
  switches = [{ meshId: 0x0007, type: 3019, span: 2 }, { meshId: 0x0009, type: 3020, span: 4 }];
  app._sg3Changed();
  assert.deepEqual(controller.switchLog.switches, switches);
  assert.ok(logs.some((line) => line.startsWith('[SG3] switches in the SG account: 2 (were 1)')), logs.join('\n'));
  controller.stop().catch(() => {});
});
