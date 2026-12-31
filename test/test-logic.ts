import * as assert from 'assert';

(global as any).Logic = require('../../dist/logic.js');

const L = (global as any).Logic as any;

const T = (id: string, text: string, extra?: Partial<TaskShape>): TaskShape => ({
  id, text, done: false, estimate: 0, order: 0,
  carriedFrom: null, created: '2026-08-01T10:00:00.000Z', doneAt: null, ts: null,
  ...extra
});

const day = (o: Partial<DayShape>): DayShape => ({
  tasks: [], note: '', focus: null, reflection: '', tombstones: [], fieldTs: {}, orderTs: 0,
  ...o
});

let pass = 0;
function check(name: string, fn: () => void) {
  try { fn(); pass++; console.log('  ok ' + name); }
  catch (e) { console.log('  FAIL ' + name + ': ' + (e as Error).message); process.exitCode = 1; }
}

console.log('day keys');
check('currentDayKey before resetHour belongs to yesterday', () => {
  const now = new Date(2026, 7, 10, 4); // Aug 10, 04:00
  assert.equal(L.currentDayKey(now, 5), '2026-08-09');
  assert.equal(L.currentDayKey(now, 3), '2026-08-10');
});
check('shiftKey crosses month/year boundaries', () => {
  assert.equal(L.shiftKey('2026-08-01', -1), '2026-07-31');
  assert.equal(L.shiftKey('2026-01-01', -1), '2025-12-31');
  assert.equal(L.shiftKey('2026-12-31', 1), '2027-01-01');
  assert.equal(L.shiftKey('2026-03-01', 0), '2026-03-01');
});
check('calKey pads month/day', () => {
  assert.equal(L.calKey(2026, 7, 5), '2026-08-05');
  assert.equal(L.calKey(2026, 0, 31), '2026-01-31');
  assert.equal(L.calKey(2026, 11, 12), '2026-12-12');
});
check('dayLabel relative labels', () => {
  const now = new Date(2026, 7, 10);
  assert.equal(L.dayLabel('2026-08-10', now), 'Today');
  assert.equal(L.dayLabel('2026-08-09', now), 'Yesterday');
  assert.equal(L.dayLabel('2026-08-05', now), '5 days ago');
  assert.equal(L.dayLabel('2026-06-01', now), new Date(2026, 5, 1).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }));
});

console.log('estimates');
check('parseEstimate handles h, m, and combined', () => {
  assert.equal(L.parseEstimate('Buy milk 45m'), 45);
  assert.equal(L.parseEstimate('Report 1h'), 60);
  assert.equal(L.parseEstimate('Deep work 1h 30m'), 90);
  assert.equal(L.parseEstimate('Read 2.5h'), 150);
  assert.equal(L.parseEstimate('No estimate here'), 0);
});
check('fmtEstimate formats m/h combos', () => {
  assert.equal(L.fmtEstimate(30), '~30m');
  assert.equal(L.fmtEstimate(90), '~1h 30m');
  assert.equal(L.fmtEstimate(120), '~2h');
  assert.equal(L.fmtEstimate(0), '~0m');
});

console.log('tasks');
check('orderedTasks uses order then insertion index fallback', () => {
  const a = T('a', 'a'); a.order = 1;
  const b = T('b', 'b'); b.order = 0;
  const c = { ...T('c', 'c'), order: undefined };
  assert.deepEqual(L.orderedTasks([a, b, c]).map((t: TaskShape) => t.id), ['b', 'a', 'c']);
});
check('allDone false for empty, true only when all done', () => {
  assert.equal(L.allDone([]), false);
  assert.equal(L.allDone([T('a', 'x')]), false);
  assert.equal(L.allDone([{ ...T('a', 'x'), done: true }, { ...T('b', 'y'), done: true }]), true);
});

