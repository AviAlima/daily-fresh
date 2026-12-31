export {};
const { chromium } = require('/Users/avi.alima/.nvm/versions/node/v20.10.0/lib/node_modules/playwright') as { chromium: any };

// Planning ahead, repeating tasks and search.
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
  await page.clock.install({ time: new Date(2026, 11, 28, 9) });
  await page.goto(URL);
  await page.evaluate((key: string) => {
    const L = (window as any).Logic;
    const T = (id: string, text: string, done: boolean) => ({ id, text, done, estimate: 0, order: 0, carriedFrom: null, created: 'x', doneAt: null, ts: { text: 1 } });
    localStorage.setItem(key, JSON.stringify({ settings: { resetHour: 0, theme: 'dark', sound: false, name: 'Avi' }, onboarded: true, days: {
      '2026-12-20': { ...L.newDay(), tasks: [T('p1', 'לשלם ארנונה', true), T('p2', 'Call <b>Dana</b>', true)], note: 'Gift idea: a cookbook' }
    } }));
  }, KEY);
  await page.reload(); await page.waitForTimeout(300);
  const list = (selector: string) => page.$$eval(selector, (els: any[]) => els.map((e) => e.textContent.trim()));
  const today = () => list('#todayView .task .task-text');
  const add = async (text: string) => { await page.fill('#taskInput', text); await page.press('#taskInput', 'Enter'); await page.waitForTimeout(150); };
  const shot = async (name: string) => { if (SHOTS) { await page.waitForTimeout(900); await page.screenshot({ path: SHOTS + '/' + name + '.png' }); } };
  const toast = () => page.$eval('#toast span', (e: any) => e.textContent);
  const visible = (id: string) => page.isVisible(id);
  const nextDay = async (date: Date) => { await page.clock.setFixedTime(date); await page.reload(); await page.waitForTimeout(400); };

  check('day choices stay out of the way until the field is used', !(await visible('#addDays')));
  await page.focus('#taskInput');
  check('they appear with the field', await visible('#addDays'));
  await page.click('[data-add-to="tomorrow"]');
  check('choosing a day keeps the field focused', await page.evaluate(() => document.activeElement!.id === 'taskInput'));
  await add('Dentist 1h 30m');
  check('a task for tomorrow stays off today', (await today()).length === 0, await today());
  check('the message names the day', /Tomorrow/.test(await toast()), await toast());
  check('it shows under Coming up, without repeating its length', (await list('#comingList .coming-task > span:first-child')).join() === 'Dentist', await list('#comingList'));
  await page.fill('#addDate', '2027-01-03'); await page.waitForTimeout(100);
  await add('Birthday'); await add('Cake');
  check('a picked day stays chosen for several tasks', (await list('#comingList .coming-task')).length === 3, await list('#comingList'));
  await shot('plan-add');

  await page.click('[data-add-to="daily"]'); await add('Gym 20m');
  check('an everyday task is on today with its mark', (await today()).join() === 'Gym' && (await page.$$('.repeat-mark')).length === 1, await today());
  const before = await page.$eval('#taskList .task', (e: any) => e.getBoundingClientRect().top);
  await page.$eval('#taskInput', (e: any) => e.blur()); await page.waitForTimeout(200);
  check('leaving the field does not move the list under a tap', Math.abs(before - await page.$eval('#taskList .task', (e: any) => e.getBoundingClientRect().top)) < 1);
  await page.waitForTimeout(1200);
  check('the day choices fold away once the hand rests', !(await visible('#addDays')));
  check('the field goes back to today by itself', (await page.getAttribute('[data-add-to="today"]', 'aria-pressed')) === 'true');

  await page.click('.coming-task >> text=Birthday'); await page.waitForTimeout(700);
  await page.click('#editPostponeBtn'); await shot('plan-move'); await page.click('#editToday'); await page.waitForTimeout(200);
  check('a planned task can be pulled into today', (await today()).includes('Birthday') && (await list('#comingList .coming-task')).length === 2, await today());
  await page.click('.coming-task >> text=Cake'); await page.waitForTimeout(700);
  await page.click('#editDeleteBtn'); await page.waitForTimeout(200);
  check('a planned task can be deleted', (await list('#comingList .coming-task')).length === 1);
  await page.click('#toast .toast-act'); await page.waitForTimeout(200);
  check('and brought back', (await list('#comingList .coming-task')).length === 2);
  await page.$eval('#comingCard', (e: any) => e.scrollIntoView({ block: 'center' })); await shot('plan-coming');

  await page.click('#dock [data-view="history"], .nav-btn[data-view="history"]'); await page.waitForTimeout(200);
  check('planned days are not listed as history', !(await page.textContent('#historyList')).includes('Cake'));
  const search = async (q: string) => { await page.fill('#searchInput', q); await page.waitForTimeout(80); return list('#searchResults .search-text'); };
  check('search finds Hebrew tasks', (await search('ארנונה')).length === 1);
  check('search finds notes', (await search('COOKBOOK')).length === 1);
  check('search finds planned tasks', (await search('cake')).length === 1);
  check('search shows text as text, never as markup', (await search('dana')).join() === 'Call <b>Dana</b>', await search('dana'));
  await search('a'); await shot('plan-search');
  check('no match is said plainly', (await search('zzz')).length === 0 && /No task or note/.test(await page.textContent('#searchResults')));
  await search('dana'); await page.click('.search-row'); await page.waitForTimeout(300);
  check('a result opens its day', await page.$eval('[data-day="2026-12-20"]', (e: any) => e.open) && !(await visible('#searchResults .search-row')));

  await nextDay(new Date(2026, 11, 29, 9));
  check('next day: the planned and the everyday task are waiting', (await today()).sort().join() === 'Dentist,Gym', await today());
  check('the open everyday task is not also offered from yesterday', !(await page.textContent('#carryList')).includes('Gym'), await page.textContent('#carryList'));
  await page.reload(); await page.waitForTimeout(300);
  check('reloading does not add it twice', (await today()).filter((t: string) => t === 'Gym').length === 1);
  const editGym = async () => { await page.locator('#taskList .task', { hasText: 'Gym' }).locator('[data-edit]').click(); await page.waitForTimeout(700); };
  await editGym(); await page.click('#editRepeatBtn'); await page.waitForTimeout(100); await shot('plan-repeat');
  await page.click('[data-dow="3"]'); await page.click('#editClose'); await page.waitForTimeout(200);
  await nextDay(new Date(2026, 11, 30, 9));
  check('a weekday switched off is skipped', !(await today()).includes('Gym'), await today());
  await nextDay(new Date(2026, 11, 31, 9));
  check('and it is back the day after', (await today()).includes('Gym'), await today());
  await editGym(); await page.click('#editPostponeBtn'); await page.click('[data-postpone="tomorrow"]'); await page.waitForTimeout(200);
  check('postponing it to a day it returns anyway makes no double', !(await today()).includes('Gym') && !(await page.textContent('#comingList')).includes('Gym'));
  await page.click('#toast .toast-act'); await page.waitForTimeout(200);
  await editGym(); await page.click('#editRepeatBtn'); await page.click('#editRepeatAll');
  check('stopping is clear', (await page.textContent('#editRepeatBtn')) === 'Repeat');
  await page.click('#editClose'); await page.waitForTimeout(200);
  await nextDay(new Date(2027, 0, 1, 9));
  check('a stopped task does not come back', !(await today()).includes('Gym'), await today());

  await page.focus('#taskInput'); await page.click('[data-add-to="daily"]');
  await page.evaluate(() => {
    const data = new DataTransfer(); data.setData('text/plain', 'Stretch\nJournal');
    document.getElementById('taskInput')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(150); await page.click('#toast .toast-act'); await page.waitForTimeout(150);
  await nextDay(new Date(2027, 0, 2, 9));
  check('undoing an everyday list also stops it coming back', !(await today()).includes('Stretch'), await today());

  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    for (const view of ['today', 'history']) {
      await page.click('.nav-btn[data-view="' + view + '"]'); await page.waitForTimeout(100);
      if (view === 'today') await page.focus('#taskInput');
      check('no sideways scroll at ' + width + ' in ' + view, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
  }
  check('no page errors', errors.length === 0, errors);
  await browser.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
