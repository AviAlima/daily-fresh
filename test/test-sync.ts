import * as assert from 'assert';

(global as any).localStorage = {
  _d: {} as Record<string, string>,
  getItem(k: string) { return this._d[k] !== undefined ? this._d[k] : null; },
  setItem(k: string, v: string) { this._d[k] = String(v); },
  removeItem(k: string) { delete this._d[k]; }
};
(global as any).window = { addEventListener() {} };
(global as any).Logic = require('../../dist/logic.js');

const S = require('../../dist/sync.js') as SyncModule;

const T = (id: string, text: string, ts?: TsMap): TaskShape & { ts: TsMap } => ({
  id, text, done: false, estimate: 0, order: 0,
  carriedFrom: null, created: new Date().toISOString(), doneAt: null, ts: ts || {}
});

const day = (o: Partial<DayShape>): DayShape => ({
  tasks: [], tombstones: [], note: '', focus: null, reflection: '', fieldTs: {}, orderTs: 0,
  ...o
});

const st = (o: Partial<Omit<AppState, 'settings'>> & { settings?: Partial<SettingsShape> }): AppState => {
  const base: AppState = {
    settings: { resetHour: 0, theme: 'dark', sound: false, name: '' },
    days: {}, tomorrow: [], onboarded: true
  };
  return Object.assign(base, o, { settings: Object.assign(base.settings, o.settings || {}) });
};

const rm = (o: Partial<RemoteMeta>): RemoteMeta => ({
  owner: '', name: '', nameTs: 0, resetHour: 0, resetHourTs: 0, tomorrow: [], tomorrowTs: 0,
  ...o
});

let pass = 0;
function check(name: string, fn: () => void) {
  try { fn(); pass++; console.log('  ok ' + name); }
  catch (e) { console.log('  FAIL ' + name + ': ' + (e as Error).message); process.exitCode = 1; }
}

console.log('hash');
check('hash stable + deterministic', () => {
  assert.equal(S.hashCode('ABC234XYZ789'), S.hashCode('ABC234XYZ789'));
  assert.ok(S.hashCode('ABC234XYZ789').match(/^[a-z0-9-]+$/));
  assert.notEqual(S.hashCode('ABC234XYZ789'), S.hashCode('ABC234XYZ790'));
});

console.log('code');
check('12 chars from safe alphabet', () => {
  const c = S.genCode();
  assert.equal(c.length, 12);
  assert.ok(/^[A-Z2-9]+$/.test(c));
});

console.log('sync status');
const statusBase = {
  st: { code: 'ABC234', hash: 'owner', paired: true },
  ready: true,
  error: null,
  online: true,
  lastContact: 100000,
  dirty: false,
  pending: false,
  pushAt: 0,
  desync: false,
  now: 100000,
};
check('off when unpaired or not ready', () => {
  assert.equal(S.statusState({ ...statusBase, st: { code: 'ABC234', hash: 'o', paired: false } }), 'off');
  assert.equal(S.statusState({ ...statusBase, st: null }), 'off');
  assert.equal(S.statusState({ ...statusBase, ready: false }), 'off');
});
check('error wins over every live state', () => {
  assert.equal(S.statusState({ ...statusBase, error: 'boom', desync: true }), 'error');
  assert.equal(S.statusState({ ...statusBase, error: 'boom', dirty: true, pushAt: 500 }), 'error');
});
check('stale when no recent server contact', () => {
  assert.equal(S.statusState({ ...statusBase, lastContact: 10000, now: 100000 }), 'stale');
  assert.equal(S.statusState({ ...statusBase, online: false, lastContact: 10000, now: 100000 }), 'stale');
});
check('offline means stale regardless of contact (a device that cannot reach the server is never Live)', () => {
  assert.equal(S.statusState({ ...statusBase, online: false, lastContact: 100000, now: 100000 }), 'stale');
  assert.equal(S.statusState({ ...statusBase, online: false, lastContact: 95000, now: 100000 }), 'stale');
});
check('stale beats pending push without contact', () => {
  assert.equal(S.statusState({ ...statusBase, online: false, lastContact: 0, dirty: true, pushAt: 90000 }), 'stale');
});
check('desync flag wins over pending work', () => {
  assert.equal(S.statusState({ ...statusBase, desync: true, dirty: true, pushAt: 90000 }), 'desync');
});
check('long-unconfirmed push stays pending (waiting for confirmation is not desync)', () => {
  assert.equal(S.statusState({ ...statusBase, pushAt: 96000 }), 'pending');
});
check('desync only via the explicit flag (echo reconcile escalation)', () => {
  assert.equal(S.statusState({ ...statusBase, pushAt: 96000, desync: true }), 'desync');
});
check('active push remains pending before server confirmation', () => {
  assert.equal(S.statusState({ ...statusBase, pushAt: 99900 }), 'pending');
});
check('dirty or pending write shows pending', () => {
  assert.equal(S.statusState({ ...statusBase, dirty: true }), 'pending');
  assert.equal(S.statusState({ ...statusBase, pending: true }), 'pending');
});
check('fresh contact + no work = synced', () => {
  assert.equal(S.statusState(statusBase), 'synced');
});

