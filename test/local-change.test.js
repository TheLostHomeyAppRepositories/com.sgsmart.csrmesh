'use strict';

// "Turned on from the wall" and "Turned off from the wall": the Flow cards
// for a dimmer that was turned on or off from outside Homey. The rule
// (lib/localChange.js), the first generation dimmer that tells it of its
// commands and statuses (lib/SGDeviceBase.js), and the app that gives the
// dimmer the held link and triggers the card (app.js). A stand-in bridge;
// made-up ids, passphrase and location id.
// Run with: node --test test/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const fake = require('./helpers/fake-homey');

fake.install();

const { LocalChange, QUIET_MS } = require('../lib/localChange');
const SGMeshDevice = require('../lib/SGDeviceBase');
const SGGroupDevice = require('../drivers/sg_group/device');
const SGSmartApp = require('../app');

const LOC = 0x5a3c;
const START = 1_700_000_000_000;
const tick = async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

// ------------------------------------------------------------- the rule

function rule(options = {}) {
  const clock = { at: START };
  const local = new LocalChange({ now: () => clock.at, ...options });
  return { local, clock };
}

test('the rule: a status that says the opposite of the one before it, on a held link, is a change; the same again is none', () => {
  const { local, clock } = rule();
  assert.equal(local.status(false, { link: 1 }), null, 'the first is only where the next is counted from');
  clock.at += 1000;
  assert.equal(local.status(false, { link: 1 }), null);
  clock.at += 1000;
  assert.equal(local.status(true, { link: 1 }), 'on');
  assert.equal(local.status(true, { link: 1 }), null, 'the same status once more');
  clock.at += 1000;
  assert.equal(local.status(true, { link: 1 }), null);
  clock.at += 1000;
  assert.equal(local.status(false, { link: 1 }), 'off');
  assert.equal(local.status(false, { link: 1 }), null);
});

test('the rule: without a held link nothing is a change, and the first status on a new link is only where the next is counted from', () => {
  const { local, clock } = rule();
  local.status(false);
  clock.at += 1000;
  assert.equal(local.status(true), null, 'no link held');
  assert.equal(local.status(false, { link: null }), null);
  local.status(false, { link: 1 });
  clock.at += 1000;
  assert.equal(local.status(true, { link: 2 }), null, 'changed while the link was down');
  clock.at += 1000;
  assert.equal(local.status(false, { link: 2 }), 'off', 'and counted from there');
  // A status read with no link held in between: counted from anew.
  local.status(false);
  assert.equal(local.status(true, { link: 2 }), null);
});

test('the rule: the status before must have come lately', () => {
  const { local, clock } = rule({ freshMs: 10000 });
  local.status(false, { link: 1 });
  clock.at += 10001;
  assert.equal(local.status(true, { link: 1 }), null, 'when it changed is not known');
  clock.at += 10000;
  assert.equal(local.status(false, { link: 1 }), 'off');
  // A clock set back: the status before is not older than it was, but not known to be late either.
  clock.at -= 60000;
  assert.equal(local.status(true, { link: 1 }), null);
  clock.at += 1000;
  assert.equal(local.status(false, { link: 1 }), 'off');
});

test('the rule: after a command of the app\'s own no status is a change until 3 s after its sending is over, also one that says what was asked for', () => {
  const { local, clock } = rule();
  local.status(true, { link: 1 });
  clock.at += 1000;
  local.command(); // off, from Homey
  assert.equal(local.status(true, { link: 1, busy: true }), null);
  clock.at += 200;
  local.sent();
  clock.at += 300;
  assert.equal(local.status(false, { link: 1 }), null, 'the status that says what was asked for');
  clock.at += 500;
  assert.equal(local.status(true, { link: 1 }), null, 'a status from before the command, late');
  clock.at += QUIET_MS - 801;
  assert.equal(local.status(false, { link: 1 }), null, 'still within 3 s of the sending');
  clock.at += 1;
  assert.equal(local.status(false, { link: 1 }), null, 'the first after it: only where the next is counted from');
  clock.at += 1000;
  assert.equal(local.status(true, { link: 1 }), 'on', 'the wall switch');
});

