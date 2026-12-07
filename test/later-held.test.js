'use strict';

// "Keep SG LEDDim Gen2 to 4 connected (test)" (holdLaterBridge): in a home
// without first generation dimmers and with a later device, the link to the
// strongest later node is held, off by default. The earlier switch
// (laterKeepConnected) does not turn it on; a stored "on" of that one is
// said once in the log while this one is off. While the link is held:
// - status is not polled, 8005 is read while the link is up, and there is no
//   heartbeat and no FF04 every few seconds;
// - a link ready later than 4 s after the connect is let go and linked once
//   more at once; one that is late too is kept;
// - nothing from other nodes than the bridge for 30 s: one FF04 with 3 s of
//   listening to a device here that is not the bridge; a frame from another
//   node than the bridge in that time is the answer; with none, the link is
//   let go and linked again, with a line. The bridge is the device here with
//   its name; with its name known and no device here having it, every device
//   here is another node; with its name not known, the one sender heard is
//   taken as the bridge. With no device to ask, the link is kept without the
//   check (said once per link) when the bridge is a device here; otherwise
//   it is tried again in 30 s;
// - 6 deaf links in the last 60 min give up the held link, with one line,
//   and status is polled as without it; it is tried again after 60 min, or
//   when it is turned off and on. The guard on decoding is not reset by that;
// - commands go on the held link; a line each minute.
// A home with a first generation dimmer is as before. Whether a later node
// keeps a link up this way is assumed, not tried with a device. Made-up
// values: the location ids, mesh ids and names. Run with: node --test test/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const fake = require('./helpers/fake-homey');

fake.install();

const MeshBridge = require('../lib/MeshBridge');
const { ASKED_MS, CsrNetwork, STATUS_LISTEN_MS } = require('../lib/CsrNetwork');
const SGSmartApp = require('../app');
const SGCsrDevice = require('../lib/SGCsrDevice');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const HOME = 0x4c2e;
const PILL_ID = 0x9a31;
const PLUG_ID = 0xb7e2;
const BRIDGE_ID = 0x1a01;
const OTHER_ID = 0x1a02;

// A decrypted frame from src: FF05 by default, with its number byte.
const frame = (src, opcode = 0xff05, number = 1) => ({
  src, plain: Buffer.from([0x00, 0x80, 0xff, opcode & 0xff, HOME >> 8, HOME & 0xff, 1, 40, number, 0]),
});

// ---- the setting

function bridgeWith({
  gen1 = 0, later = 0, choice = null, laterChoice = null, hold = null,
} = {}) {
  const app = {
    log() {}, error() {}, _devices: () => [], dimmerCount: () => gen1, laterCount: () => later,
  };
  app.homey = fake.fakeHomey(app);
  if (choice !== null) app.homey.settings.set('keepConnected', choice);
  if (laterChoice !== null) app.homey.settings.set('laterKeepConnected', laterChoice);
  if (hold !== null) app.homey.settings.set('holdLaterBridge', hold);
  return new MeshBridge(app);
}

test('Gen2 to 4: off by default, on with the setting in a home without first generation dimmers and with a later device; the earlier switch does not turn it on', () => {
  assert.equal(bridgeWith({ later: 2 })._keepConnected(), false, 'off by default');
  assert.equal(bridgeWith({ later: 2, laterChoice: true })._keepConnected(), false, 'the earlier switch');
  assert.equal(bridgeWith({ later: 2, choice: true })._keepConnected(), false, 'the first generation switch');
  assert.equal(bridgeWith({ later: 2, hold: true })._keepConnected(), true);
  assert.equal(bridgeWith({ later: 2, hold: true }).laterHeld(), true);
  assert.equal(bridgeWith({ later: 0, hold: true })._keepConnected(), false, 'no later device');
});

test('the earlier switch stored as on: said once while the new one is off, not while it is on', () => {
  for (const [hold, times] of [[false, 1], [true, 0]]) {
    const bridge = bridgeWith({ later: 2, laterChoice: true, hold });
    const lines = [];
    bridge.app.log = (...args) => lines.push(args.join(' '));
    bridge._keepConnected();
    bridge.laterHeld();
    bridge.laterHeld();
    const said = lines.filter((line) => /the earlier Gen2 to 4 switch \(laterKeepConnected\) is stored as on, but no longer used: status polling as with it off$/.test(line));
    assert.equal(said.length, times, `new one ${hold ? 'on' : 'off'}`);
  }
});

test('with first generation dimmers, the Gen2 to 4 setting changes nothing: the first generation rules as before', () => {
  assert.equal(bridgeWith({ gen1: 1, later: 2, hold: true })._keepConnected(), false);
  assert.equal(bridgeWith({ gen1: 1, later: 2, hold: true }).laterHeld(), false);
  assert.equal(bridgeWith({ gen1: 2, later: 2, hold: true })._keepConnected(), true, 'on by default from two');
  assert.equal(bridgeWith({
    gen1: 2, later: 2, choice: false, hold: true,
  })._keepConnected(), false);
});

// ---- the held link, on Homey's clock

// A bridge in a home without first generation dimmers (or with one, gen1)
// and the setting on. links: per connect (the last for every one after it)
// { readyMs (from the connect, default 2000), bridgeNamed (whether the
// bridge's name, @MK1A2B, is known, default true), uuid (the node the link
// goes through, default none) }. here: the mesh ids of
// the devices in Homey other than the bridge. bridge: whether the bridge is
// a device in Homey (BRIDGE_ID, by its name), default true; app.bridgePaired
// changes it while a link is held.
// ask: what app.heldCheck answers, default the mesh id it was given to
// avoid swapped for OTHER_ID (a device to ask); null: none to ask.
// skip: a device that did not answer the check before (asked another when
// there is one). reads: 8005 is read on each link (_startParamReads).
function home({
  links = [{}], gen1 = false, ask = (avoid, skip) => (avoid === OTHER_ID || skip === OTHER_ID ? PILL_ID : OTHER_ID),
  reads = false, here = [], bridge: bridgePaired = true,
} = {}) {
  const vt = fake.virtualTimers();
  const lines = [];
  const asked = [];
  const reasons = [];
  const polls = [];
  const heartbeats = [];
  const app = {
    log: (...args) => lines.push(args.join(' ')),
    error: (...args) => lines.push(args.join(' ')),
    _devices: () => [
      ...here.map((id) => ({ getCsrMeshId: () => id, getData: () => ({ id: `@MK${id.toString(16).toUpperCase()}` }) })),
      ...(app.bridgePaired ? [{ getCsrMeshId: () => BRIDGE_ID, getData: () => ({ id: '@MK1A2B' }) }] : []),
    ],
    // gen1Added: true or the number of first generation dimmers added.
    dimmerCount: () => (gen1 ? 1 : 0) + Number(app.gen1Added || 0),
    laterCount: () => 2,
    heldCheck: async (avoid, skip) => {
      asked.push({ avoid, skip, at: vt.now() });
      return ask(avoid, skip);
    },
  };
  app.bridgePaired = bridgePaired;
  app.homey = fake.fakeHomey(app, { ...vt });
  app.homey.settings.set('holdLaterBridge', true);
  if (gen1) app.homey.settings.set('keepConnected', true);
  const bridge = new MeshBridge(app);
  // A packet's write to 8004 waits while writes are held (sendPath).
  const writes = { hold: false, waiting: [] };
  let made = 0;
  const connectOptions = [];
  bridge._ensureConnected = async (options = {}) => {
    connectOptions.push(options);
    const link = links[Math.min(made, links.length - 1)];
    if (link.before) await link.before(); // while the connect runs, before the link is up
    made += 1;
    bridge._connNo += 1;
    bridge._connStartedAt = Date.now();
    bridge._peripheral = { disconnect: async () => {} };
    bridge._linkedUuid = link.uuid || null;
    bridge._char8003 = { write: async () => {} };
    bridge._char8004 = {
      write: () => (writes.hold ? waitAt(writes) : Promise.resolve()),
    };
    bridge._notifySubscribed = true;
    // Through a first generation node while a first generation dimmer is
    // here, unless the link is through a later node (later).
    const g = (gen1 || app.gen1Added) && !link.later;
    bridge._viaLater = !g;
    bridge._bridgeLocalName = g ? '@ND1A2B' : '';
    bridge._bridgeNodeId = g ? 0x1a2b : null;
    bridge._laterName = g ? '' : '@MK1A2B';
    bridge._readyAgeMs = link.readyMs === undefined ? 2000 : link.readyMs;
    bridge._linkStats = g ? null : {
      connNo: bridge._connNo,
      name: '@MK1A2B',
      sinceLastMs: null,
      connectMs: 1000,
      serviceMs: 1000,
      readyMs: bridge._readyAgeMs,
      listening: true,
      has8005: true,
      frames: 0,
      senders: new Set(),
      others: 0,
      othersLastAt: null,
      bridgeName: link.bridgeNamed === false ? null : '@MK1A2B',
    };
    if (reads) {
      bridge._char8005 = { read: async () => {} };
      bridge._startParamReads(bridge._connNo);
    }
    if (link.during) await link.during(); // while the connect is still running
  };
  bridge._disconnect = async (reason) => {
    reasons.push(reason);
    bridge._peripheral = null;
    bridge._linkedUuid = null;
    bridge._char8003 = null;
    bridge._char8004 = null;
    bridge._notifySubscribed = false;
  };
  bridge._statusPollTick = async () => { polls.push(vt.now()); };
  bridge._discover = async () => [];
  bridge._startHeartbeat = (connNo) => heartbeats.push(connNo);
  return {
    bridge, app, vt, lines, asked, reasons, polls, heartbeats, connects: () => made, connectOptions, writes,
  };
}

// Waits at a gate ({ hold, waiting }) until it is released.
function waitAt(gate) {
  return new Promise((resolve) => {
    gate.waiting.push(resolve);
  });
}

async function onClock(t, fn) {
  const realNow = Date.now;
  Date.now = t.vt.now;
  try {
    return await fn();
  } finally {
    Date.now = realNow;
  }
}

const status = (t, pattern) => t.lines.filter((line) => line.startsWith('[SG status]') && pattern.test(line));

test('held through a later node: the link is held and linked again after a break, no status poll, no heartbeat, no FF04 every few seconds', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(3000);
    assert.equal(t.connects(), 1);
    assert.equal(t.bridge._held, true);
    await t.bridge._disconnect('remote-hangup');
    await t.vt.advance(2000);
    assert.equal(t.connects(), 2, 'linked again');
    await t.vt.advance(20000);
  });
  assert.deepEqual(t.polls, [], 'no status poll while held');
  assert.deepEqual(t.heartbeats, [], 'no heartbeat to a later node');
  assert.deepEqual(t.asked, [], 'nothing asked in the first 30 s');
  assert.equal(status(t, /keep SG LEDDim Gen2 to 4 connected \(test\): holding the link to the strongest node$/).length, 1, t.lines.join('\n'));
});

test('a held later link ready later than 4 s: let go and linked once more at once; one that is late too is kept', async () => {
  const t = home({ links: [{ readyMs: 7400 }, { readyMs: 4500 }, { readyMs: 7400 }] });
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(1500);
    assert.deepEqual(t.reasons, ['held-later-ready-late']);
    assert.equal(t.connects(), 2, 'at once, not after the next tick');
    await t.vt.advance(3000);
    assert.equal(t.connects(), 2, 'the second, late too, is kept');
    await t.bridge._disconnect('remote-hangup');
    await t.vt.advance(1500);
    assert.equal(t.connects(), 4, 'after a break, the rule again');
  });
  assert.deepEqual(status(t, /ready at/).map((line) => line.slice(line.indexOf('held'))), [
    'held link #1 via @MK1A2B: ready at 7.4 s, later than 4 s; linking once more at once',
    'held link #3 via @MK1A2B: ready at 7.4 s, later than 4 s; linking once more at once',
  ]);
});

test('a held later link ready within 4 s is kept', async () => {
  const t = home({ links: [{ readyMs: 4000 }] });
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(5000);
  });
  assert.deepEqual(t.reasons, []);
  assert.equal(t.connects(), 1);
});

