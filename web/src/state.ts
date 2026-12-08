import { defaultName, deviceKind, uid } from './util';

export interface InboxItem {
  id: string;
  name: string;
  size: number;
  url: string;
  from: string;
  at: number;
  downloaded?: boolean;
}

export interface Settings {
  autoAccept: boolean;
  autoDownload: boolean;
  vibrate: boolean;
  sound: boolean;
  notify: boolean;
  theme: 'auto' | 'dark' | 'light';
}

export interface Pair {
  pairId: string;
  peerId: string;
  name: string;
}

export interface HistoryItem {
  id: string;
  dir: 'in' | 'out';
  peer: string;
  kind: 'file' | 'text';
  name: string;
  size: number;
  text?: string;
  url?: string;
  r2Id?: string;
  at: number;
  status: 'ok' | 'fail' | 'cancel';
}

const read = <T>(k: string, d: T): T => {
  try {
    return JSON.parse(localStorage.getItem(k) || '') as T;
  } catch {
    return d;
  }
};
const write = (k: string, v: unknown) => localStorage.setItem(k, JSON.stringify(v));

let id = localStorage.getItem('fs.id');
if (!id) localStorage.setItem('fs.id', (id = uid(12)));

export const me = {
  id,
  name: localStorage.getItem('fs.name') || defaultName(),
  kind: deviceKind(),
};

export const setName = (n: string) => localStorage.setItem('fs.name', n.trim().slice(0, 40));

export const getPairs = (): Pair[] => read<Pair[]>('fs.pairs', []);
export function addPair(p: Pair) {
  write('fs.pairs', [...getPairs().filter((x) => x.pairId !== p.pairId && x.peerId !== p.peerId), p]);
}
export const removePair = (pairId: string) => write('fs.pairs', getPairs().filter((p) => p.pairId !== pairId));

export const getHistory = (): HistoryItem[] => read<HistoryItem[]>('fs.history', []);
export function addHistory(h: Omit<HistoryItem, 'id' | 'at'>) {
  const item: HistoryItem = { ...h, id: uid(6), at: Date.now() };
  if (item.text) item.text = item.text.slice(0, 5000);
  write('fs.history', [item, ...getHistory()].slice(0, 100));
}
export const clearHistory = () => write('fs.history', []);

export const getInbox = (): InboxItem[] => read<InboxItem[]>('fs.inbox', []);
export function addInbox(item: InboxItem) {
  write('fs.inbox', [item, ...getInbox().filter((x) => x.id !== item.id)].slice(0, 50));
}
export const removeInbox = (id: string) => {
  write('fs.inbox', getInbox().filter((x) => x.id !== id));
  write('fs.history', getHistory().map((h) => (h.r2Id === id ? { ...h, url: undefined } : h)));
};
export const clearInbox = () => {
  const ids = new Set(getInbox().map((x) => x.id));
  write('fs.inbox', []);
  write('fs.history', getHistory().map((h) => (h.r2Id && ids.has(h.r2Id) ? { ...h, url: undefined } : h)));
};
export const markInboxDownloaded = (id: string) =>
  write('fs.inbox', getInbox().map((x) => (x.id === id ? { ...x, downloaded: true } : x)));

const DEFAULT_SETTINGS: Settings = { autoAccept: false, autoDownload: false, vibrate: true, sound: true, notify: false, theme: 'auto' };
export const getSettings = (): Settings => ({ ...DEFAULT_SETTINGS, ...read<Partial<Settings>>('fs.settings', {}) });
export const setSettings = (s: Partial<Settings>) => write('fs.settings', { ...getSettings(), ...s });
