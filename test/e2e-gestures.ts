export {};
const assert = require('assert');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || '/Users/avi.alima/.nvm/versions/node/v20.10.0/lib/node_modules/playwright');
const URL = process.env.APP_URL || 'http://127.0.0.1:8457/';

(async () => {
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error: Error) => errors.push(error.message));
    await page.goto(URL);
    await page.fill('#onboardName', 'Gestures');
    await page.click('#onboardStart');
    for (const text of ['Finish me', 'Postpone me', 'Leave me', 'Delete me']) {
      await page.fill('#taskInput', text);
      await page.press('#taskInput', 'Enter');
    }
    await page.waitForTimeout(300);
    const cdp = await context.newCDPSession(page);
    const open = () => page.$$eval('#taskList .task:not(.done) .task-text', (els: any[]) => els.map(el => el.textContent));
    const swipe = async (text: string, dx: number, dy = 0) => {
      const box = await page.locator('.task', { hasText: text }).locator('.task-text').boundingBox();
      const x = box.x + 130, y = box.y + box.height / 2;
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      for (let i = 1; i <= 6; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx * i / 6, y: y + dy * i / 6 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForTimeout(150);
    };

    await swipe('Leave me', 45);
    assert.equal((await open()).length, 4);
    console.log('PASS a short swipe springs back');
    await swipe('Finish me', 140);
    assert.ok(!(await open()).includes('Finish me'));
    assert.equal(await page.locator('.plant.bloom').count(), 1);
    console.log('PASS swiping right completes the task and its plant blooms');
    await swipe('Postpone me', -140);
    assert.deepEqual(await open(), ['Leave me', 'Delete me']);
    console.log('PASS swiping left moves the task to tomorrow');
    await page.click('.toast-act');
    assert.ok((await open()).includes('Postpone me'));
    console.log('PASS the move can be undone');

    // Another tab writes while an Undo is still on offer: only the deletion is reversed.
    await page.locator('.task', { hasText: 'Delete me' }).locator('[data-edit]').click();
    await page.click('#editDeleteBtn');
    assert.ok(!(await open()).includes('Delete me'));
    const other = await context.newPage();
    await other.goto(URL);
    await other.fill('#taskInput', 'From the other tab');
    await other.press('#taskInput', 'Enter');
    await page.waitForFunction(() => document.querySelector('#taskList')!.textContent!.includes('From the other tab'));
    await page.click('.toast-act');
    const after = await open();
    assert.ok(after.includes('Delete me') && after.includes('From the other tab'), JSON.stringify(after));
    await other.waitForFunction(() => document.querySelector('#taskList')!.textContent!.includes('Delete me'));
    console.log('PASS undo keeps changes that arrived from another tab, and both tabs agree');

    await page.evaluate(() => {
      const state = JSON.parse(localStorage.getItem('daily-fresh-state-v2')!);
      const key = (window as any).Logic.shiftKey((window as any).Logic.currentDayKey(new Date(), 0), -1);
      state.days[key] = { ...(window as any).Logic.newDay(), note: 'old note', tasks: [{ id: 'old', text: 'Old task', done: true, estimate: 0, order: 0, carriedFrom: null, created: '', doneAt: 1, ts: {} }] };
      localStorage.setItem('daily-fresh-state-v2', JSON.stringify(state));
    });
    await page.reload();
    await page.click('#navHistory');
    page.once('dialog', (dialog: any) => dialog.accept());
    const deleted = await page.locator('.day-card', { hasText: 'Old task' }).getAttribute('data-day');
    await page.locator('[data-del-day="' + deleted + '"]').click();
    assert.equal(await page.locator('[data-day="' + deleted + '"]').count(), 0);
    const left = await page.evaluate((key: string) => JSON.parse(localStorage.getItem('daily-fresh-state-v2')!).days[key], deleted);
    assert.equal(left.note, '');
    assert.equal(left.tombstones[0].id, 'old');
    console.log('PASS deleting a past day leaves tombstones for sync');

    for (const view of ['navHistory', 'navSettings', 'navToday']) {
      await page.click('#' + view);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), view + ' overflows');
    }
    assert.deepEqual(errors, []);
    console.log('PASS no page errors or sideways scrolling');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
