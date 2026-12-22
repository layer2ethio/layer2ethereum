// Sends transactions to Ethereum with a hard gas price ceiling.
import { encodeFunctionData, decodeErrorResult, toHex } from 'viem';
import { BRIDGE_ABI } from './abi.js';
import { NoLimits } from '../spend.js';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class EthSender {
  /** @param bridge the only contract this key may ever call */
  constructor({ eth, account, chainId, maxGasGwei, bridge, spending = new NoLimits() }) { Object.assign(this, { eth, account, chainId, bridge, spending }); this.cap = BigInt(Math.round(maxGasGwei * 1e9)); this.busy = Promise.resolve(); }
  read(to, functionName, args = []) { return this.eth.call('eth_call', [{ to, data: encodeFunctionData({ abi: BRIDGE_ABI, functionName, args }) }, 'latest']); }
  /** One at a time, so nonces never race. */
  write(to, functionName, args) { const run = this.busy.then(() => this.#write(to, functionName, args)); this.busy = run.catch(() => {}); return run; }
  async #write(to, functionName, args) {
    if (to.toLowerCase() !== this.bridge.toLowerCase()) throw new Error('refused: not the bridge contract');
    const data = encodeFunctionData({ abi: BRIDGE_ABI, functionName, args }); const from = this.account.address;
    let gas; try { gas = BigInt(await this.eth.call('eth_estimateGas', [{ from, to, data }])); } catch (e) { const m = /0x[0-9a-f]{8,}/i.exec(e.message); let name; try { name = m && decodeErrorResult({ abi: BRIDGE_ABI, data: m[0] }).errorName; } catch { /* unknown selector */ } throw new Error(`${functionName} would fail: ${name ?? e.message}`); }
    const b = await this.eth.block('latest'); const tip = 50_000_000n; const maxFeePerGas = BigInt(b.baseFeePerGas) * 2n + tip; if (maxFeePerGas > this.cap) throw new Error('gas price above the configured ceiling, waiting');
    const nonce = Number(BigInt(await this.eth.call('eth_getTransactionCount', [from, 'pending'])));
    const limit = (gas * 12n) / 10n; const booked = Number((limit * maxFeePerGas) / 10n ** 9n); await this.spending.book('eth', booked);
    const raw = await this.account.signTransaction({ type: 'eip1559', chainId: this.chainId, nonce, to, data, gas: limit, maxFeePerGas, maxPriorityFeePerGas: tip }); const hash = await this.eth.call('eth_sendRawTransaction', [raw]);
    for (let i = 0; i < 100; i++) { const r = await this.eth.call('eth_getTransactionReceipt', [hash]); if (r) { await this.spending.settle('eth', booked, Number((BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice ?? maxFeePerGas)) / 10n ** 9n)); if (r.status !== '0x1') throw new Error(`${functionName} reverted in ${hash}`); return { hash, block: Number(BigInt(r.blockNumber)), gasUsed: Number(BigInt(r.gasUsed)) }; } await sleep(3000); }
    throw new Error(`${functionName} not mined yet: ${hash}`);
  }
  async balance() { return BigInt(await this.eth.call('eth_getBalance', [this.account.address, 'latest'])); }
  hex = toHex;
}