console.log('mergeTask: done toggle newest wins');
check('remote newer done=true wins', () => {
  const local = T('a', 'x'); local.done = false; local.ts.done = 1000;
  const remote = T('a', 'x'); remote.done = true; remote.doneAt = 2000; remote.ts.done = 2000;
  const m = S.mergeTask(local, remote);
  assert.equal(m.task.done, true);
  assert.equal(m.task.doneAt, 2000);
  assert.ok(m.changed);
});
check('local newer done=false beats stale remote', () => {
  const local = T('a', 'x'); local.done = false; local.doneAt = null; local.ts.done = 3000;
  const remote = T('a', 'x'); remote.done = true; remote.doneAt = 1000; remote.ts.done = 1000;
  const m = S.mergeTask(local, remote);
  assert.equal(m.task.done, false);
  assert.equal(m.task.doneAt, null);
});
check('text edit newer wins independently of done', () => {
  const local = T('a', 'old'); local.ts.text = 5000; local.ts.done = 1000; local.done = true; local.doneAt = 900;
  const remote = T('a', 'old'); remote.ts.text = 1000; remote.ts.done = 900;
  const m = S.mergeTask(local, remote);
  assert.equal(m.task.text, 'old');
  assert.equal(m.task.done, true);
});

console.log('mergeDay: adds never lost, tombstones win');
check('remote task added to local day', () => {
  const local = day({ tasks: [T('l', 'local', { done: 1 })], fieldTs: {} });
  const remote = day({ tasks: [T('l', 'local', { done: 1 }), T('r', 'remote task', { done: 1 })], fieldTs: {} });
  const m = S.mergeDay(local, remote);
  assert.equal(m.day.tasks.length, 2);
  assert.ok(m.day.tasks.some(t => t.id === 'r'));
  assert.ok(m.changed);
});
check('dedupeDay drops same-origin carried copies, keeps first', () => {
  const days = st({ days: {
    '2026-08-13': day({ tasks: [T('a', 'origin task', { text: 1000 })] }),
    '2026-08-14': day({ tasks: [
      { ...T('c1', 'origin task', { text: 2000 }), carriedFrom: { day: '2026-08-13', id: 'a' } },
      { ...T('c2', 'origin task', { text: 2000 }), carriedFrom: { day: '2026-08-13', id: 'a' } },
      T('plain', 'standalone')
    ] })
  }}).days;
  const res = S.dedupeDay(days['2026-08-14'].tasks, days);
  assert.ok(res.dropped);
  assert.equal(res.tasks.length, 2);
  assert.equal(res.tasks[0].id, 'c1');
  assert.ok(res.tasks.some(t => t.id === 'plain'));
});
check('dedupeDay leaves single-task days untouched', () => {
  const days = st({ days: {
    '2026-08-13': day({ tasks: [T('a', 'origin task', { text: 1000 })] }),
    '2026-08-14': day({ tasks: [
      { ...T('c1', 'origin task', { text: 2000 }), carriedFrom: { day: '2026-08-13', id: 'a' } }
    ] })
  }}).days;
  const res = S.dedupeDay(days['2026-08-14'].tasks, days);
  assert.ok(!res.dropped);
  assert.equal(res.tasks.length, 1);
});
check('dedupeDay drops uncompleted same-text tasks even without carriedFrom', () => {
  const days = st({ days: {
    '2026-08-14': day({ tasks: [
      T('t1', 'Renew license'),
      T('t2', 'Renew license'),
      T('t3', 'Renew license')
    ] })
  }}).days;
  const res = S.dedupeDay(days['2026-08-14'].tasks, days);
  assert.ok(res.dropped);
  assert.equal(res.tasks.length, 1);
  assert.equal(res.tasks[0].id, 't1');
});
check('dedupeDay text match is case/whitespace insensitive', () => {
  const days = st({ days: {
    '2026-08-14': day({ tasks: [T('t1', '  Call Mom  '), T('t2', 'call mom')] })
  }}).days;
  const res = S.dedupeDay(days['2026-08-14'].tasks, days);
  assert.equal(res.tasks.length, 1);
});
check('dedupeDay keeps completed tasks regardless of duplicate text', () => {
  const days = st({ days: {
    '2026-08-14': day({ tasks: [
      Object.assign(T('t1', 'Buy milk'), { done: true, doneAt: 100 }),
      T('t2', 'Buy milk')
    ] })
  }}).days;
  const res = S.dedupeDay(days['2026-08-14'].tasks, days);
  assert.equal(res.tasks.length, 2);
});
check('dedupeDay does not dedupe distinct texts', () => {
  const days = st({ days: {
    '2026-08-14': day({ tasks: [T('t1', 'A'), T('t2', 'B'), T('t3', 'A done later?')] })
  }}).days;
  const res = S.dedupeDay(days['2026-08-14'].tasks, days);
  assert.equal(res.tasks.length, 3);
});
check('local task absent remotely is kept', () => {
  const local = day({ tasks: [T('l', 'local only', { done: 1 })], fieldTs: {} });
  const remote = day({ tasks: [T('r', 'remote', { done: 1 })], fieldTs: {} });
  const m = S.mergeDay(local, remote);
  assert.equal(m.day.tasks.length, 2);
});
check('tombstone newer than task ts removes it', () => {
  const local = day({ tombstones: [{ id: 'dead', deletedAt: 2000 }], fieldTs: {} });
  const remote = day({ tasks: [T('dead', 'deleted on other device', { done: 1500, text: 1500 })], fieldTs: {} });
  const m = S.mergeDay(local, remote);
  assert.equal(m.day.tasks.length, 0);
});
check('tombstone older than task update keeps task', () => {
  const local = day({ tasks: [T('alive', 'edited after delete', { done: 3000, text: 3000 })], tombstones: [{ id: 'alive', deletedAt: 2000 }], fieldTs: {} });
  const remote = day({ fieldTs: {} });
  const m = S.mergeDay(local, remote);
  assert.equal(m.day.tasks.length, 1);
});
check('tombstone union takes max deletedAt', () => {
  const a: Tombstone[] = [{ id: 'x', deletedAt: 100 }, { id: 'y', deletedAt: 100 }];
  const b: Tombstone[] = [{ id: 'x', deletedAt: 500 }];
  const m = S.mergeTombstones(a, b);
  assert.deepEqual(m, [{ id: 'x', deletedAt: 500 }, { id: 'y', deletedAt: 100 }]);
});
check('tombstone union preserves the chain link (cf)', () => {
  const a: Tombstone[] = [{ id: 'x', deletedAt: 100 }];
  const b: Tombstone[] = [{ id: 'x', deletedAt: 500, cf: { day: '2026-08-07', id: 'o' } }];
  const m = S.mergeTombstones(a, b);
  assert.deepEqual(m, [{ id: 'x', deletedAt: 500, cf: { day: '2026-08-07', id: 'o' } }]);
  const m2 = S.mergeTombstones(b, a);
  assert.deepEqual(m2, [{ id: 'x', deletedAt: 500, cf: { day: '2026-08-07', id: 'o' } }], 'older link-free tombstone must not drop the link');
});
check('carried task duplicate not merged twice', () => {
  const mk = (id: string) => Object.assign(T(id, 'task'), { carriedFrom: { day: '2026-08-06', id: 'orig' } });
  const local = day({ tasks: [mk('new1')], fieldTs: {} });
  const remote = day({ tasks: [mk('new2')], fieldTs: {} });
  const m = S.mergeDay(local, remote);
  assert.equal(m.day.tasks.length, 2);
  assert.equal(m.day.tasks.filter(t => t.carriedFrom && t.carriedFrom.id === 'orig').length, 2);
});

