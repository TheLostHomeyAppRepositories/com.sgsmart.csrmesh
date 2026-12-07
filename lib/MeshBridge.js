'use strict';

const {
  decryptPayload, makePacket, NODE_NAME, verifyPacket,
} = require('./csrmesh');
const {
  ADDR_DEVICES, MCP_DATA_BLOCK, OP_DATA_HEARTBEAT, addrBytes, parseGen1Status,
} = require('./sgProtocol');
const { canBeBridge, isCsrmeshAdvertisement } = require('./sgProducts');
// A peripheral without a name is named in the log by the last four
// characters of its id only.
const { lastFour } = require('./lastFour');

// This app's own address in the mesh: a frame from it is our own coming back.
const OWN_ADDRESS = 0x8000;

const SERVICE_UUID = '0000fef100001000800000805f9b34fb';
const CHAR_8003 = 'c4edc0009daf11e3800300025b000b00';
const CHAR_8004 = 'c4edc0009daf11e3800400025b000b00';
// Read on a link through a later node only (_startParamReads), every
// PARAM_READ_MS ± PARAM_READ_JITTER_MS from when the link is ready for as
// long as it is up: reading it often from early in the link is assumed to
// keep a later node hearing the mesh, and a read is assumed to send nothing
// into the mesh (assumed, not tried). Not asked for on a first generation
// link.
const CHAR_8005 = 'c4edc0009daf11e3800500025b000b00';
const PARAM_READ_MS = 600;
const PARAM_READ_JITTER_MS = 100;
// A read not done in this long, or this many failed in a row, and the link
// is taken as dead and let go.
const PARAM_READ_TIMEOUT_MS = 3000;
const PARAM_READ_FAILS_DEAD = 2;

const CONNECT_WINDOW_MS = 20000;
const CONNECT_TIMEOUT_MS = 12000; // hard cap on a single adv.connect() so a hung connect can't wedge recovery
// The same cap on getService, discoverCharacteristics and each notification
// subscription, for every generation (_gattStep): one that has not answered
// by then lets the link go, and its late answer is not used. Homey has been
// seen to take 6-8 s for getService on a sound link.
const GATT_TIMEOUT_MS = 12000;
// Right after a dimmer hung up, Homey 13.5.2 took 16 s for one connect and gave
// up on another after 30 s, while one made half a minute later took 2-5 s. In
// the first minute after a hang-up a connect may take this long.
const CONNECT_AFTER_HANGUP_TIMEOUT_MS = 20000;
// The first connect in a command through a later node (_isLaterNode) may
// take this long; the rest have the limits above. A later node has been seen
// to take from a few seconds to over 30 s to connect, varying over time and
// from node to node. On the usual path (the cached advertisement, or the one
// find() gave) it starts its round, and one that runs past CONNECT_WINDOW_MS
// is the only connect in it: with MAX_READY_AGE_MS, 30 + 14 = 44 s. A round
// can be longer when it starts with a long scan, or runs for the held link;
// then FF10 in pairing may be marked late (lib/csrPairing.js), while
// SEARCH_LIMIT_MS holds. test/csr.test.js checks the usual path.
const LATER_FIRST_CONNECT_TIMEOUT_MS = 30000;
const AFTER_HANGUP_WINDOW_MS = 60000;
const RETRY_DELAY_MS = 1200;
const POST_CONNECT_DELAY_MS = 250;
// Keep a successfully prepared GATT link alive very briefly after the desired
// queue drains. Homey capability updates often arrive a few hundred ms apart;
// this lets them share the same SG connection without a full disconnect/reconnect.
// This is NOT a heartbeat or persistent BLE connection.
const TX_IDLE_LINGER_MS = 400;
const LOW_HIGH_GAP_MS = 25;
// How CSRmesh writes a packet over GATT: one this long or shorter to 8004
// alone; a longer one, its first this many bytes to 8003 and the rest to
// 8004, which ends it. A short packet written to 8003 alone never got through
// (FF10, FF04 and the group get are 20 bytes; A0 and the heartbeat are 27).
const GATT_PART_MAX = 20;
// SG Gen1 often drops the GATT link around 9.5–10 s after connect.
// Never START another packet once the current link is this old.
const MAX_TX_CONN_AGE_MS = 7000;
// A link through a later node (_viaLater) is assumed not to be hung up by
// the node on its own, so a packet may start on it until MAX_READY_AGE_MS
// from the connect, the first one and every one after it (_txAgeLimit;
// assumed, not tried). A first generation link keeps MAX_TX_CONN_AGE_MS.
// A link without the heartbeat (see _canHoldLink) that still listens is kept
// for that listening at most this long from the connect, when a packet waits
// (Guard 1). Through one bridge without the heartbeat, nothing more came in
// from other devices after about 8 and 10 s on its two links. This limit and
// MAX_TX_CONN_AGE_MS fit what was seen there; they are no guarantee for
// another bridge or another link (assumed).
const MAX_LISTEN_CONN_AGE_MS = 8000;
// At most this many links let go for their age (Guards 1 and 2, the write
// lane) in ROLL_WINDOW_MS. When that is reached, the status reads wait
// (rollPauseMs, lib/CsrNetwork.js _paced) until the oldest of them is
// ROLL_WINDOW_MS old; a command never waits for it, but its rolls count.
// Frequent new links have been hard on Homey's Bluetooth before (assumed
// to matter here too).
const MAX_AGE_ROLLS_PER_MIN = 6;
const ROLL_WINDOW_MS = 60 * 1000;
// A connection that only becomes GATT-ready this late is already in the danger
// zone. Never start user payload on it; recycle it before writing byte one.
const MAX_READY_AGE_MS = 14000; // this radio's getService legitimately takes 6-8s; don't reject slow-but-successful links
const GLOBAL_RECOVERY_COOLDOWN_MS = 5000;
// Without a held link, status polling is how Homey learns about changes made
// at the wall switch. The poll subscribes to 8003/8004, and so does a link
// for a request that wants an answer (listenMs); a link for commands does
// not. Each poll is a short connect/listen/disconnect cycle, but one in flight
// delays a concurrent command, and the mesh notifications it takes in
// measurably slow GATT discovery (median 1432ms quiet vs 1921ms under load).
// Five minutes keeps the tiles converging without crowding interactive use.
const STATUS_POLL_MS = 300000;
// How long each link that listens is checked for a wrong network password,
// and how many such links, and failed frames in all, it takes before the
// dimmers show a warning (see _startKeyCheck).
const KEY_CHECK_MS = 30000;
const KEY_CHECK_LINKS = 2;
const KEY_CHECK_FAILURES = 3;
// One recovery round for the whole desired-TX queue. If it fails, retain only
// the latest desired values and leave BLE alone for 5 seconds before the
// worker tries again. Do not let each queued device start its own recovery.
const RECOVERY_DISCOVER_ATTEMPTS = 1;
// After this many failed connects in a row to the preferred node, a TX
// recovery stops asking find() for it, as Homey gives the node's known
// advertisement also when the node does not take a connection, and tries the
// nodes a scan finds (_candidates), that node last, in the same round. The
// node that connects becomes the preferred one. The same for every
// generation. The held link keeps its own rule: a scan after three failed
// attempts (_heldTick).
const PREFERRED_FAILS_BEFORE_OTHERS = 2;
// Links to the preferred node let go in a row as ready too late (Guard 2 and
// the recovery's own check) count the same way: a link to a sound bridge is
// now and then that slow, so one does not move the bridge, and this many do.
// A link to it in time starts the count again. The stored bridge is not
// changed by it (_storeBridge).
const PREFERRED_LATE_BEFORE_OTHERS = 2;
// The stored bridge (the setting bridgeUuid, kept across restarts) is
// replaced only once it has been out of reach this many times over at least
// this long. Until then another node carries the commands as before
// (_preferredUuid, in memory), but the stored bridge stays.
const BRIDGE_GONE_TIMES = 3;
const BRIDGE_GONE_MS = 60000;
// While Homey is connected to a node, a scan may give it without its name
// (seen), and a node of a later generation not seen with its name since the
// start is then not taken as a bridge (_bridgeNodes). Right after a link
// ended, the node may be missing from a scan for about 30 s (assumed, not
// measured). A scan without a node while a link to it is up, or less than
// this long after one ended, says nothing about it: it is not counted as out
// of reach and changes no bridge (this long assumed).
const LINK_HIDES_MS = 60000;
// A BleAdvertisement is a snapshot from one scan, but connect() only hands its
// uuid to Homey: on Homey Pro (2026), 13.5.1, advertisements up to 226 s old
// connected every time. Keep them a little longer than the 5-minute status
// poll that refreshes them, so a command never has to wait for a find() scan
// (about 10 s).
const ADV_CACHE_TTL_MS = 360000;
// While the best node still answers, a node this much weaker is not worth a
// try: right after the strong node hung up, a weak one connected slowly or
// not at all, with the radio tied up for 12 s.
const WEAK_FALLBACK_DB = 10;
// A node that answered the connect but then dropped the link gets one more try
// after this pause, before any other node.
const RETRY_STRONG_AFTER_MS = 5000;
// A command that cannot be written is tried again on a new link until it is
// delivered, a newer value replaces it, or this much time has passed.
const TX_GIVE_UP_MS = 30000;
// A packet whose link went before its first byte goes on a new link without
// counting it as a try, at most this many times (_sendNow); after that it
// counts.
const UNCOUNTED_RELINKS = 2;
// A dimmer hangs up about ten seconds after the start of the last heartbeat; a
// command does not count. This app sends one every three seconds, counted
// from the previous one and never skipped; one may wait for the command being
// written, which has taken up to 5 s.
const HEARTBEAT_MS = 3000;
// A link can die without a disconnect from Homey; then only a write fails.
// This many heartbeats failed in a row on one link, and it is taken as dead
// and let go, so the usual reconnect takes over (the held tick, or the next
// command).
const HEARTBEAT_FAILS_DEAD = 2;
// Signal strength (RSSI) comes only from scans the app makes anyway, never a
// scan for signal alone: with "Keep dimmers connected" from the hourly scan,
// which also sees the linked bridge; without it, from a fresh find() or
// discover() before a connect. Not from cached advertisements, whose RSSI can
// be hours old. updateRssi() is not used: Homey 13.5.2 answers it with
// "Invalid Event: updateRssi".
// Without "Keep dimmers connected": after a command the link is held this long,
// so the next command skips the connect that otherwise costs seconds.
const KEEP_ALIVE_MS = 60000;
// With "Keep dimmers connected": the link to the bridge is held all the time,
// with notifications on, so status from the wall switch arrives at once and
// no status poll is needed.
const HELD_LINK_RETRY_MS = [1000, 5000, 10000, 30000];
// setTimeout-safe stand-in for "for as long as the link is wanted".
const HELD_LINK_MS = 3600000;
// One scan an hour while the link is held keeps the choice of bridge and the
// cached advertisements fresh. A scan does not break the held link.
const HELD_LINK_RESCAN_MS = 3600000;
const HELD_LINK_SUMMARY_MS = 60000;
// "Keep SG LEDDim Gen2 to 4 connected (test)" (holdLaterBridge): the link
// to the strongest later node is held, in a home without first generation
// dimmers. 8005 is read while it is up (_startParamReads), in place of the
// heartbeat. Assumed to keep the node hearing the mesh: not tried with a
// device.
const LATER_SWITCH = 'keep SG LEDDim Gen2 to 4 connected (test)';
// A held link through a later node ready later than this from the connect
// is let go and linked once more at once; one late too is kept. Assumed: a
// link made right after another to the same node gets ready sooner.
const HELD_LATER_READY_MS = 4000;
// Nothing from other nodes than the bridge for this long: one FF04 to a
// device here that is not the bridge (app.heldCheck), listened to for
// HELD_LATER_CHECK_LISTEN_MS. With no frame from another node than the
// bridge in that time the link is taken as deaf, let go and linked again.
const HELD_LATER_QUIET_MS = 30000;
const HELD_LATER_CHECK_LISTEN_MS = 3000;
// This many deaf links in HELD_LATER_DEAF_WINDOW_MS give up the held link:
// status is polled as without it, and it is tried again after
// HELD_LATER_RETRY_MS, or when it is turned off and on.
const HELD_LATER_DEAF_MAX = 6;
const HELD_LATER_DEAF_WINDOW_MS = 3600000;
const HELD_LATER_RETRY_MS = 3600000;
// A held link through a later node that is to be let go waits while a
// command is queued or written, or a request waits for its answer
// (_laterLetGo): it looks again this often. After HELD_LATER_LET_GO_MAX_MS
// of that the queue no longer counts: it is let go between two packets,
// once no request waits for its answer. After HELD_LATER_LET_GO_CAP_MS it
// is let go also while one does.
const HELD_LATER_LET_GO_RETRY_MS = 500;
const HELD_LATER_LET_GO_MAX_MS = 10000;
const HELD_LATER_LET_GO_CAP_MS = 30000;
// Decoding the notifications may cost this much per minute. Above it the app
// gives up the held link until it is restarted, as a guard for Homey's CPU.
const HELD_LINK_DECODE_LIMIT_MS = 5000;
// A pairing pause (pauseForScan) ends by itself after this long, so the held
// link and the status poll always come back: the longest pairing search
// (lib/csrPairing.js, SEARCH_LIMIT_MS, 160 s) and 20 s for the list.
const PAIRING_PAUSE_MAX_MS = 180000;

class MeshBridge {
  constructor(app) {
    this.app = app;
    this.homey = app.homey;
    this._peripheral = null;
    this._connecting = null;
    this._char8003 = null;
    this._char8004 = null;
    this._notifySubscribed = false;
    // Until when a link that sent a request must stay to hear the answer.
    this._listenUntil = 0;
    // Every characteristic we hold a live notification subscription on. Homey
    // requires unsubscribeFromNotifications() before disconnecting, and it
    // throws once the peripheral is gone, so we unsubscribe pro-actively.
    this._subscribedChars = [];
    this._notifyGeneration = 0;
    // Teardown in flight. A new connect must never start while the radio is
    // still being released, or Homey ends up with two overlapping links.
    this._disconnecting = null;
    this._shuttingDown = false;
    this._lastRxHex = null;
    this._lastRxAt = 0;
    this._disconnectTimer = null;
    this._disconnectPeripheral = null;
    this._disconnectListener = null;
    this._queue = Promise.resolve();
    // Restore automatic bridge selection. Keep the last good RSSI-selected node
    // across restarts, but allow _candidates() to move to another SG node when
    // it is clearly stronger (8 dB hysteresis).
    this._preferredUuid = this.homey.settings.get('bridgeUuid') || null;
    // The stored bridge, and since when and how many times it has been out of
    // reach ({ since, times }, _bridgeMissed), or null.
    this._storedUuid = this._preferredUuid;
    this._storedGone = null;
    // The node the link is to, and when the last link to each node ended
    // (_hiddenByLink).
    this._linkedUuid = null;
    this._linkEndedAt = new Map();
    // The advertisement each node was last linked through, and when the last
    // connect to the preferred node failed (_recoverPreferredTxConnection).
    this._knownAdvs = new Map();
    this._preferredFailedAt = 0;
    // The nodes a scan gave without a usable name that were kept by their
    // uuid, said once each (_knownBridge).
    this._namelessSaid = new Set();
    // Failed connects in a row to the preferred node, for any purpose;
    // PREFERRED_FAILS_BEFORE_OTHERS of them make a TX recovery try the others.
    this._preferredFails = 0;
    // Links to the preferred node let go in a row as ready too late
    // (PREFERRED_LATE_BEFORE_OTHERS, _countLate).
    this._preferredLate = 0;
    // Keep the actual advertisement objects from the last BLE scan. Homey's
    // discover() scan can take ~10s; user TX should not pay that cost again
    // when we already have a recently seen preferred SG node.
    this._advCache = new Map();
    // Last @NDxxxx name seen per peripheral; see _nodeNameFor().
    this._nameByUuid = new Map();
    // Last name seen per peripheral that may be a bridge; see _bridgeNameFor().
    this._bridgeNameByUuid = new Map();
    // The times of the command being sent, for its line in the log
    // (lib/commandTiming.js): set by the TX worker around each command.
    this._txClock = null;

    this._connNo = 0;
    this._connStartedAt = 0;
    this._sendNo = 0;
    this._stage = 'idle';
    this._bridgeLocalName = null;
    this._bridgeNodeId = null;
    // Whether the current link goes through a later node (_isLaterNode), and
    // that node's name ('' when none is known).
    this._viaLater = false;
    this._laterName = '';
    // On such a link: 8005 when found, its reads ({ connNo, timer, ok,
    // failed, failsInRow, firstAt }), and what the link measured for its line
    // when it ends (_linkLine): { connNo, name, connectMs, serviceMs,
    // sinceLastMs, readyMs, listening, frames, others, senders, othersLastAt,
    // bridgeName }.
    this._char8005 = null;
    this._paramReads = null;
    this._linkStats = null;
    // The nodes on which 8005 was not found, said once each.
    this._noParamSaid = new Set();
    // Commands always have priority over background status polling.
    // _txPending includes queued + active user commands.
    this._txPending = 0;
    this._statusGeneration = 0;
    this._connectingPurpose = null;
    // Background status is best-effort. Keep it away from interactive TX.
    this._lastTxAt = 0;
    // Only one preferred-bridge recovery may run at a time. Any callers that
    // arrive while it is running await the same promise instead of starting
    // their own discovery/reconnect cascade.
    this._txRecoveryPromise = null;
    this._txRecoveryCooldownUntil = 0;
    this._txRecoveryCooldownPromise = null;
    // App-wide latest-wins generations. Queued commands for the same logical
    // target become stale as soon as a newer target arrives.
    this._latestTxGeneration = new Map();
    // Latest-wins scheduler. There is at most one pending payload per logical
    // target (sofa/spisebord/group). A failed BLE attempt does not explode into
    // a chain of rejected queued commands; the newest desired value remains
    // pending and the worker retries it after a short cooldown.
    this._desiredTx = new Map();
    this._txWorkerPromise = null;
    // Keep-alive: when the last user command was sent, and the heartbeat timer.
    this._lastUserTxAt = 0;
    this._heartbeatTimer = null;
    this._heartbeats = 0;
    this._heartbeatChain = null;
    // Heartbeats failed in a row: { connNo, count } (_heartbeatFailed).
    this._heartbeatFails = null;
    // Commands and heartbeats are written one packet at a time, in the order
    // they ask: a heartbeat due while a command is being written goes right
    // after it, before the next command.
    this._writeLane = Promise.resolve();
    // "Keep dimmers connected": the held link and its bookkeeping.
    this._held = false;
    this._heldGaveUp = false;
    this._heldTimer = null;
    this._heldRescanTimer = null;
    this._heldSummaryTimer = null;
    this._heldFailures = 0;
    this._heldUpAt = 0;
    this._heldDownAt = 0;
    this._heldUpMs = 0;
    this._heldWindowAt = 0;
    this._heldLinks = 0;
    this._heldDrops = 0;
    this._heartbeatsTotal = 0;
    this._decodeCalls = 0;
    this._decodeMs = 0;
    this._rxMacFailures = 0;
    // The held link through a later node: given up for deaf links (apart
    // from _heldGaveUp, the guard on decoding), when that is tried again,
    // when links were deaf (the last HELD_LATER_DEAF_WINDOW_MS), whether
    // the link was just linked once more for being ready late, the device
    // that did not answer the last check (skipped while another can be
    // asked, until it is heard), what the current link heard ({ connNo,
    // since, senders, checking, noOneSaid, answers }), the check's listening
    // timer, and the counts for the minute line.
    this._laterGaveUp = false;
    this._laterRetryTimer = null;
    this._laterDeafAt = [];
    this._laterRelinked = false;
    this._laterSilent = null;
    // The round of the held link: up by one when it is started or stopped,
    // or goes on as the other kind (first generation or later node)
    // (_newRound). A link through a later node waiting to be let go
    // (_laterLetGo) waits no more once the round is another.
    this._heldRun = 0;
    // The held link through a later node that waits to be let go: { reason,
    // run, connNo, name, still, kept, before, then, since, said, timer }.
    this._letGo = null;
    // The link (its number) taken as the held one through a later node
    // (_laterLinkReady); let go only by _laterLetGo.
    this._laterLink = 0;
    // Until when a request written on a link waits for its answer, and how
    // long it listens; not the held link's own FF04 (_requestWaitMs).
    this._othersListen = { until: 0, ms: 0 };
    this._hearing = null;
    this._hearingTimer = null;
    this._heldMinute = {
      reads: 0, failed: 0, others: 0, deaf: 0,
    };
    // What the current link heard, for the line when it is rolled for its
    // age (_noteHeard, _heardText).
    this._heard = null;
    // When links were let go for their age, the last ROLL_WINDOW_MS
    // (_countAgeRoll, rollPauseMs).
    this._ageRolls = [];
    this._heldLater = false;
    this._lastDisconnectReason = null;
    // Last status logged per mesh id, so a held link logs changes only.
    this._loggedLevel = new Map();
    // Whether status can be read at all: links that heard only frames that
    // failed the check, and those frames (see _startKeyCheck).
    this._keyCheckTimer = null;
    this._keyCheckDone = false;
    this._keyCheckLinks = 0;
    this._keyCheckFailures = 0;
    this._keyCheckLinkFailures = 0;
    // Pairing pauses running (pauseForScan), and whether a status poll waited
    // for them.
    this._scanPauses = 0;
    this._pollWaitedForScan = false;
  }