console.log('stats');
check('dayStats ratio and missing days', () => {
  const days = { '2026-08-10': day({ tasks: [T('a', 'x'), { ...T('b', 'y'), done: true }] }) };
  const st = L.dayStats(days, '2026-08-10');
  assert.deepEqual(st, { total: 2, done: 1, ratio: 0.5, exists: true });
  const missing = L.dayStats(days, '2026-08-09');
  assert.equal(missing.exists, false);
});
check('streak counts consecutive complete days back from active', () => {
  const mkAll = (key: string) => day({ tasks: [{ ...T('t', 'x'), done: true }] });
  const days: Record<string, DayShape> = {
    '2026-08-08': mkAll('2026-08-08'),
    '2026-08-09': mkAll('2026-08-09'),
    '2026-08-10': mkAll('2026-08-10')
  };
  assert.equal(L.streak(days, '2026-08-10'), 3);
  days['2026-08-10'] = day({ tasks: [T('a', 'partial')] });
  assert.equal(L.streak(days, '2026-08-10'), 0);
  delete days['2026-08-10'];
  assert.equal(L.streak(days, '2026-08-10'), 2);
  assert.equal(L.streak({}, '2026-08-10'), 0);
});
check('lastKeys returns n consecutive keys ending at activeDay', () => {
  assert.deepEqual(L.lastKeys('2026-08-10', 3), ['2026-08-08', '2026-08-09', '2026-08-10']);
});

console.log('greeting');
check('greeting buckets by hour and appends name', () => {
  const g = (h: number) => L.greeting(new Date(2026, 7, 10, h), 'Avi');
  assert.equal(g(3), 'Working late, Avi?');
  assert.equal(g(8), 'Good morning, Avi');
  assert.equal(g(14), 'Good afternoon, Avi');
  assert.equal(g(20), 'Good evening, Avi');
  assert.equal(L.greeting(new Date(2026, 7, 10, 10), ''), 'Good morning');
});

console.log('rootOf');
check('rootOf returns carried chain origin', () => {
  const days = {
    '2026-08-07': day({ tasks: [T('o', 'origin')] }),
    '2026-08-08': day({ tasks: [{ ...T('c1', 'carried'), carriedFrom: { day: '2026-08-07', id: 'o' } }] }),
    '2026-08-09': day({ tasks: [{ ...T('c2', 'carried again'), carriedFrom: { day: '2026-08-08', id: 'c1' } }] })
  };
  assert.equal(L.rootOf(days['2026-08-09'].tasks[0], days, '2026-08-09'), '2026-08-07:o');
});
check('rootOf falls back to own key for origin tasks', () => {
  const t = T('x', 'origin');
  assert.equal(L.rootOf(t, {}, '2026-08-10'), '2026-08-10:x');
});
check('rootOf walks dangling chains to the first link', () => {
  const days = { '2026-08-09': day({ tasks: [] }) };
  const t = { ...T('c', 'orphaned'), carriedFrom: { day: '2026-08-08', id: 'gone' } };
  assert.equal(L.rootOf(t, days, '2026-08-09'), '2026-08-08:gone');
});
check('rootOf hops through a postponed (tombstoned) parent via its cf link', () => {
  const days = {
    '2026-08-07': day({ tasks: [T('o', 'origin')] }),
    '2026-08-08': day({
      tasks: [],
      tombstones: [{ id: 'c1', deletedAt: 1000, cf: { day: '2026-08-07', id: 'o' } }]
    }),
    '2026-08-09': day({ tasks: [{ ...T('c2', 'deferred'), carriedFrom: { day: '2026-08-08', id: 'c1' } }] })
  };
  assert.equal(L.rootOf(days['2026-08-09'].tasks[0], days, '2026-08-09'), '2026-08-07:o');
});
check('rootOf hops through multiple postponed links (deferred twice)', () => {
  const days = {
    '2026-08-07': day({ tasks: [T('o', 'origin')] }),
    '2026-08-08': day({
      tasks: [],
      tombstones: [{ id: 'c1', deletedAt: 1000, cf: { day: '2026-08-07', id: 'o' } }]
    }),
    '2026-08-09': day({
      tasks: [],
      tombstones: [{ id: 'c2', deletedAt: 2000, cf: { day: '2026-08-08', id: 'c1' } }]
    }),
    '2026-08-10': day({ tasks: [{ ...T('c3', 'deferred twice'), carriedFrom: { day: '2026-08-09', id: 'c2' } }] })
  };
  assert.equal(L.rootOf(days['2026-08-10'].tasks[0], days, '2026-08-10'), '2026-08-07:o');
});
check('rootOf still stops at tombstones without a cf link (legacy data)', () => {
  const days = {
    '2026-08-08': day({ tasks: [], tombstones: [{ id: 'gone', deletedAt: 1000 }] }),
    '2026-08-09': day({ tasks: [{ ...T('c', 'orphaned'), carriedFrom: { day: '2026-08-08', id: 'gone' } }] })
  };
  assert.equal(L.rootOf(days['2026-08-09'].tasks[0], days, '2026-08-09'), '2026-08-08:gone');
});