test('nothing from other nodes for 30 s: one FF04 to a device that is not the bridge; with no answer in 3 s, the link is let go and linked again, with a line', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(1000); // linked at 1 s
    t.bridge._noteLinkFrame(BRIDGE_ID); // the bridge's own: not another node
    await t.vt.advance(29500);
    assert.deepEqual(t.asked, [], 'not before 30 s');
    await t.vt.advance(1000);
    assert.equal(t.asked.length, 1);
    assert.equal(t.asked[0].avoid, BRIDGE_ID, 'not the bridge');
    await t.vt.advance(3500);
  });
  assert.deepEqual(t.reasons, ['held-later-deaf']);
  assert.equal(t.connects(), 2, 'linked again');
  assert.deepEqual(status(t, /nothing from other nodes/).map((line) => line.slice(line.indexOf('held'))),
    ['held later link #1 via @MK1A2B: nothing from other nodes for 30 s, asked 0x1a02, no answer; reconnecting']);
});

test('an answer from another node within 3 s: the link is kept, and the next check is 30 s later', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(31500);
    assert.equal(t.asked.length, 1);
    await t.vt.advance(1000);
    t.bridge._noteLinkFrame(OTHER_ID);
    await t.vt.advance(3000);
    assert.deepEqual(t.reasons, [], 'kept');
    await t.vt.advance(25000);
    assert.equal(t.asked.length, 1, 'not again within 30 s of the answer');
    await t.vt.advance(7000);
    assert.equal(t.asked.length, 2);
  });
});

test('a frame from another node within 30 s: no FF04, and 30 s counted from it', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(20000);
    t.bridge._noteLinkFrame(PLUG_ID);
    await t.vt.advance(25000);
    assert.deepEqual(t.asked, []);
    await t.vt.advance(7000);
    assert.equal(t.asked.length, 1);
  });
});

test('the bridge\'s name not known: one sender only is taken as the bridge and not asked; two senders hear the mesh', async () => {
  const one = home({ links: [{ bridgeNamed: false }] });
  await onClock(one, async () => {
    one.bridge.applyMode();
    await one.vt.advance(5000);
    one.bridge._noteLinkFrame(0x3c3c);
    await one.vt.advance(28000);
  });
  assert.equal(one.asked.length, 1, 'one sender: checked');
  assert.equal(one.asked[0].avoid, 0x3c3c, 'that sender is the bridge');
  const two = home({ links: [{ bridgeNamed: false }] });
  await onClock(two, async () => {
    two.bridge.applyMode();
    await two.vt.advance(5000);
    two.bridge._noteLinkFrame(0x3c3c);
    two.bridge._noteLinkFrame(0x3d3d);
    await two.vt.advance(28000);
  });
  assert.deepEqual(two.asked, [], 'two senders: it hears');
});

test('the bridge\'s name not known and the bridge not heard: the answer of the device asked is not taken as the bridge, and the link is kept', async () => {
  const t = home({ links: [{ bridgeNamed: false }] });
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(31500);
    assert.equal(t.asked.length, 1);
    assert.equal(t.asked[0].avoid, null, 'no bridge known to avoid');
    await t.vt.advance(1000);
    t.bridge._noteLinkFrame(OTHER_ID);
    await t.vt.advance(3000);
  });
  assert.deepEqual(t.reasons, [], 'it answered: kept');
});

test('no device here other than the bridge to ask: the link is kept, a device is asked for again every 30 s, said once per link', async () => {
  const t = home({ ask: () => null });
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(95000);
  });
  assert.deepEqual(t.reasons, []);
  assert.equal(t.asked.length, 3, 'asked for one again every 30 s');
  assert.deepEqual(status(t, /no device here other than the bridge/).map((line) => line.slice(line.indexOf('held'))),
    ['held later link #1 via @MK1A2B: nothing from other nodes for 30 s, and no device here other than the bridge to ask; kept, asked again every 30 s']);
});

test('a held later link a command opened, not the held tick: watched all the same', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(1500);
    await t.bridge._disconnect('remote-hangup');
    await t.bridge._ensureConnected(); // a command's link, before the next held tick
    await t.vt.advance(32000);
  });
  assert.equal(t.connects(), 2);
  assert.equal(t.asked.length, 1, 'checked after 30 s without other nodes');
});

test('a held later link a command opened, ready later than 4 s: linked once more at once, as one the held tick opened', async () => {
  const t = home({ links: [{}, { readyMs: 7400 }, {}] });
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(1500);
    await t.bridge._disconnect('remote-hangup');
    await t.bridge._ensureConnected();
    await t.vt.advance(2500);
  });
  assert.deepEqual(t.reasons, ['remote-hangup', 'held-later-ready-late']);
  assert.equal(t.connects(), 3);
});

test('a deaf link is let go in the write lane: a packet being written is finished first', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(31500);
    assert.equal(t.asked.length, 1);
    let release;
    const writing = t.bridge._inWriteLane(() => new Promise((resolve) => { release = resolve; }));
    await t.vt.advance(3500);
    assert.deepEqual(t.reasons, [], 'not while the packet is written');
    release();
    await writing;
    await t.vt.advance(10);
    assert.deepEqual(t.reasons, ['held-later-deaf']);
  });
});

test('a held later link ready late is let go in the write lane: a packet being written is finished first', async () => {
  const t = home({ links: [{ readyMs: 7400 }, {}] });
  await onClock(t, async () => {
    let release;
    const writing = t.bridge._inWriteLane(() => new Promise((resolve) => { release = resolve; }));
    t.bridge.applyMode();
    await t.vt.advance(1500);
    assert.deepEqual(t.reasons, [], 'not while the packet is written');
    release();
    await writing;
    await t.vt.advance(1500);
  });
  assert.deepEqual(t.reasons, ['held-later-ready-late']);
  assert.equal(t.connects(), 2);
});

test('a device that did not answer the check is not asked first the next time, until it is heard again', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await deafLinks(t, 1);
    while (t.asked.length < 2) await t.vt.advance(500);
    assert.equal(t.asked[0].skip, null, 'none skipped at first');
    assert.equal(t.asked[1].skip, OTHER_ID, 'the one that did not answer');
    t.bridge._noteLinkFrame(OTHER_ID); // an answer, and heard again
    await t.vt.advance(34000);
  });
  assert.equal(t.reasons.filter((r) => r === 'held-later-deaf').length, 1);
  assert.equal(t.asked.length, 3);
  assert.equal(t.asked[2].skip, null, 'heard again');
});

test('the check could not be made (an error, or the FF04 not written): not taken as no device to ask; tried again in 30 s', async () => {
  const t = home({ ask: () => { throw new Error('made-up failure'); } });
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(31500);
    assert.equal(t.asked.length, 1);
    await t.vt.advance(31000);
  });
  assert.equal(t.asked.length, 2, 'tried again');
  assert.deepEqual(t.reasons, []);
  assert.deepEqual(status(t, /no device here other than the bridge/), []);
  assert.deepEqual(status(t, /could not be made/).map((line) => line.slice(line.indexOf('held'))).slice(0, 1),
    ['held later link #1 via @MK1A2B: the check could not be made (made-up failure); tried again in 30 s']);
});

test('a clock set back does not put off the check', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(10000);
    Date.now = () => t.vt.now() - 10 * 60 * 1000;
    await t.vt.advance(32000);
  });
  assert.equal(t.asked.length, 1);
});

test('deaf links later than now (a clock set back) do not count', () => {
  const bridge = bridgeWith({ later: 2, hold: true });
  const now = 1_700_000_000_000;
  bridge._laterDeafAt = [now - 1000, now + 1000, now + 2 * 60 * 60 * 1000];
  assert.equal(bridge._recentDeaf(now), 1);
});

test('the bridge\'s name not known and the bridge not heard: a frame from another sender than the device asked is not its answer', async () => {
  const t = home({ links: [{ bridgeNamed: false }] });
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(31500);
    assert.equal(t.asked.length, 1);
    await t.vt.advance(1000);
    t.bridge._noteLinkFrame(0x3c3c); // may be the bridge
    await t.vt.advance(3000);
  });
  assert.deepEqual(t.reasons, ['held-later-deaf']);
});

test('the bridge\'s name not known and the bridge not heard: frames from two senders within 3 s are an answer', async () => {
  const t = home({ links: [{ bridgeNamed: false }] });
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(32500);
    t.bridge._noteLinkFrame(0x3c3c);
    t.bridge._noteLinkFrame(0x3d3d);
    await t.vt.advance(3000);
  });
  assert.deepEqual(t.reasons, []);
});

test('the reads of 8005 are counted in the minute line', async () => {
  const realRandom = Math.random;
  Math.random = () => 0.5; // every 600 ms
  const t = home({ reads: true });
  try {
    await onClock(t, async () => {
      t.bridge.applyMode();
      for (let i = 0; i < 3; i += 1) {
        await t.vt.advance(20000);
        t.bridge._noteLinkFrame(OTHER_ID);
      }
    });
  } finally {
    Math.random = realRandom;
  }
  const [line] = status(t, /held later link: up/);
  const reads = Number((/8005 read (\d+) \(0 failed\)/.exec(line) || [])[1]);
  assert.ok(reads >= 95 && reads <= 100, line);
});

test('the 6th deaf link is let go in the write lane before the held link is given up', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await deafLinks(t, 5);
    while (t.asked.length < 6) await t.vt.advance(500);
    let release;
    const writing = t.bridge._inWriteLane(() => new Promise((resolve) => { release = resolve; }));
    await t.vt.advance(3500);
    assert.equal(t.reasons.length, 5, 'nothing let go while the packet is written');
    assert.equal(t.bridge._held, true);
    release();
    await writing;
    await t.vt.advance(10);
    assert.equal(t.reasons[5], 'held-later-deaf');
    assert.equal(t.bridge._held, false, 'given up');
  });
});

test('a clock set back while the check listens: an answer is still an answer', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(31500);
    assert.equal(t.asked.length, 1);
    Date.now = () => t.vt.now() - 10 * 60 * 1000;
    await t.vt.advance(1000);
    t.bridge._noteLinkFrame(OTHER_ID);
    await t.vt.advance(3000);
  });
  assert.deepEqual(t.reasons, []);
});

test('the bridge\'s name known and no device here has it: every device here is another node, and one sender is not taken as the bridge', async () => {
  const t = home({ bridge: false, here: [OTHER_ID, PILL_ID] });
  await onClock(t, async () => {
    t.bridge.applyMode();
    for (let i = 0; i < 4; i += 1) {
      await t.vt.advance(20000);
      t.bridge._noteLinkFrame(OTHER_ID);
    }
    await t.vt.advance(5000);
  });
  assert.deepEqual(t.asked, [], 'it hears a device here');
  assert.deepEqual(status(t, /held later link: up/).map((line) => line.slice(line.indexOf('from'))),
    ['from other nodes 2, deaf links 0 (this hour 0)'], 'the two frames before the line');
});

test('the bridge\'s name known and no device here has it: a sender that is not a device here is not another node; the check avoids none', async () => {
  const t = home({ bridge: false, here: [OTHER_ID, PILL_ID] });
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(5000);
    t.bridge._noteLinkFrame(0x3c3c);
    await t.vt.advance(28000);
  });
  assert.equal(t.asked.length, 1);
  assert.equal(t.asked[0].avoid, null, 'no device here is the bridge');
});

