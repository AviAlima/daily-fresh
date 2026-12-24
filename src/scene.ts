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
    return '<g class="tone-' + (1 + (h >>> 4) % 4) + '">' + species[h % species.length]() + '</g>';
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

  let lastItems = '';
  function update(tasks: Item[]): void {
    if (!host) return;
    const signature = JSON.stringify(tasks.map(t => [t.id, t.text, t.done]));
    if (signature === lastItems) return;
    lastItems = signature;
    wake();
    // Task ids start with their creation time, so sorting keeps every plant in its spot.
    items = tasks.slice().sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, MAX_PLANTS);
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
        plants.set(item.id, el);
      }
      el.setAttribute('class', 'plant' + (item.done ? ' bloom' : ''));
    });
    host.classList.toggle('complete', tasks.length > 0 && tasks.every(t => t.done));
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

  function init(el: HTMLElement): void {
    host = el;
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
      '<div class="orb"><i></i></div><div class="cloud c1">' + cloud + '</div><div class="cloud c2">' + cloud + '</div>' +
      '<svg class="land" preserveAspectRatio="none"><path class="land-far"/><path class="land-mid"/><g class="garden"></g><path class="land-near"/></svg>' +
      '<div class="fireflies">' + drift('firefly', 7) + '</div><div class="petals">' + drift('drift-petal', 14) + '</div><span class="plant-label" dir="auto"></span>';
    svg = host.querySelector('.land') as SVGSVGElement;
    garden = host.querySelector('.garden') as SVGGElement;
    label = host.querySelector('.plant-label') as HTMLElement;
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

  window.Scene = { init, update, setTime, mini, flower };
})();
