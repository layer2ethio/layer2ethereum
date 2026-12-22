// /settle. One file, two lives: in the page it connects a wallet and draws, in a worker it checks
// checkpoints. The keys, the signature and the branches are all verified here, in this tab.
import bs58 from 'bs58';
import { ed25519 } from '@noble/curves/ed25519.js';
import { Committee, bitsOf, compareWithSolana, periodOf, readProgramState, verifyUpdate } from '../../src/settlers/verify.js';
import { pickWallet } from './wallets.js';
import { SESSION_SECONDS, ethAddress, resultMessage, sign, startMessage, toHex, fromHex, workValue } from '../../src/settlers/message.js';
import { committeeRoot, headerRoot } from '../../src/lib/ssz.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
if (typeof document === 'undefined') worker(); else page();

// ------------------------------------------------------------------------------------ worker
function worker() {
  let job = null; let wake = null; const say = (type, x = {}) => postMessage({ type, ...x });
  const nap = (ms) => new Promise((r) => { const t = setTimeout(r, ms); wake = () => { clearTimeout(t); r(); }; });
  const ask = async (url, o = {}) => { const r = await fetch(url, { ...o, signal: AbortSignal.timeout(20_000) }); const j = await r.json().catch(() => null); if (!r.ok) throw Object.assign(new Error(j?.error || 'No answer.'), { status: r.status }); return j; };
  const post = (path, body) => ask(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  async function solana() {
    for (const u of job.cfg.solanaRpc) try {
      const v = (await ask(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getAccountInfo', params: [job.cfg.state, { encoding: 'base64', commitment: 'confirmed' }] }) })).result?.value;
      if (v?.owner === job.cfg.program) return readProgramState(Uint8Array.from(atob(v.data[0]), (c) => c.charCodeAt(0)));
    } catch { /* the next one */ } return null;
  }
  /** Where the committee is known from: Solana, else a public Ethereum node, else the site. */
  async function knownRoot(period, update) {
    if (job.cfg.state) { const r = (await solana())?.committees[period]; if (r && !/^0x0+$/.test(r)) return { root: r, from: 'solana' }; }
    const fin = update.finalized_header.beacon; if (periodOf(fin.slot) === period) for (const u of job.cfg.beacon) try { return { root: '0x' + committeeRoot((await ask(`${u}/eth/v1/beacon/light_client/bootstrap/0x${headerRoot(fin).toString('hex')}`)).data.current_sync_committee).toString('hex'), from: 'ethereum' }; } catch { /* the next one */ } return null;
  }
  const committees = new Map(); const finished = new Set();
  async function check(c) {
    const period = periodOf(c.update.signature_slot); let k = committees.get(period); const t0 = performance.now(); let keysMs = 0;
    if (!k) { const [json, known] = await Promise.all([ask(`/api/settle/committee/${period}`), knownRoot(period, c.update)]); const t = performance.now(); k = { set: new Committee(json, (known ?? json).root), from: known?.from ?? 'site' }; for (let i = 0; i < 512; i += 8) { for (let j = i; j < i + 8; j++) k.set.point(j); await wait(0); } keysMs = performance.now() - t; committees.set(period, k); }
    const bits = bitsOf(c.update.sync_aggregate.sync_committee_bits); say('begin', { slot: c.slot, bits }); const t1 = performance.now(); let paused = 0;
    const seen = await verifyUpdate(c.update, k.set, { onSigners: (part) => say('signers', { slot: c.slot, part }), pause: async () => { const p = performance.now(); await wait(18); paused += performance.now() - p; } });
    const ms = { keys: Math.round(keysMs), check: Math.round(performance.now() - t1 - paused), all: Math.round(performance.now() - t0) };
    if (seen.slot !== c.slot) throw new Error('This is another checkpoint than announced.'); const { aggregate, ...show } = seen; say('checked', { ...show, ms, committee: k.from });
    let held = 'off'; if (job.cfg.state) for (let i = 0; ; i++) { const s = await solana(); held = s ? compareWithSolana(s, seen) : 'missing'; if (held === 'same' || i === 8) break; say('waiting', { slot: c.slot }); await nap(20_000); if (!job) return; }
    if (held === 'same') say('solana', { slot: c.slot });
    const s = job.session; const r = { tabKey: s.tabKey, slot: c.slot, root: seen.root, value: workValue(aggregate, bs58.decode(s.wallet), c.slot), solana: held };
    const a = await post('/api/settle/result', { ...r, signature: sign(resultMessage({ wallet: s.wallet, ...r }), fromHex(s.seed)) }); finished.add(c.slot); say('settled', { slot: c.slot, checkpoints: a.checkpoints, counted: a.counted });
  }
  async function run() {
    while (job) {
      let pause = 10_000;
      try {
        if (job.session.expires * 1000 <= Date.now()) { say('expired'); job = null; return; }
        const cur = await ask('/api/settle/current'); const skew = Date.now() - cur.now; const next = cur.next ? cur.next + skew : null; say('next', { next, rewards: cur.rewards && { ...cur.rewards, endsAt: cur.rewards.endsAt + skew } });
        for (const c of cur.open.slice(0, 2).reverse()) { if (!job) return; if (finished.has(c.slot)) continue; try { await check(c); } catch (e) { if (e.status === 401) { say('expired'); job = null; return; } if (e.status === 409 || e.status === 404) finished.add(c.slot); else { if (e.step) finished.add(c.slot); say('problem', { slot: c.slot, step: e.step ?? null, text: e.message }); } } }
        const left = (next ?? 0) - Date.now(); pause = left > 0 ? Math.min(left + Math.random() * 12_000, 60_000) : 8_000 + Math.random() * 4_000; // short naps, so a tab that slept notices quickly
      } catch { say('offline'); }
      if (job) await nap(pause);
    }
  }
  onmessage = ({ data }) => { if (data.type === 'start') { const idle = !job; job = data; if (idle) run(); } else if (data.type === 'wake') wake?.(); };
}

// ------------------------------------------------------------------------------------ page
function page() {
  const $ = (s) => document.querySelector(s); const cfg = JSON.parse($('#cfg').textContent); const S = { wallet: null, w: null, session: null, rewards: cfg.rewards, next: null, count: 0, busy: false, form: true };
  const go = $('#go'); const msg = $('#msg'); const eth = $('#eth'); const short = (a) => a.slice(0, 5) + '…' + a.slice(-4); const num = (n) => Number(n).toLocaleString('en-US'); const keep = { get: () => { try { return JSON.parse(sessionStorage.getItem('l2e:settle')); } catch { return null; } }, set: (v) => { try { if (v) sessionStorage.setItem('l2e:settle', JSON.stringify(v)); else sessionStorage.removeItem('l2e:settle'); } catch { /* private mode */ } } };
  const solText = (n) => (Math.floor(Number(n) / 1e5) / 1e4).toLocaleString('en-US', { maximumFractionDigits: 4 }); const exact = (n) => { const b = BigInt(n); return `${b / 10n ** 9n}.${String(b % 10n ** 9n).padStart(9, '0')}`.replace(/\.?0+$/, ''); };

  const phone = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent); const say = (t) => { msg.textContent = t; };
  const clock = (ms) => { const s = Math.max(0, Math.ceil(ms / 1000)); const p = (n) => String(n).padStart(2, '0'); return s >= 3600 ? `${Math.floor(s / 3600)}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}` : `${Math.floor(s / 60)}:${p(s % 60)}`; };
  const line = (id, text) => { const e = $('#' + id); e.hidden = !text; if (text) e.querySelector('dd').textContent = text; };

  function draw() {
    const on = Boolean(S.session) && !S.form; const needEth = Boolean(S.rewards?.sol); $('#ethField').hidden = on || !S.wallet || !needEth; $('#run').hidden = !on; $('#stop').hidden = !on; go.hidden = on; $('#change').hidden = !on || !needEth;
    if (!on) { go.disabled = S.busy; go.textContent = S.busy ? 'Confirm in your wallet' : !S.wallet ? ('Connect Solana wallet') : needEth && !ethAddress(eth.value) ? 'Enter your Ethereum address' : 'Start settling'; if (S.wallet && needEth && !ethAddress(eth.value)) go.disabled = true; }
    $('#home').className = `btn ${on ? 'btn-solid' : 'btn-ghost'}`; line('rWallet', S.wallet ?? S.session?.wallet ? short(S.wallet ?? S.session.wallet) : ''); line('rEth', S.session?.eth ? short(S.session.eth) : '');
    const big = $('#count'); big.hidden = !S.count; $('#idle').hidden = Boolean(S.count); if (S.count) { $('#n').textContent = num(S.count); $('#nl').textContent = S.count === 1 ? 'checkpoint settled by you' : 'checkpoints settled by you'; } document.title = on && S.count ? `${num(S.count)} settled | Layer 2 Ethereum` : 'Settle | Layer 2 Ethereum';
  }
  const tick = () => { const left = S.next ? S.next - Date.now() : 0; line('rNext', S.session && S.next ? (left > 0 ? clock(left) : 'Any moment now') : ''); const p = S.rewards?.open ? S.rewards.endsAt - Date.now() : 0; line('rPay', S.session && p > 0 ? clock(p) : ''); };
  setInterval(tick, 1000);

  async function mine() {
    const w = S.wallet ?? S.session?.wallet; if (!w) return; const r = await fetch('/api/settle/wallet?address=' + w).then((x) => (x.ok ? x.json() : null)).catch(() => null); if (!r) return; S.count = Math.max(S.count, r.checkpoints); line('rOwed', S.rewards && Number(r.owed) >= 1e5 ? `${solText(r.owed)} SOL` : '');
    const l2e = Math.floor(Number(r.l2e?.earnedL2e ?? 0) * 100) / 100; line('rL2e', l2e ? num(l2e) : '');
    const here = r.payouts.filter((p) => p.status === 'arrived').reduce((a, p) => a + BigInt(p.lamports), 0n); const home = $('#home'); home.hidden = !here; if (here) { home.href = '/bridge?from=ethereum&amount=' + exact(here); home.onclick = () => { try { sessionStorage.setItem('l2e:home', w); } catch { /* filled in by hand then */ } }; line('rHere', `${solText(here)} wrapped SOL`); } else line('rHere', ''); draw();
  }
  let worker = null; let lit = 0;
  const NAMES = { committee: 'These keys are not the known committee.', quorum: 'Too few signers approved this checkpoint.', signature: 'The signature of this checkpoint does not match.', finality: 'The finality proof of this checkpoint does not match.', execution: 'The block does not belong to this checkpoint.', solana: 'Solana holds another block for this checkpoint.', shape: 'This checkpoint came in broken.' };
  function begin(session) {
    S.session = session; S.form = false; keep.set(session); say(''); worker?.terminate(); worker = new Worker(cfg.script);
    worker.onmessage = ({ data: d }) => {
      if (d.type === 'next') { S.next = d.next; if (JSON.stringify(S.rewards) !== JSON.stringify(d.rewards)) { S.rewards = d.rewards; draw(); } tick(); }
      if (d.type === 'begin') { lit = 0; for (const k of ['rBlock', 'rSig', 'rFin', 'rSol']) line(k, ''); dispatchEvent(new CustomEvent('l2e:signers', { detail: { bits: d.bits } })); say(''); }
      if (d.type === 'signers') { lit += d.part.length; line('rKeys', `${lit} of 512`); dispatchEvent(new CustomEvent('l2e:signers', { detail: { lit: d.part } })); }
      if (d.type === 'checked') { line('rBlock', num(d.block)); line('rSig', 'Matches'); line('rFin', 'Proven'); document.body.dataset.checked = JSON.stringify(d.ms); document.body.dataset.committee = d.committee; }
      if (d.type === 'solana') line('rSol', 'Holds the same block');
      if (d.type === 'waiting') say('Waiting for Solana to store this block.');
      if (d.type === 'settled') { S.count = Math.max(S.count, d.checkpoints); say('Checkpoint settled. Keep this tab open.'); document.body.dataset.settled = d.slot; draw(); mine(); }
      if (d.type === 'problem') say(NAMES[d.step] ?? 'That check did not finish. Trying again.');
      if (d.type === 'offline') say('No connection. Trying again.');
      if (d.type === 'expired') { end(); say('A day has passed. Sign once more to go on.'); }
    };
    worker.postMessage({ type: 'start', session, cfg: { program: cfg.program, state: cfg.state, solanaRpc: cfg.solanaRpc, beacon: cfg.beacon } }); draw(); mine();
  }
  function end() { worker?.terminate(); worker = null; S.session = null; S.form = true; S.next = null; keep.set(null); tick(); draw(); }

  async function connect() { const c = await pickWallet('solana', 'message'); if (!c) return; S.w = c; S.wallet = c.address; S.sign = c.sign; draw(); mine(); }
  async function start() {
    const seed = crypto.getRandomValues(new Uint8Array(32)); const a = { wallet: S.wallet, tabKey: bs58.encode(ed25519.getPublicKey(seed)), eth: S.rewards?.sol ? ethAddress(eth.value) : '', origin: location.origin, expires: Math.floor(Date.now() / 1000) + SESSION_SECONDS };
    const signature = toHex(new Uint8Array(await S.sign(new TextEncoder().encode(startMessage(a))))); const r = await fetch('/api/settle/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...a, signature }) }); const j = await r.json().catch(() => null); if (!r.ok) throw new Error(j?.error || 'That did not go through. Try again.');
    begin({ ...a, seed: toHex(seed) });
  }
  go.onclick = async () => {
    say(''); try {
      if (!S.wallet) await connect(); else { S.busy = true; draw(); await start(); }
    } catch (e) { fail(e); } finally { S.busy = false; draw(); }
  };
  const fail = (e) => { say(e?.code === 4001 || /reject|cancel|denied/i.test(e?.message) ? 'Cancelled in your wallet.' : e?.message || 'That did not go through.'); };
  $('#stop').onclick = () => { end(); say(''); }; $('#change').onclick = () => { if (!S.wallet) S.count = 0; eth.value = S.session?.eth || ''; end(); say(''); };
  $('#fill').onclick = async () => { try { const c = await pickWallet('ethereum'); if (c) eth.value = ethAddress(c.address) ?? ''; draw(); } catch (e) { fail(e); } };
  eth.oninput = () => { const v = eth.value.trim(); say(/^0x[0-9a-fA-F]{40}$/.test(v) && !ethAddress(v) ? 'That address has a typing mistake.' : ''); draw(); };
  for (const e of ['visibilitychange', 'online', 'focus', 'pageshow']) (e === 'visibilitychange' ? document : window).addEventListener(e, () => { if (!document.hidden) { worker?.postMessage({ type: 'wake' }); tick(); } });
  const old = keep.get(); if (old?.expires * 1000 > Date.now() + 60_000 && old.origin === location.origin) begin(old); draw();
}