test('the bridge\'s name not known: the minute line says the count from other nodes is unknown', async () => {
  const t = home({ links: [{ bridgeNamed: false }] });
  await onClock(t, async () => {
    t.bridge.applyMode();
    for (let i = 0; i < 3; i += 1) {
      await t.vt.advance(19000);
      t.bridge._noteLinkFrame(0x3c3c);
    }
    await t.vt.advance(5000);
  });
  const [line] = status(t, /held later link: up/);
  assert.match(line, /from other nodes unknown \(the bridge's name is not known\), deaf links/);
});

test('the bridge\'s name known and no device here has it: an answer from a device here keeps the link; a frame from a sender that is not a device here does not', async () => {
  for (const [src, kept] of [[PILL_ID, true], [0x3c3c, false]]) {
    const t = home({ bridge: false, here: [OTHER_ID, PILL_ID] });
    await onClock(t, async () => {
      t.bridge.applyMode();
      await t.vt.advance(31500);
      assert.equal(t.asked.length, 1);
      await t.vt.advance(1000);
      t.bridge._noteLinkFrame(src);
      await t.vt.advance(3000);
    });
    assert.deepEqual(t.reasons, kept ? [] : ['held-later-deaf'], `a frame from 0x${src.toString(16)}`);
  }
});

test('no device to ask when the bridge is not known by name as a device here: a device is asked for again every 30 s, said once per link', async () => {
  for (const named of [true, false]) {
    const t = home({ bridge: false, links: [{ bridgeNamed: named }], ask: () => null });
    await onClock(t, async () => {
      t.bridge.applyMode();
      await t.vt.advance(5000);
      t.bridge._noteLinkFrame(0x3c3c);
      await t.vt.advance(28000);
      assert.equal(t.asked.length, 1);
      await t.vt.advance(62000);
    });
    assert.equal(t.asked.length, 3, `asked again (${named ? 'not a device here' : 'name not known'})`);
    assert.deepEqual(status(t, /no device here other than the bridge/), []);
    assert.equal(status(t, /and no device to ask; kept, asked again every 30 s$/).length, 1, t.lines.join('\n'));
  }
});

// A first generation dimmer is added and "Keep dimmers connected" is on:
// the held link goes on as a first generation one (applyMode from the app).
function toGen1(t) {
  t.app.gen1Added = true;
  t.app.homey.settings.set('keepConnected', true);
  t.bridge.applyMode();
}

// Holds the write lane until the returned function is called.
function holdLane(t) {
  let release;
  const writing = t.bridge._inWriteLane(() => new Promise((resolve) => { release = resolve; }));
  return async () => {
    release();
    await writing;
    await t.vt.advance(10);
  };
}

test('turned off and on while the 6th deaf link waits in the write lane: the new round is not given up', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await deafLinks(t, 5);
    while (t.asked.length < 6) await t.vt.advance(500);
    const release = holdLane(t);
    await t.vt.advance(3500);
    t.app.homey.settings.set('holdLaterBridge', false);
    t.bridge.applyMode();
    t.app.homey.settings.set('holdLaterBridge', true);
    t.bridge.applyMode();
    await release();
  });
  assert.equal(t.bridge._held, true);
  assert.equal(t.bridge._laterGaveUp, false);
});

test('a first generation dimmer added while the 6th deaf link waits in the write lane: the first generation held link is not given up', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await deafLinks(t, 5);
    while (t.asked.length < 6) await t.vt.advance(500);
    const release = holdLane(t);
    await t.vt.advance(3500);
    toGen1(t);
    await release();
  });
  assert.equal(t.bridge._held, true);
  assert.equal(t.bridge._laterGaveUp, false);
});

test('a first generation dimmer added while a deaf link waits in the write lane: that link is not let go as deaf', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(31500);
    const release = holdLane(t);
    await t.vt.advance(3500);
    toGen1(t);
    await release();
  });
  assert.deepEqual(t.reasons, ['held-first-generation']);
});

test('a first generation dimmer added while a link ready late waits in the write lane: that link is not let go as late', async () => {
  const t = home({ links: [{ readyMs: 7400 }] });
  await onClock(t, async () => {
    const release = holdLane(t);
    t.bridge.applyMode();
    await t.vt.advance(1500);
    toGen1(t);
    await release();
  });
  assert.deepEqual(t.reasons, ['held-first-generation']);
});

test('a first generation dimmer added while the link through a later node is held: let go in the write lane, and the next link is held by the first generation rules', async () => {
  const t = home();
  t.bridge._preferredUuid = 'made-up-later-node';
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(5000);
    const release = holdLane(t);
    toGen1(t);
    await t.vt.advance(10);
    assert.deepEqual(t.reasons, [], 'not while a packet is written');
    await release();
    await t.vt.advance(3000);
  });
  assert.deepEqual(t.reasons, ['held-first-generation']);
  assert.equal(t.connects(), 2);
  assert.equal(t.connectOptions[0].pinPreferred, true, 'the first held link to the node chosen before');
  assert.equal(t.connectOptions[1].pinPreferred, false, 'the next one from a scan, as a first generation one');
  assert.equal(t.bridge._preferredUuid, null, 'the node chosen before is forgotten');
  assert.equal(t.app.homey.settings.get('bridgeUuid'), null, 'also the stored one');
  assert.equal(t.bridge._viaLater, false);
  assert.ok(t.heartbeats.includes(2), 'the heartbeat on the next link');
  assert.equal(status(t, /a first generation dimmer is here now/).length, 1, t.lines.join('\n'));
});

test('the first generation dimmer deleted while its link is held: kept with the heartbeat; the next link through a later node is watched', async () => {
  const t = home();
  t.app.gen1Added = true;
  t.app.homey.settings.set('keepConnected', true);
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(2000);
    assert.equal(t.bridge._viaLater, false);
    t.app.gen1Added = false;
    t.bridge.applyMode();
    await t.vt.advance(40000);
    assert.deepEqual(t.reasons, [], 'the first generation link is kept');
    assert.deepEqual(t.asked, [], 'and not checked');
    assert.ok(t.heartbeats.length >= 1 && t.heartbeats.every((connNo) => connNo === 1));
    await t.bridge._disconnect('remote-hangup');
    await t.vt.advance(33000);
  });
  assert.equal(t.bridge._viaLater, true);
  assert.equal(t.asked.length, 1, 'the later link is checked');
});

test('turned off and on while the 6th deaf link is being let go: the new round is not given up', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await deafLinks(t, 5);
    while (t.asked.length < 6) await t.vt.advance(500);
    const disconnect = t.bridge._disconnect;
    let release = null;
    t.bridge._disconnect = (reason) => (reason === 'held-later-deaf' && !release
      ? new Promise((resolve) => { release = () => resolve(disconnect(reason)); })
      : disconnect(reason));
    await t.vt.advance(3500);
    assert.ok(release, 'the 6th is being let go');
    t.app.homey.settings.set('holdLaterBridge', false);
    t.bridge.applyMode();
    t.app.homey.settings.set('holdLaterBridge', true);
    t.bridge.applyMode();
    release();
    await t.vt.advance(10);
  });
  assert.equal(t.bridge._held, true);
  assert.equal(t.bridge._laterGaveUp, false);
});

test('a first generation dimmer added while the held link through a later node is connecting: let go once it is up', async () => {
  let t;
  t = home({ links: [{ during: () => toGen1(t) }, {}] });
  t.bridge._preferredUuid = 'made-up-later-node';
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(3000);
  });
  assert.deepEqual(t.reasons, ['held-first-generation']);
  assert.equal(t.connectOptions[1].pinPreferred, false, 'the next one from a scan');
  assert.equal(t.bridge._viaLater, false);
});

test('a first generation dimmer added before the held link through a later node is up, and the connect stores its node: let go once it is up, and the stored node is forgotten', async () => {
  let t;
  // A connect that ends well stores its node as the bridge.
  const stores = () => {
    t.bridge._preferredUuid = 'made-up-later-node';
    t.bridge._storedUuid = 'made-up-later-node';
    t.app.homey.settings.set('bridgeUuid', 'made-up-later-node');
  };
  t = home({
    links: [{
      later: true, uuid: 'made-up-later-node', before: () => toGen1(t), during: stores,
    }, {}],
  });
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(3000);
  });
  assert.deepEqual(t.reasons, ['held-first-generation']);
  assert.equal(t.app.homey.settings.get('bridgeUuid'), null, 'the stored later node is forgotten');
  assert.equal(t.bridge._preferredUuid, null);
  assert.equal(t.bridge._viaLater, false, 'the next link is through a first generation node');
});

test('a first generation home with the Gen2 to 4 setting off: "Keep dimmers connected" turned off and on while a held link through a later node connects; the stored bridge stays and the link is kept', async () => {
  let t;
  const toggle = () => {
    t.app.homey.settings.set('keepConnected', false);
    t.bridge.applyMode();
    t.app.homey.settings.set('keepConnected', true);
    t.bridge.applyMode();
  };
  t = home({ links: [{ later: true, before: toggle }, { later: true }] });
  t.app.gen1Added = true;
  t.app.homey.settings.set('holdLaterBridge', false);
  t.app.homey.settings.set('keepConnected', true);
  t.app.homey.settings.set('bridgeUuid', 'made-up-gen1-node');
  t.bridge._preferredUuid = 'made-up-gen1-node';
  t.bridge._storedUuid = 'made-up-gen1-node';
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(3000);
  });
  assert.equal(t.bridge._viaLater, true);
  assert.deepEqual(t.reasons.filter((r) => r === 'held-first-generation'), [], 'the link is not let go');
  assert.equal(t.app.homey.settings.get('bridgeUuid'), 'made-up-gen1-node', 'the stored bridge stays');
  assert.equal(t.bridge._preferredUuid, 'made-up-gen1-node');
});

test('a device added while there was none to ask: asked at the next check, 30 s after the one before, and the link is checked as any other', async () => {
  let none = true;
  const t = home({ ask: (avoid) => (none ? null : (avoid === OTHER_ID ? PILL_ID : OTHER_ID)) });
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(31500);
    assert.equal(t.asked.length, 1);
    none = false; // a device was added
    await t.vt.advance(30000);
    assert.equal(t.asked.length, 2);
    await t.vt.advance(3500);
  });
  assert.deepEqual(t.reasons, ['held-later-deaf']);
});

test('a device added while the link is held: it counts as another node from then', async () => {
  const here = [OTHER_ID];
  const t = home({ bridge: false, here });
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(2000);
    here.push(PILL_ID);
    t.bridge.applyMode(); // PILL_ID was added
    for (let i = 0; i < 3; i += 1) {
      await t.vt.advance(20000);
      t.bridge._noteLinkFrame(PILL_ID);
    }
  });
  assert.deepEqual(t.asked, []);
});

// Runs deaf links until the held link is given up, or n of them.
async function deafLinks(t, n) {
  for (let i = 0; i < n && t.bridge._held; i += 1) await t.vt.advance(36000);
}

test('6 deaf links in the last 60 min: the held link is given up with one line, and status is polled as without it; tried again after 60 min', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await deafLinks(t, 10);
    assert.equal(t.bridge._held, false, 'given up');
    assert.equal(t.reasons.filter((r) => r === 'held-later-deaf').length, 6, 'each let go in the write lane, the 6th too');
    assert.deepEqual(t.reasons.filter((r) => r === 'held-link-off'), [], 'the 6th is let go before the held link is given up');
    await t.vt.advance(10000);
    assert.ok(t.polls.length >= 1, 'status polled');
    await t.vt.advance(60 * 60 * 1000);
    assert.equal(t.bridge._held, true, 'tried again after 60 min');
  });
  assert.deepEqual(status(t, /connected \(test\) off/).map((line) => line.slice(line.indexOf('keep'))),
    ['keep SG LEDDim Gen2 to 4 connected (test) off (6 deaf links in the last 60 min; tried again in 60 min, or when it is turned off and on); status polling every 5 min']);
});

test('given up: turned off and on, it starts again; the guard on decoding is not reset by that', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await deafLinks(t, 10);
    assert.equal(t.bridge._held, false);
    t.app.homey.settings.set('holdLaterBridge', false);
    t.bridge.applyMode();
    t.app.homey.settings.set('holdLaterBridge', true);
    t.bridge.applyMode();
    assert.equal(t.bridge._held, true, 'on again');
    t.bridge._heldGaveUp = true;
    t.bridge._stopHeld('decoding');
    t.app.homey.settings.set('holdLaterBridge', false);
    t.bridge.applyMode();
    t.app.homey.settings.set('holdLaterBridge', true);
    t.bridge.applyMode();
    assert.equal(t.bridge._held, false, 'the guard on decoding stays until the app restarts');
  });
});

