(function () {
  'use strict';

function newDay(): DayShape {
  return { tasks: [], note: '', focus: null, reflection: '', tombstones: [], fieldTs: {}, orderTs: 0 };
}

interface SyncState {
  code: string;
  hash: string;
  paired: boolean;
}

interface ArchiveMap {
  [quarter: string]: Record<string, DayShape>;
}

const SYNC_KEY = 'daily-fresh-sync-v1';
const STORAGE_KEY = 'daily-fresh-state-v2';
const LOG_KEY = 'daily-fresh-sync-log-v1';
const MAX_LOG = 200;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const FIELDS: Array<'done' | 'text' | 'carriedFrom' | 'estimate' | 'order'> =
  ['done', 'text', 'carriedFrom', 'estimate', 'order'];
const OPEN_DOC = 'open';
const ARCHIVE_COL = 'archive';
const RECENT_DAYS = 31;
const DAY_MS = 86400000;

let app: any = null;
let auth: any = null;
let db: any = null;
let user: any = null;
let metaRef: any = null;
let openDoc: any = null;
let archiveCol: any = null;
let unsubs: Array<() => void> = [];
let remoteOpenDays: Record<string, DayShape> = {};
let remoteArchives: ArchiveMap = {};
let remoteMeta: RemoteMeta | null = null;
let pushTimer: number | null = null;
let initialized = false;
let onRemoteCb: (() => void) | null = null;
let onStatusCb: (() => void) | null = null;
let initError: string | null = null;
let syncLog: SyncLogEntry[] | null = null;
let dirty = false;
let localRevision = 0;
let flushing = false;
let lastNotifiedState = '';
let syncEpoch = 0;
let listenerRetryTimer: number | null = null;
const pendingBySource = { open: false, archive: false, meta: false };
const listenerErrors: Record<string, string> = {};

function markDirty(): void { dirty = true; localRevision++; }
function isOnline(): boolean { return syncState.online !== false && (typeof navigator === 'undefined' || navigator.onLine !== false); }
function updatePending(source: keyof typeof pendingBySource, pending: boolean): void {
  pendingBySource[source] = pending;
  pendingSyncWrites = Object.values(pendingBySource).some(Boolean);
}
function syncFailure(): string | null { return Object.values(listenerErrors)[0] || syncError; }
function listenerFailed(source: string, err: any): void {
  listenerErrors[source] = (err && err.message) ? err.message : String(err);
  logEvent('snapshot-error', listenerErrors[source]);
  if (!listenerRetryTimer) listenerRetryTimer = setTimeout(() => {
    listenerRetryTimer = null;
    if (isPaired()) runInitChain();
  }, 30000);
  notifyStatus();
}
let syncError: string | null = null;
let syncState: any = { online: true };
let pushAt = 0;
let flushAttempt = 0;
let flushFailures = 0;
let healTries = 0;
let lastFlushTs = 0;

/* ================= Server contact tracking ================= */

const STALE_MS = 60000;
const HEARTBEAT_MS = 30000;
const PUSH_TIMEOUT_MS = 20000;
const MAX_HEAL_TRIES = 3;
let lastContact = 0;
let pendingSyncWrites = false;

type SyncStatusState = 'off' | 'synced' | 'pending' | 'error' | 'stale';

function statusState(input: {
  st: SyncState | null;
  ready: boolean;
  error: string | null;
  online: boolean;
  lastContact: number;
  dirty: boolean;
  pending: boolean;
  pushAt: number;
  now: number;
}): SyncStatusState {
  const { st, ready, error, online, lastContact: contact, dirty, pending, pushAt, now } = input;
  if (!st || !st.paired || !ready) return 'off';
  if (error) return 'error';
  if (online === false) return 'stale';
  const fresh = contact > 0 && now - contact <= STALE_MS;
  if (!fresh) return 'stale';
  if (dirty || pending || pushAt > 0) return 'pending';
  return 'synced';
}

function touch(): void {
  lastContact = Date.now();
  syncError = null;
  notifyStatus();
}

function heartbeat(): void {
  if (!isPaired() || !initialized) return;
  metaRef.get({ source: 'server' }).then(() => { touch(); }).catch(() => { notifyStatus(); });
}

/* ================= Hash ================= */

function cyrb53(str: string, seed: number): string {
  let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(36) + '-' + (h1 >>> 0).toString(36);
}

function hashCode(code: string): string {
  return cyrb53(code, 7) + '-' + cyrb53(code, 19);
}

/* ================= Storage ================= */

function getSync(): SyncState | null {
  if (!syncState.state) {
    try { syncState.state = JSON.parse(localStorage.getItem(SYNC_KEY) || 'null'); } catch (e) { syncState.state = null; }
  }
  return syncState.state as SyncState | null;
}

function setSyncState(s: SyncState | null): void {
  syncState.state = s;
  try { localStorage.setItem(SYNC_KEY, JSON.stringify(s)); } catch (e) {}
}

function readLocal(): AppState | null {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null') as AppState | null; } catch (e) { return null; }
}

function writeLocal(s: AppState): boolean {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(s)); return true; } catch (e) { return false; }
}

/* ================= Sync log ================= */

function readSyncLog(): SyncLogEntry[] {
  if (!syncLog) {
    try { syncLog = JSON.parse(localStorage.getItem(LOG_KEY) || 'null') as SyncLogEntry[] | null; } catch (e) { syncLog = null; }
    if (!syncLog) syncLog = [];
  }
  return syncLog;
}

function logEvent(type: string, msg: string, data?: unknown): void {
  const entry: SyncLogEntry = { t: Date.now(), type, msg };
  if (data !== undefined) entry.d = data;
  const log = readSyncLog();
  log.push(entry);
  if (log.length > MAX_LOG) log.splice(0, log.length - MAX_LOG);
  try { localStorage.setItem(LOG_KEY, JSON.stringify(log)); } catch (e) {}
  const st = getSync();
  // The cloud copy exists for troubleshooting; routine events would only eat into the write quota.
  if (/error|retry|migrate/.test(type) && db && st && st.paired) {
    try {
      db.collection('users/' + st.hash + '/logs').add(entry).catch(function () {});
    } catch (e) {}
  }
}