console.log('carry candidates');
check('carryCandidates excludes already-carried and done tasks', () => {
  const days = {
    '2026-08-07': day({ tasks: [
      T('o1', 'open yesterday'),
      { ...T('o2', 'done yesterday'), done: true },
      T('o3', 'open origin of carried today')
    ] }),
    '2026-08-09': day({ tasks: [
      { ...T('ct', 'carried today'), carriedFrom: { day: '2026-08-07', id: 'o3' } }
    ] })
  };
  const res = L.carryCandidates(days, '2026-08-09');
  assert.deepEqual(res.map((r: { task: TaskShape }) => r.task.id), ['o1']);
});
check('carryCandidates orders days newest first', () => {
  const days = {
    '2026-08-05': day({ tasks: [T('a', 'old')] }),
    '2026-08-08': day({ tasks: [T('b', 'newer')] })
  };
  const res = L.carryCandidates(days, '2026-08-09');
  assert.deepEqual(res.map((r: { task: TaskShape }) => r.task.id), ['b', 'a']);
});
check('carryCandidates offers only the newest copy of a carried chain', () => {
  const days = {
    '2026-08-19': day({ tasks: [T('orig', 'the task')] }),
    '2026-08-21': day({ tasks: [{ ...T('c1', 'the task'), carriedFrom: { day: '2026-08-19', id: 'orig' } }] }),
    '2026-08-28': day({ tasks: [{ ...T('c2', 'the task'), carriedFrom: { day: '2026-08-21', id: 'c1' } }] })
  };
  const res = L.carryCandidates(days, '2026-08-29');
  assert.deepEqual(res.map((r: { task: TaskShape }) => r.task.id), ['c2']);
});
check('carryCandidates hides the whole chain once the newest copy is done', () => {
  const days = {
    '2026-08-19': day({ tasks: [T('orig', 'the task')] }),
    '2026-08-28': day({ tasks: [{ ...T('c2', 'the task'), done: true, carriedFrom: { day: '2026-08-19', id: 'orig' } }] })
  };
  const res = L.carryCandidates(days, '2026-08-29');
  assert.deepEqual(res.map((r: { task: TaskShape }) => r.task.id), []);
});
check('carryCandidates hides candidates whose text is already open in today (dedupe would bounce them)', () => {
  const days = {
    '2026-08-19': day({ tasks: [T('orig', 'the task')] }),
    '2026-08-28': day({ tasks: [{ ...T('c1', 'the task'), carriedFrom: { day: '2026-08-19', id: 'orig' } }] }),
    '2026-08-29': day({ tasks: [T('stale', 'THE TASK')] })
  };
  const res = L.carryCandidates(days, '2026-08-29');
  assert.deepEqual(res.map((r: { task: TaskShape }) => r.task.id), []);
  const days2 = JSON.parse(JSON.stringify(days));
  (days2['2026-08-29'].tasks[0] as any).done = true;
  const res2 = L.carryCandidates(days2, '2026-08-29');
  assert.deepEqual(res2.map((r: { task: TaskShape }) => r.task.id), ['c1'], 'done same-text must not hide the candidate');
});
check('carryCandidates hides the original after its carried copy was deferred (chain survives postpone)', () => {
  // orig on the 19th, carried to the 28th, then that copy was postponed to
  // the 29th: the 28th link is gone but its tombstone keeps the chain alive,
  // so the deferred copy still claims orig's root and hides it.
  const days = {
    '2026-08-19': day({ tasks: [T('orig', 'the task')] }),
    '2026-08-28': day({
      tasks: [],
      tombstones: [{ id: 'c1', deletedAt: 1000, cf: { day: '2026-08-19', id: 'orig' } }]
    }),
    '2026-08-29': day({ tasks: [{ ...T('c2', 'the task'), carriedFrom: { day: '2026-08-28', id: 'c1' } }] })
  };
  const res = L.carryCandidates(days, '2026-08-29');
  assert.deepEqual(res.map((r: { task: TaskShape }) => r.task.id), []);
});
check('carryCandidates keeps the original hidden after the deferred copy is done (no resurface)', () => {
  const days = {
    '2026-08-19': day({ tasks: [T('orig', 'the task')] }),
    '2026-08-28': day({
      tasks: [],
      tombstones: [{ id: 'c1', deletedAt: 1000, cf: { day: '2026-08-19', id: 'orig' } }]
    }),
    '2026-08-29': day({ tasks: [{ ...T('c2', 'the task'), done: true, carriedFrom: { day: '2026-08-28', id: 'c1' } }] })
  };
  const res = L.carryCandidates(days, '2026-08-30');
  assert.deepEqual(res.map((r: { task: TaskShape }) => r.task.id), [], 'stale original must not resurface after the deferred copy was completed');
});
check('carryCandidates offers the original when the postponing chain is legacy-broken', () => {
  // A tombstone without cf cannot keep the chain alive: the copy claims a
  // different root, so the original is offered again (pre-fix behaviour).
  const days = {
    '2026-08-19': day({ tasks: [T('orig', 'the task')] }),
    '2026-08-28': day({ tasks: [], tombstones: [{ id: 'c1', deletedAt: 1000 }] }),
    '2026-08-29': day({ tasks: [{ ...T('c2', 'different text'), carriedFrom: { day: '2026-08-28', id: 'c1' } }] })
  };
  const res = L.carryCandidates(days, '2026-08-29');
  assert.deepEqual(res.map((r: { task: TaskShape }) => r.task.id), ['orig']);
});