test('deaf links older than 60 min do not count', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await deafLinks(t, 5);
    assert.equal(t.bridge._held, true);
    // Heard for an hour: a frame from another node every 20 s.
    for (let i = 0; i < 190; i += 1) {
      t.bridge._noteLinkFrame(OTHER_ID);
      await t.vt.advance(20000);
    }
    await deafLinks(t, 1);
    assert.equal(t.bridge._held, true, 'one more deaf link, the five before are over an hour old');
  });
});

test('commands go on the held later link: the age rule of a link that is not held does not roll it', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(1500);
    await t.vt.advance(20000);
    assert.equal(t.bridge._canHoldLink(), true);
    t.bridge._preemptStatusForTx = async () => {};
    await t.bridge._ensureTxConnected();
  });
  assert.deepEqual(t.reasons, []);
  assert.equal(t.connects(), 1);
});

test('the minute line of a held later link is always logged; a first generation one only with detailed logging, as before', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(2000);
    for (let i = 0; i < 12; i += 1) t.bridge._noteLinkFrame(OTHER_ID);
    t.bridge._noteLinkFrame(BRIDGE_ID);
    t.bridge._heldMinute.reads += 97;
    await t.vt.advance(20000);
    t.bridge._noteLinkFrame(OTHER_ID);
    await t.vt.advance(20000);
    t.bridge._noteLinkFrame(OTHER_ID);
    await t.vt.advance(18000);
  });
  const minute = status(t, /held later link: up/).map((line) => line.slice(line.indexOf('held')));
  assert.deepEqual(minute, ['held later link: up 59/60 s, 8005 read 97 (0 failed), from other nodes 14, deaf links 0 (this hour 0)']);
  const gen1 = home({ gen1: true });
  await onClock(gen1, async () => {
    gen1.bridge.applyMode();
    await gen1.vt.advance(60000);
  });
  assert.equal(gen1.lines.filter((l) => l.includes('held later link') || l.includes('held link: last')).length, 0, 'not without detailed logging');
});

test('a first generation home with the Gen2 to 4 setting on: the heartbeat as before; no relink, no check, no later lines', async () => {
  const t = home({ gen1: true, links: [{ readyMs: 7400 }] });
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(70000);
  });
  assert.ok(t.heartbeats.length >= 1 && t.heartbeats.every((connNo) => connNo === 1), 'the heartbeat on the link, as before');
  assert.deepEqual(t.reasons, [], 'no relink, no deaf link');
  assert.deepEqual(t.asked, []);
  assert.deepEqual(t.lines.filter((l) => /held later link|later than 4 s/.test(l)), []);
  assert.equal(status(t, /keep dimmers connected: holding the link to the bridge, status live/).length, 1);
});

// ---- letting the link go: every action against every state
//
// Whatever lets go of a held link through a later node, or gives it up,
// decides in the write lane: for the same round and the same link, with no
// command queued or being written, and no request waiting for its answer
// (the check's own FF04 is not one). Until then it waits, and lets go in the
// first free moment. After 10 s the queue no longer counts: between two
// packets, once no request waits for its answer; after 30 s, also while one
// does. Turned off and on, or a first generation dimmer added, meanwhile:
// the new round decides.

const PACKET = Buffer.alloc(10); // one part, written to 8004

// Commands go the whole way through send, on the link that is up (a new one
// when there is none). holdWrites: a packet's write waits until it is
// released; holdConnect: a command waits before its packet reaches the lane.
function sendPath(t) {
  const connect = { hold: false, waiting: [] };
  t.bridge._preemptStatusForTx = async () => {};
  t.bridge._ensureTxConnected = async () => {
    if (connect.hold) await waitAt(connect);
    if (!t.bridge._peripheral) await t.bridge._ensureConnected({ purpose: 'tx' });
  };
  const free = (gate) => {
    gate.hold = false;
    for (const go of gate.waiting.splice(0)) go();
  };
  return {
    holdWrites: () => {
      t.writes.hold = true;
    },
    writing: () => t.writes.waiting.length > 0,
    releaseWrites: () => free(t.writes),
    releaseOne: () => {
      const go = t.writes.waiting.shift();
      if (go) go();
    },
    holdConnect: () => {
      connect.hold = true;
    },
    releaseConnect: () => free(connect),
  };
}

const count = (t, reason) => t.reasons.filter((r) => r === reason).length;
const laterOff = (t) => {
  t.app.homey.settings.set('holdLaterBridge', false);
  t.bridge.applyMode();
};
const laterOn = (t) => {
  t.app.homey.settings.set('holdLaterBridge', true);
  t.bridge.applyMode();
};
const keep = (t, on) => {
  t.app.homey.settings.set('keepConnected', on);
  t.bridge.applyMode();
};
const secondDimmer = (t) => {
  t.app.gen1Added = 2;
  t.bridge.applyMode();
};

// arm: up to where the action is about to happen; early(t) is called once
// the first link is up. fire: the action happens (within fireMs). done: what
// holds once the link is let go. offOn and gen1: turned off and on, and a
// first generation dimmer added, while the action waits; afterOffOn and
// afterGen1: what holds then (before: how many times the action's reason
// was there before; links: the connects before).
const ACTIONS = [
  {
    name: 'a deaf link',
    reason: 'held-later-deaf',
    fireMs: 2600,
    arm: async (t, early) => {
      t.bridge.applyMode();
      await t.vt.advance(2000);
      early(t);
      await t.vt.advance(29500);
      assert.equal(t.asked.length, 1, 'the check has asked, and listens for 3 s');
    },
    fire: (t) => t.vt.advance(2600),
    done: (t) => {
      assert.equal(t.bridge._held, true);
      assert.equal(t.bridge._laterDeafAt.length, 1, 'counted when it is let go');
    },
    offOn: (t) => {
      laterOff(t);
      laterOn(t);
    },
    afterOffOn: (t) => {
      assert.deepEqual(t.reasons, [], 'not let go: the new round keeps the link');
      assert.equal(t.bridge._held, true);
      assert.equal(t.bridge._laterDeafAt.length, 0, 'not counted as deaf');
    },
    gen1: toGen1,
    afterGen1: (t) => {
      assert.deepEqual(t.reasons, ['held-first-generation']);
      assert.equal(t.bridge._held, true);
    },
  },
  {
    name: 'a link ready late',
    reason: 'held-later-ready-late',
    links: [{}, { readyMs: 7400 }, {}],
    fireMs: 1100,
    arm: async (t, early) => {
      t.bridge.applyMode();
      await t.vt.advance(1500);
      early(t);
      await t.bridge._disconnect('remote-hangup');
      await t.bridge._ensureConnected(); // a command's link, ready at 7.4 s
    },
    fire: (t) => t.vt.advance(1100),
    done: (t) => {
      assert.equal(t.bridge._held, true);
      assert.equal(t.connects(), 3, 'linked once more');
    },
    offOn: (t) => {
      laterOff(t);
      laterOn(t);
    },
    afterOffOn: (t) => {
      assert.deepEqual(t.reasons, ['remote-hangup', 'held-later-ready-late'], 'once, by the new round, after the packet');
      assert.equal(t.bridge._held, true);
    },
    gen1: toGen1,
    afterGen1: (t) => {
      assert.deepEqual(t.reasons, ['remote-hangup', 'held-first-generation']);
      assert.equal(t.bridge._held, true);
    },
  },
  {
    name: 'giving up after 6 deaf links',
    reason: 'held-later-deaf',
    fireMs: 3100,
    arm: async (t, early) => {
      t.bridge.applyMode();
      await t.vt.advance(2000);
      early(t);
      await deafLinks(t, 5);
      for (let i = 0; i < 200 && t.asked.length < 6; i += 1) await t.vt.advance(500);
      assert.equal(t.asked.length, 6, 'the check of the 6th link has asked');
      assert.equal(count(t, 'held-later-deaf'), 5);
    },
    fire: (t) => t.vt.advance(3100),
    done: (t) => {
      assert.equal(t.bridge._held, false, 'given up');
      assert.equal(t.bridge._laterGaveUp, true);
    },
    offOn: (t) => {
      laterOff(t);
      laterOn(t);
    },
    afterOffOn: (t) => {
      assert.equal(t.reasons.length, 5, 'the 6th is not let go: the new round keeps the link');
      assert.equal(t.bridge._held, true);
      assert.equal(t.bridge._laterGaveUp, false, 'the new round is not given up');
    },
    gen1: toGen1,
    afterGen1: (t) => {
      assert.equal(count(t, 'held-later-deaf'), 5);
      assert.equal(count(t, 'held-first-generation'), 1);
      assert.equal(t.bridge._held, true, 'the first generation hold is not given up');
      assert.equal(t.bridge._laterGaveUp, false);
    },
  },
  {
    name: 'a first generation dimmer added, "Keep dimmers connected" on',
    reason: 'held-first-generation',
    fireMs: 10,
    arm: async (t, early) => {
      t.bridge.applyMode();
      await t.vt.advance(1500);
      early(t);
      await t.vt.advance(500);
    },
    fire: async (t) => {
      toGen1(t);
      await t.vt.advance(10);
    },
    done: (t) => {
      assert.equal(t.bridge._held, true);
      assert.equal(t.app.homey.settings.get('bridgeUuid'), null, 'the stored bridge is forgotten');
    },
    offOn: (t) => {
      keep(t, false);
      keep(t, true);
    },
    afterOffOn: (t) => {
      assert.deepEqual(t.reasons, ['held-first-generation'], 'once, by the new first generation round, after the packet');
      assert.equal(t.bridge._held, true);
    },
    gen1: secondDimmer,
    afterGen1: (t) => {
      assert.deepEqual(t.reasons, ['held-first-generation'], 'once');
      assert.equal(t.bridge._held, true);
    },
  },
  {
    name: 'a first generation dimmer added, "Keep dimmers connected" off',
    reason: 'held-first-generation',
    fireMs: 10,
    arm: async (t, early) => {
      t.bridge.applyMode();
      await t.vt.advance(1500);
      early(t);
      await t.vt.advance(500);
    },
    fire: async (t) => {
      t.app.gen1Added = 1;
      keep(t, false);
      await t.vt.advance(10);
    },
    done: (t) => {
      assert.equal(t.bridge._held, false);
      assert.equal(t.app.homey.settings.get('bridgeUuid'), null, 'the stored bridge is forgotten');
    },
    offOn: (t) => keep(t, true), // held again, as a first generation link
    afterOffOn: (t) => {
      assert.deepEqual(t.reasons, ['held-first-generation'], 'once, by the first generation round, after the packet');
      assert.equal(t.bridge._held, true);
    },
    gen1: secondDimmer,
    afterGen1: (t) => {
      assert.deepEqual(t.reasons, ['held-first-generation'], 'once');
      assert.equal(t.bridge._held, false);
    },
  },
  {
    name: 'the setting turned off',
    reason: 'held-link-off',
    fireMs: 10,
    arm: async (t, early) => {
      t.bridge.applyMode();
      await t.vt.advance(1500);
      early(t);
      await t.vt.advance(500);
    },
    fire: async (t) => {
      laterOff(t);
      await t.vt.advance(10);
    },
    done: (t) => assert.equal(t.bridge._held, false),
    offOn: laterOn, // on again
    afterOffOn: (t, before, links) => {
      assert.deepEqual(t.reasons, [], 'not let go: held again on the same link');
      assert.equal(t.connects(), links);
      assert.equal(t.bridge._held, true);
    },
    gen1: toGen1,
    afterGen1: (t) => {
      assert.deepEqual(t.reasons, ['held-first-generation'], 'let go by the first generation round, after the packet');
      assert.equal(t.bridge._held, true);
    },
  },
];