function isPaired(): boolean {
  const st = getSync();
  return !!(st && st.paired && db);
}

/* ================= Utils ================= */

function copyObj(o: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  Object.keys(o || {}).forEach((k) => { out[k] = o[k]; });
  return out;
}

function deepEq(a: any, b: any): boolean {
  if (a === b) return true;
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a), kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (let i = 0; i < ka.length; i++) {
      if (!(ka[i] in b) || !deepEq(a[ka[i]], b[ka[i]])) return false;
    }
    return true;
  }
  return false;
}

function cloneTask(t: TaskShape): TaskShape {
  return {
    id: t.id,
    text: t.text,
    done: !!t.done,
    estimate: t.estimate || 0,
    order: typeof t.order === 'number' ? t.order : 0,
    carriedFrom: t.carriedFrom ? { day: t.carriedFrom.day, id: t.carriedFrom.id } : null,
    created: t.created || new Date().toISOString(),
    doneAt: t.doneAt || null,
    ts: t.ts ? copyObj(t.ts) : null
  };
}

function normDay(d: DayShape): DayShape {
  if (!d.tombstones) d.tombstones = [];
  if (!d.fieldTs) d.fieldTs = {};
  if (!d.orderTs) d.orderTs = 0;
  (d.tasks || []).forEach((t) => { if (!t.ts) t.ts = {}; });
  return d;
}

function maxTs(ts: TsMap | null): number {
  let m = 0;
  Object.keys(ts || {}).forEach((k) => { if ((ts as TsMap)[k] > m) m = (ts as TsMap)[k]; });
  return m;
}

function tombstoneOf(list: Tombstone[], id: string): Tombstone | null {
  for (let i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
  return null;
}

function cloneCf(cf: CarriedFrom | null | undefined): CarriedFrom | null {
  return cf ? { day: cf.day, id: cf.id } : null;
}

function tombOut(t: Tombstone): Tombstone {
  // Optional fields are left out when empty: Firestore rejects undefined.
  const out: Tombstone = { id: t.id, deletedAt: t.deletedAt };
  if (t.cf) out.cf = cloneCf(t.cf);
  if (t.t && Date.now() - t.deletedAt < Logic.TRASH_MS) out.t = { kind: t.t.kind, text: t.t.text, done: !!t.t.done, estimate: t.t.estimate || 0 };
  return out;
}

function mergeTombstones(a: Tombstone[] | undefined, b: Tombstone[] | undefined): Tombstone[] {
  const byId: Record<string, Tombstone> = {};
  (a || []).concat(b || []).forEach((t) => {
    if (!t || !t.id) return;
    const cur = byId[t.id];
    // Newest deletion wins; on a tie keep the chain link and the restorable copy from either side.
    if (!cur || t.deletedAt > cur.deletedAt) byId[t.id] = tombOut(t);
    else if (t.deletedAt === cur.deletedAt) byId[t.id] = tombOut({ ...t, cf: cur.cf || t.cf, t: cur.t || t.t });
  });
  return Object.keys(byId).sort().map((id) => byId[id]);
}

function isTombstoned(list: Tombstone[], id: string, ts: TsMap | null): boolean {
  const t = tombstoneOf(list, id);
  return !!t && t.deletedAt > maxTs(ts);
}

/* ================= Merge engine ================= */

// Same timestamp, different value: every device must pick the same side.
function remoteWins(localTs: number, remoteTs: number, local: unknown, remote: unknown): boolean {
  if (localTs !== remoteTs) return remoteTs > localTs;
  return canon(remote) > canon(local);
}

function mergeTask(lt: TaskShape, rt: TaskShape): { task: TaskShape; changed: boolean } {
  let changed = false;
  const out = cloneTask(lt);
  const lts = lt.ts || {};
  const rts = rt.ts || {};
  FIELDS.forEach((f) => {
    // Position ties are settled by the day's orderTs, not here.
    if (f === 'order' ? (rts[f] || 0) > (lts[f] || 0) : remoteWins(lts[f] || 0, rts[f] || 0, lt[f] ?? null, rt[f] ?? null)) {
      if (f === 'done') out.doneAt = rt.doneAt || null;
      if (f === 'carriedFrom') {
        out.carriedFrom = rt.carriedFrom ? { day: rt.carriedFrom.day, id: rt.carriedFrom.id } : null;
      } else {
        // per-field newest-wins; the union of fields is primitive-typed, so a cast is safe here
        (out as any)[f] = rt[f];
      }
      changed = true;
    }
  });
  if (!out.ts) out.ts = {};
  Object.keys(rts).forEach((k) => {
    if ((rts[k] || 0) > ((out.ts as TsMap)[k] || 0)) (out.ts as TsMap)[k] = rts[k];
  });
  return { task: out, changed };
}

function mergeDay(local: DayShape, remote: DayShape): { day: DayShape; changed: boolean } {
  let changed = false;
  const day: DayShape = {
    tasks: (local.tasks || []).map(cloneTask),
    note: local.note || '',
    focus: local.focus || null,
    reflection: local.reflection || '',
    tombstones: mergeTombstones(local.tombstones, remote.tombstones),
    fieldTs: copyObj(local.fieldTs || {}),
    orderTs: local.orderTs || 0
  };
  const rft = remote.fieldTs || {};
  (['note', 'focus', 'reflection'] as Array<'note' | 'focus' | 'reflection'>).forEach((f) => {
    if (remoteWins(day.fieldTs[f] || 0, rft[f] || 0, day[f] || '', remote[f] || '')) {
      day[f] = remote[f] || '';
      day.fieldTs[f] = rft[f] || 0;
      changed = true;
    }
  });

  const localById: Record<string, TaskShape> = {};
  day.tasks.forEach((t) => { localById[t.id] = t; });
  const remoteById: Record<string, TaskShape> = {};
  (remote.tasks || []).forEach((t) => { remoteById[t.id] = t; });

  const out: TaskShape[] = [];
  day.tasks.forEach((lt) => {
    const rt = remoteById[lt.id];
    if (rt) {
      const m = mergeTask(lt, rt);
      if (m.changed) changed = true;
      out.push(m.task);
    } else {
      out.push(lt);
    }
  });
  (remote.tasks || []).forEach((rt) => {
    if (localById[rt.id]) return;
    if (isTombstoned(day.tombstones, rt.id, rt.ts)) return;
    out.push(cloneTask(rt));
    changed = true;
  });
  const pruned: TaskShape[] = [];
  out.forEach((t) => {
    if (isTombstoned(day.tombstones, t.id, t.ts)) { changed = true; return; }
    pruned.push(t);
  });
  day.tasks = pruned;
  if (day.focus && !pruned.some((t) => { return t.id === day.focus; })) {
    day.focus = null;
    changed = true;
  }
  if ((remote.orderTs || 0) > day.orderTs) {
    const pos: Record<string, number> = {};
    (remote.tasks || []).forEach((rt, i) => { pos[rt.id] = i; });
    day.tasks.sort((a, b) => {
      const pa = pos[a.id], pb = pos[b.id];
      if (pa === undefined && pb === undefined) return 0;
      if (pa === undefined) return 1;
      if (pb === undefined) return -1;
      return pa - pb;
    });
    day.orderTs = remote.orderTs;
    changed = true;
  }
  return { day, changed };
}

function mergeMeta(state: AppState, rm: RemoteMeta): { tomorrow: { id: string; text: string }[]; changed: boolean } {
  let changed = false;
  let tomorrow = state.tomorrow || [];
  const rts = rm.tomorrowTs || 0;
  if (rts > (state.tomorrowTs || 0)) {
    tomorrow = (rm.tomorrow || []).map((t) => { return { id: t.id, text: t.text }; });
    state.tomorrowTs = rts;
    changed = true;
  }
  if ((rm.nameTs || 0) > (state.nameTs || 0) && typeof rm.name === 'string') {
    state.settings = state.settings || { resetHour: 0, theme: 'dark', sound: true, name: '' };
    state.settings.name = rm.name;
    state.nameTs = rm.nameTs;
    changed = true;
  }
  if ((rm.resetHourTs || 0) > (state.resetHourTs || 0) && typeof rm.resetHour === 'number') {
    state.settings = state.settings || { resetHour: 0, theme: 'dark', sound: true, name: '' };
    state.settings.resetHour = rm.resetHour;
    state.resetHourTs = rm.resetHourTs;
    changed = true;
  }
  Object.keys(rm.repeats || {}).forEach((id) => {
    const mine = (state.repeats || {})[id], theirs = rm.repeats![id];
    if (mine && !remoteWins(mine.ts, theirs.ts, mine, theirs)) return;
    state.repeats = { ...state.repeats, [id]: { ...theirs, days: theirs.days.slice() } };
    changed = true;
  });
  return { tomorrow, changed };
}

/* ================= V3 layout helpers ================= */

function dayKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + dd;
}