console.log('migrate');
check('migrate normalizes legacy array days', () => {
  const s = L.migrate({ days: { '2026-08-10': [T('a', 'legacy task')] } });
  assert.equal(s.days['2026-08-10'].tasks.length, 1);
  assert.equal(s.days['2026-08-10'].tombstones.length, 0);
  assert.ok(s.onboarded);
});
check('migrate strips carried-chained duplicates', () => {
  const mk = (id: string) => ({ ...T(id, 'the task'), carriedFrom: { day: '2026-08-08', id: 'orig' } });
  const s = L.migrate({ days: { '2026-08-09': day({ tasks: [mk('c1'), mk('c2')] }) } });
  assert.equal(s.days['2026-08-09'].tasks.length, 1);
});
check('migrate tombstones the dropped duplicates', () => {
  const mk = (id: string) => ({ ...T(id, 'the task'), carriedFrom: { day: '2026-08-08', id: 'orig' } });
  const s = L.migrate({ days: { '2026-08-09': day({ tasks: [mk('c1'), mk('c2')] }) } });
  const tbs = s.days['2026-08-09'].tombstones;
  assert.equal(tbs.length, 1);
  assert.equal(tbs[0].id, 'c2');
});
check('dedupeDay reports dropped ids and keeps tasks that only share their text', () => {
  const days: any = { '2026-08-08': day({ tasks: [T('orig', 'the task')] }) };
  const mk = (id: string) => ({ ...T(id, 'the task'), carriedFrom: { day: '2026-08-08', id: 'orig' } });
  const r1 = L.dedupeDay([mk('c1'), mk('c2')], days, '2026-08-09');
  assert.deepEqual(r1.droppedIds, ['c2']);
  const r2 = L.dedupeDay([T('x', 'Same text'), T('y', 'same text')], {}, '2026-08-09');
  assert.deepEqual(r2.droppedIds, []);
  assert.equal(r2.tasks.length, 2);
});
check('migrate keeps completed same-text tasks', () => {
  const s = L.migrate({ days: { '2026-08-10': day({ tasks: [{ ...T('a', 'done twice'), done: true }, T('b', 'done twice')] }) } });
  assert.equal(s.days['2026-08-10'].tasks.length, 2);
});
check('migrate preserves settings and ts fields', () => {
  const s = L.migrate({
    settings: { resetHour: 5, theme: 'light', sound: false, name: 'Avi' },
    tomorrowTs: 111, nameTs: 222, resetHourTs: 333,
    days: { '2026-08-10': day({ note: 'n' }) }
  });
  assert.deepEqual(s.settings, { resetHour: 5, theme: 'light', sound: false, name: 'Avi' });
  assert.equal(s.tomorrowTs, 111);
  assert.equal(s.nameTs, 222);
  assert.equal(s.resetHourTs, 333);
  assert.equal(s.days['2026-08-10'].note, 'n');
});
check('migrate ignores corrupt days and keeps others', () => {
  const s = L.migrate({ days: { bad: null, '2026-08-10': day({ note: 'good' }) } });
  assert.deepEqual(Object.keys(s.days), ['2026-08-10']);
});
check('migrate dedupeDay root tracking respects same-day carriers', () => {
  const mk = (id: string) => ({ ...T(id, 'task'), carriedFrom: { day: '2026-08-07', id: 'o' } });
  const s = L.migrate({ days: { '2026-08-07': day({ tasks: [T('o', 'origin')] }), '2026-08-10': day({ tasks: [mk('c1'), T('plain', 'unique')] }) } });
  assert.equal(s.days['2026-08-10'].tasks.length, 2);
});

