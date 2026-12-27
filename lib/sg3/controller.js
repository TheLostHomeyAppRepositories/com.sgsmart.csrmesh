'use strict';

// SG Smart 3.0 in the app: the network from the SG account, our address, the
// link, the commands and the status. app.js creates this only when the
// account has a 3.0 network (lib/account.js, sg3Network), so without one
// none of lib/sg3 is loaded and the first generation runs as before.
//
// The keys stay with the account; nothing here stores them. App settings it
// keeps, per Network ID, also after "Forget SG account", so a new login to
// the same network goes on where it left off:
//   sg3Addr:<Network ID>  our unicast address on the network (chooseAddress)
//   sg3Seq:<Network ID>   our SEQ (seq-store.js)
//   sg3Iv:<Network ID>    the last IV Index heard
//   sg3Proxy:<Network ID> the peripheral of the proxy node used last, to
//                         connect to it again without a scan
//
// Whether the link is held is the app's to say (held(), from "Keep SG Smart
// 3.0 connected", app.js sg3Held). Held, it comes up at start and after any
// drop, and status from a wheel or the wall switch reaches Homey at once.
// Not held, a command opens it, it is let go LINGER_MS after the last one,
// and every STATUS_POLL_MS a link is opened for each 3.0 device's status
// and let go after the answers (the first round FIRST_POLL_MS after the app
// started, so the tiles and the kept advertisement do not wait 5 min), so the SG app on a phone can reach a node
// that Homey does not hold. A round that gets no link is tried once more
// POLL_RETRY_MS later, unless a link came up meanwhile (a command opened
// one); if that fails too, the next round comes at its usual time. While a
// pairing searches (pauseForScan), a held link is let go and comes back
// after.
//
// A command that finds no proxy node waits up to COMMAND_WAIT_MS for a link
// and is sent when it comes (only the latest per node): it never went out,
// so this is no repeat. Meanwhile a new link is tried COMMAND_RETRY_MS after
// each try that failed.
//
// The proxy filter is an empty reject list, by choice: the proxy forwards
// every message, so a status the dimmer sends to 0xFFFF after the wall
// switch or the phone (seen 2026-11-05) reaches Homey, and so would one to an
// address not seen yet. The log counts where messages go (incoming.js); an
// accept list of those addresses would let less through, and is to be
// decided from the testers' logs.
//
// A command goes to the node itself, segmented, and the node acknowledges
// the segments (sendTo 'node'); the reserve is the all-nodes address 0xFFFF
// with the node in the payload (sendTo 'all'), with nothing acknowledged.
// One send per change: nothing is sent again when an ack is missing. For
// STATUS_BLOCK_MS after a command to a node, a status from it is not passed
// on, so a light still on its way does not set the old value back. On a held
// link, if one was held back, the node is asked once when the block ends (a
// status request, not the command again), so a change at the wall switch
// within the block is not lost. Not held, the link goes after LINGER_MS and
// the status round and "on" ask for themselves. When a link comes up, each
// 3.0 device in Homey is asked for its status once.
//
// When a link comes up, 'proxy' names the node it goes through and the
// signal of the advertisement it was opened from (proxyNode keeps it): that
// dimmer shows "Direct" and the signal, the others "Indirect"
// (lib/SG3Device.js). On a link from the kept advertisement the signal is
// null, and the dimmer keeps the one it shows.
//
// A command, and a dimmer asking its status, may open a link on the kept
// advertisement of the last link (lib/sg3/bridge.js): about 0.2 s to
// connect instead of about 10 s for find. The status round and a new link
// after a drop or a failed connect use find, so the kept one is renewed
// every round.
//
// Each node in a scan for proxy nodes, and the node of the advertisement from
// find or the kept one that a link is opened with, gets one line per app
// start about its manufacturer data for company MAKER_COMPANY (makerLine):
// how many bytes, whether bytes 8 and 9 equal the address of a 3.0 device in
// Homey, and the value of byte 18. What those bytes are is not known; the
// line is there so the log of a real node can tell. It has no other bytes,
// and no addresses or ids: the node is told apart from the others by its
// peripheral id, kept in memory only.
//
// What a 3.0 switch sends (Smart Wireless, Smart Switch and Smart Switch DK,
// from the SG account: `switches`, updateSwitches) is a line each while the
// link is up, also without "Detailed logging", at most 20 a minute
// (switch-log.js): where it went, the opcode, the length and the content,
// also for a message that is not read here. A switch is no device in Homey,
// and no command is sent to one. The filter is not changed for them: that the
// empty reject list above brings a switch's messages here is assumed, not
// tried with a device.
//
// Events: 'status' { node, on, level, power, kind }, 'connection' (connected: boolean),
// 'proxy' { address, rssi }, 'thermostat' (a HeatReg Smart 3.0's status,
// onThermostat), 'advert' { address, type, rssi, source } (noteAdverts).
//
// The log is read from diagnostics reports, which keep only the last 100
// stdout lines: one short line per event (app.js puts [SG3] in front), a
// summary every 10 minutes, and never keys, names or a whole peripheral id.

const crypto = require('crypto');
const { EventEmitter } = require('events');

const { MeshSession } = require('../sigmesh/session');
const { SeqStore } = require('../sigmesh/seq-store');
const { KEPT_CONNECT_MS, Sg3Bridge, proxyCandidates } = require('./bridge');
const {
  MAKER_ADDRESS_AT, MAKER_COMPANY, MAKER_TYPE_AT, companyData, sg3NodeFromAdvert,
} = require('./advert');
const { CommandIds, SgClient, THERMOSTAT_ACK_MS } = require('./client');
const { KIND_THERMOSTAT_POWER, KIND_THERMOSTAT_PRESET, KIND_THERMOSTAT_SET_POINT } = require('./protocol');
const { IncomingCounts } = require('./incoming');
const { SwitchLog } = require('./switch-log');
const imp = require('./network-import');
const { lastFour } = require('../lastFour');

