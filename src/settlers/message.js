// What a settler signs, shared by the browser tab and the service so both build the same bytes.
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';

export const SESSION_SECONDS = 24 * 3600;
const text = new TextEncoder(); const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const when = (unix) => { const d = new Date(unix * 1000); const p = (n) => String(n).padStart(2, '0'); return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC`; };

/** The one message the wallet signs. eth is empty while there is nothing to receive. */
export const startMessage = ({ wallet, tabKey, eth, origin, expires }) => [
  'Layer 2 Ethereum', '', 'Let this browser tab check Ethereum checkpoints for my wallet. This moves no funds.', '',
  `Wallet: ${wallet}`, `Tab key: ${tabKey}`, ...(eth ? [`Ethereum address for payouts: ${eth}`] : []), `Site: ${origin}`, `Valid until: ${when(expires)}`,
].join('\n');

/** Known only to whoever added up the signers' keys. Bound to the wallet, so it cannot be copied. */
export function workValue(aggregate, wallet, slot) {
  const b = new Uint8Array(48 + 32 + 8); b.set(aggregate, 0); b.set(wallet, 48); new DataView(b.buffer).setBigUint64(80, BigInt(slot), true); return toHex(sha256(b));
}
/** What the tab key signs. */
export const resultMessage = ({ wallet, slot, root, value, solana }) => `Layer 2 Ethereum checkpoint\n${wallet}\n${slot}\n${root}\n${value}\n${solana}`;
export const SOLANA = ['off', 'missing', 'same']; // no program yet, not stored there yet, stored and equal

export const toHex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
export const fromHex = (s) => Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));
export const sign = (message, seed) => toHex(ed25519.sign(text.encode(message), seed));
/** Strict: no small order keys, no second encodings of one signature. */
export function verify(message, signatureHex, publicKey) { try { return ed25519.verify(fromHex(signatureHex), text.encode(message), publicKey, { zip215: false }); } catch { return false; } }

/** EIP-55 address, or null when it is malformed, all zero, or its mixed case checksum is wrong. */
export function ethAddress(v) {
  const m = /^0x([0-9a-fA-F]{40})$/.exec(String(v ?? '').trim()); if (!m || /^0+$/.test(m[1])) return null; const low = m[1].toLowerCase(); const h = toHex(keccak_256(text.encode(low)));
  const sum = '0x' + [...low].map((c, i) => (parseInt(h[i], 16) > 7 ? c.toUpperCase() : c)).join(''); return m[1] === low || m[1] === m[1].toUpperCase() || sum === '0x' + m[1] ? sum : null;
}
