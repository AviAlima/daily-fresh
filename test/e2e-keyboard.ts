export {};
// The on-screen keyboard, in both browser models: iOS covers the page (only the visual
// viewport shrinks), Android resizes the window. Nothing here reaches the cloud.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || '/Users/avi.alima/.nvm/versions/node/v20.10.0/lib/node_modules/playwright');
const URL = process.env.APP_URL || 'http://127.0.0.1:8457/';
let failed = 0;
function check(name: string, ok: boolean, extra?: unknown) {
  if (!ok) failed++;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok || extra === undefined ? '' : ' :: ' + JSON.stringify(extra)));
}

async function run(browser: any, model: 'ios' | 'android', size: { width: number; height: number }, keyboard: number) {
  const label = model + ' ' + size.width + ': ';
  const context = await browser.newContext({ viewport: size, hasTouch: true, isMobile: true, serviceWorkers: 'block' });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  const visible = size.height - keyboard;
  const setKeyboard = async (open: boolean) => {
    if (model === 'android') await page.setViewportSize({ width: size.width, height: open ? visible : size.height });
    else await page.evaluate((height: number) => {
      Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => height });
      window.visualViewport!.dispatchEvent(new Event('resize'));
    }, open ? visible : size.height);
    await page.waitForTimeout(700);
  };
  const box = (selector: string) => page.$eval(selector, (el: Element) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; });
  const inside = (r: { top: number; bottom: number }) => r.top >= 0 && r.bottom <= visible;

  await page.goto(URL);
  await page.focus('#onboardName');
  await setKeyboard(true);
  const welcome = [await box('#onboardName'), await box('#onboardStart')];
  check(label + 'the welcome name and button stay visible', welcome.every(inside), welcome);
  await page.fill('#onboardName', 'Avi');
  await page.press('#onboardName', 'Enter');
  check(label + 'Enter on the name starts the app', await page.locator('#onboardModal.hidden').count() === 1);
  await setKeyboard(false);

  await page.focus('#taskInput');
  await setKeyboard(true);
  check(label + 'the bottom bar leaves while typing', !(await page.isVisible('.dock')));
  const input = await box('#addRow');
  check(label + 'the task field moves to the top', input.top >= 0 && input.top < 30, input);
  for (let i = 0; i < 12; i++) { await page.fill('#taskInput', 'Task ' + i); await page.press('#taskInput', 'Enter'); }
  await page.waitForTimeout(700);
  const last = await box('#taskList .task:last-child');
  check(label + 'the newest task of a long list is visible', inside(last) && last.top > (await box('#addRow')).bottom, last);
  const pinned = await box('#addRow');
  check(label + 'the task field stays at the top', pinned.top >= 0 && pinned.top < 30, pinned);
  check(label + 'typing continues after adding', await page.evaluate(() => document.activeElement!.id) === 'taskInput');
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await setKeyboard(false);
  check(label + 'the bottom bar returns', await page.isVisible('.dock'));

  await page.focus('#noteInput');
  await setKeyboard(true);
  await page.type('#noteInput', 'line\n'.repeat(16) + 'end');
  await page.waitForTimeout(700);
  const note = await box('#noteInput');
  check(label + 'the last line of a long note is visible', note.bottom <= visible && note.bottom > visible / 2, note);
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await setKeyboard(false);

  await page.evaluate(() => (document.querySelector('[data-edit]') as HTMLElement).click());
  await page.focus('#editText');
  await setKeyboard(true);
  await page.fill('#editText', 'A long task text '.repeat(11));
  await page.waitForTimeout(500);
  const edit = [await box('#editText'), await box('#editSave')];
  check(label + 'a long edit and Save stay visible', edit.every(inside) && edit[0].bottom <= edit[1].top + 1, edit);
  check(label + 'no page errors', !errors.length, errors);
  await context.close();
}

(async () => {
  const browser = await chromium.launch();
  try {
    await Promise.all([
      run(browser, 'ios', { width: 390, height: 844 }, 336),
      run(browser, 'android', { width: 390, height: 844 }, 336),
      run(browser, 'ios', { width: 320, height: 568 }, 254),
      run(browser, 'android', { width: 360, height: 640 }, 270)
    ]);
  } finally { await browser.close(); }
  if (failed) process.exitCode = 1;
})().catch(error => { console.error(error); process.exitCode = 1; });
