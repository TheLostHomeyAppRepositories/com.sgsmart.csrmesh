'use strict';

// One Bluetooth Mesh session over one GATT proxy link, with no Homey in it.
// The caller writes Proxy PDUs to Mesh Proxy Data In (2ADD) through `write`,
// and hands every notification from Data Out (2ADE) to receive(). The
// session:
//
// - keeps writes in order, so the Proxy PDUs of one message go out together;
// - learns the IV Index from the proxy's Secure Network Beacon, and waits
//   for it on a new link only when it knows none;
// - sets the proxy filter on a new link (an empty accept list forwards
//   nothing to us), to an accept list of our address and the groups to hear,
//   or to an empty reject list, which forwards everything;
// - decodes network PDUs, also longer ones than the specification allows
//   (proxy.js, MAX_LONG_MESSAGE), drops repeats and our own messages,
//   reassembles segments and acknowledges the ones addressed to us;
// - says what kind of message came, how long and in how many notifications,
//   the first time on the link (at most PROXY_LINES of them), never its
//   content, as 'detail': for "Detailed logging" only;
// - emits 'message' for every access message, and lets a caller wait for one.
//
// Segments we send are not sent again when the node's ack is missing: the
// result only says whether it came. Repeated sends upset the radio with the
// first generation of dimmers, and whether SG Smart 3.0 needs them is for the
// hardware test to show.
//
// Events: 'message' { src, dst, opcode, parameters, keyKind, seqAuth },
// 'beacon' { ivIndex, ivUpdate, changed }, 'filter' { filterType, listSize, proxy },
// 'disconnect' (reason): the proxy protocol broke and the link should be
// dropped, 'ignored' { src, dst, reason, length, segmented, seqAuth, done }:
// a message that could not be read (it comes often enough to be counted
// rather than logged; length is that of its transport PDU, the last one when
// segmented; seqAuth is that of the message a segment is a part of, else
// null; done is true when the message was whole with this segment and did
// not open, false for a segment that was not taken: one heard before, or one
// of another message than the one being put together),
// 'incomplete' { src, dst, length, seqAuth }: a segment of a message that is
// not whole yet (seqAuth as its 'message' will have), 'control' { src, dst,
// opcode, parameters, raw, length }: a control message (opcode and
// parameters null when segmented or too long, raw then its transport PDU),
// 'log' (text), 'detail' (text): a line for detailed logging, 'sent' {
// writes, writeMs, queuedMs }: every Proxy PDU of one message is written.
// Keys never appear in any of them.

const { EventEmitter } = require('events');

const { parseSecureNetworkBeacon } = require('./beacon');
const { acceptAccessPdu, encodeMeshMessage } = require('./message');
const { decodeNetworkPdu, encodeNetworkPdu } = require('./network');
const proxy = require('./proxy');
const {
  SEGMENT_ACK_OPCODE, decodeSegmentAck, decodeUnsegmentedControl, encodeSegmentAck, encodeUnsegmentedControl,
} = require('./transport');

const DEFAULT_TTL = 7;
// How far a beacon may move the IV Index forward in one go (§3.10.5: IV Index
// recovery is limited to 42 steps).
const MAX_IV_STEP = 42;
const RECENT_SEQS = 64;
const MAX_SOURCES = 64;
const PROXY_LINES = 12;
const PROXY_TYPE_NAMES = ['network PDU', 'beacon', 'proxy configuration', 'provisioning PDU'];

function isUnicast(address) {
  return address >= 0x0001 && address <= 0x7fff;
}

class MeshSession extends EventEmitter {
  constructor({
    netKey, appKey, address, ivIndex = null, seqStore, write, deviceKeyFor = null,
    ttl = DEFAULT_TTL, maxProxyPdu = proxy.MAX_PROXY_PDU_LENGTH, timers = { setTimeout, clearTimeout }, now = Date.now,
  }) {
    super();
    if (!isUnicast(address)) throw new Error(`address must be a unicast address, got ${address}`);
    this.netKey = netKey;
    this.appKey = appKey;
    this.address = address;
    // null: not known yet (a network typed in by hand). Then the first
    // authenticated beacon is believed whatever its IV Index, and 0 is used
    // until it comes.
    this.ivKnown = ivIndex !== null;
    this.ivIndex = ivIndex === null ? 0 : ivIndex;
    this.ivUpdate = false;
    this.seqStore = seqStore;
    this.writeProxyPdu = write;
    this.deviceKeyFor = deviceKeyFor;
    this.ttl = ttl;
    this.maxProxyPdu = maxProxyPdu;
    this.timers = timers;
    this.now = now;

    this.closed = false;
    this.writes = Promise.resolve();
    this.sar = undefined;
    this.beaconSeen = false;
    this.beaconsNotRead = new Set(); // what the log has said about beacons not read
    this.proxySeen = new Set(); // the kinds of message the log has named on this link
    this.recent = new Map(); // src -> recent "ivIndex:seq" keys
    this.reassembly = new Map(); // src -> acceptAccessPdu state
    this.ackTimers = new Map(); // src -> timer for a partial ack
    this.pendingTx = new Set(); // our segmented messages waiting for an ack
    this.waiters = new Set();
  }