  // Verbose BLE/GATT tracing. Off unless the user turns it on in app settings.
  log(...a) { if (this.homey.settings.get('debugLogging') === true) this.app.log('[MeshBridge]', ...a); }
  error(...a) { this.app.error('[MeshBridge]', ...a); }
  _sleep(ms) { return new Promise((r) => this.homey.setTimeout(r, ms)); }

  // Adds to the times of the command being sent (_txClock), and counts the
  // step; nothing when none is sent (a status poll, a heartbeat). Only
  // measures: nothing here changes what is sent or when.
  _clockAdd(field, ms, count = null) {
    const clock = this._txClock;
    if (!clock) return;
    clock[field] += Math.max(0, ms);
    if (count) clock[count] += 1;
  }

  // The times of a command that was written, from its clock, for the device
  // (lib/commandTiming.js): no address, name or id.
  _timingOf(entry) {
    const c = entry.clock;
    return {
      queueMs: Math.max(0, c.startedAt - entry.queuedAt),
      reused: c.reused,
      cached: c.cached,
      finds: c.finds,
      findMs: c.findMs,
      scans: c.scans,
      scanMs: c.scanMs,
      connectMs: c.connectMs,
      attempts: c.attempts,
      writeMs: c.writeMs,
      toWriteMs: Math.max(0, c.writtenAt - entry.queuedAt),
      writtenAt: c.writtenAt,
    };
  }

