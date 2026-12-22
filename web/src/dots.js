import * as THREE from 'three';
import LOGO from './logo.json';
const canvas=document.getElementById('scene'),kind=document.body.dataset.scene,reduce=matchMedia('(prefers-reduced-motion: reduce)').matches;
const hold=new URLSearchParams(location.search).get('t'),small=innerWidth<900,N=small?17000:36000;
const clamp=(x,a=0,b=1)=>Math.min(b,Math.max(a,x)),ss=(a,b,x)=>{x=clamp((x-a)/(b-a));return x*x*(3-2*x)};
let sd=19;const rnd=()=>{sd=(sd*48271)%2147483647;return sd/2147483647},g2=()=>rnd()+rnd()-1;
const WHITE=[1,1,1],MINT=[.12,1,.65],SKY=[.42,.74,1],VIO=[.70,.34,1],PALE=[.80,.87,1];
const lerp=(a,b,t)=>a.map((v,i)=>v+(b[i]-v)*t),sol=u=>{u=clamp(u);return u<.5?lerp(VIO,SKY,u*2):lerp(SKY,MINT,u*2-1)};
// a shape is a list of dots: position, normal (0 when unlit), colour, alpha, size, side
const mk=()=>({p:new Float32Array(N*3),n:new Float32Array(N*3),c:new Float32Array(N*4),k:new Float32Array(N*2),i:0});
const put=(s,p,n,c,a=1,z=1.4,side=0)=>{const i=s.i;if(i>=N)return;s.p.set(p,i*3);s.n.set(n||[0,0,0],i*3);s.c.set([...c,a],i*4);s.k.set([z,side],i*2);s.i++};
const seal=s=>{ // spare dots hide on top of used ones, then everything is shuffled so shapes melt into each other
  const m=s.i;for(let i=m;i<N;i++){const j=(rnd()*m)|0;for(let q=0;q<3;q++){s.p[i*3+q]=s.p[j*3+q];s.n[i*3+q]=s.n[j*3+q]}s.c.set(s.c.subarray(j*4,j*4+4),i*4);s.c[i*4+3]*=.0;s.k.set(s.k.subarray(j*2,j*2+2),i*2)}
  const sw=(a,w,i,j)=>{for(let q=0;q<w;q++){const t=a[i*w+q];a[i*w+q]=a[j*w+q];a[j*w+q]=t}};for(let i=N-1;i>0;i--){const j=(rnd()*(i+1))|0;sw(s.p,3,i,j);sw(s.n,3,i,j);sw(s.c,4,i,j);sw(s.k,2,i,j)}return s};
const inside=(P,x,y)=>{let r=false;for(const q of P)for(let i=0,j=q.length-1;i<q.length;j=i++)if((q[i][1]>y)!==(q[j][1]>y)&&x<(q[j][0]-q[i][0])*(y-q[i][1])/(q[j][1]-q[i][1])+q[i][0])r=!r;return r};
function prism(s,cnt,P,dep,col,o={}){const{scale=1,dx=0,dy=0,dz=0,side=0,face=.55}=o;let x0=9e9,x1=-9e9,y0=9e9,y1=-9e9,len=0;const E=[];
  for(const q of P)q.forEach((a,i)=>{const b=q[(i+1)%q.length];x0=Math.min(x0,a[0]);x1=Math.max(x1,a[0]);y0=Math.min(y0,a[1]);y1=Math.max(y1,a[1]);const l=Math.hypot(b[0]-a[0],b[1]-a[1]);len+=l;E.push([a,b,l])});
  const edge=()=>{let r=rnd()*len;for(const e of E)if((r-=e[2])<0)return e;return E[0]};const T=(x,y,z)=>[x*scale+dx,y*scale+dy,z*scale+dz];
  for(let i=0;i<cnt;i++){const r=i/cnt;if(r<face){let x,y,g=0;do{x=x0+rnd()*(x1-x0);y=y0+rnd()*(y1-y0)}while(!inside(P,x,y)&&g++<60);const f=rnd()<.72?1:-1;put(s,T(x,y,f*dep/2),[0,0,f],col((x-x0)/(x1-x0),y),.85,1.15+rnd()*.7,side)}
    else{const[a,b,l]=edge(),t=rnd(),x=a[0]+(b[0]-a[0])*t,y=a[1]+(b[1]-a[1])*t;let n=[(b[1]-a[1])/l,-(b[0]-a[0])/l,0];if(inside(P,x+n[0]*.01/scale,y+n[1]*.01/scale))n=[-n[0],-n[1],0];
      if(r<face+.17)put(s,T(x,y,(rnd()-.5)*dep),n,col((x-x0)/(x1-x0),y),.7,1.15,side);else{const f=rnd()<.7?1:-1,j=.012/scale;put(s,T(x+g2()*j,y+g2()*j,f*dep/2),[0,0,f*.9],lerp(col((x-x0)/(x1-x0),y),WHITE,.35),1,1.5+rnd()*.5,side)}}}}