console.log('timer');
check('fmtTime pads and floors', () => {
  assert.equal(L.fmtTime(0), '00:00');
  assert.equal(L.fmtTime(65), '01:05');
  assert.equal(L.fmtTime(3599.9), '59:59');
});
check('timerStroke sweeps from full to empty', () => {
  assert.ok(Math.abs(L.timerStroke(1500, 1500) - 0) < 0.0001);
  assert.ok(Math.abs(L.timerStroke(0, 1500) - 389.56) < 0.0001);
  assert.ok(Math.abs(L.timerStroke(750, 1500) - 194.78) < 0.01);
});

console.log('nothing is lost');
check('dedupeDay keeps the same copy whatever the order, and moves different text to the trash', () => {
  const mk = (id: string, text: string) => ({ ...T(id, text), carriedFrom: { day: '2026-08-08', id: 'orig' } });
  const one = L.dedupeDay([mk('b', 'Second'), mk('a', 'First')], {}, '2026-08-09');
  const two = L.dedupeDay([mk('a', 'First'), mk('b', 'Second')], {}, '2026-08-09');
  assert.deepEqual([one, two].map((r: any) => r.tasks.map((t: TaskShape) => t.id)), [['a'], ['a']]);
  assert.equal(one.trash.b.text, 'Second');
});
check('opening an empty day stamps nothing, writing and clearing a note do', () => {
  const s: any = { settings: {}, days: { d: day({}) } };
  L.stampLocalChanges(s, { settings: {}, days: {} }, 1000);
  assert.deepEqual(s.days.d.fieldTs, {}); assert.equal(s.days.d.orderTs, 0);
  const before = JSON.parse(JSON.stringify(s)); s.days.d.note = 'x'; L.stampLocalChanges(s, before, 2000); assert.equal(s.days.d.fieldTs.note, 2000);
  const after = JSON.parse(JSON.stringify(s)); s.days.d.note = ''; L.stampLocalChanges(s, after, 3000); assert.equal(s.days.d.fieldTs.note, 3000);
});
check('a deleted day can be restored in full, for 30 days', () => {
  const days: any = { '2026-08-09': day({ tasks: [T('a', 'A'), { ...T('b', 'B'), done: true }], note: 'N', reflection: 'R' }) };
  L.clearDay(days['2026-08-09'], 1000);
  const list = L.trashList(days, 2000);
  assert.deepEqual(list.map((e: any) => e.item.text).sort(), ['A', 'B', 'N', 'R']);
  assert.equal(L.trashList(days, 1000 + L.TRASH_MS).length, 0);
  days['2026-08-09'].note = 'newer';
  list.forEach((e: any) => assert.ok(L.restoreTrash(days, e.day, e.id, 3000)));
  const d = days['2026-08-09'];
  assert.deepEqual(d.tasks.map((t: TaskShape) => [t.text, t.done]).sort(), [['A', false], ['B', true]]);
  assert.equal(d.note, 'newer\n\nN'); assert.equal(d.reflection, 'R'); assert.equal(L.trashList(days, 4000).length, 0);
});
check('an earlier copy brings back only what is missing', () => {
  const old: any = { d1: day({ tasks: [T('gone', 'gone'), T('edited', 'old text'), T('moved', 'moved')], note: 'lost note' }), d2: day({ tasks: [T('x', 'x')], note: 'old' }) };
  const now: any = { d1: day({ tasks: [T('edited', 'new text')], tombstones: [{ id: 'gone', deletedAt: 5000 }] }), d2: day({ tasks: [T('x', 'x')], note: 'current' }),
    d3: day({ tasks: [{ ...T('copy', 'moved'), carriedFrom: { day: 'd1', id: 'moved' } }] }) };
  assert.equal(L.recoverMissing(now, old, 4000), 2);
  assert.deepEqual(now.d1.tasks.map((t: TaskShape) => t.text), ['new text', 'gone']);
  assert.ok(now.d1.tasks[1].ts.text > 5000); assert.equal(now.d1.note, 'lost note'); assert.equal(now.d2.note, 'current');
  assert.equal(L.recoverMissing(now, old, 4000), 0);
});

