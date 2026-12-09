import { defaultName, deviceKind, uid } from './util';

export interface InboxItem {
  id: string;
  name: string;
  size: number;
  url: string;
  from: string;
  at: number;
  downloaded?: boolean;
  mid?: string;
  fromId?: string;
  ek?: string;
  burn?: boolean;
  type?: string;
  unread?: boolean;
}

export interface Settings {
  autoAccept: boolean;
  autoDownload: boolean;
  vibrate: boolean;
  sound: boolean;
  notify: boolean;
  theme: 'auto' | 'dark' | 'light';
  autoOpenLinks: boolean;
  quickSendFavorite: boolean;
  compressPhoto: boolean;
  e2ee: boolean;
  burnAfterRead: boolean;
  transferMode: 'r2' | 'p2p';
}

export interface Pair {
  pairId: string;
  peerId: string;
  name: string;
  key?: string;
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
  msgId?: string;
  receipt?: 'queued' | 'sent' | 'delivered' | 'downloaded';
  encrypted?: boolean;
  unread?: boolean;
  peerId?: string;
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
  const prev = getPairs().find((x) => x.pairId === p.pairId || x.peerId === p.peerId);
  const next = p.key ? p : { ...p, key: prev?.key };
  write('fs.pairs', [...getPairs().filter((x) => x.pairId !== p.pairId && x.peerId !== p.peerId), next]);
}
export function updatePairKey(pairId: string, key: string) {
  write('fs.pairs', getPairs().map((p) => (p.pairId === pairId ? { ...p, key } : p)));
}
export const removePair = (pairId: string) => write('fs.pairs', getPairs().filter((p) => p.pairId !== pairId));

export const getHistory = (): HistoryItem[] => read<HistoryItem[]>('fs.history', []);
export function addHistory(h: Omit<HistoryItem, 'id' | 'at'>) {
  const item: HistoryItem = { ...h, id: uid(6), at: Date.now() };
  if (item.text) item.text = item.text.slice(0, 5000);
  write('fs.history', [item, ...getHistory()].slice(0, 100));
}
export function updateHistoryReceipt(msgId: string, receipt: 'delivered' | 'downloaded') {
  if (!msgId) return;
  let changed = false;
  const next = getHistory().map((h) => {
    if (h.msgId !== msgId) return h;
    if (h.receipt === 'downloaded' && receipt === 'delivered') return h;
    if (h.receipt === receipt) return h;
    changed = true;
    return { ...h, receipt };
  });
  if (changed) write('fs.history', next);
}
export const clearHistory = () => write('fs.history', []);

export const getInbox = (): InboxItem[] => read<InboxItem[]>('fs.inbox', []);
export function addInbox(item: InboxItem) {
  write('fs.inbox', [item, ...getInbox().filter((x) => x.id !== item.id)].slice(0, 50));
}
export const removeInbox = (id: string) => {
  write('fs.inbox', getInbox().filter((x) => x.id !== id));
  write('fs.history', getHistory().map((h) => (h.r2Id === id ? { ...h, url: undefined, unread: false } : h)));
};
export const clearInbox = () => {
  const ids = new Set(getInbox().map((x) => x.id));
  write('fs.inbox', []);
  write('fs.history', getHistory().map((h) => (h.r2Id && ids.has(h.r2Id) ? { ...h, url: undefined, unread: false } : h)));
};
export const markInboxDownloaded = (id: string) => {
  write('fs.inbox', getInbox().map((x) => (x.id === id ? { ...x, downloaded: true, unread: false } : x)));
  write('fs.history', getHistory().map((h) => (h.r2Id === id && h.unread ? { ...h, unread: false } : h)));
};

export function markHistoryRead(histId: string) {
  const hist = getHistory();
  const target = hist.find((h) => h.id === histId);
  if (!target) return;
  if (target.unread) {
    write('fs.history', hist.map((h) => (h.id === histId ? { ...h, unread: false } : h)));
  }
  if (target.r2Id) {
    const inbox = getInbox();
    if (inbox.some((i) => i.id === target.r2Id && i.unread)) {
      write('fs.inbox', inbox.map((i) => (i.id === target.r2Id ? { ...i, unread: false } : i)));
    }
  }
}

export function markInboxRead(r2Id: string) {
  const inbox = getInbox();
  if (inbox.some((i) => i.id === r2Id && i.unread)) {
    write('fs.inbox', inbox.map((i) => (i.id === r2Id ? { ...i, unread: false } : i)));
  }
  const hist = getHistory();
  if (hist.some((h) => h.r2Id === r2Id && h.unread)) {
    write('fs.history', hist.map((h) => (h.r2Id === r2Id ? { ...h, unread: false } : h)));
  }
}

export function markAllRead() {
  const inbox = getInbox();
  if (inbox.some((i) => i.unread)) write('fs.inbox', inbox.map((i) => (i.unread ? { ...i, unread: false } : i)));
  const hist = getHistory();
  if (hist.some((h) => h.unread)) write('fs.history', hist.map((h) => (h.unread ? { ...h, unread: false } : h)));
}

export function getUnreadCount(): number {
  const keys = new Set<string>();
  for (const h of getHistory()) if (h.unread) keys.add(h.r2Id ? 'r2:' + h.r2Id : 'h:' + h.id);
  for (const i of getInbox()) if (i.unread) keys.add('r2:' + i.id);
  return keys.size;
}

export function getUnreadCountByPeer(peerId: string): number {
  const keys = new Set<string>();
  for (const h of getHistory()) if (h.unread && h.peerId === peerId) keys.add(h.r2Id ? 'r2:' + h.r2Id : 'h:' + h.id);
  for (const i of getInbox()) if (i.unread && i.fromId === peerId) keys.add('r2:' + i.id);
  return keys.size;
}

export const getFavorite = (): string | null => localStorage.getItem('fs.fav');
export const setFavorite = (peerId: string | null) =>
  peerId ? localStorage.setItem('fs.fav', peerId) : localStorage.removeItem('fs.fav');

const DEFAULT_SETTINGS: Settings = {
  autoAccept: false,
  autoDownload: false,
  vibrate: true,
  sound: true,
  notify: false,
  theme: 'auto',
  autoOpenLinks: false,
  quickSendFavorite: false,
  compressPhoto: true,
  e2ee: true,
  burnAfterRead: false,
  transferMode: 'r2',
};
export const getSettings = (): Settings => ({ ...DEFAULT_SETTINGS, ...read<Partial<Settings>>('fs.settings', {}) });
export const setSettings = (s: Partial<Settings>) => write('fs.settings', { ...getSettings(), ...s });