console.log('mergeDay: note/focus/reflection LWW');
check('newer remote note wins', () => {
  const local = day({ note: 'old', fieldTs: { note: 1000 } });
  const remote = day({ note: 'new', fieldTs: { note: 2000 } });
  const m = S.mergeDay(local, remote);
  assert.equal(m.day.note, 'new');
});

console.log('pushDay: unchanged fields keep remote ts, changed get now');
check('stamps now only on differences', () => {
  const now = 50000;
  const local = day({ tasks: [T('a', 'same text', {})] });
  local.tasks[0].done = true; local.tasks[0].doneAt = 123;
  const remote = day({ tasks: [T('a', 'same text', {})] });
  remote.tasks[0].done = false; remote.tasks[0].ts!.done = 1000; remote.tasks[0].ts!.text = 2000;
  const doc = S.pushDay(local, remote, now);
  assert.equal(doc.tasks[0].ts!.done, now);      // local changed done -> now
  assert.equal(doc.tasks[0].ts!.text, 2000);     // text unchanged -> keep remote ts
});
check('pushDay includes tombstones', () => {
  const local = day({ tombstones: [{ id: 'g', deletedAt: 999 }] });
  const remote = day({ tasks: [T('g', 'gone', {})] });
  const doc = S.pushDay(local, remote, Date.now());
  assert.equal(doc.tombstones.length, 1);
});
check('duplicate dropped by dedupe is tombstoned so the cloud cannot resurrect it', () => {
  const origin = T('orig', 'the task');
  const mkCopy = (id: string) => ({ ...T(id, 'the task'), carriedFrom: { day: '2026-08-08', id: 'orig' } });
  const remoteDay = day({ tasks: [origin, mkCopy('c1'), mkCopy('c2')] });
  const local = day({ tasks: [origin] });
  const merged = S.mergeDay(local, remoteDay);
  const dd = (global as any).Logic.dedupeDay(merged.day.tasks, {}, '');
  assert.ok(dd.dropped);
  assert.equal(dd.tasks.length, 1);
  const healed: DayShape = {
    ...day({ tasks: dd.tasks }),
    tombstones: dd.droppedIds.map((id: string) => ({ id, deletedAt: Date.now() }))
  };
  const doc = S.pushDay(healed, remoteDay, Date.now());
  assert.equal(doc.tasks.length, 1, 'pushed day must not contain the tombstoned duplicates');
  const again = S.mergeDay(healed, doc);
  assert.equal(again.day.tasks.length, 1, 'merged day stays single-copy across cycles');
});
check('pushDay: remote tombstone blocks stale copy but allows undo (newer ts)', () => {
  const local = day({
    tasks: [
      T('stale', 'old offline copy', { text: 1000 }),
      T('undone', 'restored by undo', { text: 5000 })
    ],
    tombstones: []
  });
  const remote = day({ tombstones: [{ id: 'stale', deletedAt: 2000 }, { id: 'undone', deletedAt: 2000 }] });
  const doc = S.pushDay(local, remote, Date.now());
  assert.equal(doc.tasks.length, 1, 'only the undo-resurrected task is pushed');
  assert.equal(doc.tasks[0].id, 'undone', 'task with ts newer than the tombstone goes through');
});