function quarterKey(day: string): string {
  const y = day.slice(0, 4);
  const m = parseInt(day.slice(5, 7), 10);
  return y + '-Q' + (Math.floor((m - 1) / 3) + 1);
}

function isRecentDay(day: string, now: number): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return true;
  const begin = new Date(now - (RECENT_DAYS - 1) * DAY_MS);
  return day >= dayKey(begin);
}

function buildOpen(state: AppState, now: number): Record<string, DayShape> {
  const out: Record<string, DayShape> = {};
  Object.keys(state.days || {}).forEach((k) => {
    if (isRecentDay(k, now)) out[k] = normDay(state.days[k]);
  });
  return out;
}

function buildPushBundle(state: AppState, remote: Record<string, DayShape>, now: number): Record<string, DayShape> {
  const out: Record<string, DayShape> = {};
  Object.keys(state.days || {}).forEach((k) => {
    if (!isRecentDay(k, now)) return;
    out[k] = pushDay(normDay(state.days[k]), remote[k] || null, now);
  });
  Object.keys(remote || {}).forEach((k) => {
    if (!isRecentDay(k, now)) return;
    if (!out[k]) out[k] = remote[k];
  });
  return out;
}

function canon(o: any): string {
  if (o === null || o === undefined) return 'null';
  if (typeof o !== 'object') return JSON.stringify(o);
  if (Array.isArray(o)) return '[' + o.map(canon).join(',') + ']';
  const ks = Object.keys(o).sort();
  return '{' + ks.map((k) => { return JSON.stringify(k) + ':' + canon(o[k]); }).join(',') + '}';
}

function fingerprint(days: Record<string, DayShape>): string {
  const keys = Object.keys(days || {}).sort();
  const parts = keys.map((k) => { return k + ':' + canon(days[k]); });
  const s = parts.join(';');
  return cyrb53(s, 11) + '-' + cyrb53(s, 23);
}

function planSweep(state: AppState, remoteArchivesIn: ArchiveMap, now: number): ArchiveMap {
  const plan: ArchiveMap = {};
  Object.keys(state.days || {}).forEach((k) => {
    if (isRecentDay(k, now)) return;
    const local = normDay(state.days[k]);
    const q = quarterKey(k);
    const arch = remoteArchivesIn[q] || {};
    const remoteDay = arch[k];
    const pushDoc = pushDay(local, remoteDay || null, now);
    if (!remoteDay || !deepEq(pushDoc, remoteDay)) {
      if (!plan[q]) plan[q] = {};
      plan[q][k] = pushDoc;
    }
  });
  return plan;
}

function planMigration(legacyDays: Record<string, DayShape>, now: number): {
  openDays: Record<string, DayShape>;
  archives: ArchiveMap;
} {
  const openDays: Record<string, DayShape> = {};
  const archives: ArchiveMap = {};
  Object.keys(legacyDays || {}).forEach((k) => {
    const day = normDay(legacyDays[k]);
    if (isRecentDay(k, now)) {
      openDays[k] = day;
    } else {
      const q = quarterKey(k);
      if (!archives[q]) archives[q] = {};
      archives[q][k] = day;
    }
  });
  return { openDays, archives };
}