  // While an IV Update is in progress, nodes still send with the old IV Index.
  get txIvIndex() {
    return this.ivUpdate && this.ivIndex > 0 ? this.ivIndex - 1 : this.ivIndex;
  }

  // A line only for "Detailed logging" (the controller decides).
  detail(text) {
    this.emit('detail', text);
  }

  log(text) {
    this.emit('log', text);
  }

  // ------------------------------------------------------------ link setup

  // Run once a new link is up and 2ADE is subscribed. Without an IV Index,
  // waits for a beacon (or goes on with 0); with one, goes on with it at
  // once, and a beacon that comes later still sets it. Then sets the filter
  // and waits for the proxy to confirm it: an accept list of our address and
  // `listen` (group addresses to hear), or with passAll an empty reject
  // list, so the proxy forwards every message whatever its destination.
  async start({ listen = [], passAll = false, beaconTimeoutMs = 2000, filterTimeoutMs = 3000 } = {}) {
    if (!this.beaconSeen && !this.ivKnown) {
      await this.waitForEvent('beacon', beaconTimeoutMs).catch(() => {
        this.log(`no beacon within ${beaconTimeoutMs} ms, using IV Index ${this.ivIndex}`);
      });
    } else if (!this.beaconSeen) {
      this.log(`IV Index ${this.ivIndex} as kept, not waiting for a beacon`);
    }
    const filterType = passAll ? proxy.FILTER_REJECT_LIST : proxy.FILTER_ACCEPT_LIST;
    const addresses = passAll ? [] : [this.address, ...listen.filter((a) => a !== this.address)];
    const messages = [proxy.setFilterType(filterType)];
    for (let i = 0; i < addresses.length; i += 5) messages.push(proxy.addAddresses(addresses.slice(i, i + 5)));

    const confirmed = this.waitForEvent('filter', filterTimeoutMs, (status) => (
      status.filterType === filterType && status.listSize === addresses.length
    ));
    // A write that throws ends start() with its own error; the wait for the
    // filter is then nobody's, and must not end as an unhandled rejection.
    confirmed.catch(() => {});
    for (const message of messages) await this.sendProxyConfig(message);
    const filter = await confirmed.catch(() => {
      throw new Error(`proxy filter not confirmed within ${filterTimeoutMs} ms`);
    });
    return { ivIndex: this.ivIndex, ivUpdate: this.ivUpdate, beacon: this.beaconSeen, filter };
  }

  sendProxyConfig(message) {
    const seq = this.seqStore.allocate(this.txIvIndex);
    const pdu = proxy.encodeProxyConfigPdu({ networkKey: this.netKey, ivIndex: this.txIvIndex, seq, src: this.address, message });
    return this.enqueue(proxy.encodeProxyPdus(proxy.TYPE_PROXY_CONFIG, pdu, this.maxProxyPdu));
  }

  // ------------------------------------------------------------ sending

  // Resolves when every frame is written, with { writes, writeMs, queuedMs }:
  // how many, how long the writing took, and how long the frames waited
  // behind earlier ones. Frames already queued are written also when the
  // session closes meanwhile. 'sent' says the whole message is written, not
  // a part of it.
  enqueue(frames) {
    if (this.closed) return Promise.reject(new Error('session is closed'));
    const queuedAt = this.now();
    const run = this.writes.then(async () => {
      const startedAt = this.now();
      for (const frame of frames) await this.writeProxyPdu(frame);
      const written = { writes: frames.length, writeMs: this.now() - startedAt, queuedMs: startedAt - queuedAt };
      this.emit('sent', written);
      return written;
    });
    this.writes = run.catch(() => {});
    return run;
  }

