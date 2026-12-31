(function () {
  'use strict';

  var STORAGE_KEY = 'daily-fresh-state-v2';
  var OLD_KEY = 'daily-fresh-state';
  var BACKUP_KEYS = ['daily-fresh-state-b1', 'daily-fresh-state-b2', 'daily-fresh-state-b3'];
  var CORRUPT_KEY = 'daily-fresh-state-corrupt';
  var APP_VERSION = 'v124';

  var state: AppState = load();
  var savedState: AppState = JSON.parse(JSON.stringify(state));
  var activeDay = state.activeDay || currentDayKey();
  var currentView = 'today';
  // Finished tasks stay in sight unless this device chose to fold them.
  var DONE_FOLDED_KEY = 'daily-fresh-done-folded';
  var doneOpen = true;
  try { doneOpen = localStorage.getItem(DONE_FOLDED_KEY) !== '1'; } catch (e) { /* storage unavailable */ }
  var selectedCarry = new Set<string>();
  var celebratingTasks: Record<string, number> = Object.create(null);
  var editId: string | null = null;
  var editDayKey: string | null = null;
  var editOpenAt = 0;
  var toastTimer: number | null = null;
  var calView = currentMonth();
  var lastGreeting = '';
  var swipeLearned = false;
  var rowMarkup = new WeakMap<HTMLElement, string>();
  var motionPreference = true;
  try { motionPreference = localStorage.getItem('daily-fresh-motion') !== 'false'; } catch (e) {}
  var reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  function motionEnabled() { return motionPreference && !reducedMotion.matches; }
  function applyMotion() {
    document.documentElement.dataset.motion = motionEnabled() ? 'on' : 'off';
    if (!motionEnabled()) {
      document.querySelectorAll('.task').forEach(function (row) { row.getAnimations().forEach(function (animation) { animation.cancel(); }); });
      Object.keys(celebratingTasks).forEach(function (key) { delete celebratingTasks[key]; });
    }
  }
  applyMotion();
  reducedMotion.addEventListener('change', function () { applyMotion(); renderToday(); });

  /* ================= Storage ================= */

  function load(): AppState {
    var raw = null;
    try {
      raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) raw = localStorage.getItem(OLD_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          if (raw === localStorage.getItem(OLD_KEY)) localStorage.removeItem(OLD_KEY);
          return Logic.migrate(parsed);
        }
        quarantine(raw);
      }
    } catch (e) {
      if (raw) quarantine(raw);
    }
    var recovered = recoverBackup();
    if (recovered) return recovered;
    return freshState();
  }

  function quarantine(raw: string) {
    try { localStorage.setItem(CORRUPT_KEY, raw); } catch (e) {}
  }

  function recoverBackup(): AppState | null {
    for (var i = 0; i < BACKUP_KEYS.length; i++) {
      try {
        var raw = localStorage.getItem(BACKUP_KEYS[i]);
        if (!raw) continue;
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && parsed.days) {
          return Logic.migrate(parsed);
        }
      } catch (e) {}
    }
    return null;
  }

  function freshState(): AppState {
    return {
      settings: { resetHour: 0, theme: 'dark', sound: true, name: '' },
      days: {},
      onboarded: false
    };
  }

  function rotateBackups(json: string) {
    for (var i = BACKUP_KEYS.length - 1; i >= 1; i--) {
      try {
        var prev = localStorage.getItem(BACKUP_KEYS[i - 1]);
        if (prev) localStorage.setItem(BACKUP_KEYS[i], prev);
      } catch (e) {}
    }
    try { localStorage.setItem(BACKUP_KEYS[0], json); } catch (e) {}
  }

  // Backups are full copies, so write them after the screen has responded.
  var backupTimer: number | null = null;
  var pendingBackup: string | null = null;
  function flushBackup() {
    clearTimeout(backupTimer ?? undefined);
    if (pendingBackup) rotateBackups(pendingBackup);
    pendingBackup = null;
  }
  window.addEventListener('pagehide', flushBackup);

  function save() {
    var json: string;
    try {
      Logic.stampLocalChanges(state, savedState, Date.now());
      json = JSON.stringify(state);
      try {
        localStorage.setItem(STORAGE_KEY, json);
      } catch (full) {
        // Storage is full: today's data matters more than the spare copies and the log.
        BACKUP_KEYS.concat('daily-fresh-sync-log-v1').forEach(function (key) { localStorage.removeItem(key); });
        localStorage.setItem(STORAGE_KEY, json);
      }
    } catch (e) {
      // Sync reads from storage, so an unsaved change must not be reported as sent.
      toast('Could not save on this device. Export a backup in Settings.');
      return;
    }
    savedState = JSON.parse(json);
    pendingBackup = json;
    clearTimeout(backupTimer ?? undefined);
    backupTimer = setTimeout(flushBackup, 600);
    if (undoEntry && !undoEntry.after) { undoEntry.after = savedState.days; undoEntry.repeatsAfter = savedState.repeats || {}; }
    if (window.Sync && window.Sync.onLocalChange) window.Sync.onLocalChange();
  }

  /* ================= Daily copies ================= */

  // One copy per day, taken before that day's first change. They live outside
  // localStorage, which is small and is where the live data sits.
  var DAILY_COPIES = 14;

  function dailyStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return new Promise(function (resolve, reject) {
      var open = indexedDB.open('daily-fresh-copies', 1);
      open.onupgradeneeded = function () { open.result.createObjectStore('days'); };
      open.onerror = function () { reject(open.error); };
      open.onsuccess = function () {
        var db = open.result;
        var tx = db.transaction('days', mode);
        var request = run(tx.objectStore('days'));
        tx.oncomplete = function () { db.close(); resolve(request.result); };
        tx.onerror = tx.onabort = function () { db.close(); reject(tx.error); };
      };
    });
  }

  function hasContent(days: Record<string, DayShape>) {
    return Object.keys(days).some(function (key) { return days[key].tasks.length > 0 || !!days[key].note || !!days[key].reflection; });
  }

  async function keepDailyCopy(key: string, days: Record<string, DayShape>, replace?: boolean) {
    if (!hasContent(days)) return;
    var json = JSON.stringify(days);
    try {
      var keys = (await dailyStore('readonly', function (s) { return s.getAllKeys(); })).map(String).sort();
      if (!replace && keys.includes(key)) return;
      await dailyStore('readwrite', function (s) { return s.put(json, key); });
      var extra = keys.filter(function (k) { return k !== key; }).slice(0, Math.max(0, keys.length - DAILY_COPIES + 1));
      for (var old of extra) await dailyStore('readwrite', function (s) { return s.delete(old); });
    } catch (e) { console.warn('Could not keep a daily copy', e); }
  }

  function reloadFromDisk() {
    state = load();
    savedState = JSON.parse(JSON.stringify(state));
    activeDay = state.activeDay || currentDayKey();
    if (!state.days[activeDay]) state.days[activeDay] = newDayObj();
    ensureDay(true);
    if (plantRepeats()) save();
  }

  /* ================= Day logic ================= */

  var newDayObj = Logic.newDay;

  function currentDayKey() {
    return Logic.currentDayKey(new Date(), state.settings.resetHour);
  }

  function shiftKey(key: string, days: number) {
    return Logic.shiftKey(key, days);
  }

  function dayLabel(key: string) {
    return Logic.dayLabel(key);
  }

  function fullDateLabel(key: string) {
    return Logic.fullDateLabel(key);
  }

  function isFirstDay() {
    return Logic.isFirstDay(state.days);
  }

  function ensureDay(silent?: boolean) {
    var key = currentDayKey();
    if (activeDay === key) return;
    keepDailyCopy(key, state.days);
    activeDay = key;
    state.activeDay = key;
    if (!state.days[key]) state.days[key] = newDayObj();
    plantRepeats();
    addTarget = '';
    save();
    if (!silent) {
      toast(isFirstDay() ? 'Welcome — your page is fresh' : 'A new day has begun');
    }
    render();
  }

  // Planted into the saved copy too, so that save() does not take it for something the person typed.
  function plantRepeats() {
    var count = Logic.plantRepeats(state.days, state.repeats, activeDay);
    if (count) Logic.plantRepeats(savedState.days, state.repeats, activeDay);
    return count;
  }

  function dayObj(key: string): DayShape {
    if (!state.days[key]) state.days[key] = newDayObj();
    return state.days[key];
  }

  function today() { return dayObj(activeDay); }

  /* ================= Tasks ================= */

  function uid() { return Logic.uid(); }

  function parseEstimate(text: string) { return Logic.parseEstimate(text); }

  function fmtEstimate(min: number) { return Logic.fmtEstimate(min); }

  function makeTask(text: string): TaskShape {
    return {
      id: uid(),
      text: text,
      done: false,
      estimate: parseEstimate(text),
      order: 0,
      carriedFrom: null,
      created: new Date().toISOString(),
      doneAt: null,
      ts: null
    };
  }

  // Where the add field puts tasks: '' = today, 'daily' = today and every day after, or a later day.
  var addTarget = '';

  function setRepeat(ruleId: string, text: string, days: number[], from: string) {
    var old = (state.repeats || {})[ruleId];
    state.repeats = { ...state.repeats, [ruleId]: { text: text, days: days.slice().sort(), from: from, ts: Math.max(Date.now(), (old ? old.ts : 0) + 1) } };
  }

  function ruleOf(taskId: string): RepeatRule | null {
    var rule = (state.repeats || {})[Logic.repeatId(taskId)];
    return rule && rule.days.length ? rule : null;
  }

  function repeatLabel(days: number[]) {
    if (days.length === 7) return 'Every day';
    return 'Every ' + days.map(function (d) { return new Date(2026, 1, 1 + d).toLocaleDateString(undefined, { weekday: 'short' }); }).join(', ');
  }

  function addTask(raw: string) {
    var lines = String(raw).split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
    if (!lines.length) return;
    if (lines.length > 1) pushUndo();
    var daily = addTarget === 'daily';
    var target = daily || !addTarget ? activeDay : addTarget;
    var day = dayObj(target);
    lines.forEach(function (line) {
      var t = makeTask(line);
      t.order = day.tasks.length;
      day.tasks.push(t);
      if (daily) setRepeat(t.id, line, [0, 1, 2, 3, 4, 5, 6], shiftKey(activeDay, 1));
    });
    if (daily) setAddTarget('');
    plantChime();
    haptic(6);
    save();
    render();
    var place = daily ? '. It comes back every day' : target === activeDay ? '' : ' to ' + dayLabel(target);
    if (lines.length === 1) toast('Task added' + place);
    else toast(lines.length + ' tasks added' + place, { label: 'Undo', fn: doUndo });
  }

  function removeTask(id: string, dayKey?: string) {
    var day = dayObj(dayKey || activeDay);
    var idx = day.tasks.findIndex(function (t) { return t.id === id; });
    if (idx === -1) return;
    pushUndo();
    if (day.focus === id) day.focus = null;
    if (!day.tombstones) day.tombstones = [];
    var removed = day.tasks[idx];
    day.tombstones.push({ id: id, deletedAt: Date.now(), cf: removed && removed.carriedFrom ? { day: removed.carriedFrom.day, id: removed.carriedFrom.id } : null, t: Logic.trashed(removed) });
    day.tasks.splice(idx, 1);
    save();
    render();
    toast(ruleOf(id) ? 'Deleted for this day only' : 'Task deleted', { label: 'Undo', fn: doUndo });
  }

  // Finishing several tasks close together is a run, and the message says so.
  var runLength = 0;
  var runAt = 0;
  function praise() {
    runLength = Date.now() - runAt < 90000 ? runLength + 1 : 1;
    runAt = Date.now();
    if (runLength > 1) return runLength + ' in a row' + (runLength > 3 ? '. Unstoppable!' : '!');
    var words = ['Done!', 'Nice one!', 'Another flower!', 'Off your plate!'];
    return words[today().tasks.filter(function (t) { return t.done; }).length % words.length];
  }

  function toggleTask(id: string) {
    var day = today();
    var task = day.tasks.find(function (t) { return t.id === id; });
    if (!task) return;
    if (!task.done) pushUndo();
    task.done = !task.done;
    if (task.done) {
      var celebrationKey = activeDay + '|' + id;
      var celebrationToken = Date.now();
      if (motionEnabled()) celebratingTasks[celebrationKey] = celebrationToken;
      var completionRow = Array.prototype.find.call(document.querySelectorAll('.task[data-id]'), function (el: HTMLElement) {
        return el.dataset.id === id;
      }) as HTMLElement | undefined;
      if (completionRow && motionEnabled()) {
        completionRow.classList.add('done', 'completing');
        var completionCheck = completionRow.querySelector<HTMLElement>('[data-check]');
        if (completionCheck) {
          completionCheck.setAttribute('aria-pressed', 'true');
          completionCheck.setAttribute('aria-label', 'Mark incomplete: ' + task.text);
        }
      }
      task.doneAt = Date.now();
      if (task.carriedFrom) closeOrigin(task.carriedFrom);
      if (day.focus === id) day.focus = null;
      completeChime();
      haptic(14);
      if (completionRow) {
        var from = (completionRow.querySelector('.check') || completionRow).getBoundingClientRect();
        window.Scene.celebrate(id, from.left + from.width / 2, from.top + from.height / 2, allDone());
      }
      toast(allDone() ? 'Everything is in bloom' : praise(), { label: 'Undo', fn: doUndo });
      setTimeout(function () {
        if (celebratingTasks[celebrationKey] !== celebrationToken) return;
        // Move straight to Completed: the task is in one of the lists at every moment.
        delete celebratingTasks[celebrationKey];
        render();
      }, 800);
    } else {
      delete celebratingTasks[activeDay + '|' + id];
      task.doneAt = null;
    }
    save();
    render();
  }

  // Close the logical origin of a completed carried task. The immediate
  // parent may itself be gone (postponed/deleted), so walk up through
  // tombstone links until a surviving ancestor is found.
  function closeOrigin(cf: { day: string; id: string }) {
    var d = cf.day;
    var id = cf.id;
    for (var hops = 0; hops < 12 && d && id; hops++) {
      var originDay = state.days[d];
      var origin = originDay && originDay.tasks.find(function (t) { return t.id === id; });
      if (!origin) {
        var tcf = Logic.tombCf(state.days, d, id);
        if (!tcf) return;
        d = tcf.day;
        id = tcf.id;
        continue;
      }
      origin.done = true;
      origin.doneAt = Date.now();
      if (!origin.ts) origin.ts = {};
      origin.ts.done = Date.now();
      return;
    }
  }

  function editTask(id: string, text: string, dayKey?: string) {
    var day = state.days[dayKey || activeDay];
    var task = day && day.tasks.find(function (t) { return t.id === id; });
    if (!task) return;
    var changed = task.text !== text.trim();
    task.text = text.trim();
    task.estimate = parseEstimate(task.text);
    var rule = ruleOf(id);
    if (rule && changed) setRepeat(Logic.repeatId(id), task.text, rule.days, rule.from);
    save();
    render();
    if (rule && changed) toast('Changed here and on the coming days');
  }

  function toggleFocus(id: string) {
    var day = today();
    day.focus = day.focus === id ? null : id;
    save();
    render();
    if (day.focus) toast('Set as today\u2019s focus');
  }

  function allDone() {
    return Logic.allDone(today().tasks);
  }

  function orderedTasks(arr: TaskShape[]) {
    return Logic.orderedTasks(arr);
  }

  /* ================= Carry over ================= */

  function rootOrigin(t: TaskShape, dayKey: string): string {
    return Logic.rootOf(t, state.days, dayKey);
  }

  function carryCandidates(): { day: string; task: TaskShape }[] {
    return Logic.carryCandidates(state.days, activeDay);
  }

  function carryTask(dayKey: string, task: TaskShape, silent?: boolean) {
    var root = rootOrigin(task, dayKey);
    var normText = task.text ? task.text.trim().toLowerCase() : '';
    var taken = today().tasks.some(function (t) {
      if (rootOrigin(t, activeDay) === root) return true;
      return !!(normText && !t.done && t.text && t.text.trim().toLowerCase() === normText);
    });
    if (taken) {
      if (!silent) toast('Already in today');
      return;
    }
    if (!silent) pushUndo();
    var t: TaskShape = {
      id: uid(),
      text: task.text,
      done: false,
      estimate: task.estimate || parseEstimate(task.text),
      carriedFrom: { day: dayKey, id: task.id },
      created: new Date().toISOString(),
      order: 0,
      doneAt: null,
      ts: null
    };
    t.order = today().tasks.length;
    today().tasks.push(t);
    if (silent) return;
    save();
    render();
    toast('Added to today', { label: 'Undo', fn: doUndo });
  }

  // Several tasks, one save, one sync write and one Undo.
  function carryMany(chosen: { day: string; task: TaskShape }[]) {
    if (!chosen.length) return;
    pushUndo();
    chosen.forEach(function (c) { carryTask(c.day, c.task, true); });
    save();
    render();
    toast(chosen.length + (chosen.length === 1 ? ' task' : ' tasks') + ' added to today', { label: 'Undo', fn: doUndo });
  }

  function carryAll() { carryMany(carryCandidates()); }

  /* ================= Postpone ================= */

  function postponeTask(id: string, targetKey: string, editedText?: string, fromKey?: string) {
    var sourceKey = fromKey || activeDay;
    var day = dayObj(sourceKey);
    var idx = day.tasks.findIndex(function (t) { return t.id === id; });
    if (idx === -1) return;
    var task = day.tasks[idx];
    if (task.done) return;
    pushUndo();
    if (day.focus === id) day.focus = null;
    if (!day.tombstones) day.tombstones = [];
    var rule = ruleOf(id);
    var skip = !!rule && Logic.repeatsOn(rule, targetKey);
    day.tombstones.push({ id: id, deletedAt: Date.now(), cf: task.carriedFrom ? { day: task.carriedFrom.day, id: task.carriedFrom.id } : null, t: skip ? Logic.trashed(task) : undefined });
    day.tasks.splice(idx, 1);
    if (rule && skip) {
      if (editedText !== undefined && editedText !== task.text) setRepeat(Logic.repeatId(id), editedText, rule.days, rule.from);
      // It is due that day anyway; moving it there would make two.
      save();
      render();
      toast('Skipped. It is back ' + (targetKey === shiftKey(activeDay, 1) ? 'tomorrow' : 'on ' + dayLabel(targetKey)), { label: 'Undo', fn: doUndo });
      return;
    }
    var td = dayObj(targetKey);
    var t: TaskShape = {
      id: uid(),
      text: editedText === undefined ? task.text : editedText,
      done: false,
      estimate: editedText === undefined ? task.estimate : parseEstimate(editedText),
      carriedFrom: { day: sourceKey, id: id },
      created: new Date().toISOString(),
      order: td.tasks.length,
      doneAt: null,
      ts: null
    };
    td.tasks.push(t);
    save();
    render();
    toast('Moved to ' + dayLabel(targetKey), { label: 'Undo', fn: doUndo });
  }

  /* ================= Undo ================= */

  // One reversible action: the days just before it, and just after its save.
  var undoEntry: { before: Record<string, DayShape>; after: Record<string, DayShape> | null; repeats: Record<string, RepeatRule>; repeatsAfter: Record<string, RepeatRule> } | null = null;

  function pushUndo() {
    undoEntry = { before: JSON.parse(JSON.stringify(state.days)), after: null, repeats: { ...state.repeats }, repeatsAfter: {} };
  }

  function doUndo() {
    var entry = undoEntry;
    undoEntry = null;
    if (!entry || !entry.after) return;
    Logic.undoChange(state.days, entry.before, entry.after, Date.now());
    Object.keys(entry.repeatsAfter).forEach(function (id) {
      var old = entry!.repeats[id], made = entry!.repeatsAfter[id], now = (state.repeats || {})[id];
      if (!now || now.ts !== made.ts || (old && old.ts === made.ts)) return;
      setRepeat(id, (old || made).text, old ? old.days : [], (old || made).from);
    });
    Object.keys(celebratingTasks).forEach(function (key) {
      var parts = key.split('|');
      var restored = state.days[parts[0]];
      if (!restored || !restored.tasks.some(function (t) { return t.id === parts[1] && t.done; })) delete celebratingTasks[key];
    });
    save();
    render();
    toast('Restored');
  }

  /* ================= Elements ================= */

  /** @returns {any} DOM element lookup; typed loosely so UI code stays unchecked */
  function $<T extends HTMLElement = HTMLElement>(id: string): T {
    return document.getElementById(id) as T;
  }

  var els = {
    greeting: $('greeting'),
    dayDate: $('dayDate'),
    daySummary: $('daySummary'),
    taskInput: $<HTMLInputElement>('taskInput'),
    addRow: $('addRow'),
    taskList: $('taskList'),
    doneList: $('doneList'),
    doneWrap: $('doneWrap'),
    doneToggle: $('doneToggle'),
    doneCount: $('doneCount'),
    emptyToday: $('emptyToday'),
    dayCompleteCard: $('dayCompleteCard'),
    reflectionCard: $('reflectionCard'),
    reflectionInput: $<HTMLTextAreaElement>('reflectionInput'),
    focusCard: $('focusCard'),
    focusTaskText: $('focusTaskText'),
    carryWrap: $('carryWrap'),
    carryCount: $('carryCount'),
    carryList: $('carryList'),
    carryToggle: $('carryToggle'),
    editModal: $('editModal'),
    editText: $<HTMLTextAreaElement>('editText'),
    editRow: $('editRow'),
    editFocusBtn: $('editFocusBtn'),
    editPostponeBtn: $('editPostponeBtn'),
    editPostponeRow: $('editPostponeRow'),
    editDate: $<HTMLInputElement>('editDate'),
    editDeleteBtn: $('editDeleteBtn'),
    editSave: $('editSave'),
    editClose: $('editClose'),
    noteInput: $<HTMLTextAreaElement>('noteInput'),
    historyList: $('historyList'),
    emptyHistory: $('emptyHistory'),
    recapLine: $('recapLine'),
    weekChart: $('weekChart'),
    calTitle: $('calTitle'),
    calGrid: $('calGrid'),
    resetHour: $<HTMLSelectElement>('resetHour'),
    themeSelect: $<HTMLSelectElement>('themeSelect'),
    soundToggle: $<HTMLInputElement>('soundToggle'),
    nameInput: $<HTMLInputElement>('nameInput'),
    exportBtn: $<HTMLButtonElement>('exportBtn'),
    importBtn: $<HTMLButtonElement>('importBtn'),
    importFile: $<HTMLInputElement>('importFile'),
    syncRow: $('syncRow'),
    syncStatus: $('syncStatus'),
    syncPill: $('syncPill'),
    syncPillLabel: $('syncPillLabel'),
    syncStartWrap: $('syncStartWrap'),
    syncStart: $<HTMLButtonElement>('syncStart'),
    syncBody: $('syncBody'),
    syncCodeRow: $('syncCodeRow'),
    syncCode: $('syncCode'),
    syncReveal: $('syncReveal'),
    syncCopy: $<HTMLButtonElement>('syncCopy'),
    syncQr: $('syncQr'),
    syncPairWrap: $('syncPairWrap'),
    syncInput: $<HTMLInputElement>('syncInput'),
    syncPairBtn: $<HTMLButtonElement>('syncPairBtn'),
    syncUnpair: $<HTMLButtonElement>('syncUnpair'),
    viewLogBtn: $<HTMLButtonElement>('viewLogBtn'),
    copyLogBtn: $<HTMLButtonElement>('copyLogBtn'),
    syncLogView: $('syncLogView')
  };

  // Keep the editor outside the app's stacking context so it can cover other sheets.
  document.body.appendChild(els.editModal);

  /* ================= Sounds ================= */

  var audioCtx: AudioContext | null = null;

  function ensureAudio(): AudioContext | null {
    if (!audioCtx) {
      try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { return null; }
    }
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  }

  function tone(freq: number, delay: number, dur: number, gain: number, type?: OscillatorType) {
    var ctx = ensureAudio();
    if (!ctx) return;
    var t = ctx.currentTime + delay;
    var o = ctx.createOscillator();
    var g = ctx.createGain();
    o.type = type || 'sine';
    o.frequency.value = freq;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(gain, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g);
    g.connect(ctx.destination);
    o.start(t);
    o.stop(t + dur + 0.05);
  }

  function soundOn() { return state.settings.sound; }

  // Tactile feedback: real vibration where the API exists (Android/desktop),
  // a short low-frequency tick on iOS Safari (no vibrate API there).
  function haptic(ms: number) {
    if (!motionEnabled()) return;
    if (navigator.vibrate) { navigator.vibrate(ms); return; }
    // Recent iPhones tap back when a switch flips, so flip one that is never on screen.
    if ('switch' in HTMLInputElement.prototype) {
      var label = document.createElement('label');
      label.innerHTML = '<input type="checkbox" switch>';
      label.addEventListener('click', function (e) { e.stopPropagation(); });
      document.head.appendChild(label);
      label.click();
      label.remove();
      return;
    }
    if (!soundOn()) return;
    try {
      var ctx = ensureAudio();
      if (!ctx) return;
      var t = ctx.currentTime;
      var o = ctx.createOscillator();
      var g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = 160;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(0.08, t + 0.005);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.04);
      o.connect(g);
      g.connect(ctx.destination);
      o.start(t);
      o.stop(t + 0.06);
    } catch (e) { /* ignore */ }
  }

  // Each completion climbs one step of a pentatonic scale.
  function completeChime() {
    if (!soundOn()) return;
    var scale = [523.25, 587.33, 659.25, 783.99, 880, 1046.5, 1174.66, 1318.51];
    var n = today().tasks.filter(function (t) { return t.done; }).length;
    var note = scale[Math.min(Math.max(n - 1, 0), scale.length - 1)];
    tone(note, 0, 0.5, 0.1);
    tone(note * 1.5, 0.09, 0.6, 0.06);
    if (allDone()) [1, 1.25, 1.5, 2].forEach(function (ratio, i) { tone(523.25 * ratio, 0.3 + i * 0.11, 0.9, 0.07); });
  }

  function plantChime() {
    if (!soundOn()) return;
    tone(392, 0, 0.12, 0.08, 'triangle');
    tone(587.33, 0.06, 0.18, 0.07, 'triangle');
  }

  // Plants play a pentatonic scale from left to right, so any strum sounds right.
  function playScene(kind: 'plant' | 'orb', position: number) {
    haptic(6);
    if (!soundOn()) return;
    if (kind === 'orb') { [784, 988, 880, 1175].forEach(function (f, i) { tone(f, i * 0.07, 0.16, 0.06, 'triangle'); }); return; }
    var scale = [392, 440, 523.25, 587.33, 659.25, 783.99, 880, 1046.5, 1174.66, 1318.51];
    var note = scale[Math.min(scale.length - 1, Math.floor(position * scale.length))];
    tone(note, 0, 0.7, 0.09, 'triangle');
    tone(note * 2, 0, 0.35, 0.03);
  }

  function focusChime() {
    if (!soundOn()) return;
    tone(660, 0, 0.2, 0.14);
    tone(880, 0.24, 0.2, 0.14);
    tone(1320, 0.48, 0.34, 0.14);
  }

  /* ================= Theme ================= */

  function applyTheme() {
    var pref = state.settings.theme || 'dark';
    var resolved = pref;
    if (pref === 'system') {
      resolved = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
    document.documentElement.setAttribute('data-theme', resolved);
    window.Scene.paintEdge();
  }

  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function () {
      if (state.settings.theme === 'system') applyTheme();
    });
  }

  /* ================= Rendering ================= */

  function escapeHtml(s: unknown) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function textDirection(text: string): 'rtl' | 'ltr' {
    for (var char of text) {
      var code = char.codePointAt(0) || 0;
      if ((code >= 0x0590 && code <= 0x08ff) || (code >= 0xfb1d && code <= 0xfdff) || (code >= 0xfe70 && code <= 0xfefc) || (code >= 0x10800 && code <= 0x10fff)) return 'rtl';
      if (/[A-Za-z]/.test(char) || char.toLowerCase() !== char.toUpperCase()) return 'ltr';
    }
    return 'ltr';
  }

  function checkSvg() {
    return '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  }

  function pencilIcon() {
    return '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z"/></svg>';
  }

  function repeatIcon() {
    return '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 11a8 8 0 0 1 14-4.5L20 8.5M20 4v4.5h-4.5M20 13a8 8 0 0 1-14 4.5L4 15.5M4 20v-4.5h4.5"/></svg>';
  }

  function taskHtml(t: TaskShape, dayKey: string) {
    var isToday = dayKey === activeDay;
    var direction = textDirection(t.text);
    var celebrating = !!celebratingTasks[dayKey + '|' + t.id];
    var estChip = t.estimate ? '<span class="est-chip">' + fmtEstimate(t.estimate) + '</span>' : '';
    var actions = isToday
      ? '<div class="task-actions"><button class="icon-btn" data-edit="' + t.id + '" title="Edit" aria-label="' + escapeHtml('Edit: ' + t.text) + '">' + pencilIcon() + '</button></div>'
      : '';
    return (
      '<li class="task tone-' + window.Scene.tone(t.id) + (t.done ? ' done' : '') + (celebrating ? ' completing' : '') + '" data-id="' + t.id + '" dir="' + direction + '">' +
      '<div class="swipe-cue" dir="ltr" aria-hidden="true"><span>Done</span><span>Tomorrow</span></div>' +
      '<div class="task-body">' +
      '<button class="check" data-check="' + t.id + '" aria-pressed="' + t.done + '" aria-label="' + escapeHtml((t.done ? 'Mark incomplete: ' : 'Complete: ') + t.text) + '">' + checkSvg() +
      '<span class="save-mark" aria-hidden="true">' + checkSvg() + '</span></button>' +
      '<span class="task-text" dir="' + direction + '"><span>' + escapeHtml(t.estimate ? Logic.withoutEstimate(t.text) : t.text) + '</span></span>' +
      (ruleOf(t.id) ? '<span class="repeat-mark" title="' + repeatLabel(ruleOf(t.id)!.days) + '" aria-label="' + repeatLabel(ruleOf(t.id)!.days) + '">' + repeatIcon() + '</span>' : '') +
      estChip +
      actions +
      '</div></li>'
    );
  }

  function render() {
    renderToday();
    if (currentView === 'history') renderHistory();
    renderSettings();
    renderNav();
    renderSync();
  }

  /* ================= Sync UI ================= */

  function renderQr(code: string) {
    var box = els.syncQr;
    box.innerHTML = '';
    try {
      var qr = qrcode(0, 'L');
      qr.addData(code);
      qr.make();
      box.appendChild(qr.createImgTag(4, 8));
      box.classList.remove('hidden');
    } catch (e) {
      box.classList.add('hidden');
    }
  }

  function syncDescription(st: ReturnType<SyncApi['getStatus']>): string {
    if (st.state === 'synced') return 'Saved to cloud — confirmed by the server';
    if (st.state === 'pending') return 'Syncing — waiting for server confirmation';
    if (st.state === 'error') return 'Sync failed — changes stay on this device; retrying';
    if (st.state === 'stale') return st.online
      ? 'Reconnecting — server connection not yet confirmed'
      : 'Offline — changes stay on this device until you reconnect';
    return 'Sync is off — saved on this device';
  }

  function renderSyncStatus() {
    var pill = els.syncPill;
    if (!pill || !window.Sync || !window.Sync.getStatus || !window.Sync.isConfigured()) return;
    var st = window.Sync.getStatus();
    if (st.state === 'off') { pill.classList.add('hidden'); return; }
    pill.classList.remove('hidden');
    var description = syncDescription(st);
    var text = '';
    if (st.state === 'synced') {
      text = 'Synced';
    } else if (st.state === 'pending') {
      text = 'Syncing\u2026';
    } else if (st.state === 'error') {
      text = 'Sync error';
    } else {
      text = st.online ? 'Reconnecting' : 'Offline';
    }
    renderSaveMarks();
    // This runs every second: touch the page only when something changed.
    if (!pill.classList.contains(st.state)) {
      pill.classList.remove('synced', 'pending', 'error', 'stale');
      pill.classList.add(st.state);
    }
    if (pill.title !== description) {
      pill.title = description;
      pill.setAttribute('aria-label', description);
    }
    if (els.syncPillLabel.textContent !== text) els.syncPillLabel.textContent = text;
  }

  function renderSync() {
    if (!els.syncRow || !window.Sync) return;
    if (!window.Sync.isConfigured()) {
      els.syncRow.classList.remove('hidden');
      els.syncStartWrap.classList.add('hidden');
      els.syncBody.classList.add('hidden');
      els.syncPairWrap.style.display = 'none';
      els.syncStatus.textContent = 'Sync unavailable: ' + (window.Sync.getInitError ? window.Sync.getInitError() : 'unknown');
      els.syncStatus.classList.add('offline');
      return;
    }
    els.syncRow.classList.remove('hidden');
    var paired = window.Sync.isPaired();
    els.syncStartWrap.classList.toggle('hidden', paired);
    els.syncBody.classList.toggle('hidden', !paired);
    els.syncPairWrap.style.display = paired ? 'none' : '';
    if (!paired) {
      els.syncStatus.classList.remove('offline');
      els.syncReveal.dataset.open = '0';
      els.syncReveal.textContent = 'Show code';
      els.syncCodeRow.classList.add('hidden');
      els.syncCode.textContent = '';
      els.syncQr.replaceChildren();
      els.syncStatus.textContent = 'Link this device to your other one';
      return;
    }
    var st = window.Sync.getStatus ? window.Sync.getStatus() : null;
    els.syncStatus.classList.remove('offline');
    if (st) {
      els.syncStatus.textContent = syncDescription(st);
      els.syncStatus.classList.toggle('offline', st.state === 'error' || st.state === 'stale');
    }
    var code = window.Sync.getCode();
    var codeChanged = els.syncCode.textContent !== code;
    var revealed = els.syncReveal.dataset.open === '1';
    els.syncReveal.textContent = revealed ? 'Hide code' : 'Show code';
    els.syncCodeRow.classList.toggle('hidden', !revealed);
    els.syncCode.textContent = revealed ? code : '';
    els.syncCode.classList.toggle('hidden', !revealed);
    els.syncCopy.classList.toggle('hidden', !revealed);
    els.syncQr.classList.toggle('hidden', !revealed);
    if (revealed && (codeChanged || !els.syncQr.hasChildNodes())) {
      renderQr(code);
    }
  }

  function renderTaskRows(list: HTMLElement, tasks: TaskShape[]) {
    const existing = new Map(Array.from(list.querySelectorAll<HTMLElement>('.task')).map(row => [row.dataset.id, row]));
    const positions = new Map(Array.from(existing.values()).map(row => [row, row.getBoundingClientRect().top]));
    const sameDay = list.dataset.day === activeDay;
    const animate = sameDay && motionEnabled() && currentView === 'today';
    const keep = new Set(tasks.map(task => task.id));
    const moved: { row: HTMLElement; isNew: boolean }[] = [];
    existing.forEach((row, id) => { if (!sameDay || !keep.has(id || '')) row.remove(); });
    tasks.forEach((task, index) => {
      const markup = taskHtml(task, activeDay);
      let row = sameDay ? existing.get(task.id) : undefined;
      const styledDone = !!row?.classList.contains('completing');
      const completing = styledDone && !!celebratingTasks[activeDay + '|' + task.id];
      const isNew = !row;
      // toggleTask styles the row directly, so an undone completion must rebuild it even if the markup matches.
      if (!row || (!completing && (styledDone || rowMarkup.get(row) !== markup))) {
        const template = document.createElement('template');
        template.innerHTML = markup;
        const replacement = template.content.firstElementChild as HTMLElement;
        if (row) row.replaceWith(replacement);
        row = replacement;
        rowMarkup.set(row, markup);
      }
      if (list.children[index] !== row) list.insertBefore(row, list.children[index] || null);
      if (animate && !row.classList.contains('completing')) moved.push({ row, isNew });
    });
    // Measure every row before animating any, so the browser lays the list out once.
    moved.map(({ row, isNew }) => {
      const previousTop = positions.get(row);
      return { row, isNew, delta: previousTop === undefined ? 0 : previousTop - row.getBoundingClientRect().top };
    }).forEach(({ row, isNew, delta }) => {
      if (!isNew && Math.abs(delta) <= 1) return;
      row.getAnimations().forEach(animation => animation.cancel());
      row.animate(isNew
        ? [{ opacity: 0, transform: 'translateY(-14px) scale(.86)' }, { opacity: 1, transform: 'translateY(0)' }]
        : [{ transform: 'translateY(' + delta + 'px)' }, { transform: 'translateY(0)' }],
        { duration: 320, easing: 'cubic-bezier(.3,1.35,.5,1)' });
    });
    list.dataset.day = activeDay;
  }

  function renderToday() {
    // Remote data can merge immediately; leave the row under the pointer intact.
    if (dragState || swipe) return;
    var day = today();
    var tasks = orderedTasks(day.tasks);
    var open = tasks.filter(function (t) { return !t.done; });
    var celebrating = tasks.filter(function (t) { return t.done && !!celebratingTasks[activeDay + '|' + t.id]; });
    var done = tasks.filter(function (t) { return t.done && !celebratingTasks[activeDay + '|' + t.id]; });

    var g = greeting();
    if (g !== lastGreeting) { els.greeting.textContent = g; lastGreeting = g; }
    els.dayDate.textContent = fullDateLabel(activeDay);

    var visibleTasks = orderedTasks(open.concat(celebrating));
    renderTaskRows(els.taskList, visibleTasks);
    renderTaskRows(els.doneList, done);
    els.doneCount.textContent = done.length ? String(done.length) : '';
    var hasDone = done.length > 0;
    els.doneWrap.classList.toggle('hidden', !hasDone);
    els.doneToggle.classList.toggle('open', doneOpen);
    els.doneList.classList.toggle('hidden', !doneOpen);

    els.emptyToday.style.display = tasks.length ? 'none' : '';

    var completed = tasks.length && allDone();
    els.dayCompleteCard.classList.toggle('hidden', !completed);
    els.reflectionCard.classList.toggle('hidden', !completed);

    var planned = open.reduce(function (a, t) { return a + (t.estimate || 0); }, 0);
    els.daySummary.textContent = !tasks.length
      ? 'A clear page, ready when you are.'
      : completed
        ? (tasks.length === 1 ? 'Your one task is done.' : 'All ' + tasks.length + ' tasks done.')
        : open.length + ' to go' + (tasks.length > open.length ? ', ' + (tasks.length - open.length) + ' done' : '') + (planned ? '. About ' + fmtEstimate(planned).slice(1) + ' left.' : '.');
    window.Scene.update(tasks);
    renderProgress(tasks);
    renderSaveMarks();
    if (completed) renderDayComplete(tasks);
    $('swipeHint').classList.toggle('hidden', !open.length || !isTouchScreen() || swipeLearned);

    renderCarry();
    renderComing();
    renderAddTarget();
    renderFocus();
    renderNote();
  }

  // A dot on a task that is only on this device; it turns into a tick once the server confirms it.
  function renderSaveMarks() {
    if (!window.Sync || !window.Sync.unsavedTasks) return;
    var waiting = new Set(window.Sync.unsavedTasks(activeDay, today().tasks));
    document.querySelectorAll<HTMLElement>('#todayView .task').forEach(function (row) {
      var isWaiting = waiting.has(row.dataset.id || '');
      if (isWaiting === row.classList.contains('unsaved')) return;
      row.classList.toggle('unsaved', isWaiting);
      row.classList.toggle('saved', !isWaiting);
      if (!isWaiting) setTimeout(function () { row.classList.remove('saved'); }, 1800);
    });
  }

  function renderProgress(tasks: TaskShape[]) {
    var row = $('progressRow');
    var ratio = tasks.length ? tasks.filter(function (t) { return t.done; }).length / tasks.length : 0;
    row.classList.toggle('no-tasks', !tasks.length);
    var value = ratio.toFixed(3);
    if (row.style.getPropertyValue('--done') !== value) {
      row.style.setProperty('--done', value);
      // The ladybug scurries to its new place.
      if (motionEnabled()) $('ladybug').animate(
        [0, -9, 7, -7, 5, 0].map(function (a) { return { rotate: a + 'deg' }; }), { duration: 800 });
    }
    var run = streak();
    var chip = $('streakChip');
    chip.classList.toggle('hidden', run < 2);
    $('streakCount').textContent = String(run);
    chip.title = run + ' full days in a row';
    chip.setAttribute('aria-label', chip.title);
  }

  function renderDayComplete(tasks: TaskShape[]) {
    setHtml($('dayBouquet'), tasks.slice(-9).map(function (t, i) {
      return '<span style="--i:' + i + '">' + window.Scene.mini(t.id, 1) + '</span>';
    }).join(''));
    var minutes = tasks.reduce(function (sum, t) { return sum + (t.estimate || 0); }, 0);
    var run = streak();
    var facts = [tasks.length + (tasks.length === 1 ? ' task done' : ' tasks done')];
    if (minutes) facts.push('About ' + fmtEstimate(minutes).slice(1) + ' of plans');
    if (run > 1) facts.push(run + ' full days in a row');
    setHtml($('dayFacts'), facts.map(function (f) { return '<li>' + f + '</li>'; }).join(''));
  }

  function greeting() {
    return Logic.greeting(new Date(), state.settings.name);
  }

  /* ----- Coming up ----- */

  var comingAll = false;

  function renderComing() {
    var keys = Object.keys(state.days).filter(function (k) { return k > activeDay && state.days[k].tasks.length > 0; }).sort();
    var total = keys.reduce(function (sum, k) { return sum + state.days[k].tasks.length; }, 0);
    var shown = 0;
    var html = keys.map(function (k) {
      var tasks = orderedTasks(state.days[k].tasks);
      if (!comingAll) tasks = tasks.slice(0, Math.max(0, 6 - shown));
      shown += tasks.length;
      return !tasks.length ? '' : '<h3>' + dayLabel(k) + '</h3>' + tasks.map(function (t) {
        return '<button type="button" class="coming-task' + (t.done ? ' done' : '') + '" data-coming="' + escapeHtml(t.id) + '" data-coming-day="' + k + '" dir="' + textDirection(t.text) + '"><span dir="auto">' +
          escapeHtml(t.estimate ? Logic.withoutEstimate(t.text) : t.text) + '</span>' + (t.estimate ? '<span class="est-chip">' + fmtEstimate(t.estimate) + '</span>' : '') + '</button>';
      }).join('');
    }).join('');
    if (total > shown) html += '<button type="button" class="coming-more" data-coming-more>Show ' + (total - shown) + ' more</button>';
    setHtml($('comingList'), html);
    $('comingCard').classList.toggle('hidden', !total);
  }

  $('comingList').addEventListener('click', function (e) {
    var button = (e.target as HTMLElement).closest<HTMLElement>('button');
    if (!button) return;
    if (button.dataset.coming) openEdit(button.dataset.coming, button.dataset.comingDay);
    else { comingAll = true; renderComing(); }
  });

  /* ----- Which day the add field writes to ----- */

  function setAddTarget(target: string) {
    addTarget = target === activeDay ? '' : target;
    renderAddTarget();
  }

  function renderAddTarget() {
    var tomorrow = shiftKey(activeDay, 1);
    var picked = addTarget && addTarget !== 'daily' && addTarget !== tomorrow;
    els.addRow.classList.toggle('elsewhere', !!addTarget);
    document.querySelectorAll<HTMLElement>('[data-add-to]').forEach(function (chip) {
      var to = chip.dataset.addTo;
      var on = to === 'today' ? !addTarget : to === 'tomorrow' ? addTarget === tomorrow : to === 'daily' ? addTarget === 'daily' : !!picked;
      chip.setAttribute('aria-pressed', String(on));
      if (to === 'pick') chip.textContent = picked ? dayLabel(addTarget) : 'Pick a day';
    });
    $<HTMLInputElement>('addDate').min = tomorrow;
    els.taskInput.placeholder = addTarget === 'daily' ? 'What do you do every day?' : addTarget === tomorrow ? 'What matters tomorrow?' : picked ? 'What matters on ' + dayLabel(addTarget) + '?' : 'What matters today?';
  }

  // The day choices leave only after the hand has rested: folding them during a press would
  // slide the list from under the finger and the tap would miss.
  var foldTimer: number | null = null;
  var pressing = false;
  function foldAddDays() {
    clearTimeout(foldTimer ?? undefined);
    if (!els.addRow.classList.contains('choosing')) return;
    foldTimer = setTimeout(function () {
      if (pressing || dragState) foldAddDays();
      else if (!els.addRow.contains(document.activeElement)) els.addRow.classList.remove('choosing');
    }, 900);
  }
  els.addRow.addEventListener('focusin', function () { els.addRow.classList.add('choosing'); });
  els.addRow.addEventListener('focusout', foldAddDays);
  document.addEventListener('pointerdown', function () { pressing = true; foldAddDays(); }, { capture: true, passive: true });
  ['pointerup', 'pointercancel'].forEach(function (type) {
    document.addEventListener(type, function () { pressing = false; foldAddDays(); }, { capture: true, passive: true });
  });

  // Keep the keyboard up while choosing a day.
  $('addDays').addEventListener('pointerdown', function (e) { if (!(e.target as HTMLElement).closest('#addDate')) e.preventDefault(); });
  $('addDays').addEventListener('mousedown', function (e) { if (!(e.target as HTMLElement).closest('#addDate')) e.preventDefault(); });
  $('addDays').addEventListener('click', function (e) {
    var to = (e.target as HTMLElement).closest<HTMLElement>('[data-add-to]')?.dataset.addTo;
    if (!to || to === 'pick') return;
    setAddTarget(to === 'today' ? '' : to === 'tomorrow' ? shiftKey(activeDay, 1) : to);
    haptic(6);
  });
  $('addDate').addEventListener('click', function () {
    try { $<HTMLInputElement>('addDate').showPicker(); } catch (e) { /* the browser opens it by itself */ }
  });
  $('addDate').addEventListener('change', function () {
    var value = $<HTMLInputElement>('addDate').value;
    if (value && value > activeDay) setAddTarget(value);
    $<HTMLInputElement>('addDate').value = '';
    focusTaskInput();
  });
  $('planTomorrow').addEventListener('click', function () {
    setAddTarget(shiftKey(activeDay, 1));
    window.scrollTo({ top: 0, behavior: 'instant' });
    focusTaskInput();
  });

  function renderFocus() {
    var day = today();
    var task = day.focus ? day.tasks.find(function (t) { return t.id === day.focus; }) : null;
    if (!task) {
      els.focusCard.classList.add('hidden');
      return;
    }
    els.focusCard.classList.remove('hidden');
    els.focusTaskText.textContent = task.text;
  }

  function carryKey(day: string, id: string) { return day + '/' + id; }

  function updateCarrySelection() {
    var button = $('carrySelected') as HTMLButtonElement;
    button.disabled = selectedCarry.size === 0;
    button.textContent = selectedCarry.size ? 'Add selected (' + selectedCarry.size + ')' : 'Add selected';
  }

  function renderCarry(opening = false) {
    var candidates = carryCandidates();
    els.carryToggle.setAttribute('aria-label', 'Unfinished tasks (' + candidates.length + ')');
    els.carryToggle.title = candidates.length ? candidates.length + ' unfinished tasks' : 'No unfinished tasks';
    els.carryCount.classList.toggle('hidden', candidates.length === 0);
    ($('carryAll') as HTMLButtonElement).disabled = candidates.length === 0;
    els.carryCount.textContent = candidates.length > 99 ? '99+' : String(candidates.length);
    $('emptyCarry').classList.toggle('hidden', candidates.length === 0);
    $('emptyCarry').textContent = 'Look through ' + candidates.length + ' unfinished ' + (candidates.length === 1 ? 'task' : 'tasks');
    var available = new Set(candidates.map(function (c) { return carryKey(c.day, c.task.id); }));
    selectedCarry.forEach(function (key) { if (!available.has(key)) selectedCarry.delete(key); });
    // The list can hold hundreds of rows; build it only while it is on screen.
    if (!opening && $('carryModal').classList.contains('hidden')) return;
    els.carryList.innerHTML = candidates.map(function (c) {
      var key = carryKey(c.day, c.task.id);
        return '<div class="carry-choice" dir="' + textDirection(c.task.text) + '"><label class="carry-selection"><input type="checkbox" data-carry="' + c.day + '" data-carry-id="' + c.task.id + '"' + (selectedCarry.has(key) ? ' checked' : '') + '>' +
        '<span class="carry-choice-copy"><span class="carry-day" dir="ltr">' + dayLabel(c.day) + '</span>' +
        '<span class="carry-text" dir="auto">' + escapeHtml(c.task.text) + '</span></span></label>' +
        '<button type="button" class="icon-btn carry-edit" data-carry-edit="' + c.task.id + '" data-carry-day="' + c.day + '" aria-label="Edit task: ' + escapeHtml(c.task.text) + '" title="Edit task">' + pencilIcon() + '</button></div>';
    }).join('') || '<p class="carry-empty">Nothing waiting here. Unfinished tasks from previous days will appear here when you need them.</p>';
    updateCarrySelection();
  }

  function closeCarry() {
    hideDialog('carryModal');
  }

  function growText(el: HTMLTextAreaElement) {
    el.style.height = 'auto';
    if (el.scrollHeight) el.style.height = el.scrollHeight + 'px';
  }

  function renderNote() {
    var val = today().note || '';
    if (document.activeElement !== els.noteInput) {
      els.noteInput.value = val;
    }
    var reflection = today().reflection || '';
    if (document.activeElement !== els.reflectionInput) {
      els.reflectionInput.value = reflection;
    }
    growText(els.noteInput);
    growText(els.reflectionInput);
  }

  /* ================= Stats ================= */

  function lastKeys(n: number) {
    return Logic.lastKeys(activeDay, n);
  }

  function dayStats(key: string) {
    return Logic.dayStats(state.days, key);
  }

  function streak() {
    return Logic.streak(state.days, activeDay);
  }

  // Leave identical markup alone, so a background sync does not replay animations or drop focus.
  var lastHtml = new WeakMap<HTMLElement, string>();
  function setHtml(el: HTMLElement, html: string) {
    if (lastHtml.get(el) === html) return;
    lastHtml.set(el, html);
    el.innerHTML = html;
  }

  function renderHistory() {
    var last7 = lastKeys(7);
    setHtml(els.weekChart, last7.map(function (key) {
      var st = dayStats(key);
      var name = new Date(key + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short' });
      return (
        '<div class="chart-col' + (key === activeDay ? ' today' : '') + '" title="' + fullDateLabel(key) + (st.total ? ': ' + st.done + ' of ' + st.total + ' done' : ': no tasks') + '">' +
        window.Scene.mini(key, st.ratio) +
        '<span class="chart-label">' + name + '</span>' +
        '<span class="chart-count">' + (st.total ? st.done + '/' + st.total : '\u2013') + '</span>' +
        '</div>'
      );
    }).join(''));

    renderRecap(last7);
    renderSearch();
    renderCalendar();

    var keys = Object.keys(state.days)
      .filter(function (k) { return k < activeDay && hasContent({ [k]: state.days[k] }); })
      .sort()
      .reverse();
    if (!openDays) openDays = new Set(keys.filter(function (k) { return k < activeDay; }).slice(0, 1));
    setHtml(els.historyList, keys.map(dayCardHtml).join(''));
    els.emptyHistory.style.display = keys.length ? 'none' : '';
  }

  /* ----- Search ----- */

  function highlight(text: string, query: string) {
    var at = text.toLowerCase().indexOf(query);
    if (at < 0) return escapeHtml(text);
    // Long notes: show the part around the match.
    var start = at > 60 ? at - 40 : 0;
    var end = Math.min(text.length, at + query.length + 120);
    return (start ? '\u2026' : '') + escapeHtml(text.slice(start, at)) + '<mark>' + escapeHtml(text.slice(at, at + query.length)) + '</mark>' + escapeHtml(text.slice(at + query.length, end)) + (end < text.length ? '\u2026' : '');
  }

  function renderSearch() {
    var query = $<HTMLInputElement>('searchInput').value.trim().toLowerCase();
    $('historyView').classList.toggle('searching', !!query);
    $('searchClear').classList.toggle('hidden', !query);
    if (!query) { setHtml($('searchResults'), ''); return; }
    var rows: string[] = [];
    Object.keys(state.days).sort().reverse().forEach(function (k) {
      var day = state.days[k];
      function row(text: string, kind: string, done: boolean) {
        if (!text || !text.toLowerCase().includes(query)) return;
        rows.push('<button type="button" class="search-row' + (done ? ' done' : '') + '" data-found="' + k + '" dir="' + textDirection(text) + '"><span class="tick">' + (done ? checkSvg() : '') + '</span><span class="carry-choice-copy"><span class="carry-day" dir="ltr">' + dayLabel(k) + kind + '</span><span class="search-text" dir="auto">' + highlight(text, query) + '</span></span></button>');
      }
      orderedTasks(day.tasks).forEach(function (t) { row(t.text, '', t.done); });
      row(day.note, ', notes', false);
      row(day.reflection, ', what went well', false);
    });
    setHtml($('searchResults'), rows.length
      ? '<p class="search-count">' + (rows.length > 60 ? 'Latest 60 of ' + rows.length : rows.length === 1 ? '1 match' : rows.length + ' matches') + '</p>' + rows.slice(0, 60).join('')
      : '<p class="carry-empty">No task or note contains these words.</p>');
  }

  $('searchInput').addEventListener('input', renderSearch);
  $('searchInput').addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.isComposing) dismissKeyboard();
    if (e.key === 'Escape') { $<HTMLInputElement>('searchInput').value = ''; renderSearch(); }
  });
  $('searchClear').addEventListener('click', function () {
    $<HTMLInputElement>('searchInput').value = '';
    renderSearch();
    $('searchInput').focus();
  });
  $('searchResults').addEventListener('click', function (e) {
    var key = (e.target as HTMLElement).closest<HTMLElement>('[data-found]')?.dataset.found;
    if (!key) return;
    $<HTMLInputElement>('searchInput').value = '';
    renderSearch();
    showDay(key);
  });

  function showDay(key: string) {
    if (key >= activeDay) {
      comingAll = true;
      switchView('today');
      renderComing();
      if (key > activeDay) $('comingCard').scrollIntoView({ block: 'center', behavior: 'instant' });
      return;
    }
    var card = els.historyList.querySelector<HTMLDetailsElement>('[data-day="' + key + '"]');
    if (!card) return;
    card.open = true;
    card.scrollIntoView({ behavior: motionEnabled() ? 'smooth' : 'auto', block: 'center' });
  }

  // Which past days are expanded; kept across the re-renders a sync can trigger.
  var openDays: Set<string> | null = null;

  function renderRecap(keys: string[]) {
    var total = 0, planned = 0;
    var best: { n: number; key: string } = { n: 0, key: '' };
    keys.forEach(function (k) {
      var st = dayStats(k);
      total += st.done;
      planned += st.total;
      if (st.done > best.n) { best.n = st.done; best.key = k; }
    });
    var details = [];
    if (planned) details.push(Math.round(total / planned * 100) + '% of what you planned');
    if (best.n) details.push('Best day: ' + new Date(best.key + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'long' }) + ', with ' + best.n);
    var run = streak();
    els.recapLine.innerHTML =
      '<strong>' + total + (total === 1 ? ' task' : ' tasks') + ' done this week</strong>' +
      '<span>' + (details.length ? details.join('. ') + '.' : 'Your week will grow here.') +
      (run > 1 ? ' ' + run + ' days in a row fully done.' : '') + '</span>';
  }

  function dayCardHtml(k: string) {
    var tasks = orderedTasks(state.days[k].tasks);
    var done = tasks.filter(function (t) { return t.done; });
    var lis = tasks.map(function (t) {
      return (
        '<li class="' + (t.done ? 'done' : '') + '" dir="' + textDirection(t.text) + '">' +
        '<span class="tick">' + checkSvg() + '</span>' +
        '<span dir="auto">' + escapeHtml(t.text) + '</span>' +
        (t.carriedFrom ? '<span class="carried">carried over</span>' : '') +
        '</li>'
      );
    }).join('');
    function noteHtml(text: string, label: string) {
      return text ? '<div class="day-note"><b>' + label + '</b><p dir="auto">' + escapeHtml(text) + '</p></div>' : '';
    }
    return (
      '<details class="day-card" data-day="' + k + '"' + (openDays && openDays.has(k) ? ' open' : '') + '>' +
      '<summary>' + window.Scene.mini(k, tasks.length ? done.length / tasks.length : 0) +
      '<span class="day-name">' + fullDateLabel(k) + '</span>' +
      '<span class="day-stats">' + (!tasks.length ? 'Notes only' : done.length === tasks.length ? 'All ' + tasks.length + ' done' : done.length + ' of ' + tasks.length + ' done') + '</span>' +
      '</summary>' +
      '<ul>' + lis + '</ul>' +
      noteHtml(state.days[k].note, 'Notes') +
      noteHtml(state.days[k].reflection, 'What went well') +
      '<button class="del-day" data-del-day="' + k + '">Delete this day</button>' +
      '</details>'
    );
  }

  els.historyList.addEventListener('toggle', function (e) {
    var card = e.target as HTMLDetailsElement;
    if (!openDays || !card.dataset.day) return;
    if (card.open) openDays.add(card.dataset.day); else openDays.delete(card.dataset.day);
  }, true);

  /* ================= Calendar ================= */

  function currentMonth() {
    return Logic.currentMonth();
  }

  function calKey(y: number, m: number, d: number) {
    return Logic.calKey(y, m, d);
  }

  function renderCalendar() {
    els.calTitle.textContent = new Date(calView.y, calView.m, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    var first = new Date(calView.y, calView.m, 1);
    var startDow = first.getDay();
    var daysInMonth = new Date(calView.y, calView.m + 1, 0).getDate();
    var html = '<span class="cal-dow">Su</span><span class="cal-dow">Mo</span><span class="cal-dow">Tu</span><span class="cal-dow">We</span><span class="cal-dow">Th</span><span class="cal-dow">Fr</span><span class="cal-dow">Sa</span>';
    for (var i = 0; i < startDow; i++) html += '<span class="cal-day empty-cell">.</span>';
    for (var d = 1; d <= daysInMonth; d++) {
      var key = calKey(calView.y, calView.m, d);
      var st = dayStats(key);
      var written = !!state.days[key] && hasContent({ [key]: state.days[key] });
      var cls = st.exists ? (st.ratio >= 1 ? 'has-all' : st.done ? 'has-part' : 'has-open') : 'has-none';
      var todayCls = key === activeDay ? ' today-cell' : '';
      html += '<button type="button"' + (written || key === activeDay ? '' : ' disabled') + ' class="cal-day ' + cls + todayCls + '" data-cal-day="' + key + '" title="' + fullDateLabel(key) + (st.total ? ': ' + st.done + ' of ' + st.total + ' done' : '') + '">' + d + '</button>';
    }
    setHtml(els.calGrid, html);
  }

  /* ================= Settings ================= */

  function renderSettings() {
    var sel = els.resetHour;
    if (sel.options.length === 0) {
      for (var h = 0; h < 24; h++) {
        var opt = document.createElement('option');
        opt.value = String(h);
        var hour12 = h % 12 === 0 ? 12 : h % 12;
        opt.textContent = hour12 + ':00 ' + (h < 12 ? 'AM' : 'PM');
        sel.appendChild(opt);
      }
    }
    sel.value = String(state.settings.resetHour);
    els.themeSelect.value = state.settings.theme || 'dark';
    els.soundToggle.checked = !!state.settings.sound;
    els.nameInput.value = state.settings.name || '';
  }

  function renderNav() {
    document.querySelectorAll<HTMLElement>('.nav-btn').forEach(function (b) {
      b.classList.toggle('active', b.dataset.view === currentView);
      if (b.dataset.view === currentView) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    });
  }

  /* ================= Toast ================= */

  var toastMsg: HTMLElement | null = null;
  var toastAct: HTMLButtonElement | null = null;

  function toast(msg: string, action?: { label: string; fn: () => void }) {
    var el = $('toast');
    if (!toastMsg) {
      toastMsg = document.createElement('span');
      el.appendChild(toastMsg);
    }
    toastMsg.textContent = msg;
    if (toastAct) {
      toastAct.remove();
      toastAct = null;
    }
    if (action) {
      toastAct = document.createElement('button');
      toastAct.className = 'toast-act';
      toastAct.textContent = action.label;
      toastAct.addEventListener('click', function () {
        el.classList.remove('show');
        action.fn();
      });
      el.appendChild(toastAct);
    }
    el.classList.add('show');
    clearTimeout(toastTimer ?? undefined);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, action ? 6000 : 2400);
  }

  /* ================= View switching ================= */

  var viewOrder = ['today', 'history', 'settings'];
  var enterTimer: number | null = null;

  function switchView(view: string) {
    var forward = viewOrder.indexOf(view) - viewOrder.indexOf(currentView);
    if (forward) {
      // The new page slides in from the side its button is on.
      var page = $(view + 'View');
      document.querySelectorAll('.view.enter').forEach(function (v) { v.classList.remove('enter'); });
      page.style.setProperty('--from', (forward > 0 ? 36 : -36) + 'px');
      page.classList.add('enter');
      clearTimeout(enterTimer ?? undefined);
      enterTimer = setTimeout(function () { page.classList.remove('enter'); }, 700);
    }
    currentView = view;
    document.documentElement.dataset.view = view;
    document.querySelectorAll('.view').forEach(function (v) { v.classList.add('hidden'); });
    $(view + 'View').classList.remove('hidden');
    renderNav();
    dismissKeyboard();
    window.scrollTo({ top: 0, behavior: 'instant' });
    if (view === 'history') {
      calView = currentMonth();
      renderHistory();
    }
    // Text areas have no height while their page is hidden.
    if (view === 'today') renderNote();
  }

  document.querySelectorAll<HTMLElement>('.nav-btn').forEach(function (btn) {
    btn.addEventListener('click', function () { switchView(btn.dataset.view || 'today'); });
  });

  $('navAdd').addEventListener('click', function () {
    switchView('today');
    focusTaskInput();
  });
  $('emptyCarry').addEventListener('click', function () { els.carryToggle.click(); });

  els.syncPill.addEventListener('click', function () {
    switchView('settings');
    var group = els.syncRow.closest('details');
    if (!group) return;
    group.open = true;
    group.scrollIntoView({ block: 'center', behavior: 'instant' });
  });

  /* ================= Today events ================= */

  function addCurrentTask() {
    var text = els.taskInput.value;
    if (!text.trim()) { els.taskInput.focus(); return; }
    addTask(text);
    els.taskInput.value = '';
    els.taskInput.focus({ preventScroll: true });
    if (!addTarget) revealNewTask();
  }

  function focusTaskInput() {
    els.taskInput.focus();
  }

  $('addBtn').addEventListener('click', function () {
    addCurrentTask();
    dismissKeyboard();
  });

  els.taskInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.isComposing) addCurrentTask();
  });

  // A text field flattens a pasted list into one line; add it as separate tasks instead.
  els.taskInput.addEventListener('paste', function (e) {
    var pasted = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
    var lines = pasted.split(/\r?\n/).map(function (line) {
      return line.replace(/^\s*(?:[-*\u2022]\s+|\d+[.)]\s+)?(?:\[[ xX]?\]\s*)?/, '').trim();
    }).filter(Boolean);
    if (lines.length < 2 || els.taskInput.value.trim()) return;
    e.preventDefault();
    addTask(lines.join('\n'));
    revealNewTask();
  });

  function onTaskClick(e: MouseEvent) {
    var t = e.target as HTMLElement | null;
    if (!t) return;
    var check = t.closest<HTMLElement>('[data-check]');
    if (check) { toggleTask(check.dataset.check || ''); return; }
    var edit = t.closest<HTMLElement>('[data-edit]');
    if (edit) { openEdit(edit.dataset.edit || ''); return; }
  }

  els.taskList.addEventListener('click', onTaskClick);
  els.doneList.addEventListener('click', onTaskClick);

  els.carryToggle.addEventListener('click', function () {
    selectedCarry.clear();
    renderCarry(true);
    showDialog('carryModal');
  });
  $('carryClose').addEventListener('click', closeCarry);
  $('carryModal').addEventListener('click', function (e) {
    if (e.target === $('carryModal')) closeCarry();
  });

  /* ================= Edit modal ================= */

  const EDIT_GHOST_WINDOW_MS = 600;

  function suppressGhostClick() {
    var done = false;
    function kill(e: MouseEvent) {
      if (done || !e.isTrusted) return;
      done = true;
      e.preventDefault();
      e.stopPropagation();
      window.removeEventListener('click', kill, true);
    }
    window.addEventListener('click', kill, true);
    setTimeout(function () { done = true; window.removeEventListener('click', kill, true); }, EDIT_GHOST_WINDOW_MS);
  }

  function resizeEditText() {
    els.editText.style.height = 'auto';
    var maxHeight = parseFloat(window.getComputedStyle(els.editText).maxHeight) || Math.floor(window.innerHeight * 0.42);
    var targetHeight = Math.min(els.editText.scrollHeight, maxHeight);
    els.editText.style.height = targetHeight + 'px';
    els.editText.style.overflowY = els.editText.scrollHeight > maxHeight ? 'auto' : 'hidden';
  }

  function openEdit(id: string, dayKey?: string) {
    var key = dayKey || activeDay;
    var day = state.days[key];
    if (!day) return;
    var task = day.tasks.find(function (t) { return t.id === id; });
    if (!task) return;
    editId = id;
    editDayKey = key;
    els.editText.value = task.text;
    var later = key > activeDay;
    els.editRow.classList.toggle('hidden', key < activeDay);
    els.editFocusBtn.classList.toggle('hidden', later);
    els.editPostponeBtn.textContent = later ? 'Move' : 'Postpone';
    $('editToday').classList.toggle('hidden', !later);
    $('editRepeatRow').classList.add('hidden');
    renderEditRepeat();
    els.editFocusBtn.textContent = day.focus === id ? 'Clear focus' : 'Set as focus';
    els.editPostponeBtn.classList.toggle('hidden', task.done);
    els.editPostponeRow.classList.add('hidden');
    els.editDate.value = '';
    els.editDate.min = shiftKey(activeDay, 1);
    showDialog('editModal');
    editOpenAt = Date.now();
    resizeEditText();
    if (!isTouchScreen()) {
      els.editText.focus();
      els.editText.setSelectionRange(els.editText.value.length, els.editText.value.length);
    }
  }

  function renderEditRepeat() {
    var rule = editId ? ruleOf(editId) : null;
    $('editRepeatBtn').textContent = rule ? repeatLabel(rule.days) : 'Repeat';
    document.querySelectorAll<HTMLElement>('#editRepeatDays [data-dow]').forEach(function (b) {
      b.setAttribute('aria-pressed', String(!!rule && rule.days.includes(+(b.dataset.dow || 0))));
    });
    $('editRepeatAll').textContent = rule ? 'Stop repeating' : 'Every day';
  }

  function changeRepeat(change: (days: number[]) => number[]) {
    var task = editId && state.days[editDayKey || activeDay]?.tasks.find(function (t) { return t.id === editId; });
    if (!task) return;
    var rule = ruleOf(task.id);
    setRepeat(Logic.repeatId(task.id), task.text, change(rule ? rule.days : []), rule ? rule.from : shiftKey(editDayKey || activeDay, 1));
    haptic(6);
    save();
    renderEditRepeat();
  }

  $('editRepeatDays').innerHTML = [0, 1, 2, 3, 4, 5, 6].map(function (d) {
    var date = new Date(2026, 1, 1 + d);
    return '<button type="button" data-dow="' + d + '" aria-pressed="false" aria-label="' + date.toLocaleDateString(undefined, { weekday: 'long' }) + '">' + date.toLocaleDateString('en', { weekday: 'short' }).slice(0, 2) + '</button>';
  }).join('');
  $('editRepeatBtn').addEventListener('click', function () {
    els.editPostponeRow.classList.add('hidden');
    $('editRepeatRow').classList.toggle('hidden');
  });
  $('editRepeatDays').addEventListener('click', function (e) {
    var button = (e.target as HTMLElement).closest<HTMLElement>('[data-dow]');
    if (!button) return;
    var dow = +(button.dataset.dow || 0);
    changeRepeat(function (days) { return days.includes(dow) ? days.filter(function (d) { return d !== dow; }) : days.concat(dow); });
  });
  $('editRepeatAll').addEventListener('click', function () {
    changeRepeat(function (days) { return days.length ? [] : [0, 1, 2, 3, 4, 5, 6]; });
  });

  function closeEdit(discard = false) {
    if (!editId) return;
    var editedTask = state.days[editDayKey || activeDay]?.tasks.find(function (t) { return t.id === editId; });
    if (!discard && editedTask && els.editText.value.trim() !== editedTask.text && !confirm('Discard your unsaved changes?')) return;
    var closedId = editId;
    var closedDayKey = editDayKey || activeDay;
    editId = null;
    editDayKey = null;
    hideDialog('editModal');
    render();
    if (closedDayKey !== activeDay) {
      var carryEditButton = Array.from(els.carryList.querySelectorAll<HTMLElement>('[data-carry-edit]')).find(function (el) {
        return el.dataset.carryEdit === closedId && el.dataset.carryDay === closedDayKey;
      });
      if (carryEditButton) carryEditButton.focus({ preventScroll: true });
      return;
    }
    var editButton = Array.from(els.taskList.querySelectorAll<HTMLElement>('[data-edit]')).find(function (el) { return el.dataset.edit === closedId; });
    if (editButton) editButton.focus({ preventScroll: true });
  }

  function postponeFromEdit(targetKey: string) {
    if (!editId) return;
    var sourceKey = editDayKey || activeDay;
    if (targetKey < activeDay || (targetKey === activeDay && sourceKey === activeDay)) { toast('Pick a day after today'); return; }
    if (targetKey === sourceKey) { toast('It is already on that day'); return; }
    var text = els.editText.value.trim();
    if (!text) { els.editText.focus(); return; }
    var id = editId;
    closeEdit(true);
    postponeTask(id, targetKey, text, sourceKey);
  }

  els.editClose.addEventListener('click', function () { closeEdit(); });
  els.editModal.addEventListener('click', function (e) {
    if (e.target === els.editModal && Date.now() - editOpenAt > 600) closeEdit();
  });
  els.editSave.addEventListener('click', function () {
    if (!editId) return;
    var text = els.editText.value.trim();
    if (text) { editTask(editId, text, editDayKey || activeDay); closeEdit(); }
  });
  els.editText.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); els.editSave.click(); }
    if (e.key === 'Escape') { e.stopPropagation(); closeEdit(); }
  });
  els.editText.addEventListener('input', resizeEditText);
  window.addEventListener('resize', function () {
    if (editId) resizeEditText();
    growText(els.noteInput);
    growText(els.reflectionInput);
  });
  els.editFocusBtn.addEventListener('click', function () {
    if (!editId) return;
    toggleFocus(editId);
    var day = today();
    els.editFocusBtn.textContent = day.focus === editId ? 'Clear focus' : 'Set as focus';
  });
  els.editPostponeBtn.addEventListener('click', function () {
    $('editRepeatRow').classList.add('hidden');
    els.editPostponeRow.classList.toggle('hidden');
  });
  els.editPostponeRow.addEventListener('click', function (e) {
    var t = e.target as HTMLElement | null;
    if (!t) return;
    var btn = t.closest<HTMLElement>('[data-postpone]') as HTMLElement;
    if (!btn) return;
    postponeFromEdit(btn.dataset.postpone === 'today' ? activeDay : btn.dataset.postpone === 'week' ? shiftKey(activeDay, 7) : shiftKey(activeDay, 1));
  });
  els.editDate.addEventListener('change', function () {
    if (els.editDate.value) postponeFromEdit(els.editDate.value);
  });
  els.editDeleteBtn.addEventListener('click', function () {
    if (!editId) return;
    var id = editId;
    var from = editDayKey || activeDay;
    closeEdit(true);
    removeTask(id, from);
  });

  els.carryList.addEventListener('change', function (e) {
    var input = e.target as HTMLInputElement;
    if (!input.matches('input[data-carry]')) return;
    var key = carryKey(input.dataset.carry || '', input.dataset.carryId || '');
    if (input.checked) selectedCarry.add(key); else selectedCarry.delete(key);
    updateCarrySelection();
  });

  els.carryList.addEventListener('click', function (e) {
    var target = e.target as HTMLElement | null;
    var button = target && target.closest<HTMLElement>('[data-carry-edit]');
    if (!button) return;
    e.preventDefault();
    e.stopPropagation();
    openEdit(button.dataset.carryEdit || '', button.dataset.carryDay || '');
  });

  $('carrySelected').addEventListener('click', function () {
    var chosen = carryCandidates().filter(function (c) { return selectedCarry.has(carryKey(c.day, c.task.id)); });
    if (!chosen.length) return;
    closeCarry();
    selectedCarry.clear();
    carryMany(chosen);
  });

  $('carryAll').addEventListener('click', function () {
    closeCarry();
    carryAll();
  });

  els.doneToggle.addEventListener('click', function () {
    doneOpen = !doneOpen;
    try { localStorage.setItem(DONE_FOLDED_KEY, doneOpen ? '0' : '1'); } catch (e) { /* storage unavailable */ }
    els.doneToggle.classList.toggle('open', doneOpen);
    els.doneList.classList.toggle('hidden', !doneOpen);
  });

  $('focusClear').addEventListener('click', function () {
    today().focus = null;
    save();
    renderToday();
  });

  $('focusStartBtn').addEventListener('click', openFocusModal);

  els.noteInput.addEventListener('input', function () {
    today().note = els.noteInput.value;
    growText(els.noteInput);
    save();
  });

  els.reflectionInput.addEventListener('input', function () {
    today().reflection = els.reflectionInput.value;
    growText(els.reflectionInput);
    save();
  });

  /* ================= History events ================= */

  els.historyList.addEventListener('click', function (e) {
    var t = e.target as HTMLElement | null;
    if (!t) return;
    var btn = t.closest<HTMLElement>('[data-del-day]');
    if (!btn) return;
    var day = state.days[btn.dataset.delDay || ''];
    if (!day) return;
    if (confirm('Delete this day from all your devices? You can bring it back for 30 days from Recently deleted.')) {
      Logic.clearDay(day, Date.now());
      undoEntry = null;
      save();
      render();
      toast('Day moved to Recently deleted');
    }
  });

  els.calGrid.addEventListener('click', function (e) {
    var t = e.target as HTMLElement | null;
    if (!t) return;
    var cell = t.closest<HTMLElement>('[data-cal-day]');
    if (!cell || cell.classList.contains('empty-cell')) return;
    showDay(cell.dataset.calDay || activeDay);
  });

  $('calPrev').addEventListener('click', function () {
    calView.m--;
    if (calView.m < 0) { calView.m = 11; calView.y--; }
    renderCalendar();
  });

  $('calNext').addEventListener('click', function () {
    calView.m++;
    if (calView.m > 11) { calView.m = 0; calView.y++; }
    renderCalendar();
  });

  /* ================= Recently deleted and daily copies ================= */

  function sheetRow(title: string, detail: string, action: string, attrs: string) {
    return '<div class="carry-choice restore-row" dir="' + textDirection(title) + '"><span class="carry-choice-copy"><span class="carry-day" dir="ltr">' + escapeHtml(detail) + '</span>' +
      '<span class="carry-text" dir="auto">' + escapeHtml(title) + '</span></span><button type="button" class="timer-btn" ' + attrs + ' aria-label="' + escapeHtml(action + ': ' + title) + '">' + action + '</button></div>';
  }

  function openRestore(title: string, copy: string, rows: string, empty: string) {
    $('restoreTitle').textContent = title;
    $('restoreCopy').textContent = copy;
    $('restoreList').innerHTML = rows || '<p class="carry-empty">' + empty + '</p>';
    if ($('restoreModal').classList.contains('hidden')) showDialog('restoreModal');
  }

  function openTrash() {
    var rows = Logic.trashList(state.days, Date.now()).map(function (entry) {
      var kind = entry.item.kind === 'note' ? 'Notes, ' : entry.item.kind === 'reflection' ? 'What went well, ' : '';
      return sheetRow(entry.item.text, kind + dayLabel(entry.day), 'Restore', 'data-restore="' + escapeHtml(entry.id) + '" data-restore-day="' + entry.day + '"');
    }).join('');
    openRestore('Recently deleted', 'Deleted tasks and notes stay here for 30 days.', rows, 'Nothing here. Anything you delete will wait here for 30 days.');
  }

  function openCopies() {
    dailyStore('readonly', function (s) { return s.getAllKeys(); }).catch(function () { return []; }).then(function (keys) {
      var rows = keys.map(String).sort().reverse().map(function (key) {
        var day = key.slice(0, 10);
        return sheetRow(key.length > 10 ? 'Before importing a backup' : 'Start of ' + fullDateLabel(day), dayLabel(day), 'Bring back', 'data-copy="' + escapeHtml(key) + '"');
      }).join('');
      openRestore('Daily copies', 'Brings back tasks and notes that are missing now. Nothing you have today is changed or removed.', rows, 'The first copy is made once you have something to keep.');
    });
  }

  $('trashBtn').addEventListener('click', openTrash);
  $('historyTrash').addEventListener('click', openTrash);
  $('copiesBtn').addEventListener('click', openCopies);
  $('restoreClose').addEventListener('click', function () { hideDialog('restoreModal'); });
  $('restoreModal').addEventListener('click', function (e) {
    if (e.target === $('restoreModal')) { hideDialog('restoreModal'); return; }
    var button = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-restore], button[data-copy]');
    if (!button) return;
    undoEntry = null;
    if (button.dataset.restore) {
      var day = button.dataset.restoreDay || '';
      if (!Logic.restoreTrash(state.days, day, button.dataset.restore, Date.now())) return;
      save();
      render();
      openTrash();
      toast('Restored to ' + dayLabel(day));
      return;
    }
    button.disabled = true;
    dailyStore('readonly', function (s) { return s.get(button!.dataset.copy || ''); }).then(function (json) {
      var count = Logic.recoverMissing(state.days, JSON.parse(json), Date.now());
      if (count) { save(); render(); }
      hideDialog('restoreModal');
      toast(count ? count + (count === 1 ? ' item' : ' items') + ' brought back' : 'Nothing is missing. You already have it all.');
    }).catch(function () {
      button!.disabled = false;
      toast('Could not read this copy');
    });
  });

  /* ================= Settings events ================= */

  els.resetHour.addEventListener('change', function () {
    state.settings.resetHour = +els.resetHour.value;
    save();
    ensureDay(true);
    toast('New day starts at ' + els.resetHour.options[els.resetHour.selectedIndex].textContent);
  });

  els.themeSelect.addEventListener('change', function () {
    state.settings.theme = els.themeSelect.value;
    save();
    applyTheme();
    toast('Theme updated');
  });

  /* ================= Appearance ================= */

  window.Scene.init($('scene'), playScene);

  function applyAppearance() {
    document.documentElement.dataset.ui = 'zen';
    var compact = false;
    try {
      var saved = localStorage.getItem('daily-fresh-compact');
      compact = saved === null ? localStorage.getItem('daily-fresh-ui') === 'focus' : saved === 'true';
    } catch (e) {}
    document.documentElement.dataset.compact = String(compact);
    ($('compactToggle') as HTMLInputElement).checked = compact;
  }

  const carryIcons: Array<{ key: string; label: string; paths: string }> = [
    { key: 'history', label: 'History', paths: '<path d="M3 4v5h5"/><path d="M3.5 9a9 9 0 1 1-.3 6"/><path d="M12 7v5l3 2"/>' },
    { key: 'clock', label: 'Clock', paths: '<circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/>' },
    { key: 'bulb', label: 'Idea', paths: '<path d="M9 18h6M9 21h6M8 14a6 6 0 1 1 8 0l-1 2H9z"/>' },
    { key: 'calendar', label: 'Calendar', paths: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v4M17 3v4M3 10h18M8 14h3M8 17h6"/>' },
    { key: 'inbox', label: 'Inbox', paths: '<path d="M5 4h14l3 11v5H2v-5zM2 15h6l2 3h4l2-3h6"/>' },
    { key: 'bookmark', label: 'Bookmark', paths: '<path d="M6 3h12v18l-6-4-6 4z"/>' },
    { key: 'sparkles', label: 'Sparkles', paths: '<path d="m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5zM20 2v4M18 4h4"/>' },
    { key: 'rewind', label: 'Rewind', paths: '<path d="m11 5-9 7 9 7zm11 0-9 7 9 7z"/>' },
    { key: 'archive', label: 'Archive', paths: '<rect x="3" y="3" width="18" height="5" rx="1"/><path d="M5 8v13h14V8M9 12h6"/>' },
    { key: 'sunrise', label: 'Sunrise', paths: '<path d="M2 20h20M2 16h20M6 16a6 6 0 0 1 12 0M12 2v4M3 8l3 3M21 8l-3 3"/>' }
  ];
  function carryIconSvg(paths: string): string {
    return '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>';
  }
  function carryChoiceButton(icon: typeof carryIcons[number], chosen: string): string {
    return '<button class="carry-icon-option" data-carry-icon="' + icon.key + '" aria-pressed="' + (chosen === icon.key) + '">' + carryIconSvg(icon.paths) + '<span>' + icon.label + '</span></button>';
  }
  function applyCarryIcon(key: string) {
    var chosen = carryIcons.find(function (icon) { return icon.key === key; }) || carryIcons[0];
    $('carryIcon').innerHTML = carryIconSvg(chosen.paths);
    var quick = carryIcons.slice(0, 3);
    if (!quick.some(function (icon) { return icon.key === chosen.key; })) quick[2] = chosen;
    $('carryIconPicker').innerHTML = quick.map(function (icon) { return carryChoiceButton(icon, chosen.key); }).join('') + '<button class="icon-more" id="moreCarryIcons" aria-haspopup="dialog" aria-controls="carryIconModal"><span aria-hidden="true">···</span>More</button>';
    $('allCarryIcons').innerHTML = carryIcons.map(function (icon) { return carryChoiceButton(icon, chosen.key); }).join('');
  }
  try { applyCarryIcon(localStorage.getItem('daily-fresh-carry-icon') || 'history'); } catch (e) { applyCarryIcon('history'); }
  function chooseCarryIcon(e: Event) {
    var target = e.target as HTMLElement;
    if (target.closest('#moreCarryIcons')) { showDialog('carryIconModal'); return; }
    var button = target.closest<HTMLElement>('[data-carry-icon]');
    if (!button) return;
    var key = button.dataset.carryIcon || 'history';
    var fromDialog = !!button.closest('#carryIconModal');
    if (fromDialog) hideDialog('carryIconModal');
    applyCarryIcon(key);
    var selected = $('carryIconPicker').querySelector<HTMLElement>('[aria-pressed="true"]');
    if (selected) selected.focus({ preventScroll: true });
    try { localStorage.setItem('daily-fresh-carry-icon', key); } catch (e) {}
  }
  $('carryIconPicker').addEventListener('click', chooseCarryIcon);
  $('allCarryIcons').addEventListener('click', chooseCarryIcon);

  const homeIcons = [
    { key: 'leaf', label: 'Fresh' }, { key: 'check', label: 'Check' },
    { key: 'sunrise', label: 'Sunrise' }, { key: 'orbit', label: 'Orbit' },
    { key: 'bloom', label: 'Bloom' }, { key: 'spark', label: 'Spark' },
    { key: 'pages', label: 'Pages' }, { key: 'focus', label: 'Focus' }
  ];
  var chosenHomeIcon = 'leaf';
  function homeChoiceButton(icon: typeof homeIcons[number]): string {
    return '<button class="home-icon-option" data-home-icon="' + icon.key + '" aria-pressed="' + (chosenHomeIcon === icon.key) + '"><img src="icons/home/' + icon.key + '-180.png" width="44" height="44" alt=""><span>' + icon.label + '</span></button>';
  }
  function applyHomeIcon(key: string) {
    var chosen = homeIcons.find(function (icon) { return icon.key === key; }) || homeIcons[0];
    chosenHomeIcon = chosen.key;
    var quick = homeIcons.slice(0, 3);
    if (!quick.some(function (icon) { return icon.key === chosen.key; })) quick[2] = chosen;
    $('homeIconPicker').innerHTML = quick.map(homeChoiceButton).join('') + '<button class="icon-more" id="moreHomeIcons" aria-haspopup="dialog" aria-controls="homeIconModal"><span aria-hidden="true">···</span>More</button>';
    $('allHomeIcons').innerHTML = homeIcons.map(homeChoiceButton).join('');
    ($('homeIconPreview') as HTMLImageElement).src = 'icons/home/' + chosen.key + '-180.png';
    $('homeIconName').textContent = chosen.label;
    var url = new URL('install/' + chosen.key + '.html', new URL('./', location.href)).href;
    ($('homeSetupUrl') as HTMLInputElement).value = url;
    ($('homeSetupOpen') as HTMLAnchorElement).href = url;
    ($('homeIconDownload') as HTMLAnchorElement).href = 'icons/home/' + chosen.key + '-512.png';
  }
  try { applyHomeIcon(localStorage.getItem('daily-fresh-home-icon') || 'leaf'); } catch (e) { applyHomeIcon('leaf'); }
  function chooseHomeIcon(e: Event) {
    var target = e.target as HTMLElement;
    if (target.closest('#moreHomeIcons')) { showDialog('homeIconModal'); return; }
    var button = target.closest<HTMLElement>('[data-home-icon]');
    if (!button) return;
    var fromDialog = !!button.closest('#homeIconModal');
    var key = button.dataset.homeIcon || 'leaf';
    var focusedIndex = Array.from($('allHomeIcons').children).indexOf(button);
    applyHomeIcon(key);
    var chosen = fromDialog ? $('allHomeIcons').children[focusedIndex] : $('homeIconPicker').querySelector('[aria-pressed="true"]');
    if (chosen) (chosen as HTMLElement).focus({ preventScroll: true });
    try { localStorage.setItem('daily-fresh-home-icon', chosenHomeIcon); } catch (e) {}
  }
  $('homeIconPicker').addEventListener('click', chooseHomeIcon);
  $('allHomeIcons').addEventListener('click', chooseHomeIcon);
  $('homeIconSetup').addEventListener('click', function () { showDialog('homeIconSetupModal'); });
  $('homeIconContinue').addEventListener('click', function () { hideDialog('homeIconModal'); showDialog('homeIconSetupModal'); });
  $('homeCopyLink').addEventListener('click', function () {
    var input = $('homeSetupUrl') as HTMLInputElement;
    if (navigator.clipboard) navigator.clipboard.writeText(input.value).then(function () { toast('Link copied — paste it in Safari'); }).catch(function () { input.focus(); input.select(); });
    else { input.focus(); input.select(); }
  });
  [
    { modal: 'carryIconModal', close: 'carryIconClose' },
    { modal: 'homeIconModal', close: 'homeIconClose' },
    { modal: 'homeIconSetupModal', close: 'homeSetupClose' }
  ].forEach(function (item) {
    $(item.close).addEventListener('click', function () { hideDialog(item.modal); });
    $(item.modal).addEventListener('click', function (e) { if (e.target === $(item.modal)) hideDialog(item.modal); });
  });

  function updateSky() {
    var before = document.documentElement.dataset.phase;
    window.Scene.setTime(new Date());
    if (document.documentElement.dataset.phase !== before) applyTheme();
  }
  setInterval(updateSky, 60000);

  applyAppearance();
  function applyPalette(palette: string) {
    var valid = ['forest', 'ocean', 'plum', 'clay'];
    var chosen = valid.includes(palette) ? palette : 'forest';
    document.documentElement.dataset.palette = chosen;
    document.querySelectorAll<HTMLElement>('[data-palette].palette-option').forEach(function (button) {
      button.setAttribute('aria-pressed', String(button.dataset.palette === chosen));
    });
    applyTheme();
  }
  try { applyPalette(localStorage.getItem('daily-fresh-palette') || 'forest'); } catch (e) { applyPalette('forest'); }
  document.querySelectorAll<HTMLElement>('[data-palette].palette-option').forEach(function (button) {
    button.addEventListener('click', function () {
      var palette = button.dataset.palette || 'forest';
      applyPalette(palette);
      try { localStorage.setItem('daily-fresh-palette', palette); } catch (e) {}
    });
  });
  $('compactToggle').addEventListener('change', function () {
    var compact = ($('compactToggle') as HTMLInputElement).checked;
    document.documentElement.dataset.compact = String(compact);
    try { localStorage.setItem('daily-fresh-compact', String(compact)); } catch (e) {}
  });

  ($('motionToggle') as HTMLInputElement).checked = motionPreference;
  $('motionToggle').addEventListener('change', function () {
    motionPreference = ($('motionToggle') as HTMLInputElement).checked;
    try { localStorage.setItem('daily-fresh-motion', String(motionPreference)); } catch (e) {}
    applyMotion();
    renderToday();
  });

  els.soundToggle.addEventListener('change', function () {
    state.settings.sound = els.soundToggle.checked;
    save();
    if (state.settings.sound) completeChime();
    toast('Sounds ' + (state.settings.sound ? 'on' : 'off'));
  });

  els.nameInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.isComposing) dismissKeyboard();
  });
  els.nameInput.addEventListener('change', function () {
    state.settings.name = els.nameInput.value.trim();
    save();
    lastGreeting = '';
    renderToday();
    toast('Name saved');
  });

  /* ================= Sync events ================= */

  els.syncStart.addEventListener('click', function () {
    els.syncStart.disabled = true;
    els.syncStatus.textContent = 'Pairing\u2026';
    els.syncStatus.classList.remove('offline');
    window.Sync.start().then(function () {
      render();
      toast('Sync started \u2014 scan or enter the code on your other device');
    }).catch(function (e) {
      var msg = (e && e.code) ? e.code : ((e && e.message) ? e.message : String(e));
      els.syncStatus.textContent = 'Sync failed: ' + msg;
      els.syncStatus.classList.add('offline');
      toast('Sync failed \u2014 ' + msg);
    }).finally(function () { els.syncStart.disabled = false; });
  });

  els.syncPairBtn.addEventListener('click', function () {
    var v = els.syncInput.value;
    if (!v.trim()) return;
    els.syncPairBtn.disabled = true;
    els.syncStatus.textContent = 'Pairing\u2026';
    els.syncStatus.classList.remove('offline');
    window.Sync.pair(v).then(function () {
      els.syncInput.value = '';
      render();
      toast('Paired \u2014 syncing with your other device');
    }).catch(function (e) {
      var msg = (e && e.code) ? e.code : ((e && e.message) ? e.message : String(e));
      els.syncStatus.textContent = 'Pairing failed: ' + msg;
      els.syncStatus.classList.add('offline');
      toast('Pairing failed \u2014 ' + msg);
    }).finally(function () { els.syncPairBtn.disabled = false; });
  });

  els.syncInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && els.syncInput.value.trim()) { dismissKeyboard(); els.syncPairBtn.click(); }
  });

  els.syncReveal.addEventListener('click', function () {
    var open = els.syncReveal.dataset.open === '1';
    els.syncReveal.dataset.open = open ? '0' : '1';
    els.syncReveal.textContent = open ? 'Show code' : 'Hide code';
    renderSync();
  });

  els.syncCopy.addEventListener('click', function () {
    var code = window.Sync.getCode();
    if (code && navigator.clipboard) navigator.clipboard.writeText(code);
    toast('Code copied');
  });

  els.syncUnpair.addEventListener('click', function () {
    if (!confirm('Stop syncing? Tasks on this device stay here.')) return;
    window.Sync.unpair();
    render();
    toast('Sync stopped');
  });

  function currentSyncLog() {
    return (window.Sync && window.Sync.getLog) ? window.Sync.getLog() : [];
  }

  function fallbackCopy(text: string, done: (ok: boolean) => void) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) {}
    ta.remove();
    done(ok);
  }

  els.copyLogBtn.addEventListener('click', function () {
    var text = JSON.stringify(currentSyncLog(), null, 2);
    function done(ok: boolean) { toast(ok ? 'Sync log copied' : 'Copy failed \u2014 select and copy manually'); }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }).catch(function () { fallbackCopy(text, done); });
    } else {
      fallbackCopy(text, done);
    }
  });

  els.viewLogBtn.addEventListener('click', function () {
    var el = els.syncLogView;
    var hidden = el.classList.toggle('hidden');
    els.viewLogBtn.textContent = hidden ? 'View log' : 'Hide log';
    if (!hidden) {
      var lines = currentSyncLog().slice(-60).map(function (e) {
        var d = new Date(e.t);
        return d.toISOString().replace('T', ' ').slice(0, 19) + '  ' + e.type + '  ' + e.msg;
      });
      el.textContent = lines.length ? lines.join('\n') : '(no sync log entries yet)';
    }
  });

  function eraseAll() {
    dailyStore('readwrite', function (s) { return s.clear(); }).catch(function () {});
    undoEntry = null;
    state = {
      settings: state.settings,
      days: {},
      onboarded: true
    };
    activeDay = currentDayKey();
    state.activeDay = activeDay;
    state.days[activeDay] = newDayObj();
    save();
    render();
    toast('Everything erased — a fresh start');
  }

  function openEraseModal() {
    var modal = $('eraseModal');
    showDialog('eraseModal');
    var input = $('eraseInput') as HTMLInputElement;
    input.value = '';
    $('eraseGo')!.classList.remove('enabled');
    ($('eraseGo') as HTMLButtonElement).disabled = true;
    setTimeout(function () { input.focus(); }, 150);
  }

  function closeEraseModal() {
    hideDialog('eraseModal');
  }

  $('resetDataBtn').addEventListener('click', openEraseModal);
  $('eraseCancel').addEventListener('click', closeEraseModal);
  $('eraseClose').addEventListener('click', closeEraseModal);
  $('eraseModal').addEventListener('click', function (e) {
    if ((e.target as HTMLElement).id === 'eraseModal') closeEraseModal();
  });
  $('eraseInput').addEventListener('input', function () {
    var v = (this as HTMLInputElement).value.trim().toUpperCase();
    var ok = v === 'DELETE ALL';
    ($('eraseGo') as HTMLButtonElement).disabled = !ok;
    $('eraseGo')!.classList.toggle('enabled', ok);
  });
  $('eraseInput').addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !($('eraseGo') as HTMLButtonElement).disabled) {
      closeEraseModal();
      eraseAll();
    }
  });
  $('eraseGo').addEventListener('click', function () {
    closeEraseModal();
    eraseAll();
  });

  $('updateBtn').addEventListener('click', async function () {
    var button = $('updateBtn') as HTMLButtonElement;
    button.disabled = true;
    button.textContent = 'Updating…';
    dismissKeyboard();
    try {
      var probeUrl = new URL('./index.html', location.href);
      probeUrl.searchParams.set('_updateCheck', String(Date.now()));
      var response = await fetch(probeUrl, { cache: 'no-store', signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error('Update check failed');
      await window.AppUpdates.refresh({
        getRegistration: async function () {
          return navigator.serviceWorker ? navigator.serviceWorker.getRegistration() : undefined;
        },
        timeoutMs: 15000,
        reload: function () {
          var url = new URL(location.href);
          url.searchParams.set('_refresh', String(Date.now()));
          url.searchParams.set('_returnTo', 'update');
          url.searchParams.set('_previousVersion', APP_VERSION);
          location.replace(url.toString());
        }
      });
    } catch (e) {
      button.disabled = false;
      button.textContent = 'Update';
      toast('Could not check for an update. Check your connection and try again.');
    }
  });

  /* ================= Backup ================= */

  els.exportBtn.addEventListener('click', function () {
    var payload = {
      version: APP_VERSION,
      exportedAt: new Date().toISOString(),
      state: state,
      syncLog: (window.Sync && window.Sync.getLog) ? window.Sync.getLog() : []
    };
    var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'daily-fresh-backup-' + activeDay + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 3000);
    toast('Backup downloaded (includes sync log)');
  });

  els.importBtn.addEventListener('click', function () { els.importFile.click(); });

  els.importFile.addEventListener('change', function () {
    var input = this as HTMLInputElement;
    if (!input.files || !input.files.length) return;
    var file = input.files[0];
    input.value = '';
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var result = reader.result;
        var data = JSON.parse(typeof result === 'string' ? result : '');
        if (data && data.state) data = data.state;
        if (!Logic.isBackup(data)) throw new Error('invalid');
        undoEntry = null;
        keepDailyCopy(currentDayKey() + ' before import', state.days, true);
        state = Logic.migrate(data);
        state.onboarded = true;
        activeDay = currentDayKey();
        state.activeDay = activeDay;
        if (!state.days[activeDay]) state.days[activeDay] = newDayObj();
        save();
        applyTheme();
        render();
        toast('Backup restored');
      } catch (err) {
        toast('Import failed \u2014 invalid file');
      }
    };
    reader.readAsText(file);
  });

  /* ================= Drag & drop (pointer events for mouse, native touch events for iOS) ================= */

  var dragState: { id: string | undefined; el: HTMLElement; startClientY: number | null; moved: boolean; startTop: number; dy: number } | null = null;
  var touchTimer: number | null = null;
  var suppressClick = false;
  var autoScrollTimer: number | null = null;
  var dragIsTouch = false;

  function beginDrag(li: HTMLElement, isTouch: boolean) {
    clearTimeout(touchTimer ?? undefined);
    li.classList.remove('armed');
    dragIsTouch = isTouch;
    suppressClick = true;
    dragState = { id: li.dataset.id, el: li, startClientY: null, moved: false, startTop: li.getBoundingClientRect().top, dy: 0 };
    li.classList.add('dragging');
    li.style.touchAction = 'none';
    li.style.animation = 'none';
    if (isTouch) document.documentElement.classList.add('no-scroll-drag');
    haptic(10);
  }

  function armTask(li: HTMLElement) {
    li.classList.add('armed');
    li.style.touchAction = 'none';
    haptic(12);
  }

  var dragLists = [els.taskList, els.doneList];

  // ----- Mouse: a short stable press (300ms) arms the task — it lifts and vibrates.
  // Sliding then drags it; releasing without sliding opens the edit screen.
  // Single clicks still hit the check/buttons directly. -----

  var mousePress: { li: HTMLElement; x: number; y: number; armed: boolean } | null = null;
  var mouseTimer: number | null = null;

  dragLists.forEach(function (list) {
    list.addEventListener('pointerdown', function (e) {
      suppressClick = false;
      if (e.pointerType !== 'mouse') return;
      if (e.button !== 0) return;
      var t = e.target as HTMLElement | null;
      if (!t) return;
      if (t.closest('button')) return;
      var li = t.closest<HTMLElement>('.task');
      if (!li || li.classList.contains('done')) return;
      clearTimeout(mouseTimer ?? undefined);
      mousePress = { li: li, x: e.clientX, y: e.clientY, armed: false };
      mouseTimer = setTimeout(function () {
        if (!mousePress || mousePress.li !== li) return;
        mousePress.armed = true;
        armTask(li);
      }, 300);
    });
  });

  window.addEventListener('pointermove', function (e) {
    if (dragState && !dragIsTouch) { applyDrag(e.clientX, e.clientY); return; }
    if (!mousePress) return;
    var dx = e.clientX - mousePress.x;
    var dy = e.clientY - mousePress.y;
    if (Math.abs(dx) > 8 || Math.abs(dy) > 8) {
      var press = mousePress;
      mousePress = null;
      clearTimeout(mouseTimer ?? undefined);
      if (press.armed) { beginDrag(press.li, false); applyDrag(e.clientX, e.clientY); }
    }
  });

  window.addEventListener('pointerup', function () {
    clearTimeout(mouseTimer ?? undefined);
    if (!dragIsTouch) {
      if (dragState) { endDrag(true); mousePress = null; return; }
      if (mousePress && mousePress.armed) {
        var id = mousePress.li.dataset.id;
        mousePress = null;
        suppressGhostClick();
        if (id) openEdit(id);
        return;
      }
    }
    mousePress = null;
  });
  window.addEventListener('pointercancel', function () {
    if (!dragIsTouch) endDrag(false);
    if (mousePress) mousePress.li.classList.remove('armed');
    mousePress = null;
    clearTimeout(mouseTimer ?? undefined);
  });

  // ----- Touch: native touch events (stable press 300ms arms; sliding drags, releasing opens edit) -----
  // Swiping (vertical move) scrolls the page; only a stationary press arms the task.
  // iOS/WKWebView claims touch gestures (scroll, text selection, callouts) and cancels
  // the pointer stream, so we drive the drag from native touch events directly.

  function isTouchScreen() {
    return window.matchMedia('(hover: none)').matches;
  }

  // A sideways swipe on an open task: right completes it, left moves it to tomorrow.
  const SWIPE_COMMIT = 84;
  var swipe: { li: HTMLElement; body: HTMLElement; x: number; dx: number } | null = null;
  try { swipeLearned = localStorage.getItem('daily-fresh-swiped') === 'true'; } catch (e) {}

  function moveSwipe(clientX: number) {
    if (!swipe) return;
    var raw = clientX - swipe.x;
    // Past the commit point the row resists, so the threshold can be felt.
    var over = Math.max(0, Math.abs(raw) - SWIPE_COMMIT);
    var dx = Math.sign(raw) * (Math.min(Math.abs(raw), SWIPE_COMMIT) + over * 0.35);
    var wasReady = Math.abs(swipe.dx) >= SWIPE_COMMIT;
    var ready = Math.abs(raw) >= SWIPE_COMMIT;
    swipe.dx = dx;
    if (ready !== wasReady && ready) haptic(10);
    swipe.li.dataset.swipe = raw > 0 ? 'done' : 'later';
    swipe.li.classList.toggle('swipe-ready', ready);
    swipe.body.style.transform = 'translateX(' + dx + 'px)';
  }

  function endSwipe(commit: boolean) {
    if (!swipe) return;
    var s = swipe;
    var id = s.li.dataset.id || '';
    var act = commit && Math.abs(s.dx) >= SWIPE_COMMIT;
    swipe = null;
    s.li.classList.remove('swiping', 'swipe-ready');
    s.body.style.transform = '';
    renderToday(); // catch up on anything that arrived mid-swipe
    if (!act) return;
    if (!swipeLearned) {
      swipeLearned = true;
      try { localStorage.setItem('daily-fresh-swiped', 'true'); } catch (e) {}
    }
    if (s.dx > 0) toggleTask(id);
    else postponeTask(id, shiftKey(activeDay, 1));
  }

  var touchPress: { li: HTMLElement; x: number; y: number; armed: boolean } | null = null;

  dragLists.forEach(function (list) {
    list.addEventListener('touchstart', function (e) {
      var t = e.target as HTMLElement | null;
      if (!t) return;
      var li = t.closest<HTMLElement>('.task') as HTMLElement;
      if (!li) return;
      if (t.closest('button')) return;
      suppressClick = false;
      var tt = e.touches[0];
      touchPress = { li: li, x: tt.clientX, y: tt.clientY, armed: false };
      clearTimeout(touchTimer ?? undefined);
      touchTimer = setTimeout(function () {
        if (!touchPress || touchPress.li !== li) return;
        touchPress.armed = true;
        armTask(li);
      }, 300);
    }, { passive: true });

    list.addEventListener('touchmove', function (e) {
      var t = e.touches[0];
      if (!t) return;
      if (swipe) {
        if (e.cancelable) e.preventDefault();
        moveSwipe(t.clientX);
        return;
      }
      if (dragState) {
        if (e.cancelable) e.preventDefault();
        applyDrag(t.clientX, t.clientY);
        return;
      }
      if (touchPress) {
        if (touchPress.armed) {
          if (e.cancelable) e.preventDefault();
        }
        var dx = t.clientX - touchPress.x;
        var dy = t.clientY - touchPress.y;
        if (Math.abs(dx) > 10 || Math.abs(dy) > 10) {
          var press = touchPress;
          touchPress = null;
          clearTimeout(touchTimer ?? undefined);
          if (press.armed) { beginDrag(press.li, true); applyDrag(t.clientX, t.clientY); }
          else if (list === els.taskList && Math.abs(dx) > Math.abs(dy) * 1.4 && !press.li.classList.contains('done')) {
            if (e.cancelable) e.preventDefault();
            swipe = { li: press.li, body: press.li.querySelector('.task-body') as HTMLElement, x: t.clientX, dx: 0 };
            press.li.classList.add('swiping');
          }
        }
      }
    }, { passive: false });

    list.addEventListener('touchend', function () {
      clearTimeout(touchTimer ?? undefined);
      if (swipe) { endSwipe(true); return; }
      if (dragIsTouch) { endDrag(true); touchPress = null; return; }
      if (touchPress && touchPress.armed) {
        var id = touchPress.li.dataset.id;
        suppressGhostClick();
        if (id) openEdit(id);
      }
      touchPress = null;
    });
    list.addEventListener('touchcancel', function () {
      clearTimeout(touchTimer ?? undefined);
      if (touchPress) touchPress.li.classList.remove('armed');
      endSwipe(false);
      if (dragIsTouch) endDrag(false);
      touchPress = null;
    });
  });
  window.addEventListener('blur', function () { endSwipe(false); endDrag(false); });

  function applyDrag(clientX: number, clientY: number) {
    if (!dragState) return;
    var startY = dragState.startClientY === null ? clientY : dragState.startClientY;
    dragState.startClientY = startY;
    var dyTotal = clientY - startY;
    if (!dragState.moved && Math.abs(dyTotal) < 7) return;
    dragState.moved = true;

    var dragged = dragState.el;
    var layoutTop = dragged.getBoundingClientRect().top - dragState.dy;
    dragState.dy = (dragState.startTop + dyTotal) - layoutTop;

    dragged.style.transition = 'none';
    dragged.style.transform = 'translateY(' + dragState.dy + 'px) scale(1.03)';
    dragged.style.zIndex = '20';
    dragged.style.position = 'relative';

    var rect = dragged.getBoundingClientRect();
    var midY = rect.top + rect.height / 2;
    var list = dragged.parentElement;
    if (!list) return;
    // Neighbours glide aside, so compare with where they will rest, not where they are mid-glide.
    var targets = Array.from(list.querySelectorAll<HTMLElement>('.task'));
    var origin = layoutTop - dragged.offsetTop;
    var before = new Map(targets.map(function (el) { return [el, el.offsetTop] as const; }));
    var inserted = false;
    for (var i = 0; i < targets.length; i++) {
      if (targets[i] === dragged) continue;
      if (midY < origin + targets[i].offsetTop + targets[i].offsetHeight / 2) {
        if (targets[i].previousElementSibling !== dragged) {
          list.insertBefore(dragged, targets[i]);
        }
        inserted = true;
        break;
      }
    }
    if (!inserted && list.lastElementChild !== dragged) {
      list.appendChild(dragged);
    }
    if (motionEnabled()) targets.forEach(function (el) {
      var shift = (before.get(el) || 0) - el.offsetTop;
      if (el === dragged || !shift) return;
      var current = new DOMMatrixReadOnly(getComputedStyle(el).transform).m42;
      el.getAnimations().forEach(function (animation) { animation.cancel(); });
      el.animate([{ transform: 'translateY(' + (shift + current) + 'px)' }, { transform: 'none' }], { duration: 200, easing: 'cubic-bezier(.2,.8,.2,1)' });
      haptic(4);
    });
    if (!dragIsTouch) edgeScroll(clientY);
  }

  function edgeScroll(clientY: number) {
    var vh = (window.visualViewport && window.visualViewport.height) || window.innerHeight;
    var zone = 40;
    var speed = 0;
    if (clientY < zone) speed = -(zone - clientY) * 0.35;
    else if (clientY > vh - zone) speed = (clientY - (vh - zone)) * 0.35;
    clearInterval(autoScrollTimer ?? undefined);
    autoScrollTimer = null;
    if (speed !== 0) {
      autoScrollTimer = setInterval(function () { window.scrollBy(0, speed); }, 16);
    }
  }

  function stopAutoScroll() {
    clearInterval(autoScrollTimer ?? undefined);
    autoScrollTimer = null;
  }

  function endDrag(commit: boolean) {
    clearTimeout(touchTimer ?? undefined);
    stopAutoScroll();
    document.documentElement.classList.remove('no-scroll-drag');
    if (!dragState) return;
    var dragged = dragState.el;
    dragged.classList.remove('dragging');
    dragged.style.touchAction = '';
    dragged.style.transition = 'transform 0.18s ease';
    dragged.style.transform = '';
    dragged.style.zIndex = '';
    if (commit && dragState.moved) {
      var list = dragged.parentElement;
      var order: string[] = [];
      if (list) {
        list.querySelectorAll<HTMLElement>('.task').forEach(function (li) { order.push(li.dataset.id || ''); });
      }
      var tasks = today().tasks;
      tasks.sort(function (a, b) { return order.indexOf(a.id) - order.indexOf(b.id); });
      tasks.forEach(function (t, i) { t.order = i; });
      today().orderTs = Date.now();
      save();
      suppressClick = true;
    }
    dragState = null;
    dragIsTouch = false;
    renderToday();
  }

  dragLists.forEach(function (list) {
    list.addEventListener('click', function (e) {
      if (suppressClick) {
        e.preventDefault();
        e.stopPropagation();
        suppressClick = false;
      }
    }, true);

    list.addEventListener('dragstart', function (e) { e.preventDefault(); });
  });

  /* ================= Focus timer ================= */

  var timer: { preset: number; total: number; remaining: number; running: boolean; interval: number | null; endAt: number | null } = {
    preset: 25,
    total: 1500,
    remaining: 1500,
    running: false,
    interval: null,
    endAt: null
  };

  function fmtTime(s: number) {
    return Logic.fmtTime(s);
  }

  function updateTimerUI() {
    $('timerTime').textContent = fmtTime(timer.remaining);
    var fg = document.querySelector('.timer-fg') as HTMLElement;
    fg.style.strokeDashoffset = String(Logic.timerStroke(timer.remaining, timer.total));
    var modal = $('focusModal');
    var timerEl = modal.querySelector('.timer') as HTMLElement;
    timerEl.classList.toggle('running', timer.running);
    var btn = $('timerStart');
    btn.classList.toggle('running', timer.running);
    btn.textContent = timer.running ? 'Pause' : (timer.remaining < timer.total ? 'Resume' : 'Start');
  }

  function openFocusModal() {
    var task = today().tasks.find(function (t) { return t.id === today().focus; });
    if (!task) return;
    $('focusTaskName').textContent = task.text;
    showDialog('focusModal');
    var modalEl = $('focusModal').querySelector('.modal') as HTMLElement;
    modalEl.classList.remove('modal-zoom-out');
    updateTimerUI();
  }

  function closeFocusModal() {
    hideDialog('focusModal');
  }

  function syncTimer() {
    if (timer.endAt === null) return;
    timer.remaining = Math.max(0, (timer.endAt - Date.now()) / 1000);
    if (timer.remaining <= 0) {
      timer.remaining = 0;
      timer.running = false;
      timer.endAt = null;
      clearInterval(timer.interval ?? undefined);
      focusChime();
      toast('Focus session complete \u2014 nice work');
    }
    updateTimerUI();
  }

  function startTimerTick() {
    clearInterval(timer.interval ?? undefined);
    timer.endAt = Date.now() + timer.remaining * 1000;
    timer.interval = setInterval(syncTimer, 250);
  }

  $('timerStart').addEventListener('click', function () {
    ensureAudio();
    if (!timer.running) {
      timer.running = true;
      startTimerTick();
    } else {
      syncTimer();
      timer.running = false;
      timer.endAt = null;
      clearInterval(timer.interval ?? undefined);
    }
    updateTimerUI();
  });

  $('timerReset').addEventListener('click', function () {
    timer.running = false;
    timer.endAt = null;
    clearInterval(timer.interval ?? undefined);
    timer.total = timer.preset * 60;
    timer.remaining = timer.total;
    updateTimerUI();
  });

  $('timerPresets').addEventListener('click', function (e) {
    var t = e.target as HTMLElement | null;
    if (!t) return;
    var btn = t.closest<HTMLElement>('[data-min]');
    if (!btn) return;
    timer.running = false;
    timer.endAt = null;
    clearInterval(timer.interval ?? undefined);
    timer.preset = +(btn.dataset.min || 0);
    timer.total = timer.preset * 60;
    timer.remaining = timer.total;
    document.querySelectorAll<HTMLElement>('#timerPresets button').forEach(function (b) {
      b.classList.toggle('active', b === btn);
    });
    updateTimerUI();
  });

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) return;
    ensureDay(true);
    if (timer.endAt !== null) syncTimer();
  });

  window.addEventListener('focus', function () { ensureDay(true); });

  $('focusClose').addEventListener('click', closeFocusModal);

  $('focusModal').addEventListener('click', function (e) {
    if (e.target === $('focusModal')) closeFocusModal();
  });

  /* ================= Onboarding ================= */

  function openOnboarding() {
    $('onboardGarden').innerHTML = ['a', 'bloom', 'fresh', 'garden', 'sun'].map(function (seed, i) { return window.Scene.mini(seed, i === 4 ? 0.3 : 1); }).join('');
    showDialog('onboardModal');
    var nameInput = $<HTMLInputElement>('onboardName');
    if (state.settings.name) nameInput.value = state.settings.name;
    setTimeout(function () { nameInput.focus(); }, 100);
  }

  $('onboardName').addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.isComposing) $('onboardStart').click();
  });

  $('onboardStart').addEventListener('click', function () {
    var name = $<HTMLInputElement>('onboardName').value.trim();
    if (name) state.settings.name = name;
    state.onboarded = true;
    save();
    hideDialog('onboardModal');
    lastGreeting = '';
    render();
    focusTaskInput();
    toast('Welcome' + (name ? ', ' + name : '') + ' \u2014 a fresh page awaits');
  });

  var dialogReturnFocus: Record<string, HTMLElement | null> = Object.create(null);

  function showDialog(id: string) {
    dialogReturnFocus[id] = document.activeElement as HTMLElement | null;
    $(id).classList.remove('hidden');
    document.documentElement.classList.add('dialog-open');
    var first = $(id).querySelector<HTMLElement>(isTouchScreen() ? 'button' : 'input, button');
    if (first) first.focus();
  }

  function hideDialog(id: string) {
    $(id).classList.add('hidden');
    if (!document.querySelector('.modal-backdrop:not(.hidden)')) document.documentElement.classList.remove('dialog-open');
    var returnFocus = dialogReturnFocus[id];
    delete dialogReturnFocus[id];
    if (returnFocus && returnFocus.isConnected) returnFocus.focus({ preventScroll: true });
  }

  /* ================= Keyboard ================= */

  document.addEventListener('keydown', function (e) {
    var dialog = document.querySelector<HTMLElement>('.modal-backdrop:not(.hidden)');
    if (dialog) {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (dialog.id === 'editModal') closeEdit();
        else if (dialog.id === 'focusModal') closeFocusModal();
        else if (dialog.id === 'eraseModal') closeEraseModal();
        else if (dialog.id === 'carryModal') closeCarry();
        else if (['carryIconModal', 'homeIconModal', 'homeIconSetupModal', 'restoreModal'].includes(dialog.id)) hideDialog(dialog.id);
      }
      if (e.key === 'Tab') {
        var controls = Array.from(dialog.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea, select, [tabindex="0"]')).filter(function (el) { return el.getClientRects().length > 0; });
        var first = controls[0];
        var last = controls[controls.length - 1];
        if (first && e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (last && !e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
      return;
    }
    if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !isTyping(e.target)) {
      e.preventDefault();
      switchView('today');
      focusTaskInput();
    }
    if (e.key === 'Escape') {
      if (!$('focusModal').classList.contains('hidden')) closeFocusModal();
    }
  });

  function isTyping(el: EventTarget | null) {
    if (!el || !('tagName' in el)) return false;
    return (el as HTMLElement).tagName === 'INPUT' || (el as HTMLElement).tagName === 'TEXTAREA' || (el as HTMLElement).isContentEditable;
  }

  /* ================= Keyboard symbiosis ================= */

  var kbdOpen = false;
  // Tallest window seen per width: Android shrinks the window itself for the keyboard.
  var fullHeights: Record<number, number> = {};

  function isTextField(el: Element | null): el is HTMLInputElement | HTMLTextAreaElement {
    return !!el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && /^(text|search|url|email|tel|number|password)$/.test((el as HTMLInputElement).type))) && !(el as HTMLInputElement).readOnly;
  }

  function kbdSpace() {
    var vv = window.visualViewport;
    if (!vv) return false;
    var root = document.documentElement;
    var full = fullHeights[window.innerWidth] = Math.max(fullHeights[window.innerWidth] || 0, window.innerHeight);
    var th = kbdOpen ? 0.95 : 0.80;
    // Multiplying by the scale keeps a pinch zoom from looking like a keyboard.
    var covered = vv.height * vv.scale < window.innerHeight * th;
    var shrunk = isTouchScreen() && isTextField(document.activeElement) && window.innerHeight < full * th;
    var open = covered || shrunk;
    root.style.setProperty('--visible-height', vv.height + 'px');
    root.style.setProperty('--visible-top', vv.offsetTop + 'px');
    root.style.setProperty('--kbd-space', (covered ? Math.max(0, Math.round(window.innerHeight - vv.height)) : 0) + 'px');
    // Fixed elements hang from the layout viewport, which iOS may have panned.
    root.style.setProperty('--kbd-bottom', (covered ? Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)) : 0) + 'px');
    document.body.classList.toggle('keyboard-open', open);
    var flipped = open !== kbdOpen;
    kbdOpen = open;
    return flipped;
  }

  function dismissKeyboard() {
    var ae = document.activeElement as HTMLElement | null;
    if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) ae.blur();
  }

  /* Keep native scrolling; never transform the app or its fixed navigation. */
  var keyboardTouch: { x: number; y: number; task: boolean } | null = null;
  document.addEventListener('touchstart', function (e) {
    keyboardTouch = null;
    if (!kbdOpen || e.touches.length !== 1) return;
    var target = e.target as HTMLElement | null;
    if (!target || target.closest('button, input, textarea, select, a, .modal-backdrop')) return;
    // On a task only a tap counts; dragging and swiping belong to the task.
    keyboardTouch = { x: e.touches[0].clientX, y: e.touches[0].clientY, task: !!target.closest('.task') };
  }, { passive: true });
  document.addEventListener('touchend', function (e) {
    if (!keyboardTouch || !e.changedTouches.length) return;
    var dx = e.changedTouches[0].clientX - keyboardTouch.x;
    var dy = e.changedTouches[0].clientY - keyboardTouch.y;
    var onTask = keyboardTouch.task;
    keyboardTouch = null;
    if ((Math.abs(dx) < 8 && Math.abs(dy) < 8) || (!onTask && dy > 44 && Math.abs(dy) > Math.abs(dx))) dismissKeyboard();
  }, { passive: true });
  document.addEventListener('touchcancel', function () { keyboardTouch = null; }, { passive: true });

  /* ================= Keyboard focus helpers ================= */

  var revealTimer: ReturnType<typeof setTimeout> | null = null;

  function revealSoon() {
    clearTimeout(revealTimer ?? undefined);
    // One move, after the keyboard has settled.
    revealTimer = setTimeout(function () { revealField(motionEnabled()); }, 120);
  }

  /* Scroll only as far as needed to keep the field being typed in above the keyboard. */
  function revealField(smooth: boolean) {
    var el = document.activeElement;
    var vv = window.visualViewport;
    if (!kbdOpen || !vv || !isTextField(el)) return;
    var modal = el.closest<HTMLElement>('.modal');
    var top = vv.offsetTop + 12;
    var bottom = vv.offsetTop + vv.height - 20;
    var delta = 0;
    if (el === els.taskInput) {
      // The field sticks to the top, so the list below it stays in sight.
      delta = $('todayView').getBoundingClientRect().top - (parseFloat(getComputedStyle($('addRow')).top) || top);
      if (delta < 0) return;
    } else {
      var box = (el.closest('.note-card, .reflection-card, .sync-enter-row') || el).getBoundingClientRect();
      var writingAtEnd = el.selectionStart === el.value.length;
      if (box.height > bottom - top) {
        // Taller than the space: follow the end, leave the caret elsewhere to the browser.
        if (writingAtEnd) delta = box.bottom - bottom;
      } else if (box.bottom > bottom) delta = box.bottom - bottom;
      else if (box.top < top) delta = box.top - top;
    }
    if (Math.abs(delta) < 2) return;
    (modal || window).scrollBy({ top: delta, behavior: smooth ? 'smooth' : 'instant' });
  }

  /* A task added while typing lands at the end of the list; keep it above the keyboard. */
  function revealNewTask() {
    var vv = window.visualViewport;
    var row = els.taskList.lastElementChild;
    if (!kbdOpen || !vv || !row) return;
    // Leave room for the confirmation that floats above the keyboard.
    var delta = row.getBoundingClientRect().bottom - (vv.offsetTop + vv.height - 80);
    if (delta > 0) window.scrollBy({ top: delta, behavior: motionEnabled() ? 'smooth' : 'instant' });
  }

  if (window.visualViewport) {
    window.visualViewport.addEventListener('scroll', kbdSpace);
    window.visualViewport.addEventListener('resize', function () {
      kbdSpace();
      if (editId) resizeEditText();
      if (kbdOpen) revealSoon();
    });
    kbdSpace();
  }

  document.addEventListener('focusin', function () {
    kbdSpace();
    revealSoon();
  });
  document.addEventListener('focusout', function () { setTimeout(kbdSpace, 300); });
  document.addEventListener('input', function (e) {
    // The browser scrolls to the caret after this event and would cancel an earlier move.
    if (kbdOpen && e.target !== els.taskInput) requestAnimationFrame(function () { revealField(false); });
  });

  /* ================= PWA ================= */

  var deferredPrompt: BeforeInstallPromptEvent | null = null;

  function isStandalone() {
    return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
           !!window.navigator.standalone;
  }

  function isIOS() {
    var ua = navigator.userAgent;
    return /iphone|ipod/i.test(ua) || (/ipad|macintosh/i.test(ua) && navigator.maxTouchPoints > 1);
  }

  function updateInstallRow() {
    var row = $('installRow');
    if (!row) return;
    if (isStandalone() || (deferredPrompt as unknown) === false) {
      row.classList.add('hidden');
      return;
    }
    row.classList.remove('hidden');
    if (isIOS()) {
      var btn = $('installBtn');
      btn.textContent = 'How to';
      btn.dataset.ios = '1';
    }
  }

  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    deferredPrompt = e as BeforeInstallPromptEvent;
    updateInstallRow();
  });

  window.addEventListener('appinstalled', function () {
    deferredPrompt = null;
    updateInstallRow();
    toast('App installed — welcome to the home screen');
  });

  $('installBtn').addEventListener('click', function () {
    if (deferredPrompt && deferredPrompt.prompt) {
      deferredPrompt.prompt();
      deferredPrompt.userChoice.then(function () {
        deferredPrompt = null;
        updateInstallRow();
      });
    } else if ($('installBtn').dataset.ios) {
      toast('In Safari: tap Share \u2192 Add to Home Screen');
    } else {
      toast('Use your browser\u2019s menu \u2192 Install app');
    }
  });

  /* ================= Clock & rollover ================= */

  function tick() {
    var g = greeting();
    if (g !== lastGreeting) { els.greeting.textContent = g; lastGreeting = g; }
    renderSyncStatus();
    var key = currentDayKey();
    if (key !== activeDay) ensureDay();
  }

  setInterval(tick, 1000);

  /* ================= Boot ================= */

  var bootUrl = new URL(location.href);
  var returnToUpdate = bootUrl.searchParams.get('_returnTo') === 'update';
  var previousVersion = bootUrl.searchParams.get('_previousVersion');
  if (bootUrl.searchParams.has('_refresh')) {
    var cleanUrl = bootUrl;
    cleanUrl.searchParams.delete('_refresh');
    cleanUrl.searchParams.delete('_returnTo');
    cleanUrl.searchParams.delete('_previousVersion');
    history.replaceState(null, '', cleanUrl.toString());
  }


  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).catch(function (error) {
        console.warn('Could not register the Daily Fresh service worker', error);
      });
    });
  }

  keepDailyCopy(currentDayKey(), savedState.days);
  applyTheme();
  ensureDay(true);
  if (plantRepeats()) save();
  render();
  switchView(returnToUpdate ? 'settings' : 'today');
  if (returnToUpdate) {
    requestAnimationFrame(function () {
      $('updateRow').scrollIntoView({ block: 'center', behavior: 'instant' });
      if (previousVersion) {
        toast(previousVersion === APP_VERSION ? 'Still on ' + APP_VERSION : 'Updated to ' + APP_VERSION);
      }
    });
  }
  updateInstallRow();
  var versionEl = $('appVersion');
  if (versionEl) versionEl.textContent = APP_VERSION;
  $('updateVersion').textContent = APP_VERSION;
  if (!state.onboarded) openOnboarding();
  else if (!isTouchScreen()) focusTaskInput();
  if (window.Sync) {
    window.Sync.onStatus(function () { renderSync(); renderSyncStatus(); });
    window.Sync.init({ onRemote: function () { reloadFromDisk(); render(); } });
  }
  // Another tab saved: adopt its data so this one cannot write an older copy over it.
  window.addEventListener('storage', function (e) {
    if (e.key !== STORAGE_KEY || !e.newValue) return;
    reloadFromDisk();
    render();
  });
  // Ask the browser not to clear this app's data when the device runs low on space.
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
  tick();
})();
