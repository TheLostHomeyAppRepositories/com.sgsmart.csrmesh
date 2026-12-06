'use strict';

// A link through a later node, and the limits on Homey's GATT steps:
// - a packet may start on a link through a later node until 14 s after the
//   connect, the first one and every one after it (before, 7 s); a first
//   generation link is as before;
// - on such a link 8005 is read every 0.5 to 0.7 s from when it is ready for
//   as long as it is up, in the write lane, never between the two parts of a
//   packet; a read that times out, or two failed in a row, lets the link go;
//   without 8005 on the node nothing is read, said once per node; a first
//   generation link is not asked for it;
// - each such link has a line when it ends: its connect, getService, the time since the
//   last link to the node, when it was ready, the reads, and what it heard
//   after it was ready from other nodes than the bridge;
// - getService, discoverCharacteristics and the subscriptions have a limit
//   of 12 s for every generation: one not done by then lets the link go, and
//   its late answer is not used;
// - the first connect in a command through a later node may take 30 s, the
//   rest 12 s, or 20 s in the minute after a node hung up; a first
//   generation node is as before. A connect through a later node has lines
//   of its own: no answer in its limit, an answer after it, and Homey
//   turning it down. A command given up says how long it waited before its
//   first try and how many connects timed out, for every generation.
// The node here is assumed to stop hearing the mesh 6 s after the connect,
// unless 8005 was read from 4 s at the latest and never more than 1 s apart;
// it still sends its own frames (assumed, not tried). Made-up values: the
// names, uuids, location id and mesh ids. Run with: node --test test/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const fake = require('./helpers/fake-homey');

fake.install();

const { deriveNetworkKey, makePacket } = require('../lib/csrmesh');
const { csrLevelData } = require('../lib/sgProtocol');
const MeshBridge = require('../lib/MeshBridge');
const { meshFrame } = require('./helpers/mesh-frame');

const KEY = deriveNetworkKey('1234');
const HOME = 0x4c2e;
const FEF1 = 'fef1';
const C8003 = 'c4edc0009daf11e3800300025b000b00';
const C8004 = 'c4edc0009daf11e3800400025b000b00';
const C8005 = 'c4edc0009daf11e3800500025b000b00';
const BRIDGE_ID = 0x1a01;
const OTHER_ID = 0x1a02;
const command = (level) => makePacket(KEY, 0x10, csrLevelData({
  meshId: 0x9a31, location: HOME, level, tid: 1,
}));
// What the nodes send: an FF05 to this app.
const STATUS_PLAIN = Buffer.from([0x00, 0x80, 0xff, 0x05, 0x2e, 0x4c]);

const LATER = {
  uuid: 'aaaa00001111', localName: '@MK1A2B', rssi: -50, serviceUuids: [FEF1], connectable: true,
};
const GEN1 = {
  uuid: 'cccc00003333', localName: '@ND1A2B', rssi: -50, serviceUuids: [FEF1], connectable: true,
};

const never = () => new Promise(() => {});