// After a failed connect: 15 s, 1 min, then every 5 min. After a held link
// dropped: DROP_RETRY_MS first.
const RECONNECT_DELAYS_MS = [15000, 60000, 300000];
const DROP_RETRY_MS = 2000;
// After a held link let go because a write failed (lib/sg3/bridge.js,
// timedWrite): the wait before the next link, longer for each such link in
// a row, so links whose writes fail right after they come up do not follow
// each other every 2 s. A write that gets through starts it again.
const WRITE_FAIL_DELAYS_MS = [DROP_RETRY_MS, 5000, 15000, 60000];
const LINGER_MS = 10000;
const STATUS_POLL_MS = 5 * 60 * 1000;
// The one more round after a round that got no link: the two seen
// (2026-11-06 and 2026-11-07, filter not confirmed after Homey connected on
// its second try) were over by the next round.
const POLL_RETRY_MS = 15000;
// The first status round after the app started (not held): soon, not after
// STATUS_POLL_MS. Once per start; the regular rounds keep their times.
const FIRST_POLL_MS = 30 * 1000;
const COMMAND_WAIT_MS = 30000;
// While a command waits for a link, a new one is tried this long after each
// try that failed (a try takes find, about 10 s, and maybe a scan). Not the
// held link's steps (RECONNECT_DELAYS_MS), which a command's wait would
// outlast. The command itself is sent once, when a link comes.
const COMMAND_RETRY_MS = 3000;
// A pairing pause ends by itself after this long, as the first generation's.
const PAIRING_PAUSE_MAX_MS = 180000;
const STATUS_BLOCK_MS = 4000;
const ALL_NODES = 0xffff;
const SEND_TO = ['node', 'all'];
const SUMMARY_MS = 10 * 60 * 1000;
// Where Homey draws its own address from: above the node addresses, assumed
// to be 0x0001 to 0x7F7F (the dimmer tried on 2026-11-05 had one inside it),
// and below 0x7FFF, which HA sends from. That no phone sends from this range
// is assumed.
const HOMEY_FIRST = 0x7f80;
const HOMEY_LAST = 0x7ffe;

const hex = (address) => `0x${address.toString(16).padStart(4, '0')}`;
// Lines on a link for SG messages that are not a dimmer's status (onOther),
// without "Detailed logging": the first of each sender and kind, at most
// this many.
const OTHER_LINES = 8;
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;

// The line for one node in a scan, or from find or the kept advertisement
// (source): whether it advertises our Network ID (ours), how many bytes its
// manufacturer data for MAKER_COMPANY has (lib/sg3/advert.js), whether
// bytes 8 and 9 equal the address of a 3.0 device in Homey ("same" or
// "different"), and byte 18. No other bytes, and no addresses or ids.
function makerLine(advertisement, addresses, ours, source = 'scan') {
  const node = `${source}, a node ${ours ? 'with' : 'without'} this network's ID`;
  const data = companyData(advertisement);
  if (!data) return `${node}: no manufacturer data for 0x0EE8`;
  const length = `manufacturer data for 0x0EE8, ${data.length} bytes`;
  if (data.length < MAKER_ADDRESS_AT + 2) return `${node}: ${length}, too short for bytes 8 and 9`;
  const same = addresses.includes(data.readUInt16LE(MAKER_ADDRESS_AT));
  const shown = data.length > MAKER_TYPE_AT ? `byte 18 0x${data[MAKER_TYPE_AT].toString(16).padStart(2, '0')}` : 'no byte 18';
  return `${node}: ${length}, bytes 8 and 9 ${same ? 'same as' : 'different from'} the address of a 3.0 device in Homey, ${shown}`;
}

class Sg3Controller extends EventEmitter {
  // network: { netKey, appKey, addresses, bridges } from the account (the
  // keys as 32 hex digits, addresses the node addresses of the home, to keep
  // clear of, and bridges those that may carry the link; without bridges,
  // any proxy node may).
  // deviceAddresses() gives the addresses of the 3.0 devices in Homey that
  // are asked for their status and set from here: the dimmers, not a
  // HeatReg Smart 3.0, which only hears its status on a link that is up
  // (app.js). homeyBridges() gives those of them that may carry the link
  // (by their type): a dimmer added from the pairing scan is one, also
  // before the account has it.
  // held() gives { held, why }: whether the link is to be held, and why, for
  // the log. randomInt(n) gives 0 to n - 1: for our address and the TIDs.
  // switches: the 3.0 switches of the home, [{ meshId, type, span }] from the
  // account (lib/account.js, sg3Switches), whose messages are logged.
  // homeyAddresses() gives the address of every 3.0 device in Homey, also
  // one that deviceAddresses() leaves out (for that log); without it, those
  // of deviceAddresses().
  constructor({
    homey, network, switches = [], deviceAddresses = () => [], homeyAddresses = null, homeyBridges = () => [],
    held = () => ({ held: true, why: 'always' }), log = () => {},
    summaryMs = SUMMARY_MS, randomInt = crypto.randomInt, sendTo = 'node', now = Date.now,
    lingerMs = LINGER_MS, pollMs = STATUS_POLL_MS, commandWaitMs = COMMAND_WAIT_MS, commandRetryMs = COMMAND_RETRY_MS, firstPollMs = FIRST_POLL_MS, detailed = () => false,
    keptConnectMs = KEPT_CONNECT_MS, pollRetryMs = POLL_RETRY_MS, thermostatAckMs = THERMOSTAT_ACK_MS,
  }) {
    super();
    this.held = held;
    this.lingerMs = lingerMs;
    this.pollMs = pollMs;
    this.thermostatAckMs = thermostatAckMs;
    this.commandWaitMs = commandWaitMs;
    this.commandRetryMs = commandRetryMs;
    this.firstPollMs = firstPollMs;
    this.firstPollTimer = null;
    this.firstPollDone = false; // the first round after start is set (once)
    this.keptConnectMs = keptConnectMs;
    this.pollRetryMs = pollRetryMs;
    this.pollTimer = null;
    this.pollRetryTimer = null; // the one more round after a failed one
    this.pauses = 0; // pairing pauses running
    this.waiting = new Map(); // node -> a command waiting for a link
    this.modeSaid = null;
    if (!SEND_TO.includes(sendTo)) throw new Error(`sendTo must be ${SEND_TO.join(' or ')}, got ${sendTo}`);
    this.homey = homey;
    this.sendTo = sendTo;
    this.now = now;
    this.ids = new CommandIds({ randomInt, now });
    this.commandAt = new Map(); // node -> when the last command to it was sent
    this.blockedAsk = new Map(); // node -> the timer that asks it when its block ends
    this.detailed = detailed;
    this.deviceAddresses = deviceAddresses;
    this.homeyBridges = homeyBridges;
    this.summaryMs = summaryMs;
    this.summaryTimer = null;
    this.logLine = log;
    this.randomInt = randomInt;
    // Since this app start, for the summary line.
    this.counts = {
      commands: 0, acked: 0, statuses: 0, otherStatuses: 0, thermostats: 0, other: 0, blocked: 0, drops: 0, links: 0, unreadable: 0,
    };
    // The senders and kinds onOther has had a line for on this link.
    this.otherSeen = new Set();
    // Links let go in a row because a write failed (WRITE_FAIL_DELAYS_MS).
    this.writeFails = 0;
    // The peripheral ids of the nodes whose manufacturer data has its line
    // (makerLine), since this app start. In memory only, never logged.
    this.makersLogged = new Set();
    const version = homey.manifest ? homey.manifest.version : '?';
    this.log(`v${version}, node ${process.version}, aes-128-ccm ${crypto.getCiphers().includes('aes-128-ccm') ? 'yes' : 'no'}`);
    this.network = null;
    this.bridge = null;
    this.client = null;
    this.incoming = null;
    // What the 3.0 switches send, a line each (switch-log.js).
    this.switchLog = new SwitchLog({
      inHomey: homeyAddresses || (() => this.deviceAddresses()), now: () => this.now(), log: (line) => this.log(line),
    });
    this.connectedVia = null;
    this.proxyNode = null; // { address, rssi } of the last link's node
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.waitRetryTimer = null; // the next try for a command that waits
    this.idleTimer = null;
    this.stopped = false;
    this.use(network);
    this.updateSwitches(switches);
  }

