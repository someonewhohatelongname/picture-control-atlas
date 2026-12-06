/* NP3 -> NCP converter for D300-era Nikons.
   Both formats are "NCP\0" followed by records of [u32 id][u32 length][data], big-endian.
   NCP: record 1 = "0100" + 20-byte name + 12 bytes of settings; record 2 = 578-byte tone curve.
   NP3: one record per setting (0x300 base, 0x600 sharpening, 0xA00 saturation, 0xB00 hue,
   0xC00 filter, 0xD00 toning, 0x1900-0x1E00 Flexible Color tone and saturation, 2 = tone curve).
   NP3 stores sharpening, saturation and hue in quarter steps around 0x80; NCP uses whole steps.
   For Standard/Neutral/Vivid/Monochrome NP3 files the result is byte-identical to piccon.app's
   converter. Flexible Color and creative looks have no NCP equivalent, so those are approximated. */
(function(root){
'use strict';
const FLEX_GAMMA=0.8; // Flexible Color renders brighter than Standard; fitted against piccon.app's conversion

function records(u){
  const dv=new DataView(u.buffer,u.byteOffset,u.byteLength),r={};let o=4;
  while(o+8<=u.length){const id=dv.getUint32(o),n=dv.getUint32(o+4);r[id]=u.subarray(o+8,o+8+n);o+=8+n}
  return r;
}
function quarter(v,lo,hi){ // quarter-step byte -> whole-step byte, half away from zero
  if(v===undefined||v===0xff)return 0x80;
  const x=(v-0x80)/4,y=Math.sign(x)*Math.floor(Math.abs(x)+0.5);
  return 0x80+Math.max(lo,Math.min(hi,y));
}
function rec1(r,id){const d=r[id];return d&&d.length?d[0]:undefined}

/* natural cubic spline through points, sampled 0..256 into the 257-entry table (entry 256 = value at 255) */
function splineLut(pts){
  const xs=pts.map(p=>p[0]),ys=pts.map(p=>p[1]),n=xs.length,lut=new Array(257);
  const b=new Array(n).fill(0),c=new Array(n).fill(0),d=new Array(n).fill(0);
  if(n>2){
    const h=[],al=new Array(n).fill(0),l=new Array(n).fill(1),mu=new Array(n).fill(0),z=new Array(n).fill(0);
    for(let i=0;i<n-1;i++)h[i]=xs[i+1]-xs[i];
    for(let i=1;i<n-1;i++)al[i]=3/h[i]*(ys[i+1]-ys[i])-3/h[i-1]*(ys[i]-ys[i-1]);
    for(let i=1;i<n-1;i++){l[i]=2*(xs[i+1]-xs[i-1])-h[i-1]*mu[i-1];mu[i]=h[i]/l[i];z[i]=(al[i]-h[i-1]*z[i-1])/l[i]}
    for(let j=n-2;j>=0;j--){c[j]=z[j]-mu[j]*c[j+1];b[j]=(ys[j+1]-ys[j])/h[j]-h[j]*(c[j+1]+2*c[j])/3;d[j]=(c[j+1]-c[j])/(3*h[j])}
  }else{b[0]=(ys[1]-ys[0])/(xs[1]-xs[0])}
  let prev=0;
  for(let i=0;i<257;i++){
    const x=Math.min(i,255);let y;
    if(x<=xs[0])y=ys[0];else if(x>=xs[n-1])y=ys[n-1];
    else{let j=0;while(j<n-2&&x>=xs[j+1])j++;const t=x-xs[j];y=ys[j]+b[j]*t+c[j]*t*t+d[j]*t*t*t}
    let v=Math.round(Math.max(0,Math.min(255,y))*32767/255);if(v<prev)v=prev;lut[i]=prev=v;
  }
  return lut;
}
/* build a 578-byte curve block from f: 0..255 -> 0..255 */
function curveBlock(f){
  const xs=[0,26,51,77,102,128,153,179,204,230,255];
  const pts=xs.map(x=>[x,Math.round(Math.max(0,Math.min(255,f(x))))]);
  for(let i=1;i<pts.length;i++)if(pts[i][1]<pts[i-1][1])pts[i][1]=pts[i-1][1];
  const u=new Uint8Array(578);u.set([0x49,0x30,0x00,0xff,0x00,0xff,0x01,0x00,pts.length]);
  pts.forEach((p,i)=>{u[9+2*i]=p[0];u[10+2*i]=p[1]});
  const dv=new DataView(u.buffer);splineLut(pts).forEach((v,i)=>dv.setUint16(64+2*i,v));
  return u;
}
function lutFn(block){ // curve block -> function using its own 257-entry table (levels and gamma already applied)
  const dv=new DataView(block.buffer,block.byteOffset,block.byteLength);
  return x=>{const i=Math.max(0,Math.min(255,x));const a=Math.floor(i),t=i-a;
    const va=dv.getUint16(64+2*a),vb=dv.getUint16(64+2*Math.min(256,a+1));return (va+(vb-va)*t)*255/32767};
}
const bump=(t,m,w)=>Math.exp(-(((t-m)/w)**2));
function sliderFn(c,h,s,w,b){ // Flexible Color tone sliders (-1..1) -> tone function
  return x=>{const t=x/255;let y=t-0.09*c*Math.sin(2*Math.PI*t)+0.10*h*bump(t,0.72,0.18)+0.10*s*bump(t,0.28,0.18)+0.07*w*bump(t,0.95,0.12)+0.07*b*bump(t,0.04,0.12);
    return 255*Math.max(0,Math.min(1,y))};
}
function contrastFn(cq,bq){ // classic contrast (-3..3) / brightness (-1..1) -> tone function
  return x=>{const t=x/255;let y=t-0.035*cq*Math.sin(2*Math.PI*t);y=Math.pow(Math.max(0,y),Math.pow(2,-0.25*bq));return 255*Math.max(0,Math.min(1,y))};
}

function convert(input,opts){
  const u=input instanceof Uint8Array?input:new Uint8Array(input);
  if(u.length<16||u[0]!==0x4e||u[1]!==0x43||u[2]!==0x50)throw new Error('This is not a Picture Control file.');
  const r=records(u),ver=r[1]?String.fromCharCode(...r[1]):'';
  if(ver==='0100'){return {ncp:u.slice(),exact:true,kind:'ncp',notes:['This is already an NCP file.']}}
  if(!r[0x300])throw new Error('Unrecognised Picture Control file.');
  const base=(r[0x300][0]<<8)|r[0x300][1],lo=base&0xff,notes=[];
  const flexSat=r[0x1e00]&&r[0x1e00][0]!==0x01&&r[0x1e00][0]!==0xff?(r[0x1e00][0]-0x80):null;
  const isColourStd=base===0x0001||lo===0xc1||lo===0xc2||lo===0xc3;
  const isMono=lo===0x4d||lo===0x54||lo===0x55||(base===0x0020&&flexSat!==null&&flexSat<=-80);
  let outBase,exact,kind;
  if(isColourStd){outBase=base;exact=true;kind='std'}
  else if(isMono){outBase=0x064d;exact=base===0x064d;kind='mono';if(!exact)notes.push(base===0x0020?'Its Flexible Color saturation is at the minimum, so it became a Monochrome profile.':'Flat and Deep Tone Monochrome became the D300s Monochrome.')}
  else{outBase=0x0001;exact=false;kind=base===0x0020?'flex':'other';notes.push(base===0x0020?'Flexible Color became Standard, brightened to match how Flexible Color renders.':'This Z-only base look became Standard.')}
  const flex=base===0x0020;
  if(r[0x1f00]&&[...r[0x1f00]].some(v=>v!==0x80&&v!==0x00&&v!==0x01))notes.push('Color Blender (per-colour changes) is left out: NCP has no equivalent.');
  if(r[0x2000]&&[...r[0x2000].subarray(0,12)].some(v=>v!==0x80&&v!==0x00))notes.push('Color Grading (shadow/highlight tints) is left out: NCP has no equivalent.');
  const midSharp=rec1(r,0x700),clar=rec1(r,0x1600);
  if((midSharp!==undefined&&midSharp!==0xff&&midSharp!==0x80)||(clar!==undefined&&clar!==0xff&&clar!==0x80))notes.push('Mid-range sharpening and Clarity are left out: the D300s only has Sharpening.');

  // settings
  const p=new Uint8Array(12);
  p[0]=outBase>>8;p[1]=outBase&0xff;p[2]=kind==='mono'?0x00:0x02;p[3]=0xff;
  p[4]=quarter(rec1(r,0x600),0,9);p[5]=0x01;p[6]=0x01; // contrast/brightness: set by the tone curve
  if(kind==='mono'){
    const f=rec1(r,0xc00),t=rec1(r,0xd00),ts=rec1(r,0xe00);
    p[7]=0xff;p[8]=0xff;p[9]=f===undefined||f===0xff?0x80:f;p[10]=t===undefined||t===0xff?0x80:t;p[11]=ts===undefined?0xff:ts;
  }else{
    const sat=rec1(r,0xa00),hue=rec1(r,0xb00);
    if(sat!==undefined&&sat!==0xff)p[7]=quarter(sat,-3,3);
    else if(flexSat!==null)p[7]=0x80+Math.max(-3,Math.min(3,Math.round(flexSat/20)));
    else p[7]=0x80;
    p[8]=quarter(hue,-3,3);p[9]=0xff;p[10]=0xff;p[11]=0xff;
  }

  // tone curve
  let curve;
  if(r[2]&&r[2].length===578&&exact)curve=r[2].slice();
  else{
    let f;
    if(r[2]&&r[2].length===578)f=lutFn(r[2]);
    else if(flex){const g=id=>{const v=rec1(r,id);return v===undefined||v===0x01||v===0xff?0:(v-0x80)/100};f=sliderFn(g(0x1900),g(0x1a00),g(0x1b00),g(0x1c00),g(0x1d00))}
    else{const cq=rec1(r,0x800),bq=rec1(r,0x900);f=contrastFn(cq===undefined||cq<0x10||cq===0xff?0:(cq-0x80)/4,bq===undefined||bq<0x10||bq===0xff?0:(bq-0x80)/4)}
    const fg=flex&&kind!=='mono'?x=>255*Math.pow(Math.max(0,f(x))/255,FLEX_GAMMA):f;
    curve=curveBlock(fg);
  }

  // name: keep the NP3's 20-byte name field
  const name=new Uint8Array(20);if(r[0x200])name.set(r[0x200].subarray(0,20));
  const body=new Uint8Array(36);body.set([0x30,0x31,0x30,0x30]);body.set(name,4);body.set(p,24);
  const out=new Uint8Array(4+8+36+8+578+4),dv=new DataView(out.buffer);
  out.set([0x4e,0x43,0x50,0x00]);dv.setUint32(4,1);dv.setUint32(8,36);out.set(body,12);
  dv.setUint32(48,2);dv.setUint32(52,578);out.set(curve,56);
  return {ncp:out,exact,kind,notes};
}
const api={convert};
if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.NCPConv=api;
})(typeof window!=='undefined'?window:globalThis);