  // Sends one access message. Returns { seqAuth, segments, acked, ackMissing,
  // writes, writeMs, queuedMs }: `acked` is true or false for a segmented
  // message to a unicast address (the destination acknowledges segments),
  // and undefined otherwise; ackMissing says why it is false; the rest is
  // what was written (enqueue). segmented sends it in segments also when it
  // would fit one PDU (lib/sigmesh/message.js), so a unicast destination
  // acknowledges it, also when it is one segment.
  async sendAccess(dst, accessPayload, {
    keyKind = 'application',
    key = this.appKey,
    ackTimeoutMs = 2000,
    segmented = false,
  } = {}) {
    const ivIndex = this.txIvIndex;
    let seqAuth;
    const pdus = encodeMeshMessage({
      accessPayload, key, keyKind, src: this.address, dst, netKey: this.netKey, ivIndex, ttl: this.ttl, segmented,
      allocateSeq: () => {
        const seq = this.seqStore.allocate(ivIndex);
        if (seqAuth === undefined) seqAuth = seq;
        return seq;
      },
    });
    const frames = pdus.flatMap((pdu) => proxy.encodeProxyPdus(proxy.TYPE_NETWORK_PDU, pdu, this.maxProxyPdu));

    if ((pdus.length === 1 && !segmented) || !isUnicast(dst)) {
      const written = await this.enqueue(frames);
      return { seqAuth, segments: pdus.length, acked: undefined, ackMissing: null, ...written };
    }

    // Register before writing: the ack can come before the write resolves.
    // done(false, why): why the ack is missing ('no ack', 'node busy' or
    // 'link closed'), for the log.
    const pending = { dst, seqZero: seqAuth & 0x1fff, full: 2 ** pdus.length - 1, blockAck: 0 };
    const acked = new Promise((resolve) => {
      pending.done = (value, why = null) => {
        pending.settled = true;
        this.timers.clearTimeout(pending.timer);
        this.pendingTx.delete(pending);
        resolve({ acked: value, ackMissing: value ? null : why });
      };
    });
    this.pendingTx.add(pending);
    let written;
    try {
      written = await this.enqueue(frames);
    } catch (err) {
      pending.done(false, 'not written');
      throw err;
    }
    if (!pending.settled) pending.timer = this.timers.setTimeout(() => pending.done(false, 'no ack'), ackTimeoutMs);
    return { seqAuth, segments: pdus.length, ...(await acked), ...written };
  }

  sendSegmentAck(dst, receivedTtl, { seqZero, blockAck }) {
    // A message that reached us with TTL 0 came from the proxy itself; an ack
    // with a routable TTL would leak into the mesh (as HA does it).
    const ttl = receivedTtl === 0 ? 0 : this.ttl;
    const ivIndex = this.txIvIndex;
    const fail = (err) => this.log(`segment ack to 0x${dst.toString(16)} not sent: ${err.message}`);
    try {
      const pdu = encodeNetworkPdu({
        networkKey: this.netKey, ivIndex, ctl: true, ttl, seq: this.seqStore.allocate(ivIndex), src: this.address, dst,
        transportPdu: encodeUnsegmentedControl({ opcode: SEGMENT_ACK_OPCODE, parameters: encodeSegmentAck({ seqZero, blockAck }) }),
      });
      this.enqueue(proxy.encodeProxyPdus(proxy.TYPE_NETWORK_PDU, pdu, this.maxProxyPdu)).catch(fail);
    } catch (err) {
      fail(err);
    }
  }

  // ------------------------------------------------------------ waiting

