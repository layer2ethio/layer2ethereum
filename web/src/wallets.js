// Finds the wallets in this browser and lets the visitor pick one. Used by the bridge and by Settle.
import bs58 from 'bs58';
const phone=/Android|iPhone|iPad|iPod/i.test(navigator.userAgent),text=(t,c,n)=>{const e=document.createElement(n||'span');e.className=c||'';e.textContent=t;return e};
const std=[],eips=[],changed=new Set(),note=()=>changed.forEach(f=>f());
const register=(...l)=>{for(const w of l)if(w?.features?.['standard:connect']&&!std.some(x=>x.name===w.name)){std.push(w);note()}return()=>{}};
addEventListener('wallet-standard:register-wallet',e=>e.detail({register}));dispatchEvent(new CustomEvent('wallet-standard:app-ready',{detail:{register}}));
addEventListener('eip6963:announceProvider',e=>{const d=e.detail;if(d?.provider&&!eips.some(x=>x.info?.rdns===d.info?.rdns)){eips.push(d);note()}});dispatchEvent(new Event('eip6963:requestProvider'));
const solAccount=l=>l.find(a=>a.chains?.some(c=>c.startsWith('solana:')))||l[0],none=()=>{throw new Error('This wallet has no account for this chain.')};

/** Solana wallets. `need` is what the page asks of them, 'message' or 'send'. */
export function solanaWallets(need='send'){
  const f=need==='message'?'solana:signMessage':'solana:signAndSendTransaction',l=std.filter(w=>w.features[f]&&(w.chains||[]).some(c=>c.startsWith('solana:'))).map(w=>({name:w.name,icon:w.icon,connect:async()=>{const a=solAccount((await w.features['standard:connect'].connect()).accounts||w.accounts)||none();return{address:a.address,
    sign:async m=>(await w.features['solana:signMessage'].signMessage({account:a,message:m}))[0].signature,
    send:async tx=>{const s=(await w.features['solana:signAndSendTransaction'].signAndSendTransaction({account:a,chain:'solana:mainnet',transaction:new Uint8Array(await tx.serialize({requireAllSignatures:false,verifySignatures:false}))}))[0].signature;return typeof s==='string'?s:bs58.encode(s)}}}}));
  for(const[name,p]of[['Phantom',window.phantom?.solana],['Solflare',window.solflare],['Backpack',window.backpack?.solana??window.backpack],['Browser wallet',window.solana]])
    if(p?.connect&&(need==='message'?p.signMessage:p.signAndSendTransaction)&&!l.some(x=>x.p===p||x.name.toLowerCase().includes(name.toLowerCase()))&&!(name==='Browser wallet'&&l.length))l.push({name,p,connect:async()=>{const r=await p.connect(),k=r?.publicKey??p.publicKey;if(!k)none();return{address:k.toString(),
      sign:async m=>{const s=await p.signMessage(m,'utf8');return s.signature??s},send:async tx=>{const r=await p.signAndSendTransaction(tx);return r?.signature??r}}}});
  return l}
export function ethereumWallets(){
  const l=eips.map(({info,provider})=>({name:info?.name||'Ethereum wallet',icon:info?.icon,provider}));if(!l.length&&window.ethereum)l.push({name:window.ethereum.isMetaMask?'MetaMask':'Browser wallet',provider:window.ethereum});
  return l.map(w=>({...w,connect:async()=>{const a=(await w.provider.request({method:'eth_requestAccounts'}))?.[0];if(!a)none();return{address:a,request:x=>w.provider.request(x),provider:w.provider}}}))}

// not in this browser: on a phone the page opens inside the wallet, on a computer the wallet can be added
const here=()=>encodeURIComponent(location.origin+location.pathname+location.search),ref=()=>encodeURIComponent(location.origin);
const OTHER={solana:[['Phantom','https://phantom.com/download',()=>`https://phantom.app/ul/browse/${here()}?ref=${ref()}`],['Solflare','https://solflare.com/download',()=>`https://solflare.com/ul/v1/browse/${here()}?ref=${ref()}`],['Backpack','https://backpack.app/download',()=>`https://backpack.app/ul/v1/browse/${here()}?ref=${ref()}`]],
  ethereum:[['MetaMask','https://metamask.io/download',()=>`https://metamask.app.link/dapp/${location.host}${location.pathname}${location.search}`],['Phantom','https://phantom.com/download',()=>`https://phantom.app/ul/browse/${here()}?ref=${ref()}`],['Rabby Wallet','https://rabby.io',null]]};
let box=null;
/** Shows the wallets and resolves with a connected one, or null when the visitor closes the list. */
export function pickWallet(chain,need){return new Promise(done=>{
  if(!box){box=document.createElement('dialog');box.className='pick glass';document.body.append(box)}
  let busy=false,over=false;const end=v=>{if(over)return;over=true;changed.delete(draw);box.close();done(v)},head=text(chain==='solana'?'Choose a Solana wallet':'Choose an Ethereum wallet','','h2'),list=document.createElement('div'),msg=text('','msg','p'),x=text('Close','link','button');list.className='pick-list';msg.setAttribute('role','status');x.type='button';x.onclick=()=>end(null);
  const row=(tag,name,icon,side)=>{const e=document.createElement(tag);e.className='pick-row';let i;if(typeof icon==='string'&&/^data:image\/(svg\+xml|png|webp|gif|jpeg)[;,]/.test(icon.trim())){i=document.createElement('img');i.src=icon.trim();i.alt=''}else i=text(name[0],'pick-letter');e.append(i,text(name),text(side,'pick-side'));return e};
  const draw=()=>{if(busy||over)return;const l=chain==='solana'?solanaWallets(need):ethereumWallets(),rows=l.map(w=>{const b=row('button',w.name,w.icon,'Connect');b.type='button';b.onclick=async()=>{if(busy)return;busy=true;list.classList.add('wait');b.lastChild.textContent='Open your wallet';msg.textContent='';try{const c=await w.connect();end({...c,name:w.name})}catch(e){busy=false;list.classList.remove('wait');draw();msg.textContent=e?.code===4001||/reject|cancel|denied|closed/i.test(e?.message)?'Cancelled in your wallet.':e?.message||'That wallet did not answer.'}};return b});
    for(const[name,get,open]of OTHER[chain]){if(l.some(w=>w.name.toLowerCase().includes(name.toLowerCase().split(' ')[0]))||(phone&&!open))continue;const a=row('a',name,null,phone?'Open':'Get');a.href=phone?open():get;if(!phone){a.target='_blank';a.rel='noopener'}rows.push(a)}list.replaceChildren(...rows)};
  const top=document.createElement('div');top.className='pick-top';top.append(head,x);box.replaceChildren(top,list,msg);box.oncancel=e=>{e.preventDefault();end(null)};box.onclick=e=>{if(e.target===box)end(null)};changed.add(draw);draw();dispatchEvent(new Event('eip6963:requestProvider'));box.showModal()})}
