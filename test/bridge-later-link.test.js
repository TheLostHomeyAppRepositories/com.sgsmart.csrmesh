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
// - each such link has a line when it ends: getService, the time since the
//   last link to the node, when it was ready, the reads, and what it heard
//   after it was ready from other nodes than the bridge;
// - getService, discoverCharacteristics and the subscriptions have a limit
//   of 12 s for every generation: one not done by then lets the link go, and
//   its late answer is not used.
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
// long a read takes, default 20) }.
// A connect takes 1 s, a scan 10 s.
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
      await wait(1000);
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
  assert.match(first, /^later link #1 via @MK1A2B: getService 6\.0 s \(the first link to it since the start\), ready at 6\.\d s, up \d+\.\d s, ended by test; 8005 read \d+ \(0 failed, the first at 6\.\d s\); heard \d+ frame\(s\) from 1 sender\(s\) after it was ready, 0 from other nodes than the bridge$/);
  assert.match(second, /^later link #2 via @MK1A2B: getService 1\.1 s \(\d+\.\d s after the last one ended\), ready at 1\.\d s, .*; heard \d+ frame\(s\) from 2 sender\(s\) after it was ready, [1-9]\d* from other nodes than the bridge, the last at \d+\.\d s$/);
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