  log(text) {
    this.logLine(text);
  }

  // Whether the link may go through this node: the account's bridges (any,
  // without a list), and the 3.0 devices in Homey of a type that can be one.
  mayBeBridge(address) {
    if (!this.bridges || this.bridges.has(address)) return true;
    try {
      return this.homeyBridges().includes(address);
    } catch (err) {
      return false;
    }
  }

  // A new fetch of the SG account with the same keys (app.js, _sg3Changed):
  // the nodes that may carry the link now, so a dimmer added in the SG app
  // since can be the bridge without a restart. Our address was drawn already
  // and stays.
  updateBridges(bridges) {
    const before = this.bridges ? this.bridges.size : null;
    this.bridges = Array.isArray(bridges) ? new Set(bridges) : null;
    const now = this.bridges ? this.bridges.size : null;
    if (before !== now) this.log(`bridges from the SG account: ${now === null ? 'any' : now} (were ${before === null ? 'any' : before})`);
  }

  // The 3.0 switches of the home as the SG account has them now (at start,
  // and after a new fetch: app.js, _sg3Changed).
  updateSwitches(switches) {
    this.switchLog.ownAddress = this.network ? this.address : null;
    this.switchLog.update(switches);
  }

  get settings() {
    return this.homey.settings;
  }

  // ------------------------------------------------------------ network

  // Takes the network from the account's keys, through the same import as
  // an export. Keys that do not import leave 3.0 unconfigured, with the
  // import's code in the log.
  use({ netKey, appKey, addresses = [], bridges } = {}) {
    this.network = null;
    this.bridge = null;
    this.bridges = Array.isArray(bridges) ? new Set(bridges) : null;
    let network;
    try {
      network = imp.parseNetworkExport(imp.buildExportFromKeys({ netKey, appKey }));
    } catch (err) {
      if (!(err instanceof imp.ImportError)) throw err;
      this.log(`the account's 3.0 keys do not import (${err.code}): no 3.0 network`);
      return;
    }
    network.reservedAddresses.push(...addresses.filter(Number.isInteger));
    this.networkId = imp.networkId(network);
    try {
      this.seqStore = new SeqStore(this.settings, `sg3Seq:${this.networkId}`);
    } catch (err) {
      this.log(`${String(err.message).split(this.networkId).join(lastFour(this.networkId))}: no 3.0 network`);
      return;
    }
    this.network = network;
    this.appKey = network.appKeys[0].key;
    this.address = this.chooseAddress();
    const iv = this.storedIvIndex();
    this.log(`network ${lastFour(this.networkId)}: ${addresses.length} node address(es) in the account, `
      + `sending from ${hex(this.address)}, IV Index ${iv === null ? 'unknown (from the beacon)' : iv}, `
      + `commands to ${this.sendTo === 'node' ? 'the node' : '0xffff'}`);
    this.startSummary();
  }

  // Our address on the network: the one kept for it, while no node of the
  // account has it; else one drawn from HOMEY_FIRST to HOMEY_LAST that no
  // node has, and kept. Drawn, not fixed: a Homey without our address kept
  // has no SEQ for the network either, and may have sent before from an
  // address it no longer knows, so a fixed address could start again at a
  // SEQ the nodes take for a replay.
  chooseAddress() {
    const key = `sg3Addr:${this.networkId}`;
    const taken = new Set(this.network.reservedAddresses);
    const kept = this.settings.get(key);
    if (Number.isInteger(kept) && kept >= HOMEY_FIRST && kept <= HOMEY_LAST && !taken.has(kept)) return kept;
    if (Number.isInteger(kept)) this.log(`address ${hex(kept)} is taken now or out of range; drawing one`);
    const free = [];
    for (let address = HOMEY_FIRST; address <= HOMEY_LAST; address += 1) if (!taken.has(address)) free.push(address);
    if (free.length === 0) throw new Error(`no free address from ${hex(HOMEY_FIRST)} to ${hex(HOMEY_LAST)}`);
    const address = free[this.randomInt(free.length)];
    this.settings.set(key, address);
    this.log(`no address kept for this network on this Homey: drew ${hex(address)}`);
    return address;
  }

  deviceCount() {
    return this.deviceAddresses().length;
  }