const STATES = [
  {
    name: 'a packet being written',
    run: async (t, a, before) => {
      const path = sendPath(t);
      path.holdWrites();
      const sending = t.bridge.send(PACKET, { key: 'made-up:1' });
      await t.vt.advance(10);
      assert.ok(path.writing(), 'the packet is being written');
      await a.fire(t);
      await t.vt.advance(2000);
      assert.equal(count(t, a.reason), before, 'not let go while the packet is written');
      path.releaseWrites();
      assert.equal((await sending).ok, true, 'the packet is written');
      await t.vt.advance(1000);
      assert.equal(count(t, a.reason), before + 1, 'let go once it is written');
      a.done(t);
    },
  },
  {
    name: 'a request in the queue',
    run: async (t, a, before) => {
      const path = sendPath(t);
      path.holdConnect();
      const sending = t.bridge.send(PACKET, { key: 'made-up:1', listenMs: 3000 });
      await t.vt.advance(10);
      await a.fire(t);
      await t.vt.advance(2000);
      assert.equal(count(t, a.reason), before, 'not let go while the request is queued');
      path.releaseConnect();
      assert.equal((await sending).ok, true, 'the request is written on the link');
      await t.vt.advance(2500);
      assert.equal(count(t, a.reason), before, 'nor while it waits for its answer');
      await t.vt.advance(1500);
      assert.equal(count(t, a.reason), before + 1, 'let go when its answer can have come');
      a.done(t);
    },
  },
  {
    name: 'a request waiting for its answer',
    run: async (t, a, before) => {
      sendPath(t);
      const sent = await t.bridge.send(PACKET, { key: 'made-up:1', listenMs: 5000 });
      assert.equal(sent.ok, true);
      await a.fire(t);
      await t.vt.advance(4400 - a.fireMs);
      assert.equal(count(t, a.reason), before, 'not let go while the request waits for its answer');
      await t.vt.advance(1200);
      assert.equal(count(t, a.reason), before + 1, 'let go when its answer can have come');
      a.done(t);
    },
  },
  {
    name: 'turned off and on while it waits',
    run: async (t, a, before) => {
      const path = sendPath(t);
      path.holdWrites();
      const sending = t.bridge.send(PACKET, { key: 'made-up:1' });
      await t.vt.advance(10);
      await a.fire(t);
      await t.vt.advance(500);
      assert.equal(count(t, a.reason), before, 'waiting behind the packet');
      const links = t.connects();
      a.offOn(t);
      await t.vt.advance(10);
      assert.equal(count(t, a.reason), before, 'nothing let go under the packet');
      path.releaseWrites();
      assert.equal((await sending).ok, true);
      await t.vt.advance(2000);
      a.afterOffOn(t, before, links);
    },
  },
  {
    name: 'a first generation dimmer added while it waits',
    run: async (t, a, before) => {
      const path = sendPath(t);
      path.holdWrites();
      const sending = t.bridge.send(PACKET, { key: 'made-up:1' });
      await t.vt.advance(10);
      await a.fire(t);
      await t.vt.advance(500);
      assert.equal(count(t, a.reason), before, 'waiting behind the packet');
      a.gen1(t);
      await t.vt.advance(10);
      assert.equal(count(t, 'held-first-generation') + count(t, a.reason), before, 'nothing let go under the packet');
      path.releaseWrites();
      assert.equal((await sending).ok, true);
      await t.vt.advance(2000);
      a.afterGen1(t, before);
    },
  },
  {
    name: 'the bridge paired while the link is held',
    home: { bridge: false, here: [OTHER_ID, PILL_ID] },
    // The bridge becomes a device here, and is heard every 5 s from then.
    early: (t) => {
      t.app.bridgePaired = true;
      t.bridge.applyMode();
      const { kind, id } = t.bridge._hearingBridge(t.bridge._hearing);
      assert.deepEqual({ kind, id }, { kind: 'here', id: BRIDGE_ID }, 'the bridge of the link that is up is the device paired now');
      t.bridge._noteLinkFrame(BRIDGE_ID);
      assert.equal(t.bridge._heldMinute.others, 0, 'what it sends is not from another node');
      t.vt.setInterval(() => t.bridge._noteLinkFrame(BRIDGE_ID), 5000);
    },
    run: async (t, a, before) => {
      await a.fire(t);
      await t.vt.advance(1000);
      assert.equal(count(t, a.reason), before + 1, 'let go; what the bridge sends is not from another node');
      assert.ok(t.asked.every((q) => q.avoid === BRIDGE_ID), 'the check does not ask the bridge');
      a.done(t);
    },
  },
];

for (const a of ACTIONS) {
  for (const s of STATES) {
    test(`let go: ${a.name} / ${s.name}`, async () => {
      const t = home({ links: a.links || [{}], ...(s.home || {}) });
      t.bridge._preferredUuid = 'made-up-later-node';
      t.bridge._storedUuid = 'made-up-later-node';
      t.app.homey.settings.set('bridgeUuid', 'made-up-later-node');
      await onClock(t, async () => {
        await a.arm(t, s.early || (() => {}));
        await s.run(t, a, count(t, a.reason));
      });
    });
  }
}

test('commands close together: a link waiting to be let go is let go in the first free moment between them', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(31500);
    const path = sendPath(t);
    path.holdWrites();
    const first = t.bridge.send(PACKET, { key: 'made-up:1' });
    await t.vt.advance(2600); // the check's 3 s are over: deaf, waiting
    assert.deepEqual(t.reasons, []);
    await t.vt.advance(200);
    path.releaseOne();
    assert.equal((await first).ok, true);
    await t.vt.advance(100);
    assert.deepEqual(t.reasons, ['held-later-deaf'], 'at once when the command is done, not at the next look 0.5 s after the one before');
    const second = t.bridge.send(PACKET, { key: 'made-up:2' });
    await t.vt.advance(100);
    path.releaseWrites();
    assert.equal((await second).ok, true, 'the next command goes on a new link');
    await t.vt.advance(1000);
  });
  assert.equal(count(t, 'held-later-deaf'), 1);
});

test('commands close together that listen for no answer, without a free moment for 10 s: the link is let go between two packets, and the packet behind goes on a new link', async () => {
  const t = home();
  const sent = [];
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(31500);
    const path = sendPath(t);
    path.holdWrites();
    // One packet is being written at any time, and the next is queued
    // before it is done.
    sent.push(t.bridge.send(PACKET, { key: 'made-up:0' }));
    for (let i = 1; i <= 14; i += 1) {
      await t.vt.advance(500);
      sent.push(t.bridge.send(PACKET, { key: `made-up:${i}` }));
      await t.vt.advance(500);
      if (i === 12) assert.deepEqual(t.reasons, [], 'kept for 10 s (deaf at 34.0 s, now 43.5 s)');
      path.releaseOne();
    }
    assert.equal(count(t, 'held-later-deaf'), 1, 'let go after 10 s, when the packet being written was done');
    await t.vt.advance(100);
    path.releaseWrites();
    const results = await Promise.all(sent);
    assert.ok(results.every((r) => r.ok === true), 'every command is written, the ones behind on a new link');
    await t.vt.advance(1000);
  });
  assert.equal(count(t, 'held-later-deaf'), 1);
  assert.equal(status(t, /let go \(held-later-deaf\) between two packets, after 10 s without a free moment$/).length, 1, t.lines.join('\n'));
  assert.equal(status(t, /still waits for its answer/).length, 0);
});

test('a request waiting for its answer when the 10 s are over has its answer time: the queue no longer counts, and the link is let go between two packets once the answer can have come', async () => {
  const t = home();
  const sent = [];
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(31500);
    const path = sendPath(t);
    path.holdWrites();
    // One packet is being written at any time, and the next is queued
    // before it is done. The 11th is a request: written at 43.5 s, it
    // waits for its answer until 46.5 s.
    sent.push(t.bridge.send(PACKET, { key: 'made-up:0' }));
    for (let i = 1; i <= 15; i += 1) {
      await t.vt.advance(500);
      sent.push(t.bridge.send(PACKET, i === 11 ? { key: 'made-up:11', listenMs: 3000 } : { key: `made-up:${i}` }));
      await t.vt.advance(500);
      if (i === 13) assert.deepEqual(t.reasons, [], 'kept for 10 s (deaf at 34.0 s, now 44.5 s)');
      if (i === 15) assert.deepEqual(t.reasons, [], 'at 46.5 s, before the packet is done: the request has had 2 s of its 3 s when the 10 s were over, and gets the rest');
      path.releaseOne();
    }
    await t.vt.advance(100);
    assert.deepEqual(t.reasons, ['held-later-deaf'], 'let go at 46.5 s, between two packets, with commands still queued');
    path.releaseWrites();
    const results = await Promise.all(sent);
    assert.ok(results.every((r) => r.ok === true), 'every command is written, the ones behind on a new link');
    await t.vt.advance(1000);
  });
  assert.equal(count(t, 'held-later-deaf'), 1);
  assert.equal(status(t, /let go \(held-later-deaf\) between two packets, after 12 s without a free moment$/).length, 1, t.lines.join('\n'));
  assert.equal(status(t, /still waits for its answer/).length, 0);
});

test('the request being written when the 10 s are over has its answer time: the link is not let go in the lane right behind its write', async () => {
  const t = home();
  const sent = [];
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(31500);
    const path = sendPath(t);
    path.holdWrites();
    // One packet is being written at any time, and the next is queued
    // before it is done. The 12th is a request: being written from 43.5 s
    // to 44.5 s, with the 10 s over at 44.0 s, it waits for its answer
    // until 47.5 s.
    sent.push(t.bridge.send(PACKET, { key: 'made-up:0' }));
    for (let i = 1; i <= 16; i += 1) {
      await t.vt.advance(500);
      sent.push(t.bridge.send(PACKET, i === 12 ? { key: 'made-up:12', listenMs: 3000 } : { key: `made-up:${i}` }));
      await t.vt.advance(500);
      if (i === 13) assert.deepEqual(t.reasons, [], 'at 44.5 s, before the request is written');
      if (i === 14) assert.deepEqual(t.reasons, [], 'at 45.5 s: not let go right behind the request\'s write');
      if (i === 16) assert.deepEqual(t.reasons, [], 'at 47.5 s, before the packet is done');
      path.releaseOne();
    }
    await t.vt.advance(100);
    assert.deepEqual(t.reasons, ['held-later-deaf'], 'let go at 47.5 s, between two packets');
    path.releaseWrites();
    const results = await Promise.all(sent);
    assert.ok(results.every((r) => r.ok === true), 'every command is written, the ones behind on a new link');
    await t.vt.advance(1000);
  });
  assert.equal(count(t, 'held-later-deaf'), 1);
  assert.equal(status(t, /let go \(held-later-deaf\) between two packets, after 13 s without a free moment$/).length, 1, t.lines.join('\n'));
  assert.equal(status(t, /still waits for its answer/).length, 0);
});

test('the hold through a later node starts while a request on a link that is not held waits for its answer: that link is let go when the answer can have come; a first generation hold lets go at once, as before', async () => {
  {
    const t = home();
    t.app.homey.settings.set('holdLaterBridge', false);
    await onClock(t, async () => {
      t.bridge.applyMode();
      await t.vt.advance(1000);
      sendPath(t);
      assert.equal((await t.bridge.send(PACKET, { key: 'made-up:1', listenMs: 5000 })).ok, true);
      assert.equal(t.connects(), 1, 'the command\'s link');
      await t.vt.advance(1000);
      laterOn(t);
      await t.vt.advance(3500);
      assert.deepEqual(t.reasons, [], '0.5 s before the answer time is over');
      assert.ok(!(t.bridge._hearing && t.bridge._hearing.connNo === 1), 'not taken as the held one meanwhile');
      await t.vt.advance(1000);
      assert.deepEqual(t.reasons, ['held-link-start'], 'let go when the answer can have come');
      await t.vt.advance(3000);
    });
    assert.deepEqual(t.reasons, ['held-link-start']);
    assert.equal(t.connects(), 2, 'the held link is opened in its place');
    assert.equal(t.bridge._held, true);
    assert.ok(t.bridge._hearing && t.bridge._hearing.connNo === 2, 'and watched');
  }
  {
    const t = home({ gen1: true });
    t.app.homey.settings.set('keepConnected', false);
    await onClock(t, async () => {
      t.bridge.applyMode();
      await t.vt.advance(1000);
      sendPath(t);
      assert.equal((await t.bridge.send(PACKET, { key: 'made-up:1', listenMs: 5000 })).ok, true);
      await t.vt.advance(1000);
      keep(t, true);
      await t.vt.advance(100);
      assert.deepEqual(t.reasons, ['held-link-start'], 'a first generation hold: at once');
    });
  }
});