test('the rule: nothing is a change while a command is being sent, however long that takes, and the 3 s start when it is over', () => {
  const { local, clock } = rule();
  local.status(false, { link: 1 });
  local.command();
  clock.at += 30000;
  assert.equal(local.status(false, { link: 1, busy: true }), null);
  clock.at += 1000;
  assert.equal(local.status(true, { link: 1, busy: true }), null, 'the dimmer got it, 31 s after it was asked for');
  local.sent();
  clock.at += QUIET_MS - 1;
  assert.equal(local.status(true, { link: 1 }), null);
  clock.at += 1;
  assert.equal(local.status(true, { link: 1 }), null, 'counted from here');
  clock.at += 1000;
  assert.equal(local.status(false, { link: 1 }), 'off');
});

test('the rule: the wait after a command is 3 s at least, longer when asked for, and starts again after a clock set back', () => {
  assert.equal(QUIET_MS, 3000);
  assert.equal(new LocalChange({ quietMs: 100 }).quietMs, QUIET_MS);
  const { local, clock } = rule({ quietMs: 5000 });
  local.command();
  local.sent();
  clock.at += 4999;
  local.status(false, { link: 1 });
  assert.equal(local.status(true, { link: 1 }), null, 'within the wait nothing is kept');
  clock.at -= 60000;
  local.status(false, { link: 1 });
  clock.at += 4999;
  assert.equal(local.status(true, { link: 1 }), null, 'the wait started again');
  clock.at += 1;
  local.status(false, { link: 1 });
  assert.equal(local.status(true, { link: 1 }), 'on');
});

// ------------------------------------------------- measured with dimmers

// What three dimmers and the app did on held links, 2026-12-27, as times of
// day: when a command was asked for ('command': the gesture, before its
// sending begins), when its sending began ('sending') and was over ('sent'),
// and when the dimmer's status changed ('status', on or off). Tried with the
// devices: two first generation dimmers, and a LEDDim Smart 3.0.
const ms = (clock) => {
  const [h, m, s] = clock.split(':');
  return (Number(h) * 3600 + Number(m) * 60) * 1000 + Math.round(Number(s) * 1000);
};

// The rule over such a day: the changes it gives, each with the time of the
// status that gave it. every: the dimmer's last status comes again this
// often between the times given, and for 30 s after the last (a first
// generation dimmer on a held link; how often is assumed), or null when a
// status comes only as given (3.0).
function replay(events, { quietMs, freshMs = Infinity, every = null }) {
  let now = 0;
  const local = new LocalChange({ now: () => now, quietMs, freshMs });
  const changes = [];
  let on = null;
  let heardAt = null;
  let busy = false;
  const hear = (at, value, clock = 'between') => {
    now = at;
    const change = local.status(value, { link: 1, busy });
    if (change) changes.push([change, clock]);
    on = value;
    heardAt = at;
  };
  const again = (until) => {
    if (!every || on === null) return;
    while (heardAt + every < until) hear(heardAt + every, on);
  };
  for (const [clock, what, value] of events) {
    const at = ms(clock);
    again(at);
    now = at;
    if (what === 'status') {
      hear(at, value, clock);
    } else if (what === 'sent') {
      local.sent();
      busy = false;
    } else {
      local.command();
      busy = what === 'sending';
    }
  }
  again(now + 30000);
  return changes;
}