console.log('dedupeDay');
check('dedupeDay drops second copy carried from same origin (even different text)', () => {
  const mk = (id: string, text: string) => ({ ...T(id, text), carriedFrom: { day: '2026-08-07', id: 'o' } });
  const days = { '2026-08-07': day({ tasks: [T('o', 'origin')] }) };
  const res = L.dedupeDay([mk('a', 'First'), mk('b', 'Second')], days, '2026-08-10');
  assert.equal(res.tasks.length, 1);
  assert.equal(res.tasks[0].id, 'a');
  assert.ok(res.dropped);
});

console.log('undoChange');
const KEY = '2026-08-10';
const copy = (v: any) => JSON.parse(JSON.stringify(v));
check('undo of a delete restores the task and keeps a later remote edit and task', () => {
  const before = { [KEY]: day({ tasks: [T('a', 'A'), T('b', 'B')] }) };
  const after = { [KEY]: day({ tasks: [T('b', 'B')], tombstones: [{ id: 'a', deletedAt: 500 }] }) };
  const now: any = copy(after);
  now[KEY].tasks[0].text = 'B from phone';
  now[KEY].tasks.push(T('c', 'C from phone'));
  L.undoChange(now, before, after, 400);
  assert.deepEqual(now[KEY].tasks.map((t: any) => t.text), ['A', 'B from phone', 'C from phone']);
  assert.equal(now[KEY].tombstones.length, 0);
  assert.ok(now[KEY].tasks[0].ts.text > 500, 'must outrank the tombstone already in the cloud');
});
check('undo of a completion reverts only that field', () => {
  const before = { [KEY]: day({ tasks: [T('a', 'A')], focus: 'a' }) };
  const after = { [KEY]: day({ tasks: [T('a', 'A', { done: true, doneAt: 9 })] }) };
  const now: any = copy(after);
  now[KEY].tasks[0].text = 'Renamed elsewhere';
  now[KEY].note = 'Note from phone';
  L.undoChange(now, before, after, 20);
  assert.equal(now[KEY].tasks[0].done, false);
  assert.equal(now[KEY].tasks[0].doneAt, null);
  assert.equal(now[KEY].tasks[0].text, 'Renamed elsewhere');
  assert.equal(now[KEY].note, 'Note from phone');
  assert.equal(now[KEY].focus, 'a');
});
check('undo of a postpone tombstones the copy and leaves other tasks that day', () => {
  const next = '2026-08-11';
  const before = { [KEY]: day({ tasks: [T('a', 'A')] }) };
  const after = { [KEY]: day({ tombstones: [{ id: 'a', deletedAt: 5 }] }), [next]: day({ tasks: [T('a2', 'A', { carriedFrom: { day: KEY, id: 'a' } })] }) };
  const now: any = copy(after);
  now[next].tasks.push(T('x', 'Planned on phone'));
  L.undoChange(now, before, after, 10);
  assert.deepEqual(now[KEY].tasks.map((t: any) => t.id), ['a']);
  assert.deepEqual(now[next].tasks.map((t: any) => t.id), ['x']);
  assert.ok(now[next].tombstones.some((t: any) => t.id === 'a2'));
});

