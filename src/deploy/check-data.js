// Proves that the Solana data node delivers what a mint needs, before anything is spent on the
// Ethereum contract: one block that wrote the outbox, its state and its finality certificate,
// checked with the same rules the proof and the contract apply.
import { checkBundle, encodeInput } from '../solana/bundle.js';
import { decodeBitmap, finalizePayload, notarPayload, verifyAggregate } from '../solana/certs.js';

/** Throws unless the certificate finalizes the bundle's block. `ranked`: { key, stake } in rank order. Returns the signed share of stake. */
export function checkCertificate(cert, bundle, shredVersion, ranked) {
  if (cert.slot !== bundle.slot || !Buffer.from(cert.blockId).equals(bundle.blockId)) throw new Error('the certificate is for another block');
  const total = ranked.reduce((a, r) => a + BigInt(r.stake), 0n); const share = (agg, payload) => {
    const who = decodeBitmap(agg.bitmap).map((i) => ranked[i]); if (!who.length || who.some((x) => !x)) throw new Error('the certificate names validators outside the set');
    if (!verifyAggregate(payload, agg.signature, who.map((x) => x.key))) throw new Error('a signature in the certificate is wrong'); return Number((who.reduce((a, r) => a + BigInt(r.stake), 0n) * 10_000n) / total) / 100;
  };
  const parts = [share(cert.notar, notarPayload(cert.slot, cert.blockId, shredVersion)), ...(cert.fast ? [] : [share(cert.finalize, finalizePayload(cert.slot, shredVersion))])]; const least = Math.min(...parts); const need = cert.fast ? 80 : 60;
  if (least < need) throw new Error(`only ${least} % of the stake signed, ${need} % are needed`); return least;
}

/**
 * Asks the node for its newest block. When it has none, `touch` writes the outbox once without
 * changing it, which makes the node export that block. With `send` false nothing is sent.
 */
export async function checkData({ data, target, set, slotsPerEpoch, send, touch, say, wait = (ms) => new Promise((r) => setTimeout(r, ms)), tries = 60 }) {
  let slot = await data.latest();
  if (slot === null) {
    say('the data node answers and accepts our signature, but has no block of ours yet. One empty write to the outbox gives it one'); if (!send) return null;
    say(`wrote the outbox: ${(await touch()).signature}`); for (let i = 0; i < tries && slot === null; i++) { await wait(5000); slot = await data.latest(); }
    if (slot === null) throw new Error('the data node did not export the block. Do not deploy the Ethereum contract yet, look at the progress page');
  }
  const b = await data.bundle(slot, target); const e = encodeInput(b); if (!checkBundle(b)) throw new Error(`slot ${slot}: the exported state does not give the bank hash of the block`); const cert = await data.certificate(slot); const { epoch, ranked } = await set();
  if (Math.floor(slot / slotsPerEpoch) !== epoch) { say(`slot ${slot}: block and state are right. Its signatures were not checked, it is from an earlier epoch`); return { slot, signed: null }; }
  const signed = checkCertificate(cert, b, e.shredVersion, ranked); say(`slot ${slot}: block id, bank hash and state are right, and validators with ${signed} % of the stake signed it. The data node is ready`); return { slot, signed };
}