// links: per link (the last for every link after it) { serviceMs, discoverMs,
// hang ('service', 'discover', 'subscribe'), lateServiceMs (getService
// answers this late), has8005 (default true), read ('ok', 'fail', 'hang'),
// hangAfter (with read 'hang': this many reads answer first), readMs (how
// long a read takes, default 20), connectMs (how long the connect takes,
// default 1000), connect ('never': it never answers; 'reject': Homey turns
// it down after connectMs) }.
// A scan takes 10 s.
function home({
  node = LATER, links, dimmerCount = 0, bridgeDevice = true,
}) {
  const vt = fake.virtualTimers();
  const lines = [];
  const connects = [];
  const ops = [];
  const asked = [];
  const disconnects = [];
  const states = [];
  const app = {
    log: (...args) => lines.push(args.join(' ')),
    error: (...args) => lines.push(args.join(' ')),
    getNetworkKey: () => KEY,
    nextSeq: () => 1,
    _devices: () => (bridgeDevice ? [{ getCsrMeshId: () => BRIDGE_ID, getData: () => ({ id: node.localName }) }] : []),
    dimmerCount: () => dimmerCount,
    laterCount: () => 3,
    reportSignal() {},
    bridgeChanged() {},
    getPairedMeshIds: () => [],
  };
  const wait = (ms) => new Promise((resolve) => {
    app.homey.setTimeout(resolve, ms);
  });
  let made = 0;
  const live = () => ({
    ...node,
    connect: async () => {
      const no = made + 1;
      const link = links[Math.min(made, links.length - 1)];
      made += 1;
      connects.push(no);
      if (link.connect === 'never') return never();
      await wait(link.connectMs || 1000);
      if (link.connect === 'reject') throw new Error('made-up connect failure');
      const connectedAt = vt.now();
      const state = {
        no, connectedAt, reads: [], readStarts: [], deaf: false, notify: null, up: true, readsAsked: 0,
      };
      states.push(state);
      // The parameters change 6 s after the connect: the node stops hearing
      // the mesh unless 8005 was read early and often enough.
      app.homey.setTimeout(() => {
        const at = state.reads.map((time) => time - connectedAt).filter((ms) => ms <= 6000);
        const often = at.length > 0 && at[0] <= 4000 && 6000 - at[at.length - 1] < 1000
          && at.every((ms, i) => i === 0 || ms - at[i - 1] < 1000);
        state.deaf = !often;
      }, 6000);
      // A frame a second from the bridge itself, and one from another node
      // while it hears the mesh.
      let seq = 1;
      const frames = app.homey.setInterval(() => {
        if (!state.up || !state.notify) return;
        state.notify(meshFrame(KEY, seq++, BRIDGE_ID, STATUS_PLAIN));
        if (!state.deaf) state.notify(meshFrame(KEY, seq++, OTHER_ID, STATUS_PLAIN));
      }, 1000);
      const char = (uuid) => ({
        uuid,
        write: async () => {
          ops.push({ op: `w${uuid.slice(16, 20)}`, link: no });
        },
        read: async () => {
          state.readsAsked += 1;
          state.readStarts.push(vt.now());
          if (link.read === 'hang' && state.readsAsked > (link.hangAfter || 0)) return never();
          await wait(link.readMs || 20);
          if (link.read === 'fail') throw new Error('made-up read failure');
          state.reads.push(vt.now());
          ops.push({ op: 'r8005', link: no });
          return Buffer.alloc(0);
        },
        subscribeToNotifications: async (callback) => {
          if (uuid !== C8004) return undefined;
          if (link.hang === 'subscribe') return never();
          state.notify = callback;
          return undefined;
        },
        unsubscribeFromNotifications: async () => {},
      });
      return {
        once() {},
        removeListener() {},
        disconnect: async () => {
          state.up = false;
          disconnects.push(no);
          app.homey.clearInterval(frames);
        },
        getService: async () => {
          if (link.hang === 'service') return never();
          await wait(link.lateServiceMs || link.serviceMs || 1000);
          return {
            discoverCharacteristics: async (uuids) => {
              asked.push({ link: no, uuids });
              if (link.hang === 'discover') return never();
              await wait(link.discoverMs || 0);
              const has8005 = link.has8005 !== false;
              return [char(C8003), char(C8004), ...(has8005 && uuids.includes(C8005) ? [char(C8005)] : [])];
            },
          };
        },
      };
    },
  });
  const ble = {
    find: async (uuid) => (uuid === node.uuid ? live() : null),
    discover: async () => {
      await wait(10000);
      return [live()];
    },
  };
  app.homey = fake.fakeHomey(app, { ...vt, ble });
  app.homey.settings.set('bridgeUuid', node.uuid);
  const bridge = new MeshBridge(app);
  return {
    bridge, app, vt, lines, connects, ops, asked, disconnects, states,
  };
}

// Runs on Homey's clock.
async function onClock(t, fn) {
  const realNow = Date.now;
  Date.now = t.vt.now;
  try {
    return await fn();
  } finally {
    Date.now = realNow;
  }
}

// One command, until it is done or given up.
async function send(t, level, meta = {}) {
  let r = null;
  const done = t.bridge.send(command(level), { key: `csr:${level}`, level, ...meta }).then((x) => {
    r = x;
  });
  for (let i = 0; i < 600 && r === null; i += 1) await t.vt.advance(250);
  await done;
  return r;
}

const writesOn = (t, link) => t.ops.filter((o) => o.link === link && o.op.startsWith('w')).length;
const linkLines = (t) => t.lines.filter((line) => line.includes('later link #')).map((line) => line.slice(line.indexOf('later link #')));
const askedFor = (t) => t.asked.map((a) => a.uuids);

test('a later link ready at 8.25 s: the command is written on it, once linked; before, it was let go and linked again', async () => {
  const t = home({ links: [{ serviceMs: 8000 }] });
  await onClock(t, async () => {
    const r = await send(t, 40);
    assert.equal(r.ok, true, t.lines.join('\n'));
  });
  assert.deepEqual(t.connects, [1]);
  assert.ok(writesOn(t, 1) >= 2, 'both parts on the first link');
  assert.ok(!t.lines.some((line) => /GATT ready too late/.test(line)), t.lines.join('\n'));
});

