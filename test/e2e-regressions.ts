export {};
// Regressions found by review. Sync is stubbed: nothing here reaches the cloud.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || '/Users/avi.alima/.nvm/versions/node/v20.10.0/lib/node_modules/playwright');
const URL = process.env.APP_URL || 'http://127.0.0.1:8457/';
let failed = 0;
function check(name: string, ok: boolean, extra?: unknown) {
  if (!ok) failed++;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok || extra === undefined ? '' : ' :: ' + JSON.stringify(extra)));
}

(async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors: string[] = [];
    page.on('pageerror', (error: Error) => errors.push(error.message));
    page.on('dialog', (dialog: any) => dialog.accept());
    await page.goto(URL);
    await page.click('#onboardStart');
    await page.fill('#taskInput', 'Keep me');
    await page.press('#taskInput', 'Enter');

    await page.fill('#noteInput', 'one\ntwo\nthree\nfour\nfive');
    const tall = await page.$eval('#noteInput', (el: any) => el.clientHeight);
    await page.click('#navSettings');
    await page.locator('summary').filter({ hasText: 'Appearance' }).click();
    await page.evaluate(() => window.dispatchEvent(new StorageEvent('storage', { key: 'daily-fresh-state-v2', newValue: 'x' })));
    await page.click('#navToday');
    const back = await page.$eval('#noteInput', (el: any) => el.clientHeight);
    check('a long note stays fully visible after an update arrives on another page', back === tall, { tall, back });

    const tops = await page.evaluate(() => {
      (document.getElementById('navHistory') as HTMLElement).click();
      const title = document.querySelector('#historyView .view-title') as HTMLElement;
      const first = title.getBoundingClientRect().top;
      document.getElementById('historyView')!.getAnimations().forEach(a => a.finish());
      return [first, title.getBoundingClientRect().top];
    });
    check('page titles do not jump while a page opens', Math.abs(tops[0] - tops[1]) < 2, tops);

    const kept = await page.evaluate(() => {
      const chart = document.querySelector('#weekChart')!.firstElementChild;
      window.dispatchEvent(new StorageEvent('storage', { key: 'daily-fresh-state-v2', newValue: 'x' }));
      return chart === document.querySelector('#weekChart')!.firstElementChild;
    });
    check('an update with nothing new does not redraw History', kept);

    await page.click('#navSettings');
    await page.locator('summary').filter({ hasText: 'Sync between devices' }).click();
    await page.evaluate(() => {
      let paired = false;
      const sync = (window as any).Sync;
      sync.isConfigured = () => true;
      sync.isPaired = () => paired;
      sync.getCode = () => 'TESTCODE2345';
      sync.start = sync.pair = async () => { paired = true; };
      sync.unpair = () => { paired = false; };
    });
    await page.click('#syncStart');
    await page.click('#syncUnpair');
    check('sync can be started again after stopping it', await page.isEnabled('#syncStart'));
    await page.fill('#syncInput', 'TESTCODE2345');
    await page.click('#syncPairBtn');
    await page.click('#syncUnpair');
    check('pairing works again after stopping it', await page.isEnabled('#syncPairBtn'));

    for (const [name, body] of [['null days', '{"days":null}'], ['a list', '{"days":[1,2]}'], ['broken days', '{"days":{"2026-01-01":{"tasks":"x"}}}']]) {
      await page.setInputFiles('#importFile', { name: 'b.json', mimeType: 'application/json', buffer: (globalThis as any).Buffer.from(body) });
      await page.waitForTimeout(150);
      const has = await page.evaluate(() => localStorage.getItem('daily-fresh-state-v2')!.includes('Keep me'));
      check('importing an invalid backup keeps current data (' + name + ')', has);
    }
    await page.evaluate(() => {
      const L = (window as any).Logic;
      const state = JSON.parse(localStorage.getItem('daily-fresh-state-v2')!);
      const day = L.newDay();
      for (let i = 0; i < 120; i++) day.tasks.push({ id: 'old' + i, text: 'Old ' + i, done: false, estimate: 0, order: i, carriedFrom: null, created: '', doneAt: null, ts: {} });
      state.days[L.shiftKey(L.currentDayKey(new Date(), 0), -1)] = day;
      localStorage.setItem('daily-fresh-state-v2', JSON.stringify(state));
    });
    await page.reload();
    check('a large unfinished count stays short', await page.textContent('#carryCount') === '99+');
    check('the hidden carry list is not built', await page.locator('#carryList .carry-choice').count() === 0);
    await page.click('#carryToggle');
    check('opening it lists every unfinished task', await page.locator('#carryList .carry-choice').count() === 120);
    await page.click('#carryClose');
    await page.evaluate(() => scrollTo(0, 0));
    await page.waitForFunction(() => document.querySelector('#scene.resting'), null, { timeout: 20000 });
    const moving = await page.evaluate(() => document.getAnimations().filter(a => a.playState === 'running' && (a.effect as KeyframeEffect).target?.closest('#scene')).length);
    check('the scene stops redrawing when idle', moving === 0, moving);
    await page.fill('#taskInput', 'Wake up');
    await page.press('#taskInput', 'Enter');
    check('a new task wakes the scene', await page.locator('#scene.resting').count() === 0);
    const backup = await page.waitForFunction(() => localStorage.getItem('daily-fresh-state-b1')!.includes('Wake up'), null, { timeout: 3000 }).then(() => true, () => false);
    check('the backup copy is still written', backup);

    await page.evaluate(() => (document.querySelector('#taskList .task:last-child [data-check]') as HTMLElement).click());
    const finished = page.locator('#doneList .task').filter({ hasText: 'Wake up' });
    const inSight = await finished.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false);
    check('a finished task stays visible under Completed', inSight);
    await page.reload();
    check('and is still visible after reopening the app', await finished.isVisible());
    await page.click('#doneToggle');
    await page.reload();
    check('folding Completed is remembered', !(await finished.isVisible()) && await page.isVisible('#doneToggle'));

    await page.click('#doneToggle');
    const firstId = await page.locator('#taskList .task').first().getAttribute('data-id') || await page.locator('#doneList .task').first().getAttribute('data-id');
    for (const how of ['left alone', 'undone', 'tapped again', 'reopened from another device']) {
      await page.evaluate((id: string) => {
        const L = (window as any).Logic;
        const state = JSON.parse(localStorage.getItem('daily-fresh-state-v2')!);
        Object.assign(state.days[L.currentDayKey(new Date(), 0)].tasks.find((t: any) => t.id === id), { done: false, doneAt: null });
        localStorage.setItem('daily-fresh-state-v2', JSON.stringify(state));
      }, firstId);
      await page.reload();
      const result = await page.evaluate(async ([id, how]: string[]) => {
        const seen = () => Array.from(document.querySelectorAll('#taskList .task, #doneList .task')).filter(el =>
          (el as HTMLElement).dataset.id === id && el.getClientRects().length > 0 && !el.classList.contains('completion-exit') && getComputedStyle(el).visibility === 'visible');
        const wait = (ms: number) => new Promise(done => setTimeout(done, ms));
        const tap = () => (document.querySelector('[data-check="' + id + '"]') as HTMLElement).click();
        let hidden = 0;
        const watch = setInterval(() => { if (!seen().length) hidden++; }, 20);
        tap();
        await wait(700);
        if (how === 'undone') (document.querySelector('.toast-act') as HTMLElement).click();
        if (how === 'tapped again') tap();
        if (how === 'reopened from another device') {
          const L = (window as any).Logic;
          const state = JSON.parse(localStorage.getItem('daily-fresh-state-v2')!);
          Object.assign(state.days[L.currentDayKey(new Date(), 0)].tasks.find((t: any) => t.id === id), { done: false, doneAt: null });
          localStorage.setItem('daily-fresh-state-v2', JSON.stringify(state));
          window.dispatchEvent(new StorageEvent('storage', { key: 'daily-fresh-state-v2', newValue: 'x' }));
        }
        await wait(700);
        clearInterval(watch);
        const rows = seen();
        return { hidden, count: rows.length, list: rows[0]?.parentElement?.id, done: rows[0]?.classList.contains('done'), opacity: rows[0] && getComputedStyle(rows[0]).opacity };
      }, [firstId, how]);
      const open = how !== 'left alone';
      check('a finished task never vanishes when ' + how, result.hidden === 0 && result.count === 1 && result.opacity === '1' && result.list === (open ? 'taskList' : 'doneList') && result.done === !open, result);
    }

    check('no page errors', !errors.length, errors);
  } finally { await browser.close(); }
  if (failed) process.exitCode = 1;
})().catch(error => { console.error(error); process.exitCode = 1; });