console.log('orderTs: reorder sync');
check('newer remote orderTs adopts remote order', () => {
  const mk = (tasks: TaskShape[], orderTs: number) => day({ tasks, orderTs });
  const local = mk([
    Object.assign(T('a', 'x', {}), { order: 0 }),
    Object.assign(T('b', 'y', {}), { order: 1 }),
    Object.assign(T('c', 'z', {}), { order: 2 })
  ], 1000);
  const remote = mk([
    Object.assign(T('c', 'z', {}), { order: 0 }),
    Object.assign(T('a', 'x', {}), { order: 1 }),
    Object.assign(T('b', 'y', {}), { order: 2 })
  ], 2000);
  const m = S.mergeDay(local, remote);
  assert.deepEqual(m.day.tasks.map(t => t.id), ['c', 'a', 'b']);
  assert.equal(m.day.orderTs, 2000);
  assert.equal(m.changed, true);
});
check('older remote orderTs is ignored', () => {
  const local = day({
    tasks: [Object.assign(T('a', 'x', {}), { order: 0 })],
    orderTs: 2000
  });
  const remote = day({
    tasks: [Object.assign(T('a', 'x', {}), { order: 1 })],
    orderTs: 1000
  });
  const m = S.mergeDay(local, remote);
  assert.equal(m.day.orderTs, 2000);
  assert.equal(m.changed, false);
});
check('pushDay: only reorderer stamps order ts', () => {
  const now = 9000;
  const local = day({
    tasks: [Object.assign(T('a', 'x', {}), { order: 1, ts: { order: 1000 } })],
    orderTs: 5000
  });
  const remote = day({
    orderTs: 3000,
    tasks: [Object.assign(T('a', 'x', {}), { order: 0, ts: { order: 3000 } })]
  });
  const doc = S.pushDay(local, remote, now);
  assert.equal(doc.tasks[0].ts!.order, now);
  assert.equal(doc.orderTs, 5000);
});
check('pushDay: non-reorderer preserves remote order ts', () => {
  const now = 9000;
  const local = day({
    tasks: [Object.assign(T('a', 'x', {}), { order: 1, ts: { order: 1000 } })],
    orderTs: 3000
  });
  const remote = day({
    orderTs: 5000,
    tasks: [Object.assign(T('a', 'x', {}), { order: 0, ts: { order: 5000 } })]
  });
  const doc = S.pushDay(local, remote, now);
  assert.equal(doc.tasks[0].ts!.order, 5000);
  assert.equal(doc.orderTs, 5000);
});

