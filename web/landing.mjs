// The sections below the hero. Every number is read when the page is asked for and written into the HTML.
const bitsText=h=>[...Buffer.from(h.slice(2),'hex')].map(b=>[...Array(8)].map((_,i)=>b>>i&1).join('')).join('');
export async function landingData({list,settle,eth}){
  const no=()=>null,rows=(await list('updates').catch(no))?.items||[],last=rows[0],posted=rows.find(r=>r.data?.signature&&r.data.transactions);
  const seen=last&&await settle?.signed?.(last.slot).catch(no);let sign=seen?{bits:bitsText(seen.bits),n:seen.signers,block:last.block,tx:last.signature}:null;
  if(!sign){const e=await eth().catch(no);if(e?.bits)sign={bits:e.bits,n:e.signed,block:e.number,tx:null}} // not settled yet, or not seen by the settlers' watcher: the latest final block itself
  return{sign,posted:posted&&{block:posted.block,...posted.data},rewards:await settle?.rewards().catch(no)};
}
export function landingBody({sign,posted,rewards:r},{esc,num,sol,ETH,SOL,ca,buy,foot,moved}){
  const act=(k,h,p,x='',at='')=>`<section class="act" data-act="${k}"${at}><div class="pin"><div class="cap"><h2>${h}</h2><p class="lede">${p}</p>${x}</div></div></section>`,out=(u,t)=>`<a href="${u}" target="_blank" rel="noopener">${t}</a>`,btns=(...b)=>`<div class="cap-actions">${b.join('')}</div>`,solid=(u,t,x='')=>`<a class="btn btn-solid" href="${u}"${x}>${t}</a>`,ghost=(u,t,x='')=>`<a class="btn btn-ghost" href="${u}"${x}>${t}</a>`,ext=' target="_blank" rel="noopener"';
  const what=r?.sol&&r?.l2e?'SOL and $L2E':r?.l2e?'$L2E':'SOL';
  return`<main class="acts" aria-label="How it fits together">
${act('cross','Lock SOL here. <em>Use it there.</em>','Your SOL stays in a vault on Solana while you hold wrapped SOL on Ethereum, one for one. Burn it and the vault pays you back.',moved?`<p class="lede seen">The latest ${sol(moved.amount)} SOL was ${out(`${SOL}/tx/${esc(moved.signature)}`,'locked on Solana')} and ${out(`${ETH}/tx/${esc(moved.ethTx)}`,'arrived on Ethereum')}.</p>`:'')}
${sign?act('sign',`${sign.n} of 512 signers <em>agree.</em>`,`They approved Ethereum block ${out(`${ETH}/block/${sign.block}`,num(sign.block))}.${sign.tx?` Solana checked it ${out(`${SOL}/tx/${esc(sign.tx)}`,'in one transaction')} and keeps the result.`:' Each dot is one of them.'}`,'',` data-bits="${sign.bits}"`):''}
${posted?act('block','An Ethereum block, <em>written to Solana.</em>',`Every byte of block ${out(`${ETH}/block/${posted.block}`,num(posted.block))} was checked as it arrived.`,`<dl class="trio"><div><dd>${num(posted.transactions)}</dd><dt>Ethereum transactions</dt></div><div><dd>${num(posted.bytes)}</dd><dt>bytes</dt></div><div><dd>${out(`${SOL}/tx/${esc(posted.signature)}`,num(posted.solanaTransactions))}</dd><dt>Solana transactions</dt></div></dl>`,` data-tx="${Number(posted.transactions)}"`):act('block','Ethereum blocks, <em>written to Solana.</em>','The program hashes every byte as it arrives and keeps the block only when it matches what Ethereum finalized.')}
${act('tab','Open a tab. <em>Check Ethereum.</em>',`Your browser verifies the signers behind every checkpoint by itself.${r?` Settlers earn ${what} for it.`:''}`,btns(solid('/settle','Start settling')))}
${ca?act('hold',r?'Hold $L2E. <em>Settle for more.</em>':'$L2E lives <em>on Solana.</em>',r?`Settlers with at least ${num(r.minimum)} $L2E share ${what} twice a day. A bigger balance and more checkpoints make a bigger share.`:'The token of Layer 2 Ethereum.',btns(solid(esc(buy(ca)),'Buy $L2E',ext),ghost(`${SOL}/token/${esc(ca)}`,'See it on Solscan',ext))):''}
${act('end','Two chains. <em>One home.</em>','Send SOL to Ethereum, or watch Ethereum settle from your browser.',btns(solid('/bridge','Open Bridge'),ghost('/settle','Settle in your browser')))}
</main>${foot}`;
}
