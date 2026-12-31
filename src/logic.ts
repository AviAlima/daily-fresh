(function () {
  // Record edits before any asynchronous upload or incoming server snapshot.
  // The previous state is the last local save/remote merge, not a server clock.
  function stampLocalChanges(state: AppState, previous: AppState, now: number): void {
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    const next = (a = 0, b = 0) => Math.max(now, a + 1, b + 1);
    const fields = ['text', 'done', 'estimate', 'carriedFrom', 'order'] as const;
    Object.keys(state.days).forEach(key => {
      const day = state.days[key], before = previous.days[key];
      const oldTasks = new Map((before?.tasks || []).map(task => [task.id, task]));
      day.tasks.forEach(task => {
        const old = oldTasks.get(task.id);
        if (!task.ts) task.ts = {};
        fields.forEach(field => {
          if (!old || !same(task[field], old[field])) {
            task.ts![field] = next(task.ts![field], old?.ts?.[field]);
          }
        });
      });
      if (!day.fieldTs) day.fieldTs = {};
      (['note', 'focus', 'reflection'] as const).forEach(field => {
        // A day opened for the first time is not an edit: stamping its empty note would erase the real one elsewhere.
        if (!same(day[field] || '', before?.[field] || '')) day.fieldTs[field] = next(day.fieldTs[field], before?.fieldTs?.[field]);
      });
      if (!same(day.tasks.map(t => t.id), (before?.tasks || []).map(t => t.id))) {
        day.orderTs = next(day.orderTs, before?.orderTs);
      }
      (day.tombstones || []).forEach(tombstone => {
        if (before?.tombstones?.some(t => t.id === tombstone.id && t.deletedAt === tombstone.deletedAt)) return;
        const old = oldTasks.get(tombstone.id);
        tombstone.deletedAt = Math.max(tombstone.deletedAt, now, ...Object.values(old?.ts || {}).map(ts => ts + 1));
      });
    });
    if (state.settings.name !== previous.settings.name) state.nameTs = next(state.nameTs, previous.nameTs);
    if (state.settings.resetHour !== previous.settings.resetHour) state.resetHourTs = next(state.resetHourTs, previous.resetHourTs);
    if (!same(state.tomorrow || [], previous.tomorrow || [])) state.tomorrowTs = next(state.tomorrowTs, previous.tomorrowTs);
  }

  function pad(n: number) { return n < 10 ? '0' + n : '' + n; }

  function currentMonth(now?: Date) {
    const d = now || new Date();
    return { y: d.getFullYear(), m: d.getMonth() };
  }

  function calKey(y: number, m: number, d: number) {
    return y + '-' + pad(m + 1) + '-' + pad(d);
  }

  function shiftKey(key: string, days: number) {
    const parts = key.split('-');
    const d = new Date(+parts[0], +parts[1] - 1, +parts[2] + days);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function currentDayKey(now: Date, resetHour: number) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    if (now.getHours() < resetHour) {
      d.setDate(d.getDate() - 1);
    }
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function dayLabel(key: string, now?: Date) {
    const parts = key.split('-');
    const d = new Date(+parts[0], +parts[1] - 1, +parts[2]);
    const ref = now || new Date();
    const todayStart = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate());
    const diff = Math.round((+todayStart - +d) / 86400000);
    if (diff === 0) return 'Today';
    if (diff === 1) return 'Yesterday';
    if (diff === -1) return 'Tomorrow';
    if (diff > 1 && diff < 7) return diff + ' days ago';
    return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  }

  function fullDateLabel(key: string) {
    const parts = key.split('-');
    const d = new Date(+parts[0], +parts[1] - 1, +parts[2]);
    return d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  }

  function newDay(): DayShape {
    return { tasks: [], note: '', focus: null, reflection: '', tombstones: [], fieldTs: {}, orderTs: 0 };
  }

  function uid() {
    return Date.now() + '-' + Math.random().toString(36).slice(2, 7);
  }

  function parseEstimate(text: string) {
    let m = text.match(/(\d+(?:\.\d+)?)\s*h\s*(?:(\d+)\s*m)?\s*$/i);
    if (m) return Math.round(parseFloat(m[1]) * 60 + parseInt(m[2] || '0', 10));
    m = text.match(/(\d+)\s*m\s*$/i);
    if (m) return parseInt(m[1], 10);
    return 0;
  }

  // The estimate has its own label, so the task text does not need to say it again.
  function withoutEstimate(text: string) {
    return text.replace(/[\s,(~-]*\b\d+(?:\.\d+)?\s*h\s*(?:\d+\s*m)?\s*$|[\s,(~-]*\b\d+\s*m\s*$/i, '').trim() || text;
  }

  /* ---------- Repeating tasks ---------- */

  function repeatId(taskId: string): string {
    return taskId.startsWith('r~') ? taskId.split('~')[1] : taskId;
  }

  function repeatsOn(rule: RepeatRule | undefined, key: string): boolean {
    if (!rule || key < rule.from) return false;
    const p = key.split('-');
    return rule.days.includes(new Date(+p[0], +p[1] - 1, +p[2]).getDay());
  }

  // Put the day's repeating tasks in place. The id depends only on the rule and the day, and
  // the timestamps are the lowest possible, so when several devices do this they end up with
  // one task, and anything a person did to it always wins.
  function plantRepeats(days: Record<string, DayShape>, repeats: Record<string, RepeatRule> | undefined, key: string): number {
    let count = 0;
    Object.keys(repeats || {}).sort().forEach(function (ruleId) {
      const rule = repeats![ruleId];
      if (!repeatsOn(rule, key)) return;
      const day = days[key] || (days[key] = newDay());
      const id = 'r~' + ruleId + '~' + key;
      if (day.tasks.some(t => t.id === id) || (day.tombstones || []).some(t => t.id === id)) return;
      day.tasks.push({
        id, text: rule.text, done: false, estimate: parseEstimate(rule.text), order: day.tasks.length, carriedFrom: null,
        created: key, doneAt: null, ts: { text: 1, done: 1, estimate: 1, carriedFrom: 1, order: 1 }
      });
      count++;
    });
    return count;
  }

  function fmtEstimate(min: number) {
    if (min < 60) return '~' + min + 'm';
    const h = Math.floor(min / 60);
    const rest = min % 60;
    return '~' + h + 'h' + (rest ? ' ' + rest + 'm' : '');
  }

  function fmtTime(s: number) {
    const m = Math.floor(s / 60);
    const sec = Math.floor(s % 60);
    return pad(m) + ':' + pad(sec);
  }

  const TIMER_C = 389.56;

  function timerStroke(remaining: number, total: number) {
    return TIMER_C * (1 - (remaining / total));
  }

  function orderedTasks(arr: TaskShape[]) {
    const idx: Record<string, number> = {};
    arr.forEach(function (t, i) { idx[t.id] = i; });
    return arr.slice().sort(function (a, b) {
      const oa = typeof a.order === 'number' ? a.order : idx[a.id];
      const ob = typeof b.order === 'number' ? b.order : idx[b.id];
      return oa - ob;
    });
  }

  function allDone(tasks: TaskShape[]) {
    return tasks.length > 0 && tasks.every(function (t) { return t.done; });
  }

  function isFirstDay(days: Record<string, DayShape>) {
    return Object.keys(days).length <= 1;
  }

  function dayStats(days: Record<string, DayShape>, key: string) {
    const d = days[key];
    if (!d || !d.tasks || !d.tasks.length) return { total: 0, done: 0, ratio: 0, exists: false };
    const done = d.tasks.filter(function (t) { return t.done; }).length;
    return { total: d.tasks.length, done: done, ratio: done / d.tasks.length, exists: true };
  }

  function lastKeys(activeDay: string, n: number) {
    const keys = [];
    for (let i = 0; i < n; i++) keys.push(shiftKey(activeDay, -i));
    return keys.reverse();
  }

  function streak(days: Record<string, DayShape>, activeDay: string) {
    let s = 0;
    let key = activeDay;
    let st = dayStats(days, key);
    if (!st.exists) key = shiftKey(key, -1);
    while (true) {
      const ds = dayStats(days, key);
      if (ds.exists && ds.total === ds.done) {
        s++;
        key = shiftKey(key, -1);
      } else {
        break;
      }
    }
    return s;
  }

  function greeting(now: Date, name: string) {
    const h = now.getHours();
    const suffix = name ? ', ' + name : '';
    if (h < 5) return 'Working late' + suffix + '?';
    if (h < 12) return 'Good morning' + suffix;
    if (h < 18) return 'Good afternoon' + suffix;
    return 'Good evening' + suffix;
  }

  function tombCf(days: Record<string, DayShape>, day: string, id: string): CarriedFrom | null {
    const pd = days[day];
    const tbs = pd && pd.tombstones;
    if (!tbs) return null;
    const tb = tbs.find(function (x) { return x && x.id === id; });
    return (tb && tb.cf) ? { day: tb.cf.day, id: tb.cf.id } : null;
  }

  function rootOf(t: TaskShape, days: Record<string, DayShape>, dayKey: string): string {
    let d = t.carriedFrom && t.carriedFrom.day;
    let id = t.carriedFrom && t.carriedFrom.id;
    for (let hops = 0; hops < 12 && d && id; hops++) {
      const pd = days[d];
      const parent = pd && (pd.tasks || []).find(function (x) { return x && x.id === id; });
      if (!parent) {
        // The parent task was postponed/deleted; its tombstone keeps the
        // chain alive so the copy still resolves to the same root.
        const cf = tombCf(days, d, id);
        if (cf) { d = cf.day; id = cf.id; continue; }
        return d + ':' + id;
      }
      if (!parent.carriedFrom) {
        return d + ':' + id;
      }
      d = parent.carriedFrom.day;
      id = parent.carriedFrom.id;
    }
    return (d && id) ? d + ':' + id : dayKey + ':' + t.id;
  }

  // Two devices can carry the same task over separately. Keep one copy: always the
  // smallest id, so that both devices keep the same one whatever their list order.
  // Tasks that merely share their text are separate tasks and are never touched.
  function dedupeDay(tasks: TaskShape[], days: Record<string, DayShape>, fallbackKey?: string): { tasks: TaskShape[]; dropped: boolean; droppedIds: string[]; trash: Record<string, TrashedItem> } {
    const roots = new Map<TaskShape, string>();
    const winners: Record<string, TaskShape> = {};
    tasks.forEach(function (t) {
      if (!t || !t.id) return;
      const root = rootOf(t, days, fallbackKey || '');
      roots.set(t, root);
      if (!winners[root] || t.id < winners[root].id) winners[root] = t;
    });
    const droppedIds: string[] = [];
    const trash: Record<string, TrashedItem> = {};
    const out = tasks.filter(function (t) {
      const winner = roots.has(t) ? winners[roots.get(t)!] : t;
      if (winner === t) return true;
      droppedIds.push(t.id);
      if (t.done && !winner.done) {
        winner.done = true;
        winner.doneAt = t.doneAt;
        winner.ts = { ...winner.ts, done: Math.max(winner.ts?.done || 0, t.ts?.done || 0) + 1 };
      }
      if (t.text !== winner.text) trash[t.id] = trashed(t);
      return false;
    });
    return { tasks: out, dropped: droppedIds.length > 0, droppedIds, trash };
  }

  /* ---------- Recently deleted ---------- */

  const TRASH_MS = 30 * 86400000;

  function trashed(t: TaskShape): TrashedItem {
    return { kind: 'task', text: t.text, done: !!t.done, estimate: t.estimate || 0 };
  }

  function trashList(days: Record<string, DayShape>, now: number): { day: string; id: string; deletedAt: number; item: TrashedItem }[] {
    const out: { day: string; id: string; deletedAt: number; item: TrashedItem }[] = [];
    Object.keys(days).forEach(function (key) {
      const live = new Set((days[key].tasks || []).map(function (t) { return t.id; }));
      (days[key].tombstones || []).forEach(function (tb) {
        if (tb && tb.t && !live.has(tb.id) && now - tb.deletedAt < TRASH_MS) out.push({ day: key, id: tb.id, deletedAt: tb.deletedAt, item: tb.t });
      });
    });
    return out.sort(function (a, b) { return b.deletedAt - a.deletedAt; });
  }

  function joinText(a: string, b: string): string {
    if (!a || b.includes(a)) return b;
    if (!b || a.includes(b)) return a;
    return a + '\n\n' + b;
  }

  function restoreTrash(days: Record<string, DayShape>, key: string, id: string, now: number): boolean {
    const day = days[key];
    const tb = day && (day.tombstones || []).find(function (x) { return x.id === id; });
    if (!day || !tb || !tb.t) return false;
    const at = Math.max(now, tb.deletedAt + 1);
    if (tb.t.kind === 'task') {
      day.tombstones = day.tombstones.filter(function (x) { return x.id !== id; });
      day.tasks.push({
        id, text: tb.t.text, done: tb.t.done, estimate: tb.t.estimate, order: day.tasks.length,
        carriedFrom: tb.cf || null, created: new Date(now).toISOString(), doneAt: tb.t.done ? tb.deletedAt : null, ts: { text: at }
      });
    } else {
      day[tb.t.kind] = joinText(day[tb.t.kind] || '', tb.t.text);
      // A newer tombstone without the text takes it out of the list on every device.
      day.tombstones = day.tombstones.map(function (x) { return x.id === id ? { id, deletedAt: at } : x; });
    }
    return true;
  }

  // Bring back whatever an earlier copy has and the current data lacks. Never removes or rewrites anything.
  function recoverMissing(days: Record<string, DayShape>, earlier: Record<string, DayShape>, now: number): number {
    const continued = new Set<string>();
    const live = new Set<string>();
    Object.keys(days).forEach(function (key) {
      (days[key].tasks || []).forEach(function (t) { live.add(t.id); if (t.carriedFrom) continued.add(t.carriedFrom.id); });
    });
    let count = 0;
    Object.keys(earlier).forEach(function (key) {
      const old = earlier[key];
      const day = days[key] || (days[key] = newDay());
      if (!day.tombstones) day.tombstones = [];
      (old.tasks || []).forEach(function (t) {
        if (live.has(t.id) || continued.has(t.id)) return;
        const tb = day.tombstones.find(function (x) { return x.id === t.id; });
        const copy: TaskShape = JSON.parse(JSON.stringify(t));
        copy.ts = { ...copy.ts, text: Math.max(now, (tb?.deletedAt || 0) + 1) };
        copy.order = day.tasks.length;
        day.tombstones = day.tombstones.filter(function (x) { return x.id !== t.id; });
        day.tasks.push(copy);
        count++;
      });
      (['note', 'reflection'] as const).forEach(function (field) {
        if (!day[field] && old[field]) { day[field] = old[field]; count++; }
      });
    });
    return count;
  }

  function carryCandidates(days: Record<string, DayShape>, activeDay: string): { day: string; task: TaskShape }[] {
    const todayTasks = days[activeDay] ? days[activeDay].tasks : [];
    const carried: Record<string, boolean> = {};
    todayTasks.forEach(function (t) {
      const r = rootOf(t, days, activeDay);
      if (r) carried[r] = true;
    });
    // dedupeDay collapses uncompleted same-text tasks within a day, so a
    // candidate whose text is already open in today would be bounced right
    // back — don't offer it.
    const openText: Record<string, boolean> = {};
    todayTasks.forEach(function (t) {
      if (t && !t.done && t.text) {
        const n = t.text.trim().toLowerCase();
        if (n) openText[n] = true;
      }
    });
    const past = Object.keys(days)
      .filter(function (k) { return k < activeDay; })
      .sort();
    // Latest instance per root (done or not): an older copy whose task was
    // carried forward is stale, and a chain whose newest copy is already
    // done is closed. Only a newest unfinished copy may be carried again.
    const latest: Record<string, { day: string; id: string; done: boolean }> = {};
    past.forEach(function (k) {
      (days[k].tasks || []).forEach(function (t) {
        if (!t) return;
        const r = rootOf(t, days, k);
        if (!r) return;
        latest[r] = { day: k, id: t.id, done: !!t.done };
      });
    });
    // A repeating task that already came back needs no catching up.
    const lastRepeat: Record<string, string> = {};
    Object.keys(days).filter(k => k <= activeDay).sort().forEach(function (k) {
      (days[k].tasks || []).concat((days[k].tombstones || []) as any).forEach(function (t) {
        if (t && t.id && t.id.startsWith('r~')) lastRepeat[repeatId(t.id)] = k;
      });
    });
    const res: { day: string; task: TaskShape }[] = [];
    past.slice().reverse().forEach(function (k) {
      (days[k].tasks || []).forEach(function (t) {
        if (!t || t.done || (lastRepeat[repeatId(t.id)] || '') > k) return;
        const r = rootOf(t, days, k);
        if (!r || carried[r]) return;
        if (t.text && openText[t.text.trim().toLowerCase()]) return;
        const top = latest[r];
        if (top && top.day === k && top.id === t.id && !top.done) res.push({ day: k, task: t });
      });
    });
    return res;
  }

  function migrate(p: any): AppState {
    const s: AppState = {
      settings: { resetHour: 0, theme: 'dark', sound: true, name: '' },
      days: {},
      onboarded: true
    };
    if (p.settings) {
      if (typeof p.settings.resetHour === 'number') s.settings.resetHour = p.settings.resetHour;
      if (typeof p.settings.theme === 'string') s.settings.theme = p.settings.theme;
      if (typeof p.settings.sound === 'boolean') s.settings.sound = p.settings.sound;
      if (p.settings.name) s.settings.name = p.settings.name;
    }
    Object.keys(p.days || {}).forEach(function (k) {
      const raw = p.days[k];
      if (!raw || typeof raw !== 'object') return;
      if (Array.isArray(raw)) {
        s.days[k] = { tasks: raw, note: '', focus: null, reflection: '', tombstones: [], fieldTs: {}, orderTs: 0 };
      } else {
        s.days[k] = {
          tasks: Array.isArray(raw.tasks) ? raw.tasks : [],
          note: raw.note || '',
          focus: raw.focus || null,
          reflection: raw.reflection || '',
          tombstones: Array.isArray(raw.tombstones) ? raw.tombstones : [],
          fieldTs: (raw.fieldTs && typeof raw.fieldTs === 'object') ? raw.fieldTs : {},
          orderTs: typeof raw.orderTs === 'number' ? raw.orderTs : 0
        };
      }
      const dd = dedupeDay(s.days[k].tasks, s.days, k);
      if (dd.dropped) {
        s.days[k].tasks = dd.tasks;
        if (!Array.isArray(s.days[k].tombstones)) s.days[k].tombstones = [];
        const at = Date.now();
        dd.droppedIds.forEach(function (id) {
          if (!s.days[k].tombstones.some(function (tb: any) { return tb && tb.id === id; })) {
            s.days[k].tombstones.push(dd.trash[id] ? { id: id, deletedAt: at, t: dd.trash[id] } : { id: id, deletedAt: at });
          }
        });
      }
    });
    if (p.repeats && typeof p.repeats === 'object') {
      s.repeats = {};
      Object.keys(p.repeats).forEach(function (id) {
        const r = p.repeats[id];
        if (r && typeof r.text === 'string' && Array.isArray(r.days)) s.repeats![id] = { text: r.text, days: r.days, from: String(r.from || ''), ts: +r.ts || 0 };
      });
    }
    if (typeof p.tomorrowTs === 'number') s.tomorrowTs = p.tomorrowTs;
    if (typeof p.nameTs === 'number') s.nameTs = p.nameTs;
    if (typeof p.resetHourTs === 'number') s.resetHourTs = p.resetHourTs;
    return s;
  }

  function isBackup(data: any): boolean {
    const plain = (v: any) => !!v && typeof v === 'object' && !Array.isArray(v);
    return plain(data) && plain(data.days) && Object.keys(data.days).every(key => {
      const day = data.days[key];
      const tasks = Array.isArray(day) ? day : plain(day) ? day.tasks ?? [] : null;
      return /^\d{4}-\d{2}-\d{2}$/.test(key) && Array.isArray(tasks) &&
        tasks.every((t: any) => plain(t) && typeof t.id === 'string' && typeof t.text === 'string');
    });
  }

  // Delete a whole day so that the deletion syncs: a missing day would simply be
  // restored from the cloud, so keep an empty one with a tombstone per task.
  function clearDay(day: DayShape, now: number): void {
    const gone = new Set(day.tasks.map(t => t.id));
    day.tombstones = (day.tombstones || []).filter(t => !gone.has(t.id))
      .concat(day.tasks.map(t => ({ id: t.id, deletedAt: now, cf: t.carriedFrom, t: trashed(t) })));
    (['note', 'reflection'] as const).forEach(kind => {
      if (day[kind]) day.tombstones.push({ id: kind + '-' + now, deletedAt: now, t: { kind, text: day[kind], done: false, estimate: 0 } });
    });
    day.tasks = [];
    day.note = '';
    day.reflection = '';
    day.focus = null;
  }

  // Reverse one user action, described by the days right before and right after
  // it. Anything that changed since — another edit, or a merge from another
  // device — is left alone.
  function undoChange(days: Record<string, DayShape>, before: Record<string, DayShape>, after: Record<string, DayShape>, now: number): void {
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    const byId = (day: DayShape | undefined) => new Map((day?.tasks || []).map(t => [t.id, t]));
    const fields = ['text', 'done', 'doneAt', 'estimate', 'carriedFrom', 'order'] as const;
    Array.from(new Set([...Object.keys(before), ...Object.keys(after)])).forEach(key => {
      if (same(before[key], after[key])) return;
      const day = days[key] || (days[key] = newDay());
      const old = byId(before[key]), acted = byId(after[key]);
      if (!Array.isArray(day.tombstones)) day.tombstones = [];

      // Created by the action: remove it, with a tombstone so sync cannot bring it back.
      acted.forEach((task, id) => {
        if (old.has(id)) return;
        day.tasks = day.tasks.filter(t => t.id !== id);
        if (!day.tombstones.some(t => t.id === id)) day.tombstones.push({ id, deletedAt: now, cf: task.carriedFrom });
      });

      (before[key]?.tasks || []).forEach((task, index) => {
        const then = acted.get(task.id);
        const current = day.tasks.find(t => t.id === task.id);
        if (!then) {
          // Removed by the action: restore it, newer than any tombstone already synced.
          if (current) return;
          const tomb = day.tombstones.find(t => t.id === task.id);
          day.tombstones = day.tombstones.filter(t => t.id !== task.id);
          const restored: TaskShape = JSON.parse(JSON.stringify(task));
          restored.ts = { ...restored.ts, text: Math.max(now, (tomb?.deletedAt || 0) + 1) };
          day.tasks.splice(Math.min(index, day.tasks.length), 0, restored);
          return;
        }
        if (!current) return;
        fields.forEach(field => {
          if (!same(task[field], then[field]) && same(current[field], then[field])) (current as any)[field] = task[field];
        });
      });

      const focusBefore = before[key]?.focus || null, focusAfter = after[key]?.focus || null;
      if (focusBefore !== focusAfter && (day.focus || null) === focusAfter) day.focus = focusBefore;
    });
  }

  const root: any = typeof window !== 'undefined' ? window : global;

  root.Logic = {
    stampLocalChanges,
    pad,
    currentMonth,
    calKey,
    shiftKey,
    currentDayKey,
    dayLabel,
    fullDateLabel,
    newDay,
    uid,
    parseEstimate,
    fmtEstimate,
    fmtTime,
    timerStroke,
    orderedTasks,
    allDone,
    isFirstDay,
    dayStats,
    lastKeys,
    streak,
    greeting,
    rootOf,
    tombCf,
    dedupeDay,
    carryCandidates,
    migrate,
    undoChange,
    withoutEstimate,
    repeatId,
    repeatsOn,
    plantRepeats,
    clearDay,
    trashed,
    trashList,
    restoreTrash,
    recoverMissing,
    joinText,
    TRASH_MS,
    isBackup
  };

  if (typeof module !== 'undefined' && (module as any).exports) {
    (module as any).exports = root.Logic;
  }
})();
