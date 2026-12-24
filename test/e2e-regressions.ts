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
    check('no page errors', !errors.length, errors);
  } finally { await browser.close(); }
  if (failed) process.exitCode = 1;
})().catch(error => { console.error(error); process.exitCode = 1; });
