// Deploys a program with Solana's upgradeable loader, without writing any key to disk. An
// interrupted upload continues where it stopped: only chunks that differ are sent again.
import { PublicKey, SystemInstruction, SystemProgram, SYSVAR_CLOCK_PUBKEY, SYSVAR_RENT_PUBKEY, TransactionInstruction } from '@solana/web3.js';
import { SolanaSender } from '../solana/sender.js';

export const LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; }; const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const k = (pubkey, isWritable, isSigner = false) => ({ pubkey, isWritable, isSigner }); const ix = (keys, ...d) => new TransactionInstruction({ programId: LOADER, keys, data: Buffer.concat(d) });

export class DeploySender extends SolanaSender {
  allowed(x) { if (x.programId.equals(LOADER)) return true; if (x.programId.equals(SystemProgram.programId)) { try { if (SystemInstruction.decodeCreateAccount(x).programId.equals(LOADER)) return true; } catch { return false; } } return super.allowed(x); }
}
/** Uploads the program into a buffer account. @returns its address */
async function upload({ sender, so, bufferKey, log }) {
  const me = sender.payer.publicKey; const buffer = bufferKey.publicKey; const get = (a) => sender.sol.run((c) => c.getAccountInfo(a, 'confirmed'));
  const HEAD = 37; const space = HEAD + so.length; let have = await get(buffer);
  if (!have) { const lamports = await sender.rent(space); await sender.send([SystemProgram.createAccount({ fromPubkey: me, newAccountPubkey: buffer, lamports, space, programId: LOADER }), ix([k(buffer, true), k(me, false)], u32(0))], { signers: [bufferKey], cu: 10_000, rent: lamports }); have = await get(buffer); }
  if (have.data.length !== space) throw new Error('an upload of another program version is in the way, close its buffer first');
  for (let round = 0; ; round++) {
    const parts = []; for (let o = 0; o < so.length; o += 930) { const c = so.subarray(o, o + 930); if (!Buffer.from(have.data.subarray(HEAD + o, HEAD + o + c.length)).equals(c)) parts.push([o, c]); }
    if (!parts.length) break; if (round > 5) throw new Error('upload does not complete'); log(`uploading ${parts.length} parts`);
    await sender.all(parts.map(([o, c]) => () => sender.send(ix([k(buffer, true), k(me, false, true)], u32(1), u32(o), u64(c.length), c), { cu: 10_000, trial: false })), 12); have = await get(buffer);
  }
  return buffer;
}
/** @param room bytes to leave for later versions, the program itself at least */
export async function deployProgram({ sender, so, programKey, bufferKey, log, room = 0 }) {
  const me = sender.payer.publicKey; const program = programKey.publicKey; const buffer = bufferKey.publicKey; const pdata = PublicKey.findProgramAddressSync([program.toBuffer()], LOADER)[0]; const get = (a) => sender.sol.run((c) => c.getAccountInfo(a, 'confirmed'));
  if (await get(program)) { log(`program ${program.toBase58()} exists already`); return pdata; }
  await upload({ sender, so, bufferKey, log });
  const need = await sender.rent(36);
  await sender.send([SystemProgram.createAccount({ fromPubkey: me, newAccountPubkey: program, lamports: need, space: 36, programId: LOADER }),
    ix([k(me, true, true), k(pdata, true), k(program, true), k(buffer, true), k(SYSVAR_RENT_PUBKEY, false), k(SYSVAR_CLOCK_PUBKEY, false), k(SystemProgram.programId, false), k(me, false, true)], u32(2), u64(Math.max(so.length, room)))], { signers: [programKey], cu: 400_000, rent: need });
  log(`program ${program.toBase58()} deployed`); return pdata;
}
/** Puts a new version on chain without using it: only `authority` can switch the program to it (upgradeInstruction). */
export async function offerUpgrade({ sender, so, bufferKey, authority, log }) {
  const buffer = await upload({ sender, so, bufferKey, log }); await sender.send(ix([k(buffer, true), k(sender.payer.publicKey, false, true), k(authority, false)], u32(4)), { cu: 10_000 }); return buffer;
}
export const programDataOf = (program) => PublicKey.findProgramAddressSync([program.toBuffer()], LOADER)[0];
/** Switches the program to the uploaded version. The deposit of the buffer goes to `spill`. */
export const upgradeInstruction = ({ program, buffer, authority, spill }) => ix([k(programDataOf(program), true), k(program, true), k(buffer, true), k(spill, true), k(SYSVAR_RENT_PUBKEY, false), k(SYSVAR_CLOCK_PUBKEY, false), k(authority, false, true)], u32(3));
/** Hands the right to change the program to another key. */
export const authorityInstruction = (pdata, authority, next) => ix([k(pdata, true), k(authority, false, true), k(next, false)], u32(4));
/** Gives up the right to change the program, for ever. */
export const revokeInstruction = (pdata, authority) => ix([k(pdata, true), k(authority, false, true)], u32(4));
