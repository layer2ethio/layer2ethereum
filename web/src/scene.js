import * as THREE from 'three';
import './home.js';
const canvas=document.getElementById('scene'),reduce=matchMedia('(prefers-reduced-motion: reduce)').matches;
const hold=new URLSearchParams(location.search).get('t');
const clamp=(x,a=0,b=1)=>Math.min(b,Math.max(a,x)),ease=x=>{x=clamp(x);return x*x*x*(x*(x*6-15)+10)},mix=(a,b,t)=>a+(b-a)*t;
let sd=7;const rnd=()=>{sd=(sd*16807)%2147483647;return sd/2147483647};
let R;try{R=new THREE.WebGLRenderer({canvas,antialias:true,alpha:true,powerPreference:'high-performance'})}catch(e){}
if(R){
  const scene=new THREE.Scene(),cam=new THREE.PerspectiveCamera(26,1,.1,100);cam.position.z=16;
  const root=new THREE.Group(),obj=new THREE.Group();scene.add(root);root.add(obj);
  const small=innerWidth<900,U={uT:{value:0},uF:{value:0},uPx:{value:1},uSpan:{value:6},uP:{value:new THREE.Vector3()},uSpin:{value:0}};
  const head=`uniform float uT,uF,uPx,uSpan,uSpin;uniform vec3 uP;varying vec3 vC;varying float vA;
  vec3 sol(float u){u=clamp(u,0.,1.);vec3 a=vec3(.68,.30,1.),b=vec3(.42,.72,1.),c=vec3(.12,1.,.65);return u<.5?mix(a,b,u*2.):mix(b,c,u*2.-1.);}
  float es(float x){x=clamp(x,0.,1.);return x*x*x*(x*(x*6.-15.)+10.);}
  mat2 ro(float a){float c=cos(a),s=sin(a);return mat2(c,-s,s,c);}
  void put(vec3 p,float s){vec4 m=modelViewMatrix*vec4(p,1.);gl_Position=projectionMatrix*m;gl_PointSize=s*uPx*16./-m.z;}`;
  const frag=`varying vec3 vC;varying float vA;void main(){float d=length(gl_PointCoord-.5);if(d>.5||vA<.02)discard;gl_FragColor=vec4(vC,vA*smoothstep(.5,.34,d));}`;
  const make=(vs,at,n,par)=>{const g=new THREE.BufferGeometry();g.setAttribute('position',new THREE.BufferAttribute(at.position,3));for(const k in at)if(k!=='position')g.setAttribute(k,new THREE.BufferAttribute(at[k],at[k].length/n));
    const p=new THREE.Points(g,new THREE.ShaderMaterial({uniforms:U,vertexShader:head+vs,fragmentShader:frag,transparent:true,depthWrite:false}));p.frustumCulled=false;par.add(p);return p};

  // crystal faces
  const W=1.14,rg=y=>[[W,y,0],[0,y,W],[-W,y,0],[0,y,-W]],F=[];
  const fan=(q,p)=>{for(let i=0;i<4;i++)F.push([q[i],q[(i+1)%4],p])};
  const a1=rg(.1),a2=rg(-.24);fan(a1,[0,1.95,0]);fan(a1,[0,-.6,0]);fan(a2,[0,-.92,0]);fan(a2,[0,-1.9,0]);
  const V=(a)=>new THREE.Vector3(...a),faces=F.map((f,i)=>{const[a,b,c]=f.map(V),n=b.clone().sub(a).cross(c.clone().sub(a)),ar=n.length();n.normalize();const m=a.clone().add(b).add(c);
    if((i>>2)===2?n.y<0:(n.x*m.x+n.z*m.z)<0)n.negate();return{a,b,c,n,ar,k:i>>2}});
  const occG=new THREE.BufferGeometry();occG.setAttribute('position',new THREE.Float32BufferAttribute(F.flat(2),3));
  const occ=new THREE.Mesh(occG,new THREE.MeshBasicMaterial({colorWrite:false,side:THREE.DoubleSide}));occ.renderOrder=-1;obj.add(occ);
  {const n=small?15000:26000,P=new Float32Array(n*3),N=new Float32Array(n*3),S=new Float32Array(n*3),K=new Float32Array(n*2),tot=faces.reduce((s,f)=>s+f.ar,0),v=new THREE.Vector3();
   for(let i=0;i<n;i++){let r=rnd()*tot,f=faces[0];for(const x of faces){if((r-=x.ar)<0){f=x;break}}
     const edge=i%10<3;let u=rnd(),w=rnd();if(u+w>1){u=1-u;w=1-w}
     if(edge){const e=(i/10|0)%3,j=Math.abs(rnd()+rnd()-1)*.028;[u,w]=e===0?[rnd()*(1-j),j]:e===1?[j,rnd()*(1-j)]:(()=>{const z=rnd()*(1-j);return[z,1-j-z]})()}
     v.copy(f.a).multiplyScalar(1-u-w).addScaledVector(f.b,u).addScaledVector(f.c,w).addScaledVector(f.n,.012);P.set([v.x,v.y,v.z],i*3);N.set([f.n.x,f.n.y,f.n.z],i*3);
     const bar=i%3,y=(rnd()*2-1)*.24,x=(rnd()*2-1)*1.5;S.set([x+y*.8*(bar===1?-1:1),(1-bar)*.82+y,(rnd()-.5)*.3],i*3);K.set([rnd(),edge?1:0],i*2)}
   make(`attribute vec3 aN,aS;attribute vec2 aK;void main(){float f=es((uF*1.55-aK.x*.55));vec3 p=position,n=aN;p.xz=ro(uSpin)*p.xz;n.xz=ro(uSpin)*n.xz;
     float mid=f*(1.-f)*4.;vec3 q=mix(aS,p,f);q.xz=ro(mid*(1.1+aK.x*1.6))*q.xz;q*=1.+mid*(.25+aK.x*.7);q.y+=mid*sin(aK.x*40.)*.35;
     vec3 vn=normalize(normalMatrix*n);float l=clamp(dot(vn,normalize(vec3(-.65,.55,.6))),0.,1.),r=pow(1.-abs(vn.z),2.);float lum=.14+l*.98+r*.25;
     float keep=max(aK.y,step(fract(aK.x*7.31),lum*.95+.1));float front=smoothstep(-.02,.06,vn.z);
     vC=mix(sol(aS.x/3.+.5),mix(vec3(.80,.87,1.),vec3(1.),l+aK.y*.5),f);vA=mix(.95,front*keep*(aK.y>.5?1.:.55+l*.45),f);
     put(q,mix(1.75,aK.y>.5?1.75:1.25+l*.85,f));}`,{position:P,aN:N,aS:S,aK:K},n,obj);}
  // SOL ribbons, bent on the GPU
  {const per=small?5200:9000,n=per*3,P=new Float32Array(n*3),K=new Float32Array(n*3);
   for(let i=0;i<n;i++){const e=i%6===0;P.set([rnd()*2-1,e?(rnd()<.5?-1:1)*(1-rnd()*.05):rnd()*2-1,rnd()],i*3);K.set([i%3,rnd(),e?1:0],i*3)}
   make(`attribute vec3 aK;void main(){float b=aK.x,p=b<.5?uP.x:b<1.5?uP.y:uP.z,rr=b<.5?1.04:b<1.5?1.46:1.06,s=b>.5&&b<1.5?-1.:1.;
     float len=mix(3.,6.2832*rr*.985,p),k=max(.0002,p/rr),h=mix(.24,.17,p),y0=mix((1.-b)*.82,b<.5?.82:b<1.5?.0:-.9,p),z0=mix(.12,rr,p),yy=position.y*h;
     float a=(position.x*len*.5+yy*.8*s*mix(1.,.7,p))*k,r=1./k+(position.z-.5)*.05;vec3 q=vec3(sin(a)*r,y0+yy,cos(a)*r-1./k+z0);
     float tw=(b*.9+.5)*p+uSpin*(s>0.?-1.:1.);q.xz=ro(tw)*q.xz;vec3 vn=normalize(normalMatrix*vec3(ro(tw)*vec2(sin(a),cos(a)),0.).xzy);
     float fr=vn.z,m=p*(1.-p)*4.;q+=m*.12*vec3(sin(aK.y*50.),cos(aK.y*70.),sin(aK.y*90.))*step(.7,fract(aK.y*13.));
     float l=clamp(dot(vn,normalize(vec3(-.5,.4,.75))),0.,1.);vC=mix(sol(position.x*.5+.5),vec3(1.),pow(l,14.)*.6*p);vA=mix(1.,fr>0.?.75+l*.25:.42,p);put(q,(aK.z>.5?1.7:1.25+l*.6)*(fr>0.?1.:.8));}`,{position:P,aK:K},n,obj);}
  // the crossing: SOL dots flow in, pass the crystal, leave as ETH
  {const n=small?9000:26000,P=new Float32Array(n*3),K=new Float32Array(n*2);
   for(let i=0;i<n;i++){const g=(rnd()+rnd()+rnd())/1.5-1;P.set([rnd(),g,(rnd()+rnd()-1)],i*3);K.set([i%3,rnd()],i*2)}
   make(`attribute vec2 aK;void main(){float q=fract(position.x+uT*.022*(.8+aK.y*.4)),x=mix(-uSpan,uSpan,q),f=abs(x)/uSpan,b=1.-aK.x,open=smoothstep(.12,.95,f);
     float w=x*.75+uT*.35+b*1.1;float y=b*mix(.82,1.02,open)+sin(w)*.42*open+sin(x*1.9-uT*.5+b)*.1*open+position.y*mix(.1,.36,open);
     float bump=exp(-x*x*.55);float z=position.z*mix(.15,1.9,open)+bump*(aK.y<.5?1.75:-1.75)+cos(w)*.9*open;
     float e=smoothstep(-.5,.7,x);vC=mix(sol(aK.x*.5),mix(vec3(.78,.86,1.),vec3(1.),aK.y),e);
     vA=(.35+.6*fract(aK.y*17.))*smoothstep(0.,.05,q)*smoothstep(1.,.95,q)*(1.-bump*.75);put(vec3(x,y,z),1.+fract(aK.y*31.)*1.15);}`,{position:P,aK:K},n,root);}

  let base=1,cy=0,mx=0,my=0,tx=0,ty=0;
  function fit(){const w=canvas.clientWidth,h=canvas.clientHeight,pr=Math.min(devicePixelRatio||1,2);R.setPixelRatio(pr);R.setSize(w,h,false);cam.aspect=w/h;cam.updateProjectionMatrix();
    const H0=2*Math.tan(cam.fov*Math.PI/360)*16,W0=H0*cam.aspect,top=canvas.getBoundingClientRect().top,a=document.querySelector('.header').getBoundingClientRect().bottom-top,b=document.querySelector('.hero-copy').getBoundingClientRect().top-top,gap=Math.max(150,b-a);
    base=Math.min(gap*.98/h*H0/4,W0*.84/3.1);cy=(.5-(a+gap/2)/h)*H0;U.uSpan.value=W0/2/base+.7;U.uPx.value=pr*clamp(gap/300,.95,1.6)}
  const CY=17;
  function frame(t){const c=t%CY,o=d=>ease((c-1.1-d)/2.6)*(1-ease((c-14-d)/2.4)),f=reduce?1:clamp((c-1)/2.8)*(1-clamp((c-13.8)/2.8));
    U.uT.value=t;U.uF.value=f;U.uP.value.set(reduce?1:o(0),reduce?1:o(.2),reduce?1:o(.4));U.uSpin.value=ease((c-1)/15.5)*Math.PI*2+.42;occ.rotation.y=U.uSpin.value;occ.visible=f>.97;
    mx+=(tx-mx)*.05;my+=(ty-my)*.05;obj.rotation.set(.2*f+my*.14,mx*.3,-.1*f);root.scale.setScalar(base);root.position.y=cy;R.render(scene,cam)}
  // the hero scrolls away while the blue behind it stays
  const away=()=>{const y=scrollY;canvas.style.transform=`translate3d(0,${-Math.min(y,innerHeight*1.3)}px,0)`};addEventListener('scroll',away,{passive:true});away();
  const still=()=>{fit();if(reduce||hold!==null)frame(+hold||7)};
  addEventListener('resize',still);addEventListener('pointermove',e=>{tx=e.clientX/innerWidth*2-1;ty=e.clientY/innerHeight*2-1},{passive:true});
  still();document.fonts?.ready.then(still);
  if(!reduce&&hold===null){let t0=performance.now(),acc=0;const loop=n=>{const d=Math.min(.05,(n-t0)/1000);t0=n;if(!document.hidden&&scrollY<innerHeight*1.15){acc+=d;frame(acc)}requestAnimationFrame(loop)};requestAnimationFrame(loop)}
}
