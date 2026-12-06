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
// { readyMs (from the connect, default 2000), bridgeId (the bridge's mesh id
// when it is a device here, default BRIDGE_ID; null when it is not),
// bridgeNamed (whether the bridge's name is known, default true) }. here:
// the mesh ids of the devices in Homey.
// ask: what app.heldCheck answers, default the mesh id it was given to
// avoid swapped for OTHER_ID (a device to ask); null: none to ask.
// skip: a device that did not answer the check before (asked another when
// there is one). reads: 8005 is read on each link (_startParamReads).
function home({
  links = [{}], gen1 = false, ask = (avoid, skip) => (avoid === OTHER_ID || skip === OTHER_ID ? PILL_ID : OTHER_ID),
  reads = false, here = [],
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
    _devices: () => here.map((id) => ({ getCsrMeshId: () => id })),
    dimmerCount: () => (gen1 || app.gen1Added ? 1 : 0),
    laterCount: () => 2,
    heldCheck: async (avoid, skip) => {
      asked.push({ avoid, skip, at: vt.now() });
      return ask(avoid, skip);
    },
  };
  app.homey = fake.fakeHomey(app, { ...vt });
  app.homey.settings.set('holdLaterBridge', true);
  if (gen1) app.homey.settings.set('keepConnected', true);
  const bridge = new MeshBridge(app);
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
    bridge._char8003 = {};
    bridge._char8004 = {};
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
      bridgeId: link.bridgeId === undefined ? BRIDGE_ID : link.bridgeId,
      bridgeNamed: link.bridgeNamed === undefined ? true : link.bridgeNamed,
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
    bridge._char8003 = null;
    bridge._char8004 = null;
    bridge._notifySubscribed = false;
  };
  bridge._statusPollTick = async () => { polls.push(vt.now()); };
  bridge._discover = async () => [];
  bridge._startHeartbeat = (connNo) => heartbeats.push(connNo);
  return {
    bridge, app, vt, lines, asked, reasons, polls, heartbeats, connects: () => made, connectOptions,
  };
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
  const one = home({ links: [{ bridgeId: null, bridgeNamed: false }] });
  await onClock(one, async () => {
    one.bridge.applyMode();
    await one.vt.advance(5000);
    one.bridge._noteLinkFrame(0x3c3c);
    await one.vt.advance(28000);
  });
  assert.equal(one.asked.length, 1, 'one sender: checked');
  assert.equal(one.asked[0].avoid, 0x3c3c, 'that sender is the bridge');
  const two = home({ links: [{ bridgeId: null, bridgeNamed: false }] });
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
  const t = home({ links: [{ bridgeId: null, bridgeNamed: false }] });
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

test('no device here other than the bridge to ask: the link is kept without the check, said once per link', async () => {
  const t = home({ ask: () => null });
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(95000);
  });
  assert.deepEqual(t.reasons, []);
  assert.equal(t.asked.length, 1, 'asked for one once, not again on the same link');
  assert.deepEqual(status(t, /no device here other than the bridge/).map((line) => line.slice(line.indexOf('held'))),
    ['held later link #1 via @MK1A2B: nothing from other nodes for 30 s, and no device here other than the bridge to ask; kept without the check']);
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
  const t = home({ links: [{ bridgeId: null, bridgeNamed: false }] });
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
  const t = home({ links: [{ bridgeId: null, bridgeNamed: false }] });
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

test('a held later link a command opened, ready late, is not let go while it listens for an answer', async () => {
  const t = home({ links: [{}, { readyMs: 7400 }, {}] });
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(1500);
    await t.bridge._disconnect('remote-hangup');
    await t.bridge._ensureConnected();
    t.bridge._listenUntil = Date.now() + 3000; // a request was written on it
    await t.vt.advance(2000);
    assert.deepEqual(t.reasons, ['remote-hangup'], 'not while it listens');
    await t.vt.advance(2500);
  });
  assert.deepEqual(t.reasons, ['remote-hangup', 'held-later-ready-late']);
});