// Does this device hold anything the cloud copy lacks?
function dayBehind(local: DayShape, remote: DayShape | undefined): boolean {
  const r = remote || newDay();
  const newer = (lt: number | undefined, rt: number | undefined, l: unknown, v: unknown) =>
    (lt || 0) > (rt || 0) || ((lt || 0) === (rt || 0) && canon(l) > canon(v));
  if ((['note', 'focus', 'reflection'] as const).some((f) => newer(local.fieldTs?.[f], r.fieldTs?.[f], local[f] || '', r[f] || '') && (local[f] || '') !== (r[f] || ''))) return true;
  if ((local.tombstones || []).some((t) => {
    const rt = tombstoneOf(r.tombstones || [], t.id);
    return !rt ? !(r.tasks || []).every((x) => x.id !== t.id) || !!t.t || !!t.cf : t.deletedAt > rt.deletedAt;
  })) return true;
  const remoteTasks: Record<string, TaskShape> = {};
  (r.tasks || []).forEach((t) => { remoteTasks[t.id] = t; });
  return (local.tasks || []).some((t) => taskBehind(t, remoteTasks[t.id]) && !isTombstoned(r.tombstones || [], t.id, t.ts));
}

function taskBehind(local: TaskShape, remote: TaskShape | undefined): boolean {
  if (!remote) return true;
  return FIELDS.some((f) => f !== 'order' && !deepEq(local[f] ?? null, remote[f] ?? null) &&
    !remoteWins((local.ts || {})[f] || 0, (remote.ts || {})[f] || 0, local[f] ?? null, remote[f] ?? null));
}

function cloudBehind(state: AppState, now: number): boolean {
  if (Object.keys(state.repeats || {}).some((id) => state.repeats![id].ts > (remoteMeta?.repeats?.[id]?.ts || 0))) return true;
  return Object.keys(state.days || {}).some((k) => dayBehind(state.days[k],
    isRecentDay(k, now) ? remoteOpenDays[k] : (remoteArchives[quarterKey(k)] || {})[k]));
}

/* ================= Text written on two devices at once ================= */

// The timestamp of the last cloud note/reflection this device took in, per day.
// Text changed both here and there since then is joined instead of dropped.
type Bases = Record<string, number>;
const BASE_KEY = 'daily-fresh-sync-base-v1';
const ownText = new Set<string>();

function readBases(): Bases {
  try { return JSON.parse(localStorage.getItem(BASE_KEY) || 'null') || {}; } catch (e) { return {}; }
}

function joinConcurrentText(key: string, local: DayShape, remote: DayShape, bases: Bases): boolean {
  let changed = false;
  if (!local.fieldTs) local.fieldTs = {};
  (['note', 'reflection'] as const).forEach((f) => {
    const id = key + '|' + f;
    const rts = (remote.fieldTs || {})[f] || 0;
    const lts = local.fieldTs[f] || 0;
    const base = bases[id];
    if (base !== undefined && rts <= base) return;
    bases[id] = rts;
    if (base === undefined || lts <= base || lts === rts || ownText.has(id + '|' + rts)) return;
    const older = lts < rts ? local[f] : remote[f];
    const newer = lts < rts ? remote[f] : local[f];
    const joined = Logic.joinText(newer || '', older || '');
    if (joined === (local[f] || '') && lts > rts) return;
    local[f] = joined;
    local.fieldTs[f] = Math.max(lts, rts) + (joined === (remote[f] || '') && rts > lts ? 0 : 1);
    changed = true;
  });
  return changed;
}

/* ================= Remote apply ================= */

function applyDaysToLocal(state: AppState, days: Record<string, DayShape>, bases: Bases): { changed: boolean; normalized: boolean } {
  let changed = false;
  let normalized = false;
  Object.keys(days || {}).forEach((k) => {
    let local = state.days[k];
    if (!local) local = state.days[k] = newDay();
    if (joinConcurrentText(k, local, days[k], bases)) changed = true;
    const r = mergeDay(local, days[k]);
    if (r.changed) { state.days[k] = r.day; changed = true; }
    const dd = dedupeDay(state.days[k].tasks, state.days);
    if (dd.dropped) {
      state.days[k].tasks = dd.tasks;
      if (!Array.isArray(state.days[k].tombstones)) state.days[k].tombstones = [];
      const at = Date.now();
      dd.droppedIds.forEach((id) => {
        if (!state.days[k].tombstones.some((tb: any) => tb && tb.id === id)) {
          state.days[k].tombstones.push(dd.trash[id] ? { id: id, deletedAt: at, t: dd.trash[id] } : { id: id, deletedAt: at });
        }
      });
      changed = true;
      normalized = true;
    }
  });
  return { changed, normalized };
}

function dedupeDay(tasks: TaskShape[], days: Record<string, DayShape>): { tasks: TaskShape[]; dropped: boolean; droppedIds: string[]; trash: Record<string, TrashedItem> } {
  return Logic.dedupeDay(tasks, days, '');
}

// Merge the last known cloud state into a local state, in place.
function mergeCloud(state: AppState, open: Record<string, DayShape>, archives: ArchiveMap, meta: RemoteMeta | null, bases: Bases): boolean {
  if (!state.days) state.days = {};
  if (!state.settings) state.settings = { resetHour: 0, theme: 'dark', sound: true, name: '' };
  let changed = false;
  // Archives first: a day that is still in the open bundle has its newest version there.
  Object.keys(archives).forEach((q) => { if (applyDaysToLocal(state, archives[q] || {}, bases).changed) changed = true; });
  if (applyDaysToLocal(state, open, bases).changed) changed = true;
  if (meta) {
    const m = mergeMeta(state, meta);
    if (m.changed) { state.tomorrow = m.tomorrow; changed = true; }
  }
  return changed;
}

function applyRemote(): void {
  const state = readLocal();
  if (!state) return;
  const bases = readBases();
  const before = JSON.stringify(bases);
  const changed = mergeCloud(state, remoteOpenDays, remoteArchives, remoteMeta, bases);
  if (changed) {
    if (!writeLocal(state)) { logEvent('apply-error', 'could not store remote changes on this device'); return; }
    logEvent('apply', 'merged remote changes into local');
  }
  if (JSON.stringify(bases) !== before) try { localStorage.setItem(BASE_KEY, JSON.stringify(bases)); } catch (e) {}
  if (changed && onRemoteCb) onRemoteCb();
  // Something here never reached the cloud, or another device overwrote it: send it again.
  if (!cloudBehind(state, Date.now())) healTries = 0;
  else if (!dirty && !flushing && healTries < MAX_HEAL_TRIES) {
    healTries++;
    logEvent('heal', 'cloud is missing local changes');
    markDirty();
    retryFlush();
  }
}