test('a first generation link ready at 8.25 s is written as before, with the heartbeat; it is not asked for 8005, nothing is read, and it has no line of a later link', async () => {
  const t = home({ node: GEN1, dimmerCount: 1, links: [{ serviceMs: 8000 }] });
  await onClock(t, async () => {
    const r = await send(t, 40);
    assert.equal(r.ok, true, t.lines.join('\n'));
    await t.vt.advance(3000);
    await t.bridge._disconnect('test');
  });
  assert.deepEqual(t.connects, [1]);
  assert.deepEqual(askedFor(t), [[C8003, C8004]]);
  assert.ok(!t.ops.some((o) => o.op === 'r8005'));
  assert.deepEqual(linkLines(t), []);
});

test('on a later link every packet may start until 14 s after the connect: a second one on a link ready at 9.25 s goes on it (before, a new link); one at 14.5 s on a link that listens goes on a new one', async () => {
  const t = home({ links: [{ serviceMs: 9000 }, { serviceMs: 1000 }] });
  await onClock(t, async () => {
    // Two changes in one breath, as a slider on a dark lamp.
    const both = Promise.all([send(t, 40), send(t, 41)]);
    const [a, b] = await both;
    assert.deepEqual([a.ok, b.ok], [true, true], t.lines.join('\n'));
    assert.deepEqual(t.connects, [1], 'both on the first link');
    assert.ok(!t.lines.some((line) => /rolling connection before next packet/.test(line)), t.lines.join('\n'));
  });
  const u = home({ links: [{ serviceMs: 11000, discoverMs: 750 }, { serviceMs: 1000 }] });
  await onClock(u, async () => {
    assert.equal((await send(u, 40, { listenMs: 8000 })).ok, true, u.lines.join('\n'));
    await u.vt.advance(13000 - u.bridge._elapsed());
    assert.equal((await send(u, 41)).ok, true);
    assert.deepEqual(u.connects, [1], 'at 13 s, the same link');
    await u.vt.advance(14500 - u.bridge._elapsed());
    assert.equal((await send(u, 42)).ok, true, u.lines.join('\n'));
  });
  assert.deepEqual(u.connects, [1, 2]);
  assert.ok(u.lines.some((line) => /TX bridge age 145\d\dms.*rolling connection before next packet/.test(line)), u.lines.join('\n'));
});

test('8005 on a later link: read at once when the link is ready, then every 0.5 to 0.7 s until it goes down; never between the two parts of a packet', async () => {
  const t = home({ links: [{ serviceMs: 1000 }] });
  await onClock(t, async () => {
    assert.equal((await send(t, 40, { listenMs: 8000 })).ok, true);
    await t.vt.advance(2000);
    assert.equal((await send(t, 41)).ok, true);
    await t.vt.advance(3000);
    await t.bridge._disconnect('test');
    // A read already under way when the link went down ends; none starts.
    await t.vt.advance(100);
    const before = t.states[0].reads.length;
    await t.vt.advance(3000);
    assert.equal(t.states[0].reads.length, before, 'no read after the link went down');
  });
  assert.deepEqual(askedFor(t), [[C8003, C8004, C8005]]);
  assert.deepEqual(t.connects, [1]);
  const { reads, connectedAt } = t.states[0];
  // About 5 s up, a read every 0.5 to 0.7 s.
  assert.ok(reads.length >= 7, `${reads.length} reads`);
  assert.ok(reads[0] - connectedAt < 1500, `the first at ${reads[0] - connectedAt} ms`);
  for (let i = 1; i < reads.length; i += 1) {
    const gap = reads[i] - reads[i - 1];
    // A read waits for a packet being written, so a gap can be a little longer.
    assert.ok(gap >= 500 && gap <= 800, `gap ${gap} ms`);
  }
  const order = t.ops.map((o) => o.op);
  order.forEach((op, i) => {
    if (op === 'w8003') assert.equal(order[i + 1], 'w8004', `a read between the two parts at ${i}: ${order.join(' ')}`);
  });
});

test('a later node without 8005: nothing read, said once for the node, over two links', async () => {
  const t = home({ links: [{ serviceMs: 1000, has8005: false }] });
  await onClock(t, async () => {
    assert.equal((await send(t, 40)).ok, true);
    await t.bridge._disconnect('test');
    await t.vt.advance(2000);
    assert.equal((await send(t, 41)).ok, true);
    await t.bridge._disconnect('test');
  });
  assert.deepEqual(t.connects, [1, 2]);
  assert.ok(!t.ops.some((o) => o.op === 'r8005'));
  assert.equal(t.lines.filter((line) => /no 8005 found; it is not read on links to this node/.test(line)).length, 1);
});

