export {};
const { chromium } = require('/Users/avi.alima/.nvm/versions/node/v20.10.0/lib/node_modules/playwright') as { chromium: any };

const URL = 'http://localhost:8457/';
let pass = 0, fail = 0;
function check(name: string, cond: boolean, extra?: string) {
  if (cond) { pass++; console.log('  ok ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' :: ' + extra : '')); }
}
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

interface Device { ctx: any; page: any; label: string; }

async function newDevice(browser: any, label: string): Promise<Device> {
  const ctx = await browser.newContext();
  // Settings groups start folded.
  await ctx.addInitScript(() => document.addEventListener('DOMContentLoaded', () => document.querySelectorAll('details').forEach((d) => { d.open = true; })));
  const page = await ctx.newPage();
  page.on('pageerror', (e: any) => console.log('  [' + label + ' pageerror] ' + e.message));
  page.on('dialog', (d: any) => d.accept());
  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: 'networkidle' });
  if (await page.$('#onboardModal:not(.hidden)')) {
    await page.fill('#onboardName', label);
    await page.click('#onboardStart');
  }
  return { ctx, page, label };
}

async function addTask(page: any, text: string) {
  await page.waitForSelector('#taskInput', { timeout: 5000 }).catch(() => {});
  await page.fill('#taskInput', text);
  await page.press('#taskInput', 'Enter');
  await sleep(300);
}

async function openTasks(page: any): Promise<any[]> {
  return page.$$eval('#taskList .task', (els: any[]) => els.map((e: any) => e.querySelector('.task-text').textContent));
}
async function doneTasks(page: any): Promise<any[]> {
  await page.click('#doneToggle', { force: true }).catch(() => {});
  await sleep(200);
  return page.$$eval('#doneList .task', (els: any[]) => els.map((e: any) => e.querySelector('.task-text').textContent));
}

async function longPress(page: any, selector: string) {
  const ctxPage = page;
  const cdp = await (page.context() as any).newCDPSession(page);
  const box = await page.locator(selector).boundingBox();
  if (!box) throw new Error('longPress: ' + selector + ' not visible');
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  await sleep(800);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(300);
  const open = await ctxPage.$eval('#editModal', (el: any) => !el.classList.contains('hidden'));
  if (!open) throw new Error('longPress: edit modal did not open');
}

