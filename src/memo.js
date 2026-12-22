// Answers from memory, so visitors never wait for a chain and a crowd never multiplies the calls to one.
const NONE = Symbol('none');
/**
 * Remembers what `fn` gave. Fresh for `fresh` ms. After that the old answer is still handed out at once
 * while one call fetches a new one, for up to `keep` ms. Without any answer yet callers wait `wait` ms at
 * most and then get `otherwise` (or an error). With `rescue` an answer older than `keep` is still better
 * than none when a new one fails or takes longer than that many ms. Many callers at once make one call.
 */
export function memo(fn, { fresh = 2000, keep = 600_000, wait = 0, rescue = 0, otherwise = NONE, now = Date.now } = {}) {
  let has = false; let value; let at = 0; let busy = null;
  const load = () => (busy ??= Promise.resolve().then(fn).then((v) => { value = v; at = now(); has = true; return v; }).finally(() => { busy = null; }));
  const get = async () => {
    const age = now() - at; if (has && age < fresh) return value;
    const p = load(); if (has && age < keep) { p.catch(() => {}); return value; }
    if (has && rescue) { p.catch(() => {}); let r; try { return await Promise.race([p.catch(() => value), new Promise((ok) => { r = setTimeout(() => ok(value), rescue); })]); } finally { clearTimeout(r); } }
    if (!wait) return p; let t; const late = new Promise((ok, no) => { t = setTimeout(() => (otherwise === NONE ? no(new Error('try again in a moment')) : ok(otherwise)), wait); });
    p.catch(() => {}); try { return await Promise.race([p, late]); } finally { clearTimeout(t); }
  };
  get.clear = () => { has = false; }; return get;
}
/** The same for many keys. The least recently used ones are forgotten. */
export function memoBy(fn, { max = 500, ...o } = {}) {
  const m = new Map(); return (key, ...a) => { let g = m.get(key); if (g) m.delete(key); else { g = memo(() => fn(key, ...a), o); if (m.size >= max) m.delete(m.keys().next().value); } m.set(key, g); return g(); };
}