console.log('readLocalMeta: tomorrow LWW inference');
check('equal tomorrow keeps remote ts, differing stamps now', () => {
  (global as any).localStorage.setItem('daily-fresh-sync-v1', JSON.stringify({ code: 'ABC', hash: S.hashCode('ABC'), paired: true }));
  const state = st({ settings: { name: '' }, tomorrow: [{ id: 't1', text: 'plan' }], tomorrowTs: 0, nameTs: 0 });
  const remoteMeta = rm({ owner: S.hashCode('ABC'), name: '', nameTs: 1000, tomorrow: [{ id: 't1', text: 'plan' }], tomorrowTs: 1000 });
  const m1 = S.readLocalMeta(state, 5000, remoteMeta);
  assert.equal(m1.tomorrowTs, 1000);
  state.tomorrow![0].text = 'changed plan';
  const m2 = S.readLocalMeta(state, 5000);
  assert.equal(m2.tomorrowTs, 5000);
});

console.log('mergeMeta');
check('newer remote tomorrow replaces; newer remote name merges', () => {
  const state = st({ settings: { name: 'Avi' }, tomorrow: [{ id: 'l', text: 'local' }], tomorrowTs: 500, nameTs: 500 });
  const rmt = rm({ tomorrow: [{ id: 'r', text: 'remote' }], tomorrowTs: 900, name: 'Other', nameTs: 900 });
  const m = S.mergeMeta(state, rmt);
  assert.equal(m.tomorrow[0].id, 'r');
  assert.equal(state.settings.name, 'Other');
  assert.equal(state.nameTs, 900);
});
check('older remote name is ignored', () => {
  const state = st({ settings: { name: 'Avi' }, tomorrow: [], tomorrowTs: 0, nameTs: 500 });
  const rmt = rm({ tomorrow: [], tomorrowTs: 0, name: 'Stale', nameTs: 100 });
  S.mergeMeta(state, rmt);
  assert.equal(state.settings.name, 'Avi');
  assert.equal(state.nameTs, 500);
});

