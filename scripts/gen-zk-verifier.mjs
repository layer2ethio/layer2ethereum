// Compiles the field arithmetic of ZisK's generated pilfflonk verifier (Yul) into a flat list of
// operations for the Solana program: solana/programs/judge/src/zk_code.rs and zk_code.bin.
//
// The Yul is executed symbolically. Its control flow does not depend on the proof (exponents and
// loop lengths are constants), so the result is a straight line program over BLS12-381's scalar
// field. Only the hashing, the curve operations and the pairing are written by hand (zk.rs).
import fs from 'node:fs';
const root = new URL('../', import.meta.url);
const src = fs.readFileSync(new URL('ethereum/src/vendor/PilfflonkVerifier.sol', root), 'utf8');
const R = 52435875175126190479447740508185965837690552500527637822603658699938581184513n;

// ---------------------------------------------------------------- parse
const consts = new Map([...src.matchAll(/uint256 constant (\w+)\s*=\s*(\w+);/g)].map((m) => [m[1], BigInt(m[2])]));
let asm = src.slice(src.indexOf('assembly {') + 10); asm = asm.replace(/\/\/[^\n]*/g, '');
const tok = asm.match(/:=|->|[{}(),]|0x[0-9a-fA-F]+|\d+|[A-Za-z_]\w*/g); let p = 0;
const next = (t) => { if (t && tok[p] !== t) throw new Error(`expected ${t} got ${tok[p]} at ${p}`); return tok[p++]; };
const expr = () => { const t = next(); if (/^\d|^0x/.test(t)) return { n: BigInt(t) }; if (tok[p] === '(') { next('('); const a = []; while (tok[p] !== ')') { a.push(expr()); if (tok[p] === ',') next(); } next(')'); return { call: t, a }; } return { v: t }; };
const block = () => { next('{'); const b = []; while (tok[p] !== '}') b.push(stmt()); next('}'); return b; };
function stmt() {
  if (tok[p] === '{') return { block: block() };
  if (tok[p] === 'function') { next(); const name = next(); next('('); const args = []; while (tok[p] !== ')') { args.push(next()); if (tok[p] === ',') next(); } next(')'); let ret = null; if (tok[p] === '->') { next(); ret = next(); } return { fn: name, args, ret, body: block() }; }
  if (tok[p] === 'let') { next(); const v = next(); if (tok[p] === ':=') { next(); return { let: v, e: expr() }; } return { let: v }; }
  if (tok[p] === 'if') { next(); const c = expr(); return { if: c, body: block() }; }
  if (tok[p] === 'for') { next(); const init = block(); const c = expr(); const post = block(); return { for: c, init, post, body: block() }; }
  if (tok[p + 1] === ':=') { const v = next(); next(); return { set: v, e: expr() }; }
  return { e: expr() };
}
const prog = []; while (tok[p] !== '}') prog.push(stmt());
const fns = new Map(prog.filter((s) => s.fn).map((s) => [s.fn, s]));