  // What the settings page shows.
  status() {
    if (!this.network) return { configured: false };
    const session = this.bridge && this.bridge.session;
    return {
      configured: true,
      dimmers: this.deviceCount(),
      connected: Boolean(session),
      networkId: this.networkId,
      ivIndex: session ? session.ivIndex : this.storedIvIndex(),
      address: this.address,
      proxy: this.connectedVia,
    };
  }

  // The IV Index last heard on the network, or null: the account does not
  // give it, so the first link takes it from the proxy's beacon.
  storedIvIndex() {
    const value = this.settings.get(`sg3Iv:${this.networkId}`);
    return Number.isInteger(value) ? value : null;
  }

  // Whether the link is held now: as the app says, but not during a pairing
  // pause.
  holding() {
    return this.pauses === 0 && this.held().held === true;
  }

  // The held link, by its number, or null when no link is up or the link is
  // not held: a dimmer's status says with it whether the status before it
  // came on the same link (lib/localChange.js).
  heldLink() {
    const link = this.bridge ? this.bridge.link : null;
    return this.holding() && link && Number.isInteger(link.number) ? link.number : null;
  }

  // ------------------------------------------------------------ link

  createBridge() {
    const bridge = new Sg3Bridge({
      ble: { discover: (...args) => this.discover(...args), find: (uuid) => this.homey.ble.find(uuid) },
      lastProxy: () => this.settings.get(`sg3Proxy:${this.networkId}`),
      allowedProxy: (address) => this.mayBeBridge(address),
      networkId: Buffer.from(this.networkId, 'hex'),
      passAll: true,
      timers: { setTimeout: (...a) => this.homey.setTimeout(...a), clearTimeout: (t) => this.homey.clearTimeout(t) },
      keptConnectMs: this.keptConnectMs,
      now: () => this.now(),
      createSession: (write) => {
        const session = new MeshSession({
          netKey: this.network.netKey,
          appKey: this.appKey,
          address: this.address,
          ivIndex: this.storedIvIndex(),
          seqStore: this.seqStore,
          write,
          timers: { setTimeout: (...a) => this.homey.setTimeout(...a), clearTimeout: (t) => this.homey.clearTimeout(t) },
        });
        // The link the session is on, for the log of each command.
        session.linkNumber = bridge.linkNumber;
        this.incoming = new IncomingCounts(this.address);
        this.otherSeen = new Set();
        // What comes in, line by line, only with "Detailed logging"; the
        // counts are in the summaries either way.
        const count = (dst, what) => {
          const line = this.incoming.add(dst, what);
          if (line && this.detailed()) this.log(line);
        };
        session.on('log', (line) => this.log(line));
        session.on('detail', (line) => {
          if (this.detailed()) this.log(line);
        });
        // From a 3.0 switch: a line each, whatever it is (switch-log.js).
        session.on('message', ({
          src, dst, opcode, parameters, seqAuth,
        }) => {
          count(dst, { kind: 'access', opcode });
          this.switchLog.note(src, dst, {
            kind: 'access', opcode, parameters, seqAuth,
          });
        });
        session.on('control', ({
          src, dst, opcode, parameters, raw, length,
        }) => {
          count(dst, { kind: 'control', opcode });
          this.switchLog.note(src, dst, {
            kind: 'control', opcode, parameters, raw, length,
          });
        });
        session.on('ignored', ({
          src, dst, reason, length, segmented, seqAuth, done,
        }) => {
          this.counts.unreadable += 1;
          count(dst, { kind: 'unreadable' });
          this.switchLog.note(src, dst, {
            kind: 'unreadable', reason, length, segmented, seqAuth, done,
          });
        });
        // A part of a longer message: a switch's is kept, and is a line of
        // its own if the message never gets whole.
        session.on('incomplete', ({
          src, dst, length, seqAuth,
        }) => this.switchLog.note(src, dst, { kind: 'incomplete', length, seqAuth }));
        session.on('beacon', ({ ivIndex }) => {
          if (this.settings.get(`sg3Iv:${this.networkId}`) !== ivIndex) this.settings.set(`sg3Iv:${this.networkId}`, ivIndex);
        });
        this.client = new SgClient(session, { ids: this.ids });
        this.client.on('status', (status) => this.onStatus(status));
        this.client.on('thermostat', (status) => this.onThermostat(status));
        this.client.on('thermostatAck', (ack) => {
          if (this.detailed()) {
            this.log(`thermostat ${hex(ack.node)} acknowledged kind 0x${ack.kind.toString(16)} TID ${ack.tid} SEQ ${ack.seq} `
              + `to ${hex(ack.address)}${ack.address === this.address ? ' (Homey)' : ''}: ${ack.values.join(' ')}`);
          }
        });
        this.client.on('other', (other) => this.onOther(other));
        return session;
      },
    });
    bridge.on('log', (line) => this.log(line));
    bridge.on('written', () => {
      this.writeFails = 0;
    });
    // The advertisement from find or the kept one a link is opened with; one
    // from a scan has its line from the scan already (discover).
    bridge.on('advertisement', (advertisement, source) => {
      if (source !== 'scan') this.logMakers([advertisement], source);
      if (source !== 'scan') this.noteAdverts([advertisement], source);
    });
    bridge.on('connected', ({ proxy, uuid, rssi }) => {
      this.connectedVia = proxy;
      this.reconnectAttempt = 0;
      this.counts.links += 1;
      if (uuid && this.settings.get(`sg3Proxy:${this.networkId}`) !== uuid) this.settings.set(`sg3Proxy:${this.networkId}`, uuid);
      this.proxyNode = { address: proxy, rssi };
      this.emit('proxy', this.proxyNode);
      this.emit('connection', true);
      this.sendWaiting();
      // Held, the dimmers are asked at once; not held, a command's link only
      // sends (the status round and a dimmer's "on" ask for themselves).
      if (this.holding()) this.askStatus();
    });
    bridge.on('disconnected', (reason, { link, upMs }) => {
      this.connectedVia = null;
      // A write that failed (lib/sg3/bridge.js, timedWrite) counts as a drop:
      // held, a new link comes as after a hang-up, later for each such link
      // in a row (WRITE_FAIL_DELAYS_MS).
      const writeFailed = reason.startsWith('write failed');
      const dropped = reason === 'remote hang-up' || reason.startsWith('proxy protocol') || writeFailed;
      let delay = DROP_RETRY_MS;
      if (writeFailed) {
        delay = WRITE_FAIL_DELAYS_MS[Math.min(this.writeFails, WRITE_FAIL_DELAYS_MS.length - 1)];
        this.writeFails += 1;
      }
      if (dropped) this.counts.drops += 1;
      this.log(`link #${link} ${dropped ? 'dropped' : 'closed'} after ${seconds(upMs)}: ${reason}; `
        + `${this.incoming ? this.incoming.summary() : 'in 0'}`);
      // A switch's message in parts cannot get whole on another link.
      this.switchLog.flush({ all: true });
      this.emit('connection', false);
      if (dropped && this.holding() && this.deviceCount() > 0) this.connectSoon(delay);
    });
    return bridge;
  }