console.log('resetHour sync');
check('newer remote resetHour merges into settings', () => {
  const state = st({ settings: { resetHour: 0 }, tomorrow: [], tomorrowTs: 0, nameTs: 0, resetHourTs: 0 });
  const rmt = rm({ resetHour: 5, resetHourTs: 900 });
  S.mergeMeta(state, rmt);
  assert.equal(state.settings.resetHour, 5);
  assert.equal(state.resetHourTs, 900);
});
check('older remote resetHour is ignored', () => {
  const state = st({ settings: { resetHour: 0 }, tomorrow: [], tomorrowTs: 0, nameTs: 0, resetHourTs: 500 });
  const rmt = rm({ resetHour: 5, resetHourTs: 100 });
  S.mergeMeta(state, rmt);
  assert.equal(state.settings.resetHour, 0);
  assert.equal(state.resetHourTs, 500);
});
check('readLocalMeta stamps resetHour when it differs from remote', () => {
  (global as any).localStorage.setItem('daily-fresh-sync-v1', JSON.stringify({ code: 'ABC', hash: S.hashCode('ABC'), paired: true }));
  const state = st({ settings: { resetHour: 3 }, tomorrow: [], tomorrowTs: 0, nameTs: 0 });
  const remoteMeta = rm({ resetHour: 0, resetHourTs: 1000 });
  const m = S.readLocalMeta(state, 5000, remoteMeta);
  assert.equal(m.resetHour, 3);
  assert.equal(m.resetHourTs, 5000);
});
check('readLocalMeta keeps remote ts when equal', () => {
  (global as any).localStorage.setItem('daily-fresh-sync-v1', JSON.stringify({ code: 'ABC', hash: S.hashCode('ABC'), paired: true }));
  const state = st({ settings: { resetHour: 0 }, tomorrow: [], tomorrowTs: 0, nameTs: 0 });
  const remoteMeta = rm({ resetHour: 0, resetHourTs: 1000 });
  const m = S.readLocalMeta(state, 5000, remoteMeta);
  assert.equal(m.resetHourTs, 1000);
});

console.log('quarterKey');
check('maps day keys to YYYY-Qn buckets', () => {
  assert.equal(S.quarterKey('2026-08-10'), '2026-Q3');
  assert.equal(S.quarterKey('2026-01-01'), '2026-Q1');
  assert.equal(S.quarterKey('2026-03-31'), '2026-Q1');
  assert.equal(S.quarterKey('2026-04-01'), '2026-Q2');
  assert.equal(S.quarterKey('2025-12-31'), '2025-Q4');
});

console.log('isRecentDay');
check('recent window = 31 days including today', () => {
  const now = new Date(2026, 7, 10).getTime();
  assert.equal(S.isRecentDay('2026-08-10', now), true);
  assert.equal(S.isRecentDay('2026-07-11', now), true);
  assert.equal(S.isRecentDay('2026-07-10', now), false);
  assert.equal(S.isRecentDay('2026-08-11', now), true);
  assert.equal(S.isRecentDay('garbage', now), true);
});

console.log('buildOpen');
check('keeps only recent window days', () => {
  const now = new Date(2026, 7, 10).getTime();
  const state = st({
    days: {
      '2026-08-10': day({ note: 'today' }),
      '2026-07-01': day({ note: 'old' }),
      '2026-01-15': day({ note: 'ancient' })
    }
  });
  const open = S.buildOpen(state, now);
  assert.deepEqual(Object.keys(open), ['2026-08-10']);
});

console.log('planMigration');
check('recent to open, old to quarter archives', () => {
  const now = new Date(2026, 7, 10).getTime();
  const legacy = {
    '2026-08-10': day({ note: 'today' }),
    '2026-03-15': day({ note: 'q1' }),
    '2026-04-20': day({ note: 'q2' }),
    '2025-11-02': day({ note: 'old q4' })
  };
  const plan = S.planMigration(legacy, now);
  assert.deepEqual(Object.keys(plan.openDays), ['2026-08-10']);
  assert.deepEqual(Object.keys(plan.archives['2026-Q1']), ['2026-03-15']);
  assert.deepEqual(Object.keys(plan.archives['2026-Q2']), ['2026-04-20']);
  assert.deepEqual(Object.keys(plan.archives['2025-Q4']), ['2025-11-02']);
  assert.ok(Array.isArray(plan.archives['2026-Q1']['2026-03-15'].tombstones));
});

