// Off-chain helper for the on-chain hash-to-G2: finds the square root and the inverses the
// program needs. The program checks every value, so this code is not trusted.
import { bls12_381 as bls } from '@noble/curves/bls12-381.js';
import { hash_to_field } from '@noble/curves/abstract/hash-to-curve.js';
import { sha256 } from '@noble/hashes/sha2.js';

const F2 = bls.fields.Fp2;
const P = bls.fields.Fp.ORDER;
const A = { c0: 0n, c1: 240n };
const B = { c0: 1012n, c1: 1012n };
const Z = { c0: P - 2n, c1: P - 1n };
export const ETH_DST = 'BLS_SIG_BLS12381G2_XMD:SHA-256_SSWU_RO_POP_';
const X_DEN = [
  { c0: 0n, c1: P - 72n },
  { c0: 12n, c1: P - 12n },
];
const k = 0x1a0111ea397fe69a4b1ba7b6434bacd764774b84f38512bf6730d2a0f6b0f6241eabfffeb153ffffb9feffffffffa8fbn;
const Y_DEN = [
  { c0: k, c1: k },
  { c0: 0n, c1: P - 216n },
  { c0: 18n, c1: P - 18n },
];

const poly = (c, x) => {
  let acc = F2.add(x, c[c.length - 1]);
  for (let i = c.length - 2; i >= 0; i--) acc = F2.add(F2.mul(acc, x), c[i]);
  return acc;
};
const le48 = (x) => {
  const o = new Uint8Array(48);
  for (let i = 0; i < 48; i++) { o[i] = Number(x & 255n); x >>= 8n; }
  return o;
};
export const fp2le = (v) => Buffer.concat([le48(v.c0), le48(v.c1)]);
const sgn0 = (x) => (x.c0 & 1n) || (x.c0 === 0n ? x.c1 & 1n : 0n);

function hint(u) {
  const zu2 = F2.mul(Z, F2.sqr(u));
  const inv = F2.inv(F2.add(F2.sqr(zu2), zu2));
  let x = F2.mul(F2.neg(F2.div(B, A)), F2.add(F2.ONE, inv));
  const g = (v) => F2.add(F2.mul(F2.add(F2.sqr(v), A), v), B);
  let y; let flag = 0;
  try { y = F2.sqrt(g(x)); } catch { flag = 1; x = F2.mul(zu2, x); y = F2.sqrt(g(x)); }
  if (sgn0(y) !== sgn0(u)) y = F2.neg(y);
  const isoInv = F2.inv(F2.mul(poly(X_DEN, x), poly(Y_DEN, x)));
  return Buffer.concat([Buffer.from([flag]), fp2le(inv), fp2le(y), fp2le(isoInv)]);
}

export function hashToG2Hints(msg, dst = ETH_DST) {
  const u = hash_to_field(msg, 2, { DST: dst, p: P, m: 2, k: 128, expand: 'xmd', hash: sha256 });
  return Buffer.concat(u.map(([c0, c1]) => hint({ c0, c1 })));
}
export function g2ToLe(point) {
  const { x, y } = point.toAffine();
  return Buffer.concat([fp2le(x), fp2le(y)]);
}