/* ================= Push ================= */

function pushDay(day: DayShape, remote: DayShape | null, now: number): DayShape {
  const rtsMap: Record<string, TaskShape> = {};
  ((remote && remote.tasks) || []).forEach((rt) => { rtsMap[rt.id] = rt; });
  const rTombMap: Record<string, number> = {};
  ((remote && remote.tombstones) || []).forEach((tb) => { if (tb && tb.id) rTombMap[tb.id] = tb.deletedAt; });
  const localOrderTs = day.orderTs || 0;
  const remoteOrderTs = (remote && remote.orderTs) || 0;
  const localIds = (day.tasks || []).map((t) => { return t.id; });
  const remoteIds = ((remote && remote.tasks) || []).map((t) => { return t.id; });
  const ordersDiffer = localIds.length !== remoteIds.length ||
    localIds.some((id, i) => { return id !== remoteIds[i]; });
  const tasks = (day.tasks || [])
    .filter((t) => {
      if (!(t.id in rTombMap)) return true;
      // A remote tombstone blocks re-push of stale copies (ts older than the
      // deletion), but a task whose ts is newer than the tombstone — a
      // deliberate undo — must go through, matching mergeDay's isTombstoned rule.
      return maxTs(t.ts || {}) > rTombMap[t.id];
    })
    .map((t) => {
    const rt = rtsMap[t.id];
    const ts: TsMap = copyObj(t.ts || {});
    FIELDS.forEach((f) => {
      if (f === 'order') {
        if (!rt) {
          ts[f] = ts[f] || now;
        } else if (deepEq(t[f], rt[f])) {
          ts[f] = Math.max(ts[f] || 0, (rt.ts && rt.ts[f]) || 0);
        } else if (localOrderTs > remoteOrderTs) {
          ts[f] = now;
        } else {
          ts[f] = (rt.ts && rt.ts[f]) || now;
        }
        return;
      }
      if (rt && deepEq(t[f], rt[f])) {
        ts[f] = Math.max(ts[f] || 0, (rt.ts && rt.ts[f]) || 0);
      } else {
        ts[f] = ts[f] || now;
      }
    });
    const out = cloneTask(t);
    out.ts = ts;
    return out;
  });
  const doc: DayShape = {
    tasks,
    tombstones: mergeTombstones(day.tombstones, (remote && remote.tombstones) || undefined),
    note: day.note || '',
    focus: day.focus || null,
    reflection: day.reflection || '',
    fieldTs: copyObj(day.fieldTs || {}),
    orderTs: Math.max(localOrderTs, remoteOrderTs)
  };
  if (remote && localOrderTs === remoteOrderTs && ordersDiffer) doc.orderTs = now;
  (['note', 'focus', 'reflection'] as Array<'note' | 'focus' | 'reflection'>).forEach((f) => {
    if (remote && deepEq(day[f] || '', remote[f] || '')) {
      doc.fieldTs[f] = Math.max(doc.fieldTs[f] || 0, (remote.fieldTs && remote.fieldTs[f]) || 0);
    } else {
      // An empty field that was never edited must not outrank text written elsewhere.
      doc.fieldTs[f] = doc.fieldTs[f] || (day[f] ? now : 0);
    }
  });
  return doc;
}

function readLocalMeta(state: AppState, now: number, rm?: RemoteMeta | null): RemoteMeta {
  rm = rm || remoteMeta || undefined;
  const st = getSync();
  const lm: RemoteMeta = {
    owner: st ? st.hash : '',
    name: '',
    nameTs: 0,
    resetHour: 0,
    resetHourTs: 0,
    tomorrow: [],
    tomorrowTs: 0,
    schema: 'v3'
  };
  if (state.repeats) lm.repeats = state.repeats;
  const localName = (state.settings && state.settings.name) || '';
  if (rm && typeof rm.name === 'string' && rm.name === localName) {
    lm.name = rm.name;
    lm.nameTs = rm.nameTs || 0;
  } else {
    lm.name = localName;
    lm.nameTs = state.nameTs || now;
  }
  const localReset = (state.settings && typeof state.settings.resetHour === 'number') ? state.settings.resetHour : 0;
  if (rm && typeof rm.resetHour === 'number' && rm.resetHour === localReset) {
    lm.resetHour = rm.resetHour;
    lm.resetHourTs = rm.resetHourTs || 0;
  } else {
    lm.resetHour = localReset;
    lm.resetHourTs = state.resetHourTs || now;
  }
  const localTomorrow = (state.tomorrow || []).map((t) => { return { id: t.id, text: t.text }; });
  const remoteTomorrow = (rm && rm.tomorrow || []).map((t) => { return { id: t.id, text: t.text }; });
  if (rm && deepEq(localTomorrow, remoteTomorrow)) {
    lm.tomorrow = remoteTomorrow;
    lm.tomorrowTs = rm.tomorrowTs || 0;
  } else {
    lm.tomorrow = localTomorrow;
    lm.tomorrowTs = state.tomorrowTs || now;
  }
  return lm;
}

