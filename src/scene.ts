/* The living landscape behind the greeting: the sky follows the clock, and every
   task is a plant — a sprout while open, a flower once completed. Purely visual;
   it reads tasks and never writes app state. */
(function () {
  'use strict';

  type Item = { id: string; text: string; done: boolean };
  type Phase = 'dawn' | 'day' | 'dusk' | 'night';

  const NS = 'http://www.w3.org/2000/svg';
  const MAX_PLANTS = 26;
  const GOLDEN = 0.61803398875;

  let host: HTMLElement | null = null;
  let svg: SVGSVGElement;
  let garden: SVGGElement;
  let label: HTMLElement;
  let labelTimer = 0;
  let width = 0;
  let height = 0;
  let items: Item[] = [];
  const plants = new Map<string, SVGGElement>();

  function hash(s: string): number {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
    h ^= h >>> 15;
    return h >>> 0;
  }

  /* ---------- Drawing. Every plant stands on (0,0) and grows towards -y. ---------- */

  function around(n: number, draw: (angle: number) => string): string {
    let out = '';
    for (let i = 0; i < n; i++) out += draw((360 / n) * i);
    return out;
  }

  const leaf = (y: number, side: number, size = 1) =>
    '<path class="leaf" transform="translate(0 ' + y + ') scale(' + side * size + ' ' + size + ')" d="M0 0C3 -9 12 -12 18 -11C16 -3 8 2 0 0Z"/>';
  const stem = (d: string) => '<path class="stem" d="' + d + '"/>';

  const species: Array<() => string> = [
    // Daisy
    () => stem('M0 0C-4 -20 3 -36 0 -56') + leaf(-14, 1) + leaf(-24, -1, .8) +
      around(9, a => '<ellipse class="petal" cx="0" cy="-10" rx="4.2" ry="8.4" transform="translate(0 -60) rotate(' + a + ')"/>') +
      '<circle class="heart" cx="0" cy="-60" r="5.2"/>',
    // Tulip
    () => stem('M0 0C3 -16 -2 -32 0 -48') + leaf(-4, 1, 1.35) + leaf(-6, -1, 1.2) +
      '<path class="petal" d="M-11 -66C-13 -50 -7 -44 0 -44C7 -44 13 -50 11 -66L5 -58L0 -70L-5 -58Z"/>' +
      '<path class="petal-shade" d="M0 -70C-6 -60 -6 -50 0 -44C6 -50 6 -60 0 -70Z"/>',
    // Poppy
    () => stem('M0 0C5 -18 -5 -34 1 -54') + leaf(-10, -1) + leaf(-20, 1, .75) +
      '<circle class="petal" cx="-7" cy="-60" r="9"/><circle class="petal" cx="8" cy="-60" r="9"/>' +
      '<circle class="petal" cx="0" cy="-67" r="9.5"/><circle class="petal-shade" cx="0" cy="-55" r="8"/><circle class="heart" cx="0" cy="-60" r="4"/>',
    // Bellflower
    () => stem('M0 0C-2 -26 -2 -58 14 -62') + stem('M-1 -34C-4 -44 -10 -48 -14 -46') + leaf(-12, 1) +
      ['14 -61', '-14 -45', '3 -54'].map(p => '<path class="petal" transform="translate(' + p + ')" d="M0 0C-6 2 -5 10 -8 14L-3 12.5L0 16L3 12.5L8 14C5 10 6 2 0 0Z"/>').join(''),
    // Lavender
    () => stem('M0 0C2 -20 -2 -40 0 -72') + leaf(-6, 1, 1.1) + leaf(-9, -1, 1.1) +
      [0, 1, 2, 3, 4, 5].map(i => '<ellipse class="petal" cx="-4.6" cy="' + (-38 - i * 6) + '" rx="' + (5.4 - i * .5) + '" ry="3.4" transform="rotate(24 -4.6 ' + (-38 - i * 6) + ')"/>' +
        '<ellipse class="petal-shade" cx="4.6" cy="' + (-41 - i * 6) + '" rx="' + (5.4 - i * .5) + '" ry="3.4" transform="rotate(-24 4.6 ' + (-41 - i * 6) + ')"/>').join('') +
      '<circle class="petal" cx="0" cy="-74" r="3"/>',
    // Cosmos
    () => stem('M0 0C4 -14 -4 -30 0 -46') + leaf(-8, -1, .9) + leaf(-18, 1, .9) +
      around(5, a => '<path class="petal" transform="translate(0 -52) rotate(' + a + ')" d="M0 0C-9 -5 -8 -15 -4 -17L0 -14.5L4 -17C8 -15 9 -5 0 0Z"/>') +
      '<circle class="heart" cx="0" cy="-52" r="4"/>'
  ];

  function flower(seed: string): string {
    const h = hash(seed);
    return '<g class="tone-' + tone(seed) + '">' + species[h % species.length]() + '</g>';
  }

  const sprout = () => stem('M0 0C-1 -5 1 -9 0 -13') + leaf(-12, 1, .62) + leaf(-12, -1, .62);

  /** A small standalone flower for charts and lists. ratio 0 = bare soil, 1 = full bloom. */
  function mini(seed: string, ratio: number): string {
    const inner = ratio <= 0
      ? '<ellipse class="soil" cx="0" cy="-2" rx="7" ry="2.5"/>'
      : ratio < 1
        ? '<g transform="scale(' + (1 + ratio * 1.1).toFixed(2) + ')">' + sprout() + '</g>'
        : flower(seed);
    return '<svg class="mini-plant" viewBox="-24 -84 48 86" aria-hidden="true">' + inner + '</svg>';
  }

  /* ---------- Sky ---------- */

  function phaseOf(d: Date): Phase {
    const h = d.getHours();
    if (h < 5 || h >= 20) return 'night';
    if (h < 8) return 'dawn';
    return h < 17 ? 'day' : 'dusk';
  }

  function setTime(now: Date): void {
    const phase = phaseOf(now);
    const root = document.documentElement;
    if (root.dataset.phase !== phase) root.dataset.phase = phase;
    if (!host) return;
    const h = now.getHours() + now.getMinutes() / 60;
    // The sun crosses between 5 and 20, the moon through the remaining hours.
    const f = phase === 'night' ? ((h + 4) % 24) / 9 : (h - 5) / 15;
    host.style.setProperty('--orb-x', (76 + f * 12).toFixed(1) + '%');
    host.style.setProperty('--orb-lift', Math.sin(Math.PI * Math.min(1, Math.max(0, f))).toFixed(3));
  }

  /* ---------- Land ---------- */

  function ridge(x: number): number {
    const t = x / Math.max(width, 1);
    return height - 30 - 12 * Math.sin(t * 5 + .5) - 5 * Math.sin(t * 11);
  }

  function hill(y: (t: number) => number): string {
    let d = 'M0 ' + (height + 2);
    for (let i = 0; i <= 48; i++) d += 'L' + ((width * i) / 48).toFixed(1) + ' ' + y(i / 48).toFixed(1);
    return d + 'L' + width + ' ' + (height + 2) + 'Z';
  }

  function layout(): void {
    if (!host) return;
    width = host.clientWidth;
    height = host.clientHeight;
    if (!width || !height) return;
    svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
    const set = (cls: string, d: string) => svg.querySelector('.' + cls)!.setAttribute('d', d);
    set('land-far', hill(t => height - 84 - 26 * Math.sin(t * 4.2 + 2.4) - 9 * Math.sin(t * 9)));
    set('land-mid', hill(t => height - 56 - 20 * Math.sin(t * 5.4 + 4.4) - 6 * Math.sin(t * 13)));
    set('land-near', hill(t => ridge(t * width)));
    place();
    trackEdge();
  }

  function place(): void {
    items.forEach((item, i) => {
      const el = plants.get(item.id);
      if (!el || !width) return;
      // A golden-ratio walk spreads any number of plants evenly without moving earlier ones.
      const margin = Math.max(26, (width - 860) / 2);
      const x = margin + ((.18 + i * GOLDEN) % 1) * (width - margin * 2);
      const scale = .82 + (hash(item.id) >>> 9) % 34 / 100;
      el.setAttribute('transform', 'translate(' + x.toFixed(1) + ' ' + (ridge(x) + 3).toFixed(1) + ') scale(' + scale + ')');
    });
  }

  // Motion redraws the scene every frame, so it plays for a while after each
  // change, touch or return to the app, and then rests.
  let restTimer = 0;
  function wake(): void {
    if (!host) return;
    host.classList.remove('resting');
    clearTimeout(restTimer);
    restTimer = setTimeout(() => host!.classList.add('resting'), 12000);
  }

  /** Every task has one colour: the petals of its flower. */
  const tone = (id: string) => 1 + (hash(id) >>> 4) % 4;

  let lastItems = '';
  function update(tasks: Item[]): void {
    if (!host) return;
    const signature = JSON.stringify(tasks.map(t => [t.id, t.text, t.done]));
    if (signature === lastItems) return;
    lastItems = signature;
    wake();
    // Task ids start with their creation time, so sorting keeps every plant in its spot.
    items = tasks.slice().sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, MAX_PLANTS);
    const first = plants.size === 0;
    const keep = new Set(items.map(t => t.id));
    plants.forEach((el, id) => { if (!keep.has(id)) { el.remove(); plants.delete(id); } });
    items.forEach(item => {
      let el = plants.get(item.id);
      if (!el) {
        el = document.createElementNS(NS, 'g');
        el.dataset.plant = item.id;
        el.innerHTML = '<g class="sway" style="animation-delay:-' + (hash(item.id) % 50) / 10 + 's"><g class="sprout">' + sprout() +
          '</g><g class="flower">' + flower(item.id) + '</g></g><rect class="hit" x="-20" y="-78" width="40" height="80"/>';
        garden.appendChild(el);
        // A new task pops out of the ground.
        if (!first && moving()) el.firstElementChild!.animate(
          [{ transform: 'scale(0)' }, { transform: 'scale(1.25, 1.5)', offset: .5 }, { transform: 'scale(1.1, .85)', offset: .75 }, { transform: 'scale(1)' }],
          { duration: 620, easing: 'ease-out' });
        plants.set(item.id, el);
      }
      el.setAttribute('class', 'plant' + (item.done ? ' bloom' : ''));
    });
    const done = tasks.filter(t => t.done).length;
    host.classList.toggle('complete', done > 0 && done === tasks.length);
    // The sun's mood follows the day: content, happy, delighted.
    host.dataset.mood = !done ? '0' : done === tasks.length ? '2' : '1';
    place();
  }

  function showLabel(el: SVGGElement): void {
    const item = items.find(t => t.id === el.dataset.plant);
    if (!item || !host) return;
    const box = el.getBoundingClientRect();
    const frame = host.getBoundingClientRect();
    label.textContent = item.text;
    label.style.left = Math.min(frame.width - 100, Math.max(100, box.left + box.width / 2 - frame.left)) + 'px';
    label.style.bottom = frame.bottom - ridge(0) + (item.done ? 66 : 14) - (frame.bottom - height) + 'px';
    label.classList.add('show');
    clearTimeout(labelTimer);
    labelTimer = setTimeout(() => label.classList.remove('show'), 2200);
  }

  /* ---------- Play ---------- */

  const moving = () => document.documentElement.dataset.motion !== 'off';
  let onPlay: (kind: 'plant' | 'orb', position: number) => void = () => {};

  // The garden is an instrument: running a finger along it plucks every plant it passes.
  let plucked: Element | null = null;
  function strum(e: PointerEvent): void {
    if (e.type === 'pointermove' && !e.buttons) return;
    const plant = document.elementFromPoint(e.clientX, e.clientY)?.closest<SVGGElement>('.plant') || null;
    if (plant === plucked) return;
    plucked = plant;
    if (!plant) return;
    wake();
    onPlay('plant', Math.min(1, Math.max(0, e.clientX / Math.max(width, 1))));
    if (moving()) plant.firstElementChild!.animate(
      [0, 17, -13, 8, -4, 0].map(a => ({ transform: 'rotate(' + a + 'deg)' })), { duration: 800, easing: 'ease-out' });
  }

  let pokeTimer = 0;
  function poke(orb: HTMLElement): void {
    wake();
    onPlay('orb', 0);
    orb.classList.add('poked');
    clearTimeout(pokeTimer);
    pokeTimer = setTimeout(() => orb.classList.remove('poked'), 1600);
    if (moving()) orb.firstElementChild!.animate(
      [{ transform: 'none' }, { transform: 'scale(1.22, .8)' }, { transform: 'scale(.88, 1.16) rotate(-8deg)' }, { transform: 'scale(1.08, .94) rotate(6deg)' }, { transform: 'none' }],
      { duration: 700, easing: 'ease-out' });
  }

  function look(orb: HTMLElement, e: PointerEvent): void {
    if (!host!.classList.contains('awake')) return;
    const box = orb.getBoundingClientRect();
    if (!box.width) return;
    const dx = e.clientX - box.left - box.width / 2;
    const dy = e.clientY - box.top - box.height / 2;
    const far = Math.max(1, Math.hypot(dx, dy));
    const reach = Math.min(1, far / 60) * 4.5;
    orb.style.setProperty('--look-x', (dx / far * reach).toFixed(1) + 'px');
    orb.style.setProperty('--look-y', (dy / far * reach).toFixed(1) + 'px');
  }

  type Bit = { x: number; y: number; vx: number; vy: number; spin: number; turn: number; size: number; color: string; age: number; life: number };
  let canvas: HTMLCanvasElement | null = null;
  let bits: Bit[] = [];
  let lastFrame = 0;

  /** Throws petals from a point on the screen. aim: degrees, -90 is up; spread: how wide the throw is. */
  function burst(x: number, y: number, count: number, power: number, aim = -90, spread = 360): void {
    if (!moving()) return;
    const style = getComputedStyle(document.documentElement);
    const colors = ['--p1', '--p2', '--p3', '--p4', '--accent'].map(name => style.getPropertyValue(name).trim());
    for (let i = 0; i < count && bits.length < 260; i++) {
      const angle = (aim + (Math.random() - .5) * spread) * Math.PI / 180;
      const speed = power * (.35 + Math.random() * .65);
      bits.push({
        x, y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed - power * .25,
        spin: Math.random() * 6.3, turn: (Math.random() - .5) * 12, size: 5 + Math.random() * 6,
        color: colors[i % colors.length], age: 0, life: 1 + Math.random() * .9
      });
    }
    if (canvas) return;
    canvas = document.createElement('canvas');
    canvas.className = 'petal-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = window.innerWidth * ratio;
    canvas.height = window.innerHeight * ratio;
    document.body.appendChild(canvas);
    canvas.getContext('2d')!.scale(ratio, ratio);
    lastFrame = performance.now();
    requestAnimationFrame(drawBits);
  }

  function drawBits(now: number): void {
    if (!canvas) return;
    const step = Math.min(.04, (now - lastFrame) / 1000);
    lastFrame = now;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    bits = bits.filter(bit => (bit.age += step) < bit.life && bit.y < window.innerHeight + 30);
    if (!bits.length || !moving()) {
      bits = [];
      canvas.remove();
      canvas = null;
      return;
    }
    const drag = Math.pow(.18, step);
    bits.forEach(bit => {
      bit.vx *= drag;
      bit.vy = bit.vy * drag + 620 * step;
      bit.x += bit.vx * step;
      bit.y += bit.vy * step;
      bit.spin += bit.turn * step;
      ctx.save();
      ctx.translate(bit.x, bit.y);
      ctx.rotate(bit.spin);
      // Turning over in the air: the petal narrows and widens again.
      ctx.scale(.45 + .55 * Math.abs(Math.cos(bit.spin * 1.7)), 1);
      ctx.globalAlpha = Math.min(1, (bit.life - bit.age) * 3);
      ctx.fillStyle = bit.color;
      ctx.beginPath();
      ctx.moveTo(0, -bit.size);
      ctx.quadraticCurveTo(bit.size, -bit.size * .2, 0, bit.size);
      ctx.quadraticCurveTo(-bit.size, -bit.size * .2, 0, -bit.size);
      ctx.fill();
      ctx.restore();
    });
    requestAnimationFrame(drawBits);
  }

  /** A finished task: petals burst from its check, and a seed flies to its plant, which opens as it lands. */
  function celebrate(id: string, x: number, y: number, dayDone: boolean): void {
    if (!host || !moving()) return;
    burst(x, y, 20, 420);
    const plant = plants.get(id);
    const box = plant && host.classList.contains('awake') ? plant.getBoundingClientRect() : null;
    if (box && box.width && box.bottom > 30) {
      const seed = document.createElement('i');
      seed.className = 'flying-seed tone-' + tone(id);
      seed.style.left = x + 'px';
      seed.style.top = y + 'px';
      document.body.appendChild(seed);
      const dx = box.left + box.width / 2 - x;
      const dy = box.bottom - 40 - y;
      const flight = seed.animate([
        { transform: 'translate(0, 0) scale(.5)', easing: 'cubic-bezier(.2,.7,.4,1)' },
        { transform: 'translate(' + dx * .55 + 'px, ' + (Math.min(dy, 0) - 46) + 'px) scale(1.5) rotate(260deg)', offset: .6, easing: 'cubic-bezier(.6,0,.9,.6)' },
        { transform: 'translate(' + dx + 'px, ' + dy + 'px) scale(.7) rotate(420deg)' }
      ], { duration: 560 });
      flight.onfinish = () => { seed.remove(); burst(x + dx, y + dy, 10, 240); };
      flight.oncancel = () => seed.remove();
    }
    if (!dayDone) return;
    const w = window.innerWidth, h = window.innerHeight;
    [500, 850, 1200].forEach((delay, i) => setTimeout(() => {
      burst(-6, h * (.62 - i * .1), 34, 1150, -58, 46);
      burst(w + 6, h * (.62 - i * .1), 34, 1150, -122, 46);
    }, delay));
  }

  // The strip behind the clock repeats the exact piece of sky it covers, so text never shows through it.
  // The browser's own bar matches it. It only understands plain rgb, while the sky is a mixed colour.
  function paintEdge(): void {
    const meta = document.querySelector('meta[name="theme-color"]');
    const edge = document.getElementById('edge');
    const ctx = document.createElement('canvas').getContext('2d');
    if (!meta || !edge || !ctx) return;
    ctx.fillStyle = getComputedStyle(edge).backgroundColor;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    meta.setAttribute('content', 'rgb(' + r + ', ' + g + ', ' + b + ')');
  }

  function trackEdge(): void {
    const y = Math.max(0, window.scrollY);
    const past = y > height - 80;
    const root = document.documentElement;
    if (past !== root.classList.contains('past-sky')) { root.classList.toggle('past-sky', past); paintEdge(); }
    if (!past) document.getElementById('edge')?.style.setProperty('--scrolled', -y + 'px');
  }

  const face = '<svg class="face" viewBox="-60 -60 120 120">' +
    '<g class="rays">' + around(12, a => '<path d="M-6.5 -41Q0 -58 6.5 -41Z" transform="rotate(' + a + ')"/>') + '</g>' +
    '<circle class="disc" r="36"/><g class="craters"><circle cx="-19" cy="-20" r="6"/><circle cx="22" cy="-14" r="4"/><circle cx="14" cy="25" r="5"/></g>' +
    '<g class="features"><circle class="cheek" cx="-21" cy="8" r="6"/><circle class="cheek" cx="21" cy="8" r="6"/>' +
    '<g class="eyes"><ellipse cx="-12" cy="-4" rx="4" ry="5.4"/><ellipse cx="12" cy="-4" rx="4" ry="5.4"/><circle class="glint" cx="-10.6" cy="-6.2" r="1.5"/><circle class="glint" cx="13.4" cy="-6.2" r="1.5"/></g>' +
    '<path class="lids" d="M-18 -4Q-12 2 -6 -4M6 -4Q12 2 18 -4"/>' +
    '<path class="mouth m0" d="M-7 9Q0 15 7 9"/><path class="mouth m1" d="M-11 8Q0 21 11 8"/>' +
    '<g class="mouth-open"><path d="M-13 7Q0 10 13 7Q11 25 0 25Q-11 25 -13 7Z"/><path class="tongue" d="M-7 21Q0 14 7 21Q4 25 0 25Q-4 25 -7 21Z"/></g></g></svg>' +
    '<span class="zzz"><b>z</b><b>z</b><b>z</b></span>';
  const butterfly = (n: number) => '<i class="butterfly b' + n + '"><svg viewBox="-16 -14 32 28"><g class="wing"><path d="M0 0C-4 -13 -16 -13 -14 -4C-13 1 -6 2 0 0C-8 2 -12 11 -6 11C-2 11 0 5 0 0Z"/></g>' +
    '<g class="wing right"><path d="M0 0C4 -13 16 -13 14 -4C13 1 6 2 0 0C8 2 12 11 6 11C2 11 0 5 0 0Z"/></g><path class="body" d="M0 -6V7"/></svg></i>';

  function init(el: HTMLElement, play?: typeof onPlay): void {
    host = el;
    if (play) onPlay = play;
    const star = (i: number) => {
      const h = hash('star' + i);
      return '<i class="star" style="left:' + (h % 1000) / 10 + '%;top:' + (h >>> 10) % 62 + '%;--d:' + (h >>> 5) % 50 / 10 + 's;--s:' + (1 + (h >>> 16) % 3) + 'px"></i>';
    };
    const drift = (cls: string, n: number) => Array.from({ length: n }, (_, i) => {
      const h = hash(cls + i);
      return '<i class="' + cls + ' tone-' + (1 + i % 4) + '" style="left:' + (4 + (h % 92)) + '%;--d:' + (h >>> 8) % 70 / 10 + 's;--x:' + ((h >>> 12) % 90 - 45) + 'px"></i>';
    }).join('');
    const cloud = '<svg viewBox="0 0 120 40"><path d="M14 38a13 13 0 0 1 3-25 20 20 0 0 1 36-5 15 15 0 0 1 25 6 12 12 0 0 1 21 5 10 10 0 0 1 5 19z"/></svg>';
    host.innerHTML = '<div class="stars">' + Array.from({ length: 34 }, (_, i) => star(i)).join('') + '</div>' +
      '<div class="orb"><div class="orb-body">' + face + '</div></div><div class="cloud c1">' + cloud + '</div><div class="cloud c2">' + cloud + '</div>' +
      '<svg class="land" preserveAspectRatio="none"><path class="land-far"/><path class="land-mid"/><g class="garden"></g><path class="land-near"/></svg>' +
      butterfly(1) + butterfly(2) + '<div class="fireflies">' + drift('firefly', 7) + '</div><div class="petals">' + drift('drift-petal', 14) + '</div><span class="plant-label" dir="auto"></span>';
    svg = host.querySelector('.land') as SVGSVGElement;
    garden = host.querySelector('.garden') as SVGGElement;
    label = host.querySelector('.plant-label') as HTMLElement;
    const orb = host.querySelector('.orb') as HTMLElement;
    orb.addEventListener('click', () => poke(orb));
    window.addEventListener('pointerdown', e => look(orb, e), { passive: true });
    window.addEventListener('pointermove', e => { if (e.pointerType === 'mouse') look(orb, e); }, { passive: true });
    host.addEventListener('pointerdown', e => { plucked = null; strum(e); });
    host.addEventListener('pointermove', strum);
    window.addEventListener('scroll', trackEdge, { passive: true });
    garden.addEventListener('click', e => {
      const plant = (e.target as Element).closest<SVGGElement>('.plant');
      if (plant) showLabel(plant);
    });
    new ResizeObserver(layout).observe(host);
    // Nothing moves while the scene is scrolled away.
    new IntersectionObserver(entries => {
      const awake = entries[entries.length - 1].intersectionRatio > .3;
      if (awake && !host!.classList.contains('awake')) wake();
      host!.classList.toggle('awake', awake);
    }, { threshold: [0, .3, .35] }).observe(host);
    host.addEventListener('pointerdown', wake);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) wake(); });
    layout();
    setTime(new Date());
  }

  window.Scene = { init, update, setTime, mini, flower, tone, celebrate, paintEdge };
})();
