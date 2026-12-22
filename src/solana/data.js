// Client for a Solana block data source (docs/DATA_NODE.md). It serves what no public RPC offers:
// a block's shreds, its finality certificate, and the old and new version of every account the
// block wrote, with the lattice hash before it. Nothing here is trusted, the proof checks it all.
import crypto from 'node:crypto';
import bs58 from 'bs58';

const b = (s) => Buffer.from(s, 'base64');
export const packBundle = (x) => ({
  slot: x.slot, blockId: x.blockId.toString('base64'), parentSlot: x.parentSlot, parentBlockId: x.parentBlockId.toString('base64'), shreds: x.shreds.map((s) => s.toString('base64')), grandparentHash: x.grandparentHash.toString('base64'),
  parent: { sigs: x.parent.sigs, blockhash: x.parent.blockhash.toString('base64'), lt: Buffer.from(Uint16Array.from(x.parent.lt).buffer).toString('base64') }, bank: { sigs: x.bank.sigs, blockhash: x.bank.blockhash.toString('base64') },
  ...Object.fromEntries(['written', 'replaced'].map((k) => [k, x[k].map((a) => [a.pubkey.toString('base64'), a.owner.toString('base64'), String(a.lamports), a.executable ? 1 : 0, a.data.toString('base64')])])),
});
export const unpackBundle = (x, target) => { const lt = b(x.parent.lt); return {
  slot: x.slot, blockId: b(x.blockId), parentSlot: x.parentSlot, parentBlockId: b(x.parentBlockId), shreds: x.shreds.map(b), grandparentHash: b(x.grandparentHash), target,
  parent: { sigs: x.parent.sigs, blockhash: b(x.parent.blockhash), lt: Array.from({ length: 1024 }, (_, i) => lt.readUInt16LE(2 * i)) }, bank: { sigs: x.bank.sigs, blockhash: b(x.bank.blockhash) },
  ...Object.fromEntries(['written', 'replaced'].map((k) => [k, x[k].map(([p, o, l, e, d]) => ({ pubkey: b(p), owner: b(o), lamports: BigInt(l), executable: Boolean(e), data: b(d) }))])),
}; };
export const packCert = (c) => ({ fast: c.fast, slot: c.slot, blockId: Buffer.from(c.blockId).toString('base64'), ...Object.fromEntries(['notar', 'finalize'].filter((k) => c[k]).map((k) => [k, { signature: Buffer.from(c[k].signature).toString('base64'), bitmap: Buffer.from(c[k].bitmap).toString('base64') }])) });
const unpackCert = (c) => ({ fast: c.fast, slot: c.slot, blockId: b(c.blockId), ...Object.fromEntries(['notar', 'finalize'].filter((k) => c[k]).map((k) => [k, { signature: b(c[k].signature), bitmap: b(c[k].bitmap) }])) });

/**
 * Access to the data node: each request is signed with a key derived from the wallet, and the node
 * knows only the public half. So no secret has to be typed into, or read from, the server.
 */
export const accessMessage = (path, time) => Buffer.from(`ethl2-data-node/v1\n${time}\n${path}`);
export function signAccess(keypair, path, time = Date.now()) {
  const key = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), keypair.secretKey.subarray(0, 32)]), format: 'der', type: 'pkcs8' });
  return `Signed ${time}.${crypto.sign(null, accessMessage(path, time), key).toString('base64url')}`;
}
export function checkAccess(address, path, header, now = Date.now()) {
  const m = /^Signed (\d{13})\.([\w-]{86})$/.exec(header ?? ''); if (!m || Math.abs(now - Number(m[1])) > 120_000) return false;
  const key = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(bs58.decode(address))]), format: 'der', type: 'spki' }); return crypto.verify(null, accessMessage(path, m[1]), key, Buffer.from(m[2], 'base64url'));
}
export class SolanaData {
  /** @param auth a token, or the keypair whose address the node was given */
  constructor(url, auth = '') { this.url = url.replace(/\/$/, ''); this.auth = typeof auth === 'string' ? () => (auth ? { authorization: `Bearer ${auth}` } : {}) : (path) => ({ authorization: signAccess(auth, path) }); this.cache = new Map(); }
  async #get(path) { const r = await fetch(this.url + path, { signal: AbortSignal.timeout(180_000), headers: this.auth(path) }); if (r.status === 404) return null; if (!r.ok) throw new Error(`solana data source: http ${r.status}`); return r.json(); }
  /** Newest block the source has complete, or null. */
  async latest() { return (await this.#get('/slots/latest'))?.slot ?? null; }
  async has(slot) { return Boolean((await this.#get(`/slots/${slot}`))?.available); }
  async bundle(slot, target) {
    if (!this.cache.has(slot)) { const x = await this.#get(`/slots/${slot}/bundle`); if (!x) throw new Error(`no data for slot ${slot}`); if (this.cache.size > 3) this.cache.clear(); this.cache.set(slot, x); }
    return unpackBundle(this.cache.get(slot), target);
  }
  async certificate(slot) { const x = await this.#get(`/slots/${slot}/certificate`); if (!x) throw new Error(`no certificate for slot ${slot}`); return unpackCert(x); }
}
