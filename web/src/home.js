// The landing page below the hero. Every section is one scene: its dots move with the scroll position,
// the page background never does. Without WebGL or JavaScript the sections are plain text on the same blue.
import * as THREE from 'three';
import {rnd,g2,ball,bars,band,crystal,logo,seat,sol,lerp,clamp,ss,WHITE,PALE,DARK,MINT} from './shapes.js';
const acts=[...document.querySelectorAll('[data-act]')],canvas=document.getElementById('scenes'),reduce=matchMedia('(prefers-reduced-motion: reduce)').matches,small=innerWidth<900,tall=innerWidth<innerHeight*.9;
let R=null;if(acts.length&&canvas)try{R=new THREE.WebGLRenderer({canvas,antialias:!small,alpha:true,powerPreference:'high-performance'})}catch(e){}
if(R){
  if(!reduce)document.documentElement.classList.add('live');
  const Q=small?.5:1,scene=new THREE.Scene(),cam=new THREE.PerspectiveCamera(26,1,.1,100);cam.position.z=16;const root=new THREE.Group();scene.add(root);
  const share={uT:{value:0},uPx:{value:1},uX:{value:.12}};
  const head=`uniform float uT,uPx,uX,uP,uY,uAl;varying vec4 vC;mat2 ro(float a){float c=cos(a),s=sin(a);return mat2(c,-s,s,c);}
  vec3 sol(float u){u=clamp(u,0.,1.);vec3 a=vec3(.70,.34,1.),b=vec3(.42,.74,1.),c=vec3(.12,1.,.65);return u<.5?mix(a,b,u*2.):mix(b,c,u*2.-1.);}
  void put(vec3 p,float s){vec4 m=modelViewMatrix*vec4(p,1.);gl_Position=projectionMatrix*m;gl_PointSize=s*uPx*16./-m.z;}`;
  const frag=`varying vec4 vC;void main(){float d=length(gl_PointCoord-.5);if(d>.5||vC.a<.02)discard;gl_FragColor=vec4(vC.rgb,vC.a*smoothstep(.5,.34,d));}`;
  const uni=o=>({...share,uP:{value:0},uY:{value:0},uAl:{value:1},...o});
  const points=(at,vs,u)=>{const g=new THREE.BufferGeometry();for(const k in at)g.setAttribute(k,new THREE.BufferAttribute(at[k][0],at[k][1]));const p=new THREE.Points(g,new THREE.ShaderMaterial({uniforms:u,transparent:true,depthWrite:false,vertexShader:head+vs,fragmentShader:frag}));p.frustumCulled=false;p.visible=false;root.add(p);return{o:p,u}};
  // a cloud of dots, each going from A to B between its own two moments of the scene
  const MOVE=`attribute vec3 nA,pB,nB,oA;attribute vec4 cA,cB,aT;attribute vec2 aQ;
   vec4 lit(vec3 n,vec4 c){if(dot(n,n)<.1)return c;vec3 v=normalize(normalMatrix*n);float l=clamp(dot(v,normalize(vec3(-.6,.5,.65))),0.,1.),f=smoothstep(-.15,.12,v.z);return vec4(mix(c.rgb,vec3(1.),pow(l,10.)*.45),c.a*mix(.13,.45+.6*l,f));}
   vec3 turn(vec3 p,float s){p.xz=ro(uY*s)*p.xz;p.yz=ro(-uX)*p.yz;return p;}
   void main(){float f=clamp((uP-aT.x)/aT.y,0.,1.);f=f*f*(3.-2.*f);float m=f*(1.-f)*4.;vec3 a=turn(position,aQ.x)+vec3(oA.x,oA.y,0.),b=turn(pB,aQ.y);vec3 p=mix(a,b,f);p.y+=m*aT.w;p.xz=ro(m*oA.z)*p.xz;
    vC=mix(lit(turn(nA,aQ.x),cA),lit(turn(nB,aQ.y),cB),f);vC.a*=uAl;put(p,aT.z);}`;
  const cloud=list=>{const n=list.length,F=w=>new Float32Array(n*w),a={position:[F(3),3],nA:[F(3),3],pB:[F(3),3],nB:[F(3),3],oA:[F(3),3],cA:[F(4),4],cB:[F(4),4],aT:[F(4),4],aQ:[F(2),2]};
    list.forEach((d,i)=>{const A=d.A,B=d.B||A;a.position[0].set(A.p,i*3);a.nA[0].set(A.n||[0,0,0],i*3);a.pB[0].set(B.p,i*3);a.nB[0].set(B.n||[0,0,0],i*3);a.oA[0].set(d.o||[0,0,0],i*3);a.cA[0].set([...A.c,A.a],i*4);a.cB[0].set([...B.c,B.a],i*4);a.aT[0].set([d.t??0,d.d??.2,(d.z??A.z??1.4),d.arc??0],i*4);a.aQ[0].set([d.sa??1,d.sb??1],i*2)});return points(a,MOVE,uni())};
  const dim=(x,a,c=PALE)=>({...x,c,a});
  const T=Math.PI*2,data=k=>document.querySelector(`[data-act=${k}]`)?.dataset||{};

  const BUILD={
    // SOL leaves the vault, arrives as wrapped SOL (the coloured bands), and comes home
    cross(){const g=tall?1.36:2.95,k=tall?.52:.86,h=tall?1.25:1.12,L=[];
      for(const b of bars(9000*Q,k))for(const x of b)L.push({A:x,B:{...x,a:x.a*.34},t:rnd()*.5,d:.5});
      const S=cloud(L),C=[];for(const x of crystal(9000*Q,k*.92))C.push({A:x,B:x});for(let i=0;i<6000*Q;i++){const x=band(i%3,k*.92);C.push({A:{...x,p:x.p.map(v=>v*1.7),a:0},B:x,t:rnd()*.5,d:.5})}
      const E=cloud(C);E.o.position.x=g;S.o.position.x=-g;
      const n=15000*Q|0,U=new Float32Array(n*4);for(let i=0;i<n;i++)U.set([rnd(),i%2,rnd(),(rnd()+rnd()+rnd())/1.5-1],i*4);
      const F=points({position:[new Float32Array(n*3),3],aS:[U,4]},`attribute vec4 aS;uniform vec4 uW;uniform vec2 uG;void main(){float back=aS.y,u=fract(aS.x+uT*.045*(.8+aS.z*.4)),x=mix(-uG.x,uG.x,back>.5?1.-u:u),s=sin(u*3.14159);
        float on=back>.5?smoothstep(uW.z,uW.z-.12,u)*smoothstep(uW.w-.12,uW.w,u+.001):smoothstep(uW.x,uW.x-.12,u)*smoothstep(uW.y-.12,uW.y,u+.001);
        vec3 p=vec3(x,(back>.5?-1.:1.)*uG.y*s+aS.w*(.12+.2*s)+sin(x*1.7+uT*.6+back*2.)*.08,sin(u*6.+aS.z*6.)*.25*s);
        vC=vec4(mix(sol(.5+aS.w*.75),vec3(1.),fract(aS.z*11.)*.25),(.4+.6*fract(aS.z*17.))*on*uAl*smoothstep(0.,.06,u)*smoothstep(1.,.94,u));put(p,1.15+fract(aS.z*31.)*1.1);}`,uni({uW:{value:new THREE.Vector4()},uG:{value:new THREE.Vector2(g-.25*k,h)}}));
      return{w:tall?2*g+2.2*k*1.5:2*g+3.4*k,h:tall?3.5:3.3,flow:0,parts:[S,E,F],set(p,t){const over=ss(.12,.42,p)*(1-ss(.62,.88,p)),y=Math.sin(t*.35)*.3-.12;S.u.uP.value=over;S.u.uY.value=y;E.u.uP.value=ss(.3,.5,p)*(1-ss(.6,.8,p));E.u.uY.value=t*.22+.42;F.u.uW.value.set(ss(.02,.36,p)*1.15,ss(.44,.62,p)*1.15,ss(.5,.82,p)*1.15,-.13)}}},
    // the real signers of the latest settled block
    sign(){const bits=data('sign').bits||'',L=[],n=26000*Q|0;for(let i=0;i<n;i++){const k=i%512,[x,y,z,r]=seat(k,2.05),b=ball(),q=.057,on=bits[k]!=='0',p=[x+b[0]*q,y+b[1]*q,z+b[2]*q];L.push({A:{p,n:b,c:PALE,a:.34},B:{p,n:b,c:on?lerp(sol(r),WHITE,.14):DARK,a:1},t:k/512*.8,d:.1,z:on?1.6:1.7})}
      const c=cloud(L);return{w:4.4,h:4.3,flow:.9,parts:[c],set(p,t){c.u.uP.value=ss(0,.72,p)*.95;c.u.uY.value=Math.sin(t*.35)*.35-.1}}},
    // one block, broken into as many pieces as it had transactions, set down on Solana
    block(){const N=26000*Q|0,tx=clamp(+data('block').tx||200,30,900)|0,L=[],q=Math.cbrt(tx/(5*3*3)),nx=Math.ceil(5*q),ny=Math.ceil(3*q),nz=Math.max(1,Math.ceil(tx/(nx*ny))),W=2.5,cw=W/nx,cells=[];
      for(let i=0;i<nx*ny*nz;i++)cells.push(i);while(cells.length>tx)cells.splice(rnd()*cells.length|0,1);
      const per=Math.ceil(tx/3),rows=Math.max(1,Math.round(Math.sqrt(per/5.6))),cols=Math.ceil(per/rows),bw=3.3,bh=.5,tw=bw/cols,th=bh/rows,dots=Math.max(8,N/tx|0);
      cells.forEach((c,i)=>{const ix=c%nx,iy=(c/nx|0)%ny,iz=c/(nx*ny)|0,o=[(ix+.5)*cw-W/2,(iy+.5)*cw-ny*cw/2+1.02,(iz+.5)*cw-nz*cw/2],bar=i%3,j=i/3|0,cx=j%cols,cy=j/cols|0,yy=(cy+.5)*th-bh/2,sl=(bar===1?-1:1),to=[(cx+.5)*tw-bw/2+yy*.95*sl,-.42-bar*.68+yy,0],u=(cx+.5)/cols,t=.06+(iy/ny)*.34+rnd()*.24;
        for(let d=0;d<dots;d++){const f=d%6,ax=f>>1,s=f%2?1:-1,v=[g2(),g2(),g2()].map(x=>clamp(x*1.25,-1,1));v[ax]=s;const n=[0,0,0];n[ax]=s;const e=d%4===0;
          L.push({A:{p:o.map((x,m)=>x+v[m]*cw*.4),n,c:e?WHITE:PALE,a:e?1:.85},B:{p:[to[0]+v[0]*tw*.38,to[1]+v[1]*th*.36,v[2]*.05],c:lerp(sol(u),WHITE,e?.4:0),a:.95},t,d:.3,z:e?1.55:1.3,arc:.18,o:[0,0,rnd()<.5?.25:-.25],sb:.35})}});
      for(let i=0;i<2400*Q;i++){const bar=i%3,sl=bar===1?-1:1,e=rnd(),yy=e<.8?(rnd()<.5?-1:1)*(bh/2+.05):(rnd()-.5)*(bh+.1),x=e<.8?(rnd()-.5)*(bw+.1):(rnd()<.5?-1:1)*(bw/2+.05),A={p:[x+yy*.95*sl,-.42-bar*.68+yy,0],c:sol(x/bw+.5),a:.55};L.push({A,B:{...A,a:.9},t:.5,d:.4,sa:.35,sb:.35,z:1.15})}
      const c=cloud(L);return{w:4,h:4.25,flow:.4,parts:[c],set(p,t){c.u.uP.value=p;c.u.uY.value=.5+Math.sin(t*.3)*.18}}},
    // a browser tab: every signer it checks becomes a part of the tick
    tab(){const L=[],W=2.35,H=1.62,r=.2,line=(cnt,fn,t0)=>{for(let i=0;i<cnt;i++){const u=rnd(),[x,y]=fn(u),j=.012,P=[x+g2()*j,y+g2()*j,g2()*.05];L.push({A:{p:[P[0]*1.25,P[1]*1.25,g2()*2],c:WHITE,a:0},B:{p:P,c:lerp(WHITE,PALE,rnd()*.6),a:.95},t:t0+u*.1,d:.12,sa:.3,sb:.3,z:1.5})}};
      const round=(x0,y0,x1,y1,q)=>u=>{const w=x1-x0-2*q,h=y1-y0-2*q,c=q*Math.PI/2,S=[w,c,h,c,w,c,h,c];let s=u*(2*w+2*h+4*c),i=0;while(s>S[i]&&i<7)s-=S[i++];const a=s/q;return[[x0+q+s,y1],[x1-q+Math.sin(a)*q,y1-q+Math.cos(a)*q],[x1,y1-q-s],[x1-q+Math.cos(a)*q,y0+q-Math.sin(a)*q],[x1-q-s,y0],[x0+q-Math.sin(a)*q,y0+q-Math.cos(a)*q],[x0,y0+q+s],[x0+q-Math.cos(a)*q,y1-q+Math.sin(a)*q]][i]};
      line(5200*Q,round(-W,-H,W,H,r),0);line(1500*Q,u=>[-W+u*2*W,H-.42],.04);line(900*Q,round(-W+.22,H-.42,-W+1.3,H-.12,.09),.06);line(1100*Q,round(-W+.22,H-.72,W-.22,H-.5,.1),.08);
      const n=17000*Q|0,path=[[-.92,-.12],[-.28,-.78],[1.02,.66]],l1=.92,l2=1.94;for(let i=0;i<n;i++){const k=i%512,[x,y,z,q]=seat(k,1.0),b=ball(),s=.034,u=k/511*(l1+l2),v=u<l1?u/l1:(u-l1)/l2,[a,e]=u<l1?[path[0],path[1]]:[path[1],path[2]],m=.17,bb=ball(),rr=Math.cbrt(rnd());
        L.push({A:{p:[x+b[0]*s,y-.32+b[1]*s,z*.4+b[2]*s],n:b,c:PALE,a:.55},B:{p:[a[0]+(e[0]-a[0])*v+bb[0]*m*rr,a[1]+(e[1]-a[1])*v-.3+bb[1]*m*rr,bb[2]*m*rr],n:bb,c:lerp(sol(.35+k/512*.65),WHITE,.1),a:1},t:.2+k/512*.5,d:.2,z:1.5,sa:.3,sb:.3,o:[0,0,.5]})}
      const c=cloud(L);return{w:5,h:3.6,flow:.7,parts:[c],set(p,t){c.u.uP.value=.12+p*.86;c.u.uY.value=Math.sin(t*.35)*.9}}},
    // the mark pulls its dots together, and the more it holds the more circles around it
    hold(){const n=17000*Q|0,L=logo(n).map((x,i)=>{const a=rnd()*T,r=2.0+rnd()*.5;return{A:{p:[Math.cos(a)*r*1.1,g2()*.07,Math.sin(a)*r*1.1],c:sol(rnd()),a:.8},B:x,t:rnd()*.35,d:.4,o:[0,0,1.4],sa:.4}});
      const c=cloud(L),m=9000*Q|0,U=new Float32Array(m*4);for(let i=0;i<m;i++)U.set([rnd()*T,i%3,rnd(),g2()],i*4);
      const o=points({position:[new Float32Array(m*3),3],aS:[U,4]},`attribute vec4 aS;void main(){float k=aS.y,r=1.62+k*.36+aS.w*.05,a=aS.x+uT*(.22-k*.05);vec3 p=vec3(cos(a)*r,sin(uT*.0)+aS.w*.05,sin(a)*r);p.xy=ro(k*.5-.5)*p.xy;p.yz=ro(-.32)*p.yz;float on=smoothstep(.3+k*.2,.5+k*.2,uP);
        vC=vec4(mix(sol(k*.5),vec3(1.),fract(aS.z*7.)*.45),(.35+.65*fract(aS.z*17.))*on*uAl*(p.z<0.?.5:1.));put(p*mix(1.35,1.,on),1.2+fract(aS.z*31.)*1.1);}`,uni());
      return{w:5,h:3.7,flow:.7,parts:[c,o],set(p,t){c.u.uP.value=p*.9;c.u.uY.value=Math.sin(t*.35)*.42-.12;o.u.uP.value=p}}},
    // both chains become one thing
    end(){const g=tall?1.15:2.6,k=tall?.55:.9,L=[];bars(11000*Q,k).forEach((b,i)=>b.forEach(x=>L.push({A:x,B:band(i),o:[-g,0,1.2],sa:.15,t:rnd()*.35,d:.45})));for(const x of crystal(13000*Q,k))L.push({A:x,B:{...x,p:x.p.map(v=>v/k)},o:[g,0,.6],t:.05+rnd()*.3,d:.45});
      const c=cloud(L);return{w:tall?4.2:4.6,h:4.1,flow:.9,parts:[c],set(p,t){c.u.uP.value=ss(0,1,p);c.u.uY.value=t*.22+.42}}},
  };
  // streams of dots behind the scenes, the same as on the other pages
  const fu=uni({uSpan:{value:6}}),fl=(()=>{const n=small?6000:20000,P=new Float32Array(n*3),K=new Float32Array(n*2);for(let i=0;i<n;i++){P.set([rnd(),(rnd()+rnd()+rnd())/1.5-1,g2()],i*3);K.set([i%3,rnd()],i*2)}
    return points({position:[P,3],aK:[K,2]},`attribute vec2 aK;uniform float uSpan;void main(){float q=fract(position.x+uT*.022*(.8+aK.y*.4)),x=mix(-uSpan,uSpan,q),f=abs(x)/uSpan,b=1.-aK.x,o=smoothstep(.12,.95,f);float w=x*.75+uT*.35+b*1.1;float y=b*mix(.82,1.02,o)+sin(w)*.42*o+sin(x*1.9-uT*.5+b)*.1*o+position.y*mix(.1,.36,o);float u=exp(-x*x*.16);float z=position.z*mix(.15,1.9,o)-u*2.2+cos(w)*.9*o;
      float e=smoothstep(-.5,.7,x);vC=vec4(mix(sol(aK.x*.5),mix(vec3(.78,.86,1.),vec3(1.),aK.y),e),(.35+.6*fract(aK.y*17.))*smoothstep(0.,.05,q)*smoothstep(1.,.95,q)*(1.-u*.98)*uAl);put(vec3(x,y,z),1.+fract(aK.y*31.)*1.15);}`,fu)})();

  let W=0,H=0,VH=0,S=[],mx=0,tx=0;
  const size=()=>{W=canvas.clientWidth;H=canvas.clientHeight;VH=innerHeight;R.setPixelRatio(Math.min(devicePixelRatio||1,small?1.75:2));R.setSize(W,H,false);cam.aspect=W/H;cam.updateProjectionMatrix();
    S=acts.map((el,i)=>{const pin=el.firstElementChild,cap=pin.firstElementChild,top=el.getBoundingClientRect().top+scrollY,ph=pin.offsetHeight;return{...S[i],el,cap,top,run:Math.max(0,el.offsetHeight-ph),room:cap.offsetTop,p:S[i]?.p??0}})};
  const build=s=>{if(!s.v){s.v=(BUILD[s.el.dataset.act]||BUILD.sign)()}return s.v};
  function frame(t,still){const y=scrollY;let any=false,fa=0,fy=0,fb=1;for(const s of S){
      const into=(y-s.top)/VH,past=(y-s.top-s.run)/VH; // -1 below the screen, 0 pinned, 1 gone
      const al=ss(-.62,-.12,into)*(1-ss(.1,.55,past));if(into>-1.6&&past<1)build(s);const v=s.v;if(!v)continue;const on=al>.004;
      const want=reduce?1:clamp((into+.35)/(s.run/VH+.35)*1.06),q=s.p+=still?want-s.p:(want-s.p)*.14;v.parts.forEach(c=>{c.o.visible=on;c.u.uAl.value=al});if(!on)continue;any=true;
      const H0=2*Math.tan(cam.fov*Math.PI/360)*16,W0=H0*cam.aspect,a=VH*.045,b=Math.max(s.room-VH*.03,VH*.3),base=Math.min((b-a)/H*H0/v.h,W0*.92/v.w)*(.9+.1*ss(-.7,0,into)),cy=(.5-((a+b)/2+(into<0?-into*VH*.28:past>0?-past*VH*.4:0))/H)*H0;
      v.parts.forEach(c=>{const o=c.o;o.scale.setScalar(base);o.position.y=cy;if(o.userData.x===undefined)o.userData.x=o.position.x;o.position.x=o.userData.x*base});v.set(q,t);share.uPx.value=Math.min(devicePixelRatio||1,small?1.75:2)*clamp(base*H/H0*4/300,.8,1.7);if(al>=fa){fa=al*(v.flow??1);fy=cy;fb=base}}
    fl.o.visible=fa>.01;fu.uAl.value=fa;fl.o.position.y=fy;{const H0=2*Math.tan(cam.fov*Math.PI/360)*16,b=Math.min(fb,H0*.5/4);fl.o.scale.setScalar(b);fu.uSpan.value=H0*cam.aspect/2/b+.7}
    mx+=(tx-mx)*.05;share.uX.value=.12+mx*.08;share.uT.value=t;const seen=any||frame.was;frame.was=any;if(seen)R.render(scene,cam)}
  size();const hold=new URLSearchParams(location.search).get('t'),still=()=>{size();frame(+hold||7,true)};addEventListener('resize',still);document.fonts?.ready.then(still);addEventListener('load',still);addEventListener('pointermove',e=>{tx=e.clientY/innerHeight*2-1},{passive:true});
  // shapes are worked out in quiet moments, before they are scrolled to
  const later=window.requestIdleCallback?f=>requestIdleCallback(f,{timeout:3000}):f=>setTimeout(f,300),next=()=>{const s=S.find(s=>!s.v);if(s){build(s);later(next)}};setTimeout(()=>later(next),1500);
  if(reduce||hold!==null)addEventListener('scroll',()=>frame(+hold||7,true),{passive:true});else{let t0=performance.now(),acc=3;const loop=n=>{const d=Math.min(.05,(n-t0)/1000);t0=n;if(!document.hidden&&scrollY>VH*.2){acc+=d;frame(acc)}else if(frame.was)frame(acc);requestAnimationFrame(loop)};requestAnimationFrame(loop)}
}
