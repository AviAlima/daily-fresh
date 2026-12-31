import * as assert from 'assert';
import * as fs from 'fs';
import * as vm from 'vm';

// Several devices running the real compiled sync module against one in-memory
// server with Firestore's transaction rule: a commit is refused, and the work
// repeated, when a document it read has changed in the meantime.
const DAY = '2026-10-31';
const START = Date.UTC(2026, 9, 31, 12);
const KEY = 'daily-fresh-state-v2';
const copy = (o: any) => JSON.parse(JSON.stringify(o));
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(setImmediate); };

function createServer() {
  const docs: Record<string, any> = { meta: { owner: 'test', schema: 'v3' } };
  const versions: Record<string, number> = {};
  const watchers: Array<{ name: string; device: any; fire: () => void }> = [];
  const write = (name: string, value: any, merge?: boolean) => {
    const old = docs[name];
    if (merge && old && value.days) docs[name] = { days: { ...old.days, ...copy(value.days) } };
    else docs[name] = merge ? { ...old, ...copy(value) } : copy(value);
    versions[name] = (versions[name] || 0) + 1;
  };
  const notify = () => watchers.forEach((w) => { if (w.device.online) w.fire(); });
  return { docs, versions, watchers, write, notify, commits: 0 };
}
type Server = ReturnType<typeof createServer>;
const code = fs.readFileSync('dist/sync.js', 'utf8');
const end = code.lastIndexOf('})();');

function device(server: Server, state?: any) {
  const self: any = { online: true, now: START, beforeCommit: null, fail: null };
  const data: Record<string, string> = {};
  const storage = { getItem: (k: string) => data[k] || null, setItem: (k: string, v: string) => { data[k] = v; }, removeItem: (k: string) => { delete data[k]; } };
  storage.setItem(KEY, JSON.stringify(state || { settings: { resetHour: 0, theme: 'dark', sound: false, name: '' }, days: {}, onboarded: true }));
  const snap = (name: string) => ({ id: name, exists: !!server.docs[name], metadata: { fromCache: false, hasPendingWrites: false }, data: () => copy(server.docs[name]) });
  const quarters = () => Object.keys(server.docs).filter((n) => n.includes('-Q'));
  const query = () => { const list = quarters().map(snap); return { size: list.length, metadata: { fromCache: false, hasPendingWrites: false }, forEach: (fn: any) => list.forEach(fn) }; };
  const ref = (name: string) => ({
    name,
    get: async () => (name === 'archive' ? query() : snap(name)),
    onSnapshot(_options: any, next: any) {
      const watcher = { name, device: self, fire: () => next(name === 'archive' ? query() : snap(name)) };
      server.watchers.push(watcher);
      return () => { server.watchers.splice(server.watchers.indexOf(watcher), 1); };
    }
  });
  const db = {
    collection: () => ({ add: () => Promise.resolve() }),
    doc: (path: string) => ref(path.split('/').pop()!),
    onSnapshotsInSync: () => () => {},
    async runTransaction(work: any) {
      for (let attempt = 0; attempt < 5; attempt++) {
        if (self.fail) throw self.fail;
        if (!self.online) throw Object.assign(new Error('client is offline'), { code: 'unavailable' });
        const read: Record<string, number> = {};
        const writes: Array<() => void> = [];
        await work({
          get: async (r: any) => { read[r.name] = server.versions[r.name] || 0; await null; return snap(r.name); },
          set: (r: any, value: any, options?: any) => {
            assert.ok(!JSON.stringify(value, (_k, v) => (v === undefined ? '__undefined__' : v)).includes('__undefined__'), 'Firestore rejects undefined');
            writes.push(() => server.write(r.name, value, options && options.merge));
          }
        });
        if (self.beforeCommit) { const hook = self.beforeCommit; self.beforeCommit = null; await hook(); }
        if (Object.keys(read).some((n) => (server.versions[n] || 0) !== read[n])) continue;
        writes.forEach((w) => w());
        if (writes.length) server.commits++;
        setImmediate(server.notify);
        return;
      }
      throw new Error('contention');
    }
  };
  const timers = new Map<number, () => void>();
  let timerId = 0;
  const context: any = {
    console, module: { exports: {} }, exports: {}, window: {}, localStorage: storage, Logic: require('../../dist/logic.js'),
    navigator: { get onLine() { return self.online; } }, Date: class extends Date { static now() { return self.now; } constructor(...a: any[]) { super(...(a.length ? a : [self.now]) as [any]); } },
    setTimeout: (fn: () => void, ms: number) => { if (ms < 20000) timers.set(++timerId, fn); return ++timerId - 1; }, clearTimeout: (id: number) => timers.delete(id), setInterval: () => ++timerId
  };
  const hooks = `
    globalThis.runtime = {
      setup(database, open, meta, archive) { db = database; openDoc = open; metaRef = meta; archiveCol = archive; setSyncState({ code: 'TEST23456789', hash: 'test', paired: true }); },
      prime, flush, onLocalChange, currentStatus, startListeners, unpair, touch, listenerFailed, unsavedTasks,
      inspect() { return { dirty, flushing, healTries }; }
    };
  `;
  vm.runInNewContext(code.slice(0, end) + hooks + code.slice(end), context);
  const Logic = context.Logic;
  const runtime = context.runtime;
  runtime.setup(db, ref('open'), ref('meta'), ref('archive'));
  const read = () => JSON.parse(storage.getItem(KEY)!);
  return Object.assign(self, {
    runtime, storage, Logic, read,
    api: context.window.Sync,
    today: () => read().days[DAY] || Logic.newDay(),
    texts: () => ((read().days[DAY] || { tasks: [] }).tasks as TaskShape[]).map((t) => t.text).sort(),
    async connect() { await runtime.prime(); runtime.startListeners(); },
    // One local edit, saved the way the app saves it.
    edit(change: (state: any) => void) {
      self.now += 10;
      const state = read(), previous = copy(state);
      if (!state.days[DAY]) state.days[DAY] = Logic.newDay();
      change(state);
      Logic.stampLocalChanges(state, previous, self.now);
      storage.setItem(KEY, JSON.stringify(state));
      runtime.onLocalChange();
    },
    add(text: string, extra: any = {}) {
      self.edit((s: any) => s.days[DAY].tasks.push({ id: extra.id || text + '-' + self.now, text, done: false, estimate: 0, order: s.days[DAY].tasks.length, carriedFrom: null, created: 'x', doneAt: null, ts: null, ...extra }));
    },
    async sync() { for (let i = 0; i < 6; i++) { const due = [...timers.values()]; timers.clear(); due.forEach((fn) => fn()); await settle(); } },
    async reconnect() { self.online = true; await runtime.prime(); self.runtime.flush(); await self.sync(); }
  });
}
const cloudDay = (server: Server) => server.docs.open.days[DAY];
const cloudTexts = (server: Server) => cloudDay(server).tasks.map((t: any) => t.text).sort();
async function pairOf(server = createServer()) {
  const a = device(server), b = device(server);
  await a.connect(); await b.connect();
  return { server, a, b };
}
async function syncAll(...devices: any[]) { for (let i = 0; i < 3; i++) for (const d of devices) await d.sync(); }

