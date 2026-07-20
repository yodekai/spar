const P = require('pureimage'); const fs = require('fs');
function bullseye(ctx, cx, cy, R){
  const redC='#e03a30';
  ctx.fillStyle='#0e1014'; ctx.beginPath(); ctx.arc(cx,cy,R,0,Math.PI*2); ctx.fill();
  const rings=4;
  for(let i=rings;i>=1;i--){ const rr=R*(i/(rings+0.4)); ctx.fillStyle=(i%2===0)?'#16181d':redC; ctx.beginPath(); ctx.arc(cx,cy,rr,0,Math.PI*2); ctx.fill(); }
  ctx.fillStyle=redC; ctx.beginPath(); ctx.arc(cx,cy,R*0.17,0,Math.PI*2); ctx.fill();
  ctx.fillStyle='#1a1c22'; ctx.beginPath(); ctx.arc(cx,cy,R*0.075,0,Math.PI*2); ctx.fill();
  ctx.strokeStyle='#4a4e56'; ctx.lineWidth=Math.max(2,R*0.05); ctx.beginPath(); ctx.arc(cx,cy,R-ctx.lineWidth,0,Math.PI*2); ctx.stroke();
}
// stroke font on a 4x6 grid
const G = {
  V:[[0,0,2,6],[2,6,4,0]], A:[[0,6,2,0],[2,0,4,6],[1,3.6,3,3.6]],
  U:[[0,0,0,6],[0,6,4,6],[4,6,4,0]], L:[[0,0,0,6],[0,6,4,6]],
  T:[[0,0,4,0],[2,0,2,6]], Z:[[0,0,4,0],[4,0,0,6],[0,6,4,6]],
  O:[[0,0,4,0],[4,0,4,6],[4,6,0,6],[0,6,0,0]], N:[[0,6,0,0],[0,0,4,6],[4,6,4,0]],
  E:[[0,0,4,0],[0,0,0,6],[0,6,4,6],[0,3,3.2,3]],
};
function drawText(ctx, str, x, y, cell, color){
  ctx.strokeStyle=color; ctx.lineWidth=cell*0.42; ctx.lineCap='round'; ctx.lineJoin='round';
  let cx=x;
  for(const ch of str){ const seg=G[ch]; if(seg){ for(const s of seg){ ctx.beginPath(); ctx.moveTo(cx+s[0]*cell, y+s[1]*cell); ctx.lineTo(cx+s[2]*cell, y+s[3]*cell); ctx.stroke(); } } cx += 4*cell + cell*1.1; }
  return cx;
}
async function icon(size,path){
  const img=P.make(size,size); const ctx=img.getContext('2d');
  ctx.fillStyle='#0b0c10'; ctx.fillRect(0,0,size,size);
  bullseye(ctx,size/2,size/2,size*0.42);
  await P.encodePNGToStream(img, fs.createWriteStream(path)); console.log('wrote',path);
}
(async()=>{
  await icon(64,'client/favicon.png');
  await icon(180,'client/apple-touch-icon.png');
  await icon(512,'client/icon-512.png');
  const W=1200,H=630; const img=P.make(W,H); const ctx=img.getContext('2d');
  ctx.fillStyle='#0b0c10'; ctx.fillRect(0,0,W,H);
  ctx.fillStyle='rgba(120,128,138,0.05)'; for(let x=0;x<W;x+=26) ctx.fillRect(x,0,1,H);
  ctx.fillStyle='#e03a30'; ctx.fillRect(0,0,12,H);
  bullseye(ctx,300,H/2,205);
  const cell=30, ty=250;
  const after=drawText(ctx,'VAULT',560,ty,cell,'#f0f0f4');
  drawText(ctx,'ZONE',560,ty+ (4*cell+cell*1.1)*0 + 0 ,cell,'#f0f0f4'); // placeholder, redo below
})().then(async()=>{
  // second pass for OG wordmark on two-color single line
  const W=1200,H=630; const img=P.make(W,H); const ctx=img.getContext('2d');
  ctx.fillStyle='#0b0c10'; ctx.fillRect(0,0,W,H);
  ctx.fillStyle='rgba(120,128,138,0.05)'; for(let x=0;x<W;x+=26) ctx.fillRect(x,0,1,H);
  ctx.fillStyle='#e03a30'; ctx.fillRect(0,0,12,H);
  bullseye(ctx,300,H/2,205);
  const cell=34, ty=232;
  let x=560; x=drawText(ctx,'VAULT',x,ty,cell,'#f0f0f4');
  drawText(ctx,'ZONE',x,ty,cell,'#e03a30');
  // tagline (small strokes)
  drawText(ctx,'BRUTALIST',560,ty+150,9,'#8a8f98');
  await P.encodePNGToStream(img, fs.createWriteStream('client/og.png')); console.log('wrote client/og.png');
}).catch(e=>{console.error(e);process.exit(1)});