// ---------------------------------------------------------------- symbolic execution
const ops = []; // { op, a, b, bound, id }
const nodes = new Map(); const mem = new Map([[0x60n, R], [0x40n, consts.get('lastMem')]]); const inputs = new Map(); const terms = [];
const sym = (x) => typeof x === 'object';
const emit = (op, a, b, k) => { const key = `${op}|${sym(a) ? 's' + a.id : a}|${sym(b) ? 's' + b.id : b}`; if (nodes.has(key)) return nodes.get(key); const n = { op, a, b, id: ops.length, bound: k }; ops.push(n); nodes.set(key, n); return n; };
const konst = new Map(); const K = (v) => { v = ((v % R) + R) % R; if (!konst.has(v)) konst.set(v, { konst: v, id: 'k' + v, bound: 1 }); return konst.get(v); };
const S = (x) => (sym(x) ? x : K(x));
const input = (o) => { o = Number(o); if (!inputs.has(o)) inputs.set(o, { input: o, id: 'i' + o, bound: 2 }); return inputs.get(o); };
const chal = new Map(); // memory addresses the hand written part fills
const mul = (x, y) => { if (!sym(x) && !sym(y)) return (x * y) % R; if (x === 1n) return y; if (y === 1n) return x; const [a, b] = [S(x), S(y)]; if (a.bound * b.bound > 2 ** 24) throw new Error('bound'); return emit('mul', a, b, 2); };
const add = (x, y) => {
  if (!sym(x) && !sym(y)) return (x + y) % R; if (x === 0n) return y; if (y === 0n) return x;
  if (y.neg) { const a = S(x); const q = y.neg; const step = [2, 8, 64].find((k) => k >= q.bound); if (!step) throw new Error('sub bound'); return emit('sub' + step, a, q, a.bound + step); }
  if (x.neg) return add(y, x); const [a, b] = [S(x), S(y)]; return emit('add', a, b, a.bound + b.bound);
};
const settle = (x) => (x?.neg ? add(0n === 0n ? K(0n) : 0n, x) : x);
class Fail {}
function call(name, a, env) {
  switch (name) {
    case 'mload': { const v = mem.get(a[0]); if (v === undefined) { const n = { chal: Number(a[0]), id: 'c' + a[0], bound: 2 }; mem.set(a[0], n); chal.set(Number(a[0]), n); return n; } return v; }
    case 'mstore': mem.set(a[0], settle(a[1])); return;
    case 'calldataload': return input(a[0]);
    case 'mulmod': if (a[2] !== R) throw new Error('modulus'); return mul(settle(a[0]), settle(a[1]));
    case 'addmod': if (a[2] !== R) throw new Error('modulus'); return add(a[0], a[1]);
    case 'sub': if (sym(a[1])) { if (a[0] !== R) throw new Error('sub'); return a[1].neg ? a[1].neg : { neg: a[1] }; } return a[0] - a[1];
    case 'add': return a[0] + a[1]; case 'mul': return a[0] * a[1]; case 'shr': return a[1] >> a[0]; case 'and': return a[0] & a[1];
    case 'gt': return a[0] > a[1] ? 1n : 0n; case 'lt': return a[0] < a[1] ? 1n : 0n;
    case 'eq': if (sym(a[0]) && a[1] === 1n) return { isOne: a[0] }; throw new Error('eq');
    case 'iszero': if (sym(a[0])) return a[0].isOne ? { failUnlessOne: a[0].isOne } : { failIfZero: a[0] }; return a[0] === 0n ? 1n : 0n;
    case 'fail': throw new Fail();
    case 'addC': terms.push({ at: Number(a[1]), s: settle(a[2]) }); return a[0] + 160n;
    case 'addK': terms.push({ k: [a[1], a[2], a[3], a[4]], s: settle(a[5]) }); return a[0] + 160n;
    case 'sumP': return;
    default: { const f = fns.get(name); if (!f) throw new Error('unknown ' + name); const e = new Map(f.args.map((n, i) => [n, a[i]])); if (f.ret) e.set(f.ret, 0n); run(f.body, e); return f.ret ? e.get(f.ret) : undefined; }
  }
}
const ev = (x, env) => (x.n !== undefined ? x.n : x.v !== undefined ? (env.has(x.v) ? env.get(x.v) : consts.get(x.v) ?? (() => { throw new Error('var ' + x.v); })()) : call(x.call, x.a.map((y) => ev(y, env)), env));
function run(body, env) {
  for (const s of body) {
    if (s.let) env.set(s.let, s.e ? ev(s.e, env) : 0n);
    else if (s.set) env.set(s.set, ev(s.e, env));
    else if (s.if) { const c = ev(s.if, env); if (sym(c)) { if (c.failUnlessOne) emit('one', S(c.failUnlessOne), K(0n), 0); else if (c.failIfZero) emit('nonzero', S(settle(c.failIfZero)), K(0n), 0); else throw new Error('cond'); if (s.body.length !== 1 || s.body[0].e?.call !== 'fail') throw new Error('unexpected branch'); } else if (c !== 0n) run(s.body, env); }
    else if (s.for) { run(s.init, env); while (ev(s.for, env) !== 0n) { run(s.body, env); run(s.post, env); } }
    else if (s.block) run(s.block, env); else ev(s.e, env);
  }
}
for (const f of ['computeZh', 'computeZi', 'computeQ', 'computeZ', 'computeInversions', 'computeR', 'computeP']) call(f, f === 'computeQ' ? [7364n] : [], new Map());