  // The scan for proxy nodes, through the app's queue of scans when there is
  // one (app.js, bleDiscover), so it never runs while the CSRmesh bridge
  // scans. Each node found gets its manufacturer data line once per app
  // start (logMakers).
  discover(...args) {
    const app = this.homey.app;
    const queued = app && typeof app.bleDiscover === 'function';
    const scan = queued ? app.bleDiscover(...args) : this.homey.ble.discover(...args);
    return Promise.resolve(scan).then((advertisements) => {
      this.logMakers(advertisements);
      // Through the app's queue, the app hands every scan to noteAdverts.
      if (!queued) this.noteAdverts(advertisements);
      return advertisements;
    });
  }

  // The nodes of this network in advertisements Homey saw (any scan of this
  // app, app.js bleDiscover; or the one a link is set up from): 'advert' {
  // address, type, rssi, source } for each with its address and a type known
  // here (lib/sg3/advert.js), for "Signal to Homey" of HeatReg Smart 3.0
  // (lib/SG3ThermostatDevice.js). Nothing here may fail a scan or a link.
  noteAdverts(advertisements, source = 'scan') {
    try {
      if (!this.networkId) return;
      for (const advertisement of Array.isArray(advertisements) ? advertisements : []) {
        const node = sg3NodeFromAdvert(advertisement, this.networkId);
        if (!node || node.type === null || typeof advertisement.rssi !== 'number') continue;
        this.emit('advert', {
          address: node.address, type: node.type, rssi: advertisement.rssi, source,
        });
      }
    } catch (err) {
      this.log(`${source}: advertisements not read for the signal (${err.name || 'error'})`);
    }
  }

  // One makerLine for each node not seen since this app start, in a scan or
  // from find or the kept advertisement (source). Only a log line: nothing
  // here may fail the scan or the link.
  logMakers(advertisements, source = 'scan') {
    try {
      const list = Array.isArray(advertisements) ? advertisements : [];
      const ours = new Set(this.networkId ? proxyCandidates(list, Buffer.from(this.networkId, 'hex')) : []);
      const addresses = this.deviceAddresses();
      for (const advertisement of list) {
        if (!advertisement || !advertisement.uuid || this.makersLogged.has(advertisement.uuid)) continue;
        this.makersLogged.add(advertisement.uuid);
        this.log(makerLine(advertisement, addresses, ours.has(advertisement), source));
      }
    } catch (err) {
      this.log(`${source}: manufacturer data not read (${err.name || 'error'})`);
    }
  }

  // kept: a new link may be opened on the kept advertisement (a command, or
  // a dimmer asking its status); without, it is opened with find or a scan.
  async session({ kept = false } = {}) {
    if (!this.network) throw new Error('SG Smart 3.0 is not set up');
    if (this.stopped) throw new Error('SG Smart 3.0 has stopped');
    if (!this.bridge) this.bridge = this.createBridge();
    const session = await this.bridge.ensureConnected({ kept });
    this.touch();
    return session;
  }

  // Held, the link stays; not held, it is let go LINGER_MS after the last
  // use.
  touch() {
    if (this.idleTimer) this.homey.clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (!this.holding()) this.idleTimer = this.homey.setTimeout(() => this.disconnect('idle'), this.lingerMs);
  }

  // A new link after delay, or after a failed connect slower each time
  // (RECONNECT_DELAYS_MS, from 15 s). It tries again while the link is held
  // or a command waits for it.
  connectSoon(delay) {
    if (this.stopped || this.reconnectTimer) return;
    let wait = delay;
    if (wait === undefined) {
      wait = RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
      this.reconnectAttempt += 1;
    }
    if (wait > 0) this.log(`new link in ${Math.round(wait / 1000)} s`);
    this.reconnectTimer = this.homey.setTimeout(() => {
      this.reconnectTimer = null;
      this.session().catch((err) => {
        this.log(`connect failed: ${err.message}`);
        // A waiting command has its own tries (retryForWaiting).
        if (this.holding() && this.deviceCount() > 0) this.connectSoon();
      });
    }, wait);
  }

  // As the app says now (held, not held, no 3.0 device): called at start,
  // when "Keep SG Smart 3.0 connected" or the 3.0 devices change, and after
  // a pairing pause. The log says the mode when it changes.
  applyMode() {
    if (this.stopped || !this.network) return;
    const { why } = this.held();
    const devices = this.deviceCount();
    const mode = devices === 0 ? 'no 3.0 device in Homey: no link'
      : this.pauses > 0 ? 'let go while a pairing searches'
        : this.holding() ? `held (${why})`
          : `let go ${Math.round(this.lingerMs / 1000)} s after the last command, status every ${Math.round(this.pollMs / 60000)} min (${why})`;
    if (mode !== this.modeSaid) {
      this.modeSaid = mode;
      this.log(`link: ${mode}`);
    }
    if (devices === 0) {
      this.stopPoll();
      this.disconnect('no 3.0 device in Homey').catch(() => {});
      return;
    }
    if (this.holding()) {
      this.stopPoll();
      if (this.idleTimer) this.homey.clearTimeout(this.idleTimer);
      this.idleTimer = null;
      if (!this.bridge || !this.bridge.link) this.connectSoon(0);
      return;
    }
    if (this.reconnectTimer && this.waiting.size === 0) {
      this.homey.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pauses === 0) this.startPoll();
    if (this.bridge && this.bridge.link) {
      if (this.pauses > 0) this.disconnect('pairing scan').catch(() => {});
      else if (!this.idleTimer) this.touch();
    }
  }