async function run() {
  let passed = 0;
  async function check(name: string, fn: () => Promise<void>) {
    try { await fn(); passed++; console.log('  ok ' + name); }
    catch (e) { console.log('  FAIL ' + name + ': ' + (e as Error).message); process.exitCode = 1; }
  }

  await check('a change reaches the cloud and the other device, and both say so', async () => {
    const { server, a, b } = await pairOf();
    a.add('one');
    assert.equal(a.runtime.currentStatus().state, 'pending');
    await syncAll(a, b);
    assert.deepEqual(cloudTexts(server), ['one']); assert.deepEqual(b.texts(), ['one']);
    assert.equal(a.runtime.currentStatus().state, 'synced'); assert.equal(b.runtime.currentStatus().state, 'synced');
  });
  await check('receiving a change does not write it back', async () => {
    const { server, a, b } = await pairOf();
    await syncAll(a, b); a.add('one'); const before = server.commits;
    await syncAll(a, b);
    assert.equal(server.commits - before, 1);
  });
  await check('a device returning from offline with an older edit keeps the newer changes', async () => {
    const { server, a, b } = await pairOf();
    a.add('t1'); await syncAll(a, b);
    a.online = false; a.edit((s: any) => { s.days[DAY].focus = s.days[DAY].tasks[0].id; });
    b.now += 5000;
    b.edit((s: any) => { s.days[DAY].tasks[0].done = true; s.days[DAY].tasks[0].doneAt = b.now; s.days[DAY].focus = null; }); b.add('IMPORTANT'); await b.sync();
    await a.reconnect(); await syncAll(a, b);
    [a.today(), b.today(), cloudDay(server)].forEach((d) => {
      assert.equal(d.tasks.length, 2); assert.equal(d.tasks.find((t: any) => t.text === 't1').done, true);
    });
  });
  await check('a write from another device in the middle of ours is merged, not replaced', async () => {
    const { server, a, b } = await pairOf();
    a.add('mine'); b.add('theirs');
    a.beforeCommit = async () => { await b.sync(); };
    await syncAll(a, b);
    assert.deepEqual(cloudTexts(server), ['mine', 'theirs']); assert.deepEqual(a.texts(), ['mine', 'theirs']); assert.deepEqual(b.texts(), ['mine', 'theirs']);
  });
  await check('opening a new day on a second device never erases the note written on the first', async () => {
    const { server, a, b } = await pairOf();
    a.edit((s: any) => { s.days[DAY].note = 'MY NOTE'; s.days[DAY].reflection = 'good'; }); await a.sync();
    b.storage.setItem(KEY, JSON.stringify({ settings: b.read().settings, days: {}, onboarded: true }));
    b.now += 60000; b.add('morning task');
    await syncAll(b, a);
    [a.today(), b.today(), cloudDay(server)].forEach((d) => { assert.equal(d.note, 'MY NOTE'); assert.equal(d.reflection, 'good'); });
  });
  await check('an empty day pushed first does not outrank a note written earlier offline', async () => {
    const { a, b } = await pairOf();
    a.online = false; a.edit((s: any) => { s.days[DAY].note = 'offline note'; });
    b.now += 60000; b.add('later'); await b.sync();
    await a.reconnect(); await syncAll(a, b);
    assert.equal(a.today().note, 'offline note'); assert.equal(b.today().note, 'offline note');
  });
  await check('notes written on two offline devices are both kept, once', async () => {
    const { server, a, b } = await pairOf();
    a.edit((s: any) => { s.days[DAY].note = 'start'; }); await syncAll(a, b);
    a.online = b.online = false;
    a.edit((s: any) => { s.days[DAY].note = 'from A'; }); b.now += 500; b.edit((s: any) => { s.days[DAY].note = 'from B'; });
    await b.reconnect(); await a.reconnect(); await syncAll(a, b);
    assert.equal(a.today().note, 'from B\n\nfrom A'); assert.equal(b.today().note, a.today().note); assert.equal(cloudDay(server).note, a.today().note);
  });
  await check('typing a note on one device never duplicates it', async () => {
    const { a, b } = await pairOf();
    for (const text of ['h', 'he', 'help', 'hello', 'hallo world']) { a.edit((s: any) => { s.days[DAY].note = text; }); await a.sync(); }
    a.edit((s: any) => { s.days[DAY].note = 'x'; }); a.beforeCommit = async () => { a.edit((s: any) => { s.days[DAY].note = 'y'; }); };
    await syncAll(a, b);
    b.edit((s: any) => { s.days[DAY].note = ''; }); await syncAll(b, a);
    assert.equal(a.today().note, ''); assert.equal(b.today().note, '');
  });
  await check('an edit made while a write is in flight is kept and sent next', async () => {
    const { server, a } = await pairOf();
    a.add('first'); a.beforeCommit = async () => { a.add('second'); };
    await a.runtime.flush();
    assert.equal(a.runtime.inspect().dirty, true); assert.equal(a.runtime.currentStatus().state, 'pending');
    await a.sync();
    assert.deepEqual(cloudTexts(server), ['first', 'second']); assert.equal(a.runtime.currentStatus().state, 'synced');
  });
  await check('changes overwritten in the cloud by an old version are sent again', async () => {
    const { server, a } = await pairOf();
    a.add('keep me'); await a.sync();
    server.write('open', { days: {} }); server.notify(); await a.sync();
    assert.deepEqual(cloudTexts(server), ['keep me']);
  });
  await check('repair gives up instead of looping when the cloud keeps refusing the change', async () => {
    const { server, a } = await pairOf();
    a.add('x'); await a.sync();
    const before = server.commits;
    for (let i = 0; i < 12; i++) { server.write('open', { days: {} }); server.notify(); await a.sync(); }
    assert.ok(server.commits - before <= 12);
  });
  await check('same text added on both devices stays as two tasks', async () => {
    const { a, b } = await pairOf();
    a.add('milk', { id: 'a1' }); b.add('milk', { id: 'b1' });
    await syncAll(a, b);
    assert.equal(a.texts().length, 2); assert.equal(b.texts().length, 2);
  });
  await check('one task carried over on both devices ends as one copy on both', async () => {
    const { a, b } = await pairOf();
    a.online = b.online = false;
    a.add('chore', { id: '2-a', carriedFrom: { day: '2026-10-30', id: 'o' } }); b.add('chore', { id: '1-b', carriedFrom: { day: '2026-10-30', id: 'o' }, done: true, doneAt: 5 });
    await Promise.all([a.reconnect(), b.reconnect()]); await syncAll(a, b);
    [a, b].forEach((d) => { assert.deepEqual(d.today().tasks.map((t: any) => t.id), ['1-b']); assert.equal(d.today().tasks[0].done, true); });
  });
  await check('a deleted task can be restored on the other device', async () => {
    const { a, b } = await pairOf();
    a.add('oops', { id: 'o1' }); await syncAll(a, b);
    a.edit((s: any) => { const t = s.days[DAY].tasks.pop(); s.days[DAY].tombstones.push({ id: t.id, deletedAt: a.now, t: a.Logic.trashed(t) }); }); await syncAll(a, b);
    assert.deepEqual(b.texts(), []);
    const [entry] = b.Logic.trashList(b.read().days, b.now); assert.equal(entry.item.text, 'oops');
    b.edit((s: any) => { b.Logic.restoreTrash(s.days, entry.day, entry.id, b.now); }); await syncAll(b, a);
    assert.deepEqual(a.texts(), ['oops']); assert.deepEqual(b.texts(), ['oops']); assert.equal(a.Logic.trashList(a.read().days, a.now).length, 0);
  });
  await check('a day leaving the open bundle is in its archive in the same write', async () => {
    const server = createServer(); const a = device(server); await a.connect();
    a.add('old'); await a.sync();
    a.now += 40 * 86400000; a.online = true;
    const fresh = device(server); fresh.now = a.now; await fresh.connect(); await fresh.runtime.flush(); await fresh.sync();
    assert.equal(server.docs.open.days[DAY], undefined); assert.equal(server.docs['2026-Q4'].days[DAY].tasks[0].text, 'old');
    await a.sync(); const commits = server.commits; await a.runtime.flush(); await a.sync();
    assert.equal(server.commits, commits, 'an archived day is not written again');
  });
  await check('offline changes wait without an error and go out on reconnect', async () => {
    const { server, a } = await pairOf();
    a.online = false; a.add('later'); await a.sync();
    assert.equal(a.runtime.currentStatus().state, 'stale'); assert.equal(a.runtime.currentStatus().dirty, true); assert.equal(a.runtime.currentStatus().error, null);
    await a.reconnect(); assert.deepEqual(cloudTexts(server), ['later']);
  });
  await check('a refused write is an error, stays on the device and is retried', async () => {
    const { server, a } = await pairOf();
    a.fail = new Error('permission denied'); a.add('x'); await a.sync();
    assert.equal(a.runtime.currentStatus().state, 'error'); assert.equal(a.runtime.inspect().dirty, true);
    a.fail = null; await a.runtime.flush(); await a.sync();
    assert.deepEqual(cloudTexts(server), ['x']); assert.equal(a.runtime.currentStatus().state, 'synced');
  });
  await check('a task counts as saved only after the server has it', async () => {
    const { a } = await pairOf();
    a.add('x', { id: 'x1' }); assert.equal(a.runtime.unsavedTasks(DAY, a.today().tasks).join(), 'x1');
    await a.sync(); assert.equal(a.runtime.unsavedTasks(DAY, a.today().tasks).length, 0);
    a.edit((s: any) => { s.days[DAY].tasks[0].done = true; }); assert.equal(a.runtime.unsavedTasks(DAY, a.today().tasks).join(), 'x1');
  });
  await check('listener failures remain errors even if another server read succeeds', async () => {
    const { server, a } = await pairOf();
    a.runtime.listenerFailed('open', new Error('permission denied')); a.runtime.touch();
    assert.equal(a.runtime.currentStatus().state, 'error');
    server.notify(); await a.sync(); assert.equal(a.runtime.currentStatus().state, 'synced');
  });
  await check('a write completing after unpair cannot revive sync', async () => {
    const { a } = await pairOf();
    a.add('x'); a.beforeCommit = async () => { a.runtime.unpair(); };
    await a.runtime.flush();
    assert.equal(a.runtime.currentStatus().state, 'off'); assert.equal(a.runtime.inspect().dirty, false);
  });
  await check('three devices making random changes, on and off line, always converge', async () => {
    let seed = 7; const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
    for (let round = 0; round < 25; round++) {
      const server = createServer(); const ds = [device(server), device(server), device(server)];
      for (const d of ds) await d.connect();
      const kept = new Set<string>();
      for (let step = 0; step < 30; step++) {
        const d = ds[rnd(3)]; d.now += rnd(4000);
        const tasks = d.today().tasks;
        switch (rnd(7)) {
          case 0: case 1: { const id = 'r' + round + 's' + step; d.add('t' + step, { id }); kept.add(id); break; }
          case 2: if (tasks.length) d.edit((s: any) => { const t = s.days[DAY].tasks[rnd(tasks.length)]; t.done = !t.done; }); break;
          case 3: if (tasks.length) d.edit((s: any) => { const t = s.days[DAY].tasks.splice(rnd(tasks.length), 1)[0]; s.days[DAY].tombstones.push({ id: t.id, deletedAt: d.now, t: d.Logic.trashed(t) }); kept.delete(t.id); }); break;
          case 4: d.online = !d.online; if (d.online) await d.reconnect(); break;
          default: await d.sync();
        }
      }
      for (const d of ds) await d.reconnect();
      await syncAll(...ds);
      const view = (x: any) => JSON.stringify(x.tasks.map((t: any) => [t.id, t.text, t.done]).sort());
      const cloud = cloudDay(server) || { tasks: [] };
      ds.forEach((d, i) => assert.equal(view(d.today()), view(cloud), 'round ' + round + ' device ' + i));
      const ids = new Set(cloud.tasks.map((t: any) => t.id));
      kept.forEach((id) => assert.ok(ids.has(id), 'round ' + round + ' lost ' + id));
      ds.forEach((d) => assert.equal(d.runtime.currentStatus().state, 'synced'));
    }
  });
  await check('a repeating task reaches the other device, and both plant the same one', async () => {
    const { server, a, b } = await pairOf();
    const rule = (ts: number, days: number[]) => ({ text: 'gym', days, from: DAY, ts });
    a.edit((s: any) => { s.repeats = { g: rule(a.now, [0, 1, 2, 3, 4, 5, 6]) }; });
    await syncAll(a, b);
    assert.equal(b.read().repeats.g.text, 'gym');
    for (const d of [a, b]) d.edit((s: any) => d.Logic.plantRepeats(s.days, s.repeats, DAY));
    a.edit((s: any) => { s.days[DAY].tasks[0].done = true; });
    await syncAll(a, b);
    for (const day of [cloudDay(server), a.today(), b.today()]) assert.deepEqual(day.tasks.map((t: any) => [t.text, t.done]), [['gym', true]]);
    b.edit((s: any) => { s.repeats.g = rule(b.now + 50, []); });
    await syncAll(b, a);
    assert.deepEqual(a.read().repeats.g.days, []); assert.deepEqual(server.docs.meta.repeats.g.days, []);
    assert.equal(a.runtime.currentStatus().state, 'synced');
  });
  await check('planting a repeat late does not undo what was done elsewhere', async () => {
    const { a, b } = await pairOf();
    const repeats = { g: { text: 'gym', days: [0, 1, 2, 3, 4, 5, 6], from: DAY, ts: 1 } };
    b.online = false;
    a.edit((s: any) => { a.Logic.plantRepeats(s.days, repeats, DAY); s.days[DAY].tasks[0].done = true; });
    await a.sync();
    // Planted the way the app does it: into the saved copy too, so nothing is stamped as an edit.
    const state = b.read(); b.Logic.plantRepeats(state.days, repeats, DAY); b.storage.setItem(KEY, JSON.stringify(state)); b.runtime.onLocalChange();
    await b.reconnect(); await syncAll(a, b);
    for (const d of [a, b]) assert.deepEqual(d.today().tasks.map((t: any) => t.done), [true]);
  });
  console.log(passed + ' sync runtime checks passed');
}
run().catch((error) => { console.error(error); process.exitCode = 1; });
