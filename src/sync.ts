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
let confirmReadInFlight = false;
let lastConfirmAttempt = 0;
let lastNotifiedState = '';
let syncEpoch = 0;
let listenerRetryTimer: number | null = null;
const pendingBySource = { open: false, archive: false, meta: false };
const listenerErrors: Record<string, string> = {};

function markDirty(): void { dirty = true; localRevision++; }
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
let pushInFlight: { fg: string; at: number; days: Record<string, DayShape> } | null = null;
let confirmTimer: number | null = null;
let lastFlushTs = 0;
let syncDesync = false;

/* ================= Server contact tracking ================= */

const STALE_MS = 60000;
const HEARTBEAT_MS = 30000;
const OUT_OF_SYNC_MS = 8000;
let lastContact = 0;
let pendingSyncWrites = false;
// Consecutive times the server state differed from our pushed state during
// confirmation. Another device writing meanwhile is NORMAL convergence — we
// reconcile (merge + re-push) instead of declaring desync. Only persistent
// mismatch escalates to a real desync.
let echoMisses = 0;

type SyncStatusState = 'off' | 'synced' | 'pending' | 'error' | 'stale' | 'desync';

function statusState(input: {
  st: SyncState | null;
  ready: boolean;
  error: string | null;
  online: boolean;
  lastContact: number;
  dirty: boolean;
  pending: boolean;
  pushAt: number;
  desync: boolean;
  now: number;
}): SyncStatusState {
  const { st, ready, error, online, lastContact: contact, dirty, pending, pushAt, desync, now } = input;
  if (!st || !st.paired || !ready) return 'off';
  if (error) return 'error';
  if (online === false) return 'stale';
  const fresh = contact > 0 && now - contact <= STALE_MS;
  if (!fresh) return 'stale';
  if (desync) return 'desync';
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

function writeLocal(s: AppState): void {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(s)); } catch (e) {}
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
  if (db && st && st.paired) {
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

function tombOut(id: string, deletedAt: number, cf: CarriedFrom | null): Tombstone {
  // Keep the legacy shape when there is no chain link so existing payloads
  // and tests stay byte-identical.
  return cf ? { id, deletedAt, cf } : { id, deletedAt };
}

function mergeTombstones(a: Tombstone[] | undefined, b: Tombstone[] | undefined): Tombstone[] {
  const byId: Record<string, Tombstone> = {};
  (a || []).forEach((t) => {
    if (!t || !t.id) return;
    byId[t.id] = tombOut(t.id, t.deletedAt, cloneCf(t.cf));
  });
  (b || []).forEach((t) => {
    if (!t || !t.id) return;
    const cur = byId[t.id];
    if (!cur) {
      byId[t.id] = tombOut(t.id, t.deletedAt, cloneCf(t.cf));
      return;
    }
    // Newest deletion wins; on a tie prefer the entry that keeps the chain link.
    if (t.deletedAt > cur.deletedAt || (t.deletedAt === cur.deletedAt && t.cf && !cur.cf)) {
      cur.deletedAt = t.deletedAt;
      byId[t.id] = tombOut(t.id, t.deletedAt, cloneCf(t.cf));
    }
  });
  const out: Tombstone[] = [];
  Object.keys(byId).forEach((id) => { out.push(byId[id]); });
  out.sort((a, b) => { return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; });
  return out;
}

function isTombstoned(list: Tombstone[], id: string, ts: TsMap | null): boolean {
  const t = tombstoneOf(list, id);
  return !!t && t.deletedAt > maxTs(ts);
}

/* ================= Merge engine ================= */

function mergeTask(lt: TaskShape, rt: TaskShape): { task: TaskShape; changed: boolean } {
  let changed = false;
  const out = cloneTask(lt);
  const lts = lt.ts || {};
  const rts = rt.ts || {};
  FIELDS.forEach((f) => {
    if ((rts[f] || 0) > (lts[f] || 0)) {
      if (f === 'carriedFrom') {
        out.carriedFrom = rt.carriedFrom ? { day: rt.carriedFrom.day, id: rt.carriedFrom.id } : null;
      } else {
        // per-field newest-wins; the union of fields is primitive-typed, so a cast is safe here
        (out as any)[f] = rt[f];
      }
      changed = true;
    }
  });
  if ((rts.done || 0) > (lts.done || 0)) out.doneAt = rt.doneAt || null;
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
    if ((rft[f] || 0) > (day.fieldTs[f] || 0)) {
      day[f] = remote[f] || '';
      day.fieldTs[f] = rft[f];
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

function pushDiff(days: Record<string, DayShape>, remote: Record<string, DayShape>): string {
  const parts: string[] = [];
  const keys = Object.keys(days).sort();
  keys.forEach((k) => {
    const d = days[k];
    const r = remote[k];
    if (!r) { parts.push(k + ':missing-remote'); return; }
    const lt = d.tasks || [], rt = r.tasks || [];
    const lIds = lt.map((t) => { return t.id; });
    const rIds = rt.map((t) => { return t.id; });
    if (lIds.join('|') !== rIds.join('|')) parts.push(k + ':ids[' + lIds.length + 'v' + rIds.length + ']');
    lt.forEach((t) => {
      const rt2 = rt.filter((x) => { return x.id === t.id; })[0];
      if (!rt2) return;
      const lts = JSON.stringify(t.ts || {}), rts = JSON.stringify(rt2.ts || {});
      if (lts !== rts) parts.push(k + '/' + t.id + ':ts');
      if (t.done !== rt2.done) parts.push(k + '/' + t.id + ':done');
      if (t.text !== rt2.text) parts.push(k + '/' + t.id + ':text');
    });
    if ((d.orderTs || 0) !== (r.orderTs || 0)) parts.push(k + ':orderTs ' + d.orderTs + 'v' + r.orderTs);
    if (JSON.stringify(d.fieldTs || {}) !== JSON.stringify(r.fieldTs || {})) parts.push(k + ':fieldTs');
    if ((d.tombstones || []).length !== (r.tombstones || []).length) parts.push(k + ':tombs ' + (d.tombstones || []).length + 'v' + (r.tombstones || []).length);
  });
  return parts.join(', ') || 'same';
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

/* ================= Remote apply ================= */

function applyDaysToLocal(state: AppState, days: Record<string, DayShape>): { changed: boolean; normalized: boolean } {
  let changed = false;
  let normalized = false;
  Object.keys(days || {}).forEach((k) => {
    let local = state.days[k];
    if (!local) local = state.days[k] = newDay();
    const r = mergeDay(local, days[k]);
    if (r.changed) { state.days[k] = r.day; changed = true; }
    const dd = dedupeDay(state.days[k].tasks, state.days);
    if (dd.dropped) {
      state.days[k].tasks = dd.tasks;
      if (!Array.isArray(state.days[k].tombstones)) state.days[k].tombstones = [];
      const at = Date.now();
      dd.droppedIds.forEach((id) => {
        if (!state.days[k].tombstones.some((tb: any) => tb && tb.id === id)) {
          state.days[k].tombstones.push({ id: id, deletedAt: at });
        }
      });
      changed = true;
      normalized = true;
    }
  });
  return { changed, normalized };
}

function dedupeDay(tasks: TaskShape[], days: Record<string, DayShape>): { tasks: TaskShape[]; dropped: boolean; droppedIds: string[] } {
  return Logic.dedupeDay(tasks, days, '');
}

function applyRemote(confirmedPush = false): void {
  const state = readLocal();
  if (!state) return;
  if (!state.days) state.days = {};
  if (!state.settings) state.settings = { resetHour: 0, theme: 'dark', sound: true, name: '' };
  let changed = false;
  let normalized = false;

  const openResult = applyDaysToLocal(state, remoteOpenDays);
  if (openResult.changed) changed = true;
  if (openResult.normalized) normalized = true;
  Object.keys(remoteArchives).forEach((q) => {
    const archiveResult = applyDaysToLocal(state, remoteArchives[q]);
    if (archiveResult.changed) changed = true;
    if (archiveResult.normalized) normalized = true;
  });

  if (remoteMeta) {
    const m = mergeMeta(state, remoteMeta);
    if (m.changed) {
      state.tomorrow = m.tomorrow;
      changed = true;
    }
  }

  if (changed) {
    writeLocal(state);
    logEvent('apply', 'merged remote changes into local');
    if (onRemoteCb) onRemoteCb();
    if (!confirmedPush && (!pushInFlight || Date.now() - lastFlushTs > 700)) {
      markDirty();
      retryFlush();
    }
  }
  if (normalized) {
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
        if (rt && deepEq(t[f], rt[f])) {
          ts[f] = Math.max(ts[f] || 0, (rt.ts && rt.ts[f]) || 0);
        } else if (localOrderTs > remoteOrderTs) {
          ts[f] = now;
        } else if (rt) {
          ts[f] = (rt.ts && rt.ts[f]) || now;
        } else {
          ts[f] = now;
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
      doc.fieldTs[f] = doc.fieldTs[f] || now;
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
    lm.tomorrow = rm.tomorrow;
    lm.tomorrowTs = rm.tomorrowTs || 0;
  } else {
    lm.tomorrow = localTomorrow;
    lm.tomorrowTs = state.tomorrowTs || now;
  }
  return lm;
}

function flush(): Promise<boolean> {
  if (!isPaired() || !initialized || flushing) return Promise.resolve(false);
  const revision = localRevision;
  const epoch = syncEpoch;
  flushing = true;
  if (confirmTimer) { clearTimeout(confirmTimer); confirmTimer = null; }
  const state = readLocal();
  if (!state) { flushing = false; return Promise.resolve(false); }
  const st = getSync();
  if (!st) { flushing = false; return Promise.resolve(false); }
  const now = Date.now();
  const batch = db.batch();
  let ops = 0;

  const openDays = buildPushBundle(state, remoteOpenDays, now);
  const fg = fingerprint(openDays);
  const pushedDays = openDays;
  batch.set(openDoc, { days: openDays });
  ops++;
  batch.set(metaRef, readLocalMeta(state, now), { merge: true });
  ops++;
  pushInFlight = { fg, at: now, days: pushedDays };
  lastFlushTs = now;

  logEvent('flush', 'open bundle with ' + Object.keys(openDays).length + ' days');
  return batch.commit().then(() => {
    if (epoch !== syncEpoch) return;
    dirty = localRevision !== revision;
    syncError = null;
    touch();
    if (confirmTimer) clearTimeout(confirmTimer);
    // A server echo may already have confirmed this write. Otherwise verify on
    // the next turn, after flushing clears, without adding a fixed UI delay.
    if (pushInFlight) confirmTimer = setTimeout(confirmPush, 0);
    logEvent('flush-ok', '');
    notifyStatus();
  }).catch((e: any) => {
    const msg = (e && e.message) ? e.message : String(e);
    if (epoch !== syncEpoch) return;
    markDirty();
    syncError = msg;
    logEvent('flush-error', msg);
    notifyStatus();
  }).finally(() => {
    if (epoch !== syncEpoch) return;
    flushing = false;
    if (dirty && !syncError) retryFlush();
  });
}

function sweepArchives(): Promise<boolean> {
  if (!isPaired() || !initialized) return Promise.resolve(false);
  const state = readLocal();
  if (!state) return Promise.resolve(false);
  const st = getSync();
  if (!st) return Promise.resolve(false);
  const now = Date.now();
  const plan = planSweep(state, remoteArchives, now);
  const quarters = Object.keys(plan);
  if (!quarters.length) return Promise.resolve(false);
  const batch = db.batch();
  let ops = 0;
  quarters.forEach((q) => {
    batch.set(db.doc('users/' + st.hash + '/' + ARCHIVE_COL + '/' + q), { days: plan[q] }, { merge: true });
    ops++;
  });
  logEvent('sweep', 'archiving ' + Object.keys(plan).reduce((n, q) => n + Object.keys(plan[q]).length, 0) + ' day(s) into ' + quarters.join(', '));
  return batch.commit().then(() => {
    touch();
    logEvent('sweep-ok', '');
  }).catch((e: any) => {
    const msg = (e && e.message) ? e.message : String(e);
    syncError = msg;
    logEvent('sweep-error', msg);
    notifyStatus();
  });
}

function onLocalChange(): void {
  if (!isPaired()) return;
  markDirty();
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(flush, 500);
  notifyStatus();
}

function retryFlush(): void {
  if (!dirty || !isPaired() || !initialized) return;
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(flush, 300);
}

function markDesync(reason: string): void {
  syncDesync = true;
  markDirty();
  echoMisses = 0;
  pushInFlight = null;
  if (confirmTimer) { clearTimeout(confirmTimer); confirmTimer = null; }
  logEvent('desync', reason);
  retryFlush();
  notifyStatus();
}

function confirmPush(): void {
  confirmTimer = null;
  if (!pushInFlight || !isPaired() || !initialized || flushing || confirmReadInFlight) return;
  const expectedPush = pushInFlight;
  const epoch = syncEpoch;
  confirmReadInFlight = true;
  lastConfirmAttempt = Date.now();
  openDoc.get({ source: 'server' }).then((s: any) => {
    if (pushInFlight !== expectedPush) return;
    if (s.metadata && (s.metadata.fromCache || s.metadata.hasPendingWrites)) {
      logEvent('confirm-read', 'cache-served; leaving push unconfirmed');
      return;
    }
    const cur: Record<string, DayShape> = s.exists && s.data() && s.data().days ? s.data().days : {};
    if (fingerprint(cur) === pushInFlight.fg) {
      pushInFlight = null;
      updatePending('open', false);
      syncDesync = false;
      echoMisses = 0;
      logEvent('confirm-read', 'ok');
      notifyStatus();
    } else {
      remoteOpenDays = cur;
      echoMisses++;
      logEvent('confirm-read', 'diff (' + echoMisses + ')');
      applyRemote();
      if (echoMisses >= 3) {
        markDesync('server state differs from the pushed state after ' + echoMisses + ' reconciliations');
      } else {
        markDirty();
        retryFlush();
        notifyStatus();
      }
    }
  }).catch((e: any) => {
    logEvent('confirm-read', (e && e.message) ? e.message : String(e));
  }).finally(() => { if (epoch === syncEpoch) confirmReadInFlight = false; });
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
    let confirmedPush = false;
    updatePending('open', !!(snap.metadata && snap.metadata.hasPendingWrites));
    if (!(snap.metadata && snap.metadata.fromCache)) touch();
    if (pushInFlight && !(snap.metadata && snap.metadata.fromCache) && !(snap.metadata && snap.metadata.hasPendingWrites)) {
      if (fingerprint(remoteOpenDays) === pushInFlight.fg) {
        confirmedPush = true;
        pushInFlight = null;
        updatePending('open', false);
        syncDesync = false;
        echoMisses = 0;
        if (confirmTimer) { clearTimeout(confirmTimer); confirmTimer = null; }
      } else {
        if (Date.now() - pushInFlight.at > OUT_OF_SYNC_MS) {
          echoMisses++;
          logEvent('echo-diff', pushDiff(pushInFlight.days, remoteOpenDays) + ' (' + echoMisses + ')');
          if (echoMisses >= 3) {
            markDesync('server echo differs from the pushed state');
          } else {
            applyRemote();
            markDirty();
            retryFlush();
            notifyStatus();
          }
        }
      }
    }
    logEvent('snapshot-open', Object.keys(remoteOpenDays).length + ' days' +
      ((snap.metadata && snap.metadata.hasPendingWrites) ? ' (local)' : '') +
      ((snap.metadata && snap.metadata.fromCache) ? ' (cache)' : ''));
    // Merging our own acknowledged timestamps must not enqueue another write.
    applyRemote(confirmedPush);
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
  batch.set(openDoc, { days: plan.openDays });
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
  confirmReadInFlight = false;
  if (listenerRetryTimer) { clearTimeout(listenerRetryTimer); listenerRetryTimer = null; }
  if (confirmTimer) { clearTimeout(confirmTimer); confirmTimer = null; }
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
  pushInFlight = null;
  syncDesync = false;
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
      flush();
    });
  }).catch((e: any) => {
    initAttempts++;
    const msg = (e && e.message) ? e.message : String(e);
    syncError = msg;
    notifyStatus();
    logEvent('init-retry', msg, { attempt: initAttempts });
    if (initAttempts < 10) setTimeout(runInitChain, 30000);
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
  window.addEventListener('online', () => { syncState.online = true; logEvent('online', ''); retryFlush(); notifyStatus(); });
  window.addEventListener('offline', () => { syncState.online = false; logEvent('offline', ''); notifyStatus(); });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (!initialized && getSync() && getSync()!.paired && db) {
      initAttempts = 0;
      runInitChain();
    } else {
      retryFlush();
      sweepArchives();
    }
  });
  setInterval(() => { retryFlush(); }, 30000);
  setInterval(checkSyncStatus, 2000);
  setInterval(heartbeat, HEARTBEAT_MS);
  notifyStatus();
}

function checkSyncStatus(): void {
  // A slow or unavailable connection is not evidence of divergent data.
  if (pushInFlight && Date.now() - pushInFlight.at > OUT_OF_SYNC_MS && Date.now() - lastConfirmAttempt >= OUT_OF_SYNC_MS) confirmPush();
  const status = currentStatus().state;
  if (lastNotifiedState !== status) { lastNotifiedState = status; notifyStatus(); }
}

/* ================= Public API ================= */

function currentStatus(): { state: SyncStatusState; lastContact: number; dirty: boolean; error: string | null; online: boolean } {
  const st = getSync();
  const now = Date.now();
  const online = syncState.online !== false && (typeof navigator === 'undefined' || navigator.onLine !== false);
  const error = syncFailure();
  const state = statusState({
    st,
    ready: !!db,
    error,
    online,
    lastContact,
    dirty,
    pending: pendingSyncWrites,
    pushAt: pushInFlight ? pushInFlight.at : 0,
    desync: syncDesync,
    now
  });
  return { state, lastContact, dirty: dirty || pendingSyncWrites || !!pushInFlight, error, online };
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
  sweepArchives,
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
    planMigration
  };
}
})();