console.log('planSweep');
check('old changed day goes to its quarter; unchanged days skipped', () => {
  const now = new Date(2026, 7, 10).getTime();
  const local = day({ note: 'edited later', tasks: [T('a', 'task', { done: 1000 })], fieldTs: { note: 500 } });
  const plan1 = S.planSweep(st({ days: { '2026-01-15': local } }), {}, now);
  assert.deepEqual(Object.keys(plan1), ['2026-Q1']);
  assert.ok(plan1['2026-Q1']['2026-01-15']);
  const pushed = S.pushDay(local, null, now);
  const plan2 = S.planSweep(st({ days: { '2026-01-15': local } }), { '2026-Q1': { '2026-01-15': pushed } }, now);
  assert.deepEqual(plan2, {});
});
check('recent days are never swept', () => {
  const now = new Date(2026, 7, 10).getTime();
  const plan = S.planSweep(st({ days: { '2026-08-10': day({ note: 'x' }) } }), {}, now);
  assert.deepEqual(plan, {});
});

console.log('readLocalMeta: schema stamp');
check('meta always carries schema v3', () => {
  (global as any).localStorage.setItem('daily-fresh-sync-v1', JSON.stringify({ code: 'ABC', hash: S.hashCode('ABC'), paired: true }));
  const state = st({ settings: { name: '' }, tomorrow: [], tomorrowTs: 0, nameTs: 0 });
  const m = S.readLocalMeta(state, 5000);
  assert.equal(m.schema, 'v3');
});

console.log('buildPushBundle');
check('merges local over remote, keeps remote-only days, stamps only diffs', () => {
  const now = new Date(2026, 7, 10).getTime();
  const localDay = day({ tasks: [T('a', 'same', { text: 5000 })], fieldTs: { note: 3000 } });
  const remoteDay = { ...day({ tasks: [T('a', 'same', { text: 5000 })], fieldTs: { note: 1000 } }), note: 'x' };
  const remoteOnly = day({ tasks: [T('r', 'remote only', { done: 1000 })], fieldTs: {} });
  const bundle = S.buildPushBundle(
    st({ days: { '2026-08-08': localDay } }),
    { '2026-08-08': remoteDay, '2026-08-07': remoteOnly },
    now);
  assert.deepEqual(Object.keys(bundle).sort(), ['2026-08-07', '2026-08-08']);
  assert.equal(bundle['2026-08-08'].tasks[0].ts!.text, 5000);
  assert.equal(bundle['2026-08-07'].tasks[0].id, 'r');
});
check('buildPushBundle excludes days outside recent window', () => {
  const now = new Date(2026, 7, 10).getTime();
  const bundle = S.buildPushBundle(st({ days: { '2026-01-01': day({}) } }), { '2026-01-02': day({}) }, now);
  assert.deepEqual(bundle, {});
});

console.log('fingerprint');
check('canonical: same content different key order = same fingerprint', () => {
  const d1 = day({ tasks: [T('a', 'x', { done: 1, text: 2 })], fieldTs: { note: 5 } });
  const d2 = day({ tasks: [T('a', 'x', { done: 1, text: 2 })], fieldTs: { note: 5 } });
  const a = S.fingerprint({ '2026-08-08': d1 });
  const b = S.fingerprint({ '2026-08-08': d2 });
  assert.equal(a, b);
});
check('different content = different fingerprint', () => {
  const d1 = day({ tasks: [T('a', 'x', { done: 1 })], fieldTs: {} });
  const d2 = day({ tasks: [T('a', 'y', { done: 1 })], fieldTs: {} });
  assert.notEqual(S.fingerprint({ '2026-08-08': d1 }), S.fingerprint({ '2026-08-08': d2 }));
});

console.log('pushDay: orderTs tie convergence');
check('bumps orderTs when task arrays differ on a tie', () => {
  const now = 9000;
  const local = day({ tasks: [T('a', 'x', {}), T('b', 'y', {})], orderTs: 1000 });
  const remote = day({ tasks: [T('b', 'y', {}), T('a', 'x', {})], orderTs: 1000 });
  const doc = S.pushDay(local, remote, now);
  assert.equal(doc.orderTs, now);
});
check('keeps tie orderTs when arrays match', () => {
  const local = day({ tasks: [T('a', 'x', {}), T('b', 'y', {})], orderTs: 1000 });
  const remote = day({ tasks: [T('a', 'x', {}), T('b', 'y', {})], orderTs: 1000 });
  const doc = S.pushDay(local, remote, 9000);
  assert.equal(doc.orderTs, 1000);
});