(async () => {
  const browser = await chromium.launch();

  // ---- Desktop: start sync, get code ----
  const desk = await newDevice(browser, 'Desktop');
  await desk.page.click('#navSettings');
  await sleep(300);
  const startBtn = await desk.page.$('#syncStart');
  if (!startBtn) { console.log('FAIL: sync section not rendered'); process.exit(1); }
  await desk.page.click('#syncStart');
  await sleep(7000);
  let code = '';
  for (let i = 0; i < 30 && !/^[A-Z2-9]{12}$/.test(code); i++) {
    await desk.page.click('#syncReveal').catch(() => {});
    code = await desk.page.$eval('#syncCode', (el: any) => el.textContent.trim()).catch(() => '');
    if (!/^[A-Z2-9]{12}$/.test(code)) await sleep(500);
  }
  console.log('sync code:', code);
  check('code generated (12 chars)', /^[A-Z2-9]{12}$/.test(code), code);

  // ---- Phone: pair with the code ----
  const ph = await newDevice(browser, 'Phone');
  await ph.page.click('#navSettings');
  await sleep(300);
  await ph.page.fill('#syncInput', code);
  await ph.page.click('#syncPairBtn');
  await sleep(3000);
  const phPaired = await ph.page.$eval('#syncBody', (el: any) => !el.classList.contains('hidden'));
  check('phone paired', phPaired);

  // ---- Desktop adds a task -> appears on phone ----
  await desk.page.click('#navToday');
  await addTask(desk.page, 'E2E sync task A');
  await sleep(4000);
  const phTasks = await openTasks(ph.page);
  check('task A synced phone<-desktop', phTasks.includes('E2E sync task A'), JSON.stringify(phTasks));

  // ---- Phone toggles done -> desktop sees it ----
  await ph.page.click('#navToday');
  await sleep(300);
  const phCheck = await ph.page.$('#taskList .task .check');
  await phCheck.click();
  await sleep(4000);
  const deskDone = await doneTasks(desk.page);
  check('done state synced desktop<-phone', deskDone.includes('E2E sync task A'), JSON.stringify(deskDone));

  // ---- Concurrent adds from both sides ----
  await addTask(desk.page, 'From desktop B');
  await addTask(ph.page, 'From phone C');
  await sleep(4000);
  const deskTasks = await openTasks(desk.page);
  check('concurrent adds both survive on desktop', deskTasks.includes('From desktop B') && deskTasks.includes('From phone C'), JSON.stringify(deskTasks));

  // ---- Delete on phone -> stays deleted on desktop (tombstone) ----
  await ph.page.click('#navToday');
  await sleep(300);
  await longPress(ph.page, '#taskList .task:has-text("From desktop B")');
  await ph.page.click('#editDeleteBtn');
  await sleep(4000);
  const deskAfterDel = await openTasks(desk.page);
  const deskDone2 = await doneTasks(desk.page);
  check('delete synced (tombstone) desktop', !deskAfterDel.includes('From desktop B') && !deskDone2.includes('From desktop B'), JSON.stringify({ open: deskAfterDel, done: deskDone2 }));

  // ---- Offline: phone adds, desktop is offline... test offline queue on phone ----
  await ph.ctx.setOffline(true);
  await sleep(500);
  await addTask(ph.page, 'Offline task');
  await sleep(1000);
  const deskBeforeOnline = await openTasks(desk.page);
  check('offline add not yet on desktop', !deskBeforeOnline.includes('Offline task'), JSON.stringify(deskBeforeOnline));
  await ph.ctx.setOffline(false);
  await sleep(6000);
  const deskAfterOnline = await openTasks(desk.page);
  check('offline add flushed on reconnect', deskAfterOnline.includes('Offline task'), JSON.stringify(deskAfterOnline));

  // ---- Status pill honesty ----
  const pill = async (d: Device) => d.page.$eval('#syncStatus', (el: any) => el.textContent);
  await sleep(3000);
  const liveAfterSettle = await pill(desk);
  check('status says saved after a clean round trip', /Saved to cloud/.test(liveAfterSettle), liveAfterSettle);
  await ph.ctx.setOffline(true);
  await sleep(3000);
  const pillOffline = await pill(ph);
  check('pill flips to Offline right away when the network drops', /Offline/.test(pillOffline), pillOffline);
  await ph.ctx.setOffline(false);
  await sleep(6000);
  const pillBack = await pill(ph);
  check('pill recovers on reconnect', /Saved to cloud/.test(pillBack), pillBack);

  // ---- Undo of a carry must be sync-safe (echo cannot resurrect it) ----
  await desk.page.evaluate(() => {
    const Logic = (window as any).Logic;
    const raw = JSON.parse(localStorage.getItem('daily-fresh-state-v2') || '{}');
    const resetHour = raw.settings.resetHour || 0;
    const today = Logic.currentDayKey(new Date(), resetHour);
    const y = Logic.shiftKey(today, -1);
    if (!raw.days[y]) raw.days[y] = { tasks: [], tombstones: [], note: '', focus: null, reflection: '', fieldTs: {}, orderTs: 0 };
    raw.days[y].tasks.push({ id: 'cu1', text: 'Carry undo chore', done: false, estimate: 0, order: 0, carriedFrom: null, created: '2026-01-01T00:00:00.000Z', doneAt: null, ts: null });
    localStorage.setItem('daily-fresh-state-v2', JSON.stringify(raw));
  });
  await desk.page.reload({ waitUntil: 'domcontentloaded' });
  await sleep(2000);
  await desk.page.click('#carryToggle');
  await sleep(250);
  await desk.page.click('#carryList [data-carry]');
  await desk.page.click('#carrySelected');
  await sleep(1500);
  const phCarried = await openTasks(ph.page);
  check('carried task reached the phone', phCarried.includes('Carry undo chore'), JSON.stringify(phCarried));
  await desk.page.click('#toast .toast-act');
  await sleep(500);
  const deskAfterUndo = await openTasks(desk.page);
  check('undo removed the carried task on desktop', !deskAfterUndo.includes('Carry undo chore'), JSON.stringify(deskAfterUndo));
  await sleep(6000);
  const deskLater = await openTasks(desk.page);
  check('undo survives the sync echo on desktop', !deskLater.includes('Carry undo chore'), JSON.stringify(deskLater));
  const phAfterUndo = await openTasks(ph.page);
  check('undo propagated to the phone', !phAfterUndo.includes('Carry undo chore'), JSON.stringify(phAfterUndo));

  // ---- Concurrent writes from both sides must never flash "Out of sync" ----
  let desyncFlash = '';
  const watchPill = async (d: Device) => {
    const end = Date.now() + 8000;
    while (Date.now() < end) {
      const t = await pill(d).catch(() => '');
      if (/Out of sync/.test(t)) return t;
      await sleep(200);
    }
    return '';
  };
  const w1 = watchPill(desk);
  const w2 = watchPill(ph);
  await addTask(desk.page, 'Concurrent desk');
  await addTask(ph.page, 'Concurrent phone');
  await addTask(desk.page, 'Concurrent desk 2');
  const flash1 = await w1;
  const flash2 = await w2;
  check('no "Out of sync" flash on the initiating device', !flash1, flash1);
  check('no "Out of sync" flash on the receiving device', !flash2, flash2);
  await sleep(4000);
  const deskConc = await openTasks(desk.page);
  const phConc = await openTasks(ph.page);
  check('concurrent tasks converge on desktop', deskConc.includes('Concurrent desk') && deskConc.includes('Concurrent phone') && deskConc.includes('Concurrent desk 2'), JSON.stringify(deskConc));
  check('concurrent tasks converge on phone', phConc.includes('Concurrent desk') && phConc.includes('Concurrent phone') && phConc.includes('Concurrent desk 2'), JSON.stringify(phConc));

  // ---- resetHour syncs across devices ----
  const nowHour = new Date().getHours();
  await desk.page.click('#navSettings');
  await sleep(300);
  await desk.page.selectOption('#resetHour', String(nowHour));
  await sleep(5000);
  const phHour = await ph.page.$eval('#resetHour', (el: any) => el.value);
  check('resetHour synced phone<-desktop', phHour === String(nowHour), 'desktop=' + nowHour + ' phone=' + phHour);

  // ---- Cleanup test data ----
  await desk.page.click('#navSettings');
  await sleep(300);
  await desk.page.click('#syncUnpair');
  await sleep(500);
  await desk.ctx.close();
  await ph.ctx.close();
  await browser.close();

  console.log(fail === 0 ? '\nE2E PASSED (' + pass + ' checks)' : '\nE2E FAILED (' + fail + ' failed, ' + pass + ' passed)');
  process.exit(fail === 0 ? 0 : 1);
})().catch((e: any) => { console.error('E2E ERROR:', e.message); process.exit(1); });