const BARS=[-1,0,1].map(i=>{const y=-i*.82,h=.27,w=1.5,k=.26*(i===0?-1:1);return[[-w+k,y+h],[w+k,y+h],[w-k,y-h],[-w-k,y-h]]});
const solMark=(s,cnt,o={})=>BARS.forEach(b=>prism(s,cnt/3,[b],.42,u=>sol(u),o));
function crystal(s,cnt,o={}){const{scale=1,side=0,bands=true}=o,W=1.14,rg=y=>[[W,y,0],[0,y,W],[-W,y,0],[0,y,-W]],F=[],fan=(q,p,d)=>{for(let i=0;i<4;i++)F.push([q[i],q[(i+1)%4],p,d])};
  fan(rg(.1),[0,1.95,0]);fan(rg(.1),[0,-.6,0],1);fan(rg(-.24),[0,-.92,0],1);fan(rg(-.24),[0,-1.9,0]);const V=a=>new THREE.Vector3(...a);let tot=0;
  const f=F.map(([a,b,c,d])=>{a=V(a);b=V(b);c=V(c);const n=b.clone().sub(a).cross(c.clone().sub(a)),ar=n.length()*(d?.35:1);n.normalize();if(n.x*(a.x+b.x)+n.z*(a.z+b.z)<0)n.negate();tot+=ar;return{a,b,c,n,ar}}),v=new THREE.Vector3(),nb=bands?cnt*.42|0:0;
  for(let i=0;i<cnt-nb;i++){let r=rnd()*tot,q=f[0];for(const x of f)if((r-=x.ar)<0){q=x;break}const e=i%10<4;let u=rnd(),w=rnd();if(u+w>1){u=1-u;w=1-w}if(e){const j=Math.abs(g2())*.026,z=rnd()*(1-j);[u,w]=i%3===0?[z,j]:i%3===1?[j,z]:[z,1-j-z]}
    v.copy(q.a).multiplyScalar(1-u-w).addScaledVector(q.b,u).addScaledVector(q.c,w).multiplyScalar(scale);put(s,[v.x,v.y,v.z],[q.n.x,q.n.y,q.n.z],e?WHITE:PALE,e?1:.8,e?1.7:1.15+rnd()*.7,side)}
  for(let i=0;i<nb;i++){const b=i%3,a=rnd()*6.2832,R=[1.04,1.46,1.06][b],e=i%5===0,y=[.82,0,-.9][b]+(e?(rnd()<.5?-.17:.17):(rnd()*2-1)*.17);put(s,[Math.sin(a)*R*scale,y*scale,Math.cos(a)*R*scale],[Math.sin(a),0,Math.cos(a)],sol((Math.sin(a+b*2)+1)/2),.95,e?1.6:1.3,side)}}
function vault(s){for(let i=0;i<N*.5;i++){const a=rnd()*6.2832,b=rnd()*6.2832,e=i%6===0,R=1.72,r=.2;if(e){put(s,[Math.cos(a)*(R+(i%12?r:-r))+g2()*.012,Math.sin(a)*(R+(i%12?r:-r))+g2()*.012,0],[0,0,.7],WHITE,1,1.7);continue}put(s,[Math.cos(a)*(R+r*Math.cos(b)),Math.sin(a)*(R+r*Math.cos(b)),r*Math.sin(b)],[Math.cos(a)*Math.cos(b),Math.sin(a)*Math.cos(b),Math.sin(b)],PALE,.9,1.2+rnd()*.6)}
  for(let i=0;i<N*.12;i++){const k=i%12,a=k/12*6.2832,t=rnd();put(s,[Math.cos(a)*1.72+Math.cos(t*6.2832)*.085*Math.sqrt(rnd()),Math.sin(a)*1.72+Math.sin(t*6.2832)*.085*Math.sqrt(rnd()),.21],null,WHITE,1,1.5)}solMark(s,N*.36,{scale:.68})}