// The first generation dimmer: on and off at the wall switch, from Homey,
// from Siri, and from the group's tile.
const GEN1 = [
  ['10:15:14.312', 'status', false],
  ['10:15:39.847', 'status', true], // the wall switch
  ['10:16:15.736', 'status', false], // the wall switch
  ['10:17:03.551', 'command'], // Homey, on
  ['10:17:04.356', 'sending'],
  ['10:17:04.782', 'sent'],
  ['10:17:05.238', 'status', true],
  ['10:17:36.273', 'command'], // Homey, off
  ['10:17:36.276', 'sending'],
  ['10:17:36.956', 'sent'],
  ['10:17:38.423', 'status', false],
  ['10:18:13.440', 'command'], // Siri, on
  ['10:18:14.247', 'sending'],
  ['10:18:14.757', 'sent'],
  ['10:18:15.773', 'status', true],
  ['10:19:05.495', 'command'], // Siri, off
  ['10:19:05.499', 'sending'],
  ['10:19:05.945', 'sent'],
  ['10:19:06.737', 'status', false],
  ['10:19:21.299', 'sending'], // the group, on
  ['10:19:22.033', 'sent'],
  ['10:19:23.276', 'status', true],
  ['10:20:08.437', 'sending'], // the group, off
  ['10:20:08.833', 'sent'],
  ['10:20:09.852', 'status', false],
];
// The group's other dimmer: on since before (from a time set here, not
// measured), off with the group.
const GEN1_OTHER = [
  ['10:19:00.000', 'status', true],
  ['10:20:08.440', 'sending'],
  ['10:20:09.288', 'sent'],
  ['10:20:10.410', 'status', false],
];
// The LEDDim Smart 3.0: off from Homey before the trial, then on and off at
// the wall switch, from Homey, and from the SG app on a phone. After each
// command from Homey the dimmer's own status, and about 4 s after the
// sending its answer to this app's question.
const SG3 = [
  ['10:07:01.917', 'sending'], // Homey, off
  ['10:07:02.257', 'sent'],
  ['10:07:02.332', 'status', false],
  ['10:07:06.008', 'status', false], // the answer
  ['10:10:01.545', 'status', true], // the wall switch
  ['10:10:12.945', 'status', false], // the wall switch
  ['10:11:20.017', 'sending'], // Homey, on
  ['10:11:20.897', 'sent'],
  ['10:11:21.009', 'status', true],
  ['10:11:24.910', 'status', true], // the answer
  ['10:12:01.947', 'sending'], // Homey, off
  ['10:12:02.032', 'sent'],
  ['10:12:02.192', 'status', false],
  ['10:12:06.009', 'status', false], // the answer
  ['10:13:09.721', 'status', true], // the phone
  ['10:13:58.809', 'status', false], // the phone
];

// From each 'sent' to the first status after it, in ms.
const afterSent = (events) => events
  .map(([clock, what], i) => (what === 'sent' ? ms(events.slice(i).find((one) => one[1] === 'status')[0]) - ms(clock) : null))
  .filter((gap) => gap !== null);

test('measured, first generation, with the status again every 1.5 s between (assumed): only the two presses on the wall switch are changes, with a wait of 5 s and of 3 s; never Homey, Siri or the group', () => {
  const wall = [['on', '10:15:39.847'], ['off', '10:16:15.736']];
  for (const quietMs of [5000, 3000]) {
    assert.deepEqual(replay(GEN1, { quietMs, freshMs: 10000, every: 1500 }), wall, `a wait of ${quietMs} ms`);
    assert.deepEqual(replay(GEN1_OTHER, { quietMs, freshMs: 10000, every: 1500 }), []);
  }
  // Heard more seldom, every 3 s, the same.
  assert.deepEqual(replay(GEN1, { quietMs: 5000, freshMs: 10000, every: 3000 }), wall);
});

test('measured: the dimmer\'s status after a command came 1.5 s after the sending at most (first generation), and 0.2 s (3.0)', () => {
  assert.deepEqual(afterSent(GEN1), [456, 1467, 1016, 792, 1243, 1019]);
  assert.deepEqual(afterSent(GEN1_OTHER), [1122]);
  assert.deepEqual(afterSent(SG3), [75, 112, 160]);
  assert.ok(Math.max(...afterSent(GEN1), ...afterSent(GEN1_OTHER), ...afterSent(SG3)) < QUIET_MS / 2);
});

test('measured, 3.0: with a wait of 3 s the wall switch and the phone are changes, each once, and Homey never is', () => {
  assert.deepEqual(replay(SG3, { quietMs: 3000 }), [
    ['on', '10:10:01.545'], ['off', '10:10:12.945'], ['on', '10:13:09.721'], ['off', '10:13:58.809'],
  ]);
});