test('a read of 8005 that does not answer in 3 s lets the link go; so do two that fail in a row', async () => {
  for (const [read, said] of [['hang', /8005 read timed out; taking it as dead and letting it go/], ['fail', /2 8005 reads failed in a row; taking it as dead/]]) {
    const t = home({ links: [{ serviceMs: 1000, read }] });
    await onClock(t, async () => {
      assert.equal((await send(t, 40, { listenMs: 8000 })).ok, true, read);
      await t.vt.advance(5000);
    });
    assert.ok(t.lines.some((line) => said.test(line)), `${read}: ${t.lines.join('\n')}`);
    assert.deepEqual(t.disconnects, [1], read);
  }
});

test('a node that stops hearing the mesh: a link ready at 6.25 s, read from then, hears only the bridge after; one ready at 1.35 s, read from then, hears the others; the lines say so', async () => {
  const t = home({ links: [{ serviceMs: 6000 }, { serviceMs: 1100 }] });
  await onClock(t, async () => {
    assert.equal((await send(t, 40, { listenMs: 9000 })).ok, true, t.lines.join('\n'));
    await t.vt.advance(5000);
    await t.bridge._disconnect('test');
    await t.vt.advance(1000);
    assert.equal((await send(t, 41, { listenMs: 9000 })).ok, true, t.lines.join('\n'));
    await t.vt.advance(8000);
    await t.bridge._disconnect('test');
  });
  assert.equal(t.states[0].deaf, true);
  assert.equal(t.states[1].deaf, false);
  const [first, second] = linkLines(t);
  assert.match(first, /^later link #1 via @MK1A2B: connect 1\.0 s, getService 6\.0 s \(the first link to it since the start\), ready at 6\.\d s, up \d+\.\d s, ended by test; 8005 read \d+ \(0 failed, the first at 6\.\d s\); heard \d+ frame\(s\) from 1 sender\(s\) after it was ready, 0 from other nodes than the bridge$/);
  assert.match(second, /^later link #2 via @MK1A2B: connect 1\.0 s, getService 1\.1 s \(\d+\.\d s after the last one ended\), ready at 1\.\d s, .*; heard \d+ frame\(s\) from 2 sender\(s\) after it was ready, [1-9]\d* from other nodes than the bridge, the last at \d+\.\d s$/);
  assert.doesNotMatch(first + second, /0x1a0|4c2e/i, 'no mesh id or location id');
});

test('a later link\'s line when the bridge is not a device here, and when the link did not listen', async () => {
  const t = home({ links: [{ serviceMs: 1000 }], bridgeDevice: false });
  await onClock(t, async () => {
    assert.equal((await send(t, 40, { listenMs: 3000 })).ok, true);
    await t.vt.advance(3000);
    await t.bridge._disconnect('test');
    await t.vt.advance(1000);
    assert.equal((await send(t, 41)).ok, true);
    await t.bridge._disconnect('test');
  });
  const [listened, notListening] = linkLines(t);
  assert.match(listened, /from 2 sender\(s\) after it was ready, the bridge is not a device here$/);
  assert.match(notListening, /; not listening$/);
});

test('getService not done in 12 s: the link is let go, and the command goes on the next one; also on a first generation link', async () => {
  for (const [node, dimmerCount] of [[LATER, 0], [GEN1, 1]]) {
    const t = home({ node, dimmerCount, links: [{ hang: 'service' }, { serviceMs: 1000 }] });
    await onClock(t, async () => {
      const r = await send(t, 40);
      assert.equal(r.ok, true, t.lines.join('\n'));
    });
    assert.ok(t.lines.some((line) => /GATT getService FEF1 timed out after 12000ms #1/.test(line)), t.lines.join('\n'));
    assert.ok(t.disconnects.includes(1), node.localName);
    assert.equal(writesOn(t, 1), 0);
    assert.ok(writesOn(t, 2) >= 2, node.localName);
  }
});

test('discovering the characteristics or a subscription not done in 12 s: the link is let go, and the command goes on the next one', async () => {
  for (const [hang, said] of [['discover', /GATT discover characteristics timed out after 12000ms #1/], ['subscribe', /GATT subscribe 8004 timed out after 12000ms #1/]]) {
    const t = home({ links: [{ serviceMs: 1000, hang }, { serviceMs: 1000 }] });
    await onClock(t, async () => {
      const r = await send(t, 40, { listenMs: 3000 });
      assert.equal(r.ok, true, `${hang}: ${t.lines.join('\n')}`);
    });
    assert.ok(t.lines.some((line) => said.test(line)), `${hang}: ${t.lines.join('\n')}`);
    assert.ok(t.disconnects.includes(1), hang);
    assert.equal(writesOn(t, 1), 0, hang);
    assert.ok(writesOn(t, 2) >= 2, hang);
  }
});

test('getService that answers after the limit: its answer is not used, and nothing goes on that link', async () => {
  const t = home({ links: [{ lateServiceMs: 20000 }, { serviceMs: 1000 }] });
  await onClock(t, async () => {
    const r = await send(t, 40);
    assert.equal(r.ok, true, t.lines.join('\n'));
    await t.vt.advance(15000);
    assert.equal((await send(t, 41)).ok, true);
  });
  assert.equal(writesOn(t, 1), 0);
  assert.ok(!t.asked.some((a) => a.link === 1), 'the late service was never asked for its characteristics');
});

test('a read of 8005 that times out after its link went down lets no newer link go: the command waiting behind it goes on the new link', async () => {
  const t = home({ links: [{ serviceMs: 1000, read: 'hang', hangAfter: 2 }, { serviceMs: 1000, read: 'ok' }] });
  await onClock(t, async () => {
    assert.equal((await send(t, 40, { listenMs: 8000 })).ok, true, t.lines.join('\n'));
    // The third read, about 1.2 s after the link was ready, hangs; the link
    // goes down while it does, and the next command links again in time to
    // be ready before that read's 3 s are over.
    await t.vt.advance(1500);
    assert.equal(t.states[0].readsAsked, 3);
    await t.bridge._disconnect('test');
    const r = await send(t, 41);
    assert.equal(r.ok, true, t.lines.join('\n'));
  });
  assert.deepEqual(t.connects, [1, 2], t.lines.join('\n'));
  assert.ok(writesOn(t, 2) >= 2, 'written on the new link');
  assert.ok(t.lines.some((line) => /GATT 8005 read timed out after 3000ms #1; letting the link go/.test(line)), t.lines.join('\n'));
  assert.ok(!t.lines.some((line) => /taking it as dead/.test(line)), t.lines.join('\n'));
  assert.ok(!t.lines.some((line) => /ABORT attempt=1/.test(line)), t.lines.join('\n'));
});

test('a command waiting behind a read of 8005 that lets its link go: it goes on a new link, and that does not use up its first try', async () => {
  const t = home({ links: [{ serviceMs: 1000, read: 'hang', hangAfter: 2 }, { serviceMs: 1000, read: 'ok' }] });
  await onClock(t, async () => {
    assert.equal((await send(t, 40, { listenMs: 8000 })).ok, true, t.lines.join('\n'));
    await t.vt.advance(1500);
    assert.equal(t.states[0].readsAsked, 3);
    const r = await send(t, 41);
    assert.equal(r.ok, true, t.lines.join('\n'));
  });
  assert.deepEqual(t.connects, [1, 2]);
  assert.ok(writesOn(t, 2) >= 2, 'written on the new link');
  assert.deepEqual(t.lines.filter((line) => /ABORT attempt=/.test(line)), []);
  assert.ok(t.lines.some((line) => /TX#2 link #1 went before the first byte; on a new link, not counted as a try/.test(line)), t.lines.join('\n'));
  assert.ok(!t.lines.some((line) => /COMPLETE after retry/.test(line)), 'written as the first try');
});

test('a read of 8005 that takes 500 ms: the next starts at most 0.7 s after the start of the one before, counted from its start', async () => {
  const t = home({ links: [{ serviceMs: 1000, read: 'ok', readMs: 500 }] });
  await onClock(t, async () => {
    assert.equal((await send(t, 40, { listenMs: 8000 })).ok, true, t.lines.join('\n'));
    await t.vt.advance(5000);
  });
  const starts = t.states[0].readStarts;
  const gaps = starts.slice(1).map((at, i) => at - starts[i]);
  assert.ok(gaps.every((ms) => ms <= 700), gaps.join(', '));
  assert.ok(starts.length >= 8, `${starts.length} reads`);
  assert.ok(gaps.every((ms) => ms >= 500), 'never two at once');
});

test('a clock set back 60 s during a read of 8005: the next one is not put off by it', async () => {
  const t = home({ links: [{ serviceMs: 1000, read: 'ok', readMs: 500 }] });
  let count = 0;
  await onClock(t, async () => {
    assert.equal((await send(t, 40, { listenMs: 8000 })).ok, true, t.lines.join('\n'));
    const starts = t.states[0].readStarts;
    const before = starts.length;
    for (let i = 0; i < 20 && starts.length === before; i += 1) await t.vt.advance(50);
    await t.vt.advance(100); // in the middle of that read
    Date.now = () => t.vt.now() - 60000;
    const at = starts.length;
    await t.vt.advance(3000);
    count = starts.length - at;
  });
  assert.ok(count >= 3, `${count} reads in the 3 s after`);
});

// The limit on a connect (adv.connect): 30 s for the first in a command
// through a later node, else 12 s, or 20 s in the minute after a node hung
// up, as before. A first generation node is as before.
const connectLimits = (t) => t.lines
  .map((line) => /CONN adv\.connect\(\) timed out after (\d+)ms/.exec(line))
  .filter(Boolean)
  .map((m) => Number(m[1]));
const laterConnectLines = (t) => t.lines.filter((line) => line.includes('later connect via')).map((line) => line.slice(line.indexOf('later connect via')));

test('a later node that answers the connect after 25 s: the command is written on that link, with no timeout', async () => {
  const t = home({ links: [{ connectMs: 25000 }] });
  await onClock(t, async () => {
    const r = await send(t, 40);
    assert.equal(r.ok, true, t.lines.join('\n'));
  });
  assert.deepEqual(t.connects, [1]);
  assert.deepEqual(connectLimits(t), []);
  assert.ok(writesOn(t, 1) >= 1, 'written on the first link');
});

// A command that links at once, and the link let go: the next command
// starts on the cached advertisement, as after any command.
async function linkedOnce(t) {
  assert.equal((await send(t, 39)).ok, true, t.lines.join('\n'));
  await t.vt.advance(2000);
  assert.equal(t.bridge._peripheral, null, 'the link is let go');
}

test('a later node with no cached advertisement that never answers: one connect of 30 s, and given up after it', async () => {
  const t = home({ links: [{ connect: 'never' }] });
  let r = null;
  await onClock(t, async () => {
    r = await send(t, 40);
  });
  assert.equal(r.failed, true, t.lines.join('\n'));
  assert.deepEqual(connectLimits(t), [30000]);
});

test('a later node that never answers the connect: 30 s for the first in the command, 12 s for the rest, and given up', async () => {
  const t = home({ links: [{ connectMs: 1000 }, { connect: 'never' }] });
  let r = null;
  await onClock(t, async () => {
    await linkedOnce(t);
    r = await send(t, 40);
  });
  assert.equal(r.failed, true, t.lines.join('\n'));
  const limits = connectLimits(t);
  assert.equal(limits[0], 30000, limits.join(', '));
  assert.ok(limits.length >= 2, limits.join(', '));
  assert.ok(limits.slice(1).every((ms) => ms === 12000), limits.join(', '));
});

test('a later node in the minute after a node hung up: 30 s for the first in the command, 20 s for the rest', async () => {
  const t = home({ links: [{ connectMs: 1000 }, { connect: 'never' }] });
  await onClock(t, async () => {
    await linkedOnce(t);
    t.bridge._hangupAt = Date.now();
    await send(t, 40);
  });
  const limits = connectLimits(t);
  assert.equal(limits[0], 30000, limits.join(', '));
  // The next within the minute after the hang-up has 20 s; one after it 12 s.
  assert.equal(limits[1], 20000, limits.join(', '));
});

test('a first generation node: 12 s for every connect, also the first in a command, as before', async () => {
  const t = home({ node: GEN1, dimmerCount: 1, links: [{ connect: 'never' }] });
  await onClock(t, async () => {
    await send(t, 40);
  });
  const limits = connectLimits(t);
  assert.ok(limits.length >= 2 && limits.every((ms) => ms === 12000), limits.join(', '));
});

test('a first generation node in the minute after a node hung up: 20 s for every connect, as before', async () => {
  const t = home({ node: GEN1, dimmerCount: 1, links: [{ connect: 'never' }] });
  await onClock(t, async () => {
    t.bridge._hangupAt = Date.now();
    await send(t, 40);
  });
  const limits = connectLimits(t);
  assert.ok(limits.length >= 2 && limits.every((ms) => ms === 20000), limits.join(', '));
});

test('a first generation node that answers the connect after 25 s: timed out at 12 s, as before', async () => {
  const t = home({ node: GEN1, dimmerCount: 1, links: [{ connectMs: 25000 }, { connectMs: 1000 }] });
  await onClock(t, async () => {
    assert.equal((await send(t, 40)).ok, true, t.lines.join('\n'));
  });
  assert.deepEqual(connectLimits(t), [12000]);
  assert.deepEqual(laterConnectLines(t), [], 'no later connect line for a first generation node');
});

test('the line of a later link says how long its connect took', async () => {
  const t = home({ links: [{ connectMs: 14200 }] });
  await onClock(t, async () => {
    assert.equal((await send(t, 40)).ok, true, t.lines.join('\n'));
    await t.bridge._disconnect('test');
  });
  const [line] = linkLines(t);
  assert.match(line || '', /^later link #1 via @MK1A2B: connect 14\.2 s, getService 1\.0 s \(the first link to it since the start\), ready at /, t.lines.join('\n'));
});

test('a later connect with no answer in its limit has a line, and one answered after it says how late, also after 30 s; it is not used', async () => {
  const t = home({ links: [{ connectMs: 1000 }, { connectMs: 35000 }, { connectMs: 17300 }, { connectMs: 1000 }] });
  let r = null;
  await onClock(t, async () => {
    await linkedOnce(t);
    r = await send(t, 40);
    await t.vt.advance(30000);
  });
  const lines = laterConnectLines(t);
  assert.ok(lines.includes('later connect via @MK1A2B: no answer in 30.0 s; let go'), lines.join('\n'));
  assert.ok(lines.includes('later connect via @MK1A2B: answered after 35.0 s, 5.0 s after the limit; not used'), lines.join('\n'));
  assert.ok(lines.includes('later connect via @MK1A2B: no answer in 12.0 s; let go'), lines.join('\n'));
  assert.ok(lines.includes('later connect via @MK1A2B: answered after 17.3 s, 5.3 s after the limit; not used'), lines.join('\n'));
  assert.ok(t.disconnects.includes(2) && t.disconnects.includes(3), `late links let go: ${t.disconnects.join(', ')}`);
  assert.equal(r.ok, true, 'written on the link after them');
  assert.ok(writesOn(t, 4) >= 1, 'written on link 4');
  assert.equal(writesOn(t, 2) + writesOn(t, 3), 0, 'nothing on the late links');
});

test('a later connect Homey turns down has a line with how long it took', async () => {
  const t = home({ links: [{ connect: 'reject', connectMs: 29800 }, { connectMs: 1000 }] });
  await onClock(t, async () => {
    await send(t, 40);
  });
  const lines = laterConnectLines(t);
  assert.ok(lines.includes('later connect via @MK1A2B: failed after 29.8 s: made-up connect failure'), lines.join('\n'));
});

test('"CONN attempt failed" says how long the attempt took', async () => {
  const t = home({ node: GEN1, dimmerCount: 1, links: [{ connect: 'reject', connectMs: 4000 }, { connectMs: 1000 }] });
  await onClock(t, async () => {
    await send(t, 40);
  });
  assert.ok(t.lines.some((line) => /CONN attempt failed t=\+4000ms stage=connecting: made-up connect failure/.test(line)), t.lines.filter((line) => /attempt failed/.test(line)).join('\n'));
});

test('a command given up says how long it waited before its first try and how many connects timed out, for every generation', async () => {
  for (const [node, dimmerCount] of [[LATER, 0], [GEN1, 1]]) {
    const t = home({ node, dimmerCount, links: [{ connect: 'never' }] });
    let r = null;
    await onClock(t, async () => {
      r = await send(t, 40);
    });
    assert.equal(r.failed, true);
    const line = t.lines.find((l) => /TX csr:40 given up after/.test(l)) || '';
    const n = connectLimits(t).length;
    assert.match(line, new RegExp(`\\(waited 0 ms before its first try, ${n} of ${n} connect attempts timed out\\)$`), line);
  }
});

test('a clock set back 60 s during a later connect: its later connect lines say the time is unknown, never a negative or made-up one', async () => {
  const t = home({ links: [{ connectMs: 1000 }, { connectMs: 35000 }, { connectMs: 5000 }] });
  await onClock(t, async () => {
    await linkedOnce(t);
    const done = t.bridge.send(command(40), { key: 'csr:40', level: 40 });
    await t.vt.advance(2000);
    Date.now = () => t.vt.now() - 60000;
    for (let i = 0; i < 600; i += 1) await t.vt.advance(250);
    await done;
    await t.bridge._disconnect('test');
  });
  const lines = laterConnectLines(t);
  assert.ok(lines.includes('later connect via @MK1A2B: answered after an unknown time, after the limit; not used'), lines.join('\n'));
  assert.deepEqual(lines.filter((line) => /-\d/.test(line)), [], lines.join('\n'));
});

test('a clock set back 60 s during a later connect that answers: its link line says the connect time is unknown', async () => {
  const t = home({ links: [{ connectMs: 5000 }] });
  await onClock(t, async () => {
    const done = t.bridge.send(command(40), { key: 'csr:40', level: 40 });
    await t.vt.advance(2000);
    Date.now = () => t.vt.now() - 60000;
    for (let i = 0; i < 200; i += 1) await t.vt.advance(250);
    await done;
  });
  const [line] = linkLines(t);
  assert.match(line || '', /^later link #1 via @MK1A2B: connect time unknown, getService /, t.lines.join('\n'));
});

test('a clock set back 60 s during a connect: "CONN attempt failed" says the time is unknown', async () => {
  const t = home({ node: GEN1, dimmerCount: 1, links: [{ connect: 'reject', connectMs: 4000 }, { connectMs: 1000 }] });
  await onClock(t, async () => {
    const done = t.bridge.send(command(40), { key: 'csr:40', level: 40 });
    await t.vt.advance(2000);
    Date.now = () => t.vt.now() - 60000;
    for (let i = 0; i < 200; i += 1) await t.vt.advance(250);
    await done;
  });
  const failed = t.lines.filter((line) => /CONN attempt failed/.test(line));
  assert.ok(failed.some((line) => /CONN attempt failed t=unknown stage=connecting: made-up connect failure/.test(line)), failed.join('\n'));
});

test('a command given up: the timeouts are counted apart from a connect Homey turned down, and the wait before its first try is that of a command queued behind another', async () => {
  const t = home({ node: GEN1, dimmerCount: 1, links: [{ connect: 'reject', connectMs: 4000 }, { connect: 'never' }] });
  const results = {};
  await onClock(t, async () => {
    const sends = [40, 41].map((level) => t.bridge.send(command(level), { key: `csr:${level}`, level }).then((r) => {
      results[level] = r;
    }));
    for (let i = 0; i < 1200 && Object.keys(results).length < 2; i += 1) await t.vt.advance(250);
    await Promise.all(sends);
  });
  assert.equal(results[40].failed, true);
  assert.equal(results[41].failed, true);
  const said = (level) => /\(waited (\d+) ms before its first try, (\d+) of (\d+) connect attempts timed out\)$/.exec(t.lines.find((l) => l.includes(`TX csr:${level} given up after`)) || '');
  const first = said(40);
  const second = said(41);
  assert.ok(first && second, t.lines.filter((l) => /given up/.test(l)).join('\n'));
  assert.equal(Number(first[1]), 0, 'the first command did not wait');
  assert.equal(Number(first[2]), Number(first[3]) - 1, `one of its connects was turned down: ${first[0]}`);
  assert.ok(Number(second[1]) > 0, `the second waited behind the first: ${second[0]}`);
  assert.equal(Number(second[2]), Number(second[3]), second[0]);
});

// A round the TX queue did not start (the held link, a status link) that
// connects while a command waits: its connects have 12 s, or 20 s in the
// minute after a node hung up, as before, and the command's own first
// connect still has 30 s. The command's "N of M" counts only its own
// connects. The first link of that round answers and then fails, so the
// round tries the node once more while the command waits.
async function roundWhileCommandWaits(purpose) {
  const t = home({ links: [{ hang: 'service' }, { connect: 'never' }] });
  let r = null;
  await onClock(t, async () => {
    const round = t.bridge._ensureConnected({
      fastPreferred: true, pinPreferred: true, singleRound: true, needNotifications: true, purpose,
    }).catch(() => {});
    await t.vt.advance(2000);
    const done = t.bridge.send(command(40), { key: 'csr:40', level: 40 }).then((x) => {
      r = x;
    });
    for (let i = 0; i < 800 && r === null; i += 1) await t.vt.advance(250);
    await round;
    await done;
  });
  return { t, r };
}

for (const purpose of ['held', 'status']) {
  test(`a ${purpose} link that connects while a command waits: 12 s for its connect, 30 s still for the command's first, and "N of M" counts only the command's own`, async () => {
    const { t, r } = await roundWhileCommandWaits(purpose);
    const limits = connectLimits(t);
    assert.equal(limits[0], 12000, `the ${purpose} round's second connect: ${limits.join(', ')}`);
    assert.equal(limits[1], 30000, `the command's first own connect: ${limits.join(', ')}`);
    assert.equal(r.failed, true);
    const line = t.lines.find((l) => l.includes('TX csr:40 given up after')) || '';
    const said = /, (\d+) of (\d+) connect attempts timed out\)$/.exec(line);
    assert.ok(said, line);
    const own = t.connects.length - 2;
    assert.deepEqual([Number(said[1]), Number(said[2])], [own, own], line);
  });
}
