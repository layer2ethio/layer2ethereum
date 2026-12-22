#!/usr/bin/env node
// Checks an Ethereum node against the finalized Ethereum state root stored on Solana before
// letting anything rely on it.
//
//   state-guard --program <id> [--eth http://127.0.0.1:8545] [--solana <rpc,...>]
//               [--start -- geth --datadir ...]   run a node, check it once it answers, stop it on mismatch
//               [--watch <seconds>]               keep checking
//
// Exit codes: 0 match, 2 mismatch, 3 cannot tell (node not synced that far, or no connection),
// 1 bad usage. With --start the node's own exit code is passed on when all checks were fine.
import { spawn } from 'node:child_process';
import { Eth, Sol } from '../src/net.js';
import { Program, readState } from '../src/solana/program.js';
import { loadConfig } from '../src/config.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function compare({ eth, sol, program }) {
  const a = await sol.run((c) => c.getAccountInfo(program.state, 'finalized')); if (!a) return { code: 3, text: 'the program has no state on Solana' };
  if (!a.owner.equals(program.id)) return { code: 3, text: 'state account has another owner' };
  const { roots } = readState(a.data); if (!roots.length) return { code: 3, text: 'Solana has no finalized Ethereum block yet' };
  // newest stored block that the node already has
  for (const r of roots) {
    const b = await eth.block(r.blockNumber).catch(() => null); if (!b) continue;
    const same = b.stateRoot === r.stateRoot && b.hash === r.blockHash; const what = `block ${r.blockNumber}: node ${b.stateRoot} hash ${b.hash}, Solana ${r.stateRoot} hash ${r.blockHash}`;
    return { code: same ? 0 : 2, text: `${same ? 'MATCH' : 'MISMATCH'} ${what}`, block: r.blockNumber };
  }
  return { code: 3, text: `the node does not have any of the last ${roots.length} finalized blocks Solana knows (newest ${roots[0].blockNumber})` };
}
export async function main(argv) {
  const cut = argv.indexOf('--'); const own = cut < 0 ? argv : argv.slice(0, cut); const cmd = cut < 0 ? [] : argv.slice(cut + 1); const opt = (n, d) => { const i = own.indexOf(n); return i < 0 ? d : own[i + 1]; };
  const cfg = loadConfig(); const id = opt('--program', cfg.judgeProgram); if (!id || own.includes('--help') || (own.includes('--start') && !cmd.length)) { console.error('usage: state-guard --program <solana program id> [--eth <rpc>] [--solana <rpc,...>] [--watch <seconds>] [--wait <seconds>] [--start -- <node command>]'); return 1; }
  const ctx = { eth: new Eth([opt('--eth', 'http://127.0.0.1:8545')]), sol: new Sol(opt('--solana', cfg.solanaRpc.join(',')).split(',')), program: new Program(id) }; const watch = Number(opt('--watch', 0)); const wait = Number(opt('--wait', cmd.length ? 86400 : 0));
  let child = null; let ended = null; const stop = async (why) => { if (!child || ended !== null) return; console.error(`state-guard: stopping the node, ${why}`); child.kill('SIGTERM'); for (let i = 0; i < 60 && ended === null; i++) await sleep(500); if (ended === null) child.kill('SIGKILL'); };
  if (cmd.length) { child = spawn(cmd[0], cmd.slice(1), { stdio: 'inherit' }); child.once('error', (e) => { console.error('state-guard:', e.message); ended = 1; }); child.once('exit', (c, s) => { ended = c ?? (s ? 1 : 0); }); for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => child.kill(s)); }
  const from = Date.now(); let good = false;
  for (;;) {
    if (child && ended !== null) return ended;
    const r = await compare(ctx).catch((e) => ({ code: 3, text: e.message })); if (r.code !== 3 || !good) console.error('state-guard:', r.text);
    if (r.code === 2) { await stop('its chain differs from the one Solana finalized'); return 2; }
    if (r.code === 0) { good = true; if (!child && !watch) return 0; }
    if (r.code === 3 && !good && Date.now() - from >= wait * 1000) { await stop('it could not be checked in time'); return 3; }
    for (let left = good ? watch || 384 : 5; left > 0 && !(child && ended !== null); left -= 0.5) await sleep(500);
  }
}
if (process.argv[1] && import.meta.url === new URL(`file://${(await import('node:fs')).realpathSync(process.argv[1])}`).href) process.exit(await main(process.argv.slice(2)));
