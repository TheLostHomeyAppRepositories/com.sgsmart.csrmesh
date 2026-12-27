'use strict';

// Whether a dimmer was turned on or off from outside Homey: at the wall
// switch, or by anything else that is not this app. For the Flow cards
// "Turned on from the wall" and "Turned off from the wall" (app.js,
// localChange). One for each dimmer.
//
// The dimmer's own statuses are compared with each other, never with the
// tile: status(on, { link, busy }) gives 'on' or 'off' when the status
// before it said the opposite, and null otherwise. The same status once more
// gives nothing.
//
// A command of this app's own is told here when it is asked for (command)
// and when its sending is over (sent). From the command, while it is being
// sent (busy, said with each status), and for quietMs after both (QUIET_MS
// at least), no status gives anything, also one that says what was asked
// for: a status from before the command may come late. No status from that
// time is kept either, so the first one after it is only where the next
// change is counted from.
//
// Only on a link that is held (link: which one; null when none is): the
// status before must have come on the same link, freshMs ago at most. A
// change made while the link was down, or seen in a status read every few
// minutes, gives nothing: when it was made is not known.
//
// A dimmer that sends its status only when it changes or is asked (SG Smart
// 3.0) says which status is an answer to a question (answer): an answer is
// never a change, for when the dimmer changed is not known, but the next
// change is counted from it. And when such a dimmer acknowledged a command,
// what was sent (sent({ on, link })) is where the next change is counted
// from, until a status has come after the wait: the dimmer's own status
// after the command comes within the wait and is not kept.

const QUIET_MS = 3000;

class LocalChange {
  constructor({ now = Date.now, quietMs = QUIET_MS, freshMs = Infinity } = {}) {
    this.now = now;
    this.quietMs = Math.max(QUIET_MS, Number(quietMs) || 0);
    this.freshMs = freshMs;
    this.last = null; // the status before: { on, at, link }
    this.known = null; // what an acknowledged command set: { on, link }, until a status after the wait
    this.quietFrom = null; // when a command was last asked for, or its sending over
  }

  // A command of the app's own is asked for.
  command() {
    this.quietFrom = this.now();
    this.last = null;
    this.known = null;
  }

  // Its sending is over, delivered or not. known: { on, link } when the
  // dimmer acknowledged it: what was sent, on or off, and the held link it
  // was sent on.
  sent(known = null) {
    this.quietFrom = this.now();
    this.last = null;
    const usable = known && typeof known.on === 'boolean' && known.link !== null && known.link !== undefined;
    this.known = usable ? { on: known.on, link: known.link } : null;
  }

  // What is known of the dimmer is no longer: its link is another's (a new
  // controller, whose links are numbered anew).
  forget() {
    this.last = null;
    this.known = null;
  }

  // Within the wait after a command. After a clock set back the wait starts
  // again from the new time, also when that is seen while a command is
  // being sent.
  quiet(now, busy = false) {
    if (this.quietFrom !== null && now < this.quietFrom) this.quietFrom = now;
    if (busy) return true;
    if (this.quietFrom === null) return false;
    return now - this.quietFrom < this.quietMs;
  }

  // A status from the dimmer: 'on' or 'off' when it was turned on or off
  // from outside Homey, else null. answer: the status is an answer to a
  // question, not one the dimmer sent by itself.
  status(on, { link = null, busy = false, answer = false } = {}) {
    const now = this.now();
    let before = this.last;
    this.last = null;
    if (this.quiet(now, busy)) return null;
    // No status since the wait after an acknowledged command: what was sent.
    if (!before && this.known) before = { on: this.known.on, at: now, link: this.known.link };
    this.known = null;
    if (link === null || link === undefined) return null;
    this.last = { on: on === true, at: now, link };
    if (answer) return null;
    if (!before || before.link !== link || now < before.at || now - before.at > this.freshMs) return null;
    if (before.on === this.last.on) return null;
    return this.last.on ? 'on' : 'off';
  }
}

module.exports = { LocalChange, QUIET_MS };
