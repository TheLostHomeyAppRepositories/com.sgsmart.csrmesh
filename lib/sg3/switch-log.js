'use strict';

// What the SG Smart 3.0 switches send, in the log. A switch (lib/sgProducts.js,
// SG3_SWITCHES) is not a device in Homey, and no command is sent to one (a
// message in parts to Homey's own address is acknowledged to its sender by
// the session, a switch as any other node). While the 3.0 link is up, each
// message heard from one is a line (the controller puts it in the log also
// without "Detailed logging"):
//
//   switch type 3019 at 0x0007: to a device (0x0003, in Homey), op e0e80e, 11 byte(s): 07a1...
//
// the switch's type and its address in the mesh, whether the message went
// to a device, a group or all, the opcode as it is on air, and the bytes
// after the opcode, how many and what they are (CONTENT_MAX of them at
// most). What is not read here is a line too: a control message with its
// bytes; a message that does not open, with why and its length as it came,
// still encrypted (its content is not known, so none is shown); and a
// message that came in parts and never got whole, with how many parts were
// heard. One that gets whole is one line, as any other, and a part of it
// that comes once more is none. Never a key, a name or a Bluetooth address:
// the addresses are the mesh's.
//
// The switches are those of the SG account ({ meshId, type, span }, from
// lib/account.js, sg3Switches). A sender from meshId up to span addresses on
// is taken as the switch, and the line says which address, unless that
// address is a device in Homey: that a switch sends from more addresses than
// its own is assumed, not tried with a device.
//
// LINES_PER_MINUTE lines in any minute at most, for all switches together.
// The messages after that are counted, and the next line says how many
// before it had none.

const { labelOf } = require('./incoming');

const LINES_PER_MINUTE = 20;
const MINUTE_MS = 60000;
const CONTENT_MAX = 48;
// How long after its last part a message in parts is given up as never whole.
const PART_WAIT_MS = 10000;
const ALL_NODES = 0xffff;
const GROUPS_FROM = 0x8000;

const hex4 = (address) => `0x${address.toString(16).padStart(4, '0')}`;

// Where a message went, by its destination address: a device (said when it
// is in Homey, or Homey itself), a group, or all.
function destinationOf(dst, { ownAddress, inHomey = [] } = {}) {
  if (dst === ALL_NODES) return `to all (${hex4(dst)})`;
  if (dst >= GROUPS_FROM) return `to a group (${hex4(dst)})`;
  if (dst === 0) return `to no address (${hex4(dst)})`;
  if (dst === ownAddress) return `to a device (${hex4(dst)}, Homey)`;
  return `to a device (${hex4(dst)}${inHomey.includes(dst) ? ', in Homey' : ''})`;
}

// The bytes as hex, CONTENT_MAX of them at most, and how many more.
function contentOf(bytes) {
  if (!bytes || bytes.length === 0) return '';
  const shown = bytes.subarray(0, CONTENT_MAX).toString('hex');
  return `: ${shown}${bytes.length > CONTENT_MAX ? ` (and ${bytes.length - CONTENT_MAX} more)` : ''}`;
}

// What the message was:
// { kind: 'access', opcode, parameters, seqAuth }: one that is read;
// { kind: 'control', opcode, parameters, raw, length }: a control message
//   (opcode and parameters null for one that is not read, raw then its
//   bytes as they came);
// { kind: 'unreadable', reason, length, segmented, seqAuth, done }: one that
//   does not open (length that of its last part when it came in parts;
//   seqAuth then the message the part is of; done: the message was whole
//   with it, else the part was not taken: one heard before, or one of
//   another message than the one being put together);
// { kind: 'incomplete', length, seqAuth }: a part of a longer message that
//   is not whole yet (no line: SwitchLog keeps it until the message is whole
//   or given up).
function whatOf(what) {
  if (what.kind === 'access') {
    const parameters = what.parameters || Buffer.alloc(0);
    return `${labelOf(what)}, ${parameters.length} byte(s)${contentOf(parameters)}`;
  }
  if (what.kind === 'control') {
    if (!what.parameters) return `${labelOf(what)}, not read, ${what.length} byte(s)${contentOf(what.raw)}`;
    return `${labelOf(what)}, ${what.parameters.length} byte(s)${contentOf(what.parameters)}`;
  }
  const reason = `not read (${what.reason || 'no reason given'})`;
  return what.segmented ? `${reason}, in parts, the last ${what.length} byte(s) encrypted` : `${reason}, ${what.length} byte(s) encrypted`;
}

class SwitchLog {
  // ownAddress: Homey's address in the mesh. inHomey(): the addresses of
  // every 3.0 device in Homey. log(line) takes a line.
  constructor({
    ownAddress = null, inHomey = () => [], now = Date.now, log = () => {},
  } = {}) {
    this.ownAddress = ownAddress;
    this.inHomey = inHomey;
    this.now = now;
    this.log = log;
    this.switches = [];
    this.lineAt = []; // when each of the last lines was written, LINES_PER_MINUTE at most
    this.parts = new Map(); // sender -> the message in parts it has not finished
    this.left = 0; // messages without a line since the last line
    this.messages = 0;
    this.notLogged = 0;
  }