test('requests one after another, each waiting for its answer: the link is let go after 30 s, also while one waits, with a line of its own', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(31500);
    sendPath(t);
    await t.vt.advance(2000);
    // A request every second from 33.5 s, each listening for 3 s. Deaf at
    // 34.0 s: 30 s of that is 64.0 s.
    for (let i = 0; i <= 30; i += 1) {
      assert.equal((await t.bridge.send(PACKET, { key: `made-up:${i}`, listenMs: 3000 })).ok, true);
      if (i === 11) assert.deepEqual(t.reasons, [], 'at 44.5 s: not let go under a request after 10 s');
      if (i === 30) assert.deepEqual(t.reasons, [], 'at 63.5 s');
      await t.vt.advance(i === 30 ? 400 : 1000);
    }
    assert.deepEqual(t.reasons, [], 'at 63.9 s');
    await t.vt.advance(200);
    assert.deepEqual(t.reasons, ['held-later-deaf'], 'at 64.0 s, while the last request waits until 66.5 s');
    await t.vt.advance(1000);
  });
  assert.equal(status(t, /let go \(held-later-deaf\) while a request still waits for its answer, after 30 s without a free moment$/).length, 1, t.lines.join('\n'));
  assert.equal(status(t, /between two packets/).length, 0);
  assert.equal(status(t, /to be let go \(held-later-deaf\); waiting while a command is queued or written, at most 10 s, or a request waits for its answer, at most 30 s$/).length, 1, 'the wait is said once');
});

test('the wait to let go ends when the held link is turned off and on, and when the app stops', async () => {
  for (const how of ['off and on', 'the app stops']) {
    const t = home();
    await onClock(t, async () => {
      t.bridge.applyMode();
      await t.vt.advance(31500);
      sendPath(t);
      await t.bridge.send(PACKET, { key: 'made-up:1', listenMs: 5000 });
      await t.vt.advance(2600); // deaf, waiting for the request's answer time
      const waiting = t.bridge._letGo;
      assert.ok(waiting, 'waiting to be let go');
      const { timer } = waiting;
      assert.ok(t.vt.pending.has(timer), 'on its timer');
      if (how === 'off and on') {
        laterOff(t);
        laterOn(t);
      } else {
        await t.bridge.shutdown();
      }
      assert.equal(t.bridge._letGo, null, how);
      assert.equal(t.vt.pending.has(timer), false, `its timer is stopped (${how})`);
      await t.vt.advance(5000);
      assert.equal(count(t, 'held-later-deaf'), 0, how);
    });
  }
});

test('status polling does not start while a link waits to be let go; it starts once the link is let go', async () => {
  const t = home();
  t.bridge._statusPollTick = MeshBridge.prototype._statusPollTick; // the poll itself
  t.app.getPairedMeshIds = () => [];
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(2000);
    sendPath(t);
    await t.bridge.send(PACKET, { key: 'made-up:1', listenMs: 5000 });
    laterOff(t);
    // As if the last command was long ago, so the poll's own wait after a
    // command is not what holds it back.
    t.bridge._lastTxAt = 0;
    t.bridge._statusPollTick();
    await t.vt.advance(10);
    assert.ok(!t.bridge._statusRunning, 'no poll while the link waits to be let go');
    await t.vt.advance(4000);
    assert.deepEqual(t.reasons, [], 'the request still waits for its answer');
    assert.equal(t.connects(), 1);
    assert.equal(status(t, /poll: listening for status/).length, 0);
    await t.vt.advance(3000);
    assert.equal(t.reasons[0], 'held-link-off');
    assert.equal(status(t, /poll: listening for status/).length, 1, 'polled once the link is let go');
    assert.equal(t.connects(), 2, 'on a link of its own');
  });
});

test('a deaf link waiting to be let go, and another node heard meanwhile: the link is kept, and not counted as deaf', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(31500);
    const path = sendPath(t);
    path.holdWrites();
    const sending = t.bridge.send(PACKET, { key: 'made-up:1' });
    await t.vt.advance(3500);
    t.bridge._noteLinkFrame(OTHER_ID);
    await t.vt.advance(500);
    path.releaseWrites();
    await sending;
    await t.vt.advance(2000);
    assert.deepEqual(t.reasons, []);
    assert.equal(t.bridge._laterDeafAt.length, 0);
    assert.equal(t.asked.length, 1);
    await t.vt.advance(30000);
    assert.equal(t.asked.length, 2, 'checked again 30 s later');
  });
  assert.equal(status(t, /another node was heard while the link waited to be let go; kept$/).length, 1, t.lines.join('\n'));
  assert.equal(status(t, /deaf links 1/).length, 0);
});

test('a link ready late that waits to be let go is not taken as kept meanwhile: the next one, late too, is kept', async () => {
  const t = home({ links: [{}, { readyMs: 7400 }, { readyMs: 7400 }] });
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(1500);
    await t.bridge._disconnect('remote-hangup');
    await t.bridge._ensureConnected(); // a command's link, ready at 7.4 s
    const path = sendPath(t);
    path.holdWrites();
    const sending = t.bridge.send(PACKET, { key: 'made-up:1' });
    await t.vt.advance(3100); // three ticks while it waits
    assert.deepEqual(t.reasons, ['remote-hangup']);
    path.releaseWrites();
    await sending;
    await t.vt.advance(5000);
  });
  assert.deepEqual(t.reasons, ['remote-hangup', 'held-later-ready-late'], 'the third link, late too, is kept');
  assert.equal(t.connects(), 3);
});

test('a deaf link that goes by itself while it waits to be let go is not counted as deaf', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(31500);
    const path = sendPath(t);
    path.holdWrites();
    const sending = t.bridge.send(PACKET, { key: 'made-up:1' });
    await t.vt.advance(3500);
    await t.bridge._disconnect('remote-hangup');
    path.releaseWrites();
    await sending;
    await t.vt.advance(2000);
  });
  assert.deepEqual(t.reasons.filter((r) => r.startsWith('held-')), []);
  assert.equal(t.bridge._laterDeafAt.length, 0);
});

test('the check\'s own FF04, written through send and listening for its answer, is not a request waiting: a deaf link is let go when its 3 s are over', async () => {
  let t;
  t = home({
    ask: async (avoid) => {
      // Its listening ends a little after the check's 3 s here (made up:
      // Homey's timers and clock may differ).
      await t.bridge.send(PACKET, { key: 'csr:status:made-up', listenMs: 3400, quiet: true });
      return avoid === OTHER_ID ? PILL_ID : OTHER_ID;
    },
  });
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(2000);
    sendPath(t);
    await t.vt.advance(32200);
  });
  assert.equal(t.asked.length, 1);
  assert.deepEqual(t.reasons, ['held-later-deaf'], 'at 34.0 s, not later');
});

test('a request written before the check, still waiting for its answer when the check\'s 3 s are over, and one written meanwhile: the link is not let go under them', async () => {
  let t;
  t = home({
    ask: async (avoid) => {
      await t.bridge.send(PACKET, { key: 'csr:status:made-up', listenMs: 3000, quiet: true });
      return avoid === OTHER_ID ? PILL_ID : OTHER_ID;
    },
  });
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(2000);
    sendPath(t);
    await t.vt.advance(28500);
    await t.bridge.send(PACKET, { key: 'made-up:1', listenMs: 5000 }); // at 30.5 s, waits until 35.5 s
    await t.vt.advance(1000);
    assert.equal(t.asked.length, 1, 'the check asks at 31 s');
    await t.vt.advance(2000);
    await t.bridge.send(PACKET, { key: 'made-up:2', listenMs: 1000 }); // at 33.5 s, waits until 34.5 s
    await t.vt.advance(1700);
    assert.deepEqual(t.reasons, [], 'at 35.2 s the first still waits for its answer');
    await t.vt.advance(800);
    assert.deepEqual(t.reasons, ['held-later-deaf'], 'let go when their answers can have come');
  });
});

test('a first generation dimmer added, "Keep dimmers connected" not chosen, while a packet is written: the stored bridge is forgotten, and the link is let go after the packet', async () => {
  const t = home();
  t.bridge._preferredUuid = 'made-up-later-node';
  t.bridge._storedUuid = 'made-up-later-node';
  t.app.homey.settings.set('bridgeUuid', 'made-up-later-node');
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(2000);
    const path = sendPath(t);
    path.holdWrites();
    const sending = t.bridge.send(PACKET, { key: 'made-up:1' });
    await t.vt.advance(10);
    t.app.gen1Added = 1;
    t.bridge.applyMode();
    await t.vt.advance(1000);
    assert.equal(t.bridge._held, false, 'not held with one first generation dimmer');
    assert.deepEqual(t.reasons, [], 'not let go under the packet');
    assert.equal(t.app.homey.settings.get('bridgeUuid'), null, 'the stored bridge is forgotten');
    assert.equal(t.bridge._preferredUuid, null);
    path.releaseWrites();
    assert.equal((await sending).ok, true);
    await t.vt.advance(500);
    assert.deepEqual(t.reasons, ['held-first-generation']);
    await t.vt.advance(6000);
    assert.ok(t.polls.length >= 1, 'status is polled after');
  });
  assert.equal(status(t, /connected \(test\) off \(a first generation dimmer is here now\)/).length, 1, t.lines.join('\n'));
});

test('the bridge paired while the link is held: what it sends is not from another node, in the minute line and the link\'s line', async () => {
  const t = home({ bridge: false, here: [OTHER_ID, PILL_ID] });
  let line = '';
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(2000);
    t.app.bridgePaired = true;
    t.bridge.applyMode();
    for (let i = 0; i < 5; i += 1) {
      await t.vt.advance(8000);
      t.bridge._noteLinkFrame(BRIDGE_ID);
      if (i === 1 || i === 4) t.bridge._noteLinkFrame(OTHER_ID); // at 18 s and 42 s
    }
    const before = t.lines.length;
    t.bridge._linkLine({ ...t.bridge._linkStats, reads: null }, 'made-up', 41000);
    line = t.lines.slice(before).join('\n');
    await t.vt.advance(19000);
  });
  assert.deepEqual(t.asked, [], 'another node was heard within every 30 s');
  assert.deepEqual(status(t, /held later link: up/).map((l) => l.slice(l.indexOf('from'))),
    ['from other nodes 2, deaf links 0 (this hour 0)']);
  assert.match(line, /heard 7 frame\(s\) from 2 sender\(s\) after it was ready, 2 from other nodes than the bridge/);
});

test('the guard on decoding stops a held link through a later node: let go after the packet being written', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(2000);
    const path = sendPath(t);
    path.holdWrites();
    const sending = t.bridge.send(PACKET, { key: 'made-up:1' });
    await t.vt.advance(10);
    t.bridge._decodeMs = 6000;
    t.bridge._logHeldSummary();
    await t.vt.advance(1000);
    assert.equal(t.bridge._held, false);
    assert.equal(t.bridge._heldGaveUp, true);
    assert.deepEqual(t.reasons, [], 'not let go under the packet');
    path.releaseWrites();
    await sending;
    await t.vt.advance(500);
  });
  assert.deepEqual(t.reasons, ['held-link-off']);
});