check('a delayed server echo preserves a newer local edit and unrelated remote fields', () => {
  const previous = st({ days: { '2026-10-31': day({ tasks: [T('a', 'original', { text: 100, done: 100 })] }) } });
  const local: AppState = JSON.parse(JSON.stringify(previous));
  local.days['2026-10-31'].tasks[0].text = 'first edit';
  (global as any).Logic.stampLocalChanges(local, previous, 200);
  const first = S.pushDay(local.days['2026-10-31'], previous.days['2026-10-31'], 500);
  assert.equal(first.tasks[0].ts!.text, 200, 'sending must preserve the edit time');
  const saved: AppState = JSON.parse(JSON.stringify(local));
  local.days['2026-10-31'].tasks[0].text = 'second edit';
  (global as any).Logic.stampLocalChanges(local, saved, 200);
  first.tasks[0].done = true; first.tasks[0].ts!.done = 300;
  const merged = S.mergeDay(local.days['2026-10-31'], first).day;
  assert.equal(merged.tasks[0].text, 'second edit');
  assert.equal(merged.tasks[0].done, true, 'independent remote changes still merge');
  assert.equal(merged.tasks[0].ts!.text, 201, 'same-millisecond edits remain ordered');
});
check('offline note and settings timestamps survive a delayed upload', () => {
  const previous = st({ days: { '2026-10-31': day({ note: 'old' }) } });
  const local: AppState = JSON.parse(JSON.stringify(previous));
  local.days['2026-10-31'].note = 'offline note'; local.settings.name = 'new name';
  (global as any).Logic.stampLocalChanges(local, previous, 200);
  const pushed = S.pushDay(local.days['2026-10-31'], previous.days['2026-10-31'], 900);
  assert.equal(pushed.fieldTs.note, 200);
  assert.equal(S.readLocalMeta(local, 900, rm({})).nameTs, 200);
  const merged = S.mergeDay(local.days['2026-10-31'], day({ note: 'older echo', fieldTs: { note: 100 } }));
  assert.equal(merged.day.note, 'offline note');
});
for (const [label, key] of [['recent', S.dayKey(new Date(Date.now() - 2 * 86400000))], ['archived', '2025-02-03']]) {
  check('a deleted ' + label + ' day stays deleted on every device', () => {
    const Logic = (global as any).Logic;
    const now = Date.now();
    const full = () => day({ tasks: [T('a', 'A', { text: 5, done: 5 }), T('b', 'B', { text: 6 })], note: 'n', reflection: 'r', fieldTs: { note: 5, reflection: 5 } });
    const before = st({ days: { [key]: full() } });
    const state: AppState = JSON.parse(JSON.stringify(before));
    Logic.clearDay(state.days[key], now);
    Logic.stampLocalChanges(state, before, now);

    const pushed = label === 'recent'
      ? S.buildPushBundle(state, { [key]: full() }, now)[key]
      : S.planSweep(state, { '2025-Q1': { [key]: full() } }, now)['2025-Q1'][key];
    assert.equal(pushed.tasks.length, 0);
    assert.equal(pushed.note, '');

    // The old cloud copy does not bring it back here.
    assert.equal(S.mergeDay(state.days[key], full()).day.tasks.length, 0);
    // A device that was offline loses it, keeps a task only it had, and does not re-upload the rest.
    const other = full();
    other.tasks.push(T('c', 'Only on the phone', { text: 7 }));
    const merged = S.mergeDay(other, pushed).day;
    assert.deepEqual(merged.tasks.map((t: TaskShape) => t.id), ['c']);
    assert.equal(merged.note, '');
    assert.equal(merged.reflection, '');
    assert.deepEqual(S.pushDay(other, pushed, now + 1).tasks.map((t: TaskShape) => t.id), ['c']);
  });
}
console.log(pass + ' checks passed');
