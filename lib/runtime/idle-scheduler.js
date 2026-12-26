'use strict';

class IdleScheduler {
  constructor({
    quietMs = 0,
    run,
    fingerprint = async () => null,
    log = () => {}
  }) {
    this.quietMs = quietMs;
    this.run = run;
    this.fingerprint = fingerprint;
    this.log = log;
    this.timer = null;
    this.running = false;
    this.lastFingerprint = null;
  }

  touch(reason = 'activity') {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this._maybeRun(reason), this.quietMs);
    this.timer.unref?.();
  }

  async _maybeRun(reason) {
    if (this.running) return;
    const fp = await this.fingerprint();

    // Coalesce repeated no-change cycles.
    if (fp !== null && fp === this.lastFingerprint) {
      this.log({ type: 'idle.skipped', reason: 'no_state_change' });
      return;
    }

    this.running = true;
    try {
      this.log({ type: 'idle.started', reason });
      await this.run();
      this.lastFingerprint = fp;
      this.log({ type: 'idle.completed' });
    } catch (err) {
      this.log({ type: 'idle.failed', error: err.message });
    } finally {
      this.running = false;
    }
  }
}

module.exports = { IdleScheduler };