  // Homey's adv.connect() has no cancel and can hang indefinitely on a bad
  // radio. Race it against a timeout so a stuck connect rejects and the caller
  // can retry, instead of leaving the recovery owner waiting forever. One
  // that times out rejects with code SG_CONNECT_TIMEOUT. laterName: the
  // connect goes to a later node, and has lines of its own: no answer in the
  // limit, an answer after it, and Homey turning it down.
  _connectWithTimeout(adv, ms, laterName = null) {
    const startedAt = Date.now();
    const s = (time) => `${(time / 1000).toFixed(1)} s`;
    // How long it took, or that it is unknown: a clock set back meanwhile.
    const took = () => {
      const time = Date.now() - startedAt;
      return time >= 0 ? s(time) : 'an unknown time';
    };
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = this.homey.setTimeout(() => {
        if (done) return;
        done = true;
        this.error(`CONN adv.connect() timed out after ${ms}ms`);
        if (laterName !== null) this._status(`later connect via ${laterName}: no answer in ${s(ms)}; let go`);
        const err = new Error(`connect timeout (${ms}ms)`);
        err.code = 'SG_CONNECT_TIMEOUT';
        reject(err);
      }, ms);
      adv.connect().then(
        (peripheral) => {
          if (done) {
            if (laterName !== null) {
              const time = Date.now() - startedAt;
              const late = time >= ms ? `${s(time)}, ${s(time - ms)} after the limit` : 'an unknown time, after the limit';
              this._status(`later connect via ${laterName}: answered after ${late}; not used`);
            }
            // Arrived after we gave up: drop it so it can't linger half-open.
            try { peripheral.disconnect().catch(() => {}); } catch (e) { /* ignore */ }
            return;
          }
          done = true;
          this.homey.clearTimeout(timer);
          resolve(peripheral);
        },
        (err) => {
          if (done) return;
          done = true;
          this.homey.clearTimeout(timer);
          if (laterName !== null) this._status(`later connect via ${laterName}: failed after ${took()}: ${(err && err.message) || err}`);
          reject(err);
        },
      );
    });
  }

  // One packet per 8004 notification. A packet comes the way _sendNow writes
  // one: its first 20 bytes on 8003 and the rest on 8004, or a short packet
  // on 8004 alone. So 8003 waits, and 8004 ends the packet, which is decoded
  // once, whole. No timer: how far apart the halves arrive does not matter.
  // onFrag sets _lastFragSrc just before it calls this. Only the last 8003
  // of the current subscription is kept; one whose 8004 never came is
  // replaced by the next.
  _rxFeed(buf) {
    if (this._lastFragSrc === '8003') {
      this._rxPending = { buf, generation: this._notifyGeneration };
      return;
    }
    const pending = this._rxPending && this._rxPending.generation === this._notifyGeneration ? this._rxPending.buf : null;
    this._rxPending = null;
    this._rxDecode(pending ? Buffer.concat([pending, buf]) : buf);
  }

  // Time spent decoding, for the CPU guard on the held link.
  _rxDecode(frame) {
    const startedAt = Date.now();
    try {
      this._rxDecodeFrame(frame);
    } finally {
      this._decodeCalls += 1;
      this._decodeMs += Date.now() - startedAt;
    }
  }

  // A whole packet: SEQ(3) source(2) payload(4 to 24) MAC(8) and one more
  // byte. Only a packet whose MAC is right is decrypted, once.
  _rxDecodeFrame(frame) {
    try {
      if (!frame || frame.length < 18 || frame.length > 38) return;
      // All devices on one CSRmesh network share a key; take it from a paired device.
      const key = this.app.getNetworkKey();
      if (!verifyPacket(key, frame)) {
        this._rxMacFailures += 1;
        this._keyCheckLinkFailures += 1;
        return;
      }
      // A frame that passes from another sender than this app shows that the
      // key is right, whichever device sent it. Our own coming back (0x8000)
      // does not: it passes with whatever key this app uses.
      if (!this._keyCheckDone && frame.readUInt16LE(3) !== OWN_ADDRESS) this._keyCheckRead();
      if (frame.readUInt16LE(3) !== OWN_ADDRESS) {
        this._noteHeard(frame[frame.length - 1]);
        this._noteLinkFrame(frame.readUInt16LE(3));
      }
      const payload = frame.subarray(5, frame.length - 9);
      const plain = decryptPayload(key, frame.subarray(0, 3), frame.subarray(3, 5), payload);
      // An SG status frame, whatever the home's location id (see sgProtocol).
      const status = parseGen1Status(plain);
      if (status) {
        const { level, location } = status;
        if (!this._keyCheckDone) this._keyCheckRead();
        const statusId = status.id.toString(16).padStart(4, '0');
        const loc = `0x${location.toString(16).padStart(4, '0')}`;
        const duplicateInPoll = !this._held && this._statusSeen && this._statusSeen.has(statusId);
        if (!duplicateInPoll) {
          // A held link hears every dimmer about once a second; log changes only.
          if (!this._held || this._loggedLevel.get(statusId) !== `${level} ${loc}`) {
            this._status(`STATUS id=0x${statusId} level=${level} loc=${loc}`);
            this._loggedLevel.set(statusId, `${level} ${loc}`);
          }
          if (typeof this._onStatus === 'function') this._onStatus(statusId, level, location);
        }

        if (!this._held && this._statusWanted && this._statusWanted.has(statusId)) {
          this._statusSeen.add(statusId);
          if (!duplicateInPoll) {
            this._status(`paired status seen 0x${statusId} (${this._statusSeen.size}/${this._statusWanted.size})`);
          }
          if (this._statusWanted.size > 0
            && this._statusSeen.size >= this._statusWanted.size
            && !this._statusCompleteDisconnect) {
            this._statusCompleteDisconnect = true;
            this._status(`paired status complete (${this._statusSeen.size}/${this._statusWanted.size})`);
            this.homey.setTimeout(() => {
              // Never let background status handling tear down a connection
              // while a Homey/Apple command is queued or being transmitted,
              // or while the link still listens for the answer to a request
              // (it goes when that is over).
              if (this._txPending > 0 || this._listening()) return;
              if (this.isActive()) this._disconnect('paired-status-complete').catch((e) => {
                this.error(`paired-status disconnect failed: ${e.message || e}`);
              });
            }, 0);
          }
        }
        return;
      }
      // Anything else that decrypts goes to SG's later CSRmesh products
      // (lib/CsrNetwork.js); the first generation path above is unchanged.
      if (typeof this._onFrame === 'function') this._onFrame({ src: frame.readUInt16LE(3), plain, ttl: frame[frame.length - 1] });
    } catch (e) { /* ignore */ }
  }

  // The dimmers send their status by themselves, about once a second, so a
  // link that listens reads one within seconds. Each link is checked for up
  // to KEY_CHECK_MS, or until the next link listens. Frames that fail the
  // check and no status read, on KEY_CHECK_LINKS links and in at least
  // KEY_CHECK_FAILURES frames in all: the network password is probably wrong
  // (most likely "Network Isolation" in the SG app), and the dimmers show a
  // warning. One short link, or a few stray frames, is not enough. A link
  // with no frames at all is not counted, and any frame read from another
  // sender than this app ends the check, from a dimmer of any generation.
  _startKeyCheck() {
    if (this._keyCheckDone) return;
    if (this._keyCheckTimer) this._endKeyCheckLink();
    if (this._keyCheckDone) return;
    this._keyCheckLinkFailures = 0;
    this._keyCheckTimer = this.homey.setTimeout(() => this._endKeyCheckLink(), KEY_CHECK_MS);
  }

  _endKeyCheckLink() {
    if (this._keyCheckTimer) this.homey.clearTimeout(this._keyCheckTimer);
    this._keyCheckTimer = null;
    if (this._keyCheckDone) return;
    const failures = this._keyCheckLinkFailures;
    this._keyCheckLinkFailures = 0;
    if (failures === 0) {
      this._status('no status frames heard on this link; not a password problem, checking again on the next link');
      return;
    }
    this._keyCheckLinks += 1;
    this._keyCheckFailures += failures;
    if (this._keyCheckLinks < KEY_CHECK_LINKS || this._keyCheckFailures < KEY_CHECK_FAILURES) {
      this._status(`no status read on this link: ${failures} frame(s) failed the check (${this._keyCheckLinks} of `
        + `${KEY_CHECK_LINKS} links, ${this._keyCheckFailures} of ${KEY_CHECK_FAILURES} frames before a warning)`);
      return;
    }
    this._keyCheckDone = true;
    this._status(`no status could be read on ${this._keyCheckLinks} links: ${this._keyCheckFailures} frame(s) `
      + 'failed the check; the network password is probably wrong');
    if (typeof this.app.statusUnreadable === 'function') this.app.statusUnreadable();
  }

  // A frame was read: the password is right, and the check is over.
  _keyCheckRead() {
    this._keyCheckDone = true;
    if (this._keyCheckTimer) this.homey.clearTimeout(this._keyCheckTimer);
    this._keyCheckTimer = null;
  }

  // A dimmer waits for its first status (just paired, or from before the
  // location id was learned): read status now rather than in five minutes.
  pollSoon() {
    if (this._held || this._statusRunning || this._shuttingDown) return;
    this._scheduleStatusPoll(2000);
  }

  // How long a link is still to listen for the answer to a request
  // (listenMs), or 0.
  listenLeftMs() {
    return Math.max(0, this._listenUntil - Date.now());
  }

  // A link that is subscribed and still listening for an answer.
  _listening() {
    return this._notifySubscribed && this.listenLeftMs() > 0;
  }

  _cacheAdv(uuid, adv) {
    this._advCache.set(uuid, { adv, at: Date.now() });
    const name = String((adv && adv.localName) || '').trim();
    if (NODE_NAME.test(name)) this._nameByUuid.set(uuid, name.toUpperCase());
  }

  // The @NDxxxx name of a node. Homey sometimes returns an advertisement with
  // no name at all, so fall back to the last name seen for that peripheral,
  // then to the name stored when the dimmer was paired.
  _nodeNameFor(adv) {
    const own = String((adv && adv.localName) || '').trim();
    if (NODE_NAME.test(own)) return own.toUpperCase();
    const seen = this._nameByUuid.get(adv && adv.uuid);
    if (seen) return seen;
    try {
      for (const device of this.app._devices()) {
        if (typeof device.getStoreValue !== 'function') continue;
        if (device.getStoreValue('peripheralUuid') !== (adv && adv.uuid)) continue;
        const paired = String(device.getStoreValue('localName') || '').trim();
        if (NODE_NAME.test(paired)) return paired.toUpperCase();
      }
    } catch (err) { /* no name is handled by the caller */ }
    return '';
  }

  // The name of a node that may be a bridge (lib/sgProducts.js, canBeBridge):
  // its own, or the last such name seen for that peripheral, as Homey
  // sometimes returns an advertisement without a name. '' when there is none.
  _bridgeNameFor(adv) {
    const own = String((adv && adv.localName) || '').trim().toUpperCase();
    if (canBeBridge(own)) {
      this._bridgeNameByUuid.set(adv.uuid, own);
      return own;
    }
    return this._bridgeNameByUuid.get(adv && adv.uuid) || '';
  }

  // The nodes a link may go through, strongest first: first generation dimmers
  // (@ND) when any can be reached, otherwise another SG node that advertises
  // the CSRmesh service (FEF1) under a name that may be a bridge
  // (sgProducts.canBeBridge), such as SG's later CSRmesh products (2.5.0).
  // Such a node gets no heartbeat: only the first generation is known to hang
  // up without one, and a later node is assumed not to need it (not tried).
  // So it carries commands and status but the link is not held, and the held
  // link never moves to one (_heldRescan keeps to @ND).
  // Without an @ND node in the scan, in a home without a first generation
  // dimmer in Homey, a node known as a bridge by its uuid is one too,
  // whatever the scan gives for it (_knownBridge).
  _bridgeNodes(advs) {
    const connectable = (advs || []).filter((a) => a && a.connectable !== false);
    const gen1 = connectable.filter((a) => NODE_NAME.test(this._nodeNameFor(a)));
    const nodes = gen1.length ? gen1
      : connectable.filter((a) => (isCsrmeshAdvertisement(a) && canBeBridge(this._bridgeNameFor(a))) || this._knownBridge(a));
    return nodes.sort((a, b) => (Number(b.rssi) || -999) - (Number(a.rssi) || -999));
  }

  // A node this app knows as a bridge by its uuid: the stored one, the one
  // the commands go to now, or one a link went through since the start
  // (_knownAdvs). A scan may give such a node without its name, or without
  // its services (seen): it is kept, and the log says so once per node.
  // Not with a first generation dimmer in Homey: there a node kept without
  // its name could be a first generation one, linked without the heartbeat.
  // Not when the scan gives it a name of its own that cannot be a bridge
  // (canBeBridge), whatever name it had before.
  _knownBridge(adv) {
    const uuid = adv && adv.uuid;
    if (!uuid || !(uuid === this._storedUuid || uuid === this._preferredUuid || this._knownAdvs.has(uuid))) return false;
    if (this.app.dimmerCount() > 0) return false;
    const own = String(adv.localName || '').trim();
    if (own && !canBeBridge(own)) return false;
    if (!this._namelessSaid.has(uuid)) {
      this._namelessSaid.add(uuid);
      this._status(`scan: ${lastFour(uuid)} kept as a bridge by its uuid; the scan gave it without a name or without the CSRmesh service`);
    }
    return true;
  }

  // Signal strength of the SG nodes a fresh scan returned, to their dimmer
  // devices.
  _reportScanSignal(sg) {
    for (const adv of sg) this.app.reportSignal(this._nodeNameFor(adv), adv.rssi);
  }

  _uncacheAdv(uuid) { this._advCache.delete(uuid); }

  _cachedAdv(uuid) {
    const entry = this._advCache.get(uuid);
    if (!entry) return null;
    if (Date.now() - entry.at > ADV_CACHE_TTL_MS) {
      this._advCache.delete(uuid);
      this.log(`cached advertisement for ${lastFour(uuid)} expired`);
      return null;
    }
    return entry.adv;
  }

  // Homey has one radio. Scanning while a peripheral is connected destabilises
  // it, so every scan releases the link first and waits for any teardown that
  // is already running.
  async _releaseRadio(label) {
    if (this._disconnecting) await this._disconnecting.catch(() => {});
    if (this._peripheral) {
      this.log(`releasing connection before ${label}`);
      await this._disconnect(`before-${label}`);
    }
  }

  async _scan(label) {
    await this._releaseRadio(label);
    const scanStartedAt = Date.now();
    try {
      return await this._discover();
    } finally {
      this._clockAdd('scanMs', Date.now() - scanStartedAt, 'scans');
    }
  }

  // Through the app's queue of scans when it has one (app.js, bleDiscover),
  // so a scan never runs while the SG Smart 3.0 link scans.
  _discover() {
    return typeof this.app.bleDiscover === 'function' ? this.app.bleDiscover() : this.homey.ble.discover();
  }

  // A pairing search scans for nodes, and a node Homey is connected to does
  // not advertise: with the link held, the search found no dimmers (30.10 and
  // 31.10, "SG: 0"). So the held link is let go, after a connect or a write
  // under way, and a status poll waits. Both wait until the pairing is done,
  // not only the scan: lib/csrPairing.js ends the pause once the list has
  // been answered or the pairing is closed, and it ends by itself after
  // PAIRING_PAUSE_MAX_MS. A command sent meanwhile gets a link that is let go
  // as without the held link (_holding). Pauses that overlap end with the
  // last one. Returns the function that ends this one, with why for the log;
  // calling it more than once does nothing.
  async pauseForScan(label = 'pairing scan') {
    this._scanPauses += 1;
    const startedAt = Date.now();
    // The status polls waiting in the queue would compete with the scan.
    const csr = this.app && this.app.csr;
    if (csr && typeof csr.clearPollQueue === 'function') csr.clearPollQueue('pairing pause');
    let ended = false;
    let limit = null;
    const end = (why = 'pairing done') => {
      if (ended) return;
      ended = true;
      if (limit) this.homey.clearTimeout(limit);
      this._scanPauses = Math.max(0, this._scanPauses - 1);
      if (this._scanPauses > 0 || this._shuttingDown) return;
      const seconds = Math.round((Date.now() - startedAt) / 1000);
      if (this._held) {
        this._status(`pairing pause over after ${seconds}s (${why}): the held link comes back`);
        // A link a command opened meanwhile is the held link from now on.
        if (this._disconnectTimer) this._cancelIdleDisconnect('as the link is held again');
        this._pollWaitedForScan = false;
        this._scheduleHeld(1000);
      } else {
        this._status(`pairing pause over after ${seconds}s (${why}): status polling goes on`);
        if (this._pollWaitedForScan) {
          this._pollWaitedForScan = false;
          this._scheduleStatusPoll(2000);
        }
      }
    };
    limit = this.homey.setTimeout(() => {
      limit = null;
      end(`limit of ${PAIRING_PAUSE_MAX_MS / 1000}s`);
    }, PAIRING_PAUSE_MAX_MS);
    this._statusGeneration += 1; // a poll in flight stops at its next check
    const up = !!(this._peripheral || this._connecting);
    if (this._connecting) await this._connecting.catch(() => {});
    await this._writeLane.catch(() => {});
    await this._releaseRadio(label);
    this._status(`pairing pause: ${up ? `${this._held ? 'held link' : 'link'} let go` : 'no link up'}; `
      + `${this._held ? 'the held link' : 'status polling'} waits until the pairing is done`);
    return end;
  }

  _elapsed() { return this._connStartedAt ? Date.now() - this._connStartedAt : 0; }

  // Whether a link to this node goes through a later node: one with a name
  // that may be a bridge (lib/sgProducts.js, canBeBridge) and is not a first
  // generation dimmer's (@ND), or, in a home without a first generation
  // dimmer in Homey, one without such a name, known as a bridge by its uuid
  // (_knownBridge). A node without a name in a home with a first generation
  // dimmer keeps the first generation rule.
  _isLaterNode(adv) {
    if (NODE_NAME.test(this._nodeNameFor(adv))) return false;
    const name = this._bridgeNameFor(adv);
    if (name) return canBeBridge(name);
    return typeof this.app.dimmerCount === 'function' && this.app.dimmerCount() === 0;
  }

  // How old a link without the heartbeat may be when a packet starts on it:
  // through a later node MAX_READY_AGE_MS, else MAX_TX_CONN_AGE_MS.
  _txAgeLimit() {
    return this._viaLater ? MAX_READY_AGE_MS : MAX_TX_CONN_AGE_MS;
  }

  // A GATT step (getService, discoverCharacteristics, a subscription, a read
  // of 8005) that has not answered in ms rejects with code SG_GATT_TIMEOUT,
  // so the caller lets the link go; its answer, should it come later, is not
  // used.
  _gattStep(step, what, ms = GATT_TIMEOUT_MS) {
    // The link it is on, for the line: another may be up when it times out.
    const connNo = this._connNo;
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = this.homey.setTimeout(() => {
        if (done) return;
        done = true;
        this.error(`GATT ${what} timed out after ${ms}ms #${connNo}${connNo === this._connNo ? ` t=+${this._elapsed()}ms` : ''}; letting the link go`);
        const err = new Error(`${what} timeout (${ms}ms)`);
        err.code = 'SG_GATT_TIMEOUT';
        reject(err);
      }, ms);
      Promise.resolve(step).then((value) => {
        if (done) return;
        done = true;
        this.homey.clearTimeout(timer);
        resolve(value);
      }, (err) => {
        if (done) return;
        done = true;
        this.homey.clearTimeout(timer);
        reject(err);
      });
    });
  }

  // The mesh id of the device in Homey whose name is this one: a later
  // device's id is the name it was paired with (lib/csrPairing.js). null
  // when no device has it.
  _meshIdOfName(name) {
    if (!name) return null;
    try {
      for (const device of this.app._devices()) {
        if (typeof device.getCsrMeshId !== 'function' || typeof device.getData !== 'function') continue;
        if (String((device.getData() || {}).id || '').trim().toUpperCase() === name) return device.getCsrMeshId();
      }
    } catch { /* no device: not known */ }
    return null;
  }

  // On a link through a later node, 8005 is read at once when the link is
  // ready and then every PARAM_READ_MS ± PARAM_READ_JITTER_MS for as long as
  // the link is up, in the write lane, never between the two parts of a
  // packet. A read that times out, or PARAM_READ_FAILS_DEAD failed in a row,
  // and the link is let go. Without 8005 on the node nothing is read, and the
  // log says so once per node.
  _startParamReads(connNo) {
    this._stopParamReads();
    if (!this._viaLater || connNo !== this._connNo || !this._peripheral) return;
    const name = this._laterName || lastFour(this._linkedUuid || '');
    const char = this._char8005;
    if (!char) {
      const key = this._linkedUuid || name;
      if (!this._noParamSaid.has(key)) {
        this._noParamSaid.add(key);
        this._status(`link #${connNo} via ${name}: no 8005 found; it is not read on links to this node`);
      }
      return;
    }
    const reads = {
      connNo, timer: null, ok: 0, failed: 0, failsInRow: 0, firstAt: null,
    };
    this._paramReads = reads;
    const current = () => this._paramReads === reads && connNo === this._connNo && !!this._peripheral && !this._shuttingDown;
    const nextMs = () => PARAM_READ_MS - PARAM_READ_JITTER_MS + Math.floor(Math.random() * (2 * PARAM_READ_JITTER_MS + 1));
    // The next read counts from when the one before began: one that took
    // longer than the interval is followed at once.
    let startedAt = null;
    const read = async () => {
      reads.timer = null;
      if (!current()) return;
      let dead = false;
      await this._inWriteLane(async () => {
        if (!current()) return;
        try {
          startedAt = Date.now();
          await this._gattStep(char.read(), '8005 read', PARAM_READ_TIMEOUT_MS);
          reads.ok += 1;
          this._heldMinute.reads += 1;
          reads.failsInRow = 0;
          if (reads.firstAt === null) reads.firstAt = this._elapsed();
        } catch (err) {
          // The link it was on went meanwhile: nothing more to do here, and
          // never a newer link let go for it.
          if (!current()) return;
          reads.failed += 1;
          this._heldMinute.failed += 1;
          reads.failsInRow += 1;
          if (err && err.code !== 'SG_GATT_TIMEOUT' && reads.failsInRow < PARAM_READ_FAILS_DEAD) return;
          dead = true;
          this._status(`link #${connNo} via ${name}: ${err && err.code === 'SG_GATT_TIMEOUT' ? '8005 read timed out'
            : `${reads.failsInRow} 8005 reads failed in a row`}; taking it as dead and letting it go: ${(err && err.message) || err}`);
          // Here, in the lane, so a command waiting behind it writes nothing
          // on this link and goes on a new one.
          this._disconnect('8005-read-failed').catch((e) => this.error(`disconnect after 8005 reads: ${e.message || e}`));
        }
      }).catch(() => {});
      if (dead || !current()) return;
      // Never below 0: a clock set back meanwhile does not put it off.
      const since = startedAt === null ? 0 : Math.max(0, Date.now() - startedAt);
      reads.timer = this.homey.setTimeout(read, Math.max(0, nextMs() - since));
    };
    reads.timer = this.homey.setTimeout(read, 0);
  }

  _stopParamReads() {
    const reads = this._paramReads;
    this._paramReads = null;
    if (reads && reads.timer) this.homey.clearTimeout(reads.timer);
  }

  // A frame from another sender than this app on a link through a later
  // node, counted for the link's line from when the link is ready: the
  // senders, and those from other nodes than the bridge when the bridge is a
  // device here, looked up when the frame comes (_meshIdOfName): a bridge
  // paired while the link is up is the bridge from then.
  _noteLinkFrame(src) {
    this._noteHearing(src);
    const stats = this._linkStats;
    if (!stats || stats.connNo !== this._connNo || stats.readyMs === null) return;
    stats.frames += 1;
    stats.senders.add(src);
    const bridgeId = this._meshIdOfName(stats.bridgeName);
    if (bridgeId !== null && src !== bridgeId) {
      stats.others += 1;
      stats.othersLastAt = this._elapsed();
    }
  }

  // The line for a link through a later node when it ends, always on: how
  // long its connect took, how long getService took and how long since the
  // last link to the node, when it was ready, how long it was up and what
  // ended it, the reads of 8005, and, on a link that listened, what it heard
  // after it was ready. Times in seconds from the connect. No mesh id or
  // location id.
  _linkLine(stats, reason, upMs) {
    const s = (ms) => `${(ms / 1000).toFixed(1)} s`;
    const since = stats.sinceLastMs === null ? 'the first link to it since the start' : `${s(stats.sinceLastMs)} after the last one ended`;
    const service = stats.serviceMs === null ? 'getService not done' : `getService ${s(stats.serviceMs)}`;
    const ready = stats.readyMs === null ? `not ready (${stats.stage || 'unknown'})` : `ready at ${s(stats.readyMs)}`;
    const { reads } = stats;
    let readText = 'no 8005 found';
    if (stats.has8005) {
      readText = reads && (reads.ok || reads.failed)
        ? `8005 read ${reads.ok} (${reads.failed} failed${reads.firstAt !== null ? `, the first at ${s(reads.firstAt)}` : ''})`
        : '8005 not read';
    }
    let heard = 'not listening';
    if (stats.listening) {
      heard = `heard ${stats.frames} frame(s) from ${stats.senders.size} sender(s) after it was ready`;
      if (this._meshIdOfName(stats.bridgeName) === null) heard += ', the bridge is not a device here';
      else heard += `, ${stats.others} from other nodes than the bridge${stats.othersLastAt !== null ? `, the last at ${s(stats.othersLastAt)}` : ''}`;
    }
    let connect = '';
    if (Number.isFinite(stats.connectMs)) connect = stats.connectMs >= 0 ? `connect ${s(stats.connectMs)}, ` : 'connect time unknown, ';
    this._status(`later link #${stats.connNo} via ${stats.name}: ${connect}${service} (${since}), ${ready}, up ${s(upMs)}, `
      + `ended by ${reason}; ${readText}; ${heard}`);
  }

  // The current link, for a line elsewhere (lib/CsrNetwork.js): "link #n via
  // <name>, ready at x.x s", or '' when none is up.
  linkText() {
    if (!this._peripheral) return '';
    const name = this._bridgeLocalName || this._laterName || lastFour(this._linkedUuid || '');
    return `link #${this._connNo} via ${name}, ready at ${((this._readyAgeMs || 0) / 1000).toFixed(1)} s`;
  }

  // What the current link heard, from its connect: the highest TTL a frame
  // from another sender came with, when the last one at it came, and when
  // the last one below it came. A higher TTL makes the ones before it below.
  // Assumed: the bridge's own frames come with the highest (no hop), as
  // through one bridge they did. It says what was heard, not why.
  _noteHeard(ttl) {
    if (!Number.isInteger(ttl)) return;
    const at = this._elapsed();
    const heard = this._heard;
    if (!heard || heard.connNo !== this._connNo) {
      this._heard = {
        connNo: this._connNo, top: ttl, topAt: at, belowAt: null,
      };
    } else if (ttl > heard.top) {
      heard.belowAt = Math.max(heard.belowAt === null ? 0 : heard.belowAt, heard.topAt);
      heard.top = ttl;
      heard.topAt = at;
    } else if (ttl === heard.top) {
      heard.topAt = at;
    } else {
      heard.belowAt = at;
    }
  }

  // A link let go for its age, counted for MAX_AGE_ROLLS_PER_MIN, whatever
  // packet made it (a command too).
  _countAgeRoll() {
    const now = Date.now();
    this._ageRolls = this._ageRolls.filter((at) => now - at < ROLL_WINDOW_MS);
    this._ageRolls.push(now);
  }

  // How long the status reads are to wait before the next one goes to the
  // bridge (lib/CsrNetwork.js, _paced): 0 while fewer than
  // MAX_AGE_ROLLS_PER_MIN links were let go for their age in the last
  // ROLL_WINDOW_MS, else until the oldest of them is that old. Commands do
  // not ask.
  rollPauseMs() {
    const now = Date.now();
    this._ageRolls = this._ageRolls.filter((at) => now - at < ROLL_WINDOW_MS);
    if (this._ageRolls.length < MAX_AGE_ROLLS_PER_MIN) return 0;
    return Math.max(0, this._ageRolls[0] + ROLL_WINDOW_MS - now);
  }

  // The part of the line for a link rolled for its age that says what it
  // heard (_noteHeard), as link age in seconds. No address, name or id.
  _heardText() {
    const heard = this._heard && this._heard.connNo === this._connNo ? this._heard : null;
    if (!heard) return `link #${this._connNo} heard nothing`;
    const s = (ms) => `${(ms / 1000).toFixed(1)} s`;
    if (heard.belowAt === null) return `link #${this._connNo} heard at ttl ${heard.top} until ${s(heard.topAt)}`;
    return `link #${this._connNo} heard below ttl ${heard.top} until ${s(heard.belowAt)}, `
      + `at ttl ${heard.top} until ${s(heard.topAt)}`;
  }

  isActive() {
    return !!this._peripheral || !!this._connecting || !!this._disconnecting;
  }

  // Every decrypted frame that is not a first generation status, with the
  // sender from the packet header: { src, plain }.
  onFrame(handler) {
    this._onFrame = handler;
  }

  // Status comes one of two ways. With "Keep dimmers connected" the link to
  // the bridge is held with notifications on, so every change is heard at
  // once. Without it, a status poll every five minutes connects, listens for a
  // few seconds and lets go.
  startStatus(handler) {
    this._onStatus = handler;
    this._statusRunning = false;
    // The dimmers are not initialised yet when the app starts, and the default
    // depends on how many there are.
    this._modeTimer = this.homey.setTimeout(() => {
      this._modeTimer = null;
      this.applyMode();
    }, 3000);
  }

  // The user's choice, or by default on with two or more dimmers (the SG phone
  // app can still reach another one) and off with a single dimmer. Without a
  // first generation dimmer, only with "Keep SG LEDDim Gen2 to 4 connected
  // (test)" on (laterHeld); that setting changes nothing with one.
  _keepConnected() {
    if (this.app.dimmerCount() === 0) return this.laterHeld();
    const choice = this.homey.settings.get('keepConnected');
    if (choice === true || choice === false) return choice;
    return this.app.dimmerCount() >= 2;
  }

  // "Keep SG LEDDim Gen2 to 4 connected (test)" (holdLaterBridge) is on and
  // in effect: no first generation dimmer, a later device, and not given up
  // for deaf links. The earlier switch (laterKeepConnected) does not turn it
  // on; a stored "on" of that one is said once in the log while this one is
  // off.
  laterHeld() {
    const on = this.homey.settings.get('holdLaterBridge') === true;
    if (!on && !this._laterIgnoredSaid && this.homey.settings.get('laterKeepConnected') === true) {
      this._laterIgnoredSaid = true;
      this._status('the earlier Gen2 to 4 switch (laterKeepConnected) is stored as on, but no longer used: status polling as with it off');
    }
    const laterDevices = typeof this.app.laterCount === 'function' ? this.app.laterCount() : 0;
    return on && !this._laterGaveUp && this.app.dimmerCount() === 0 && laterDevices > 0;
  }

  // The setting off: a held link given up for deaf links starts again when
  // it is turned on, and the deaf links before do not count.
  _resetLaterGiveUp() {
    this._laterGaveUp = false;
    this._laterDeafAt = [];
    this._laterSilent = null;
    if (this._laterRetryTimer) {
      this.homey.clearTimeout(this._laterRetryTimer);
      this._laterRetryTimer = null;
    }
  }

  // Start or stop the held link to match the setting. Called at start, when
  // the setting changes and when a dimmer is added or deleted.
  applyMode() {
    if (this._shuttingDown) return;
    if (this.homey.settings.get('holdLaterBridge') !== true) this._resetLaterGiveUp();
    const want = this._keepConnected() && !this._heldGaveUp;
    // A first generation dimmer came while the link is held through a later
    // node: the same way with "Keep dimmers connected" on or off. The node
    // chosen before is forgotten, also the stored one, and the link is let
    // go by _laterLetGo.
    // Not when the link up goes through a first generation node that is
    // the stored one (the dimmer deleted and added again while its link
    // was held): that node is the one wanted.
    const toGen1 = this._held && this._heldLater && this.app.dimmerCount() > 0;
    if (toGen1 && !this._firstGenerationBridgeUp()) this._forgetLaterBridge();
    if (want && !this._held) {
      this._startHeld();
    } else if (!want && this._held) {
      if (toGen1) this._stopHeld('a first generation dimmer is here now', 'held-first-generation');
      else this._stopHeld('setting off');
    } else if (want && this._held && this._heldLater !== this.laterHeld()) {
      // A first generation dimmer added or deleted: the held link goes on as
      // the other kind, a new round, and not watched as a later one. A link
      // through a later node is let go for a first generation one.
      const wasLater = this._heldLater;
      this._newRound();
      this._heldLater = this.laterHeld();
      this._stopHearing();
      if (wasLater) this._letGoForFirstGeneration();
    } else if (!want && !this._statusTimer && !this._statusRunning) {
      this._status(`status polling every ${STATUS_POLL_MS / 60000} min, first poll now`);
      this._scheduleStatusPoll(500);
    }
  }

  _statusPollMs() {
    return STATUS_POLL_MS;
  }

  // A command is queued or being written.
  _txBusy() {
    return !!this._txWorkerPromise || this._txPending > 0 || this._desiredTx.size > 0;
  }

  // "Keep dimmers connected" on: stop polling and hold a link to the bridge.
  _startHeld() {
    this._held = true;
    this._newRound();
    this._statusGeneration += 1; // a poll in flight stops at its next check
    if (this._statusTimer) {
      this.homey.clearTimeout(this._statusTimer);
      this._statusTimer = null;
    }
    // Nothing left over from polling: its bookkeeping, its keep-alive timer,
    // its decode time, or a link opened without notifications and heartbeat.
    // A command being written is left to finish; the held tick then replaces
    // its link.
    this._statusWanted = null;
    this._statusSeen = null;
    this._statusCompleteDisconnect = true;
    this._cancelIdleDisconnect();
    this._decodeCalls = 0;
    this._decodeMs = 0;
    if (this._laterLinkUp()) {
      // A link held through a later node before is still up (it waited to
      // be let go): kept when it is held that way again; for a first
      // generation hold, let go as when the dimmer came while it was held.
      if (!this.laterHeld() && this.app.dimmerCount() > 0) this._letGoForFirstGeneration();
    } else if (this.isActive() && !this._txBusy()) {
      // A hold through a later node lets go of a link that is up by
      // _laterLetGo: a request written on it has its answer time first. A
      // first generation hold at once, as before.
      if (this.laterHeld() && this._peripheral) {
        this._laterLetGo('held-link-start');
      } else {
        this._disconnect('held-link-start').catch((err) => this.error(`release before holding failed: ${err.message || err}`));
      }
    }
    // Which switch holds it, for its lines in the log.
    this._heldLater = this.laterHeld();
    this._status(this._heldLater
      ? `${LATER_SWITCH}: holding the link to the strongest node`
      : 'keep dimmers connected: holding the link to the bridge, status live');
    this._heldWindowAt = Date.now();
    this._heldMinute = {
      reads: 0, failed: 0, others: 0, deaf: 0,
    };
    this._laterRelinked = false;
    this._heldSummaryTimer = this.homey.setInterval(() => this._logHeldSummary(), HELD_LINK_SUMMARY_MS);
    this._heldRescanTimer = this.homey.setTimeout(() => this._heldRescan(), HELD_LINK_RESCAN_MS);
    this._scheduleHeld(1000);
  }

  // Off again (or given up): let go of the link and poll as before. A link
  // held through a later node is let go by _laterLetGo, with reason; a first
  // generation one at once, as before.
  _stopHeld(why, reason = 'held-link-off') {
    const later = this._laterLinkUp(true);
    this._held = false;
    this._newRound();
    this._status(`${this._heldLater ? LATER_SWITCH : 'keep dimmers connected'} off (${why}); status polling every ${STATUS_POLL_MS / 60000} min`);
    for (const timer of ['_heldTimer', '_heldRescanTimer']) {
      if (this[timer]) {
        this.homey.clearTimeout(this[timer]);
        this[timer] = null;
      }
    }
    if (this._heldSummaryTimer) {
      this.homey.clearInterval(this._heldSummaryTimer);
      this._heldSummaryTimer = null;
    }
    this._stopHearing();
    this._heldUpAt = 0;
    this._heldDownAt = 0;
    this._stopHeartbeat();
    if (later) {
      this._laterLetGo(reason);
    } else if (this.isActive()) {
      this._disconnect('held-link-off').catch((err) => this.error(`release failed: ${err.message || err}`));
    }
    this._scheduleStatusPoll(5000);
  }

  _scheduleHeld(delayMs) {
    if (this._shuttingDown || !this._held || this._heldTimer) return;
    this._heldTimer = this.homey.setTimeout(() => {
      this._heldTimer = null;
      this._heldTick().catch((err) => this.error(`held link: ${err.message || err}`));
    }, delayMs);
  }

  // Once a second: connect when the link is down and the radio is free.
  async _heldTick() {
    if (this._shuttingDown || !this._held) return;
    const up = !!(this._peripheral && this._char8003 && this._char8004 && this._notifySubscribed);
    if (!up && this._heldUpAt) {
      this._heldUpMs += Date.now() - Math.max(this._heldUpAt, this._heldWindowAt);
      this._heldUpAt = 0;
      this._heldDownAt = Date.now();
      this._heldDrops += 1;
    }
    if (up && !this._heldUpAt && this._scanPauses === 0) {
      // A command opened the link first; count it all the same.
      this._heldUpAt = Date.now();
      this._heldLinks += 1;
      this._heldDownAt = 0;
    }
    if (this._scanPauses > 0) {
      // A pairing pause (pauseForScan): the held link comes back after it. A
      // link a command opened meanwhile is not held until then.
      this._scheduleHeld(1000);
      return;
    }
    if (up || this._connecting || this._disconnecting || this._txBusy()) {
      // A chain that ended on a failed heartbeat while the link stayed up
      // starts again; a running one is left alone. Through a later node,
      // whether the link still hears other nodes (_checkLaterHearing).
      if (up) {
        this._keepHeldAlive(this._connNo);
        // A link a command opened (or one a packet rolled to a new link)
        // is taken as the held one: the rule for a link ready late, and
        // the check, as for one opened here.
        if (this._laterUnwatched()) this._laterLinkReady();
        this._checkLaterHearing();
      }
      this._scheduleHeld(1000);
      return;
    }
    if (this._peripheral) {
      // A link without notifications (opened before the link was held) is
      // let go now that the radio is free, and a held one opened in its place.
      await this._disconnect('held-link-needs-notifications');
      this._scheduleHeld(1000);
      return;
    }
    if (!this._heldDownAt) this._heldDownAt = Date.now();
    const startedAt = Date.now();
    try {
      // The preferred bridge first. After a few failures, a full scan picks
      // whichever node answers best now.
      const rescan = this._heldFailures >= 3 || !this._preferredUuid;
      const run = this._heldRun;
      const wasLater = this._heldLater;
      await this._ensureConnected({
        fastPreferred: !rescan,
        pinPreferred: !rescan,
        singleRound: true,
        needNotifications: true,
        purpose: 'held',
      });
      // The hold through a later node ended, or went on as a first
      // generation one, while this link through a later node was
      // connecting: let go (_laterLetGo), as one that was up then. Ended
      // (turned off, the guard on decoding, a first generation dimmer with
      // "Keep dimmers connected" off): the link has no holder, and a later
      // node does not hang up by itself. It is marked as one held through a
      // later node (_laterLinkUp), so a hold that starts while it waits
      // takes it as that. Held that way again by now: kept.
      // A first generation hold is left as before.
      if (wasLater && run !== this._heldRun && this._viaLater) {
        const firstGeneration = this.app.dimmerCount() > 0;
        if (!this._held) {
          if (firstGeneration) this._forgetLaterBridge();
          this._laterLink = this._connNo;
          this._laterLetGo(firstGeneration ? 'held-first-generation' : 'held-link-off');
          return;
        }
        if (firstGeneration && !this.laterHeld()) {
          this._letGoForFirstGeneration();
          this._scheduleHeld(1000);
          return;
        }
      }
      this._heldFailures = 0;
      this._heldLinks += 1;
      this._heldUpAt = Date.now();
      this._status(
        `held link #${this._connNo} up via ${this._bridgeLocalName || lastFour(this._preferredUuid)}, ` +
        `${((Date.now() - this._heldDownAt) / 1000).toFixed(1)}s after it went down`
      );
      this._heldDownAt = 0;
      // The chain began with the link's first heartbeat; if that one failed,
      // a chain starts now with a heartbeat at once. Through a later node
      // with "Keep SG LEDDim Gen2 to 4 connected (test)", no heartbeat: 8005
      // is read; a link ready late is linked once more at once, and what it
      // hears is watched.
      if (this.laterHeld() && !this._canHeartbeat()) {
        if (this._viaLater) this._laterLinkReady();
      } else {
        this._startHeartbeat(this._connNo);
      }
      this._scheduleHeld(1000);
    } catch (err) {
      const wait = HELD_LINK_RETRY_MS[Math.min(this._heldFailures, HELD_LINK_RETRY_MS.length - 1)];
      this._heldFailures += 1;
      this._status(`held link: attempt ${this._heldFailures} failed after ${Date.now() - startedAt}ms (${err.message || err}); next in ${wait / 1000}s`);
      this._scheduleHeld(wait);
    }
  }

  // Once an hour, a scan with the link left up, to keep the choice of bridge
  // and the cached advertisements fresh. Moves the link if another node has
  // become clearly stronger.
  async _heldRescan() {
    this._heldRescanTimer = null;
    if (this._shuttingDown || !this._held) return;
    try {
      const advs = await this._discover();
      // Without a first generation dimmer, a later node may carry the link.
      const sg = this.laterHeld() ? this._bridgeNodes(advs) : advs
        .filter((a) => NODE_NAME.test(this._nodeNameFor(a)) && a.connectable !== false)
        .sort((a, b) => (Number(b.rssi) || -999) - (Number(a.rssi) || -999));
      for (const adv of sg) this._cacheAdv(adv.uuid, adv);
      this._reportScanSignal(sg);
      const linkedTo = this._peripheral ? this._preferredUuid : null;
      if (sg.length) {
        const chosen = this._pickBridge(sg);
        if (linkedTo && this._preferredUuid !== linkedTo && this._held) {
          this._status(`held link: moving to ${this._nodeNameFor(chosen) || lastFour(chosen.uuid)}`);
          // Through a later node: let go by _laterLetGo. A first generation
          // hold at once, as before.
          if (this._laterLinkUp(true)) this._laterLetGo('held-link-better-bridge');
          else await this._disconnect('held-link-better-bridge');
        }
      }
      const nodes = sg.map((a) => `${this._nodeNameFor(a) || this._bridgeNameFor(a) || lastFour(a.uuid)} rssi=${a.rssi}`).join(', ');
      this.log(`held link: hourly scan found ${advs.length} advertisement(s), ${sg.length} SG node(s)${nodes ? `: ${nodes}` : ''}`);
    } catch (err) {
      this.error(`held link: hourly scan failed: ${err.message || err}`);
    } finally {
      if (this._held && !this._shuttingDown && !this._heldRescanTimer) {
        this._heldRescanTimer = this.homey.setTimeout(() => this._heldRescan(), HELD_LINK_RESCAN_MS);
      }
    }
  }

  // Verbose log once a minute; also the CPU guard. With "Keep SG LEDDim
  // Gen2 to 4 connected (test)" a line of its own, always logged: how long
  // the link was up, the reads of 8005, the frames from other nodes than the
  // bridge, and the deaf links in the minute and the last
  // HELD_LATER_DEAF_WINDOW_MS.
  _logHeldSummary() {
    const now = Date.now();
    const windowMs = now - this._heldWindowAt;
    const upMs = this._heldUpMs + (this._heldUpAt ? now - Math.max(this._heldUpAt, this._heldWindowAt) : 0);
    const line = `held link: last ${Math.round(windowMs / 1000)}s up ${Math.round(upMs / 1000)}s ` +
      `(${windowMs ? Math.round((100 * upMs) / windowMs) : 0}%), links ${this._heldLinks}, drops ${this._heldDrops}, ` +
      `heartbeats ${this._heartbeatsTotal}, decode ${this._decodeCalls} call(s) ${this._decodeMs}ms, `
      + `MAC failures ${this._rxMacFailures}`;
    if (this._heldLater) {
      const m = this._heldMinute;
      const others = m.unknownBridge && !m.others ? 'unknown (the bridge\'s name is not known)' : `${m.others}`;
      this._status(`held later link: up ${Math.round(upMs / 1000)}/${Math.round(windowMs / 1000)} s, `
        + `8005 read ${m.reads} (${m.failed} failed), from other nodes ${others}, `
        + `deaf links ${m.deaf} (this hour ${this._recentDeaf(now)})`);
    } else {
      this.log(line);
    }
    const overLimit = this._held && this._decodeMs > HELD_LINK_DECODE_LIMIT_MS;
    const decodeMs = this._decodeMs;
    this._heldWindowAt = now;
    this._heldUpMs = 0;
    this._heldLinks = 0;
    this._heldDrops = 0;
    this._heartbeatsTotal = 0;
    this._heldMinute = {
      reads: 0, failed: 0, others: 0, deaf: 0,
    };
    this._decodeCalls = 0;
    this._decodeMs = 0;
    this._rxMacFailures = 0;
    if (overLimit) {
      this._heldGaveUp = true;
      this._stopHeld(`decoding used ${decodeMs}ms in a minute, over the ${HELD_LINK_DECODE_LIMIT_MS}ms limit; until the app restarts`);
    }
  }

  _scheduleStatusPoll(delayMs = null) {
    if (this._shuttingDown) return;
    if (this._statusTimer) this.homey.clearTimeout(this._statusTimer);
    const interval = this._statusPollMs();
    if (interval <= 0) return;
    const delay = delayMs == null ? interval : Math.max(0, Number(delayMs) || 0);
    this._statusTimer = this.homey.setTimeout(() => this._statusPollTick(), delay);
  }

  async _statusPollTick() {
    if (this._statusRunning) return;
    if (this._held) return; // the held link hears status live
    // A link held through a later node still waits to be let go
    // (_laterLetGo): the poll waits too.
    if (this._letGo) {
      this._scheduleStatusPoll(1000);
      return;
    }
    if (this._scanPauses > 0) {
      // A pairing pause (pauseForScan), which starts the poll again when it
      // ends, also at its limit.
      if (!this._pollWaitedForScan) this._status('poll deferred until the pairing is done');
      this._pollWaitedForScan = true;
      return;
    }

    // Never start a background BLE session while the user is actively using
    // the lights. Homey's adv.connect() cannot be cancelled once it is in
    // flight, so avoiding collisions is more reliable than trying to pre-empt
    // a pending connect.
    const quietMs = 15000;
    const sinceTx = this._lastTxAt ? Date.now() - this._lastTxAt : quietMs;
    // A held link does not listen, and a poll cannot open a second one.
    const heldMs = this._peripheral ? this._keepAliveLeftMs() : 0;
    if (heldMs > 0) {
      this._status(`poll deferred while the link is held (${heldMs}ms)`);
      this._scheduleStatusPoll(heldMs + 1000);
      return;
    }
    if (this._txPending > 0 || sinceTx < quietMs) {
      const deferMs = this._txPending > 0 ? 5000 : Math.max(1000, quietMs - sinceTx);
      this._status(`poll deferred for user TX (${deferMs}ms)`);
      this._scheduleStatusPoll(deferMs);
      return;
    }
    this._statusRunning = true;
    const startedAt = Date.now();
    const interval = this._statusPollMs();
    // A user command cancels this poll generation immediately. The command may
    // then reuse a ready BLE connection instead of waiting for the poll to end.
    const pollGeneration = this._statusGeneration;
    const cancelled = () => this._txPending > 0 || pollGeneration !== this._statusGeneration;
    const paired = typeof this.app.getPairedMeshIds === 'function'
      ? this.app.getPairedMeshIds()
      : [];
    this._statusWanted = new Set(paired.map((id) => String(id).toLowerCase()));
    this._statusSeen = new Set();
    this._statusCompleteDisconnect = false;
    try {
      if (cancelled()) return;

      const ids = [...this._statusWanted].map((id) => `0x${id}`).join(', ');
      this._status(`poll: listening for status (interval ${interval}ms, paired [${ids}])`);

      // One normal attempt, plus at most one retry. Any Homey/Apple command
      // pre-empts the background poll: no poll disconnect and no poll retry.
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        if (cancelled()) break;

        if (!this.isActive()) {
          await this._ensureConnected({
            needNotifications: true,
            abortOnTx: true,
            purpose: 'status',
            // Use the SAME RSSI + 8 dB hysteresis node selection as TX
            // (_candidates): prefer the current bridge, switch only when another
            // SG node is clearly stronger, and fall back to the strongest
            // reachable node when preferred is not visible. singleRound keeps it
            // to one pass so a background poll never loops on the radio.
            singleRound: true,
          });
          if (cancelled()) break;
          if (this.isActive()) this._countPollLink();

          await this._sleep(6000);
          if (cancelled()) break;

          if (this.isActive()) {
            await this._disconnect(attempt === 1 ? 'status-poll' : 'status-poll-retry');
          }
        }

        if (cancelled()) break;

        const complete = this._statusWanted.size === 0
          || this._statusSeen.size >= this._statusWanted.size;
        if (complete || attempt === 2) break;

        const missing = [...this._statusWanted]
          .filter((id) => !this._statusSeen.has(id))
          .map((id) => `0x${id}`)
          .join(', ');
        this._status(`poll incomplete; retrying once for [${missing}]`);
        await this._sleep(1500);
      }
    } catch (e) {
      // A command may legitimately invalidate the poll's connection while it
      // is being pre-empted. Only report genuine background failures.
      if (!cancelled()) this.error(`status poll failed: ${e.message || e}`);
    } finally {
      this._statusRunning = false;
      // What this poll waited for counts only while it runs: on a later link
      // (one that listens for an answer) every status is used, and none ends it.
      this._statusWanted = null;
      this._statusSeen = null;
      const elapsed = Date.now() - startedAt;
      const nextIn = Math.max(1000, interval - elapsed);
      this._scheduleStatusPoll(nextIn);
    }
  }

  _status(...a) {
    this.app.log('[SG status]', ...a);
  }

  send(packet, meta = {}) {
    this._cancelIdleDisconnect();
    this._lastUserTxAt = Date.now();
    const txKey = meta && meta.key ? String(meta.key) : null;

    // All current device/group call sites provide a logical key. Keep a tiny
    // fallback for any future unkeyed diagnostic call.
    if (!txKey) {
      this._txPending += 1;
      this._lastTxAt = Date.now();
      this._statusGeneration += 1;
      const run = async () => {
        try { return await this._sendNow(packet); }
        finally {
          this._txPending = Math.max(0, this._txPending - 1);
          if (this._txPending === 0 && this.isActive()) this._scheduleIdleDisconnect('tx-queue-empty');
        }
      };
      const queued = this._queue.then(run, run);
      this._queue = queued.catch(() => {});
      return queued;
    }

    const generation = (this._latestTxGeneration.get(txKey) || 0) + 1;
    this._latestTxGeneration.set(txKey, generation);
    this._lastTxAt = Date.now();
    this._statusGeneration += 1;

    // Resolve the older not-yet-finished request for this same target. The new
    // value is now the only one that matters.
    const previous = this._desiredTx.get(txKey);
    if (previous && typeof previous.resolve === 'function') {
      previous.resolve({ superseded: true });
    }

    let resolveOuter;
    const promise = new Promise((resolve) => { resolveOuter = resolve; });
    this._desiredTx.set(txKey, {
      key: txKey,
      packet: Buffer.from(packet),
      generation,
      level: meta.level,
      // The FF04 of the held link's check (_checkLaterHearing): no "done" line.
      quiet: meta.quiet === true,
      // A request that wants an answer (FF10, FFFF): its link listens this long.
      listenMs: Number(meta.listenMs) > 0 ? Number(meta.listenMs) : 0,
      // Called when this packet was written after a newer one replaced it
      // (its send has said superseded by then), or after the queue was
      // cleared at shutdown: { lastPartAt }.
      onWritten: typeof meta.onWritten === 'function' ? meta.onWritten : null,
      queuedAt: Date.now(),
      resolve: resolveOuter,
    });
    this._txPending = Math.max(1, this._desiredTx.size);

    this._kickTxWorker();
    return promise;
  }

  _kickTxWorker() {
    if (this._txWorkerPromise || this._shuttingDown) return;
    this._txWorkerPromise = this._runDesiredTxWorker()
      .catch((err) => this.error(`TX desired worker failed: ${err.message || err}`))
      .finally(() => {
        this._txWorkerPromise = null;
        this._txPending = this._desiredTx.size;
        if (this._desiredTx.size) this._kickTxWorker();
        else this._letGoWhenFree();
      });
  }

  async _runDesiredTxWorker() {
    while (this._desiredTx.size) {
      // Map insertion order gives the other dimmer a turn after a failure. A
      // failed current entry is moved to the back instead of monopolising BLE.
      const [txKey, entry] = this._desiredTx.entries().next().value;
      const isCurrent = () => {
        const now = this._desiredTx.get(txKey);
        return !!now && now.generation === entry.generation
          && this._latestTxGeneration.get(txKey) === entry.generation;
      };

      if (!isCurrent()) {
        if (this._desiredTx.get(txKey) === entry) this._desiredTx.delete(txKey);
        continue;
      }

      try {
        // The times of this command, kept over its tries (_timingOf).
        if (!entry.clock) {
          entry.clock = {
            startedAt: Date.now(),
            reused: false,
            cached: false,
            finds: 0,
            findMs: 0,
            scans: 0,
            scanMs: 0,
            connectMs: 0,
            attempts: 0,
            writeMs: 0,
            writtenAt: null,
            lastPartAt: null,
            // Its own connects, those of a round the TX queue started (purpose
            // 'tx' or 'tx-recovery'): whether one began (the first in a
            // command through a later node has a longer limit), how many
            // began, and how many of those timed out (the given up line).
            // attempts and connectMs above also count a round it waited on.
            connectBegun: false,
            connects: 0,
            connectTimeouts: 0,
          };
        }
        this._txClock = entry.clock;
        let result;
        try {
          result = await this._sendNow(entry.packet, {
            txKey, isCurrent, listenMs: entry.listenMs, quiet: entry.quiet,
          });
        } finally {
          this._txClock = null;
        }
        if (result && result.superseded) {
          // A newer value already replaced this entry; leave the replacement.
          continue;
        }
        if (!isCurrent() && entry.onWritten) {
          // Replaced while it was being written, and written all the same.
          try {
            entry.onWritten({ lastPartAt: entry.clock.lastPartAt });
          } catch (err) {
            this.error(`TX ${txKey} written after it was replaced; telling it failed: ${err.message || err}`);
          }
        }
        if (isCurrent()) {
          this._desiredTx.delete(txKey);
          if (!entry.quiet) this._status(`TX ${txKey} done ${Date.now() - entry.queuedAt}ms after the command (link #${this._connNo}, ${Math.round(this._elapsed() / 1000)}s old)`);
          entry.resolve({ ok: true, timing: this._timingOf(entry), lastPartAt: entry.clock.lastPartAt });
        }
      } catch (err) {
        if (!isCurrent()) continue;

        // A command is tried again on new links until it is delivered or a
        // newer value replaces it, but not for ever.
        const giveUp = () => {
          // A newer value that arrived meanwhile is left alone.
          if (!isCurrent() || Date.now() - entry.queuedAt <= TX_GIVE_UP_MS) return false;
          const c = entry.clock;
          this.error(`TX ${txKey} given up after ${Math.round((Date.now() - entry.queuedAt) / 1000)}s: ${err.message || err} `
            + `(waited ${Math.max(0, c.startedAt - entry.queuedAt)} ms before its first try, ${c.connectTimeouts} of ${c.connects} connect attempts timed out)`);
          this._desiredTx.delete(txKey);
          entry.resolve({ failed: true });
          return true;
        };

        if (err && err.code === 'SG_RECOVERY_FAILED') {
          // Circuit breaker for the ENTIRE desired queue. Keep the latest value
          // for every target, stop all BLE activity for 5 seconds, then let one
          // worker make one new recovery round. No per-device retry storm.
          this.error(`TX recovery round failed; retaining latest queue and cooling down ${GLOBAL_RECOVERY_COOLDOWN_MS}ms: ${err.message || err}`);
          await this._enterTxRecoveryCooldown();
          giveUp();
          continue;
        }
        if (giveUp()) continue;

        // A normal mid-write ATT failure still gives the other dimmer a turn,
        // but the complete-packet retry is handled inside _sendNow.
        this.error(`TX latest value retained key=${txKey}: ${err.message || err}`);
        this._desiredTx.delete(txKey);
        this._desiredTx.set(txKey, entry);
        await this._sleep(500);
      }

      this._txPending = this._desiredTx.size;
    }

    this._txPending = 0;
    if (this.isActive()) this._scheduleIdleDisconnect('tx-desired-empty');
  }

  async _candidates() {
    // Pick the bridge from the SG advertisements we can actually hear now.
    // RSSI can jump a few dB from packet to packet, so keep the current bridge
    // unless another SG node is clearly stronger (8 dB hysteresis). This avoids
    // the old behaviour where the last successful GATT connection silently
    // became the permanent preferred bridge.
    let advs = [];
    try {
      advs = await this._scan('discover');
    } catch (err) {
      this.error(`discover failed: ${err.message || err}`);
    }

    // A known SG node can come back from a scan with no name at all; recognise
    // it by uuid as well, or the scan drops the strong bridge for a weak one.
    const sg = this._bridgeNodes(advs);

    // Cache fresh advertisement objects for the command fast-path. This is the
    // key latency fix: later TX can call connect() immediately instead of doing
    // another full discover() scan first.
    for (const adv of sg) this._cacheAdv(adv.uuid, adv);
    if (!this._held) this._reportScanSignal(sg);

    if (!sg.length) return [];

    const chosen = this._pickBridge(sg);

    // Try the RSSI-selected node first, then the remaining nodes strongest-first
    // as fallbacks for this connection attempt. A fallback success does NOT
    // replace the preferred bridge.
    return [chosen, ...sg.filter((a) => a.uuid !== chosen.uuid)];
  }

  // Whether a scan says nothing about the node uuid: the link is to it, or
  // the last link to it ended less than LINK_HIDES_MS ago.
  _hiddenByLink(uuid) {
    if (this._peripheral && this._linkedUuid === uuid) return true;
    const ended = this._linkEndedAt.get(uuid);
    return ended !== undefined && Date.now() - ended < LINK_HIDES_MS;
  }

  // The stored bridge was out of reach once more (a connect to it failed, or
  // a scan did not show it), unless a scan or connect says nothing about it
  // just now (_hiddenByLink).
  _bridgeMissed() {
    if (!this._storedUuid || this._hiddenByLink(this._storedUuid)) return;
    if (!this._storedGone) this._storedGone = { since: Date.now(), times: 0 };
    this._storedGone.times += 1;
  }

  // Out of reach BRIDGE_GONE_TIMES times over at least BRIDGE_GONE_MS.
  _bridgeGone() {
    const gone = this._storedGone;
    return !!gone && gone.times >= BRIDGE_GONE_TIMES && Date.now() - gone.since >= BRIDGE_GONE_MS;
  }

  // The node the commands go to now (uuid) is stored as the bridge when none
  // is stored, when the stored one was in the same scan (a choice by signal,
  // storedSeen), or, once uuid carries a link (proven), when the stored one
  // has been out of reach long enough; otherwise the stored bridge stays,
  // also across a restart, and the log says so unless quiet.
  _storeBridge(uuid, { storedSeen = false, proven = false, quiet = false } = {}) {
    if (uuid === this._storedUuid) return;
    if (this._storedUuid && !storedSeen && !(proven && this._bridgeGone())) {
      if (quiet) return;
      const gone = this._storedGone;
      const name = this._nodeNameFor({ uuid: this._storedUuid }) || this._bridgeNameFor({ uuid: this._storedUuid }) || lastFour(this._storedUuid);
      this._status(`the stored bridge stays ${name}: out of reach ${gone ? gone.times : 0} of ${BRIDGE_GONE_TIMES} times, `
        + `${gone ? Math.round((Date.now() - gone.since) / 1000) : 0} of ${BRIDGE_GONE_MS / 1000} s`);
      return;
    }
    this._storedUuid = uuid;
    this._storedGone = null;
    this.homey.settings.set('bridgeUuid', uuid);
  }

  // RSSI with 8 dB hysteresis: keep the current bridge unless another node is
  // clearly stronger. Stores the choice. `sg` is sorted strongest first.
  _pickBridge(sg) {
    const best = sg[0];
    const current = this._preferredUuid
      ? sg.find((a) => a.uuid === this._preferredUuid)
      : null;
    const bestRssi = Number(best.rssi);
    const currentRssi = current ? Number(current.rssi) : -999;
    const chosen = current && Number.isFinite(currentRssi)
      && (!Number.isFinite(bestRssi) || bestRssi < currentRssi + 8)
      ? current
      : best;

    // The stored bridge seen is not out of reach; one not seen is, unless the
    // scan says nothing about it (_bridgeMissed).
    const storedSeen = !!this._storedUuid && sg.some((a) => a.uuid === this._storedUuid);
    if (storedSeen) this._storedGone = null;
    else this._bridgeMissed();
    if (chosen.uuid !== this._preferredUuid) {
      // By name, also for a bridge that is not @ND, so the log says which one.
      const name = this._nodeNameFor(chosen) || this._bridgeNameFor(chosen);
      // The bridge not in the scan while Homey is, or just was, connected to
      // it: the scan says nothing about it. No bridge is changed; the node
      // chosen carries this link only.
      if (!current && this._preferredUuid && this._hiddenByLink(this._preferredUuid)) {
        this._status(`${name || lastFour(chosen.uuid)} ${chosen.rssi} dBm for this link only: the bridge is not in the scan, `
          + 'but Homey is or was just connected to it');
        return chosen;
      }
      this._preferredUuid = chosen.uuid;
      this._preferredFails = 0;
      this._preferredLate = 0;
      this._status(`bridge selected by RSSI: ${name || lastFour(chosen.uuid)} ${chosen.rssi} dBm`);
      this._storeBridge(chosen.uuid, { storedSeen });
      this.app.bridgeChanged();
    } else if (this._storedUuid && chosen.uuid !== this._storedUuid && this._peripheral && this._linkedUuid === chosen.uuid) {
      // Another node carries the commands, and the link is to it now, while
      // the stored bridge is away: stored once that one has been out of reach
      // long enough, silently.
      this._storeBridge(chosen.uuid, { storedSeen, proven: true, quiet: true });
    }
    return chosen;
  }

  async _findPreferredAdvertisement(label = 'preferred') {
    if (!this._preferredUuid) return null;
    try {
      await this._releaseRadio('find');
      const findStartedAt = Date.now();
      let adv;
      try {
        adv = await this.homey.ble.find(this._preferredUuid);
      } finally {
        this._clockAdd('findMs', Date.now() - findStartedAt, 'finds');
      }
      if (adv && adv.connectable !== false) {
        this._cacheAdv(adv.uuid, adv);
        if (!this._held) this._reportScanSignal([adv]);
        this._status(`${label} find(): ${adv.localName || lastFour(adv.uuid)} rssi=${adv.rssi}`);
        return adv;
      }
    } catch (err) {
      this.log(`${label} find() miss: ${err.message || err}`);
    }
    return null;
  }

  _assertConnectionAlive(peripheral, myConnNo, stage) {
    if (this._peripheral !== peripheral) {
      const err = new Error(`Peripheral disconnected during ${stage}`);
      err.code = 'SG_LINK_DROPPED';
      throw err;
    }
    if (myConnNo !== this._connNo) {
      const err = new Error(`Connection generation changed during ${stage}`);
      err.code = 'SG_LINK_DROPPED';
      throw err;
    }
  }

  async _ensureConnected(options = {}) {
    const fastPreferred = options.fastPreferred === true;
    const abortOnTx = options.abortOnTx === true;
    const preferredOnly = options.preferredOnly === true;
    const singleRound = options.singleRound === true;
    const pinPreferred = options.pinPreferred === true;
    // A node to try last (a TX recovery after failed connects to it).
    const avoidUuid = options.avoidUuid || null;
    const purpose = options.purpose || 'generic';
    const tag = purpose === 'status' ? 'STATUS' : purpose === 'held' ? 'HELD' : 'TX';
    const preempted = () => abortOnTx && this._txPending > 0;
    const preemptError = () => {
      const e = new Error('Status connection pre-empted by user TX');
      e.code = 'SG_STATUS_PREEMPTED';
      return e;
    };
    // Status listening needs notifications; user TX does not. Skipping the
    // notification subscriptions on a cold TX connection removes a slow and
    // failure-prone GATT step before the first write.
    const needNotifications = this._held || options.needNotifications !== false;
    if (this._disconnecting) await this._disconnecting.catch(() => {});
    if (this._shuttingDown) throw new Error('App is shutting down');
    if (this._peripheral && this._char8003 && this._char8004) {
      this.log(`CONN reuse #${this._connNo} t=+${this._elapsed()}ms stage=${this._stage}`);
      return;
    }
    if (this._connecting) return this._connecting;

    this._connectingPurpose = purpose;
    this._connecting = (async () => {
      const deadline = Date.now() + CONNECT_WINDOW_MS;
      let lastError = null;
      let fastCacheTried = false;
      let preferredRefreshTried = false;

      while (Date.now() < deadline) {
        if (preempted()) throw preemptError();
        let cands;
        if (fastPreferred && this._preferredUuid) {
          const cached = this._cachedAdv(this._preferredUuid);
          if (cached) {
            fastCacheTried = true;
            cands = [cached];
            // Not one that find() or a scan gave this command just now.
            if (this._txClock && !this._txClock.finds && !this._txClock.scans) this._txClock.cached = true;
            this._status(`${tag} fast bridge: ${cached.localName || lastFour(cached.uuid)} (cached advertisement)`);
          } else {
            // First ask Homey for the already-known preferred UUID. find()
            // is normally much cheaper than a full discover() and also gives
            // us a fresh BleAdvertisement object after a stale cached object.
            let refreshed = await this._findPreferredAdvertisement(
              `${tag} preferred`
            );
            preferredRefreshTried = true;
            if (!refreshed) {
              let advs = [];
              try {
                advs = await this._scan('discover');
              } catch (err) {
                this.error(`discover refresh failed: ${err.message || err}`);
              }
              const sg = this._bridgeNodes(advs);
              for (const adv of sg) this._cacheAdv(adv.uuid, adv);
              if (!this._held) this._reportScanSignal(sg);
              refreshed = sg.find((a) => a.uuid === this._preferredUuid) || null;
              // Preferred node not visible this round. Background status reaches
              // both lamps through ANY node (it is a mesh), so fall back to the
              // strongest reachable SG node instead of failing the whole poll.
              if (!refreshed && purpose === 'status' && sg.length) {
                const bestSg = [...sg]
                  .sort((a, b) => (Number(b.rssi) || -999) - (Number(a.rssi) || -999))[0];
                if (bestSg) {
                  refreshed = bestSg;
                  this._status(`STATUS fallback bridge: ${bestSg.localName || lastFour(bestSg.uuid)} rssi=${bestSg.rssi}`);
                }
              }
            }
            cands = refreshed ? [refreshed] : [];
            fastCacheTried = true;
            if (refreshed) {
              this._status(`${tag} refreshed bridge: ${refreshed.localName || lastFour(refreshed.uuid)}`);
            }
          }
        } else if (pinPreferred && fastCacheTried) {
          cands = [];
        } else {
          cands = await this._candidates();
          if (avoidUuid) cands = [...cands.filter((a) => a.uuid !== avoidUuid), ...cands.filter((a) => a.uuid === avoidUuid)];
        }

        if (preferredOnly && cands.length) {
          const preferred = this._preferredUuid
            ? cands.find((a) => a.uuid === this._preferredUuid)
            : null;
          cands = [preferred || cands[0]];
        }

        if (preempted()) throw preemptError();

        if (!cands.length) {
          lastError = new Error(pinPreferred
            ? 'Preferred SG bridge unavailable'
            : 'No SG bridge node in range');
          if (pinPreferred || singleRound) break;
          await this._sleep(RETRY_DELAY_MS);
          continue;
        }

        // While the best node answers, skip nodes that are much weaker, and give
        // the best one more try after it dropped the link.
        const bestRssi = Number(cands[0] && cands[0].rssi);
        const bestRssiKnown = Number.isFinite(bestRssi) && bestRssi < 0;
        let bestAnswered = false;
        let bestRetried = false;
        for (let i = 0; i < cands.length; i += 1) {
          const adv = cands[i];
          if (Date.now() >= deadline) break;
          if (preempted()) throw preemptError();
          const rssi = Number(adv.rssi);
          if (i > 0 && bestAnswered && bestRssiKnown && Number.isFinite(rssi) && rssi < 0
            && rssi < bestRssi - WEAK_FALLBACK_DB) {
            this._status(`skipping ${this._nodeNameFor(adv) || lastFour(adv.uuid)} (${rssi} dBm): more than ${WEAK_FALLBACK_DB} dB weaker than a bridge that still answers`);
            continue;
          }
          let answered = false;
          let attemptStartedAt = null;
          // The command's clock when this round is its own (below).
          let ownClock = null;
          try {
            this._stage = 'connecting';
            this.log(`CONN begin via ${adv.localName} (${lastFour(adv.uuid)}) rssi=${adv.rssi}`);
            attemptStartedAt = Date.now();
            // For the line of a link through a later node (_linkLine).
            const lastEndedAt = this._linkEndedAt.get(adv.uuid);

            const sinceHangup = Date.now() - (this._hangupAt || 0);
            // The first connect in a command through a later node has
            // LATER_FIRST_CONNECT_TIMEOUT_MS; any other the limits as before.
            // A first generation node is as before. Only a round the TX queue
            // started is the command's own: a held or status link that
            // connects while a command waits has the limits as before, and
            // leaves the command's first connect to it.
            const later = this._isLaterNode(adv);
            ownClock = purpose === 'tx' || purpose === 'tx-recovery' ? this._txClock : null;
            const firstInCommand = !!ownClock && !ownClock.connectBegun;
            if (ownClock) {
              ownClock.connectBegun = true;
              ownClock.connects += 1;
            }
            let connectMs = sinceHangup < AFTER_HANGUP_WINDOW_MS ? CONNECT_AFTER_HANGUP_TIMEOUT_MS : CONNECT_TIMEOUT_MS;
            if (later && firstInCommand) connectMs = LATER_FIRST_CONNECT_TIMEOUT_MS;
            const peripheral = await this._connectWithTimeout(adv, connectMs, later ? (this._bridgeNameFor(adv) || lastFour(adv.uuid)) : null);
            // Below 0 after a clock set back meanwhile: unknown (_linkLine).
            const connectTook = Date.now() - attemptStartedAt;
            answered = true;
            if (i === 0) bestAnswered = true;
            this._peripheral = peripheral;
            this._cacheAdv(adv.uuid, adv);
            this._linkedUuid = adv.uuid;
            this._knownAdvs.set(adv.uuid, adv);
            if (adv.uuid === this._storedUuid) this._storedGone = null;
            else if (adv.uuid === this._preferredUuid) this._storeBridge(adv.uuid, { proven: true, quiet: true });

            this._bridgeLocalName = this._nodeNameFor(adv);
            const nodeMatch = this._bridgeLocalName.match(/@ND([0-9A-Fa-f]{4})/);
            this._bridgeNodeId = nodeMatch ? parseInt(nodeMatch[1], 16) : null;

            this._connNo += 1;
            this._connStartedAt = Date.now();
            const myConnNo = this._connNo;
            this._stage = 'connected';
            // Through a later node: its own age limit (_txAgeLimit), 8005
            // read (_startParamReads) and a line when it ends (_linkLine).
            this._viaLater = this._isLaterNode(adv);
            const bridgeName = this._viaLater ? this._bridgeNameFor(adv) : null;
            this._laterName = this._viaLater ? (bridgeName || lastFour(adv.uuid)) : '';
            this._char8005 = null;
            this._linkStats = this._viaLater ? {
              connNo: myConnNo,
              name: this._laterName,
              sinceLastMs: lastEndedAt ? attemptStartedAt - lastEndedAt : null,
              connectMs: connectTook,
              serviceMs: null,
              readyMs: null,
              listening: false,
              has8005: false,
              frames: 0,
              senders: new Set(),
              others: 0,
              othersLastAt: null,
              bridgeName,
            } : null;
            this.log(`CONN connected #${myConnNo} t=+0ms`);

            // Homey can reuse the same BlePeripheral/EventEmitter object across
            // reconnects. Remove our previous disconnect listener before adding
            // the new one; otherwise listeners accumulate and Node eventually
            // raises MaxListenersExceededWarning.
            this._removeDisconnectListener();
            const onDisconnect = () => {
              if (myConnNo !== this._connNo || this._peripheral !== peripheral) return;
              this._disconnectPeripheral = null;
              this._disconnectListener = null;
              const elapsed = this._connStartedAt ? Date.now() - this._connStartedAt : -1;
              this._hangupAt = Date.now();
              this.error(
                `REMOTE DISCONNECT #${myConnNo} t=+${elapsed}ms ` +
                `stage=${this._stage}`
              );

              // The dimmer hung up. The SDK tidies up inside the app but does not
              // tell Homey's core, which keeps the peripheral marked as in use
              // by this app until disconnect() is called. Call it.
              if (this._peripheral === peripheral) {
                this._disconnect('remote-hangup').catch((err) => {
                  this.error(`disconnect after hang-up failed: ${err.message || err}`);
                });
              }
            };
            this._disconnectPeripheral = peripheral;
            this._disconnectListener = onDisconnect;
            peripheral.once('disconnect', onDisconnect);

            // If a user command arrived while a background status connect was
            // in flight, stop here before spending the rest of the node's short
            // ~10s GATT lifetime on status service discovery. TX will reconnect
            // immediately using the cached preferred bridge.
            if (preempted()) {
              await this._disconnect('status-preempted-after-connect');
              throw preemptError();
            }

            await this._sleep(POST_CONNECT_DELAY_MS);
            if (preempted()) {
              await this._disconnect('status-preempted-before-service');
              throw preemptError();
            }

            this._stage = 'get-service';
            this.log(`GATT getService FEF1 #${myConnNo} t=+${this._elapsed()}ms`);
            const serviceFrom = this._elapsed();
            const service = await this._gattStep(peripheral.getService(SERVICE_UUID), 'getService FEF1');
            if (this._linkStats && this._linkStats.connNo === myConnNo) this._linkStats.serviceMs = this._elapsed() - serviceFrom;
            this._assertConnectionAlive(peripheral, myConnNo, 'service discovery');
            if (!service) throw new Error('FEF1 service not found');
            if (preempted()) {
              await this._disconnect('status-preempted-after-service');
              throw preemptError();
            }
            this.log(`GATT gotService FEF1 #${myConnNo} t=+${this._elapsed()}ms`);

            this._stage = 'discover-chars';
            this.log(`GATT discover 8003/8004 #${myConnNo} t=+${this._elapsed()}ms`);
            // 8005 only through a later node (_startParamReads).
            const wanted = this._viaLater ? [CHAR_8003, CHAR_8004, CHAR_8005] : [CHAR_8003, CHAR_8004];
            const chars = await this._gattStep(service.discoverCharacteristics(wanted), 'discover characteristics');
            this._assertConnectionAlive(peripheral, myConnNo, 'characteristic discovery');
            this._char8003 = chars.find((c) => c.uuid === CHAR_8003);
            this._char8004 = chars.find((c) => c.uuid === CHAR_8004);
            this._char8005 = this._viaLater ? (chars.find((c) => c.uuid === CHAR_8005) || null) : null;
            if (!this._char8003 || !this._char8004) {
              throw new Error('CSRmesh characteristics 8003/8004 missing');
            }
            if (preempted()) {
              await this._disconnect('status-preempted-after-chars');
              throw preemptError();
            }
            this.log(
              `GATT chars ready #${myConnNo} t=+${this._elapsed()}ms ` +
              `8003=${this._char8003.uuid} 8004=${this._char8004.uuid}`
            );

            // The dimmer counts its ten seconds from the connect, and
            // subscribing can take another second or more, so on a held link,
            // on one opened for a request that listens for an answer, and on a
            // status poll's link, the first heartbeat goes now, before the
            // subscription, and the chain starts here, so the dimmer does not
            // hang up a link that is subscribed (after such a hang-up, Homey
            // was seen to hand over every notification once more, until it
            // restarted). On a held or listening link _sendNow writes no
            // second one (_heartbeatConnNo). On a status poll's link the chain
            // lasts while the poll listens (_linkInUse); a command sent on it
            // writes its own first one.
            const listening = needNotifications && (purpose === 'tx' || purpose === 'tx-recovery');
            const kept = this._held || listening;
            if ((kept || purpose === 'status') && this._canHeartbeat()) {
              if (kept) this._heartbeatConnNo = myConnNo;
              await this._writeHeartbeat().catch((err) => {
                this.log(`first heartbeat failed #${myConnNo}: ${err.message || err}`);
              });
              // The chain starts here, also if that one failed on a live link.
              if (this._peripheral && myConnNo === this._connNo) this._startHeartbeat(myConnNo);
            }

            if (needNotifications && !this._notifySubscribed) {
              try {
                this._stage = 'subscribe-8004';
                const generation = ++this._notifyGeneration;
                this.log(`GATT subscribe 8004 BEGIN #${myConnNo} t=+${this._elapsed()}ms`);
                const onFrag = (src, data) => {
                  if (generation !== this._notifyGeneration) return;
                  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data || []);
                  const hex = buf.toString('hex');
                  const key = src + ':' + hex;
                  if (key === this._lastFragKey) { this._fragRepeat = (this._fragRepeat || 0) + 1; return; }
                  if (this._lastFragKey && this._fragRepeat) {
                    this.log(`RX ${this._lastFragSrc} (x${this._fragRepeat + 1} repeats collapsed)`);
                  }
                  this._lastFragKey = key; this._lastFragSrc = src; this._fragRepeat = 0;
                  this.log(`RX ${src} #${myConnNo} t=+${this._elapsed()}ms len=${buf.length} hex=${hex} CHANGED`);
                  this._rxFeed(buf);
                };
                await this._gattStep(this._char8004.subscribeToNotifications((d) => onFrag('8004', d)), 'subscribe 8004');
                this._subscribedChars.push(this._char8004);
                this._assertConnectionAlive(peripheral, myConnNo, '8004 notification subscription');
                this._notifySubscribed = true;
                this.log(`GATT subscribe 8004 OK #${myConnNo} t=+${this._elapsed()}ms`);
                this._startKeyCheck();

                // 8003 notification support is diagnostic only. Its failure is
                // harmless, but a physical disconnect while trying it is not.
                try {
                  await this._gattStep(this._char8003.subscribeToNotifications((d) => onFrag('8003', d)), 'subscribe 8003');
                  this._subscribedChars.push(this._char8003);
                  this._assertConnectionAlive(peripheral, myConnNo, '8003 diagnostic subscription');
                  this.log(`GATT subscribe 8003 OK (diag) #${myConnNo}`);
                } catch (e) {
                  // A subscription that timed out lets the link go, as any.
                  if (this._peripheral !== peripheral || (e && e.code === 'SG_GATT_TIMEOUT')) throw e;
                  this.log(`GATT subscribe 8003 not supported (diag): ${e.message || e}`);
                }
              } catch (err) {
                this.error(
                  `GATT subscribe 8004 FAIL #${myConnNo} t=+${this._elapsed()}ms: ` +
                  `${err.message || err}`
                );
                // Status without a live 8004 subscription is not a usable
                // connection. Do not fall through and falsely log CONN ready.
                throw err;
              }
            }

            // TX may arrive while subscribeToNotifications() is in flight.
            // Re-check here as well; otherwise a cancelled STATUS setup could
            // still mark itself ready after TX has already torn it down.
            if (preempted()) {
              if (this.isActive()) await this._disconnect('status-preempted-after-subscribe');
              throw preemptError();
            }

            this._assertConnectionAlive(peripheral, myConnNo, 'connection setup');
            this._stage = 'ready';
            // How long this link took to become usable; see _ensureTxConnected().
            this._readyAgeMs = this._elapsed();
            this.log(`CONN ready #${myConnNo} t=+${this._elapsed()}ms via ${adv.localName}`);
            if (this._linkStats && this._linkStats.connNo === myConnNo) {
              this._linkStats.readyMs = this._readyAgeMs;
              this._linkStats.listening = this._notifySubscribed;
              this._linkStats.has8005 = !!this._char8005;
            }
            this._startParamReads(myConnNo);
            this._clockAdd('connectMs', Date.now() - attemptStartedAt, 'attempts');
            if (avoidUuid && adv.uuid === this._preferredUuid && adv.uuid !== avoidUuid) {
              this._preferredFails = 0;
            } else if (avoidUuid && adv.uuid !== avoidUuid) {
              const failed = this._preferredFails;
              this._preferredUuid = adv.uuid;
              this._preferredFails = 0;
              this._preferredLate = 0;
              this._status(`bridge after ${failed} failed connects to the one before: ${this._nodeNameFor(adv) || this._bridgeNameFor(adv) || lastFour(adv.uuid)}`);
              this._storeBridge(adv.uuid, { proven: true });
              this.app.bridgeChanged();
            } else if (adv.uuid === this._preferredUuid) {
              this._preferredFails = 0;
            }
            return;
          } catch (err) {
            lastError = err;
            if (attemptStartedAt !== null) this._clockAdd('connectMs', Date.now() - attemptStartedAt, 'attempts');
            if (err && err.code === 'SG_CONNECT_TIMEOUT' && ownClock) ownClock.connectTimeouts += 1;
            if (adv.uuid === this._preferredUuid && !(err && err.code === 'SG_STATUS_PREEMPTED')) {
              this._preferredFails += 1;
              this._preferredFailedAt = Date.now();
              if (adv.uuid === this._storedUuid) this._bridgeMissed();
            }
            // If a cached advertisement failed before a usable connection was
            // established, discard it. The next complete-packet retry will do
            // one fresh discovery for this same preferred bridge only.
            if (fastPreferred && this._preferredUuid && adv.uuid === this._preferredUuid) {
              const cached = this._cachedAdv(this._preferredUuid);
              if (cached === adv) this._uncacheAdv(this._preferredUuid);
            }
            if (err && err.code === 'SG_STATUS_PREEMPTED') {
              if (this.isActive()) await this._disconnect('status-preempted');
              throw err;
            }
            const attemptTook = attemptStartedAt !== null ? Date.now() - attemptStartedAt : 0;
            this.error(
              // How long this attempt took, from its connect; unknown after a
              // clock set back meanwhile.
              `CONN attempt failed ${attemptTook >= 0 ? `t=+${attemptTook}ms` : 't=unknown'} stage=${this._stage}: ` +
              `${err.message || err}`
            );
            await this._disconnect('connect-failure');
            if (i === 0 && answered && !bestRetried && Date.now() + RETRY_STRONG_AFTER_MS < deadline) {
              bestRetried = true;
              this._status(`${this._nodeNameFor(adv) || lastFour(adv.uuid)} answered but dropped the link; one more try in ${RETRY_STRONG_AFTER_MS / 1000}s`);
              for (let waited = 0; waited < RETRY_STRONG_AFTER_MS && !preempted(); waited += 250) {
                await this._sleep(250);
              }
              i -= 1;
              continue;
            }
            if (!singleRound) await this._sleep(RETRY_DELAY_MS);
          }
        }

        // Background status gets one preferred-node connection attempt. TX is
        // different: if its cached preferred advertisement failed, allow exactly
        // one fresh discovery of that SAME preferred bridge before giving up.
        // This lets one queued command repair a stale cache while every command
        // behind it simply waits for that recovery and can reuse the connection.
        if (singleRound) break;
        if (pinPreferred && preferredRefreshTried) break;
      }
      throw lastError || new Error('Could not establish CSRmesh bridge');
    })();

    try {
      return await this._connecting;
    } finally {
      this._connecting = null;
      this._connectingPurpose = null;
    }
  }


  async _enterTxRecoveryCooldown() {
    const now = Date.now();
    this._txRecoveryCooldownUntil = Math.max(
      this._txRecoveryCooldownUntil || 0,
      now + GLOBAL_RECOVERY_COOLDOWN_MS
    );

    if (this.isActive()) {
      try { await this._disconnect('tx-global-recovery-cooldown'); }
      catch (err) { this.error(`TX cooldown disconnect failed: ${err.message || err}`); }
    }

    if (this._txRecoveryCooldownPromise) return this._txRecoveryCooldownPromise;

    this._txRecoveryCooldownPromise = (async () => {
      while (Date.now() < this._txRecoveryCooldownUntil) {
        await this._sleep(Math.max(1, this._txRecoveryCooldownUntil - Date.now()));
      }
      this._status('TX global recovery cooldown ended; retrying latest desired queue');
    })();

    try {
      await this._txRecoveryCooldownPromise;
    } finally {
      this._txRecoveryCooldownPromise = null;
    }
  }

  async _recoverPreferredTxConnection({ listen = false } = {}) {
    if (this._txRecoveryPromise) {
      this.log('TX recovery: waiting for existing recovery owner');
      return this._txRecoveryPromise;
    }

    this._txRecoveryPromise = (async () => {
      let lastError = null;

      if (this.isActive()) {
        await this._disconnect('tx-recovery-start');
      }

      if (this._preferredUuid) this._uncacheAdv(this._preferredUuid);

      for (let attempt = 1; attempt <= RECOVERY_DISCOVER_ATTEMPTS; attempt += 1) {
        // The preferred node failed too often in a row: the others now.
        if (this._preferredFailing()) {
          try {
            await this._recoverThroughOthers(listen);
            return;
          } catch (err) {
            lastError = err;
            this.error(`TX recovery through the other nodes failed: ${err.message || err}`);
            continue;
          }
        }
        this.log(`TX recovery owner: preferred find/discovery ${attempt}/${RECOVERY_DISCOVER_ATTEMPTS}`);
        let preferred = await this._findPreferredAdvertisement('TX recovery');
        let sg = preferred ? [preferred] : [];

        if (!preferred) {
          let advs = [];
          try {
            advs = await this._scan('discover');
          } catch (err) {
            lastError = err;
            this.error(`TX recovery discover ${attempt} failed: ${err.message || err}`);
          }

          sg = this._bridgeNodes(advs);
          for (const adv of sg) this._cacheAdv(adv.uuid, adv);
          if (!this._held) this._reportScanSignal(sg);
          preferred = this._preferredUuid
            ? sg.find((a) => a.uuid === this._preferredUuid)
            : null;
        }

        if (!preferred && this._preferredUuid === this._storedUuid) this._bridgeMissed();
        // No node in the scan to carry the command: the preferred node's last
        // known advertisement, unless a connect to it failed in this command
        // already. Never ahead of another node, so never slower than without.
        const known = this._knownAdvs.get(this._preferredUuid);
        if (!preferred && !sg.length && known && !(this._txClock && this._preferredFailedAt >= this._txClock.startedAt)) {
          preferred = known;
          this._status('TX recovery: no node in the scan; the bridge\'s last known advertisement');
        }
        // Fall back to the strongest reachable SG node whenever the preferred
        // node is not visible right now (either never stored, or stored but
        // currently out of range). It is a mesh: any node reaches both lamps,
        // so TX must not fail just because one specific node went quiet. This
        // also updates the preferred pin to the node we can actually hear; it
        // is stored as the bridge only when _storeBridge allows.
        if (!preferred && sg.length) {
          sg.sort((a, b) => (Number(b.rssi) || -999) - (Number(a.rssi) || -999));
          preferred = sg[0];
          if (preferred.uuid !== this._preferredUuid) {
            this._preferredUuid = preferred.uuid;
            this._preferredFails = 0;
            this._preferredLate = 0;
            this._status(`TX recovery fallback to strongest reachable: ${preferred.localName || lastFour(preferred.uuid)} rssi=${preferred.rssi}`);
            this._storeBridge(preferred.uuid);
            this.app.bridgeChanged();
          }
        }

        if (!preferred) {
          lastError = new Error('Preferred SG bridge unavailable');
        } else {
          this._cacheAdv(preferred.uuid, preferred);
          this._status(`TX recovery found bridge: ${preferred.localName || lastFour(preferred.uuid)} rssi=${preferred.rssi}`);
          try {
            // One connection attempt only. Recovery itself owns any further
            // discovery retries so _ensureConnected cannot start a second scan.
            await this._ensureConnected({
              fastPreferred: true,
              needNotifications: listen,
              purpose: 'tx-recovery',
              pinPreferred: true,
              singleRound: true,
            });
            if (this._elapsed() >= MAX_READY_AGE_MS) {
              const age = this._elapsed();
              this._status(`TX recovery GATT ready too late at ${age}ms; rejecting link`);
              this._countLate(false);
              await this._disconnect('tx-recovery-ready-too-old');
              throw new Error(`SG recovery GATT ready too late (${age}ms)`);
            }
            return;
          } catch (err) {
            lastError = err;
            this._uncacheAdv(preferred.uuid);
            this.error(`TX recovery connect ${attempt} failed: ${err.message || err}`);
          }
        }

        // That was the second failure in a row: the others in the same round.
        if (this._preferredFailing()) {
          try {
            await this._recoverThroughOthers(listen);
            return;
          } catch (err) {
            lastError = err;
            this.error(`TX recovery through the other nodes failed: ${err.message || err}`);
          }
        }
      }

      const failure = lastError || new Error('Could not recover preferred SG bridge');
      failure.code = 'SG_RECOVERY_FAILED';
      throw failure;
    })();

    try {
      return await this._txRecoveryPromise;
    } finally {
      this._txRecoveryPromise = null;
    }
  }

  // A TX recovery after PREFERRED_FAILS_BEFORE_OTHERS failed connects in a
  // row to the preferred node: one round through the nodes a scan finds
  // (_candidates), that node last. The node that connects becomes the
  // preferred one (_ensureConnected, avoidUuid).
  async _recoverThroughOthers(listen) {
    this._status(`TX recovery: the preferred bridge ${this._failedText()}; trying the nodes a scan finds, that one last`);
    await this._ensureConnected({
      needNotifications: listen,
      purpose: 'tx-recovery',
      singleRound: true,
      avoidUuid: this._preferredUuid,
    });
    if (this._elapsed() >= MAX_READY_AGE_MS) {
      const age = this._elapsed();
      this._status(`TX recovery GATT ready too late at ${age}ms; rejecting link`);
      this._countLate(false);
      await this._disconnect('tx-recovery-ready-too-old');
      throw new Error(`SG recovery GATT ready too late (${age}ms)`);
    }
  }

  async _preemptStatusForTx() {
    // A Homey command must never inherit or await an in-flight STATUS GATT
    // setup as if it were a TX connection. Homey cannot cancel adv.connect(),
    // getService() or subscribeToNotifications(), so invalidate the status
    // generation, tear down any peripheral that already exists, then wait for
    // the old status _connecting promise to settle and be cleared. Only after
    // that may TX establish/reuse its own connection. The desired TX queue is
    // untouched while this happens, so OFF/latest-wins values cannot be lost.
    if (!this._connecting || this._connectingPurpose !== 'status') return;

    const statusConnecting = this._connecting;
    this._statusGeneration += 1;
    this._status('TX pre-empting in-flight status connection; waiting for status connect to settle');

    if (this._peripheral) {
      try {
        await this._disconnect('tx-preempt-status-connecting');
      } catch (err) {
        this.error(`TX status pre-emption disconnect failed: ${err.message || err}`);
      }
    }

    try {
      await statusConnecting;
    } catch (err) {
      // SG_STATUS_PREEMPTED / disconnect errors are expected here. TX owns the
      // next connection attempt, so do not turn them into a user-command error.
    }

    // _connecting is the inner connection promise; the outer _ensureConnected
    // finally block clears it immediately after that promise settles. Yield a
    // few ticks so TX cannot accidentally receive the just-cancelled promise.
    for (let i = 0; i < 50 && this._connecting === statusConnecting; i += 1) {
      await this._sleep(10);
    }
    if (this._connecting === statusConnecting) {
      // Defensive escape hatch. The status generation is already invalid and
      // any peripheral has been disconnected, so this stale owner must not
      // block interactive TX indefinitely.
      this.error('TX pre-emption: stale status _connecting owner did not clear; releasing it');
      this._connecting = null;
      this._connectingPurpose = null;
    }
  }

  async _ensureTxConnected({ listen = false } = {}) {
    // First separate interactive TX from any background status GATT setup.
    // This fixes the case where OFF arrived during subscribe-8004 and then
    // waited forever on the cancelled status _connecting promise.
    await this._preemptStatusForTx();

    // Guard 1: never START another complete CSRmesh packet on an already-old
    // ready connection. This is only checked between packets, on a link that
    // is not held (no heartbeat, see _canHoldLink). Through a bridge without
    // the heartbeat, nothing more came in or went out from other devices
    // after about 8 to 10 s from the connect, while the bridge itself still
    // answered (one bridge, two links). A link that still listens is rolled
    // when that listening is over, or at MAX_LISTEN_CONN_AGE_MS, the sooner;
    // that limit is assumed, and an answer later than it is lost on a link
    // that would have lasted longer. The next packet goes on a new link. A
    // link that went, or became held, meanwhile is not let go here; an app
    // shutting down meanwhile connects nothing. Through a later node the
    // limit is MAX_READY_AGE_MS from the connect (_txAgeLimit; assumed, not
    // tried).
    if (this._peripheral && this._char8003 && this._char8004
      && !this._canHoldLink()
      && this._elapsed() >= this._txAgeLimit()) {
      const connNo = this._connNo;
      const left = this._listening()
        ? Math.max(0, Math.min(this.listenLeftMs(), MAX_LISTEN_CONN_AGE_MS - this._elapsed()))
        : 0;
      if (left > 0) await this._sleep(left);
      if (this._shuttingDown) throw new Error('App is shutting down');
      if (this._peripheral && this._connNo === connNo && !this._canHoldLink()) {
        this._status(`TX bridge age ${this._elapsed()}ms${left > 0 ? ` after ${left}ms more of listening` : ''}; `
          + `rolling connection before next packet; ${this._heardText()}`);
        this._countAgeRoll();
        await this._disconnect('tx-aged-before-next-packet');
      }
    }
    // A request that wants an answer needs a link that listens, subscribed
    // from the start as for a status poll. One opened for commands does not
    // listen, so it goes first.
    if (listen && this._peripheral && !this._notifySubscribed) {
      await this._disconnect('tx-needs-notifications');
    }

    // Fast path means cached advertisement ONLY. If there is no cached object,
    // go straight to the single shared recovery round instead of making a
    // hidden discover() here and then another discover() in recovery.
    const cachedPreferred = this._preferredUuid
      ? this._cachedAdv(this._preferredUuid)
      : null;

    if (this._peripheral && this._char8003 && this._char8004) {
      // Already connected and usable. The advertisement cache only matters for
      // connecting; a held link outlives it, and must not be torn down to go
      // looking for a dimmer we are talking to.
      this.log(`CONN reuse #${this._connNo} t=+${this._elapsed()}ms (held link)`);
    } else if (cachedPreferred && !this._preferredFailing()) {
      try {
        await this._ensureConnected({
          fastPreferred: true,
          needNotifications: listen,
          purpose: 'tx',
          pinPreferred: true,
          singleRound: true,
        });
      } catch (err) {
        this.error(`TX cached connect failed; handing recovery to owner: ${err.message || err}`);
        await this._recoverPreferredTxConnection({ listen });
      }
    } else {
      this._status(cachedPreferred
        ? `TX skips the cached advertisement of the preferred bridge after ${this._failedText(true)}; handing queue to recovery owner`
        : 'TX no cached preferred advertisement; handing queue to recovery owner');
      await this._recoverPreferredTxConnection({ listen });
    }

    // Guard 2 (new in 1.0.26): measure again AFTER service/characteristic
    // discovery. Logs show getService can consume 6–7 seconds. Such a link can
    // look "ready" but is already too old to trust for the first 8003 write.
    // With keep-alive on, a link is reused long after it became ready, so its
    // age says nothing; what matters is how long it took to get ready. A link
    // without the heartbeat has Guard 1's limit, from the connect, also for
    // its first packet: one that only became ready that late gets nothing.
    // Through a later node that limit is MAX_READY_AGE_MS (_txAgeLimit).
    const held = this._canHoldLink();
    const readyAge = held ? (this._readyAgeMs || 0) : this._elapsed();
    if (this._peripheral && this._char8003 && this._char8004
      && readyAge >= (held ? MAX_READY_AGE_MS : this._txAgeLimit())) {
      const age = readyAge;
      this._status(`TX GATT ready too late at ${age}ms; recycling before payload${held ? '' : `; ${this._heardText()}`}`);
      if (!held) this._countAgeRoll();
      this._countLate(false);
      await this._disconnect('tx-ready-too-old');
      await this._recoverPreferredTxConnection({ listen });

      // Recovery itself can also return a link whose GATT setup was too slow.
      // Reject it without writing; the latest-wins worker keeps the desired
      // value and retries later instead of burning a doomed packet/retry chain.
      // For a link without the heartbeat that is the shared recovery
      // cool-down (SG_RECOVERY_FAILED), not another pair of connects at once.
      const heldNow = this._canHoldLink();
      if (!this._peripheral || !this._char8003 || !this._char8004
        || this._elapsed() >= (heldNow ? MAX_READY_AGE_MS : this._txAgeLimit())) {
        const badAge = this._elapsed();
        if (this._peripheral) this._countLate(false);
        if (this.isActive()) await this._disconnect('tx-recovery-ready-too-old');
        const failure = new Error(`SG bridge GATT ready too late (${badAge}ms)`);
        if (!heldNow) failure.code = 'SG_RECOVERY_FAILED';
        throw failure;
      }
    }
    this._countLate(true);
  }

  // The preferred node failed too often in a row, to connect or to be ready
  // in time: a TX recovery tries the others (_recoverThroughOthers).
  _preferredFailing() {
    return this._preferredFails >= PREFERRED_FAILS_BEFORE_OTHERS
      || this._preferredLate >= PREFERRED_LATE_BEFORE_OTHERS;
  }

  // Why, for the log; the lines for failed connects are as before.
  _failedText(after = false) {
    if (this._preferredFails >= PREFERRED_FAILS_BEFORE_OTHERS) {
      return after ? `${this._preferredFails} failed connects` : `failed ${this._preferredFails} connects in a row`;
    }
    return `${after ? '' : 'had '}${this._preferredLate} links in a row ready too late`;
  }

  // A link to the preferred node let go as ready too late (inTime false), or
  // one used (true), which starts the count again. Links to other nodes
  // change nothing; a new preferred node starts at 0.
  _countLate(inTime) {
    if (!this._linkedUuid || this._linkedUuid !== this._preferredUuid) return;
    this._preferredLate = inTime ? 0 : this._preferredLate + 1;
  }

  // A status poll's link to the preferred node that became ready within the
  // limit a command's link has (Guard 2) starts the count again, as a
  // command's link does. One that took longer is not counted as late: a poll
  // does not let its link go for its age.
  _countPollLink() {
    const limit = this._canHoldLink() ? MAX_READY_AGE_MS : this._txAgeLimit();
    if ((this._readyAgeMs || 0) < limit) this._countLate(true);
  }

  _cancelIdleDisconnect(why = 'by new command') {
    if (!this._disconnectTimer) return;
    this.homey.clearTimeout(this._disconnectTimer);
    this._disconnectTimer = null;
    this.log(`TX idle disconnect cancelled ${why}`);
  }

  // The link is held: "Keep dimmers connected" is on, and no pairing pause
  // (pauseForScan) runs.
  _holding() {
    return this._held && this._scanPauses === 0;
  }

  _keepAliveMs() {
    return this._holding() ? HELD_LINK_MS : KEEP_ALIVE_MS;
  }

  // How much longer the link is to be held after the last user command.
  // The heartbeat names the node it is sent through. Without that name it is
  // noise the dimmer ignores, and a link cannot be held.
  _canHeartbeat() {
    return !!this._bridgeLocalName && Number.isInteger(this._bridgeNodeId);
  }

  // A link this app can hold: with the heartbeat, or held through a later
  // node with "Keep SG LEDDim Gen2 to 4 connected (test)".
  _canHoldLink() {
    return this._canHeartbeat() || (this._holding() && this.laterHeld());
  }

  // A link is in use while it is kept alive (after a command, while a
  // request listens, the held link) and while a status poll listens on it.
  _linkInUse() {
    return this._keepAliveLeftMs() > 0 || this._statusRunning;
  }

  _keepAliveLeftMs() {
    if (this._holding()) return this._peripheral && this._canHoldLink() ? HELD_LINK_MS : 0;
    const keep = this._keepAliveMs();
    if (!this._lastUserTxAt) return 0;
    if (this._peripheral && !this._canHeartbeat()) return 0;
    // A first generation bridge listening for an answer is kept alive until
    // the answer can have come, whatever is left of the keep-alive.
    return Math.max(0, this._lastUserTxAt + keep - Date.now(), this._listenUntil - Date.now());
  }

  _scheduleIdleDisconnect(reason = 'tx-idle') {
    this._cancelIdleDisconnect();
    const connNo = this._connNo;
    // The held link is never let go after a command; the heartbeat goes on.
    // During a pairing pause a command's link is let go as without it.
    if (this._holding()) {
      if (this._peripheral) this._keepHeldAlive(connNo);
      return;
    }
    // A link that waits to be let go (_laterLetGo) is let go there.
    if (this._lettingGo()) return;
    const held = this._keepAliveLeftMs();
    // A link that sent a request stays until its answer can have come.
    const listening = Math.max(0, this._listenUntil - Date.now());
    const linger = Math.max(TX_IDLE_LINGER_MS, held, listening);
    if (held > 0) this._startHeartbeat(connNo);
    this.log(`TX queue empty; lingering ${linger}ms before disconnect #${connNo}`);
    this._disconnectTimer = this.homey.setTimeout(() => {
      this._disconnectTimer = null;
      if (this._txPending > 0 || this._desiredTx.size > 0) return;
      if (!this.isActive() || connNo !== this._connNo) return;
      if (held > 0) this._status(`keep-alive over; releasing link #${connNo} after ${Math.round(this._elapsed() / 1000)}s and ${this._heartbeats} heartbeat(s)`);
      this._disconnect(reason).catch((err) => this.error(`${reason} disconnect failed: ${err.message || err}`));
    }, linger);
  }

  // What keeps a held link up: the heartbeat through a first generation
  // node, as before; through a later node, the reads of 8005
  // (_startParamReads); else nothing.
  _keepHeldAlive(connNo) {
    if (this._canHeartbeat()) this._startHeartbeat(connNo);
  }

  // The node chosen for the held link through a later node is forgotten,
  // also the stored one, so the next link comes from a scan that chooses and
  // stores a first generation node (_bridgeNodes keeps to @ND).
  _forgetLaterBridge() {
    this._preferredUuid = null;
    this._preferredFails = 0;
    this._preferredLate = 0;
    this._storedUuid = null;
    this._storedGone = null;
    this.homey.settings.set('bridgeUuid', null);
  }

  // The link up goes through a first generation node, and that node is the
  // stored bridge.
  _firstGenerationBridgeUp() {
    return !!this._peripheral && !this._viaLater && !!this._linkedUuid && this._linkedUuid === this._storedUuid;
  }

  // A first generation dimmer came while the link through a later node was
  // held: the node chosen before is forgotten, and that link is let go
  // (_laterLetGo); the next one is held by the first generation rules. A
  // link through a first generation node is kept, and the stored bridge
  // too when it is that node.
  _letGoForFirstGeneration() {
    if (!this._firstGenerationBridgeUp()) this._forgetLaterBridge();
    if (!this._peripheral || !this._viaLater) return;
    const name = this._laterName || lastFour(this._linkedUuid || '');
    this._status(`held link #${this._connNo} via ${name}: a first generation dimmer is here now; letting go of the link `
      + 'through a later node, and holding the next one by the first generation rules');
    this._laterLetGo('held-first-generation');
  }

  // A new round of the held link (_heldRun): a link waiting to be let go
  // for the round before waits no more; the new round decides.
  _newRound() {
    this._heldRun += 1;
    this._dropLetGo();
  }

  // No link waits to be let go, and its timer is stopped.
  _dropLetGo() {
    const p = this._letGo;
    this._letGo = null;
    if (p && p.timer) {
      this.homey.clearTimeout(p.timer);
      p.timer = null;
    }
  }

  // Whether the link up now waits to be let go (_laterLetGo).
  _lettingGo() {
    return !!this._letGo && this._letGo.connNo === this._connNo;
  }

  // The link up now goes through a later node and is, or was, the held one:
  // taken as it by _laterLinkReady, or, with held, up while the link is held
  // through a later node (one a command opened less than a tick ago).
  _laterLinkUp(held = false) {
    return !!this._peripheral && this._viaLater && (this._laterLink === this._connNo || (held && this._heldLater));
  }

  // How long a request written on a link still waits for its answer, 0 when
  // none does. The held link's own FF04 is not one (_sendNow). A time
  // further off than the request listens (a clock set back) is none.
  _requestWaitMs(now = Date.now()) {
    const left = this._othersListen.until - now;
    return left > 0 && left <= this._othersListen.ms ? left : 0;
  }

  // The one way a held link through a later node is let go, or given up:
  // decided in the write lane (a packet being written is finished first),
  // for the round and the link it was asked for. Another round by then
  // (turned off and on, a first generation dimmer): nothing, the new round
  // decides. Another link, or none: nothing. still() false (a deaf link
  // that heard another node meanwhile): kept, and kept(). A command queued
  // or being written, or a request waiting for its answer: not now; looked
  // at again when the command queue is empty (_letGoWhenFree), when the
  // answer can have come, and every HELD_LATER_LET_GO_RETRY_MS, with one
  // line. After HELD_LATER_LET_GO_MAX_MS of that the queue no longer counts:
  // it is let go between two packets, once no request waits for its answer;
  // the packet behind goes on a new link, not counted as a try (_sendNow).
  // After HELD_LATER_LET_GO_CAP_MS it is let go also while a request waits
  // for its answer, with a line of its own. Then before(), the disconnect
  // with reason, and, in the same round still, then(). One link waits at a
  // time; asking again replaces the one before. Assumed, not tried with a
  // device.
  _laterLetGo(reason, {
    still = null, kept = null, before = null, then = null,
  } = {}) {
    this._dropLetGo();
    if (this._shuttingDown || !this._peripheral) return;
    const p = {
      reason,
      run: this._heldRun,
      connNo: this._connNo,
      name: this._laterName || lastFour(this._linkedUuid || ''),
      still,
      kept,
      before,
      then,
      since: Date.now(),
      said: false,
      timer: null,
    };
    this._letGo = p;
    this._tryLetGo(p);
  }

  _tryLetGo(p) {
    this._inWriteLane(async () => {
      if (this._letGo !== p) return;
      if (p.connNo !== this._connNo || !this._peripheral) {
        this._letGo = null;
        return;
      }
      if (p.still && !p.still()) {
        this._letGo = null;
        if (p.kept) p.kept();
        return;
      }
      const now = Date.now();
      if (now < p.since) p.since = now; // a clock set back
      const waited = now - p.since;
      const answerMs = this._requestWaitMs(now);
      const queued = this._txBusy();
      // How much longer the queue counts, and a request's answer time.
      const queueMs = queued ? HELD_LATER_LET_GO_MAX_MS - waited : 0;
      const capMs = answerMs > 0 ? HELD_LATER_LET_GO_CAP_MS - waited : 0;
      if (queueMs > 0 || capMs > 0) {
        if (!p.said) {
          p.said = true;
          this._status(`held link #${p.connNo} via ${p.name}: to be let go (${p.reason}); waiting while a command is queued `
            + `or written, at most ${HELD_LATER_LET_GO_MAX_MS / 1000} s, or a request waits for its answer, `
            + `at most ${HELD_LATER_LET_GO_CAP_MS / 1000} s`);
        }
        const wait = Math.min(HELD_LATER_LET_GO_RETRY_MS, queueMs > 0 ? queueMs : Math.min(answerMs, capMs));
        p.timer = this.homey.setTimeout(() => {
          p.timer = null;
          if (this._letGo === p) this._tryLetGo(p);
        }, wait);
        return;
      }
      if (answerMs > 0) {
        this._status(`held link #${p.connNo} via ${p.name}: let go (${p.reason}) while a request still waits for its answer, `
          + `after ${HELD_LATER_LET_GO_CAP_MS / 1000} s without a free moment`);
      } else if (queued) {
        this._status(`held link #${p.connNo} via ${p.name}: let go (${p.reason}) between two packets, after `
          + `${Math.floor(waited / 1000)} s without a free moment`);
      }
      this._letGo = null;
      if (p.before) p.before();
      await this._disconnect(p.reason);
      if (p.run !== this._heldRun || this._shuttingDown) return;
      if (p.then) p.then();
    }).catch((err) => this.error(`letting go of the held link (${p.reason}) failed: ${err.message || err}`));
  }

  // The command queue is empty: a link waiting for that is looked at now.
  _letGoWhenFree() {
    const p = this._letGo;
    if (!p || !p.timer) return;
    this.homey.clearTimeout(p.timer);
    p.timer = null;
    this._tryLetGo(p);
  }

  // A held link through a later node that is up and not watched yet: one a
  // command opened rather than the held tick. Not one that waits to be let
  // go, and not one whose connect is still running (when it was ready is
  // not known yet).
  _laterUnwatched() {
    return this.laterHeld() && this._viaLater && !this._canHeartbeat() && !!this._peripheral && this._connecting === null
      && !(this._hearing && this._hearing.connNo === this._connNo) && !this._lettingGo();
  }

  // The held link through a later node is ready, and taken as the held one
  // (_laterLinkUp). Ready later than HELD_LATER_READY_MS after the connect:
  // let go (_laterLetGo) and linked once more at once. One that is late too
  // is kept. Kept: what it hears is watched from now.
  _laterLinkReady() {
    const connNo = this._connNo;
    this._laterLink = connNo;
    const name = this._laterName || lastFour(this._linkedUuid || '');
    if ((this._readyAgeMs || 0) > HELD_LATER_READY_MS && !this._laterRelinked) {
      this._laterRelinked = true;
      this._status(`held link #${connNo} via ${name}: ready at ${((this._readyAgeMs || 0) / 1000).toFixed(1)} s, `
        + `later than ${HELD_LATER_READY_MS / 1000} s; linking once more at once`);
      this._laterLetGo('held-later-ready-late', {
        then: () => {
          if (this._heldTimer) {
            this.homey.clearTimeout(this._heldTimer);
            this._heldTimer = null;
          }
          this._scheduleHeld(0);
        },
      });
      return;
    }
    this._laterRelinked = false;
    this._startHearing(connNo);
  }

  // A held link through a later node is ready: from now, whether it hears
  // other nodes than the bridge (_checkLaterHearing). noOneSaid: the lines
  // about no device to ask said for this link; answers: the senders heard
  // while a check listens (by what was heard, not by the clock).
  _startHearing(connNo) {
    this._stopHearing();
    this._hearing = {
      connNo, since: Date.now(), senders: new Map(), checking: false, noOneSaid: new Set(), answers: null,
    };
  }

  // The mesh ids of the devices here.
  _devicesHere() {
    const here = new Set();
    try {
      for (const device of this.app._devices()) {
        if (typeof device.getCsrMeshId === 'function') here.add(device.getCsrMeshId());
      }
    } catch { /* no devices known */ }
    return here;
  }

  _stopHearing() {
    this._hearing = null;
    if (this._hearingTimer) {
      this.homey.clearTimeout(this._hearingTimer);
      this._hearingTimer = null;
    }
  }

  // A frame from src on the held link through a later node: when it was
  // heard, whether a check was listening, and, from another node than the
  // bridge, counted for the minute.
  _noteHearing(src) {
    const hearing = this._hearing;
    if (!hearing || hearing.connNo !== this._connNo) return;
    hearing.senders.set(src, Date.now());
    if (hearing.answers) hearing.answers.add(src);
    if (src === this._laterSilent) this._laterSilent = null;
    const bridge = this._hearingBridge(hearing);
    if (bridge.kind === 'guessed') this._heldMinute.unknownBridge = true;
    else if (this._isOtherNode(bridge, src)) this._heldMinute.others += 1;
  }

  // The bridge of the held link, { kind, id, here }, looked up each time it
  // is needed: a bridge paired or deleted while the link is held is that
  // from then, and so is a device. 'here': the device here with its name.
  // 'notHere': its name is known and no device here has it, so every device
  // here is another node (id null; here: their mesh ids). 'guessed': its
  // name is not known, and the one sender heard is taken as it (id null
  // when not one).
  _hearingBridge(hearing) {
    const stats = this._linkStats && this._linkStats.connNo === hearing.connNo ? this._linkStats : null;
    const name = stats ? stats.bridgeName : null;
    if (name) {
      const id = this._meshIdOfName(name);
      return id !== null ? { kind: 'here', id } : { kind: 'notHere', id: null, here: this._devicesHere() };
    }
    const senders = [...hearing.senders.keys()];
    return { kind: 'guessed', id: senders.length === 1 ? senders[0] : null };
  }

  // Whether src is another node than the bridge (_hearingBridge).
  _isOtherNode(bridge, src) {
    if (bridge.kind === 'notHere') return bridge.here.has(src);
    return src !== bridge.id;
  }

  // When a frame from another node than the bridge was last heard on the
  // held link since from, or null.
  _otherHeardSince(hearing, from) {
    const bridge = this._hearingBridge(hearing);
    let last = null;
    for (const [src, at] of hearing.senders) {
      if (this._isOtherNode(bridge, src) && at >= from && (last === null || at > last)) last = at;
    }
    return last;
  }

  // Whether the check got an answer: a frame while it listened from another
  // node than the bridge. The bridge known by its name is looked up now (it
  // may have been paired meanwhile). With its name not known, the bridge is
  // the one guessed when the check asked (the answer of the device asked is
  // never taken as the bridge); with no sender to take as it then, a frame
  // from the device asked, or from two senders (one of them is not the
  // bridge).
  _checkAnswered(hearing, guessed, asked) {
    const bridge = guessed.kind === 'guessed' ? guessed : this._hearingBridge(hearing);
    const heard = [...(hearing.answers || [])];
    if (bridge.kind !== 'guessed' || bridge.id !== null) return heard.some((src) => this._isOtherNode(bridge, src));
    return heard.includes(asked) || heard.length >= 2;
  }

  // Deaf links in the last HELD_LATER_DEAF_WINDOW_MS. One later than now
  // (a clock set back) does not count.
  _recentDeaf(now = Date.now()) {
    this._laterDeafAt = this._laterDeafAt.filter((at) => at <= now && now - at < HELD_LATER_DEAF_WINDOW_MS);
    return this._laterDeafAt.length;
  }

  // Once a second while the held link through a later node is up, and no
  // command is queued or written: nothing from other nodes than the bridge
  // for HELD_LATER_QUIET_MS, counted from when it was ready or the last such
  // frame, and one FF04 goes to a device here that is not the bridge
  // (app.heldCheck). A frame from another node than the bridge within
  // HELD_LATER_CHECK_LISTEN_MS: it hears, and the time starts again. None:
  // the link is deaf, and let go by _laterLetGo: when no command is queued or
  // written and no request waits for its answer, unless another node is
  // heard by then (kept). It counts as deaf when it is let go, and is linked
  // again; HELD_LATER_DEAF_MAX of them in HELD_LATER_DEAF_WINDOW_MS give up
  // the held link (_laterGiveUp). No device to ask: kept, and a device is
  // asked for again after HELD_LATER_QUIET_MS, said once per link. A check
  // that could not be made (an error, or the FF04 not written): tried again
  // after HELD_LATER_QUIET_MS. A clock set back starts the time again.
  _checkLaterHearing() {
    const hearing = this._hearing;
    if (!hearing || hearing.connNo !== this._connNo || hearing.checking || this._lettingGo()) return;
    if (!this._viaLater || !this.laterHeld() || this._txBusy()) return;
    const now = Date.now();
    if (now < hearing.since) hearing.since = now;
    const other = this._otherHeardSince(hearing, hearing.since);
    if (other !== null) {
      hearing.since = other;
      hearing.senders = new Map();
      return;
    }
    if (now - hearing.since < HELD_LATER_QUIET_MS) return;
    const { connNo } = hearing;
    const name = this._laterName || lastFour(this._linkedUuid || '');
    const quiet = `held later link #${connNo} via ${name}: nothing from other nodes for ${HELD_LATER_QUIET_MS / 1000} s`;
    const bridge = this._hearingBridge(hearing);
    const current = () => !this._shuttingDown && this._hearing === hearing && connNo === this._connNo && !!this._peripheral;
    // The time starts again.
    const again = () => {
      hearing.checking = false;
      hearing.answers = null;
      hearing.since = Date.now();
      hearing.senders = new Map();
    };
    hearing.checking = true;
    hearing.answers = new Set();
    Promise.resolve()
      .then(() => (typeof this.app.heldCheck === 'function' ? this.app.heldCheck(bridge.id, this._laterSilent) : null))
      .then((asked) => {
        if (!current()) return;
        if (asked === null || asked === undefined) {
          const why = bridge.kind === 'here' ? 'no device here other than the bridge to ask' : 'no device to ask';
          again();
          if (!hearing.noOneSaid.has(why)) {
            hearing.noOneSaid.add(why);
            this._status(`${quiet}, and ${why}; kept, asked again every ${HELD_LATER_QUIET_MS / 1000} s`);
          }
          return;
        }
        this._hearingTimer = this.homey.setTimeout(() => {
          this._hearingTimer = null;
          // A link that waits to be let go for something else is left to that.
          if (!current() || this._lettingGo()) return;
          if (this._checkAnswered(hearing, bridge, asked)) {
            again();
            return;
          }
          let last = false;
          this._laterLetGo('held-later-deaf', {
            still: () => this._hearing === hearing && !this._checkAnswered(hearing, bridge, asked),
            kept: () => {
              if (this._hearing !== hearing) return;
              again();
              this._status(`held later link #${connNo} via ${name}: another node was heard while the link waited to be let go; kept`);
            },
            before: () => {
              const at = Date.now();
              this._laterSilent = asked;
              this._laterDeafAt.push(at);
              this._heldMinute.deaf += 1;
              this._stopHearing();
              last = this._recentDeaf(at) >= HELD_LATER_DEAF_MAX;
              if (!last) this._status(`${quiet}, asked 0x${asked.toString(16).padStart(4, '0')}, no answer; reconnecting`);
            },
            then: () => {
              if (last) this._laterGiveUp();
            },
          });
        }, HELD_LATER_CHECK_LISTEN_MS);
      }, (err) => {
        if (!current()) return;
        again();
        this._status(`held later link #${connNo} via ${name}: the check could not be made (${(err && err.message) || err}); `
          + `tried again in ${HELD_LATER_QUIET_MS / 1000} s`);
      })
      .catch((err) => this.error(`held later link: the check failed: ${err.message || err}`));
  }

  // HELD_LATER_DEAF_MAX deaf links in HELD_LATER_DEAF_WINDOW_MS, the last
  // one let go: the held link through a later node is given up until
  // HELD_LATER_RETRY_MS has passed or it is turned off and on.
  _laterGiveUp() {
    this._laterGaveUp = true;
    this._laterDeafAt = [];
    if (this._laterRetryTimer) this.homey.clearTimeout(this._laterRetryTimer);
    this._laterRetryTimer = this.homey.setTimeout(() => {
      this._laterRetryTimer = null;
      this._laterGaveUp = false;
      this.applyMode();
    }, HELD_LATER_RETRY_MS);
    this._stopHeld(`${HELD_LATER_DEAF_MAX} deaf links in the last ${HELD_LATER_DEAF_WINDOW_MS / 60000} min; `
      + `tried again in ${HELD_LATER_RETRY_MS / 60000} min, or when it is turned off and on`);
  }

  _stopHeartbeat() {
    this._heartbeatChain = null;
    if (!this._heartbeatTimer) return;
    this.homey.clearTimeout(this._heartbeatTimer);
    this._heartbeatTimer = null;
  }

  // One heartbeat every HEARTBEAT_MS, counted from the start of the previous
  // one, for as long as this link is held. Never skipped: the dimmers do not
  // count a command as a sign of life, and hang up about 10 s after the last
  // heartbeat. A command being written finishes first (see _inWriteLane).
  _startHeartbeat(connNo) {
    // A beat waiting behind a command still belongs to the running chain.
    if (this._heartbeatChain && this._heartbeatChain.connNo === connNo) return;
    this._stopHeartbeat();
    const chain = { connNo };
    this._heartbeatChain = chain;
    this._heartbeats = 0;
    const keep = this._keepAliveLeftMs();
    if (keep > 0) this._status(`keep-alive: holding link #${connNo} for ${Math.round(keep / 1000)}s`);
    else this.log(`keep-alive: heartbeat on link #${connNo} while the status poll listens`);

    const end = () => {
      if (this._heartbeatChain === chain) this._heartbeatChain = null;
    };
    const current = () => this._heartbeatChain === chain && !this._shuttingDown
      && connNo === this._connNo && !!this._peripheral;

    const beat = async () => {
      this._heartbeatTimer = null;
      if (!current() || !this._char8003 || !this._char8004 || !this._linkInUse()) {
        end();
        return;
      }
      let startedAt;
      try {
        startedAt = await this._writeHeartbeat();
        this._heartbeats += 1;
        // About every ten minutes.
        if (this._heartbeats % 200 === 0) {
          this._status(`keep-alive: link #${connNo} alive ${Math.round(this._elapsed() / 1000)}s, ${this._heartbeats} heartbeats`);
        }
      } catch (err) {
        // The link is gone or going. The next command reconnects as usual.
        this._status(`keep-alive: heartbeat failed on link #${connNo} after ${Math.round(this._elapsed() / 1000)}s: ${err.message || err}`);
        end();
        return;
      }
      if (!current()) {
        end();
        return;
      }
      this._heartbeatTimer = this.homey.setTimeout(beat, Math.max(0, HEARTBEAT_MS - (Date.now() - startedAt)));
    };

    // Not right on top of the one a new link was opened with.
    const since = Date.now() - (this._lastHeartbeatAt || 0);
    this._heartbeatTimer = this.homey.setTimeout(beat, Math.max(0, HEARTBEAT_MS - since));
  }

  // Runs one packet write after the ones already waiting. A failed write does
  // not hold up the next.
  _inWriteLane(write) {
    const run = this._writeLane.then(write, write);
    this._writeLane = run.catch(() => {});
    return run;
  }

  // The heartbeat a first generation dimmer keeps the link for: CC 40 <two
  // letters of the bridge's name> <bridge id> and four zero bytes, to the
  // address every dimmer listens on.
  async _writeHeartbeat() {
    const name = String(this._bridgeLocalName || '');
    const nodeId = this._bridgeNodeId || 0;
    const data = Buffer.from([
      ...addrBytes(ADDR_DEVICES), MCP_DATA_BLOCK, OP_DATA_HEARTBEAT, 0x40,
      name.charCodeAt(1) & 0xff, name.charCodeAt(2) & 0xff,
      (nodeId >> 8) & 0xff, nodeId & 0xff, 0x00, 0x00, 0x00, 0x00,
    ]);
    const packet = makePacket(this.app.getNetworkKey(), this.app.nextSeq(), data);
    const char8003 = this._char8003;
    const char8004 = this._char8004;
    const connNo = this._connNo;
    // Returns when the write started, which the next beat counts from.
    let startedAt = 0;
    await this._inWriteLane(async () => {
      // It may have waited behind a command on a link that is gone now.
      if (connNo !== this._connNo || !this._peripheral) throw new Error('link gone before the heartbeat');
      startedAt = Date.now();
      try {
        await char8003.write(packet.subarray(0, 20));
        await this._sleep(LOW_HIGH_GAP_MS);
        await char8004.write(packet.subarray(20));
      } catch (err) {
        this._heartbeatFailed(connNo, err);
        throw err;
      }
    });
    this._heartbeatFails = null;
    this._lastHeartbeatAt = startedAt;
    this._heartbeatsTotal += 1;
    return startedAt;
  }

  // A heartbeat write failed on link connNo. The HEARTBEAT_FAILS_DEAD-th in a
  // row on the same link, still the current one: it is let go here, in the
  // write lane, so a command waiting behind the heartbeat writes nothing on
  // it and goes on a new link (its retry, _sendNow).
  _heartbeatFailed(connNo, err) {
    const before = this._heartbeatFails && this._heartbeatFails.connNo === connNo ? this._heartbeatFails.count : 0;
    this._heartbeatFails = { connNo, count: before + 1 };
    if (before + 1 < HEARTBEAT_FAILS_DEAD || connNo !== this._connNo || !this._peripheral) return;
    this._status(`keep-alive: ${before + 1} heartbeats failed in a row on link #${connNo} with no disconnect from Homey; `
      + `taking it as dead and letting it go: ${err.message || err}`);
    this._disconnect('heartbeat-failed').catch((e) => this.error(`disconnect after failed heartbeats: ${e.message || e}`));
  }

  _removeDisconnectListener() {
    const peripheral = this._disconnectPeripheral;
    const listener = this._disconnectListener;
    this._disconnectPeripheral = null;
    this._disconnectListener = null;
    if (!peripheral || !listener) return;
    try {
      if (typeof peripheral.off === 'function') peripheral.off('disconnect', listener);
      else if (typeof peripheral.removeListener === 'function') peripheral.removeListener('disconnect', listener);
    } catch (err) {
      this.error(`disconnect-listener cleanup failed: ${err.message || err}`);
    }
  }

  async _disconnect(reason = 'local') {
    // A teardown already in flight owns the radio; joining it is the only safe
    // thing to do. Starting a second one races the first to disconnect().
    if (this._disconnecting) return this._disconnecting.catch(() => {});

    if (this._disconnectTimer) {
      this.homey.clearTimeout(this._disconnectTimer);
      this._disconnectTimer = null;
    }
    this._stopHeartbeat();
    this._lastDisconnectReason = reason;

    // Capture and invalidate synchronously, so nothing can reuse this link
    // while it is being released.
    const peripheral = this._peripheral;
    const subscribed = this._subscribedChars;
    const connNo = this._connNo;
    const elapsed = this._elapsed();
    // A link through a later node: its reads end, and its line.
    const reads = this._paramReads;
    this._stopParamReads();
    const stats = this._linkStats;
    this._linkStats = null;
    if (stats && stats.connNo === connNo) {
      this._linkLine({ ...stats, reads, stage: this._stage }, reason, elapsed);
    }
    this._viaLater = false;
    this._laterName = '';
    this._char8005 = null;
    if (peripheral && this._linkedUuid) this._linkEndedAt.set(this._linkedUuid, Date.now());
    this._linkedUuid = null;

    this._removeDisconnectListener();
    this.log(`LOCAL DISCONNECT request #${connNo} t=+${elapsed}ms reason=${reason} stage=${this._stage}`);
    this._stage = `local-disconnect:${reason}`;

    this._notifyGeneration += 1;
    this._peripheral = null;
    this._char8003 = null;
    this._char8004 = null;
    this._notifySubscribed = false;
    this._subscribedChars = [];

    if (!peripheral && !subscribed.length) return undefined;

    // isActive() reports true for the whole teardown, so _ensureConnected and
    // the status poll wait instead of opening a second connection.
    this._disconnecting = (async () => {
      // Homey wants notification subscriptions released before the link goes
      // down, and unsubscribing throws once it is already gone. After a
      // hang-up there is nothing left to release.
      for (const characteristic of (reason === 'remote-hangup' ? [] : subscribed)) {
        if (!characteristic || typeof characteristic.unsubscribeFromNotifications !== 'function') continue;
        try {
          await characteristic.unsubscribeFromNotifications();
          this.log(`GATT unsubscribe ${characteristic.uuid === CHAR_8003 ? '8003' : '8004'} OK #${connNo}`);
        } catch (err) {
          this.error(`GATT unsubscribe FAIL #${connNo}: ${err.message || err}`);
        }
      }

      if (!peripheral) return;
      try {
        await peripheral.disconnect();
        this.log(`LOCAL DISCONNECT done #${connNo}`);
      } catch (err) {
        if (reason === 'remote-hangup') {
          // Expected: the dimmer is gone already, and Homey says so. The
          // advertisement is still good for the next connect; keep it.
          this.log(`LOCAL DISCONNECT after hang-up #${connNo}: ${err.message || err}`);
          return;
        }
        // "Peripheral Not Found" here, after a link that died without a
        // disconnect from Homey (a failed write or heartbeat), is the same as
        // after a hang-up: the advertisement is kept for the next connect.
        // One that no longer connects is dropped there (_ensureConnected).
        this.error(`LOCAL DISCONNECT call failed #${connNo}: ${err.message || err}`);
      }
    })();

    try {
      return await this._disconnecting;
    } finally {
      this._disconnecting = null;
    }
  }

  // Called when the app is stopped or updated. Homey's BLE stack lives outside
  // the app process, so a connection left open here survives an app restart and
  // can only be cleared by rebooting Homey. Always hand the radio back.
  async shutdown() {
    this._shuttingDown = true;
    this._statusGeneration += 1;

    for (const timer of ['_statusTimer', '_disconnectTimer', '_rxDecodeTimer', '_heartbeatTimer', '_heldTimer', '_heldRescanTimer', '_modeTimer',
      '_keyCheckTimer', '_laterRetryTimer', '_hearingTimer']) {
      if (this[timer]) {
        this.homey.clearTimeout(this[timer]);
        this[timer] = null;
      }
    }
    if (this._heldSummaryTimer) {
      this.homey.clearInterval(this._heldSummaryTimer);
      this._heldSummaryTimer = null;
    }
    this._dropLetGo();

    this._desiredTx.clear();
    this._txPending = 0;

    // Let an in-flight connect settle; we cannot disconnect what we do not
    // hold yet, and Homey offers no way to cancel adv.connect().
    if (this._connecting) await this._connecting.catch(() => {});

    if (this._peripheral || this._subscribedChars.length) {
      await this._disconnect('app-unload').catch(() => {});
    }
    if (this._disconnecting) await this._disconnecting.catch(() => {});

    this._advCache.clear();
    this.app.log('[MeshBridge] radio released on shutdown');
  }

  // quiet: the FF04 of the held link's check (send's meta.quiet): no
  // detailed lines for it, only its failures.
  async _writeFragment(charName, characteristic, data, sendNo, quiet = false) {
    const hex = data.toString('hex');
    const begin = Date.now();
    const log = quiet ? () => {} : (...a) => this.log(...a);
    this._stage = `TX#${sendNo}:${charName}:write`;
    log(
      `TX#${sendNo} ${charName} BEGIN #${this._connNo} ` +
      `t=+${this._elapsed()}ms len=${data.length} hex=${hex}`
    );

    try {
      await characteristic.write(data);
      const took = Date.now() - begin;
      this._stage = `TX#${sendNo}:${charName}:ok`;
      log(
        `TX#${sendNo} ${charName} OK #${this._connNo} ` +
        `t=+${this._elapsed()}ms write=${took}ms`
      );
    } catch (err) {
      const took = Date.now() - begin;
      this._stage = `TX#${sendNo}:${charName}:fail`;
      this.error(
        `TX#${sendNo} ${charName} FAIL #${this._connNo} ` +
        `t=+${this._elapsed()}ms write=${took}ms: ${err.message || err}`
      );
      throw err;
    }
  }

  async _sendNow(packet, tx = {}) {
    const sendNo = ++this._sendNo;
    const first = packet.length > GATT_PART_MAX ? packet.subarray(0, GATT_PART_MAX) : null;
    const last = first ? packet.subarray(GATT_PART_MAX) : packet;
    // The held link's own FF04: no detailed lines (_writeFragment).
    const log = tx.quiet ? () => {} : (...a) => this.log(...a);

    log(
      `TX#${sendNo} PACKET queued len=${packet.length} ` +
      `to=${first ? `8003(${first.length})+8004(${last.length})` : `8004(${last.length})`} ` +
      `hex=${packet.toString('hex')}`
    );

    // One initial attempt + exactly one complete-packet retry. SG nodes can
    // drop the GATT link between 8003 and 8004. Retrying only when 8003 had NOT
    // been written left those commands lost; always rebuild the GATT transfer
    // from fragment 1 on a fresh connection after any write failure.
    const isCurrent = typeof tx.isCurrent === 'function' ? tx.isCurrent : () => true;
    // A link gone before the first byte (a failed heartbeat or a read let it
    // go while the packet waited in the write lane) wrote nothing: the packet
    // goes on a new link, and that is not counted as a try, at most
    // UNCOUNTED_RELINKS times per packet. For every generation.
    let relinks = 0;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      let firstWritten = false;
      let linkNo = null;
      try {
        if (!isCurrent()) {
          this.log(`TX#${sendNo} superseded before attempt ${attempt}`);
          return { superseded: true };
        }
        // Command path uses the cached preferred advertisement first. A recent
        // status scan has already populated it, avoiding the ~10s discover().
        const wasUp = !!(this._peripheral && this._char8003 && this._char8004);
        await this._ensureTxConnected({ listen: tx.listenMs > 0 });
        if (this._txClock && wasUp && this._txClock.attempts === 0) this._txClock.reused = true;
        // The link this packet is to go on.
        linkNo = this._connNo;

        // Discovery/recovery can take many seconds. If a newer target arrived
        // while we were waiting, never transmit this obsolete packet.
        if (!isCurrent()) {
          this.log(`TX#${sendNo} superseded after connect/recovery`);
          return { superseded: true };
        }

        // A dimmer counts its ten seconds from the connect, and a slow GATT
        // setup can use eight of them. On a new link that is to be held, the
        // heartbeat therefore goes first.
        if (this._canHeartbeat() && this._heartbeatConnNo !== this._connNo) {
          this._heartbeatConnNo = this._connNo;
          const connNo = this._connNo;
          await this._writeHeartbeat().catch((err) => {
            this._status(`keep-alive: first heartbeat failed on link #${connNo}: ${err.message || err}`);
          });
          // The chain starts here, not when the queue is empty: a burst of
          // commands can take longer than the dimmer waits. Also if that
          // heartbeat failed on a link that is still up.
          if (this._peripheral && connNo === this._connNo) this._startHeartbeat(connNo);
        }

        // Never between the two fragments of a heartbeat, nor a heartbeat
        // between these two.
        const writeStartedAt = Date.now();
        let lastPartAt = null;
        await this._inWriteLane(async () => {
          // Still the link it connected for, and up, right before the first
          // byte; if not, nothing is written (the catch below).
          if (linkNo !== this._connNo || !this._peripheral || !this._char8004 || (first && !this._char8003)) {
            const err = new Error(`link #${linkNo} gone before the first byte; nothing written`);
            err.code = 'SG_LINK_GONE';
            throw err;
          }
          // The last look at the link's age, in the lane, right before the
          // first byte: time passes between the guards and the write. A link
          // without the heartbeat that is _txAgeLimit() old gets nothing;
          // the catch below lets it go and tries again on a new link, outside
          // the lane. Never between the fragments: a packet begun is finished.
          if (!this._canHoldLink() && this._elapsed() >= this._txAgeLimit()) {
            this._countAgeRoll();
            throw new Error(`link #${this._connNo} ${this._elapsed()}ms old at the write; nothing written`);
          }
          if (first) {
            await this._writeFragment(
              attempt === 1 ? '8003' : '8003-retry',
              this._char8003,
              first,
              sendNo,
              tx.quiet
            );
            firstWritten = true;
            this._stage = `TX#${sendNo}:gap`;
            log(`TX#${sendNo} GAP ${LOW_HIGH_GAP_MS}ms BEGIN t=+${this._elapsed()}ms`);
            await this._sleep(LOW_HIGH_GAP_MS);
            log(`TX#${sendNo} GAP END t=+${this._elapsed()}ms`);
          }
          lastPartAt = Date.now();
          await this._writeFragment(
            attempt === 1 ? '8004' : '8004-retry',
            this._char8004,
            last,
            sendNo,
            tx.quiet
          );
          // How long the packet listens for its answer is noted here, in
          // the lane, right after its last part: what comes next in the
          // lane (_tryLetGo) sees it.
          if (tx.listenMs > 0) {
            this._listenUntil = Math.max(this._listenUntil, Date.now() + tx.listenMs);
            // A request waiting for its answer (_requestWaitMs); the held
            // link's own FF04 (quiet) is not one.
            if (!tx.quiet && tx.listenMs >= this._requestWaitMs()) {
              this._othersListen = { until: Date.now() + tx.listenMs, ms: tx.listenMs };
            }
          }
        }).finally(() => this._clockAdd('writeMs', Date.now() - writeStartedAt));
        if (this._txClock) {
          this._txClock.writtenAt = Date.now();
          // When the write of the last part began: an answer may come before
          // Homey says the write is done (lib/CsrNetwork.js, the read-back).
          this._txClock.lastPartAt = lastPartAt;
        }

        this._stage = attempt === 1
          ? `TX#${sendNo}:complete`
          : `TX#${sendNo}:complete-after-retry`;
        log(
          attempt === 1
            ? `TX#${sendNo} COMPLETE #${this._connNo} t=+${this._elapsed()}ms`
            : `TX#${sendNo} COMPLETE after retry #${this._connNo} t=+${this._elapsed()}ms`
        );
        // No delayed keepalive. send()'s finally disconnects when the queue
        // is empty so the whole Homey burst rides one short connection.
        return;
      } catch (err) {
        if (err && err.code === 'SG_LINK_GONE' && relinks < UNCOUNTED_RELINKS) {
          relinks += 1;
          this._status(`TX#${sendNo} link #${linkNo} went before the first byte; on a new link, not counted as a try`);
          // A newer link that came up meanwhile is not let go: the packet
          // goes on it.
          if (this._connNo === linkNo) await this._disconnect(`tx${sendNo}-link-gone`);
          if (!isCurrent()) {
            this.log(`TX#${sendNo} superseded after the link went; not sent`);
            return { superseded: true };
          }
          attempt -= 1;
          continue;
        }
        const msg = err.message || String(err);
        this.error(
          `TX#${sendNo} ABORT attempt=${attempt}/2 firstWritten=${firstWritten} ` +
          `conn=#${this._connNo} t=+${this._elapsed()}ms stage=${this._stage}: ${msg}`
        );

        // A newer link that came up meanwhile is not let go here either.
        const newerLink = err && err.code === 'SG_LINK_GONE' && this._connNo !== linkNo;
        if (!newerLink) await this._disconnect(`tx${sendNo}-attempt${attempt}-failure`);

        if (!isCurrent()) {
          this.log(`TX#${sendNo} superseded after failure; no retry`);
          return { superseded: true };
        }
        // A failed shared recovery is already the queue-level failure. Do NOT
        // immediately start another packet retry/recovery cycle for this same
        // device; the desired worker retains all latest values and applies the
        // global 5-second circuit breaker.
        if (err && err.code === 'SG_RECOVERY_FAILED') throw err;
        if (attempt === 2) throw err;
        this._status(`TX#${sendNo} failed; retrying complete packet once`);
        await this._sleep(150);
      }
    }
  }

}

module.exports = MeshBridge;
