export {};
/* The playful layer: it must react, clean up after itself, and never touch the tasks. */
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || '/Users/avi.alima/.nvm/versions/node/v20.10.0/lib/node_modules/playwright');

let pass = 0, fail = 0;
function check(name: string, ok: boolean, extra?: unknown) {
  if (ok) { pass++; console.log('  ok ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra === undefined ? '' : ' :: ' + JSON.stringify(extra))); }
}

(async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, serviceWorkers: 'block' });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(e.message));
  await page.goto(process.env.APP_URL || 'http://127.0.0.1:8457/');
  await page.fill('#onboardName', 'Fun');
  await page.click('#onboardStart');
  for (const text of ['One', 'Two', 'Three']) { await page.fill('#taskInput', text); await page.press('#taskInput', 'Enter'); }
  await page.evaluate(() => { (document.activeElement as HTMLElement).blur(); scrollTo(0, 0); });
  await page.waitForTimeout(1200);
  const done = () => page.$eval('#progressRow', (e: HTMLElement) => Number(e.style.getPropertyValue('--done')));
  const effects = () => page.locator('.petal-canvas, .flying-seed').count();
  const mood = () => page.$eval('#scene', (e: HTMLElement) => e.dataset.mood);
  const saved = () => page.evaluate(() => JSON.stringify(JSON.parse(localStorage.getItem('daily-fresh-state-v2')!).days));

  const before = await saved();
  await page.locator('.orb').click();
  check('the sun reacts to a poke', await page.locator('.orb.poked').count() === 1);
  const plucked = await page.evaluate(() => {
    const plants = Array.from(document.querySelectorAll<SVGGElement>('.plant'));
    const at = (p: Element) => { const r = p.getBoundingClientRect(); return { clientX: r.left + r.width / 2, clientY: r.bottom - 8 }; };
    const fire = (type: string, p: Element) => document.elementFromPoint(at(p).clientX, at(p).clientY)!.dispatchEvent(new PointerEvent(type, { bubbles: true, buttons: 1, ...at(p) }));
    plants.forEach((p, i) => fire(i ? 'pointermove' : 'pointerdown', p));
    return plants.filter(p => p.firstElementChild!.getAnimations().length > 1).length;
  });
  check('a finger along the garden plucks every plant', plucked === 3, plucked);
  check('playing with the scene changes no data', await saved() === before);

  await page.locator('#taskList [data-check]').first().click();
  check('finishing throws petals', await effects() > 0);
  check('progress and mood follow', Math.abs(await done() - 1 / 3) < .01 && await mood() === '1', [await done(), await mood()]);
  await page.waitForTimeout(1000);
  await page.locator('#taskList [data-check]').first().click();
  check('finishing again soon counts as a run', /^2 in a row/.test(await page.$eval('#toast span', (e: HTMLElement) => e.textContent)));
  await page.waitForTimeout(1000);
  await page.locator('#taskList [data-check]').first().click();
  await page.waitForTimeout(700);
  check('the last task delights the sun', await done() === 1 && await mood() === '2');
  await page.waitForFunction(() => !document.querySelector('.petal-canvas, .flying-seed'), null, { timeout: 8000 });
  check('the celebration cleans up after itself', await effects() === 0);
  await page.click('#toast .toast-act');
  check('undo takes progress back', Math.abs(await done() - 2 / 3) < .01, await done());

  const colour = () => page.$eval('meta[name="theme-color"]', (e: HTMLMetaElement) => e.content);
  const sky = await colour();
  check('the browser bar gets a plain colour', /^rgb\(\d+, \d+, \d+\)$/.test(sky), sky);
  await page.evaluate(() => { document.body.style.minHeight = '2400px'; scrollTo(0, 700); });
  await page.waitForFunction(() => document.documentElement.classList.contains('past-sky'));
  check('past the sky the top edge takes the page colour', await colour() !== sky);
  await page.evaluate(() => scrollTo(0, 0));
  await page.waitForFunction(() => !document.documentElement.classList.contains('past-sky'));
  check('and back again', await colour() === sky);

  for (const view of ['history', 'settings', 'today']) {
    await page.click('.nav-btn[data-view="' + view + '"]');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    check(view + ' slides in without sideways scroll', overflow <= 0, overflow);
  }
  await page.waitForTimeout(800);
  check('no page is left mid-slide', await page.locator('.view.enter').count() === 0);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.waitForFunction(() => document.documentElement.dataset.motion === 'off');
  await page.locator('#taskList [data-check]').first().click();
  check('no petals with motion off', await effects() === 0);
  check('no page errors', errors.length === 0, errors);
  await browser.close();
  console.log(fail ? 'E2E-FUN FAILED (' + fail + ')' : 'E2E-FUN PASSED (' + pass + ' checks)');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
