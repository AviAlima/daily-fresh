export {};
const { chromium } = require('/Users/avi.alima/.nvm/versions/node/v20.10.0/lib/node_modules/playwright') as { chromium: any };

// Nothing a person writes may disappear: deletes, days, duplicates and pasted lists.
const URL = 'http://localhost:8457/';
const SHOTS = process.env.SHOTS;
const KEY = 'daily-fresh-state-v2';
let failed = 0;
function check(name: string, ok: boolean, extra?: unknown) {
  if (!ok) failed++;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok || extra === undefined ? '' : ' :: ' + JSON.stringify(extra)));
}

(async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, serviceWorkers: 'block' });
  await context.route('**/vendor/firebase-*', (route: any) => route.abort());
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e: any) => { if (!/firebase/.test(e.message)) errors.push(e.message); });
  page.on('dialog', (d: any) => d.accept());
  await page.goto(URL);
  await page.evaluate((key: string) => {
    const L = (window as any).Logic, today = L.currentDayKey(new Date(), 0), past = L.shiftKey(today, -2), noted = L.shiftKey(today, -1);
    const T = (id: string, text: string, done: boolean) => ({ id, text, done, estimate: 30, order: 0, carriedFrom: null, created: 'x', doneAt: null, ts: { text: 1 } });
    localStorage.setItem(key, JSON.stringify({ settings: { resetHour: 0, theme: 'dark', sound: false, name: 'Avi' }, onboarded: true, days: {
      [past]: { ...L.newDay(), tasks: [T('p1', 'Past task', true), T('p2', 'Past open', false)], note: 'Past note' },
      [noted]: { ...L.newDay(), note: 'Only a note' }
    } }));
  }, KEY);
  await page.reload(); await page.waitForTimeout(300);
  const texts = () => page.$$eval('#todayView .task .task-text', (els: any[]) => els.map((e) => e.textContent).sort());
  const add = async (text: string) => { await page.fill('#taskInput', text); await page.press('#taskInput', 'Enter'); await page.waitForTimeout(120); };
  const shot = async (name: string) => { if (SHOTS) { await page.waitForTimeout(900); await page.screenshot({ path: SHOTS + '/' + name + '.png' }); } };
  const nav = async (view: string) => { await page.click('.nav-btn[data-view="' + view + '"]'); await page.waitForTimeout(200); };
  const settingsButton = async (id: string) => {
    await nav('settings');
    await page.$eval(id, (el: any) => { el.closest('details').open = true; });
    await page.click(id); await page.waitForTimeout(300);
  };
  const toast = () => page.$eval('#toast span', (e: any) => e.textContent);
  const historyText = () => page.$eval('#historyList', (e: any) => e.textContent);
  const stored = (text: string) => page.evaluate(([key, t]: string[]) => localStorage.getItem(key)!.includes(t), [KEY, text]);

  await add('water'); await add('water');
  await page.reload(); await page.waitForTimeout(300);
  check('two tasks with the same text both survive a reload', (await texts()).join() === 'water,water', await texts());

  await page.evaluate(() => {
    const data = new DataTransfer(); data.setData('text/plain', '- Buy bread\n\u2022 Call mom\n3. [ ] לשלוח מייל\n\n');
    document.getElementById('taskInput')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(150);
  const pasted: string[] = await texts();
  check('a pasted list becomes separate clean tasks', pasted.length === 5 && ['Buy bread', 'Call mom', 'לשלוח מייל'].every((t) => pasted.includes(t)), pasted);
  await page.click('#toast .toast-act'); await page.waitForTimeout(150);
  check('one Undo removes the whole pasted list', (await texts()).length === 2, await texts());

  await page.click('#taskList [data-edit]'); await page.waitForTimeout(700);
  await page.click('#editDeleteBtn'); await page.waitForTimeout(200);
  check('delete takes the task off the list', (await texts()).length === 1);
  await settingsButton('#trashBtn');
  check('the deleted task is in Recently deleted', (await page.$$('#restoreList [data-restore]')).length === 1);
  await page.click('#restoreList [data-restore]'); await page.waitForTimeout(200);
  check('the list is empty after restoring', (await page.$$('#restoreList [data-restore]')).length === 0);
  await page.click('#restoreClose'); await nav('today');
  check('the restored task is back in today', (await texts()).join() === 'water,water', await texts());

  await nav('history');
  check('a day with only a note is visible in History', (await historyText()).includes('Only a note'));
  await page.$$eval('#historyList details', (els: any[]) => els.forEach((e) => { e.open = true; }));
  await page.locator('.day-card', { hasText: 'Past task' }).locator('.del-day').click(); await page.waitForTimeout(200);
  check('a deleted day leaves History', !(await historyText()).includes('Past task'));
  await page.click('#historyTrash'); await page.waitForTimeout(250);
  check('its tasks and note can all be restored', (await page.$$('#restoreList [data-restore]')).length === 3);
  await shot('trash');
  await page.click('#restoreClose');

  await settingsButton('#copiesBtn');
  check('a daily copy exists', (await page.$$('#restoreList [data-copy]')).length === 1);
  await shot('copies');
  await page.click('#restoreList [data-copy]'); await page.waitForTimeout(300);
  check('the daily copy brings back the deleted day', /3 items brought back/.test(await toast()), await toast());
  await nav('history');
  check('its tasks and note are in History again', (await historyText()).includes('Past task') && (await historyText()).includes('Past note'));
  await page.reload(); await page.waitForTimeout(300);
  check('and they survive a reload', await stored('Past task') && await stored('Past note'));

  await page.evaluate((key: string) => {
    const real = Storage.prototype.setItem; let refuse = true;
    Storage.prototype.setItem = function (k: string, v: string) {
      if (k === key && refuse) { refuse = false; throw new DOMException('full', 'QuotaExceededError'); }
      real.call(this, k, v);
    };
  }, KEY);
  await add('saved when full 45m');
  check('a full storage gives up the spare copies and still saves', await stored('saved when full'));

  for (let i = 0; i < 3; i++) { await page.click('#taskList .task:not(.done) .check'); await page.waitForTimeout(950); }
  check('finishing the day shows a flower per task', (await page.$$('#dayBouquet svg')).length === 3 && await page.isVisible('#dayCompleteCard'));
  const facts = await page.$eval('#dayFacts', (e: any) => e.textContent);
  check('and the day in numbers', /3 tasks done/.test(facts) && /45m/.test(facts), facts);
  await page.$eval('#dayCompleteCard', (e: any) => e.scrollIntoView({ block: 'center' }));
  await shot('complete');
  if (SHOTS) {
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'light';
      const rows = document.querySelectorAll('#doneList .task');
      rows[0].classList.add('unsaved'); rows[1].classList.add('saved');
      rows[0].scrollIntoView({ block: 'center' });
    });
    await page.waitForTimeout(900);
    await shot('marks');
  }
  check('no page errors', !errors.length, errors);
  await browser.close();
  console.log(failed ? failed + ' failed' : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
