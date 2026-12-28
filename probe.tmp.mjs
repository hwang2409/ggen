import { chromium } from 'playwright';
const url = 'http://localhost:5192/projects/e8a6a45d-ca1f-4159-a4c3-1f66c25cf263/review';
const b = await chromium.launch();
for (const vp of [{width:1440,height:900},{width:390,height:844}]) {
  const p = await b.newPage({ viewport: vp });
  const events = [];
  p.on('requestfailed', r => events.push(['failed', r.url(), r.failure()?.errorText, Date.now()]));
  p.on('request', r => r.url().includes('/api/assets/') && events.push(['req', r.url(), r.headers()['range'], Date.now()]));
  p.on('response', r => r.url().includes('/api/assets/') && events.push(['res', r.url(), r.status(), Date.now()]));
  p.on('console', m => m.type()==='error' && events.push(['console', m.text()]));
  await p.goto(url); await p.waitForLoadState('networkidle'); await p.waitForTimeout(1500);
  const tabs = [];
  for (let i=0;i<6;i++){ await p.keyboard.press('Tab'); tabs.push(await p.evaluate(() => { const e=document.activeElement; return e.tagName+'.'+e.className+' '+(e.getAttribute('aria-label')||e.textContent.slice(0,30)); })); }
  console.log(vp.width, tabs);
  await p.focus('.crumb').catch(e=>console.log('focus err', e.message));
  const tip = await p.evaluate(() => { const c=document.querySelector('.crumb'); const s=getComputedStyle(c,'::before'); return {active: document.activeElement===c, content: s.content, w: s.width, pos: s.position, focusVisible: c.matches(':focus-visible')}; });
  console.log(vp.width, tip);
  const snap = await p.locator('header.topbar').ariaSnapshot(); console.log(snap);
  await p.screenshot({ path: `/tmp/fux/crumb-${vp.width}.png` });
  const t0 = events[0]?.[3];
  for (const e of events) console.log(vp.width, e[0], e[1].replace('http://localhost:5192',''), e[2], e[3]? e[3]-t0:'');
  await p.close();
}
await b.close();
