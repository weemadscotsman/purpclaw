/* Drawer geometry probe — RESTORATION PASS P0-1 reproduction battery.
   Usage: node drawer-geometry-probe.js <cdpPort>
   Measures rail/workspace geometry across open/close + wide/narrow/wide. */
'use strict';
const http = require('http');
const port = Number(process.argv[2]) || 9228;

const getTabs = () => new Promise(res => {
  http.get({ host: '127.0.0.1', port, path: '/json' }, r => {
    let d = ''; r.on('data', c => d += c); r.on('end', () => res(JSON.parse(d)));
  }).on('error', () => res([]));
});
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  let tab = null;
  for (let i = 0; i < 12 && !tab; i++) { await wait(1000); tab = (await getTabs()).filter(t => t.type === 'page')[0]; }
  if (!tab) { console.log('NO_TAB'); process.exit(1); }

  const WebSocket = require('ws');
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  const send = (m, p) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params: p || {} })); });
  ws.on('message', d => { const j = JSON.parse(d); if (j.id && pend.has(j.id)) { pend.get(j.id)(j.result); pend.delete(j.id); } });

  await new Promise(res => ws.on('open', res));
  await wait(3000); // page boot

  // geometry snapshot: rail box + main workspace left/width + body class
  const MEAS = `(function(){
    const r=document.getElementById('rail');
    if(!r) return JSON.stringify({err:'no #rail'});
    const b=r.getBoundingClientRect();
    const main=document.querySelector('main')||document.querySelector('#main')||document.body;
    const mb=main.getBoundingClientRect();
    return JSON.stringify({
      vw:innerWidth, vh:innerHeight,
      railL:Math.round(b.left), railW:Math.round(b.width), railR:Math.round(b.right),
      closed:document.body.classList.contains('rail-closed'),
      mainL:Math.round(mb.left), mainW:Math.round(mb.width)
    });
  })()`;

  async function snap(label) {
    const e = await send('Runtime.evaluate', { expression: MEAS, returnByValue: true });
    console.log(label.padEnd(22), e.result.value);
    return JSON.parse(e.result.value);
  }
  async function setW(w) {
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait(700);
  }
  async function clickRail(btnId) {
    const r = await send('Runtime.evaluate', {
      expression: `(function(){var b=document.getElementById('${btnId}');if(!b)return 'NO_BTN';b.click();return 'ok'})()`,
      returnByValue: true });
    if (r.result.value === 'NO_BTN') console.log(`WARN #${btnId} not found`);
    await wait(600);
  }

  console.log('=== DRAWER GEOMETRY BATTERY (RESTORATION P0-1) ===');
  await setW(1440);
  await snap('A open@1440:');
  await clickRail('railClose');
  const closedWide = await snap('B closed@1440:');
  // GEOMETRY LAW: closing slides rail fully off-canvas (railR<=0) AND main
  // keeps its 8px left edge — workspace must never bleed past the viewport.
  if (closedWide.railR > 0) console.log('DEFECT: rail visible '+closedWide.railR+'px past left edge when closed');
  if (closedWide.mainL < 8) console.log('DEFECT: workspace bleeds off-screen (mainL='+closedWide.mainL+') when closed');
  await setW(800);
  await snap('C closed@800:');
  await setW(1440);
  const back = await snap('D closed-back@1440:');
  await clickRail('railOpen');   // canonical reopen tab (hamburger)
  await snap('E reopened@1440:');
  process.exit(0);
})().catch(e => { console.log('FATAL', e.message); process.exit(1); });
