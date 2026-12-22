// What the wallet needs, worked out from measured transaction counts and live prices.
import fs from 'node:fs';
import { COMMITTEE_LEN, STATE_LEN } from './solana/program.js';

export const CHECKPOINTS_PER_DAY = 225; // 86400 / (32 * 12)
// Measured on real mainnet blocks and in the tests.
export const PER = {
  data: { tx: 250, cu: 60_000 }, // one checkpoint block's data, average mainnet block
  proof: { tx: 13, cu: 180_000 }, // one execution proof: upload, 5 checks, closing
  light: { tx: 7, cu: 130_000 }, // one light client update
  committee: { tx: 30, cu: 95_000, perDay: 24 / 27.3 }, validators: { tx: 29, cu: 285_000, perDay: 0.92 },
  exit: { tx: 5, cu: 60_000 },
};
export const PROGRAM_BYTES = 217_048; // artifacts/judge.so, used when the file is not there
export const GAS = { deploy: 9_000_000, solanaBlock: 1_130_000, claim: 110_000 };
export const ASSUMED = { exits: 10, batches: 5, deposits: 10 }; // per day, on top of the fixed work
const file = new URL('../artifacts/judge.so', import.meta.url);
export const programSize = () => { try { return fs.statSync(file).size; } catch { return PROGRAM_BYTES; } };

/** @param rent (bytes) => lamports @param gasWei current base fee plus tip */
export async function costs({ rent, gasWei, microLamports, every = 1, postData = true, prove = true }) {
  const fee = ({ tx, cu }) => tx * (5000 + (cu * microLamports) / 1e6); const n = CHECKPOINTS_PER_DAY / every; const size = programSize();
  const daily = { blockData: postData ? n * fee(PER.data) : 0, executionProofs: prove ? n * fee(PER.proof) : 0, lightClient: CHECKPOINTS_PER_DAY * fee(PER.light), committees: PER.committee.perDay * fee(PER.committee), validatorSets: PER.validators.perDay * fee(PER.validators), exits: ASSUMED.exits * fee(PER.exit) };
  const deposits = 2 * (await rent(COMMITTEE_LEN)) + 0.12e9; // two committees, one block's working accounts; all refundable
  const setup = { program: (await rent(45 + size)) + (await rent(36)), state: (await rent(STATE_LEN)) + (await rent(224)) + (await rent(0)), fees: Math.ceil(size / 930 + 6) * (5000 + (10_000 * microLamports) / 1e6) };
  const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0); const gas = Number(gasWei) / 1e18; const eth = (g) => g * gas;
  return { gasGwei: Number(gasWei) / 1e9, solana: { deploy: sum(setup) / 1e9, day: sum(daily) / 1e9, refundableDeposits: deposits / 1e9, parts: Object.fromEntries(Object.entries(daily).map(([k, v]) => [k, v / 1e9])) }, ethereum: { deploy: eth(GAS.deploy), day: eth((ASSUMED.batches + 0.92) * GAS.solanaBlock + ASSUMED.deposits * GAS.claim) } };
}
/** Lines for the log: what to send where. @param reserve the part of minimum.sol kept for the token launch @param ethFromSol SOL a pending fund-eth will take */
export function fundingLines({ cost, addresses, balances, minimum, deployed, reserve = 0, ethFromSol = 0 }) {
  const f = (x) => x.toFixed(4); const line = (chain, unit, have, c, extra, min) => { const day = c.day + extra; const sol = unit === 'SOL'; const buy = sol ? ethFromSol : 0; const need = min + day + buy + (deployed ? 0 : c.deploy); const short = Math.max(0, need - have); return `${chain} ${addresses[chain.toLowerCase()]}: has ${f(have)} ${unit}. Deployment ${f(c.deploy)}${deployed ? ' (done)' : ''}, one day ${f(c.day)}${extra ? `, refundable deposits ${f(extra)}` : ''}${buy ? `, buying ETH ${f(buy)}` : ''}, untouched ${f(min)}${sol && reserve ? ` (of it ${f(reserve)} for the token launch)` : ''}. ${!short ? 'Enough.' : !sol && ethFromSol ? 'Send nothing, fund-eth buys it.' : `SEND ${f(short)} ${unit}`}`; };
  return [line('Solana', 'SOL', balances.sol, cost.solana, cost.solana.refundableDeposits, minimum.sol), line('Ethereum', 'ETH', balances.eth, cost.ethereum, 0, minimum.eth) + ` At ${cost.gasGwei.toFixed(3)} gwei.`];
}