test('measured, 3.0: with a wait of 5 s the answer 4 s after a command is not kept, and the first press after a command from Homey is no change', () => {
  // A 3.0 dimmer sends a status only when it changes or is asked, so the
  // answer is the only status the next change can be counted from.
  assert.deepEqual(replay(SG3, { quietMs: 5000 }), [['off', '10:10:12.945'], ['off', '10:13:58.809']]);
});

// ------------------------------------------- the first generation dimmer

// A first generation dimmer whose statuses come on link 1 unless said, with
// what the app was told of ("on", "off") in told. hold.promise: the bridge
// waits for it before a send is over.
async function dimmer(id = '1A2B') {
  const sent = [];
  const told = [];
  const hold = { promise: null };
  const app = {
    log() {}, error() {}, nextSeq: (() => { let seq = 0x100; return () => { seq += 1; return seq; }; })(),
    bridge: { send: async (packet, meta) => { sent.push(meta.level); if (hold.promise) await hold.promise; return { ok: true }; } },
    dimmersChanged() {}, requestStatus() {}, locationFor: () => null, bridgeMeshId: () => null, statusUnreadableText: () => null,
    localChange: (device, change) => told.push(change),
  };
  const homey = fake.fakeHomey(app);
  const device = new SGMeshDevice({
    homey, store: { localName: `@ND${id}`, locationId: LOC }, settings: { passphrase: 'test-only-pass' },
    data: { id: `@ND${id}` }, name: 'dimmer',
  });
  await device.onInit();
  const clock = { at: START };
  device._local.now = () => clock.at;
  // One status a second, as on a held link.
  const status = (level, link = 1) => {
    clock.at += 1000;
    device.applyMeshStatus(id.toLowerCase(), level, LOC, link);
  };
  return {
    device, homey, sent, told, clock, status, hold,
  };
}

test('first generation: a press on the wall switch with the link held is told once, and the same status again is not', async () => {
  const { device, told, status } = await dimmer();
  status(0);
  status(0);
  assert.deepEqual(told, []);
  status(35);
  assert.deepEqual(told, ['on']);
  status(35);
  status(35);
  status(36);
  assert.deepEqual(told, ['on'], 'once');
  assert.ok(device.logs.includes('turned on from outside Homey: the Flow card for it is triggered'), device.logs.join('\n'));
  status(0);
  status(0);
  assert.deepEqual(told, ['on', 'off']);
  assert.ok(device.logs.includes('turned off from outside Homey: the Flow card for it is triggered'));
});

test('first generation: off from Homey, a status that says off, then a late status that says on: nothing is told', async () => {
  const {
    device, sent, told, clock, status,
  } = await dimmer();
  status(50);
  status(50);
  device._onCapabilities({ onoff: false });
  await tick();
  assert.deepEqual(sent, [0]);
  status(0);
  status(50); // from before the command
  status(0);
  assert.deepEqual(told, []);
  // Past the wait: the first status is where the next is counted from.
  clock.at += 5000;
  status(0);
  assert.deepEqual(told, []);
  status(40);
  assert.deepEqual(told, ['on'], 'the wall switch is told again');
});

test('first generation: on from Homey, and a level from a flow, are not told', async () => {
  const {
    device, homey, sent, told, clock, status,
  } = await dimmer();
  status(0);
  status(0);
  // "On" alone waits for a level that may follow; a status meanwhile is not told either.
  device._onCapabilities({ onoff: true });
  status(0);
  homey.runAll();
  await tick();
  assert.deepEqual(sent, [100]);
  for (let i = 0; i < 8; i += 1) status(100);
  assert.deepEqual(told, []);
  // A flow sets a level, and off.
  device._onCapabilities({ dim: 0.6 });
  await tick();
  for (let i = 0; i < 8; i += 1) status(60);
  device._onCapabilities({ onoff: false });
  await tick();
  for (let i = 0; i < 8; i += 1) status(0);
  assert.deepEqual(sent, [100, 60, 0]);
  assert.deepEqual(told, []);
  clock.at += 1000;
  status(45);
  assert.deepEqual(told, ['on'], 'and the wall switch after them is');
});

