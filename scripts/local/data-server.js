// Block data source (docs/DATA_NODE.md) on top of a local ledger. It replays the ledger from
// genesis with agave-ledger-tool, which is fine for a small test chain and hopeless for mainnet.
import http from 'node:http';
import { packBundle, packCert } from '../../src/solana/data.js';
import { parseShred, findFooter } from '../../src/solana/bundle.js';
import { parseFooterCertificate } from '../../src/solana/certs.js';
import { PublicKey } from '@solana/web3.js';

export function serveLedger(local, port) {
  const cache = new Map();
  const cert = (slot) => { for (let s = slot + 1; s < slot + 8; s++) { try { const c = parseFooterCertificate(findFooter(local.shreds(s).shreds.map(parseShred)).component); if (c?.slot === slot) return c; } catch { /* no such block yet */ } } return null; };
  const s = http.createServer(async (q, r) => {
    const m = /^\/slots\/(\d+)(\/bundle|\/certificate)?$/.exec(q.url); const send = (c, x) => { r.writeHead(c, { 'content-type': 'application/json' }); r.end(JSON.stringify(x)); }; if (!m) return send(404, {}); const slot = Number(m[1]);
    try {
      if (!m[2]) return send(200, { available: Boolean(cert(slot)) });
      if (!cache.has(q.url)) cache.set(q.url, m[2] === '/bundle' ? packBundle(local.capture(slot, PublicKey.default)) : packCert(cert(slot))); send(200, cache.get(q.url));
    } catch (e) { send(500, { error: e.message }); }
  }); return new Promise((ok) => s.listen(port, '127.0.0.1', () => ok(s)));
}