function tree(s){const L=5,Y=l=>1.85-l*.74,X=(l,i)=>(i+.5)/2**l*5-2.5,path=[0,1,2,5,10,21],seg=[];for(let l=1;l<=L;l++)for(let i=0;i<2**l;i++)seg.push([l,i]);
  for(let i=0;i<N*.34;i++){const[l,k]=seg[(rnd()*seg.length)|0],t=rnd(),x=X(l,k)+(X(l-1,k>>1)-X(l,k))*t,y=Y(l)+(Y(l-1)-Y(l))*t;put(s,[x+g2()*.012,y+g2()*.012,Math.sin(k*2.4+l)*.12],null,PALE,.5,1.05)}
  for(let i=0;i<N*.22;i++){const l=1+(rnd()*L|0),k=path[l],t=rnd(),q=Math.sin(k*2.4+l)*.12;put(s,[X(l,k)+(X(l-1,path[l-1])-X(l,k))*t+g2()*.03,Y(l)+(Y(l-1)-Y(l))*t+g2()*.03,q],null,sol(1-(l-1+1-t)/L*.9),1,1.6)}
  const nd=[[0,0],...seg];for(let i=0;i<N*.42;i++){const[l,k]=nd[i%nd.length],on=path[l]===k,r=(on?.14:.075)*(l===0?1.7:1),a=rnd()*6.2832,z=rnd()*2-1,q=Math.sqrt(1-z*z),n=[q*Math.cos(a),q*Math.sin(a),z];put(s,[X(l,k)+n[0]*r,Y(l)+n[1]*r,n[2]*r+(l?Math.sin(k*2.4+l)*.12:0)],n,on?lerp(sol(1-l/L*.9),WHITE,l?0:.7):PALE,on?1:.85,1.25)}}
const DARK=[.10,.15,.50],settle=kind==='settle';
function signers(s){let bits=document.body.dataset.bits||'';for(let i=0;i<N;i++){const k=i%512,r=Math.sqrt(.05+k/512*.95)*2.05,a=k*2.39996,on=!bits||bits[k]!=='0',z=rnd()*2-1,b=rnd()*6.2832,q=Math.sqrt(1-z*z),R=.055,n=[q*Math.cos(b),q*Math.sin(b),z];
    put(s,[Math.cos(a)*r+n[0]*R,Math.sin(a)*r+n[1]*R,n[2]*R+Math.cos(r*2.2)*.22],n,on?settle?PALE:lerp(sol(r/2.05),WHITE,.72):DARK,on&&settle?.32:1,on?1.55:1.7,settle?k:0)}}
