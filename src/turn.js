// Hosts start the new copy of a service before they stop the old one. Both can answer the website, but
// only one may use the wallets. The copy whose turn it is renews it every few seconds and hands it over
// when it stops. If it dies instead, the turn runs out by itself.
import crypto from 'node:crypto';

export class Turn {
  constructor(state, { ttl = 45_000, every = 10_000, now = Date.now, log = () => {}, id = crypto.randomUUID() } = {}) {
    Object.assign(this, { state, ttl, every, now, log, id, until: 0 }); this.timer = setInterval(() => { if (this.until) this.take().catch(() => {}); }, every); this.timer.unref?.();
  }
  /** True while this copy may spend. A lost database never lets it go on past its own time. */
  async mine() { const t = this.now(); if (this.until - t > this.ttl / 2) return true; const got = await this.take().catch(() => false); return got || this.until - this.now() > this.ttl / 4; }
  async take() {
    const t = this.now(); const had = this.until > 0;
    try { await this.state.updateOne({ _id: 'turn', $or: [{ owner: this.id }, { until: { $lt: t } }] }, { $set: { owner: this.id, until: t + this.ttl } }, { upsert: true }); } catch (e) { if (e.code !== 11000) throw e; if (had) this.log('another copy of the service took over'); this.until = 0; return false; }
    if (!had) this.log('this copy of the service is in charge'); this.until = t + this.ttl; return true;
  }
  async give() { this.end(); if (this.until) { this.until = 0; await this.state.deleteOne({ _id: 'turn', owner: this.id }); } }
  end() { clearInterval(this.timer); }
}