  // Resolves with the first message (from now on) that `predicate` accepts.
  waitFor(predicate, timeoutMs) {
    if (this.closed) return Promise.reject(new Error('session is closed'));
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject };
      waiter.timer = this.timers.setTimeout(() => {
        this.waiters.delete(waiter);
        reject(new Error(`no answer within ${timeoutMs} ms`));
      }, timeoutMs);
      this.waiters.add(waiter);
    });
  }

  waitForEvent(name, timeoutMs, predicate = () => true) {
    return new Promise((resolve, reject) => {
      const onEvent = (value) => {
        if (!predicate(value)) return;
        this.timers.clearTimeout(timer);
        this.off(name, onEvent);
        resolve(value);
      };
      const timer = this.timers.setTimeout(() => {
        this.off(name, onEvent);
        reject(new Error(`no ${name} within ${timeoutMs} ms`));
      }, timeoutMs);
      this.on(name, onEvent);
    });
  }

  // ------------------------------------------------------------ receiving

  // One notification from 2ADE. Never throws on what a node sends.
  receive(frame) {
    if (this.closed) return;
    try {
      this.handleFrame(frame);
    } catch (err) {
      this.log(`notification not handled: ${err.message}`);
    }
  }

  handleFrame(frame) {
    const result = proxy.acceptProxyPdu(this.sar, frame, this.now());
    this.sar = result.state;
    if (result.kind === 'disconnect') {
      this.emit('disconnect', result.reason);
      return;
    }
    if (result.kind === 'dropped' || result.kind === 'complete') this.logProxyIn(result);
    if (result.kind !== 'complete') return;
    if (result.messageType === proxy.TYPE_MESH_BEACON) this.onBeacon(result.message);
    else if (result.messageType === proxy.TYPE_PROXY_CONFIG) this.onProxyConfig(result.message);
    else if (result.messageType === proxy.TYPE_NETWORK_PDU) this.onNetworkPdu(result.message);
  }

  // A beacon that is not read is said once per kind in the log: one of
  // another type (a Mesh Private Beacon is 0x02, and it is not read here),
  // or a Secure Network Beacon that is not of this network or does not
  // authenticate with its key.
  // "proxy in: network PDU, 43 bytes in 3 notification(s), the longest 20
  // bytes", the first time a kind, length and count come on this link.
  logProxyIn({ kind, messageType, message, length, frames, largest }) {
    const bytes = kind === 'complete' ? message.length : length;
    const key = `${kind}:${messageType}:${bytes}:${frames}`;
    if (this.proxySeen.has(key)) return;
    this.proxySeen.add(key);
    if (this.proxySeen.size > PROXY_LINES) return;
    const what = `${PROXY_TYPE_NAMES[messageType]}, ${bytes} bytes in ${frames} notification(s), the longest ${largest} bytes`;
    this.detail(kind === 'dropped' ? `proxy in: ${what}: dropped, over ${proxy.MAX_LONG_MESSAGE} bytes` : `proxy in: ${what}`);
  }

  onBeacon(payload) {
    const beacon = parseSecureNetworkBeacon(payload, this.netKey);
    if (beacon === null) {
      const type = payload && payload.length ? payload[0] : null;
      const kind = type === 0x01 ? 'a Secure Network Beacon of another network or that does not authenticate'
        : `a beacon of type ${type === null ? 'none' : `0x${type.toString(16).padStart(2, '0')}`}`;
      if (!this.beaconsNotRead.has(kind)) {
        this.beaconsNotRead.add(kind);
        this.log(`${kind}: not read`);
      }
      return;
    }
    if (this.ivKnown && (beacon.ivIndex < this.ivIndex || beacon.ivIndex > this.ivIndex + MAX_IV_STEP)) {
      this.log(`beacon with IV Index ${beacon.ivIndex} ignored, ours is ${this.ivIndex}`);
      return;
    }
    const changed = beacon.ivIndex !== this.ivIndex || beacon.ivUpdate !== this.ivUpdate;
    this.ivIndex = beacon.ivIndex;
    this.ivUpdate = beacon.ivUpdate;
    this.ivKnown = true;
    this.beaconSeen = true;
    this.emit('beacon', { ivIndex: beacon.ivIndex, ivUpdate: beacon.ivUpdate, changed });
  }

  // The Filter Status comes from the proxy node's own address: that tells us
  // which node we are connected through.
  onProxyConfig(pdu) {
    const net = decodeNetworkPdu({ networkKey: this.netKey, ivIndex: this.ivIndex, pdu, proxy: true });
    if (net === null || !net.ctl) return;
    const status = proxy.parseFilterStatus(net.transportPdu);
    if (status) this.emit('filter', { ...status, proxy: net.src });
  }

  // Remembers the last SEQs per source and says whether this one was seen.
  // Deliberately not the spec's strict replay list: a node whose SEQ went
  // backwards (a lost counter) would make us deaf to it for good, while a
  // replayed status can at worst show an old value for a moment. HA chose
  // the same.
  isRepeat(net) {
    const key = `${net.ivIndex}:${net.seq}`;
    let seen = this.recent.get(net.src);
    if (!seen) {
      if (this.recent.size >= MAX_SOURCES) this.recent.delete(this.recent.keys().next().value);
      seen = [];
      this.recent.set(net.src, seen);
    }
    if (seen.includes(key)) return true;
    seen.push(key);
    if (seen.length > RECENT_SEQS) seen.shift();
    return false;
  }

  onNetworkPdu(pdu) {
    const net = decodeNetworkPdu({ networkKey: this.netKey, ivIndex: this.ivIndex, pdu });
    if (net === null || net.src === this.address || this.isRepeat(net)) return;
    if (net.ctl) this.onControl(net);
    else this.onAccess(net);
  }

  onControl(net) {
    const control = decodeUnsegmentedControl(net.transportPdu);
    this.emit('control', {
      src: net.src,
      dst: net.dst,
      opcode: control ? control.opcode : null,
      parameters: control ? control.parameters : null,
      raw: control ? null : Buffer.from(net.transportPdu),
      length: net.transportPdu.length,
    });
    if (!control || control.opcode !== SEGMENT_ACK_OPCODE || net.dst !== this.address) return;
    const ack = decodeSegmentAck(control.parameters);
    if (!ack) return;
    for (const pending of this.pendingTx) {
      if (pending.dst !== net.src || pending.seqZero !== ack.seqZero) continue;
      pending.blockAck |= ack.blockAck;
      // BlockAck 0 means the node cannot take the message (§3.5.3.3).
      if (ack.blockAck === 0) pending.done(false, 'node busy');
      else if ((pending.blockAck & pending.full) === pending.full) pending.done(true);
    }
  }

  onAccess(net) {
    const state = this.reassembly.get(net.src);
    const result = acceptAccessPdu(state, net, { appKey: this.appKey, deviceKeyFor: this.deviceKeyFor });
    if (result.state === undefined) {
      this.reassembly.delete(net.src);
    } else {
      if (!this.reassembly.has(net.src) && this.reassembly.size >= MAX_SOURCES) {
        this.reassembly.delete(this.reassembly.keys().next().value);
      }
      this.reassembly.set(net.src, result.state);
    }

    if (result.ack && net.dst === this.address) this.scheduleAck(net, result);
    if (result.kind === 'ignored') {
      this.emit('ignored', {
        src: net.src,
        dst: net.dst,
        reason: result.reason,
        length: net.transportPdu.length,
        segmented: (net.transportPdu[0] & 0x80) !== 0,
        seqAuth: Number.isInteger(result.seqAuth) ? result.seqAuth : null,
        done: result.done === true,
      });
    }
    if (result.kind === 'incomplete') {
      this.emit('incomplete', {
        src: net.src, dst: net.dst, length: net.transportPdu.length, seqAuth: result.state.seqAuth,
      });
    }
    if (result.kind !== 'complete') return;

    const message = {
      src: net.src, dst: net.dst, opcode: result.message.opcode, parameters: result.message.parameters,
      keyKind: result.keyKind, seqAuth: result.seqAuth,
    };
    this.emit('message', message);
    for (const waiter of this.waiters) {
      if (!waiter.predicate(message)) continue;
      this.timers.clearTimeout(waiter.timer);
      this.waiters.delete(waiter);
      waiter.resolve(message);
    }
  }

  // A finished message is acknowledged at once. A partial one after the
  // spec's ack timer (150 ms + 50 ms per TTL), so the ack covers the segments
  // that follow close behind.
  scheduleAck(net, result) {
    this.timers.clearTimeout(this.ackTimers.get(net.src));
    this.ackTimers.delete(net.src);
    if (result.kind !== 'incomplete') {
      this.sendSegmentAck(net.src, net.ttl, result.ack);
      return;
    }
    this.ackTimers.set(net.src, this.timers.setTimeout(() => {
      this.ackTimers.delete(net.src);
      this.sendSegmentAck(net.src, net.ttl, result.ack);
    }, 150 + 50 * net.ttl));
  }

  // ------------------------------------------------------------ closing

  close(reason = 'closed') {
    if (this.closed) return;
    this.closed = true;
    for (const timer of this.ackTimers.values()) this.timers.clearTimeout(timer);
    this.ackTimers.clear();
    for (const pending of this.pendingTx) pending.done(false, 'link closed');
    for (const waiter of this.waiters) {
      this.timers.clearTimeout(waiter.timer);
      waiter.reject(new Error(`session ${reason}`));
    }
    this.waiters.clear();
  }
}

module.exports = {
  DEFAULT_TTL,
  MeshSession,
};