// The only path to the cloud: read the current cloud copy, merge it with this
// device and write the result, all in one server transaction. If another device
// writes in between, the server refuses and the merge runs again on its version.
function flush(): Promise<boolean> {
  if (!isPaired() || !initialized || flushing || !isOnline()) return Promise.resolve(false);
  const st = getSync();
  if (!st || !readLocal()) return Promise.resolve(false);
  const epoch = syncEpoch;
  const attempt = ++flushAttempt;
  let revision = localRevision;
  let sent: { open: Record<string, DayShape>; archives: ArchiveMap; meta: RemoteMeta } | null = null;
  flushing = true;
  pushAt = lastFlushTs = Date.now();
  if (pushTimer) { clearTimeout(pushTimer); pushTimer = null; }
  notifyStatus();

  const work = db.runTransaction(async (tx: any) => {
    const openSnap = await tx.get(openDoc);
    const metaSnap = await tx.get(metaRef);
    const cloudOpen: Record<string, DayShape> = (openSnap.exists && openSnap.data().days) || {};
    const cloudMeta: RemoteMeta | null = metaSnap.exists ? metaSnap.data() as RemoteMeta : null;
    const now = Date.now();
    // Days leaving the open bundle move to their archive in this same transaction.
    const aged = new Set(Object.keys(cloudOpen).filter((k) => !isRecentDay(k, now)).map(quarterKey));
    const local = readLocal();
    if (local) Object.keys(local.days || {}).forEach((k) => {
      if (!isRecentDay(k, now) && dayBehind(local.days[k], (remoteArchives[quarterKey(k)] || {})[k])) aged.add(quarterKey(k));
    });
    const cloudArchives: ArchiveMap = {};
    for (const q of Array.from(aged)) {
      const snap = await tx.get(archiveRef(st, q));
      cloudArchives[q] = (snap.exists && snap.data().days) || {};
    }

    // Read this device last, so edits made during the reads are included.
    const state = readLocal();
    if (!state) throw new Error('no-local-state');
    revision = localRevision;
    mergeCloud(state, cloudOpen, cloudArchives, cloudMeta, readBases());
    const open = buildPushBundle(state, cloudOpen, now);
    const meta = readLocalMeta(state, now, cloudMeta);
    const plan = planSweep(state, cloudArchives, now);
    const archives: ArchiveMap = {};
    Object.keys(cloudArchives).forEach((q) => { archives[q] = { ...cloudArchives[q], ...(plan[q] || {}) }; });

    if (!openSnap.exists || fingerprint(open) !== fingerprint(cloudOpen)) tx.set(openDoc, { days: open });
    if (!cloudMeta || canon({ ...cloudMeta, ...meta }) !== canon(cloudMeta)) tx.set(metaRef, meta, { merge: true });
    Object.keys(cloudArchives).forEach((q) => { if (plan[q]) tx.set(archiveRef(st, q), { days: plan[q] }, { merge: true }); });
    Object.keys(open).forEach((k) => (['note', 'reflection'] as const).forEach((f) => {
      const ts = open[k].fieldTs[f];
      if (ts && state.days[k] && ts === readLocal()?.days?.[k]?.fieldTs?.[f]) ownText.add(k + '|' + f + '|' + ts);
    }));
    sent = { open, archives, meta };
  });
  // A suspended phone can leave a request hanging. A late commit is still safe: it is a merge.
  const timeout = new Promise((_, reject) => { setTimeout(() => reject(new Error('timeout')), PUSH_TIMEOUT_MS); });

  return Promise.race([work, timeout]).then(() => {
    if (epoch !== syncEpoch || attempt !== flushAttempt || !sent) return false;
    dirty = localRevision !== revision;
    flushFailures = 0;
    pushAt = 0;
    flushing = false;
    remoteOpenDays = sent.open;
    remoteMeta = sent.meta;
    remoteArchives = { ...remoteArchives, ...sent.archives };
    logEvent('flush-ok', Object.keys(sent.open).length + ' days');
    touch();
    applyRemote();
    if (dirty) retryFlush();
    return true;
  }).catch((e: any) => {
    if (epoch !== syncEpoch || attempt !== flushAttempt) return false;
    const msg = (e && e.message) ? e.message : String(e);
    flushing = false;
    pushAt = 0;
    markDirty();
    flushFailures++;
    // Being out of reach is not a failure: the change waits here and goes out on reconnect.
    const unreachable = !isOnline() || /timeout|offline|unavailable|deadline|network/i.test(((e && e.code) || '') + ' ' + msg);
    if (!unreachable) syncError = msg;
    logEvent(unreachable ? 'flush-wait' : 'flush-error', msg);
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(flush, Math.min(30000, 1000 * Math.pow(2, flushFailures)));
    notifyStatus();
    return false;
  });
}

function archiveRef(st: SyncState, quarter: string): any {
  return db.doc('users/' + st.hash + '/' + ARCHIVE_COL + '/' + quarter);
}

// Ids of tasks whose latest version is not in the cloud yet.
function unsavedTasks(day: string, tasks: TaskShape[]): string[] {
  if (!isPaired() || !initialized || !isRecentDay(day, Date.now())) return [];
  const remote: Record<string, TaskShape> = {};
  ((remoteOpenDays[day] && remoteOpenDays[day].tasks) || []).forEach((t) => { remote[t.id] = t; });
  return tasks.filter((t) => taskBehind(t, remote[t.id])).map((t) => t.id);
}

// The page may be about to close: send now instead of waiting for the typing pause.
function flushNow(): void {
  if (dirty) flush();
}

function onLocalChange(): void {
  if (!isPaired()) return;
  markDirty();
  healTries = 0;
  if (pushTimer) clearTimeout(pushTimer);
  // The first change goes out at once; a burst of typing is grouped.
  pushTimer = setTimeout(flush, Date.now() - lastFlushTs > 2000 ? 50 : 500);
  notifyStatus();
}

function retryFlush(): void {
  if (!dirty || !isPaired() || !initialized) return;
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(flush, 300);
}

/* ================= Listeners ================= */

function stopListeners(): void {
  unsubs.forEach((u) => { try { u(); } catch (e) {} });
  unsubs = [];
}

function prime(): Promise<void> {
  let fromCache = true;
  return metaRef.get().then((snap: any) => {
    fromCache = fromCache && !!(snap.metadata && snap.metadata.fromCache);
    remoteMeta = snap.exists ? snap.data() as RemoteMeta : null;
    return openDoc.get().then((os: any) => {
      fromCache = fromCache && !!(os.metadata && os.metadata.fromCache);
      remoteOpenDays = os.exists && os.data() && os.data().days ? os.data().days as Record<string, DayShape> : {};
      return archiveCol.get().then((qs: any) => {
        qs.forEach((d: any) => { if (d.metadata && d.metadata.fromCache) return; fromCache = false; });
        remoteArchives = {};
        qs.forEach((d: any) => { remoteArchives[d.id] = d.data().days as Record<string, DayShape>; });
        initialized = true;
        if (!fromCache) touch();
        logEvent('prime', Object.keys(remoteOpenDays).length + ' open days, ' + qs.size + ' archive docs' + (fromCache ? ' (cache)' : ''));
        applyRemote();
      });
    });
  });
}