// ---------------------------------------------------------------- registers
// Layout: inputs (proof words 30.. = byte 964.. and the public digest), challenges, then temporaries.
const CH = ['pCh2_0', 'pCh2_1', 'pStdVc', 'pXiSeed', 'pAlpha', 'pY'].map((n) => Number(consts.get(n)));
for (const c of chal.keys()) if (!CH.includes(c)) throw new Error('reads memory nobody wrote: ' + c);
const IN0 = 964; const NIN = (7364 - IN0) / 32 + 1; const T0 = NIN + CH.length;
const consts_ = [...konst.values()]; const reg = new Map();
const where = (x) => (x.konst !== undefined ? 0x8000 | consts_.indexOf(x) : x.input !== undefined ? (x.input - IN0) / 32 : x.chal !== undefined ? NIN + CH.indexOf(x.chal) : reg.get(x.id));
const last = new Map(); ops.forEach((o, i) => { for (const x of [o.a, o.b]) if (x.op) last.set(x.id, i); }); for (const t of terms) if (t.s.op) last.set(t.s.id, Infinity);
const free = []; let high = 0; const code = []; const OP = { mul: 0, add: 1, sub2: 2, sub8: 3, sub64: 4, one: 5, nonzero: 6 };
ops.forEach((o, i) => {
  if (!last.has(o.id) && !['one', 'nonzero'].includes(o.op)) return; // dead
  const a = where(o.a); const b = where(o.b);
  for (const x of new Set([o.a, o.b])) if (x.op && last.get(x.id) === i) free.push(reg.get(x.id));
  let d = 0; if (last.has(o.id)) { free.sort((x, y) => y - x); d = free.length ? free.pop() : T0 + high++; reg.set(o.id, d); }
  code.push([OP[o.op], d, a, b]);
});
for (const c of konst.values()) if (!Number.isFinite(c.bound)) throw new Error();
// ---------------------------------------------------------------- output
const W = 28n; const L = 10; const MR = (1n << (W * BigInt(L))) % R;
const limbs = (v) => '[' + Array.from({ length: L }, (_, i) => '0x' + ((v >> (W * BigInt(i))) & (i < L - 1 ? 0xfffffffn : 0xffffffffn)).toString(16)).join(', ') + ']';
const inv28 = () => { let x = 1n; const q = R & 0xfffffffn; for (let i = 0; i < 6; i++) x = (x * (2n - q * x)) & 0xfffffffn; return ((1n << W) - x) & 0xfffffffn; };
const bin = Buffer.alloc(code.length * 8); code.forEach((c, i) => { bin.writeUInt16LE(c[0], 8 * i); bin.writeUInt16LE(c[1], 8 * i + 2); bin.writeUInt16LE(c[2], 8 * i + 4); bin.writeUInt16LE(c[3], 8 * i + 6); });
fs.writeFileSync(new URL('solana/programs/judge/src/zk_code.bin', root), bin);
const le48 = (hi, lo) => { let v = (hi << 256n) | lo; const o = []; for (let i = 0; i < 48; i++) { o.push(Number(v & 255n)); v >>= 8n; } return o; };
const g1 = (k) => [...le48(k[0], k[1]), ...le48(k[2], k[3])];
const c = (n) => consts.get(n);
let mm = ['#[inline(never)]', 'pub fn fr_mul(a: &[u32; 10], b: &[u32; 10]) -> [u32; 10] {', '    let mut m = [0u32; 10];', '    let mut r = [0u32; 10];', '    let mut t: u64 = 0;'];
const rl = Array.from({ length: L }, (_, i) => (R >> (W * BigInt(i))) & 0xfffffffn); const n0 = inv28();
for (let k = 0; k < 2 * L - 1; k++) {
  for (let i = Math.max(0, k - L + 1); i <= Math.min(k, L - 1); i++) mm.push(`    t = t.wrapping_add((a[${i}] as u64).wrapping_mul(b[${k - i}] as u64));`);
  for (let i = Math.max(0, k - L + 1); i <= Math.min(k - 1, L - 1); i++) mm.push(`    t = t.wrapping_add((m[${i}] as u64).wrapping_mul(0x${rl[k - i].toString(16)}));`);
  if (k < L) { mm.push(`    m[${k}] = (t as u32).wrapping_mul(0x${n0.toString(16)}) & 0xfffffff;`, `    t = t.wrapping_add((m[${k}] as u64).wrapping_mul(0x${rl[0].toString(16)})) >> 28;`); } else mm.push(`    r[${k - L}] = (t as u32) & 0xfffffff;`, '    t >>= 28;');
}
mm.push('    r[9] = t as u32;', '    r', '}');
const srcOf = (t) => (t.k ? `Point::Fixed(&[${g1(t.k).join(', ')}])` : `Point::Proof(${t.at - 4})`);
fs.writeFileSync(new URL('solana/programs/judge/src/zk_code.rs', root), `// Generated by scripts/gen-zk-verifier.mjs from ethereum/src/vendor/PilfflonkVerifier.sol
// (ZisK v1.5.0-alpha, MIT OR Apache-2.0). Do not edit.
pub enum Point {
    Fixed(&'static [u8; 96]),
    Proof(usize),
}
/// ops as u16 quadruples: operation, destination, left, right
pub static CODE: &[u8] = include_bytes!("zk_code.bin");
pub const INPUTS: usize = ${NIN};
pub const REGS: usize = ${T0 + high};
pub const DIGEST_BE: [u8; 32] = [${[...Buffer.from(c('DIGEST').toString(16).padStart(64, '0'), 'hex')].join(', ')}];
pub const R_LE: [u64; 4] = [${[0, 1, 2, 3].map((i) => '0x' + ((R >> BigInt(64 * i)) & ((1n << 64n) - 1n)).toString(16)).join(', ')}];
pub const R2: [u32; 10] = ${limbs((MR * MR) % R)};
pub const R_2: [u32; 10] = ${limbs(2n * R)};
pub const R_8: [u32; 10] = ${limbs(8n * R)};
pub const R_64: [u32; 10] = ${limbs(64n * R)};
pub static CONSTS: [[u32; 10]; ${consts_.length}] = [
${consts_.map((k) => '    ' + limbs((k.konst * MR) % R) + ',').join('\n')}
];
pub static TERMS: [(Point, u16); ${terms.length}] = [
${terms.map((t) => `    (${srcOf(t)}, ${where(S(t.s))}),`).join('\n')}
];
pub const G2_ONE: [u8; 192] = [${[...le48(c('G2_0'), c('G2_1')), ...le48(c('G2_2'), c('G2_3')), ...le48(c('G2_4'), c('G2_5')), ...le48(c('G2_6'), c('G2_7'))].join(', ')}];
pub const G2_NEG_X: [u8; 192] = [${[...le48(c('NX2_0'), c('NX2_1')), ...le48(c('NX2_2'), c('NX2_3')), ...le48(c('NX2_4'), c('NX2_5')), ...le48(c('NX2_6'), c('NX2_7'))].join(', ')}];

${mm.join('\n')}
`);
console.log('ops', code.length, 'mul', code.filter((x) => x[0] === 0).length, 'registers', T0 + high, 'constants', consts_.length, 'terms', terms.length, 'max bound', Math.max(...ops.map((o) => o.bound)));