  startPoll() {
    if (this.pollTimer) return;
    this.pollTimer = this.homey.setInterval(() => this.pollStatus(), this.pollMs);
    if (this.firstPollDone) return;
    this.firstPollDone = true;
    this.firstPollTimer = this.homey.setTimeout(() => {
      this.firstPollTimer = null;
      this.log(`first status round, ${Math.round(this.firstPollMs / 1000)} s after start`);
      this.pollStatus().catch((err) => this.log(`first status round: ${err.message}`));
    }, this.firstPollMs);
  }

  stopPoll() {
    if (this.pollTimer) this.homey.clearInterval(this.pollTimer);
    this.pollTimer = null;
    if (this.firstPollTimer) this.homey.clearTimeout(this.firstPollTimer);
    this.firstPollTimer = null;
    if (this.pollRetryTimer) this.homey.clearTimeout(this.pollRetryTimer);
    this.pollRetryTimer = null;
  }

  // Not held: each 3.0 device's status, on a link opened for it and let go
  // after the answers, unless a command came meanwhile (it lingers then). A
  // link that is up anyway is used, and not let go here. again: this is the
  // one more round after a failed one, and none comes after it.
  async pollStatus({ again = false } = {}) {
    if (this.stopped || this.pauses > 0 || this.holding() || this.deviceCount() === 0) return;
    const already = Boolean(this.bridge && this.bridge.link);
    const started = this.now();
    try {
      await this.session();
    } catch (err) {
      this.log(`status round${again ? ' again' : ''}: ${err.message}`);
      if (!again && !this.stopped) this.pollAgain();
      return;
    }
    await this.askStatus();
    const commanded = [...this.commandAt.values()].some((at) => at >= started);
    if (!already && !commanded && !this.holding()) await this.disconnect('status read');
  }

  // One more round POLL_RETRY_MS after a round that got no link. Not when a
  // link came up meanwhile (a command opened one, so the link works and the
  // next round asks), nor while held, paused or stopping (stopPoll clears
  // it). The regular rounds keep their own times.
  pollAgain() {
    if (this.pollRetryTimer) return;
    const links = this.counts.links;
    this.pollRetryTimer = this.homey.setTimeout(() => {
      this.pollRetryTimer = null;
      if (this.stopped || this.pauses > 0 || this.holding() || this.deviceCount() === 0) return;
      if (this.counts.links !== links) {
        this.log('status round again skipped: a link came up meanwhile');
        return;
      }
      this.log(`status round again, ${Math.round(this.pollRetryMs / 1000)} s after the one that failed`);
      this.pollStatus({ again: true }).catch((err) => this.log(`status round again: ${err.message}`));
    }, this.pollRetryMs);
  }

  // A pairing search is about to scan (lib/csrPairing.js, through app.js):
  // a held link is let go until the returned end(why) is called, or
  // PAIRING_PAUSE_MAX_MS has passed. Pauses that overlap end with the last.
  async pauseForScan(label = 'pairing scan') {
    this.pauses += 1;
    let ended = false;
    let limit = null;
    const end = (why = 'pairing done') => {
      if (ended) return;
      ended = true;
      if (limit) this.homey.clearTimeout(limit);
      this.pauses = Math.max(0, this.pauses - 1);
      if (this.pauses === 0) {
        this.log(`${label} pause over (${why})`);
        this.applyMode();
      }
    };
    limit = this.homey.setTimeout(() => end(`limit of ${PAIRING_PAUSE_MAX_MS / 1000} s`), PAIRING_PAUSE_MAX_MS);
    const up = Boolean(this.bridge && (this.bridge.link || this.bridge.opening));
    if (this.reconnectTimer) {
      this.homey.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (up) await this.disconnect(label);
    this.log(`${label} pause: ${up ? 'link let go' : 'no link up'}`);
    return end;
  }

  async disconnect(reason) {
    if (this.idleTimer) this.homey.clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.bridge) await this.bridge.disconnect(reason);
  }

  // Called when a 3.0 device starts (lib/SG3Device.js) and by app.js.
  start() {
    this.stopped = false;
    this.applyMode();
  }