function startListeners(): void {
  stopListeners();
  if (listenerRetryTimer) { clearTimeout(listenerRetryTimer); listenerRetryTimer = null; }
  unsubs.push(openDoc.onSnapshot({ includeMetadataChanges: true }, (snap: any) => {
    delete listenerErrors['open'];
    remoteOpenDays = snap.exists && snap.data() && snap.data().days ? snap.data().days as Record<string, DayShape> : {};
    updatePending('open', !!(snap.metadata && snap.metadata.hasPendingWrites));
    if (!(snap.metadata && snap.metadata.fromCache)) touch();
    logEvent('snapshot-open', Object.keys(remoteOpenDays).length + ' days' +
      ((snap.metadata && snap.metadata.hasPendingWrites) ? ' (local)' : '') +
      ((snap.metadata && snap.metadata.fromCache) ? ' (cache)' : ''));
    applyRemote();
    notifyStatus();
  }, (err: any) => {
    listenerFailed('open', err);
  }));
  unsubs.push(archiveCol.onSnapshot({ includeMetadataChanges: true }, (snap: any) => {
    delete listenerErrors['archive'];
    remoteArchives = {};
    snap.forEach((d: any) => { remoteArchives[d.id] = d.data().days as Record<string, DayShape>; });
    updatePending('archive', !!(snap.metadata && snap.metadata.hasPendingWrites));
    if (!(snap.metadata && snap.metadata.fromCache)) touch();
    logEvent('snapshot-archive', snap.size + ' docs');
    applyRemote();
  }, (err: any) => {
    listenerFailed('archive', err);
  }));
  unsubs.push(metaRef.onSnapshot({ includeMetadataChanges: true }, (snap: any) => {
    delete listenerErrors['meta'];
    remoteMeta = snap.exists ? snap.data() as RemoteMeta : null;
    updatePending('meta', !!(snap.metadata && snap.metadata.hasPendingWrites));
    if (!(snap.metadata && snap.metadata.fromCache)) touch();
    logEvent('snapshot-meta', snap.exists ? 'present' : 'absent');
    applyRemote();
  }, (err: any) => {
    listenerFailed('meta', err);
  }));
  try {
    unsubs.push(db.onSnapshotsInSync(function () { notifyStatus(); }));
  } catch (e) {}
}

function notifyStatus(): void {
  if (onStatusCb) onStatusCb();
}

/* ================= Migration (v2 -> v3) ================= */

function migrateLegacyDays(legacy: Record<string, DayShape>): Promise<void> {
  const st = getSync();
  if (!st) return Promise.resolve();
  const now = Date.now();
  const plan = planMigration(legacy, now);
  const legacyKeys = Object.keys(legacy);
  const batch = db.batch();
  batch.set(openDoc, { days: plan.openDays }, { merge: true });
  Object.keys(plan.archives).forEach((q) => {
    batch.set(db.doc('users/' + st.hash + '/' + ARCHIVE_COL + '/' + q), { days: plan.archives[q] }, { merge: true });
  });
  legacyKeys.forEach((k) => {
    batch.delete(db.collection('users/' + st.hash + '/days').doc(k));
  });
  batch.set(metaRef, { schema: 'v3' }, { merge: true });
  remoteOpenDays = plan.openDays;
  remoteArchives = plan.archives;
  logEvent('migrate', legacyKeys.length + ' legacy days -> open(' + Object.keys(plan.openDays).length + ') + ' + Object.keys(plan.archives).length + ' archive docs');
  return batch.commit().then(() => {
    touch();
    logEvent('migrate-ok', '');
  }).catch((e: any) => {
    const msg = (e && e.message) ? e.message : String(e);
    syncError = msg;
    logEvent('migrate-error', msg);
    notifyStatus();
  });
}

function primeWithMigration(): Promise<void> {
  const st = getSync();
  if (!st) return Promise.resolve();
  const daysCol = db.collection('users/' + st.hash + '/days');
  return metaRef.get().then((snap: any) => {
    remoteMeta = snap.exists ? snap.data() as RemoteMeta : null;
    return daysCol.get().then((qs: any) => {
      const legacy: Record<string, DayShape> = {};
      qs.forEach((d: any) => { legacy[d.id] = d.data() as DayShape; });
      const legacyKeys = Object.keys(legacy);
      const needsMigration = !!(remoteMeta && remoteMeta.schema !== 'v3') || legacyKeys.length > 0;
      if (needsMigration) return migrateLegacyDays(legacy).then(() => prime());
      return prime();
    });
  });
}

/* ================= Pairing ================= */

function genCode(): string {
  let c = '';
  for (let i = 0; i < 12; i++) c += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  return c;
}

function ensureAuth(): Promise<any> {
  if (user) return Promise.resolve(user);
  return auth.signInAnonymously().then((r: any) => { user = r.user; return user; });
}

function pair(code: string): Promise<unknown> {
  const codeStr = String(code || '').trim().toUpperCase().replace(/[^A-Z2-9]/g, '');
  if (codeStr.length < 6) return Promise.reject(new Error('code-too-short'));
  let st = getSync();
  if (!st || st.code !== codeStr) setSyncState({ code: codeStr, hash: hashCode(codeStr), paired: false });
  st = getSync();
  if (!st) return Promise.reject(new Error('no-sync-state'));
  return ensureAuth().then(() => {
    metaRef = db.doc('users/' + st.hash);
    openDoc = db.doc('users/' + st.hash + '/' + OPEN_DOC + '/' + OPEN_DOC);
    archiveCol = db.collection('users/' + st.hash + '/' + ARCHIVE_COL);
    return metaRef.get().then((snap: any) => {
      if (!snap.exists) {
        return metaRef.set({ owner: st.hash, name: '', nameTs: 0, resetHour: 0, resetHourTs: 0, tomorrow: [], tomorrowTs: 0, schema: 'v3' }, { merge: true });
      }
    });
  }).then(() => {
    if (!st) return;
    st.paired = true;
    setSyncState(st);
    return primeWithMigration().then(() => {
      startListeners();
      markDirty();
      flush();
      logEvent('pair-ok', 'paired');
      return st;
    });
  });
}

