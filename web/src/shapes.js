// Dot shapes shared by the landing scenes. A point is {p,n,c,a,z}: place, normal, colour, alpha, size.
import * as THREE from 'three';
import LOGO from './logo.json';
let sd=23;export const rnd=()=>{sd=(sd*48271)%2147483647;return sd/2147483647};export const g2=()=>rnd()+rnd()-1;
export const WHITE=[1,1,1],MINT=[.12,1,.65],SKY=[.42,.74,1],VIO=[.70,.34,1],PALE=[.80,.87,1],DARK=[.10,.15,.50];
export const clamp=(x,a=0,b=1)=>Math.min(b,Math.max(a,x)),ss=(a,b,x)=>{x=clamp((x-a)/(b-a));return x*x*(3-2*x)};
export const lerp=(a,b,t)=>a.map((v,i)=>v+(b[i]-v)*t),sol=u=>{u=clamp(u);return u<.5?lerp(VIO,SKY,u*2):lerp(SKY,MINT,u*2-1)};
const TAU=Math.PI*2;
export const ball=()=>{const z=rnd()*2-1,b=rnd()*TAU,q=Math.sqrt(1-z*z);return[q*Math.cos(b),q*Math.sin(b),z]};
const inside=(P,x,y)=>{let r=false;for(const q of P)for(let i=0,j=q.length-1;i<q.length;j=i++)if((q[i][1]>y)!==(q[j][1]>y)&&x<(q[j][0]-q[i][0])*(y-q[i][1])/(q[j][1]-q[i][1])+q[i][0])r=!r;return r};
export function prism(cnt,P,dep,col,{scale=1,face=.55}={}){let x0=9e9,x1=-9e9,y0=9e9,y1=-9e9,len=0;const E=[],out=[];
  for(const q of P)q.forEach((a,i)=>{const b=q[(i+1)%q.length];x0=Math.min(x0,a[0]);x1=Math.max(x1,a[0]);y0=Math.min(y0,a[1]);y1=Math.max(y1,a[1]);const l=Math.hypot(b[0]-a[0],b[1]-a[1]);len+=l;E.push([a,b,l])});
  const edge=()=>{let r=rnd()*len;for(const e of E)if((r-=e[2])<0)return e;return E[0]},T=(x,y,z)=>[x*scale,y*scale,z*scale];
  for(let i=0;i<cnt;i++){const r=i/cnt;if(r<face){let x,y,g=0;do{x=x0+rnd()*(x1-x0);y=y0+rnd()*(y1-y0)}while(!inside(P,x,y)&&g++<60);const f=rnd()<.72?1:-1;out.push({p:T(x,y,f*dep/2),n:[0,0,f],c:col((x-x0)/(x1-x0)),a:.85,z:1.15+rnd()*.7})}
    else{const[a,b,l]=edge(),t=rnd(),x=a[0]+(b[0]-a[0])*t,y=a[1]+(b[1]-a[1])*t;let n=[(b[1]-a[1])/l,-(b[0]-a[0])/l,0];if(inside(P,x+n[0]*.01/scale,y+n[1]*.01/scale))n=[-n[0],-n[1],0];
      if(r<face+.17)out.push({p:T(x,y,(rnd()-.5)*dep),n,c:col((x-x0)/(x1-x0)),a:.7,z:1.15});else{const f=rnd()<.7?1:-1,j=.012/scale;out.push({p:T(x+g2()*j,y+g2()*j,f*dep/2),n:[0,0,f*.9],c:lerp(col((x-x0)/(x1-x0)),WHITE,.35),a:1,z:1.5+rnd()*.5})}}}return out}
export const BARS=[-1,0,1].map(i=>{const y=-i*.82,h=.27,w=1.5,k=.26*(i===0?-1:1);return[[-w+k,y+h],[w+k,y+h],[w-k,y-h],[-w-k,y-h]]});
export const bars=(cnt,scale=1)=>BARS.map(b=>prism(cnt/3|0,[b],.42,sol,{scale}));
export const logo=(cnt,scale=1/24)=>prism(cnt,[LOGO.body[0].o,...LOGO.body[0].h,...LOGO.body.slice(1).flatMap(b=>[b.o,...b.h])],13,()=>WHITE,{scale,face:.6});
export const band=(b,scale=1)=>{const a=rnd()*TAU,R=[1.04,1.46,1.06][b],e=rnd()<.2,y=[.82,0,-.9][b]+(e?(rnd()<.5?-.17:.17):(rnd()*2-1)*.17);return{p:[Math.sin(a)*R*scale,y*scale,Math.cos(a)*R*scale],n:[Math.sin(a),0,Math.cos(a)],c:sol((Math.sin(a+b*2)+1)/2),a:.95,z:e?1.6:1.3}};
export function crystal(cnt,scale=1){const W=1.14,rg=y=>[[W,y,0],[0,y,W],[-W,y,0],[0,y,-W]],F=[],out=[],fan=(q,p,d)=>{for(let i=0;i<4;i++)F.push([q[i],q[(i+1)%4],p,d])};
  fan(rg(.1),[0,1.95,0]);fan(rg(.1),[0,-.6,0],1);fan(rg(-.24),[0,-.92,0],1);fan(rg(-.24),[0,-1.9,0]);const V=a=>new THREE.Vector3(...a);let tot=0;
  const f=F.map(([a,b,c,d])=>{a=V(a);b=V(b);c=V(c);const n=b.clone().sub(a).cross(c.clone().sub(a)),ar=n.length()*(d?.35:1);n.normalize();if(n.x*(a.x+b.x)+n.z*(a.z+b.z)<0)n.negate();tot+=ar;return{a,b,c,n,ar}}),v=new THREE.Vector3();
  for(let i=0;i<cnt;i++){let r=rnd()*tot,q=f[0];for(const x of f)if((r-=x.ar)<0){q=x;break}const e=i%10<4;let u=rnd(),w=rnd();if(u+w>1){u=1-u;w=1-w}if(e){const j=Math.abs(g2())*.026,z=rnd()*(1-j);[u,w]=i%3===0?[z,j]:i%3===1?[j,z]:[z,1-j-z]}
    v.copy(q.a).multiplyScalar(1-u-w).addScaledVector(q.b,u).addScaledVector(q.c,w).multiplyScalar(scale);out.push({p:[v.x,v.y,v.z],n:[q.n.x,q.n.y,q.n.z],c:e?WHITE:PALE,a:e?1:.8,z:e?1.7:1.15+rnd()*.7})}return out}
/** Centre of signer k of 512 in the sunflower layout, radius R. */
export const seat=(k,R)=>{const r=Math.sqrt(.05+k/512*.95),a=k*2.39996;return[Math.cos(a)*r*R,Math.sin(a)*r*R,Math.cos(r*4.5)*.22*R/2.05,r]};