test('the hold through a later node ends while its link is connecting: the link is let go once it is up, not left up', async () => {
  const ends = {
    'the setting turned off': { end: (t) => laterOff(t), reason: 'held-link-off' },
    'the guard on decoding': {
      end: (t) => {
        t.bridge._decodeMs = 6000;
        t.bridge._logHeldSummary();
      },
      reason: 'held-link-off',
    },
    'a first generation dimmer added, "Keep dimmers connected" off': {
      end: (t) => {
        t.app.gen1Added = 1;
        keep(t, false);
      },
      reason: 'held-first-generation',
    },
  };
  for (const [name, { end, reason }] of Object.entries(ends)) {
    for (const when of ['before', 'during']) { // before the link is up, and while it is made ready
      let t;
      // A connect that ends well stores its node as the bridge.
      const stores = () => {
        t.bridge._preferredUuid = 'made-up-later-node';
        t.bridge._storedUuid = 'made-up-later-node';
        t.app.homey.settings.set('bridgeUuid', 'made-up-later-node');
      };
      t = home({
        links: [when === 'before' ? { later: true, before: () => end(t), during: stores } : { later: true, during: () => end(t) }],
      });
      stores();
      await onClock(t, async () => {
        t.bridge.applyMode();
        await t.vt.advance(60000);
      });
      assert.equal(t.bridge._peripheral, null, `${name}, ${when}: no link left up`);
      assert.deepEqual(t.reasons, [reason], `${name}, ${when}`);
      assert.equal(t.bridge._held, false);
      assert.equal(t.bridge._hearing, null, `${name}, ${when}: not watched`);
      assert.equal(t.connects(), 1, `${name}, ${when}: status polling is the rig's stub, no new held link`);
      if (reason === 'held-first-generation') assert.equal(t.app.homey.settings.get('bridgeUuid'), null, 'the stored bridge is forgotten');
    }
  }
});

test('a link a command is still making ready is not taken as the held one: its ready time is not yet known', async () => {
  const t = home({ links: [{ readyMs: 7400 }, { readyMs: 7400 }, {}] });
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(1500); // the first, late, let go; the second, late too, kept
    assert.deepEqual(t.reasons, ['held-later-ready-late']);
    await t.bridge._disconnect('remote-hangup');
    // A command's link: up and subscribed, its connect not yet done, and
    // the ready time still the one of the link before.
    t.bridge._connecting = new Promise(() => {});
    await t.bridge._ensureConnected();
    t.bridge._readyAgeMs = 7400;
    await t.vt.advance(2100);
    assert.deepEqual(t.reasons, ['held-later-ready-late', 'remote-hangup'], 'not judged by the ready time of the link before');
    assert.ok(!(t.bridge._hearing && t.bridge._hearing.connNo === 3), 'not watched yet');
    t.bridge._readyAgeMs = 2000; // ready in time
    t.bridge._connecting = null;
    await t.vt.advance(1100);
    assert.ok(t.bridge._hearing && t.bridge._hearing.connNo === 3, 'taken as the held one when its connect is done');
  });
  assert.deepEqual(t.reasons, ['held-later-ready-late', 'remote-hangup']);
});

test('the first generation dimmer deleted and added again while its link through a first generation node is held: that link and the stored bridge are kept', async () => {
  for (const on of [true, false]) { // "Keep dimmers connected"
    const t = home({ links: [{ uuid: 'made-up-gen1-node' }] });
    t.app.gen1Added = true;
    t.app.homey.settings.set('keepConnected', true);
    t.app.homey.settings.set('bridgeUuid', 'made-up-gen1-node');
    t.bridge._preferredUuid = 'made-up-gen1-node';
    t.bridge._storedUuid = 'made-up-gen1-node';
    await onClock(t, async () => {
      t.bridge.applyMode();
      await t.vt.advance(2000);
      assert.equal(t.bridge._viaLater, false);
      t.app.gen1Added = false;
      t.bridge.applyMode(); // deleted: held on, on the same link
      await t.vt.advance(2000);
      t.app.gen1Added = true;
      keep(t, on); // added again
      await t.vt.advance(2000);
    });
    assert.equal(t.app.homey.settings.get('bridgeUuid'), 'made-up-gen1-node', `the stored bridge stays (${on})`);
    assert.equal(t.bridge._preferredUuid, 'made-up-gen1-node');
    assert.deepEqual(t.reasons, on ? [] : ['held-link-off'], 'kept while held; let go as a first generation link when not held');
  }
});

test('a first generation dimmer added while the held link goes through a first generation node that is not the stored bridge: the stored one is forgotten', async () => {
  for (const on of [true, false]) { // "Keep dimmers connected"
    const t = home({ links: [{ uuid: 'made-up-gen1-node' }] });
    t.app.gen1Added = true;
    t.app.homey.settings.set('keepConnected', true);
    await onClock(t, async () => {
      t.bridge.applyMode();
      await t.vt.advance(2000);
      assert.equal(t.bridge._viaLater, false);
      t.app.gen1Added = false;
      t.bridge.applyMode(); // deleted: held on, on the same link
      await t.vt.advance(2000);
      // A later node chosen and stored meanwhile.
      t.app.homey.settings.set('bridgeUuid', 'made-up-later-node');
      t.bridge._preferredUuid = 'made-up-later-node';
      t.bridge._storedUuid = 'made-up-later-node';
      t.app.gen1Added = true;
      keep(t, on); // a first generation dimmer added
      await t.vt.advance(2000);
    });
    assert.equal(t.app.homey.settings.get('bridgeUuid'), null, `the stored later node is forgotten (${on})`);
    assert.equal(t.bridge._storedUuid, null);
    assert.equal(t.bridge._preferredUuid, null);
    assert.deepEqual(t.reasons, on ? [] : ['held-link-off'], 'the link through the first generation node: kept while held, let go as a first generation link when not held');
  }
});

// The hold through a later node ended while its link was connecting, and
// that link waits to be let go: a hold that starts meanwhile takes it as one
// held through a later node.
test('a first generation dimmer added with "Keep dimmers connected" off while the held link through a later node connects, and turned on while a packet is written: let go after the packet, and the next link is held by the first generation rules', async () => {
  let t;
  let sending;
  t = home({
    links: [{
      later: true,
      before: () => {
        t.app.gen1Added = 1;
        keep(t, false);
      },
      during: () => {
        sending = t.bridge.send(PACKET, { key: 'made-up:1' });
      },
    }, {}],
  });
  await onClock(t, async () => {
    const path = sendPath(t);
    path.holdWrites();
    t.bridge.applyMode();
    await t.vt.advance(2000);
    assert.ok(path.writing(), 'the packet is being written');
    assert.deepEqual(t.reasons, []);
    keep(t, true);
    await t.vt.advance(2000);
    assert.deepEqual(t.reasons, [], 'not while the packet is written');
    path.releaseWrites();
    assert.equal((await sending).ok, true);
    await t.vt.advance(5000);
  });
  assert.deepEqual(t.reasons, ['held-first-generation'], 'not held on through the later node');
  assert.equal(t.connects(), 2);
  assert.equal(t.bridge._viaLater, false, 'the next link is through a first generation node');
  assert.equal(t.bridge._held, true);
});

test('the setting turned off while the held link through a later node connects, and on again while a request waits for its answer: the link is kept, and held on', async () => {
  let t;
  t = home({
    links: [{
      before: () => laterOff(t),
      during: async () => {
        await t.bridge.send(PACKET, { key: 'made-up:1', listenMs: 5000 });
      },
    }],
  });
  await onClock(t, async () => {
    sendPath(t);
    t.bridge.applyMode();
    await t.vt.advance(2000);
    assert.deepEqual(t.reasons, [], 'the request waits for its answer');
    laterOn(t);
    await t.vt.advance(10000);
  });
  assert.deepEqual(t.reasons, [], 'not let go under the request, and held that way again');
  assert.equal(t.connects(), 1);
  assert.ok(t.bridge._hearing && t.bridge._hearing.connNo === 1, 'watched as the held one');
});

// The hourly scan finds another node clearly stronger.
function strongerNode(t) {
  t.bridge._preferredUuid = 'made-up-node';
  t.bridge._discover = async () => [{ uuid: 'made-up-other-node', rssi: -50, localName: '@ND3C4D' }];
  t.bridge._bridgeNodes = (advs) => advs;
  t.bridge._cacheAdv = () => {};
  t.bridge._reportScanSignal = () => {};
  t.bridge._pickBridge = (sg) => {
    t.bridge._preferredUuid = sg[0].uuid;
    return sg[0];
  };
}

test('the hourly scan moves a held link through a later node after the packet being written; a first generation hold is moved at once, as before', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(2000);
    strongerNode(t);
    const path = sendPath(t);
    path.holdWrites();
    const sending = t.bridge.send(PACKET, { key: 'made-up:1' });
    await t.vt.advance(10);
    await t.bridge._heldRescan();
    await t.vt.advance(500);
    assert.deepEqual(t.reasons, [], 'not let go under the packet');
    path.releaseWrites();
    await sending;
    await t.vt.advance(2000);
  });
  assert.deepEqual(t.reasons, ['held-link-better-bridge']);
  assert.equal(t.connects(), 2, 'linked again');
  const gen1 = home({ gen1: true });
  await onClock(gen1, async () => {
    gen1.bridge.applyMode();
    await gen1.vt.advance(2000);
    strongerNode(gen1);
    const release = holdLane(gen1);
    await gen1.bridge._heldRescan();
    assert.deepEqual(gen1.reasons, ['held-link-better-bridge'], 'at once, as before');
    await release();
  });
});

test('a link the hourly scan moves, waiting to be let go: the check does not start on it, and one that listens does not take it as deaf', async () => {
  const quiet = home();
  await onClock(quiet, async () => {
    quiet.bridge.applyMode();
    await quiet.vt.advance(29000);
    strongerNode(quiet);
    sendPath(quiet);
    await quiet.bridge.send(PACKET, { key: 'made-up:1', listenMs: 5000 }); // waits until 34 s
    await quiet.bridge._heldRescan();
    await quiet.vt.advance(3000);
    assert.deepEqual(quiet.asked, [], 'no check at 31 s on a link that is to be let go');
    await quiet.vt.advance(2500);
  });
  assert.deepEqual(quiet.reasons, ['held-link-better-bridge']);
  const checking = home();
  await onClock(checking, async () => {
    checking.bridge.applyMode();
    await checking.vt.advance(31500);
    assert.equal(checking.asked.length, 1, 'the check listens until 34 s');
    strongerNode(checking);
    sendPath(checking);
    await checking.bridge.send(PACKET, { key: 'made-up:1', listenMs: 5000 }); // waits until 36.5 s
    await checking.bridge._heldRescan();
    await checking.vt.advance(5500);
  });
  assert.deepEqual(checking.reasons, ['held-link-better-bridge'], 'moved, not let go as deaf');
  assert.equal(checking.bridge._laterDeafAt.length, 0);
});

test('a clock set back while a request waits for its answer: a deaf link is not kept for longer than the request listens', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(31500);
    sendPath(t);
    await t.bridge.send(PACKET, { key: 'made-up:1', listenMs: 5000 });
    Date.now = () => t.vt.now() - 10 * 60 * 1000;
    await t.vt.advance(3000);
  });
  assert.deepEqual(t.reasons, ['held-later-deaf'], 'the answer time is 10 min off: not waited for');
});

test('a first generation hold turned off: its link is let go at once, as before', async () => {
  const t = home({ gen1: true });
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(2000);
    const release = holdLane(t);
    await t.vt.advance(0);
    keep(t, false);
    assert.deepEqual(t.reasons, ['held-link-off'], 'at once, as before');
    assert.equal(t.bridge._letGo || null, null);
    await release();
    await t.vt.advance(6000);
  });
  assert.deepEqual(t.reasons, ['held-link-off']);
  assert.ok(t.polls.length >= 1);
});

// ---- the app: the device asked, the box, the texts

const later = (meshId, location, { thermostat = false } = {}) => {
  const device = { getCsrMeshId: () => meshId, getCsrLocationId: () => location, logs: [] };
  device.log = (line) => device.logs.push(line);
  if (!thermostat) device.applyCsrStatus = () => true;
  return device;
};
const gen1 = { getData: () => ({ id: '@ND1A2B' }), getMeshId: () => 0x1a2b };