  // The switches as the SG account has them now. A line when their number
  // changes; never their addresses.
  update(switches) {
    const before = this.switches.length;
    this.switches = (Array.isArray(switches) ? switches : [])
      .filter((one) => one && Number.isInteger(one.meshId) && Number.isInteger(one.type))
      .map((one) => ({ meshId: one.meshId, type: one.type, span: Number.isInteger(one.span) && one.span > 0 ? one.span : 1 }));
    if (this.switches.length !== before) {
      this.log(`switches in the SG account: ${this.switches.length} (were ${before}); each message heard from one is a line here `
        + `while the link is up, at most ${LINES_PER_MINUTE} a minute`);
    }
  }

  // The addresses of the 3.0 devices in Homey, or none when they cannot be
  // read: a line is then written without "in Homey".
  devices() {
    try {
      const addresses = this.inHomey();
      return Array.isArray(addresses) ? addresses : [];
    } catch {
      return [];
    }
  }

  // The switch a sender is: its own address, or one of the addresses after
  // it that is not a device in Homey (inHomey: those addresses).
  find(src, inHomey) {
    const found = this.switches.find((one) => src >= one.meshId && src < one.meshId + one.span);
    if (!found || (src !== found.meshId && inHomey.includes(src))) return null;
    return found;
  }

  sentBySwitch(src) {
    return this.find(src, this.devices()) !== null;
  }

  // Since the app started: the messages from switches, and those that had no line.
  counts() {
    return { messages: this.messages, notLogged: this.notLogged };
  }

  // One message in. false when the sender is no switch; true when it is,
  // with a line or, over LINES_PER_MINUTE in the last minute, counted. A
  // part of a longer message is kept, with no line yet.
  note(src, dst, what) {
    if (this.switches.length === 0) return false;
    const now = this.now();
    const held = this.parts.get(src);
    // This is of the message its sender has in parts here: one more part,
    // the part that makes it whole, or a part once more. However late it
    // comes, that message is not given up now.
    const same = Boolean(held) && Number.isInteger(what.seqAuth) && what.seqAuth === held.seqAuth
      && (what.kind === 'incomplete' || what.kind === 'access' || (what.kind === 'unreadable' && what.segmented === true));
    this.flush({ now, keep: same ? src : null });
    const inHomey = this.devices();
    const found = this.find(src, inHomey);
    if (!found) return false;
    if (what.kind === 'incomplete') {
      // A part of a newer message: the one before it is given up, unless
      // the wait above has given it up already.
      if (held && !same && this.parts.get(src) === held) this.gaveUp(held, now);
      this.parts.set(src, {
        found, src, dst, seqAuth: what.seqAuth, parts: same ? held.parts + 1 : 1, bytes: (same ? held.bytes : 0) + what.length, at: now,
      });
      return true;
    }
    if (same && what.kind === 'unreadable' && !what.done) {
      // A part that was not taken, of the message being put together (heard
      // before, most often): no line of its own. The message has its line
      // when it is whole or given up, PART_WAIT_MS from now at the earliest.
      held.at = now;
      return true;
    }
    // The message in parts is whole: read, or one that did not open. It has
    // its line below.
    if (same) this.parts.delete(src);
    this.line(found, src, dst, whatOf(what), now, inHomey);
    return true;
  }

  // The messages in parts that never got whole: PART_WAIT_MS after their
  // last part (or all of them: the link is down, and a new link starts with
  // no part of an earlier message). Looked at with every message in (keep:
  // the sender whose message in parts that one is of), and by the controller
  // at its summary and when the link goes down. After a clock set back the
  // wait starts again from the new time.
  flush({ now = this.now(), all = false, keep = null } = {}) {
    for (const held of [...this.parts.values()]) {
      if (now < held.at) held.at = now;
      if (all || (held.src !== keep && now - held.at >= PART_WAIT_MS)) this.gaveUp(held, now);
    }
  }

  gaveUp(held, now) {
    this.parts.delete(held.src);
    this.line(held.found, held.src, held.dst, `a message in parts that never got whole, ${held.parts} part(s) heard, ${held.bytes} byte(s) encrypted`,
      now, this.devices());
  }

  // One line, or over LINES_PER_MINUTE in the last minute, one more counted.
  line(found, src, dst, text, now, inHomey) {
    this.messages += 1;
    // Only the lines of the last minute count; none after a clock set back.
    this.lineAt = this.lineAt.filter((at) => at <= now && now - at < MINUTE_MS);
    if (this.lineAt.length >= LINES_PER_MINUTE) {
      this.left += 1;
      this.notLogged += 1;
      return;
    }
    this.lineAt.push(now);
    const from = src === found.meshId ? '' : ` (from ${hex4(src)})`;
    const left = this.left ? `; ${this.left} message(s) before it had no line (at most ${LINES_PER_MINUTE} lines a minute)` : '';
    this.left = 0;
    this.log(`switch type ${found.type} at ${hex4(found.meshId)}${from}: ${destinationOf(dst, { ownAddress: this.ownAddress, inHomey })}, ${text}${left}`);
  }
}

module.exports = {
  CONTENT_MAX,
  LINES_PER_MINUTE,
  PART_WAIT_MS,
  SwitchLog,
  destinationOf,
};