const daily = (extra: any = {}) => ({ text: 'Gym 30m', days: [0, 1, 2, 3, 4, 5, 6], from: '2026-08-10', ts: 5, ...extra });
check('a repeating task is planted once, and stays deleted on a day it was deleted', () => {
  const days: any = {};
  assert.equal(L.plantRepeats(days, { x: daily() }, KEY), 1);
  assert.equal(L.plantRepeats(days, { x: daily() }, KEY), 0);
  assert.equal(days[KEY].tasks[0].estimate, 30);
  const id = days[KEY].tasks[0].id;
  days[KEY] = day({ tombstones: [{ id, deletedAt: 9 }] });
  assert.equal(L.plantRepeats(days, { x: daily() }, KEY), 0);
});
check('a repeating task follows its weekdays, start day and off switch', () => {
  const monday = '2026-08-10';
  assert.equal(L.repeatsOn(daily({ days: [1] }), monday), true);
  assert.equal(L.repeatsOn(daily({ days: [2] }), monday), false);
  assert.equal(L.repeatsOn(daily({ days: [] }), monday), false);
  assert.equal(L.repeatsOn(daily(), '2026-08-09'), false);
});
check('yesterday\'s open repeat is not offered again when today has its own', () => {
  const days: any = { '2026-08-09': day({ tasks: [T('x', 'Gym'), T('y', 'Other')] }), [KEY]: day({}) };
  L.plantRepeats(days, { x: daily() }, KEY);
  assert.deepEqual(L.carryCandidates(days, KEY).map((c: any) => c.task.id), ['y']);
});
check('the estimate is not shown twice', () => {
  for (const [text, want] of [['Report 1h 30m', 'Report'], ['Read 20m', 'Read'], ['Call mom', 'Call mom'], ['45m', '45m'], ['Buy 3 milk', 'Buy 3 milk'], ['דוח 2h', 'דוח']]) assert.equal(L.withoutEstimate(text), want);
});

for (const [name, data, ok] of [
  ['current format', { days: { '2026-01-01': { tasks: [{ id: 'a', text: 'A' }], note: 'n' } } }, true],
  ['legacy list days', { days: { '2026-01-01': [{ id: 'a', text: 'A' }] } }, true],
  ['a day with only a note', { days: { '2026-01-01': { note: 'n' } } }, true],
  ['no days yet', { days: {} }, true],
  ['null days', { days: null }, false],
  ['tasks that are not a list', { days: { '2026-01-01': { tasks: 'x' } } }, false]
] as [string, unknown, boolean][]) {
  check('backup check: ' + name, () => assert.equal(L.isBackup(data), ok));
}
console.log(pass + ' logic checks passed');