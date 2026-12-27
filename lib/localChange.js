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

const QUIET_MS = 3000;

class LocalChange {
  constructor({ now = Date.now, quietMs = QUIET_MS, freshMs = Infinity } = {}) {
    this.now = now;
    this.quietMs = Math.max(QUIET_MS, Number(quietMs) || 0);
    this.freshMs = freshMs;
    this.last = null; // the status before: { on, at, link }
    this.quietFrom = null; // when a command was last asked for, or its sending over
  }

  // A command of the app's own is asked for.
  command() {
    this.quietFrom = this.now();
    this.last = null;
  }

  // Its sending is over, delivered or not.
  sent() {
    this.quietFrom = this.now();
    this.last = null;
  }

  // Within the wait after a command. After a clock set back the wait starts
  // again from the new time.
  quiet(now, busy = false) {
    if (busy) return true;
    if (this.quietFrom === null) return false;
    if (now < this.quietFrom) this.quietFrom = now;
    return now - this.quietFrom < this.quietMs;
  }

  // A status from the dimmer: 'on' or 'off' when it was turned on or off
  // from outside Homey, else null.
  status(on, { link = null, busy = false } = {}) {
    const now = this.now();
    const before = this.last;
    this.last = null;
    if (this.quiet(now, busy)) return null;
    if (link === null || link === undefined) return null;
    this.last = { on: on === true, at: now, link };
    if (!before || before.link !== link || now < before.at || now - before.at > this.freshMs) return null;
    if (before.on === this.last.on) return null;
    return this.last.on ? 'on' : 'off';
  }
}

module.exports = { LocalChange, QUIET_MS };