const logo=s=>prism(s,N,[LOGO.body[0].o,...LOGO.body[0].h,...LOGO.body.slice(1).flatMap(b=>[b.o,...b.h])],13,()=>WHITE,{scale:1/24,face:.6});
const pair=s=>{solMark(s,N*.44,{side:-1,scale:.92});crystal(s,N*.56,{side:1,scale:.86})};
const none=s=>put(s,[0,0,0],null,WHITE,0);
const SHAPES={none,vault,tree,crystal:s=>crystal(s,N),signers,sol:s=>solMark(s,N),logo,pair};
const SPIN={none:0,vault:.35,tree:.18,crystal:9,signers:.35,sol:.5,logo:.42,pair:.4};
const order={how:['vault','tree','crystal','signers','sol'],explorer:['signers'],docs:['logo'],settle:['signers'],flow:['none'],gem:['crystal'],bridge:['pair']}[kind]||['logo'];
let R;try{R=new THREE.WebGLRenderer({canvas,antialias:true,alpha:true,powerPreference:'high-performance'})}catch(e){}
if(R){
  const scene=new THREE.Scene(),cam=new THREE.PerspectiveCamera(26,1,.1,100);cam.position.z=16;const root=new THREE.Group();scene.add(root);
  const built=order.map(k=>{const s=mk();SHAPES[k](s);return seal(s)});
  const U={uT:{value:0},uF:{value:0},uPx:{value:1},uSpan:{value:6},uYA:{value:0},uYB:{value:0},uX:{value:.18},uGap:{value:0},uPh:{value:0},uOpen:{value:1},uSpread:{value:1}};
  const head=`uniform float uT,uF,uPx,uSpan,uYA,uYB,uX,uGap,uPh,uOpen,uSpread;varying vec4 vC;mat2 ro(float a){float c=cos(a),s=sin(a);return mat2(c,-s,s,c);}
  vec3 sol(float u){u=clamp(u,0.,1.);vec3 a=vec3(.68,.30,1.),b=vec3(.42,.72,1.),c=vec3(.12,1.,.65);return u<.5?mix(a,b,u*2.):mix(b,c,u*2.-1.);}
  void put(vec3 p,float s){vec4 m=modelViewMatrix*vec4(p,1.);gl_Position=projectionMatrix*m;gl_PointSize=s*uPx*16./-m.z;}`;
  const frag=`varying vec4 vC;void main(){float d=length(gl_PointCoord-.5);if(d>.5||vC.a<.02)discard;gl_FragColor=vec4(vC.rgb,vC.a*smoothstep(.5,.34,d));}`;
  const geo=new THREE.BufferGeometry(),A=(n,a,w)=>geo.setAttribute(n,new THREE.BufferAttribute(a,w));const rr=new Float32Array(N);for(let i=0;i<N;i++)rr[i]=rnd();A('aR',rr,1);
  let seg=-1;const load=i=>{if(i===seg)return;seg=i;const a=built[i],b=built[Math.min(i+1,built.length-1)];A('position',a.p,3);A('nA',a.n,3);A('cA',a.c,4);A('kA',a.k,2);A('pB',b.p,3);A('nB',b.n,3);A('cB',b.c,4);A('kB',b.k,2)};load(0);
  const mat=new THREE.ShaderMaterial({uniforms:U,transparent:true,depthWrite:false,fragmentShader:frag,vertexShader:head+`attribute vec3 nA,pB,nB;attribute vec4 cA,cB;attribute vec2 kA,kB;attribute float aR;
   vec4 lit(vec3 n,vec4 c){if(dot(n,n)<.1)return c;vec3 v=normalize(normalMatrix*n);float l=clamp(dot(v,normalize(vec3(-.6,.5,.65))),0.,1.),f=smoothstep(-.15,.12,v.z);return vec4(mix(c.rgb,vec3(1.),pow(l,10.)*.45),c.a*mix(.13,.45+.6*l,f));}
   vec3 turn(vec3 p,float y){p.xz=ro(y)*p.xz;p.yz=ro(-uX)*p.yz;return p;}
   void main(){float f=clamp(uF*1.6-aR*.6,0.,1.);f=f*f*(3.-2.*f);float m=f*(1.-f)*4.;vec3 a=turn(position,uYA),b=turn(pB,uYB);a.x+=kA.y*uGap;b.x+=kB.y*uGap;vec3 p=mix(a,b,f);p.xz=ro(m*(1.2+aR*1.4))*p.xz;p*=1.+m*(.15+aR*.55);p.y+=m*sin(aR*60.)*.3;
   vC=mix(lit(turn(nA,uYA),cA),lit(turn(nB,uYB),cB),f);put(p,mix(kA.x,kB.x,f));}`});
  // /settle: a signer lights up when the tab has added up its key. {bits} starts a new checkpoint, {lit:[...]} lights signers
  if(settle)addEventListener('l2e:signers',({detail:{bits,lit}})=>{const s=built[0],on=new Set(lit);for(let i=0;i<N;i++){const k=s.k[i*2+1],o=i*4;if(bits)s.c.set(bits[k]?[...PALE,.32]:[...DARK,1],o);else if(on.has(k))s.c.set([...lerp(sol(Math.sqrt(.05+k/512*.95)),WHITE,.12),1],o)}for(const a of['cA','cB'])geo.attributes[a].needsUpdate=true;if(reduce)frame(7)});
  const pts=new THREE.Points(geo,mat);pts.frustumCulled=false;root.add(pts);
  {const n=small?9000:26000,P=new Float32Array(n*3),K=new Float32Array(n*2);for(let i=0;i<n;i++){P.set([rnd(),(rnd()+rnd()+rnd())/1.5-1,g2()],i*3);K.set([i%3,rnd()],i*2)}const g=new THREE.BufferGeometry();g.setAttribute('position',new THREE.BufferAttribute(P,3));g.setAttribute('aK',new THREE.BufferAttribute(K,2));
   const fl=new THREE.Points(g,new THREE.ShaderMaterial({uniforms:U,transparent:true,depthWrite:false,fragmentShader:frag,vertexShader:head+`attribute vec2 aK;void main(){float q=fract(position.x+uPh*.022*(.8+aK.y*.4)),x=mix(-uSpan,uSpan,q),f=abs(x)/uSpan,b=1.-aK.x,o=mix(1.,smoothstep(.12,.95,f),uOpen);
    float w=x*.75+uT*.35+b*1.1;float y=b*mix(.82,1.02,o)*uSpread+sin(w)*.42*o+sin(x*1.9-uT*.5+b)*.1*o+position.y*mix(.1,.36,o);float bump=exp(-x*x*.4)*uOpen;float z=position.z*mix(.15,1.9,o)+bump*(aK.y<.5?2.2:-2.2)+cos(w)*.9*o;
    float e=smoothstep(-.5,.7,x);vC=vec4(mix(sol(aK.x*.5),mix(vec3(.78,.86,1.),vec3(1.),aK.y),e),(.35+.6*fract(aK.y*17.))*smoothstep(0.,.05,q)*smoothstep(1.,.95,q)*(1.-bump*.85));put(vec3(x,y,z),1.+fract(aK.y*31.)*1.15);}`}));fl.frustumCulled=false;root.add(fl)}
  const stage=document.querySelector('[data-stage]'),caps=[...document.querySelectorAll('[data-cap]')];let mx=0,my=0,tx=0,ty=0,W=0,H=0,dir=1,vel=1,ph=3,lt=3;
  addEventListener('l2e:direction',e=>{dir=e.detail});
  const size=()=>{W=canvas.clientWidth;H=canvas.clientHeight;const pr=Math.min(devicePixelRatio||1,2);R.setPixelRatio(pr);R.setSize(W,H,false);cam.aspect=W/H;cam.updateProjectionMatrix()};
  const spin=(k,t)=>SPIN[k]>5?t*.22+.42:Math.sin(t*.35)*SPIN[k]-.12;
  function frame(t){const H0=2*Math.tan(cam.fov*Math.PI/360)*16,W0=H0*cam.aspect,r=stage.getBoundingClientRect(),pairs=kind==='bridge',wide=W>1080;
    let base=Math.min(r.height*.94/H*H0/4.1,W0*.86/4.3);if(pairs)base=wide?Math.min(H0*.42/4,W0*.19/3.2):Math.min(r.height*.9/H*H0/4.1,W0*.4/3.3);
    const cy=(.5-(r.top+r.height/2)/H)*H0;root.scale.setScalar(base);root.position.y=cy;U.uSpan.value=W0/2/base+.7;U.uPx.value=Math.min(devicePixelRatio||1,2)*clamp(base*H/H0*4/300,.8,1.7);
    U.uGap.value=pairs?(wide?Math.min(W0*.36,(W0/2-1.75*base))/base:W0*.25/base):0;U.uOpen.value=pairs?0:1;U.uSpread.value=pairs?1.15:1;{const dt=clamp(t-lt,0,.06);vel+=(dir-vel)*.04;ph+=dt*vel;lt=t;U.uPh.value=ph+(hold!==null?7:0)}
    let i=0;if(kind==='how'){const q=clamp(scrollY/H,0,order.length-1);i=Math.min(order.length-2,Math.floor(q));load(i);U.uF.value=ss(.3,.72,q-i);caps.forEach(c=>{const b=c.getBoundingClientRect(),d=Math.abs(b.top+b.height/2-H*.8)/H;c.style.opacity=clamp(1.5-d*4.4)})}
    U.uYA.value=spin(order[i],t)+mx*.35;U.uYB.value=spin(order[Math.min(i+1,order.length-1)],t)+mx*.35;U.uX.value=.16+my*.16;U.uT.value=t;mx+=(tx-mx)*.05;my+=(ty-my)*.05;R.render(scene,cam)}
  size();const st=()=>{size();if(reduce||hold!==null)frame(+hold||7)};addEventListener('resize',st);document.fonts?.ready.then(st);addEventListener('pointermove',e=>{tx=e.clientX/innerWidth*2-1;ty=e.clientY/innerHeight*2-1},{passive:true});
  if(reduce||hold!==null){frame(+hold||7);addEventListener('scroll',()=>frame(+hold||7),{passive:true})}else{let t0=performance.now(),acc=3;const loop=n=>{const d=Math.min(.05,(n-t0)/1000);t0=n;if(!document.hidden){acc+=d;frame(acc)}requestAnimationFrame(loop)};requestAnimationFrame(loop)}
}
