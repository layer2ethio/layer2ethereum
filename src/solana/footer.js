// The finality certificate a block's footer carries for an earlier block. Kept apart from certs.js
// so the data node does not need the curve library.
/** Finality certificate out of a block footer component (entry crate layout), or null. */
export function parseFooterCertificate(c) {
  let o = 14 + 32 + 8; o += 1 + c[o]; // bank hash, producer time, user agent
  if (c[o++] !== 1) return null;
  const slot = Number(c.readBigUInt64LE(o)); o += 8;
  const blockId = c.subarray(o, o + 32); o += 32;
  const agg = () => { const signature = c.subarray(o, o + 96); o += 96; const n = c.readUInt16LE(o); o += 2; const bitmap = c.subarray(o, o + n); o += n; return { signature, bitmap }; };
  const final = agg(); const notar = c[o++] === 1 ? agg() : null;
  // one aggregate = fast finalization (it signs the notarize vote); two = slow finalization
  return notar ? { fast: false, slot, blockId, notar, finalize: final } : { fast: true, slot, blockId, notar: final };
}
