// Thin client for the Vast.ai API. The key is only ever sent to console.vast.ai.
const API = 'https://console.vast.ai/api/v0';

export class Vast {
  #key; #fetch;
  constructor(key, fetchImpl = fetch) { this.#key = key; this.#fetch = fetchImpl; }
  /** Rate limits and server errors are retried; renting never is, a lost answer could mean two boxes. */
  async call(method, path, body) {
    for (let i = 0; ; i++) {
      try { return await this.#once(method, path, body); } catch (e) { if (i >= 4 || path.startsWith('/asks/') || !(e.status === 429 || e.status >= 500 || e.status === undefined)) throw e; await new Promise((r) => setTimeout(r, 2000 * 2 ** i)); }
    }
  }
  async #once(method, path, body) {
    const r = await this.#fetch(API + path, { method, headers: { authorization: `Bearer ${this.#key}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30_000) });
    const text = await r.text(); let j; try { j = JSON.parse(text); } catch { j = {}; }
    if (!r.ok || j.success === false) throw Object.assign(new Error(`vast ${method} ${path.split('?')[0]} ${r.status} ${String(j.msg ?? j.error ?? '').slice(0, 200)}`), { status: r.status });
    return j;
  }
  async credit() { return Number((await this.call('GET', '/users/current/')).credit ?? 0); }
  async instances(label) { return ((await this.call('GET', '/instances/')).instances ?? []).filter((i) => !label || i.label === label); }
  destroy(id) { return this.call('DELETE', `/instances/${Number(id)}/`); }

  /** Last lines of the box's container log. */
  async logs(id, tail = 400) {
    const { result_url: url } = await this.call('PUT', `/instances/request_logs/${Number(id)}/`, { tail: String(tail) }); if (!url) return '';
    for (let i = 0; i < 6; i++) { await new Promise((r) => setTimeout(r, 2500)); const r = await this.#fetch(url, { signal: AbortSignal.timeout(20_000) }); if (r.ok) return r.text(); } return '';
  }

  /** Offers that satisfy every limit, cheapest whole-run cost first. */
  async offers(l) {
    const j = await this.call('POST', '/bundles/', {
      verified: { eq: true }, rentable: { eq: true }, rented: { eq: false }, num_gpus: { eq: 1 }, gpu_name: { in: l.gpus }, reliability2: { gte: l.minReliability }, cpu_ram: { gte: l.minRamGb * 1000 },
      disk_space: { gte: l.diskGb }, inet_down: { gte: l.minDownMbps }, cuda_max_good: { gte: 12.9 }, direct_port_count: { gte: 1 }, type: 'on-demand', order: [['dph_total', 'asc']], limit: 100, allocated_storage: l.diskGb,
    });
    return (j.offers ?? []).filter((o) => l.gpus.includes(o.gpu_name) && o.num_gpus === 1 && o.dph_total <= l.maxHourly && (o.reliability2 ?? 0) >= l.minReliability && (o.verification ?? 'verified') === 'verified'
      && (o.inet_down_cost ?? 0) <= l.maxPerGb && (o.inet_up_cost ?? 0) <= l.maxPerGb)
      .map((o) => ({ id: o.id, gpu: o.gpu_name, hourly: o.dph_total, downCost: (o.inet_down_cost ?? 0) * l.downloadGb, reliability: o.reliability2, downMbps: o.inet_down, ramGb: Math.round(o.cpu_ram / 1000), cores: o.cpu_cores_effective, cpu: o.cpu_name, machine: o.machine_id }))
      .sort((a, b) => a.hourly + a.downCost + a.hourly * setupHours(a, l) - (b.hourly + b.downCost + b.hourly * setupHours(b, l)));
  }
  async rent(offerId, { image, onstart, env, diskGb, label, port }) {
    const j = await this.call('PUT', `/asks/${Number(offerId)}/`, { client_id: 'me', image, env: { ...env, [`-p ${port}:${port}`]: '1' }, onstart, runtype: 'ssh_direct', disk: diskGb, label, target_state: 'running', cancel_unavail: true });
    if (!j.new_contract) throw new Error('vast returned no contract'); return j.new_contract;
  }
}
const setupHours = (o, l) => (l.downloadGb * 8000) / Math.max(o.downMbps, 1) / 3600;
/** Where the worker's port is reachable, once the box is up. */
export function endpoint(i, port) { const p = i.ports?.[`${port}/tcp`]?.[0]?.HostPort; return i.public_ipaddr && p ? `http://${i.public_ipaddr.trim()}:${p}` : null; }