test('the bridge\'s name known and no device here has it: every device here is another node, and one sender is not taken as the bridge', async () => {
  const t = home({ links: [{ bridgeId: null }], here: [OTHER_ID, PILL_ID] });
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
  const t = home({ links: [{ bridgeId: null }], here: [OTHER_ID, PILL_ID] });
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
  const t = home({ links: [{ bridgeId: null, bridgeNamed: false }] });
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
    const t = home({ links: [{ bridgeId: null }], here: [OTHER_ID, PILL_ID] });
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

test('no device to ask when the bridge is not known by name as a device here: not "no one to ask"; tried again in 30 s', async () => {
  for (const link of [{ bridgeId: null }, { bridgeId: null, bridgeNamed: false }]) {
    const t = home({ links: [link], ask: () => null });
    await onClock(t, async () => {
      t.bridge.applyMode();
      await t.vt.advance(5000);
      t.bridge._noteLinkFrame(0x3c3c);
      await t.vt.advance(28000);
      assert.equal(t.asked.length, 1);
      await t.vt.advance(31000);
    });
    assert.equal(t.asked.length, 2, `tried again (${link.bridgeNamed === false ? 'name not known' : 'not a device here'})`);
    assert.deepEqual(status(t, /no device here other than the bridge/), []);
    assert.equal(status(t, /no device to ask; tried again in 30 s$/).length >= 1, true, t.lines.join('\n'));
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

test('a command listening for its answer when the check\'s 3 s are over: the check decides nothing, and starts again after 30 s', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(31500);
    assert.equal(t.asked.length, 1);
    await t.vt.advance(500);
    t.bridge._listenUntil = Date.now() + 5000; // a command written meanwhile
    await t.vt.advance(3000);
    assert.deepEqual(t.reasons, [], 'the link is kept');
    await t.vt.advance(27000);
    assert.equal(t.asked.length, 1, 'not again within 30 s');
    await t.vt.advance(5000);
  });
  assert.equal(t.asked.length, 2);
  assert.equal(status(t, /a command waits for its answer; the check decides nothing; tried again in 30 s$/).length, 1, t.lines.join('\n'));
});

test('the check\'s own FF04 listening for its answer is not taken as a command waiting: a deaf link is let go', async () => {
  let t;
  t = home({
    ask: (avoid) => {
      // Its own FF04 is written through the queue and listens about as
      // long as the check; Homey's timers and clock may differ by 1 ms.
      t.bridge._listenUntil = Date.now() + 3001;
      return avoid === OTHER_ID ? PILL_ID : OTHER_ID;
    },
  });
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(35500);
  });
  assert.deepEqual(t.reasons, ['held-later-deaf']);
});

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

// Writes go on as Homey's; the 8004 write of the next send is held until
// the returned function is called.
function realSend(t) {
  let release = null;
  t.app.getNetworkKey = () => Buffer.alloc(16);
  t.app.nextSeq = () => 1;
  t.bridge._ensureTxConnected = async () => {};
  t.bridge._preemptStatusForTx = async () => {};
  t.bridge._sleep = async () => {};
  t.bridge._char8003 = { write: async () => {} };
  t.bridge._char8004 = { write: () => new Promise((resolve) => { release = resolve; }) };
  return () => release;
}

test('a request sent while the check listens, still being written when the 3 s are over: the check decides nothing, and the link is kept', async () => {
  const t = home();
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(31500);
    assert.equal(t.asked.length, 1);
    const held = realSend(t);
    const sending = t.bridge.send(Buffer.alloc(30), { key: 'csr:status:9', listenMs: 3000 });
    await t.vt.advance(3500);
    assert.ok(held(), 'the write is in progress when the 3 s are over');
    held()();
    await sending.catch(() => {});
    await t.vt.advance(10);
    assert.deepEqual(t.reasons, []);
    await t.vt.advance(31000);
  });
  assert.equal(status(t, /a command is queued or written; the check decides nothing; tried again in 30 s$/).length, 1, t.lines.join('\n'));
  assert.equal(t.asked.length, 2, 'checked again after 30 s');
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

test('a device added while the link is kept without the check: the check starts again', async () => {
  let none = true;
  const t = home({ ask: (avoid) => (none ? null : (avoid === OTHER_ID ? PILL_ID : OTHER_ID)) });
  await onClock(t, async () => {
    t.bridge.applyMode();
    await t.vt.advance(31500);
    assert.equal(t.asked.length, 1);
    await t.vt.advance(5000);
    none = false;
    t.bridge.applyMode(); // a device was added
    await t.vt.advance(1500);
  });
  assert.equal(t.asked.length, 2);
});

test('a device added while the link is held: it counts as another node from then', async () => {
  const here = [OTHER_ID];
  const t = home({ links: [{ bridgeId: null }], here });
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