test('first generation: "on" from Homey to a dimmer that is on sends nothing, and the wait is 5 s from then', async () => {
  const {
    device, sent, told, clock, status,
  } = await dimmer();
  status(40);
  status(40);
  device._onCapabilities({ onoff: true });
  await tick();
  assert.deepEqual(sent, []);
  clock.at += 2999;
  status(0);
  assert.deepEqual(told, [], 'within the wait');
  status(0);
  status(0);
  status(40);
  assert.deepEqual(told, ['on'], 'no command left waiting: told as before');
});

test('first generation: a send that takes long is not told when the dimmer gets it, nor for 5 s after the send is over', async () => {
  const {
    device, sent, told, clock, status, hold,
  } = await dimmer();
  status(0);
  status(0);
  let release;
  hold.promise = new Promise((resolve) => { release = resolve; });
  device._onCapabilities({ onoff: true, dim: 0.7 });
  await tick();
  assert.deepEqual(sent, [70]);
  clock.at += 30000;
  status(0);
  status(70);
  status(70);
  assert.deepEqual(told, [], 'while it is being sent');
  release();
  await tick();
  clock.at += 3998;
  status(0); // from before the command, late: 4.998 s after the send was over
  status(70); // 5.998 s after: where the next is counted from
  assert.deepEqual(told, []);
  status(0);
  assert.deepEqual(told, ['off']);
});

test('first generation: the card for all dimmers is not told, before or after it is written', async () => {
  const {
    device, told, clock, status,
  } = await dimmer();
  status(0);
  status(0);
  device.levelFromAll(70);
  status(70);
  status(70);
  assert.deepEqual(told, []);
  // Written late: the wait starts again from then.
  clock.at += 6000;
  device.allWritten(70, Date.now());
  status(0);
  status(70);
  assert.deepEqual(told, []);
  clock.at += 5000;
  status(70);
  status(0);
  assert.deepEqual(told, ['off']);
});

test('first generation: a level from the group\'s tile is not told', async () => {
  const {
    device, homey, sent, told, status,
  } = await dimmer();
  const groupHomey = fake.fakeHomey({}, { drivers: { getDriver: () => ({ getDevices: () => [device] }) } });
  const group = new SGGroupDevice({ homey: groupHomey, name: 'group' });
  group.registerMultipleCapabilityListener = (capabilities, listener) => { group.listener = listener; };
  await group.onInit();
  status(0);
  status(0);
  await group.listener({ onoff: true, dim: 0.6 });
  groupHomey.runAll();
  await tick();
  assert.deepEqual(sent, [60]);
  for (let i = 0; i < 8; i += 1) status(60);
  // "On" alone, as a room: each dimmer at its own level.
  await group.listener({ onoff: false });
  groupHomey.runAll();
  await tick();
  for (let i = 0; i < 8; i += 1) status(0);
  await group.listener({ onoff: true });
  groupHomey.runAll();
  groupHomey.runAll();
  homey.runAll();
  await tick();
  for (let i = 0; i < 8; i += 1) status(60);
  assert.deepEqual(sent, [60, 0, 60]);
  assert.deepEqual(told, []);
});

test('first generation: link down, a press on the wall switch, link up: nothing is told, and the next press is', async () => {
  const { told, status } = await dimmer();
  status(0, 1);
  status(0, 1);
  // The link goes; the light is turned on at the wall; a new link comes up.
  status(40, 2);
  status(40, 2);
  assert.deepEqual(told, []);
  status(0, 2);
  assert.deepEqual(told, ['off']);
});

test('first generation: without a held link nothing is told, nor after 10 s without a status from the dimmer', async () => {
  const { told, clock, status } = await dimmer();
  status(0, null);
  status(40, null);
  status(0, null);
  assert.deepEqual(told, [], 'a status read now and then: when it changed is not known');
  status(0, 1);
  clock.at += 9001;
  status(40, 1);
  assert.deepEqual(told, [], 'the status before is more than 10 s old');
  status(40, 1);
  status(0, 1);
  assert.deepEqual(told, ['off']);
});

