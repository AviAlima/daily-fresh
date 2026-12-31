interface TsMap {
  [field: string]: number;
}

interface CarriedFrom {
  day: string;
  id: string;
}

interface TaskShape {
  id: string;
  text: string;
  done: boolean;
  estimate: number;
  order: number;
  carriedFrom: CarriedFrom | null;
  created: string;
  doneAt: number | null;
  ts: TsMap | null;
}

interface Tombstone {
  id: string;
  deletedAt: number;
  /** carriedFrom of the removed task, kept so carriedFrom chains survive postpone/delete */
  cf?: CarriedFrom | null;
  /** what was deleted, kept for a while so it can be restored on any device */
  t?: TrashedItem;
}

interface TrashedItem {
  kind: 'task' | 'note' | 'reflection';
  text: string;
  done: boolean;
  estimate: number;
}

interface DayShape {
  tasks: TaskShape[];
  note: string;
  focus: string | null;
  reflection: string;
  tombstones: Tombstone[];
  fieldTs: TsMap;
  orderTs: number;
}

interface SettingsShape {
  resetHour: number;
  theme: string;
  sound: boolean;
  name: string;
}

/** A task that comes back on chosen weekdays. Keyed by the id of the task it started from. */
interface RepeatRule {
  text: string;
  /** 0 = Sunday. Empty once the repeat is switched off. */
  days: number[];
  /** first day it may appear on */
  from: string;
  ts: number;
}

interface AppState {
  settings: SettingsShape;
  days: Record<string, DayShape>;
  onboarded: boolean;
  activeDay?: string;
  tomorrow?: { id: string; text: string }[];
  tomorrowTs?: number;
  nameTs?: number;
  resetHourTs?: number;
  repeats?: Record<string, RepeatRule>;
}

interface RemoteMeta {
  owner: string;
  name: string;
  nameTs: number;
  resetHour: number;
  resetHourTs: number;
  tomorrow: { id: string; text: string }[];
  tomorrowTs: number;
  schema?: string;
  repeats?: Record<string, RepeatRule>;
}

interface SyncLogEntry {
  t: number;
  type: string;
  msg: string;
  d?: unknown;
}