  async stop() {
    this.stopped = true;
    this.stopSummary();
    this.stopPoll();
    for (const timer of this.blockedAsk.values()) this.homey.clearTimeout(timer);
    this.blockedAsk.clear();
    if (this.reconnectTimer) this.homey.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.waitRetryTimer) this.homey.clearTimeout(this.waitRetryTimer);
    this.waitRetryTimer = null;
    for (const waiter of this.waiting.values()) waiter.done(new Error('app stopping'));
    await this.disconnect('app stopping');
  }

  // ------------------------------------------------------------ commands

  // Where a command to node goes: the node itself, or 0xFFFF (sendTo).
  target(node) {
    return this.sendTo === 'node' ? node : ALL_NODES;
  }

  // The log says what was written on which link, and when the ack came or
  // why it did not: "0x66bb level 25 to 0x66bb on link #2: 2 segment(s), 4
  // write(s) in 0.1 s after 0.0 s in the queue, acked yes after 0.3 s". The
  // count comes from the session, so it holds also when the link goes while
  // the command is under way.
  async setLevel(node, level) {
    const asked = Date.now();
    let session;
    try {
      session = await this.session({ kept: true });
    } catch (err) {
      if (this.stopped || !/no proxy node/.test(err.message)) throw err;
      session = await this.waitForLink(node, `level ${level}`, err);
      if (session === null) return { superseded: true };
    }
    const client = this.client;
    const started = Date.now();
    const waited = started - asked > 1000 ? `, ${seconds(started - asked)} after it was asked for` : '';
    this.commandAt.set(node, this.now());
    const result = await client.setLevel(node, level, { dst: this.target(node) });
    this.counts.commands += 1;
    if (result.acked) this.counts.acked += 1;
    const acked = result.acked === undefined ? 'not asked' : result.acked ? 'yes' : `no (${result.ackMissing})`;
    this.log(`${hex(node)} level ${level} to ${hex(this.target(node))} on link #${session.linkNumber}: ${result.segments} segment(s), `
      + `${result.writes} write(s) in ${seconds(result.writeMs)} after ${seconds(result.queuedMs)} in the queue, `
      + `acked ${acked} after ${seconds(Date.now() - started)}${waited}`);
    return result;
  }

  // A HeatReg Smart 3.0 command, { power: true or false }, { setPoint:
  // degrees } or { preset: 'eco', 'comfort' or 'min' }, as a dimmer's level
  // (setLevel): on the same link, waiting for
  // one as a level does (a newer command of the same kind to the thermostat
  // takes its place), and to the same address; but always in segments, so
  // the node acknowledges them, and then the thermostat's own
  // acknowledgement, up to 3 s (lib/sg3/client.js, setThermostat), which for
  // a preset may refuse it. Sent once: never again here, with or without an
  // acknowledgement. The log says both:
  // "0x5a01 thermostat set point 21.5 to 0x5a01 on link #1: 2 segment(s), 4
  // write(s) in 0.1 s after 0.0 s in the queue, acked yes after 0.3 s;
  // acknowledged by the thermostat after 0.4 s".
  async setThermostat(node, command) {
    let kind = KIND_THERMOSTAT_SET_POINT;
    let value = command.setPoint;
    let what = `thermostat set point ${Number(command.setPoint).toFixed(1)}`;
    let key = 'setPoint';
    if (command.power !== undefined) {
      [kind, value, what, key] = [KIND_THERMOSTAT_POWER, command.power, `thermostat ${command.power ? 'on' : 'off'}`, 'power'];
    } else if (command.preset !== undefined) {
      [kind, value, what, key] = [KIND_THERMOSTAT_PRESET, command.preset, `thermostat preset ${command.preset}`, 'preset'];
    }
    const asked = Date.now();
    let session;
    try {
      session = await this.session({ kept: true });
    } catch (err) {
      if (this.stopped || !/no proxy node/.test(err.message)) throw err;
      session = await this.waitForLink(node, what, err, `${node}:${key}`);
      if (session === null) return { superseded: true };
    }
    const { client } = this;
    const started = Date.now();
    const waited = started - asked > 1000 ? `, ${seconds(started - asked)} after it was asked for` : '';
    const result = await client.setThermostat(node, kind, value, { dst: this.target(node), ackMs: this.thermostatAckMs });
    this.counts.commands += 1;
    if (result.acked) this.counts.acked += 1;
    let acked = result.acked ? 'yes' : `no (${result.ackMissing})`;
    if (result.acked === undefined) acked = 'not asked';
    let own = `no acknowledgement from the thermostat within ${seconds(this.thermostatAckMs)}, not sent again`;
    if (result.ack) {
      own = result.ack.refused ? `refused by the thermostat after ${seconds(result.ack.ms)}, not sent again`
        : `acknowledged by the thermostat after ${seconds(result.ack.ms)}`;
    }
    this.log(`${hex(node)} ${what} to ${hex(this.target(node))} on link #${session.linkNumber}: ${result.segments} segment(s), `
      + `${result.writes} write(s) in ${seconds(result.writeMs)} after ${seconds(result.queuedMs)} in the queue, `
      + `acked ${acked} after ${seconds(Date.now() - started)}${waited}; ${own}`);
    return result;
  }

  // A command that found no proxy node: it waits for a link, up to
  // COMMAND_WAIT_MS, and a new link is tried meanwhile. A newer command with
  // the same key (the node; for a thermostat the node and the kind) takes
  // its place (the older resolves with null and is not sent). what says what
  // it is in the log ("level 25"). Resolves with the session.
  waitForLink(node, what, err, key = node) {
    const older = this.waiting.get(key);
    if (older) older.done(null);
    this.log(`${hex(node)} ${what} waits up to ${Math.round(this.commandWaitMs / 1000)} s for a link: ${err.message}`);
    return new Promise((resolve, reject) => {
      const waiter = {
        done: (value) => {
          this.homey.clearTimeout(waiter.timer);
          if (this.waiting.get(key) === waiter) this.waiting.delete(key);
          if (value instanceof Error) reject(value);
          else resolve(value);
        },
      };
      waiter.timer = this.homey.setTimeout(() => {
        this.log(`${hex(node)} ${what}: no link within ${Math.round(this.commandWaitMs / 1000)} s, not sent`);
        waiter.done(new Error(`no link within ${Math.round(this.commandWaitMs / 1000)} s`));
      }, this.commandWaitMs);
      this.waiting.set(key, waiter);
      this.retryForWaiting();
    });
  }

  // A new link COMMAND_RETRY_MS after each try that failed, while a command
  // waits for one (waitForLink); none once nothing waits, the app stops or no
  // 3.0 device is left.
  retryForWaiting() {
    if (this.stopped || this.waitRetryTimer) return;
    this.log(`new link for a waiting command in ${(this.commandRetryMs / 1000).toFixed(1)} s`);
    this.waitRetryTimer = this.homey.setTimeout(() => {
      this.waitRetryTimer = null;
      if (this.stopped || this.waiting.size === 0 || this.deviceCount() === 0) return;
      this.session().catch((err) => {
        this.log(`link for a waiting command: ${err.message}`);
        if (this.waiting.size > 0) this.retryForWaiting();
      });
    }, this.commandRetryMs);
  }

  // The link came: the waiting commands go out on it.
  sendWaiting() {
    const session = this.bridge && this.bridge.session;
    if (!session) return;
    for (const waiter of [...this.waiting.values()]) waiter.done(session);
  }

  // Each 3.0 device in Homey asked for its status, one after the other, when
  // a link comes up. A node that does not answer is logged, and the rest are
  // still asked.
  async askStatus() {
    for (const node of this.deviceAddresses()) {
      if (this.stopped || !this.bridge || !this.bridge.link) return;
      await this.getStatus(node).catch(() => {});
    }
  }

  // quiet: the answer goes to the asker alone, not to the device as a
  // status (a dimmer's question before "on", lib/SG3Device.js).
  async getStatus(node, { quiet = false } = {}) {
    await this.session({ kept: true });
    const started = Date.now();
    try {
      const status = await this.client.getStatus(node, { dst: this.target(node), quiet });
      this.log(`${hex(node)} status: ${status.on ? 'on' : 'off'} ${status.level} after ${seconds(Date.now() - started)}`);
      return status;
    } catch (err) {
      this.log(`${hex(node)} status: ${err.message}`);
      throw err;
    }
  }

  // A status from a dimmer in Homey is logged when the node sent it by
  // itself (a wheel or the wall switch); replies are logged by getStatus.
  // Statuses from other nodes are only counted. Within STATUS_BLOCK_MS of a
  // command to the node, a status is counted and not passed on.
  onStatus(status) {
    const commandAt = this.commandAt.get(status.node);
    if (commandAt !== undefined && this.now() - commandAt < STATUS_BLOCK_MS) {
      this.counts.blocked += 1;
      if (this.detailed()) this.log(`status ${hex(status.node)} held back (within the block): ${status.on ? 'on' : 'off'} ${status.level}`);
      if (this.deviceAddresses().includes(status.node)) this.askWhenUnblocked(status.node, commandAt);
      return;
    }
    if (this.deviceAddresses().includes(status.node)) {
      this.counts.statuses += 1;
      if (status.kind === 0x03) this.log(`status ${hex(status.node)} (by itself): ${status.on ? 'on' : 'off'} ${status.level}`);
    } else {
      this.counts.otherStatuses += 1;
    }
    this.emit('status', status);
  }

  // A HeatReg Smart 3.0's status, sent by itself (lib/sg3/client.js,
  // 'thermostat'): counted, passed on to the thermostats in Homey
  // (lib/SG3ThermostatDevice.js, which logs what changes), and with
  // "Detailed logging" a line. Never answered: nothing is sent to it.
  onThermostat(status) {
    this.counts.thermostats += 1;
    if (this.detailed()) {
      const degrees = (value) => (value === null ? '-' : value.toFixed(1));
      this.log(`thermostat ${hex(status.node)}: room ${degrees(status.room)}, floor ${degrees(status.floor)}, `
        + `set point ${degrees(status.setPoint)}, sensor ${status.sensor || '-'}, ${status.heating ? 'heating' : 'not heating'}, ${status.on ? 'on' : 'off'}, `
        + `lock ${status.lock ? 'on' : 'off'}`);
    }
    this.emit('thermostat', status);
  }

  // An SG message that is not a dimmer's status (another kind, or one that
  // does not parse): a line with its kind, the number of bytes after the
  // opcode, the sender and where it went, never its content. With "Detailed
  // logging" every one; without, the first of each sender and kind on a link,
  // OTHER_LINES at most. Counted either way, in the summary. Nothing else is
  // done with it.
  onOther({
    node, dst, kind, length,
  }) {
    this.counts.other += 1;
    // A 3.0 switch's has its own line, with the content (switch-log.js).
    if (this.switchLog.sentBySwitch(node)) return;
    const key = `${node}:${kind}`;
    const first = !this.otherSeen.has(key);
    if (first) this.otherSeen.add(key);
    if (!this.detailed() && (!first || this.otherSeen.size > OTHER_LINES)) return;
    const kindText = kind === null ? 'none' : `0x${kind.toString(16).padStart(2, '0')}`;
    const inHomey = this.deviceAddresses().includes(node) ? ' (in Homey)' : '';
    this.log(`in: SG kind ${kindText}, ${length} byte(s), from ${hex(node)}${inHomey} to ${hex(dst)}`);
  }

  // A status from node was held back by the block after a command at
  // commandAt: on a held link the node is asked once when the block ends
  // (none is opened for it). A newer command moves the block, and the
  // question with it. The dimmer sends a status within the block after
  // nearly every command (seen 2026-11-05), so on a held link this is one
  // status request about 4 s after most commands.
  askWhenUnblocked(node, commandAt) {
    if (this.blockedAsk.has(node)) this.homey.clearTimeout(this.blockedAsk.get(node));
    const wait = Math.max(0, commandAt + STATUS_BLOCK_MS - this.now());
    this.blockedAsk.set(node, this.homey.setTimeout(() => {
      this.blockedAsk.delete(node);
      if (this.stopped || !this.bridge || !this.bridge.link || !this.holding()) return;
      if (this.commandAt.get(node) !== commandAt) return;
      this.log(`${hex(node)}: a status came within the block, asking once`);
      this.getStatus(node).catch(() => {});
    }, wait));
  }

  // For the summary, once a switch has sent: how many messages from
  // switches since the app started, and how many of them had no line.
  switchSummary() {
    this.switchLog.flush();
    const { messages, notLogged } = this.switchLog.counts();
    return messages ? `, from switches ${messages} (${notLogged} without a line)` : '';
  }

  startSummary() {
    if (this.summaryTimer || !this.network) return;
    this.summaryTimer = this.homey.setInterval(() => this.logSummary(), this.summaryMs);
  }

  stopSummary() {
    if (this.summaryTimer) this.homey.clearInterval(this.summaryTimer);
    this.summaryTimer = null;
  }

  // Every 10 minutes while there are 3.0 dimmers or a link, like the first
  // generation's keep-alive line, so a report always holds the counts.
  logSummary() {
    const link = this.bridge && this.bridge.link;
    if (!link && this.deviceCount() === 0) return;
    const c = this.counts;
    const state = link ? `link #${link.number} up ${Math.round((Date.now() - link.upSince) / 1000)} s, `
      + `${this.incoming ? this.incoming.summary() : 'in 0'}` : 'no link';
    this.log(`${state}; since start: commands ${c.commands} (acked ${c.acked}), status ${c.statuses} `
      + `(other nodes ${c.otherStatuses}, held back ${c.blocked}), thermostat ${c.thermostats}, other SG ${c.other}, drops ${c.drops}, `
      + `links ${c.links}, unreadable ${c.unreadable}${this.switchSummary()}`);
  }
}

module.exports = {
  HOMEY_FIRST,
  HOMEY_LAST,
  FIRST_POLL_MS,
  MAKER_COMPANY,
  OTHER_LINES,
  POLL_RETRY_MS,
  STATUS_BLOCK_MS,
  Sg3Controller,
  makerLine,
};