test('first generation: another home\'s dimmer with the same id is not this dimmer\'s status', async () => {
  const { device, told, status } = await dimmer();
  status(0);
  status(0);
  device.applyMeshStatus('1a2b', 40, 0x1111, 1);
  assert.deepEqual(told, []);
  status(0);
  assert.deepEqual(told, []);
});

// ---------------------------------------------------------------- the app

test('the app: a status goes to the dimmers with the number of the held link, and with none when no link is held', () => {
  const got = [];
  const stub = (bridge) => ({
    _locations: new Map(),
    _statusUnreadable: false,
    _statusHeard() {},
    _deviceError() {},
    _devices: () => [{ applyMeshStatus: (...args) => got.push(args) }],
    _heldLink: SGSmartApp.prototype._heldLink,
    bridge,
  });
  SGSmartApp.prototype._dispatchStatus.call(stub({ _held: true, _connNo: 7 }), '1a2b', 40, LOC);
  SGSmartApp.prototype._dispatchStatus.call(stub({ _held: false, _connNo: 8 }), '1a2b', 40, LOC);
  SGSmartApp.prototype._dispatchStatus.call(stub({ _held: true, _connNo: 0 }), '1a2b', 40, LOC);
  SGSmartApp.prototype._dispatchStatus.call(stub(null), '1a2b', 40, LOC);
  assert.deepEqual(got, [['1a2b', 40, LOC, 7], ['1a2b', 40, LOC, null], ['1a2b', 40, LOC, null], ['1a2b', 40, LOC, null]]);
});

test('the app: told of "on" or "off", it triggers that card for that dimmer, and a card that fails is an error of the dimmer\'s', async () => {
  const triggered = [];
  const errors = [];
  const device = { error: (text) => errors.push(text) };
  const app = {
    homey: {
      flow: {
        getDeviceTriggerCard: (id) => ({
          trigger: async (...args) => {
            triggered.push([id, ...args]);
            if (id === 'sg_wall_off') throw new Error('no such card');
          },
        }),
      },
    },
    _deviceError: SGSmartApp.prototype._deviceError,
    error() {},
  };
  SGSmartApp.prototype.localChange.call(app, device, 'on');
  SGSmartApp.prototype.localChange.call(app, device, 'off');
  await tick();
  assert.deepEqual(triggered, [['sg_wall_on', device, {}, {}], ['sg_wall_off', device, {}, {}]]);
  assert.deepEqual(errors, ['the Flow card sg_wall_off was not triggered: no such card']);
  // No card to get at all: an error, nothing thrown.
  app.homey.flow.getDeviceTriggerCard = () => { throw new Error('not found'); };
  SGSmartApp.prototype.localChange.call(app, device, 'on');
  assert.equal(errors[1], 'the Flow card sg_wall_on was not triggered: not found');
});

// -------------------------------------------------------------- the cards

test('the cards: "Turned on from the wall" and "Turned off from the wall", for the first generation dimmers, with what they need in the hint', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'app.json'), 'utf8'));
  const card = (id) => manifest.flow.triggers.find((one) => one.id === id);
  const hint = {
    en: 'Not triggered from Homey or Siri. Other control outside Homey counts as the wall switch. Requires the connection to be kept in the SG LEDDim settings.',
    no: 'Utløses ikke fra Homey eller Siri. Annen styring utenfor Homey teller som veggbryteren. Krever at forbindelsen holdes i innstillingene til SG LEDDim.',
  };
  assert.deepEqual(card('sg_wall_on').title, { en: 'Turned on from the wall', no: 'Slått på fra veggbryteren' });
  assert.deepEqual(card('sg_wall_off').title, { en: 'Turned off from the wall', no: 'Slått av fra veggbryteren' });
  for (const id of ['sg_wall_on', 'sg_wall_off']) {
    assert.deepEqual(card(id).hint, hint);
    // The first generation dimmers of LEDDim Smart: they have the connection
    // (sg_connection), the later generations in the same driver do not.
    assert.deepEqual(card(id).args, [{ type: 'device', name: 'device', filter: 'driver_id=sg_mesh&capabilities=sg_connection' }]);
  }
});