function start(): Promise<unknown> {
  const code = genCode();
  setSyncState({ code, hash: hashCode(code), paired: false });
  logEvent('start', 'generated new sync code');
  return pair(code);
}

function unpair(): void {
  syncEpoch++;
  flushing = false;
  flushFailures = 0;
  healTries = 0;
  ownText.clear();
  try { localStorage.removeItem(BASE_KEY); } catch (e) {}
  if (listenerRetryTimer) { clearTimeout(listenerRetryTimer); listenerRetryTimer = null; }
  stopListeners();
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = null;
  initialized = false;
  remoteOpenDays = {};
  remoteArchives = {};
  remoteMeta = null;
  dirty = false;
  syncError = null;
  lastContact = 0;
  updatePending('open', false);
  updatePending('archive', false);
  updatePending('meta', false);
  Object.keys(listenerErrors).forEach((key) => { delete listenerErrors[key]; });
  pushAt = 0;
  setSyncState(null);
  logEvent('unpair', '');
  notifyStatus();
}

/* ================= Init ================= */

let initAttempts = 0;

function runInitChain(): void {
  const st = getSync();
  if (!st || !st.paired || !db) return;
  ensureAuth().then(() => {
    metaRef = db.doc('users/' + st.hash);
    openDoc = db.doc('users/' + st.hash + '/' + OPEN_DOC + '/' + OPEN_DOC);
    archiveCol = db.collection('users/' + st.hash + '/' + ARCHIVE_COL);
    return primeWithMigration().then(() => {
      initAttempts = 0;
      startListeners();
      markDirty();
      flush();
    });
  }).catch((e: any) => {
    initAttempts++;
    const msg = (e && e.message) ? e.message : String(e);
    syncError = msg;
    notifyStatus();
    logEvent('init-retry', msg, { attempt: initAttempts });
    setTimeout(() => { if (!initialized) runInitChain(); }, Math.min(30000, 2000 * Math.pow(2, initAttempts)));
  });
}

function init(opts?: { onRemote?: () => void }): void {
  onRemoteCb = (opts && opts.onRemote) || null;
  try {
    app = firebase.initializeApp(FIREBASE_CONFIG);
    auth = firebase.auth(app);
    db = firebase.firestore(app);
    db.enablePersistence().catch(() => {});
    auth.onAuthStateChanged((u: any) => { user = u; });
  } catch (e) {
    initError = (e && (e as Error).message) ? (e as Error).message : String(e);
    app = null; auth = null; db = null;
  }
  logEvent(initError ? 'init-error' : 'init', initError ? initError : 'firebase ready');
  if (getSync() && getSync()!.paired && db) runInitChain();
  window.addEventListener('online', () => { syncState.online = true; logEvent('online', ''); flushFailures = 0; if (initialized) reconnect(); else runInitChain(); notifyStatus(); });
  window.addEventListener('offline', () => { syncState.online = false; logEvent('offline', ''); notifyStatus(); });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { hiddenAt = Date.now(); flushNow(); return; }
    if (!initialized && getSync() && getSync()!.paired && db) {
      initAttempts = 0;
      runInitChain();
    } else if (initialized && Date.now() - hiddenAt > 30000) {
      reconnect();
    } else {
      retryFlush();
    }
  });
  window.addEventListener('pagehide', flushNow);
  setInterval(() => { retryFlush(); }, 30000);
  setInterval(checkSyncStatus, 2000);
  setInterval(heartbeat, HEARTBEAT_MS);
  notifyStatus();
}

let hiddenAt = Date.now();

// After a dropped network or a long sleep the live stream can stay stuck while looking healthy.
// Open a new one, and read the cloud once directly so nothing waits for it.
function reconnect(): void {
  retryFlush();
  if (!db || !db.disableNetwork || !isPaired()) return;
  const open = () => db.enableNetwork();
  db.disableNetwork().then(open, open).catch((e: any) => logEvent('reconnect-error', String((e && e.message) || e))).then(() => flush());
}

function checkSyncStatus(): void {
  const status = currentStatus().state;
  if (lastNotifiedState !== status) { lastNotifiedState = status; notifyStatus(); }
}

/* ================= Public API ================= */

function currentStatus(): { state: SyncStatusState; lastContact: number; dirty: boolean; error: string | null; online: boolean } {
  const st = getSync();
  const now = Date.now();
  const online = isOnline();
  const error = syncFailure();
  const state = statusState({
    st,
    ready: !!db,
    error,
    online,
    lastContact,
    dirty,
    pending: pendingSyncWrites,
    pushAt,
    now
  });
  return { state, lastContact, dirty: dirty || pendingSyncWrites || pushAt > 0, error, online };
}

var root: any = typeof window !== 'undefined' ? window : global;

root.Sync = {
  state: null,
  online: true,
  isConfigured: () => !!db,
  getInitError: () => initError,
  isPaired,
  getCode: () => { const st = getSync(); return st ? st.code : ''; },
  getLog: readSyncLog,
  isDirty: () => dirty,
  getSyncError: syncFailure,
  getStatus: currentStatus,
  init,
  start,
  pair,
  unpair,
  onLocalChange,
  unsavedTasks,
  onStatus: (cb: () => void) => { onStatusCb = cb; }
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    mergeTask,
    mergeDay,
    dedupeDay,
    mergeMeta,
    mergeTombstones,
    isTombstoned,
    pushDay,
    readLocalMeta,
    cyrb53,
    hashCode,
    genCode,
    dayKey,
    quarterKey,
    isRecentDay,
    buildOpen,
    buildPushBundle,
    fingerprint,
    statusState,
    planSweep,
    planMigration,
    dayBehind,
    joinConcurrentText
  };
}
})();