function appWith(devices) {
  const app = Object.create(SGSmartApp.prototype);
  app.homey = fake.fakeHomey(app, { drivers: { getDrivers: () => ({ any: { getDevices: () => devices } }) } });
  app.log = () => {};
  app.error = () => {};
  app.asked = [];
  app.csr = {
    requestStatus: async (meshId, location, listenMs, options) => { app.asked.push([meshId, location, listenMs, options]); return true; },
  };
  return app;
}

test('the check asks one device of ours that is not the bridge: a light with a location id before a thermostat, the lowest mesh id; quiet, 3 s of listening', async () => {
  const thermostat = later(0x1001, HOME, { thermostat: true });
  const plug = later(PLUG_ID, HOME);
  const pill = later(PILL_ID, HOME);
  const app = appWith([plug, thermostat, later(0x2002, null), pill, gen1]);
  assert.equal(await app.heldCheck(BRIDGE_ID), PILL_ID);
  assert.equal(await app.heldCheck(PILL_ID), PLUG_ID, 'not the bridge');
  assert.deepEqual(app.asked[0], [PILL_ID, HOME, STATUS_LISTEN_MS, { quiet: true }]);
  assert.equal(STATUS_LISTEN_MS, 3000);
  assert.equal(await appWith([thermostat]).heldCheck(BRIDGE_ID), 0x1001, 'a thermostat when there is no light');
  assert.equal(await appWith([pill]).heldCheck(PILL_ID), null, 'none but the bridge');
  assert.equal(await appWith([later(0x2002, null)]).heldCheck(BRIDGE_ID), null, 'none with a location id');
});

test('the check skips a device that did not answer before when there is another; an FF04 not written is an error', async () => {
  const plug = later(PLUG_ID, HOME);
  const pill = later(PILL_ID, HOME);
  assert.equal(await appWith([plug, pill]).heldCheck(BRIDGE_ID, PILL_ID), PLUG_ID, 'another');
  assert.equal(await appWith([pill]).heldCheck(BRIDGE_ID, PILL_ID), PILL_ID, 'the only one');
  const app = appWith([pill]);
  app.csr.requestStatus = async () => false;
  await assert.rejects(app.heldCheck(BRIDGE_ID), /not written/);
});

test('the box is shown with a later device and no first generation dimmer', () => {
  const devices = [];
  const app = appWith(devices);
  app.bridge = { applyMode() {} };
  const shown = () => app.homey.settings.get('holdLaterBridgeShown');
  app.dimmersChanged();
  app.laterDevicesChanged();
  app.homey.runMs(2000);
  assert.equal(shown(), false, 'without a device of Gen2 to 4');
  devices.push(later(PILL_ID, HOME));
  app.laterDevicesChanged();
  app.homey.runMs(2000);
  assert.equal(shown(), true, 'with one, and no first generation dimmer');
  devices.push(gen1);
  app.dimmersChanged();
  app.homey.runMs(2000);
  assert.equal(shown(), false, 'with a first generation dimmer');
});

// The listener is set up in the app's onInit, which no test runs; this
// reads its line.
test('the setting takes effect at once; the earlier switch does not', () => {
  const source = read('app.js');
  assert.ok(/key === 'keepConnected' \|\| key === 'holdLaterBridge'\) this\.bridge\.applyMode\(\)/.test(source), 'the listener names the new key');
  assert.ok(!/key === 'laterKeepConnected'/.test(source), 'not the earlier one');
});

test('the setting\'s texts as Trond worded them, and its box on the settings page; the earlier switch\'s box and texts are gone', () => {
  const [en, no] = ['en', 'no'].map((language) => JSON.parse(read(`locales/${language}.json`)));
  assert.deepEqual(no.settings.holdLaterBridge, {
    label: 'Hold SG LEDDim Gen2 til 4 tilkoblet (test)',
    hint: 'Raskere svar, og endringer fra bryteren vises med en gang. Under utprøving. Mens dette er på, kan ikke '
      + 'telefonen koble seg til den enheten Homey er koblet til.',
  });
  assert.deepEqual(en.settings.holdLaterBridge, {
    label: 'Keep SG LEDDim Gen2 to 4 connected (test)',
    hint: 'Faster response, and changes made at the switch show at once. Being tested. While this is on, your phone '
      + 'cannot connect to the device Homey is connected to.',
  });
  assert.equal(no.settings.laterKeepConnected, undefined);
  assert.equal(en.settings.laterKeepConnected, undefined);
  const page = read('settings/index.html');
  assert.ok(!page.includes('laterKeepConnected'), 'the earlier box is gone');
  const start = page.indexOf('<div id="holdLaterBridgeBox" hidden>');
  assert.ok(start > 0);
  const inside = page.slice(start, page.indexOf('</div>', start));
  assert.ok(inside.includes('id="holdLaterBridge"'));
  assert.ok(inside.includes(`data-i18n="settings.holdLaterBridge.label">${en.settings.holdLaterBridge.label}<`));
  assert.ok(inside.includes(`data-i18n="settings.holdLaterBridge.hint">${en.settings.holdLaterBridge.hint}<`));
  assert.ok(page.includes("get('holdLaterBridgeShown')"));
  assert.ok(page.includes('holdLaterBridgeBox.hidden = laterShown !== true;'));
  assert.ok(page.includes('holdLaterBridge.checked = laterChoice === true;'), 'off unless chosen');
  assert.ok(page.includes("set('holdLaterBridge', holdLaterBridge.checked)"));
});

test('every status line of a device is logged, as without the setting', () => {
  const app = appWith([]);
  app.bridge = { laterHeld: () => true };
  const device = later(PILL_ID, HOME);
  for (let i = 0; i < 3; i += 1) app.logStatus(device, 'status FF05 applied: on=true level=40');
  assert.equal(device.logs.length, 3);
});

// ---- asked and unasked frames

function network() {
  const app = {
    log() {}, error() {}, nextSeq: () => 1, getNetworkKey: () => Buffer.alloc(16), _devices: () => [],
    bridge: { send: async () => ({ ok: true }) },
  };
  app.homey = fake.fakeHomey(app);
  let now = 1000000;
  const csr = new CsrNetwork(app, { now: () => now });
  return { csr, app, at: (ms) => { now += ms; } };
}

test('a frame from a sender asked within ASKED_MS is asked, whatever its opcode; from any other sender, unasked; our own, not counted', async () => {
  const { csr, at } = network();
  await csr.requestStatus(PILL_ID, HOME);
  at(1000);
  csr.handleFrame(frame(PILL_ID, 0xff50));
  csr.handleFrame(frame(PILL_ID, 0xff05));
  csr.handleFrame(frame(PLUG_ID, 0xff05));
  csr.handleFrame(frame(0x8000, 0xff04));
  at(ASKED_MS + 1);
  csr.handleFrame(frame(PILL_ID, 0xff05, 2));
  assert.equal(ASKED_MS, 3000);
  assert.deepEqual(csr.takeFrameCounts('minute'), { asked: { FF05: 1, FF50: 1 }, unasked: { FF05: 2 } });
  assert.deepEqual(csr.takeFrameCounts('minute'), { asked: {}, unasked: {} }, 'taken: the bucket starts again');
  assert.deepEqual(csr.takeFrameCounts('link'), { asked: { FF05: 1, FF50: 1 }, unasked: { FF05: 2 } }, 'each bucket on its own');
  assert.equal(CsrNetwork.frameCountsText({ asked: { FF50: 1, FF05: 1 }, unasked: { FF05: 2 } }), 'asked FF05 1, FF50 1; unasked FF05 2');
  assert.equal(CsrNetwork.frameCountsText({ asked: {}, unasked: {} }), 'asked none; unasked none');
});

test('an FF10 to everyone asks everyone; a command to a device asks that device', async () => {
  const { csr, at } = network();
  await csr.requestNames({ asked: true });
  at(500);
  csr.handleFrame(frame(PLUG_ID, 0xff11));
  at(ASKED_MS);
  csr.noteAsked(PILL_ID);
  at(500);
  csr.handleFrame(frame(PILL_ID, 0xff05));
  csr.handleFrame(frame(PLUG_ID, 0xff05));
  assert.deepEqual(csr.takeFrameCounts('minute'), { asked: { FF05: 1, FF11: 1 }, unasked: { FF05: 1 } });
});

test('the held link\'s FF04 is quiet: no line for the request, none for its answers but the sender\'s first; the others as before', async () => {
  const { csr, app, at } = network();
  const lines = [];
  const metas = [];
  app.log = (...args) => lines.push(args.join(' '));
  app.bridge.send = async (packet, meta) => { metas.push(meta); return { ok: true }; };
  for (let i = 1; i <= 3; i += 1) {
    await csr.requestStatus(PILL_ID, HOME, STATUS_LISTEN_MS, { quiet: true });
    at(500);
    csr.handleFrame(frame(PILL_ID, 0xff05, i));
    at(3500);
  }
  csr.handleFrame(frame(PLUG_ID, 0xff05));
  await csr.requestStatus(PILL_ID, HOME);
  at(500);
  csr.handleFrame(frame(PILL_ID, 0xff05, 9));
  assert.equal(lines.filter((line) => line.includes('FF04 status request')).length, 1, 'only the one that is not the held link\'s');
  assert.equal(lines.filter((line) => line.startsWith('[CSR] EXT')).length, 3, 'the first answer, the unasked one, and the answer to the other request');
  assert.deepEqual(metas.map((meta) => meta.quiet === true), [true, true, true, false]);
});

test('MeshBridge: the held link\'s FF04 writes no line, also with detailed logging; another request its lines as before', async () => {
  const lines = [];
  const app = {
    log: (...args) => lines.push(args.join(' ')),
    error: (...args) => lines.push(args.join(' ')),
    getNetworkKey: () => Buffer.alloc(16),
    nextSeq: () => 1,
    _devices: () => [],
    dimmerCount: () => 0,
  };
  app.homey = fake.fakeHomey(app);
  app.homey.settings.set('debugLogging', true);
  const bridge = new MeshBridge(app);
  bridge._held = true;
  bridge._ensureTxConnected = async () => {};
  bridge._peripheral = {};
  bridge._char8003 = { write: async () => {} };
  bridge._char8004 = { write: async () => {} };
  bridge._notifySubscribed = true;
  bridge._sleep = async () => {};
  await bridge.send(Buffer.alloc(30), { key: 'csr:status:1', listenMs: STATUS_LISTEN_MS, quiet: true });
  assert.deepEqual(lines, []);
  await bridge.send(Buffer.alloc(30), { key: 'csr:status:2', listenMs: STATUS_LISTEN_MS });
  for (const part of ['PACKET queued', '8003 BEGIN', '8003 OK', 'GAP', '8004 BEGIN', '8004 OK', 'COMPLETE', 'TX csr:status:2 done']) {
    assert.ok(lines.some((line) => line.includes(part)), part);
  }
});

test('a later device logs its status through the app, and its command counts as asking it', async () => {
  const lines = [];
  const noted = [];
  const app = {
    nextSeq: () => 1,
    logStatus: (device, line) => lines.push(line),
    bridge: { send: async () => ({ ok: true }) },
    csr: {
      requestNames: async () => true, requestStatus: async () => true, isThermostat: () => false, noteAsked: (id) => noted.push(id),
    },
  };
  const device = new SGCsrDevice({
    homey: fake.fakeHomey(app),
    store: {
      meshId: PILL_ID, prefix: '@SC', kind: 'dimmable', locationId: HOME,
    },
    settings: { passphrase: '1234' },
    data: { id: '@SC1A2B' },
    name: 'pill',
  });
  device._quietUntil = 0;
  device._number = null;
  device.applyCsrStatus({
    location: HOME, on: true, level: 40, number: 1,
  }, 'FF05');
  assert.deepEqual(lines, ['status FF05 applied: on=true level=40']);
  device._tid = 0;
  device._lastTxAt = 0;
  await device._send(50, { location: HOME });
  assert.deepEqual(noted, [PILL_ID, PILL_ID], 'when queued and again when written');
  device._stopTimers();
});
