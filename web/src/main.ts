import './style.css';
import QRCode from 'qrcode';
import {
  addHistory,
  addInbox,
  addPair,
  clearHistory,
  clearInbox,
  getFavorite,
  getHistory,
  getInbox,
  getPairs,
  getSettings,
  getUnreadCount,
  getUnreadCountByPeer,
  markAllRead,
  markHistoryRead,
  markInboxDownloaded,
  markInboxRead,
  me,
  removeInbox,
  removePair,
  setFavorite,
  setName,
  setSettings,
  updateHistoryReceipt,
  updatePairKey,
  type HistoryItem,
  type InboxItem,
  type Pair,
} from './state';
import { deleteFromR2, getR2Meta, preparePackage, uploadToR2 } from './r2';
import { RoomConn, type PeerInfo } from './signaling';
import { PeerManager, type Transfer } from './peers';
import { prepareReceiver } from './sink';
import { fromDrop, fromFileList, type Item } from './files';
import {
  b64uDecode,
  compressImageFile,
  copyText,
  esc,
  extractUrl,
  fmtEta,
  fmtSize,
  fmtSpeed,
  uid,
} from './util';
import {
  decryptJson,
  derivePairKey,
  derivePasswordKey,
  encryptJson,
  generateFileKey,
  getIdentityKeyPair,
  importFileKey,
} from './crypto';
import {
  canCopy,
  canPreview,
  copyItemContent,
  downloadItem,
  previewItemModal,
  shareFileNative,
  shareTextNative,
} from './preview';

const $ = <T extends HTMLElement>(s: string) => document.querySelector<T>(s)!;

// ---------- Salles / appareils ----------

const rooms = new Map<string, RoomConn>();
const keyExSent = new Set<string>();
let share: { items: Item[]; text?: string } | null = null;

interface Device extends PeerInfo {
  local: boolean;
  paired: boolean;
  online: boolean;
  fav: boolean;
}

function devices(): Device[] {
  const favId = getFavorite();
  const map = new Map<string, Device>();
  for (const [key, room] of rooms) {
    for (const p of room.peers.values()) {
      const d = map.get(p.id) ?? { ...p, local: false, paired: false, online: true, fav: p.id === favId };
      if (key === 'local') d.local = true;
      else d.paired = true;
      map.set(p.id, d);
    }
  }
  for (const p of getPairs()) {
    if (!map.has(p.peerId)) {
      map.set(p.peerId, { id: p.peerId, name: p.name, kind: 'pc', local: false, paired: true, online: false, fav: p.peerId === favId });
    }
  }
  return [...map.values()].sort(
    (a, b) => Number(b.fav) - Number(a.fav) || Number(b.online) - Number(a.online) || a.name.localeCompare(b.name),
  );
}

const nameOf = (id: string) => devices().find((d) => d.id === id)?.name ?? 'Appareil';
const isPeerOnline = (id: string) => [...rooms.values()].some((r) => r.peers.has(id));

function sendSignal(to: string, data: unknown, allowOffline = false): boolean {
  for (const [k, r] of rooms) if (k.startsWith('pair:') && r.peers.has(to) && r.send(to, data)) return true;
  for (const [k, r] of rooms) if (!k.startsWith('pair:') && r.peers.has(to) && r.send(to, data)) return true;
  if (allowOffline) {
    const pair = getPairs().find((p) => p.peerId === to);
    if (pair) return !!rooms.get('pair:' + pair.pairId)?.send(to, data);
  }
  return false;
}

async function sendPeerPayload(
  peerId: string,
  inner: Record<string, any>,
  allowOffline = true,
): Promise<{ ok: boolean; encrypted: boolean }> {
  const s = getSettings();
  const pair = getPairs().find((p) => p.peerId === peerId);
  if (s.e2ee && pair?.key) {
    const env = await encryptJson(pair.key, inner);
    return { ok: sendSignal(peerId, { t: 'enc', iv: env.iv, ct: env.ct }, allowOffline), encrypted: true };
  }
  return { ok: sendSignal(peerId, inner, allowOffline), encrypted: false };
}

async function maybeUpgradePair(pairId: string) {
  const pair = getPairs().find((p) => p.pairId === pairId);
  if (!pair || pair.key || keyExSent.has(pairId)) return;
  const r = rooms.get('pair:' + pairId);
  if (!r?.open || !r.peers.has(pair.peerId)) return;
  keyExSent.add(pairId);
  try {
    const { pub } = await getIdentityKeyPair();
    r.send(pair.peerId, { t: 'key-ex', pub });
  } catch {
    keyExSent.delete(pairId);
  }
}

async function syncPushSub(explicitEnable?: boolean) {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg?.pushManager) return;
    if (explicitEnable === false) {
      const existing = await reg.pushManager.getSubscription();
      if (existing) await existing.unsubscribe().catch(() => {});
      for (const [k, r] of rooms) if (k.startsWith('pair:') && r.open) r.sendRaw({ t: 'push-sub', sub: null });
      return;
    }
    if (Notification.permission !== 'granted') return;
    const res = await fetch('/api/push/vapid');
    if (!res.ok) return;
    const { publicKey } = (await res.json()) as { publicKey?: string };
    if (!publicKey) return;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: b64uDecode(publicKey),
      });
    }
    const payload = { t: 'push-sub', sub: sub.toJSON() };
    for (const [k, r] of rooms) if (k.startsWith('pair:') && r.open) r.sendRaw(payload);
  } catch {}
}

async function triggerInboxDownload(item: InboxItem) {
  try {
    await downloadItem({ url: item.url, name: item.name, type: item.type, ek: item.ek });
    markInboxDownloaded(item.id);
    if (item.mid && item.fromId) {
      sendSignal(item.fromId, { t: 'ack', mid: item.mid, state: 'downloaded' }, true);
    }
    if (item.burn) {
      removeInbox(item.id);
      toast('Fichier à usage unique téléchargé et supprimé');
    }
    renderInbox();
    renderHistory();
    renderDevices();
  } catch (e: any) {
    if (e?.name !== 'AbortError') toast(e?.message || 'Téléchargement impossible');
  }
}

function handleIncomingPayload(from: string, data: any, fromName: string | undefined, encrypted: boolean) {
  if (data?.t === 'text' && typeof data.text === 'string') {
    const text = data.text.slice(0, 1_000_000);
    const sender = nameOf(from) !== 'Appareil' ? nameOf(from) : fromName || 'Appareil';
    const mid = typeof data.mid === 'string' ? data.mid : undefined;
    addHistory({
      dir: 'in',
      peer: sender,
      peerId: from,
      kind: 'text',
      name: 'Texte',
      size: text.length,
      text,
      status: 'ok',
      encrypted,
      unread: true,
    });
    renderHistory();
    renderDevices();
    if (mid) sendSignal(from, { t: 'ack', mid, state: 'delivered' }, true);
    const url = extractUrl(text);
    const actions: ToastAction[] = [];
    if (url) actions.push({ label: 'Ouvrir', fn: () => window.open(url, '_blank', 'noopener,noreferrer') });
    actions.push({ label: 'Copier', fn: () => copyText(text).then((ok) => toast(ok ? 'Copié' : 'Copie impossible')) });
    toast(`Texte reçu de ${sender}`, actions);
    alertReceive('FileSend — Texte reçu', `Message de ${sender}`);
    if (url && getSettings().autoOpenLinks && !document.hidden) {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
    return true;
  }
  if (data?.t === 'r2-file' && typeof data.id === 'string' && typeof data.url === 'string') {
    const name = String(data.name || 'fichier').slice(0, 255);
    const size = Number(data.size) || 0;
    const sender = nameOf(from) !== 'Appareil' ? nameOf(from) : fromName || 'Appareil';
    const mid = typeof data.mid === 'string' ? data.mid : undefined;
    const ek = typeof data.ek === 'string' ? data.ek : undefined;
    const burn = !!data.burn;
    const type = typeof data.type === 'string' ? data.type : undefined;
    const s = getSettings();
    const item: InboxItem = {
      id: data.id,
      name,
      size,
      url: data.url,
      from: sender,
      at: Date.now(),
      downloaded: s.autoDownload && !burn,
      mid,
      fromId: from,
      ek,
      burn,
      type,
      unread: !s.autoDownload,
    };
    addInbox(item);
    addHistory({
      dir: 'in',
      peer: sender,
      peerId: from,
      kind: 'file',
      name,
      size,
      url: data.url,
      r2Id: data.id,
      status: 'ok',
      encrypted: encrypted || !!ek,
      unread: !s.autoDownload,
    });
    renderInbox();
    renderHistory();
    renderDevices();
    if (mid) sendSignal(from, { t: 'ack', mid, state: 'delivered' }, true);
    toast(`${sender} vous a envoyé ${name}`);
    alertReceive('FileSend — Fichier reçu', `${sender} vous a envoyé ${name}`);
    if (s.autoDownload && !burn) void triggerInboxDownload(item);
    return true;
  }
  return false;
}

function connectRoom(key: string) {
  if (rooms.has(key)) return;
  rooms.set(
    key,
    new RoomConn(key, me, {
      onPeers() {
        renderDevices();
        if (key.startsWith('pair:')) void maybeUpgradePair(key.slice(5));
      },
      onSignal: (from, data, fromName) => {
        if (data?.t === 'key-ex' && data.pub && key.startsWith('pair:')) {
          const pairId = key.slice(5);
          const pair = getPairs().find((p) => p.pairId === pairId && p.peerId === from);
          if (!pair) return;
          void derivePairKey(data.pub, pairId)
            .then(async (derived) => {
              if (!pair.key) updatePairKey(pairId, derived);
              if (!keyExSent.has(pairId)) {
                keyExSent.add(pairId);
                const { pub } = await getIdentityKeyPair();
                rooms.get(key)?.send(from, { t: 'key-ex', pub });
              }
            })
            .catch(() => {});
          return;
        }
        if (data?.t === 'ack' && typeof data.mid === 'string') {
          if (data.state === 'delivered' || data.state === 'downloaded') {
            updateHistoryReceipt(data.mid, data.state);
            renderHistory();
          }
          return;
        }
        if (data?.t === 'enc' && typeof data.iv === 'string' && typeof data.ct === 'string') {
          const pair = getPairs().find((p) => p.peerId === from && p.key);
          if (!pair?.key) {
            toast('Message chiffré reçu mais clé de couplage introuvable');
            return;
          }
          void decryptJson(pair.key, data)
            .then((inner) => handleIncomingPayload(from, inner, fromName, true))
            .catch(() => toast('Impossible de déchiffrer un message reçu'));
          return;
        }
        if (handleIncomingPayload(from, data, fromName, false)) return;
        mgr.handleSignal(from, data).catch((e) => console.warn('signal', e));
      },
      onStatus(open) {
        renderStatus();
        if (open && key.startsWith('pair:')) {
          if (getSettings().notify) void syncPushSub();
          void maybeUpgradePair(key.slice(5));
        }
      },
    }),
  );
}

const mgr = new PeerManager(me.id, {
  sendSignal,
  nameOf,
  onChange: () => {
    renderTransfers();
    renderHistory();
    renderDevices();
  },
  onText(peerId, text) {
    const sender = nameOf(peerId);
    const url = extractUrl(text);
    const actions: ToastAction[] = [];
    if (url) actions.push({ label: 'Ouvrir', fn: () => window.open(url, '_blank', 'noopener,noreferrer') });
    actions.push({ label: 'Copier', fn: () => copyText(text).then((ok) => toast(ok ? 'Copié' : 'Copie impossible')) });
    toast(`Texte reçu de ${sender}`, actions);
    alertReceive('FileSend — Texte reçu', `Message de ${sender}`);
    if (url && getSettings().autoOpenLinks && !document.hidden) window.open(url, '_blank', 'noopener,noreferrer');
  },
  onOffer(t) {
    const s = getSettings();
    alertReceive('FileSend — Transfert entrant', `${t.peerName} souhaite vous envoyer ${label(t)}`);
    if (s.autoAccept) {
      toast(`Réception automatique de ${label(t)} (${t.peerName})`);
      prepareReceiver(t.files, true)
        .then((rec) => mgr.accept(t, rec))
        .catch(() => mgr.reject(t));
      return;
    }
    toast(`${t.peerName} souhaite vous envoyer ${label(t)}`);
  },
});

// ---------- Rendu ----------

const label = (t: Transfer) => (t.files.length === 1 ? t.files[0].path : `${t.files.length} fichiers`) + ` (${fmtSize(t.total)})`;

const kindIcon = (kind: 'file' | 'text' | 'link', dir: 'in' | 'out') => {
  const svg =
    kind === 'file'
      ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>'
      : kind === 'link'
        ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>'
        : '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';
  return `<span class="kind-ico kind-${kind}">${svg}<span class="kind-dir ${dir}">${dir === 'in' ? '↓' : '↑'}</span></span>`;
};

function syncUnreadBadges() {
  const n = getUnreadCount();
  const nb = $('#notif-badge');
  nb.textContent = n > 99 ? '99+' : String(n);
  nb.hidden = n === 0;
  const eb = $('#exch-unread');
  eb.textContent = String(n);
  eb.hidden = n === 0;
  $('#mark-all-read').hidden = n === 0;
  document.title = n > 0 ? `(${n}) FileSend` : 'FileSend';
  try {
    if (n > 0) (navigator as any).setAppBadge?.(n);
    else (navigator as any).clearAppBadge?.();
  } catch {}
}

function renderStatus() {
  const anyOpen = [...rooms.values()].some((r) => r.open);
  $('#status').classList.toggle('on', anyOpen);
  $('#status').title = anyOpen ? 'Connecté au serveur' : 'Serveur injoignable';
}

function renderDevices() {
  renderStatus();
  const list = devices();
  $('#devices').innerHTML = list.length
    ? list
        .map((d) => {
          const unread = getUnreadCountByPeer(d.id);
          return `<button class="dev ${d.online ? '' : 'off'}" data-act="device" data-id="${esc(d.id)}">
            ${unread ? `<span class="dev-unread" title="${unread} non lu(s)">${unread > 99 ? '99+' : unread}</span>` : ''}
            ${d.fav ? '<span class="star" title="Appareil favori">★</span>' : ''}
            <span class="ico">${d.kind === 'phone' ? '📱' : '💻'}</span><b>${esc(d.name)}</b>
            <small>${d.online ? [d.local ? 'Même réseau' : '', d.paired ? 'Couplé' : ''].filter(Boolean).join(' · ') : 'Couplé · hors ligne'}</small>
          </button>`;
        })
        .join('')
    : `<div class="empty">Aucun appareil détecté.<br/>Ouvrez FileSend sur un autre appareil du même Wi-Fi, ou couplez-le avec le bouton ci-dessus (fonctionne aussi via Internet).</div>`;
  renderBanner();
}

const STATUS: Record<Transfer['status'], string> = {
  pending: 'En attente…',
  active: 'En cours',
  done: 'Terminé ✔',
  failed: 'Échec',
  cancelled: 'Annulé',
  rejected: 'Refusé',
};

function renderTransfers() {
  const list = mgr.transfers.slice(0, 10);
  $('#transfers-sec').hidden = !list.length;
  $('#transfers').innerHTML = list
    .map((t) => {
      const live = t.status === 'pending' || t.status === 'active';
      const pct = t.total ? Math.round((t.done / t.total) * 100) : 0;
      const spd = t.status === 'active' && t.speed && t.speed > 0 ? ` · ${fmtSpeed(t.speed)}` : '';
      const etaSec = t.status === 'active' && t.speed && t.speed > 0 && t.total > t.done ? (t.total - t.done) / t.speed : 0;
      const eta = etaSec >= 1 ? ` · ${fmtEta(etaSec)}` : '';
      const btns =
        t.dir === 'in' && t.status === 'pending'
          ? `<button class="btn" data-act="accept" data-id="${t.id}">Accepter</button><button class="btn alt" data-act="reject" data-id="${t.id}">Refuser</button>`
          : live
            ? `<button class="btn danger" data-act="cancel" data-id="${t.id}">Stopper</button>`
            : `<button class="link" data-act="dismiss" data-id="${t.id}">✕</button>`;
      return `<div class="item">${kindIcon('file', t.dir)}<div class="grow">
        <div class="name">${esc(label(t))}</div>
        <small>${t.dir === 'in' ? 'de' : 'vers'} ${esc(t.peerName)} · ${STATUS[t.status]}${t.error ? ' — ' + esc(t.error) : ''}${t.status === 'active' ? ` · ${pct}%${spd}${eta}` : ''}</small>
        ${t.status === 'active' ? `<progress max="100" value="${pct}"></progress>` : ''}
      </div>${btns}</div>`;
    })
    .join('');
}

function fmtExpiry(at: number) {
  const rem = at + 24 * 3600_000 - Date.now();
  if (rem <= 0) return 'expiré';
  if (rem < 3600_000) return `expire dans ${Math.ceil(rem / 60_000)} min`;
  return `expire dans ${Math.ceil(rem / 3600_000)} h`;
}

function renderInbox() {
  const list = getInbox();
  $('#inbox-sec').hidden = !list.length;
  $('#inbox-title').textContent = list.length ? `Fichiers reçus (${list.length})` : 'Fichiers reçus';
  $('#inbox').innerHTML = list
    .map((i) => {
      const prev = canPreview(i.name);
      const copy = canCopy(i.name);
      const canNativeShare = 'canShare' in navigator;
      const badges = `${i.ek ? ' <span class="badge" title="Chiffré de bout en bout">🔒</span>' : ''}${i.burn ? ' <span class="badge" title="Supprimé après téléchargement">🔥</span>' : ''}`;
      return `<div class="item${i.unread ? ' unread clickable' : ''}" data-inbox-id="${esc(i.id)}">
        ${i.unread ? '<span class="unread-dot" title="Non lu"></span>' : ''}
        ${kindIcon('file', 'in')}
        <div class="grow">
          <div class="name"><span class="kind-tag">Fichier</span>${esc(i.name)}${badges}</div>
          <small>de ${esc(i.from)} · ${fmtSize(i.size)} · ${fmtExpiry(i.at)}</small>
        </div>
        ${prev ? `<button class="btn alt" data-act="preview-inbox" data-id="${esc(i.id)}">Aperçu</button>` : ''}
        ${copy ? `<button class="btn alt" data-act="copy-inbox" data-id="${esc(i.id)}">Copier</button>` : ''}
        ${canNativeShare ? `<button class="btn alt" data-act="share-inbox" data-id="${esc(i.id)}">Partager</button>` : ''}
        <button class="btn" data-act="dl-inbox" data-id="${esc(i.id)}">${i.downloaded ? 'Retélécharger' : 'Télécharger'}</button>
        <button class="btn alt" data-act="del-inbox" data-id="${esc(i.id)}">Supprimer</button>
      </div>`;
    })
    .join('');
  syncUnreadBadges();
}

const RECEIPT_LABEL: Record<string, string> = {
  queued: '⏳ en attente',
  sent: '✓ envoyé',
  delivered: '✓✓ reçu',
  downloaded: '✓✓ téléchargé',
};

let exchFilter: 'all' | 'unread' | 'file' | 'text' = 'all';

function renderHistory() {
  const all = getHistory();
  const unreadTotal = getUnreadCount();
  const filters: { id: typeof exchFilter; label: string }[] = [
    { id: 'all', label: 'Tous' },
    { id: 'unread', label: unreadTotal ? `Non lus (${unreadTotal})` : 'Non lus' },
    { id: 'file', label: '📄 Fichiers' },
    { id: 'text', label: '💬 Textes' },
  ];
  $('#exch-filters').innerHTML = all.length
    ? filters
        .map((f) => `<button class="pill${exchFilter === f.id ? ' active' : ''}" data-act="exch-filter" data-id="${f.id}">${f.label}</button>`)
        .join('')
    : '';

  const inboxMap = new Map(getInbox().map((x) => [x.id, x]));
  const filtered = all.filter((i) => {
    if (exchFilter === 'unread') return !!i.unread;
    if (exchFilter === 'file') return i.kind === 'file';
    if (exchFilter === 'text') return i.kind === 'text';
    return true;
  });

  $('#history').innerHTML = filtered.length
    ? filtered
        .slice(0, 40)
        .map((i) => {
          const url = i.text ? extractUrl(i.text) : null;
          const vkind: 'file' | 'text' | 'link' = i.kind === 'text' ? (url ? 'link' : 'text') : 'file';
          const tagLabel = vkind === 'link' ? 'Lien' : vkind === 'text' ? 'Texte' : 'Fichier';
          const lock = i.encrypted ? ' 🔒' : '';
          const rcpt = i.receipt ? ` · ${RECEIPT_LABEL[i.receipt] || ''}` : '';
          const stateSuffix = i.status === 'fail' ? ' · échec' : i.status === 'cancel' ? ' · annulé' : rcpt;
          const liveInbox = i.r2Id ? inboxMap.get(i.r2Id) : undefined;
          let btns = '';
          if (i.text) {
            if (url) btns += `<a class="btn alt" data-act="open-hist-url" data-id="${i.id}" href="${esc(url)}" target="_blank" rel="noopener noreferrer">Ouvrir</a>`;
            if ('share' in navigator) btns += `<button class="btn alt" data-act="share-hist" data-id="${i.id}">Partager</button>`;
            btns += `<button class="btn alt" data-act="copy-hist" data-id="${i.id}">Copier</button>`;
          } else if (liveInbox) {
            if (canPreview(liveInbox.name)) btns += `<button class="btn alt" data-act="preview-inbox" data-id="${esc(liveInbox.id)}">Aperçu</button>`;
            btns += `<button class="btn alt" data-act="dl-inbox" data-id="${esc(liveInbox.id)}">${liveInbox.downloaded ? 'Retélécharger' : 'Télécharger'}</button>`;
          } else if (i.url && !i.encrypted) {
            btns += `<a class="btn alt" href="${esc(i.url)}" download="${esc(i.name)}">Retélécharger</a>`;
          }
          return `<div class="item${i.unread ? ' unread clickable' : ''}" data-hist-id="${esc(i.id)}">
            ${i.unread ? '<span class="unread-dot" title="Non lu"></span>' : ''}
            ${kindIcon(vkind, i.dir)}
            <div class="grow">
              ${
                i.text
                  ? `<div><span class="kind-tag">${tagLabel}</span></div><div class="msg-bubble">${esc(i.text)}</div>`
                  : `<div class="name"><span class="kind-tag">${tagLabel}</span>${esc(i.name)}</div>`
              }
              <small>${i.dir === 'in' ? 'de' : 'vers'} ${esc(i.peer)} · ${i.kind === 'file' ? fmtSize(i.size) + ' · ' : ''}${new Date(i.at).toLocaleString('fr-FR')}${lock}${stateSuffix}</small>
            </div>${btns}
          </div>`;
        })
        .join('')
    : `<p class="muted">${exchFilter === 'unread' ? 'Aucun échange non lu.' : 'Rien pour le moment.'}</p>`;
  syncUnreadBadges();
}

let lastBannerShare = false;

function renderBanner() {
  const hasShare = !!share;
  if (hasShare !== lastBannerShare) {
    lastBannerShare = hasShare;
    if (hasShare) syncHistory();
    else scheduleHistorySync();
  }
  if (!share) {
    $('#banner').innerHTML = '';
    return;
  }
  const n = share.items.length + (share.text ? 1 : 0);
  const fav = devices().find((d) => d.fav && (d.online || d.paired));
  const multiCount = devices().filter((d) => d.online || d.paired).length;
  $('#banner').innerHTML = `<div class="banner" style="flex-wrap:wrap">
    <span style="display:flex;align-items:center;gap:8px">${kindIcon(share.items.length ? 'file' : share.text && extractUrl(share.text) ? 'link' : 'text', 'out')} ${n} élément(s) à envoyer — choisissez un appareil</span>
    <div class="actions">
      ${fav ? `<button class="btn" data-act="send-fav">⚡ ${esc(fav.name)}</button>` : ''}
      ${multiCount > 1 ? '<button class="btn alt" data-act="multi-share">👥 Multi-envoi</button>' : ''}
      <button class="btn alt" data-act="cancel-share">Annuler</button>
    </div>
  </div>`;
}

// ---------- Utilitaires UI ----------

let audioCtx: AudioContext | undefined;

function playBeep() {
  try {
    const Ctx = window.AudioContext || (window as any).webkitAudioContext;
    if (!Ctx) return;
    audioCtx ??= new Ctx();
    if (audioCtx.state === 'suspended') void audioCtx.resume();
    const now = audioCtx.currentTime;
    [660, 880].forEach((freq, i) => {
      const osc = audioCtx!.createOscillator();
      const gain = audioCtx!.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.05, now + i * 0.09);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.09 + 0.12);
      osc.connect(gain);
      gain.connect(audioCtx!.destination);
      osc.start(now + i * 0.09);
      osc.stop(now + i * 0.09 + 0.13);
    });
  } catch {}
}

function alertReceive(title: string, body: string) {
  const s = getSettings();
  if (s.vibrate) navigator.vibrate?.(100);
  if (s.sound) playBeep();
  if (s.notify && document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    const n = new Notification(title, { body, icon: '/icons/icon-192.png' });
    n.onclick = () => {
      window.focus();
      n.close();
    };
  }
}

interface ToastAction {
  label: string;
  fn: () => void;
}

function toast(msg: string, action?: ToastAction | ToastAction[]) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = `<span>${esc(msg)}</span>`;
  const actions = !action ? [] : Array.isArray(action) ? action : [action];
  for (const act of actions) {
    const b = document.createElement('button');
    b.className = 'btn';
    b.textContent = act.label;
    b.onclick = () => {
      act.fn();
      el.remove();
    };
    el.appendChild(b);
  }
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), actions.length ? 9000 : 4000);
}

interface Modal {
  el: HTMLElement;
  close(): void;
  onclose?: () => void;
}

const modalStack: { close(fromPop?: boolean): void; el: HTMLElement }[] = [];
let historyDepth = 0;
let ignorePop = 0;
let historySyncQueued = false;

function syncHistory() {
  historySyncQueued = false;
  const target = modalStack.length + (share ? 1 : 0);
  while (historyDepth < target) {
    historyDepth++;
    history.pushState({ fsNav: historyDepth }, '');
  }
  if (historyDepth > target) {
    const delta = target - historyDepth;
    historyDepth = target;
    ignorePop++;
    history.go(delta);
  }
}

function scheduleHistorySync() {
  if (historySyncQueued) return;
  historySyncQueued = true;
  queueMicrotask(syncHistory);
}

window.addEventListener('popstate', () => {
  if (ignorePop > 0) {
    ignorePop--;
    return;
  }
  historyDepth = Math.max(0, historyDepth - 1);
  if (modalStack.length > 0) {
    modalStack[modalStack.length - 1].close(true);
  } else if (share) {
    share = null;
    renderBanner();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (modalStack.length > 0) {
    e.preventDefault();
    modalStack[modalStack.length - 1].close();
  } else if (share) {
    e.preventDefault();
    share = null;
    renderBanner();
  }
});

function modal(html: string): Modal {
  const prevFocus = document.activeElement as HTMLElement | null;
  const el = document.createElement('div');
  el.className = 'modal';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-modal', 'true');
  el.innerHTML = `<div class="sheet">${html}</div>`;
  const sheet = el.querySelector<HTMLElement>('.sheet')!;
  let closed = false;

  const entry = {
    el,
    close(fromPop = false) {
      if (closed) return;
      closed = true;
      const idx = modalStack.indexOf(entry);
      if (idx !== -1) modalStack.splice(idx, 1);
      document.body.classList.toggle('modal-open', modalStack.length > 0);
      m.onclose?.();
      m.onclose = undefined;
      el.remove();
      if (modalStack.length === 0) prevFocus?.focus?.();
      if (!fromPop) scheduleHistorySync();
    },
  };

  const m: Modal = {
    el,
    close: () => entry.close(false),
  };

  el.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    if (t === el || t.closest('[data-close]')) m.close();
  });

  // Balayage vers le bas sur mobile pour fermer la tuile
  let startY = 0;
  let startX = 0;
  let curDy = 0;
  let dragging = false;
  sheet.addEventListener(
    'touchstart',
    (e) => {
      if (window.innerWidth >= 560 || e.touches.length !== 1 || sheet.scrollTop > 0) {
        dragging = false;
        return;
      }
      const tgt = e.target as HTMLElement | null;
      if (tgt?.closest('textarea, input, select, video, audio')) {
        dragging = false;
        return;
      }
      const scroller = tgt?.closest<HTMLElement>('.zip-list, .checklist, .txt-preview');
      if (scroller && scroller.scrollTop > 0) {
        dragging = false;
        return;
      }
      startY = e.touches[0].clientY;
      startX = e.touches[0].clientX;
      curDy = 0;
      dragging = true;
    },
    { passive: true },
  );
  sheet.addEventListener(
    'touchmove',
    (e) => {
      if (!dragging) return;
      const dy = e.touches[0].clientY - startY;
      const dx = e.touches[0].clientX - startX;
      if (curDy === 0) {
        if (dy <= 0 || Math.abs(dx) > Math.abs(dy)) {
          if (Math.abs(dx) > 10 || dy < -6) dragging = false;
          return;
        }
        if (dy <= 10) return;
      }
      if (dy > 0) {
        curDy = dy;
        sheet.style.transition = 'none';
        sheet.style.transform = `translateY(${dy}px)`;
        if (e.cancelable) e.preventDefault();
      }
    },
    { passive: false },
  );
  const resetSheet = () => {
    sheet.style.transition = '';
    sheet.style.transform = '';
    curDy = 0;
  };
  sheet.addEventListener('touchend', () => {
    if (!dragging) return;
    dragging = false;
    if (curDy > 90) m.close();
    else resetSheet();
  });
  sheet.addEventListener('touchcancel', () => {
    dragging = false;
    resetSheet();
  });

  modalStack.push(entry);
  document.body.classList.add('modal-open');
  document.body.appendChild(el);
  syncHistory();
  return m;
}

const guard = (p: Promise<unknown>) => p.catch((e) => toast(e?.message || String(e)));

function pickFiles(folder: boolean, cb: (items: Item[]) => void) {
  const inp = document.createElement('input');
  inp.type = 'file';
  inp.hidden = true;
  if (folder) (inp as any).webkitdirectory = true;
  else inp.multiple = true;
  const cleanup = () => inp.remove();
  inp.onchange = () => {
    const list = fromFileList(inp.files);
    cleanup();
    if (list.length) cb(list);
  };
  inp.oncancel = cleanup;
  document.body.appendChild(inp);
  inp.click();
}

function pickPhoto(cb: (items: Item[]) => void) {
  const inp = document.createElement('input');
  inp.type = 'file';
  inp.accept = 'image/*';
  inp.setAttribute('capture', 'environment');
  inp.hidden = true;
  const cleanup = () => inp.remove();
  inp.onchange = async () => {
    const raw = fromFileList(inp.files);
    cleanup();
    if (!raw.length) return;
    if (getSettings().compressPhoto) {
      const out = await Promise.all(
        raw.map(async (item) => ({ file: await compressImageFile(item.file), path: item.path })),
      );
      cb(out);
    } else {
      cb(raw);
    }
  };
  inp.oncancel = cleanup;
  document.body.appendChild(inp);
  inp.click();
}

// ---------- Envoi ----------

const r2Aborts = new Map<string, AbortController>();

async function sendFilesGuaranteed(peerId: string, items: Item[], forceP2p = false) {
  if (!items.length) return;
  const online = isPeerOnline(peerId);
  if ((forceP2p || getSettings().transferMode === 'p2p') && online) {
    return mgr.sendFiles(peerId, items);
  }
  const totalRaw = items.reduce((s, i) => s + i.file.size, 0);
  const t: Transfer = {
    id: uid(6),
    dir: 'out',
    peerId,
    peerName: nameOf(peerId),
    files: items.map((i) => ({ id: uid(5), name: i.file.name, size: i.file.size, path: i.path })),
    total: totalRaw,
    done: 0,
    status: 'active',
    startedAt: Date.now(),
  };
  const ac = new AbortController();
  r2Aborts.set(t.id, ac);
  mgr.transfers.unshift(t);
  renderTransfers();
  try {
    const s = getSettings();
    const pkg = await preparePackage(items, ac.signal);
    t.total = pkg.file.size;
    t.files = [{ id: t.id, name: pkg.name, size: pkg.file.size, path: pkg.name }];
    const fileKey = s.e2ee ? await generateFileKey() : null;
    let last = 0;
    let spdAt = performance.now();
    let spdBytes = 0;
    const up = await uploadToR2(
      pkg,
      (done) => {
        t.done = done;
        const now = performance.now();
        const dt = (now - spdAt) / 1000;
        if (dt >= 0.25) {
          const inst = (done - spdBytes) / dt;
          t.speed = t.speed ? t.speed * 0.65 + inst * 0.35 : inst;
          spdAt = now;
          spdBytes = done;
        }
        if (now - last > 80 || done >= t.total) {
          last = now;
          renderTransfers();
        }
      },
      ac.signal,
      { burn: s.burnAfterRead, encKey: fileKey?.key },
    );
    const mid = uid(8);
    const res = await sendPeerPayload(
      peerId,
      {
        t: 'r2-file',
        id: up.id,
        name: up.name,
        size: up.size,
        url: up.url,
        type: up.type,
        mid,
        ek: fileKey?.keyB64,
        burn: up.burn,
      },
      true,
    );
    if (!res.ok) throw new Error('Appareil destinataire hors ligne');
    t.status = 'done';
    t.done = t.total;
    addHistory({
      dir: 'out',
      peer: t.peerName,
      kind: 'file',
      name: up.name,
      size: up.size,
      url: up.url,
      r2Id: up.id,
      status: 'ok',
      msgId: mid,
      receipt: isPeerOnline(peerId) ? 'sent' : 'queued',
      encrypted: res.encrypted || !!fileKey,
    });
    toast(isPeerOnline(peerId) ? 'Fichier envoyé' : 'Fichier déposé (livré à la reconnexion)');
  } catch (e: any) {
    if (e?.message === 'R2_DISABLED') {
      mgr.transfers = mgr.transfers.filter((x) => x.id !== t.id);
      r2Aborts.delete(t.id);
      renderTransfers();
      return mgr.sendFiles(peerId, items);
    }
    t.status = ac.signal.aborted ? 'cancelled' : 'failed';
    if (t.status === 'failed') t.error = e?.message || String(e);
    addHistory({
      dir: 'out',
      peer: t.peerName,
      kind: 'file',
      name: t.files[0]?.name || 'Fichier',
      size: t.total,
      status: t.status === 'cancelled' ? 'cancel' : 'fail',
    });
    if (t.error) toast(t.error);
  } finally {
    r2Aborts.delete(t.id);
    renderTransfers();
    renderHistory();
  }
}

const WS_TEXT_MAX = 120_000;

async function sendTextGuaranteed(peerId: string, text: string, kind: 'text' | 'clipboard' = 'text'): Promise<'sent' | 'queued'> {
  const mid = uid(8);
  const inner = { t: 'text', text, kind, mid };
  const s = getSettings();
  const pair = getPairs().find((p) => p.peerId === peerId);
  let wire: unknown = inner;
  let encrypted = false;
  if (s.e2ee && pair?.key) {
    const env = await encryptJson(pair.key, inner);
    wire = { t: 'enc', iv: env.iv, ct: env.ct };
    encrypted = true;
  }
  const encodedLen = JSON.stringify({ to: peerId, data: wire }).length;
  const online = isPeerOnline(peerId);
  if (encodedLen > WS_TEXT_MAX) {
    if (!online) throw new Error('Texte trop volumineux pour un envoi hors ligne (max ~100 Ko)');
    await mgr.sendText(peerId, text, kind);
    return 'sent';
  }
  if (!sendSignal(peerId, wire, true)) {
    throw new Error([...rooms.values()].some((r) => r.open) ? 'Appareil destinataire hors ligne' : 'Serveur injoignable');
  }
  addHistory({
    dir: 'out',
    peer: nameOf(peerId),
    kind: 'text',
    name: 'Texte',
    size: text.length,
    text,
    status: 'ok',
    msgId: mid,
    receipt: online ? 'sent' : 'queued',
    encrypted,
  });
  renderHistory();
  return online ? 'sent' : 'queued';
}

function sendShare(id: string) {
  const s = share;
  if (!s) return;
  share = null;
  renderBanner();
  if (s.items.length) guard(sendFilesGuaranteed(id, s.items));
  if (s.text) {
    guard(
      sendTextGuaranteed(id, s.text).then((m) =>
        toast(m === 'queued' ? 'Texte en attente (livré à la reconnexion)' : 'Texte envoyé'),
      ),
    );
  }
}

function handleShareArrival(items: Item[], text?: string, autoPrompt = true) {
  if (getSettings().quickSendFavorite) {
    const fav = devices().find((d) => d.fav && (d.online || d.paired));
    if (fav) {
      share = { items, text };
      sendShare(fav.id);
      toast(`Envoi rapide vers ${fav.name}`);
      return;
    }
  }
  share = { items, text };
  renderBanner();
  if (autoPrompt) toast('Choisissez un appareil destinataire');
}

function deviceSheet(id: string) {
  const d = devices().find((x) => x.id === id);
  if (!d) return;
  const showDirectP2p = d.online && d.local && getSettings().transferMode !== 'p2p';
  const m = modal(`<h3>${esc(d.name)}</h3>
    ${
      d.online
        ? `<button class="btn" data-a="files">📄 Envoyer des fichiers</button>
           <button class="btn" data-a="folder">📁 Envoyer un dossier</button>
           <button class="btn" data-a="photo">📷 Prendre une photo</button>
           <button class="btn" data-a="text">✍️ Envoyer du texte / un lien</button>
           <button class="btn" data-a="clip">📋 Envoyer mon presse-papier</button>
           ${showDirectP2p ? '<button class="btn alt" data-a="p2p">⚡ Envoyer en P2P direct (Wi-Fi)</button>' : ''}`
        : d.paired
          ? `<p class="muted">Appareil hors ligne : fichiers et textes seront livrés automatiquement dès sa prochaine connexion.</p>
             <button class="btn" data-a="files">📄 Envoyer des fichiers</button>
             <button class="btn" data-a="folder">📁 Envoyer un dossier</button>
             <button class="btn" data-a="photo">📷 Prendre une photo</button>
             <button class="btn" data-a="text">✍️ Envoyer du texte / un lien</button>
             <button class="btn" data-a="clip">📋 Envoyer mon presse-papier</button>`
          : '<p class="muted">Appareil hors ligne : ouvrez FileSend dessus pour l\'atteindre.</p>'
    }
    <button class="btn alt" data-a="fav">${d.fav ? '☆ Retirer des favoris' : '★ Définir comme favori'}</button>
    ${d.paired ? '<button class="btn danger" data-a="forget">Oublier cet appareil</button>' : ''}
    <button class="btn alt" data-close>Fermer</button>`);
  m.el.addEventListener('click', (e) => {
    const a = (e.target as HTMLElement).closest<HTMLElement>('[data-a]')?.dataset.a;
    if (!a) return;
    if (a === 'files' || a === 'folder' || a === 'p2p') {
      pickFiles(a === 'folder', (items) => guard(sendFilesGuaranteed(id, items, a === 'p2p')));
      m.close();
    } else if (a === 'photo') {
      pickPhoto((items) => guard(sendFilesGuaranteed(id, items)));
      m.close();
    } else if (a === 'text') {
      m.close();
      textModal(id);
    } else if (a === 'clip') {
      m.close();
      navigator.clipboard
        .readText()
        .then((t) =>
          t
            ? guard(
                sendTextGuaranteed(id, t, 'clipboard').then((mode) =>
                  toast(mode === 'queued' ? 'Presse-papier en attente (livré à la reconnexion)' : 'Presse-papier envoyé'),
                ),
              )
            : toast('Presse-papier vide'),
        )
        .catch(() => {
          toast('Accès au presse-papier refusé : collez le texte ici.');
          textModal(id);
        });
    } else if (a === 'fav') {
      setFavorite(d.fav ? null : id);
      m.close();
      renderDevices();
      toast(d.fav ? 'Favori retiré' : `${d.name} défini comme favori`);
    } else if (a === 'forget') {
      if (getFavorite() === id) setFavorite(null);
      for (const p of getPairs().filter((p) => p.peerId === id)) {
        removePair(p.pairId);
        rooms.get('pair:' + p.pairId)?.close();
        rooms.delete('pair:' + p.pairId);
      }
      m.close();
      renderDevices();
    }
  });
}

function textModal(id: string) {
  const m = modal(`<h3>Envoyer du texte</h3><textarea placeholder="Texte ou lien…" enterkeyhint="send"></textarea>
    <small class="muted">Entrée pour envoyer · Maj+Entrée pour un saut de ligne</small>
    <p id="tmsg" class="muted"></p>
    <button class="btn alt" data-a="paste">Coller depuis le presse-papier</button>
    <button class="btn" data-a="send">Envoyer</button><button class="btn alt" data-close>Annuler</button>`);
  const ta = m.el.querySelector('textarea')!;
  const tmsg = m.el.querySelector<HTMLElement>('#tmsg')!;
  ta.focus();
  let sending = false;
  async function submit() {
    if (sending || !ta.value.trim()) return;
    sending = true;
    const btn = m.el.querySelector<HTMLButtonElement>('[data-a="send"]')!;
    btn.disabled = true;
    btn.textContent = 'Envoi…';
    tmsg.textContent = '';
    try {
      const mode = await sendTextGuaranteed(id, ta.value);
      toast(mode === 'queued' ? 'Texte en attente (livré à la reconnexion)' : 'Texte envoyé');
      m.close();
    } catch (err: any) {
      const msg = err?.message || String(err);
      tmsg.textContent = msg;
      toast(msg);
      btn.disabled = false;
      btn.textContent = 'Envoyer';
    } finally {
      sending = false;
    }
  }
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.isComposing) {
      e.preventDefault();
      void submit();
    }
  });
  m.el.addEventListener('click', async (e) => {
    const a = (e.target as HTMLElement).dataset.a;
    if (a === 'paste') ta.value = await navigator.clipboard.readText().catch(() => (toast('Collage impossible'), ''));
    if (a === 'send') void submit();
  });
}

// ---------- Multi-envoi ----------

function multiSendModal(initialShare?: { items: Item[]; text?: string }) {
  const list = devices().filter((d) => d.online || d.paired);
  if (!list.length) {
    toast('Aucun appareil disponible pour un multi-envoi');
    return;
  }
  const hasItems = !!(initialShare?.items.length);
  const hasText = !!(initialShare?.text);
  const m = modal(`<h3>Multi-envoi</h3>
    <div class="checklist">${list
      .map(
        (d) =>
          `<label class="opt"><span>${d.kind === 'phone' ? '📱' : '💻'} ${esc(d.name)} <small>(${d.online ? 'en ligne' : 'hors ligne'})</small></span><input type="checkbox" class="ms-dev" value="${esc(d.id)}" checked /></label>`,
      )
      .join('')}</div>
    ${
      hasItems || hasText
        ? `<p class="muted">${initialShare!.items.length ? `${initialShare!.items.length} fichier(s)` : ''}${hasItems && hasText ? ' + ' : ''}${hasText ? '1 texte' : ''} prêt(s).</p>
           <button class="btn" data-a="go-share">Envoyer aux appareils sélectionnés</button>`
        : `<div class="actions">
             <button class="btn" data-a="files">📄 Fichiers</button>
             <button class="btn" data-a="folder">📁 Dossier</button>
             <button class="btn" data-a="photo">📷 Photo</button>
           </div>
           <textarea id="ms-ta" enterkeyhint="send" placeholder="Ou saisissez un texte / lien à diffuser…"></textarea>
           <small class="muted">Entrée pour envoyer · Maj+Entrée pour un saut de ligne</small>
           <button class="btn" data-a="send-text">Envoyer le texte</button>`
    }
    <button class="btn alt" data-close>Fermer</button>`);
  m.el.querySelector<HTMLTextAreaElement>('#ms-ta')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.isComposing) {
      e.preventDefault();
      m.el.querySelector<HTMLButtonElement>('[data-a="send-text"]')?.click();
    }
  });

  const selectedIds = () => [...m.el.querySelectorAll<HTMLInputElement>('.ms-dev:checked')].map((x) => x.value);

  async function fanoutFiles(ids: string[], items: Item[]) {
    if (!ids.length || !items.length) return;
    const t: Transfer = {
      id: uid(6),
      dir: 'out',
      peerId: ids[0],
      peerName: `${ids.length} appareils`,
      files: items.map((i) => ({ id: uid(5), name: i.file.name, size: i.file.size, path: i.path })),
      total: items.reduce((s, i) => s + i.file.size, 0),
      done: 0,
      status: 'active',
      startedAt: Date.now(),
    };
    const ac = new AbortController();
    r2Aborts.set(t.id, ac);
    mgr.transfers.unshift(t);
    renderTransfers();
    try {
      const s = getSettings();
      const pkg = await preparePackage(items, ac.signal);
      t.total = pkg.file.size;
      t.files = [{ id: t.id, name: pkg.name, size: pkg.file.size, path: pkg.name }];
      const fileKey = s.e2ee ? await generateFileKey() : null;
      let last = 0;
      let spdAt = performance.now();
      let spdBytes = 0;
      const up = await uploadToR2(
        pkg,
        (done) => {
          t.done = done;
          const now = performance.now();
          const dt = (now - spdAt) / 1000;
          if (dt >= 0.25) {
            const inst = (done - spdBytes) / dt;
            t.speed = t.speed ? t.speed * 0.65 + inst * 0.35 : inst;
            spdAt = now;
            spdBytes = done;
          }
          if (now - last > 80 || done >= t.total) {
            last = now;
            renderTransfers();
          }
        },
        ac.signal,
        { burn: false, encKey: fileKey?.key },
      );
      let okCount = 0;
      for (const peerId of ids) {
        const mid = uid(8);
        const res = await sendPeerPayload(
          peerId,
          { t: 'r2-file', id: up.id, name: up.name, size: up.size, url: up.url, type: up.type, mid, ek: fileKey?.keyB64 },
          true,
        );
        if (res.ok) {
          okCount++;
          addHistory({
            dir: 'out',
            peer: nameOf(peerId),
            kind: 'file',
            name: up.name,
            size: up.size,
            url: up.url,
            r2Id: up.id,
            status: 'ok',
            msgId: mid,
            receipt: isPeerOnline(peerId) ? 'sent' : 'queued',
            encrypted: res.encrypted || !!fileKey,
          });
        }
      }
      t.status = okCount ? 'done' : 'failed';
      t.done = t.total;
      if (!okCount) t.error = 'Aucun destinataire joignable';
      toast(`Envoyé à ${okCount}/${ids.length} appareil(s)`);
    } catch (e: any) {
      t.status = ac.signal.aborted ? 'cancelled' : 'failed';
      if (t.status === 'failed') t.error = e?.message || String(e);
      if (t.error) toast(t.error);
    } finally {
      r2Aborts.delete(t.id);
      renderTransfers();
      renderHistory();
    }
  }

  async function fanoutText(ids: string[], text: string) {
    let ok = 0;
    for (const pid of ids) {
      try {
        await sendTextGuaranteed(pid, text);
        ok++;
      } catch {}
    }
    toast(`Texte envoyé à ${ok}/${ids.length} appareil(s)`);
  }

  m.el.addEventListener('click', async (e) => {
    const a = (e.target as HTMLElement).closest<HTMLElement>('[data-a]')?.dataset.a;
    if (!a) return;
    const ids = selectedIds();
    if (!ids.length) {
      toast('Sélectionnez au moins un appareil');
      return;
    }
    if (a === 'go-share' && initialShare) {
      share = null;
      renderBanner();
      m.close();
      if (initialShare.items.length) guard(fanoutFiles(ids, initialShare.items));
      if (initialShare.text) guard(fanoutText(ids, initialShare.text));
    } else if (a === 'files' || a === 'folder') {
      pickFiles(a === 'folder', (items) => {
        m.close();
        guard(fanoutFiles(ids, items));
      });
    } else if (a === 'photo') {
      pickPhoto((items) => {
        m.close();
        guard(fanoutFiles(ids, items));
      });
    } else if (a === 'send-text') {
      const val = m.el.querySelector<HTMLTextAreaElement>('#ms-ta')?.value || '';
      if (!val.trim()) return;
      m.close();
      guard(fanoutText(ids, val));
    }
  });
}

// ---------- Lien temporaire 24h ----------

function shareLinkModal() {
  const m = modal(`<h3>🔗 Lien de partage (24h)</h3>
    <p class="muted">Créez un lien de téléchargement temporaire utilisable par n'importe qui, même sans FileSend.</p>
    <label class="opt"><span>🔒 Chiffrer le fichier (clé dans le lien)</span><input type="checkbox" id="sl-e2ee" checked /></label>
    <label class="opt"><span>🔥 Supprimer après le 1er téléchargement</span><input type="checkbox" id="sl-burn" /></label>
    <input id="sl-pwd" type="password" placeholder="Mot de passe optionnel (protection supplémentaire)" autocomplete="new-password" />
    <div id="sl-pick" class="actions">
      <button class="btn" data-a="files">📄 Choisir des fichiers</button>
      <button class="btn alt" data-a="folder">📁 Choisir un dossier</button>
    </div>
    <div id="sl-status"></div>
    <div id="sl-result"></div>
    <button class="btn alt" data-close>Fermer</button>`);

  let ac: AbortController | null = null;
  let uploadedId: string | null = null;
  m.onclose = () => ac?.abort();

  async function runUpload(items: Item[]) {
    if (!items.length) return;
    const useE2ee = m.el.querySelector<HTMLInputElement>('#sl-e2ee')!.checked;
    const burn = m.el.querySelector<HTMLInputElement>('#sl-burn')!.checked;
    const pwd = m.el.querySelector<HTMLInputElement>('#sl-pwd')!.value;
    m.el.querySelector<HTMLElement>('#sl-pick')!.hidden = true;
    const statusEl = m.el.querySelector<HTMLElement>('#sl-status')!;
    const resultEl = m.el.querySelector<HTMLElement>('#sl-result')!;
    ac = new AbortController();

    statusEl.innerHTML = `<p class="muted" id="sl-txt">Préparation…</p><progress id="sl-prog" max="100" value="0"></progress>`;
    const txtEl = statusEl.querySelector<HTMLElement>('#sl-txt')!;
    const progEl = statusEl.querySelector<HTMLProgressElement>('#sl-prog')!;

    try {
      const pkg = await preparePackage(items, ac.signal);
      let encKey: CryptoKey | undefined;
      let hash = '';
      if (pwd) {
        const derived = await derivePasswordKey(pwd);
        encKey = derived.key;
        hash = `#p=1&s=${encodeURIComponent(derived.saltB64)}`;
      } else if (useE2ee) {
        const fk = await generateFileKey();
        encKey = fk.key;
        hash = `#k=${encodeURIComponent(fk.keyB64)}`;
      }

      let spdAt = performance.now();
      let spdBytes = 0;
      let speed = 0;
      const up = await uploadToR2(
        pkg,
        (done, total) => {
          const pct = total ? Math.round((done / total) * 100) : 100;
          const now = performance.now();
          const dt = (now - spdAt) / 1000;
          if (dt >= 0.25) {
            const inst = (done - spdBytes) / dt;
            speed = speed ? speed * 0.65 + inst * 0.35 : inst;
            spdAt = now;
            spdBytes = done;
          }
          const eta = speed > 0 && total > done ? ` · ${fmtEta((total - done) / speed)}` : '';
          progEl.value = pct;
          txtEl.textContent = `Envoi : ${pct}%${speed > 0 ? ` · ${fmtSpeed(speed)}` : ''}${eta}`;
        },
        ac.signal,
        { burn, encKey },
      );

      uploadedId = up.id;
      statusEl.innerHTML = '';
      const shareUrl = `${location.origin}/?dl=${encodeURIComponent(up.id)}${hash}`;
      resultEl.innerHTML = `<div class="share-box">
        <div class="link-box">${esc(shareUrl)}</div>
        <div class="center"><img id="sl-qr" width="180" height="180" alt="QR code" hidden /></div>
        <div class="actions">
          <button class="btn" data-a="copy-link">Copier le lien</button>
          ${'share' in navigator ? '<button class="btn alt" data-a="native-share">Partager</button>' : ''}
          <button class="btn danger" data-a="del-link">Supprimer maintenant</button>
        </div>
      </div>`;
      QRCode.toDataURL(shareUrl, { margin: 1, width: 180 }).then((qrUrl) => {
        const img = resultEl.querySelector<HTMLImageElement>('#sl-qr');
        if (img) {
          img.src = qrUrl;
          img.hidden = false;
        }
      });
      resultEl.addEventListener('click', async (ev) => {
        const act = (ev.target as HTMLElement).dataset.a;
        if (act === 'copy-link') toast((await copyText(shareUrl)) ? 'Lien copié' : 'Copie impossible');
        else if (act === 'native-share') void shareTextNative(shareUrl, toast);
        else if (act === 'del-link' && uploadedId) {
          await deleteFromR2(uploadedId);
          toast('Fichier supprimé');
          m.close();
        }
      });
    } catch (e: any) {
      if (e?.message === 'R2_DISABLED') statusEl.innerHTML = '<p class="muted">Stockage R2 non configuré sur ce serveur.</p>';
      else if (!ac.signal.aborted) statusEl.innerHTML = `<p class="muted">${esc(e?.message || 'Erreur lors de la création du lien')}</p>`;
    } finally {
      ac = null;
    }
  }

  m.el.querySelector<HTMLInputElement>('#sl-pwd')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      m.el.querySelector<HTMLButtonElement>('[data-a="files"]')?.click();
    }
  });
  m.el.addEventListener('click', (e) => {
    const a = (e.target as HTMLElement).dataset.a;
    if (a === 'files' || a === 'folder') pickFiles(a === 'folder', (items) => void runUpload(items));
  });
}

async function openShareLink(id: string, rawHash: string) {
  const hp = new URLSearchParams(rawHash.replace(/^#/, ''));
  const ek = hp.get('k') || undefined;
  const needsPwd = hp.get('p') === '1';
  const salt = hp.get('s') || undefined;

  const m = modal(`<h3>📥 Fichier partagé</h3><div id="dl-body"><p class="muted">Chargement des informations…</p></div><button class="btn alt" data-close>Fermer</button>`);
  const bodyEl = m.el.querySelector<HTMLElement>('#dl-body')!;
  try {
    const meta = await getR2Meta(id);
    const url = `/api/r2/get/${encodeURIComponent(id)}`;
    const badges = `${meta.encrypted ? ' <span class="badge">🔒 Chiffré</span>' : ''}${meta.burn ? ' <span class="badge">🔥 Usage unique</span>' : ''}`;
    bodyEl.innerHTML = `<div class="share-box">
      <div class="name"><b>${esc(meta.name)}</b>${badges}</div>
      <small>${fmtSize(meta.size)}</small>
      ${needsPwd ? `<input id="dl-pwd" type="password" enterkeyhint="go" placeholder="Mot de passe requis" />` : ''}
      <p id="dl-msg" class="muted" style="margin:0"></p>
      <div class="actions">
        ${canPreview(meta.name) ? '<button class="btn alt" data-a="pv">Aperçu</button>' : ''}
        <button class="btn" data-a="dl">Télécharger</button>
      </div>
    </div>`;
    if (needsPwd) {
      const pwdEl = bodyEl.querySelector<HTMLInputElement>('#dl-pwd');
      pwdEl?.focus();
      pwdEl?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          bodyEl.querySelector<HTMLButtonElement>('[data-a="dl"]')?.click();
        }
      });
    }

    const resolveShareKey = async (): Promise<CryptoKey | undefined> => {
      if (needsPwd) {
        const pwd = bodyEl.querySelector<HTMLInputElement>('#dl-pwd')!.value;
        if (!pwd) throw new Error('Veuillez saisir le mot de passe');
        return (await derivePasswordKey(pwd, salt)).key;
      }
      if (ek) return importFileKey(ek);
      return undefined;
    };

    const msgEl = bodyEl.querySelector<HTMLElement>('#dl-msg')!;
    bodyEl.addEventListener('click', async (e) => {
      const a = (e.target as HTMLElement).dataset.a;
      if (a !== 'dl' && a !== 'pv') return;
      msgEl.textContent = '';
      try {
        const key = await resolveShareKey();
        if (a === 'pv') {
          await previewItemModal(
            { name: meta.name, url, size: meta.size, type: meta.type, key },
            {
              modal,
              toast,
              onDownload: () => void downloadItem({ url, name: meta.name, type: meta.type, key }),
            },
          );
          return;
        }
        msgEl.textContent = key ? 'Téléchargement et déchiffrement…' : 'Téléchargement…';
        await downloadItem({
          url,
          name: meta.name,
          type: meta.type,
          key,
          onProgress: (done) => {
            msgEl.textContent = `Déchiffrement : ${fmtSize(done)}`;
          },
        });
        msgEl.textContent = meta.burn ? 'Téléchargé (le lien a expiré).' : 'Téléchargement terminé.';
      } catch (err: any) {
        msgEl.textContent = err?.name === 'OperationError' ? 'Mot de passe incorrect ou clé invalide.' : err?.message || 'Erreur';
      }
    });
  } catch (e: any) {
    bodyEl.innerHTML = `<p class="muted">${esc(e?.message || 'Lien invalide ou expiré')}</p>`;
  }
}

// ---------- Réglages & thème ----------

function applyTheme() {
  const t = getSettings().theme;
  const root = document.documentElement;
  if (t === 'auto') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', t);
  const dark = t === 'dark' || (t === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#0e0e10' : '#f6f6f7');
}

function settingsModal() {
  const s = getSettings();
  const m = modal(`<h3>Réglages</h3>
    <label class="muted">Nom de cet appareil
      <input id="sname" maxlength="40" value="${esc(me.name)}" />
    </label>
    <label class="muted">Thème
      <select id="stheme">
        <option value="auto" ${s.theme === 'auto' ? 'selected' : ''}>Automatique (système)</option>
        <option value="dark" ${s.theme === 'dark' ? 'selected' : ''}>Sombre</option>
        <option value="light" ${s.theme === 'light' ? 'selected' : ''}>Clair</option>
      </select>
    </label>
    <label class="muted">Mode d'envoi de fichiers par défaut
      <select id="smode">
        <option value="r2" ${s.transferMode === 'r2' ? 'selected' : ''}>Relais R2 garanti (recommandé)</option>
        <option value="p2p" ${s.transferMode === 'p2p' ? 'selected' : ''}>P2P direct (Wi-Fi / WebRTC quand en ligne)</option>
      </select>
    </label>
    <label class="opt"><span>Chiffrement de bout en bout (E2EE)</span><input type="checkbox" id="se2ee" ${s.e2ee ? 'checked' : ''} /></label>
    <label class="opt"><span>Suppression après téléchargement (usage unique)</span><input type="checkbox" id="sburn" ${s.burnAfterRead ? 'checked' : ''} /></label>
    <label class="opt"><span>Envoi rapide vers le favori (Ctrl+V / Partage)</span><input type="checkbox" id="sqfav" ${s.quickSendFavorite ? 'checked' : ''} /></label>
    <label class="opt"><span>Ouvrir automatiquement les liens reçus</span><input type="checkbox" id="surl" ${s.autoOpenLinks ? 'checked' : ''} /></label>
    <label class="opt"><span>Compresser les photos prises</span><input type="checkbox" id="scmp" ${s.compressPhoto ? 'checked' : ''} /></label>
    <label class="opt"><span>Accepter automatiquement les transferts P2P</span><input type="checkbox" id="sauto" ${s.autoAccept ? 'checked' : ''} /></label>
    <label class="opt"><span>Télécharger automatiquement les fichiers reçus</span><input type="checkbox" id="sdl" ${s.autoDownload ? 'checked' : ''} /></label>
    <label class="opt"><span>Vibrer à la réception (mobile)</span><input type="checkbox" id="svib" ${s.vibrate ? 'checked' : ''} /></label>
    <label class="opt"><span>Son discret à la réception</span><input type="checkbox" id="ssnd" ${s.sound ? 'checked' : ''} /></label>
    <label class="opt"><span>Notifications système & Push (arrière-plan)</span><input type="checkbox" id="snote" ${s.notify ? 'checked' : ''} /></label>
    <button class="btn" data-a="save">Enregistrer</button>
    <button class="btn alt" data-close>Fermer</button>`);
  m.el.querySelector<HTMLInputElement>('#sname')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      m.el.querySelector<HTMLButtonElement>('[data-a="save"]')?.click();
    }
  });
  m.el.addEventListener('click', async (e) => {
    if ((e.target as HTMLElement).dataset.a !== 'save') return;
    let notify = m.el.querySelector<HTMLInputElement>('#snote')!.checked;
    if (notify && 'Notification' in window && Notification.permission !== 'granted') {
      const perm = await Notification.requestPermission().catch(() => 'denied');
      if (perm !== 'granted') {
        notify = false;
        toast('Notifications refusées par le navigateur');
      }
    }
    setSettings({
      theme: m.el.querySelector<HTMLSelectElement>('#stheme')!.value as 'auto' | 'dark' | 'light',
      transferMode: m.el.querySelector<HTMLSelectElement>('#smode')!.value as 'r2' | 'p2p',
      e2ee: m.el.querySelector<HTMLInputElement>('#se2ee')!.checked,
      burnAfterRead: m.el.querySelector<HTMLInputElement>('#sburn')!.checked,
      quickSendFavorite: m.el.querySelector<HTMLInputElement>('#sqfav')!.checked,
      autoOpenLinks: m.el.querySelector<HTMLInputElement>('#surl')!.checked,
      compressPhoto: m.el.querySelector<HTMLInputElement>('#scmp')!.checked,
      autoAccept: m.el.querySelector<HTMLInputElement>('#sauto')!.checked,
      autoDownload: m.el.querySelector<HTMLInputElement>('#sdl')!.checked,
      vibrate: m.el.querySelector<HTMLInputElement>('#svib')!.checked,
      sound: m.el.querySelector<HTMLInputElement>('#ssnd')!.checked,
      notify,
    });
    applyTheme();
    void syncPushSub(notify);
    const newName = m.el.querySelector<HTMLInputElement>('#sname')!.value.trim();
    if (newName && newName !== me.name) {
      setName(newName);
      location.reload();
      return;
    }
    toast('Réglages enregistrés');
    m.close();
  });
}

// ---------- Couplage ----------

function connectPair(p: Pair) {
  connectRoom('pair:' + p.pairId);
  renderDevices();
}

function pairModal(autoCode?: string) {
  const m = modal(`<h3>Coupler un appareil</h3>
    <div class="tabs"><button class="btn" data-tab="show">Afficher mon code</button><button class="btn alt" data-tab="enter">Saisir un code</button></div>
    <div id="pbody"></div><button class="btn alt" data-close>Fermer</button>`);
  const body = m.el.querySelector<HTMLElement>('#pbody')!;
  const tabs = [...m.el.querySelectorAll<HTMLElement>('[data-tab]')];
  let conn: RoomConn | null = null;
  let expire = 0;
  const cleanup = () => {
    conn?.close();
    conn = null;
    clearTimeout(expire);
  };
  m.onclose = cleanup;

  const tab = (name: 'show' | 'enter') => {
    cleanup();
    tabs.forEach((t) => t.classList.toggle('alt', t.dataset.tab !== name));
    name === 'show' ? host() : enter();
  };
  tabs.forEach((t) => (t.onclick = () => tab(t.dataset.tab as 'show' | 'enter')));

  function host() {
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, '0');
    body.innerHTML = `<div class="center"><div class="code">${code.slice(0, 3)} ${code.slice(3)}</div>
      <img id="qr" width="200" height="200" alt="QR code" hidden />
      <p class="muted">Sur l'autre appareil : « Coupler un appareil » → saisissez ce code, ou scannez le QR code avec l'appareil photo. Valable 5 min.</p></div><div id="req"></div>`;
    QRCode.toDataURL(`${location.origin}/?pair=${code}`, { margin: 1, width: 200 }).then((url) => {
      const img = body.querySelector<HTMLImageElement>('#qr');
      if (img) {
        img.src = url;
        img.hidden = false;
      }
    });
    let first = true;
    const c = (conn = new RoomConn('code:' + code, me, {
      onPeers() {
        if (first && c.open && c.peers.size) return tab('show'); // code déjà utilisé : on en tire un autre
        first = false;
      },
      onSignal(from, data) {
        if (data?.t !== 'pair-req') return;
        const name = c.peers.get(from)?.name ?? 'Un appareil';
        const req = body.querySelector<HTMLElement>('#req')!;
        req.innerHTML = `<p><b>${esc(name)}</b> souhaite se coupler avec cet appareil.</p>
          <div class="row"><button class="btn" data-r="y">Accepter</button><button class="btn alt" data-r="n">Refuser</button></div>`;
        req.onclick = async (e) => {
          const r = (e.target as HTMLElement).dataset.r;
          if (r === 'y') {
            const pairId = uid(18);
            const { pub } = await getIdentityKeyPair();
            const key = data.pub ? await derivePairKey(data.pub, pairId).catch(() => undefined) : undefined;
            const pair: Pair = { pairId, peerId: from, name, key };
            c.send(from, { t: 'pair-ok', pairId, name: me.name, pub });
            addPair(pair);
            connectPair(pair);
            toast(`Couplé avec ${name}`);
            m.close();
          } else if (r === 'n') {
            c.send(from, { t: 'pair-no' });
            tab('show');
          }
        };
      },
    }));
    expire = window.setTimeout(() => {
      toast('Code expiré');
      m.close();
    }, 300000);
  }

  function enter(code = '') {
    body.innerHTML = `<input id="code" inputmode="numeric" enterkeyhint="go" maxlength="7" placeholder="123 456" value="${esc(code)}" /><p id="pmsg" class="muted"></p><button class="btn" id="go">Se coupler</button>`;
    const input = body.querySelector<HTMLInputElement>('#code')!;
    const msg = body.querySelector<HTMLElement>('#pmsg')!;
    input.focus();
    const go = () => {
      const v = input.value.replace(/\D/g, '');
      if (v.length !== 6) return void (msg.textContent = 'Le code comporte 6 chiffres.');
      join(v, msg);
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        go();
      }
    });
    body.querySelector<HTMLElement>('#go')!.onclick = go;
    if (code.length === 6) go();
  }

  function join(code: string, msg: HTMLElement) {
    conn?.close();
    msg.textContent = 'Connexion…';
    let hostId = '';
    const fail = (t: string) => {
      conn?.close();
      conn = null;
      msg.textContent = t;
    };
    const c = (conn = new RoomConn('code:' + code, me, {
      async onPeers() {
        if (hostId) return;
        const h = [...c.peers.values()][0];
        if (!c.open || !h) return fail('Code invalide, expiré ou déjà utilisé.');
        hostId = h.id;
        const { pub } = await getIdentityKeyPair();
        c.send(hostId, { t: 'pair-req', pub });
        msg.textContent = `En attente de confirmation sur « ${h.name} »…`;
      },
      async onSignal(from, data) {
        if (from !== hostId) return;
        if (data?.t === 'pair-ok' && typeof data.pairId === 'string' && /^[\w-]{16,64}$/.test(data.pairId)) {
          const key = data.pub ? await derivePairKey(data.pub, data.pairId).catch(() => undefined) : undefined;
          const pair: Pair = { pairId: data.pairId, peerId: from, name: String(data.name || 'Appareil').slice(0, 40), key };
          addPair(pair);
          connectPair(pair);
          toast(`Couplé avec ${pair.name}`);
          m.close();
        } else if (data?.t === 'pair-no') fail('Couplage refusé.');
      },
    }));
  }

  if (autoCode) {
    tabs[1].classList.remove('alt');
    tabs[0].classList.add('alt');
    enter(autoCode);
  } else tab('show');
}

// ---------- Partage Android (Share Target) ----------

async function loadShare() {
  try {
    const cache = await caches.open('share-inbox');
    const items: Item[] = [];
    let text: string | undefined;
    for (const req of await cache.keys()) {
      const res = (await cache.match(req))!;
      if (req.url.endsWith('/__share/text')) text = await res.json();
      else {
        const name = decodeURIComponent(res.headers.get('x-name') || 'fichier');
        const file = new File([await res.blob()], name, { type: res.headers.get('content-type') || '' });
        items.push({ file, path: name });
      }
      await cache.delete(req);
    }
    if (items.length || text) {
      handleShareArrival(items, text, false);
      return;
    }
  } catch (e) {
    console.warn('share', e);
  }
  renderBanner();
}

// ---------- Centre de notifications ----------

function notificationsModal() {
  const m = modal(`<h3>🔔 Notifications</h3>
    <div id="notif-perm"></div>
    <div id="notif-list" class="notif-list"></div>
    <div class="actions">
      <button class="btn alt" id="notif-mark-all" data-nact="mark-all">Tout marquer comme lu</button>
      <button class="btn alt" data-close>Fermer</button>
    </div>`);

  const permEl = m.el.querySelector<HTMLElement>('#notif-perm')!;
  const listEl = m.el.querySelector<HTMLElement>('#notif-list')!;
  const markAllBtn = m.el.querySelector<HTMLButtonElement>('#notif-mark-all')!;

  function draw() {
    const s = getSettings();
    const canAsk = 'Notification' in window && Notification.permission !== 'denied';
    const pushMissing = canAsk && (!s.notify || Notification.permission !== 'granted');
    permEl.innerHTML = pushMissing
      ? `<div class="share-box" style="margin-bottom:8px">
           <small>Activez les notifications pour être alerté même lorsque FileSend est fermé ou en arrière-plan.</small>
           <button class="btn" data-nact="enable-push">🔔 Activer les notifications</button>
         </div>`
      : '';

    const pendingOffers = mgr.transfers.filter((x) => x.dir === 'in' && x.status === 'pending');
    const inboxMap = new Map(getInbox().map((x) => [x.id, x]));
    const histIncoming = getHistory().filter((h) => h.dir === 'in');
    const seenR2 = new Set(histIncoming.map((h) => h.r2Id).filter(Boolean));
    const entries: {
      at: number;
      unread: boolean;
      peer: string;
      kind: 'file' | 'text' | 'link';
      name: string;
      size: number;
      text?: string;
      url?: string;
      histId?: string;
      inbox?: InboxItem;
    }[] = histIncoming.map((h: HistoryItem) => {
      const url = h.text ? extractUrl(h.text) || undefined : undefined;
      return {
        at: h.at,
        unread: !!h.unread,
        peer: h.peer,
        kind: h.kind === 'text' ? (url ? 'link' : 'text') : 'file',
        name: h.name,
        size: h.size,
        text: h.text,
        url,
        histId: h.id,
        inbox: h.r2Id ? inboxMap.get(h.r2Id) : undefined,
      };
    });
    for (const ib of getInbox()) {
      if (!seenR2.has(ib.id)) {
        entries.push({
          at: ib.at,
          unread: !!ib.unread,
          peer: ib.from,
          kind: 'file',
          name: ib.name,
          size: ib.size,
          inbox: ib,
        });
      }
    }
    entries.sort((a, b) => Number(b.unread) - Number(a.unread) || b.at - a.at);

    const blocks: string[] = [];
    for (const o of pendingOffers) {
      blocks.push(`<div class="item unread">
        <span class="unread-dot"></span>
        ${kindIcon('file', 'in')}
        <div class="grow">
          <div class="name"><span class="kind-tag">Transfert P2P</span>${esc(label(o))}</div>
          <small>de ${esc(o.peerName)} · En attente</small>
        </div>
        <button class="btn" data-nact="accept" data-tid="${esc(o.id)}">Accepter</button>
        <button class="btn alt" data-nact="reject" data-tid="${esc(o.id)}">Refuser</button>
      </div>`);
    }

    for (const item of entries.slice(0, 15)) {
      const tag = item.kind === 'link' ? 'Lien' : item.kind === 'text' ? 'Texte' : 'Fichier';
      let btns = '';
      if (item.text) {
        if (item.url) {
          btns += `<a class="btn alt" data-nact="open" data-hid="${esc(item.histId || '')}" href="${esc(item.url)}" target="_blank" rel="noopener noreferrer">Ouvrir</a>`;
        }
        btns += `<button class="btn alt" data-nact="copy" data-hid="${esc(item.histId || '')}">Copier</button>`;
      } else if (item.inbox) {
        if (canPreview(item.inbox.name)) {
          btns += `<button class="btn alt" data-nact="pv" data-iid="${esc(item.inbox.id)}">Aperçu</button>`;
        }
        btns += `<button class="btn" data-nact="dl" data-iid="${esc(item.inbox.id)}">${item.inbox.downloaded ? 'Retélécharger' : 'Télécharger'}</button>`;
      }
      blocks.push(`<div class="item${item.unread ? ' unread clickable' : ''}" data-hid="${esc(item.histId || '')}" data-iid="${esc(item.inbox?.id || '')}">
        ${item.unread ? '<span class="unread-dot" title="Non lu"></span>' : ''}
        ${kindIcon(item.kind, 'in')}
        <div class="grow">
          ${
            item.text
              ? `<div><span class="kind-tag">${tag}</span></div><div class="msg-bubble">${esc(item.text)}</div>`
              : `<div class="name"><span class="kind-tag">${tag}</span>${esc(item.name)}</div>`
          }
          <small>de ${esc(item.peer)}${item.kind === 'file' ? ' · ' + fmtSize(item.size) : ''} · ${new Date(item.at).toLocaleString('fr-FR')}</small>
        </div>${btns}
      </div>`);
    }

    listEl.innerHTML = blocks.length ? blocks.join('') : '<p class="muted">Aucune notification pour le moment.</p>';
    markAllBtn.hidden = getUnreadCount() === 0;
  }

  function refreshAll() {
    renderInbox();
    renderHistory();
    renderDevices();
    draw();
  }

  m.el.addEventListener('click', async (e) => {
    const tgt = e.target as HTMLElement;
    const btn = tgt.closest<HTMLElement>('[data-nact]');
    if (!btn) {
      const card = tgt.closest<HTMLElement>('.item.unread');
      if (card) {
        if (card.dataset.hid) markHistoryRead(card.dataset.hid);
        if (card.dataset.iid) markInboxRead(card.dataset.iid);
        refreshAll();
      }
      return;
    }
    const act = btn.dataset.nact;
    if (act === 'enable-push') {
      const perm = await Notification.requestPermission().catch(() => 'denied');
      if (perm === 'granted') {
        setSettings({ notify: true });
        void syncPushSub(true);
        toast('Notifications activées');
      } else {
        toast('Notifications refusées par le navigateur');
      }
      draw();
      return;
    }
    if (act === 'mark-all') {
      markAllRead();
      refreshAll();
      return;
    }
    if (act === 'accept' || act === 'reject') {
      const tr = mgr.transfers.find((x) => x.id === btn.dataset.tid);
      if (!tr) return;
      if (act === 'reject') {
        mgr.reject(tr);
        draw();
      } else {
        try {
          mgr.accept(tr, await prepareReceiver(tr.files));
          draw();
        } catch (err: any) {
          if (err?.name !== 'AbortError') toast(err?.message || 'Impossible de préparer la réception');
        }
      }
      return;
    }
    if (act === 'open') {
      if (btn.dataset.hid) markHistoryRead(btn.dataset.hid);
      setTimeout(refreshAll, 50);
      return;
    }
    if (act === 'copy') {
      const h = getHistory().find((x) => x.id === btn.dataset.hid);
      if (h?.text) {
        markHistoryRead(h.id);
        toast((await copyText(h.text)) ? 'Copié' : 'Copie impossible');
        refreshAll();
      }
      return;
    }
    if (act === 'pv' || act === 'dl') {
      const ib = getInbox().find((x) => x.id === btn.dataset.iid);
      if (!ib) return;
      markInboxRead(ib.id);
      if (act === 'dl') {
        void triggerInboxDownload(ib).then(() => draw());
      } else {
        refreshAll();
        void previewItemModal(
          { name: ib.name, url: ib.url, size: ib.size, type: ib.type, ek: ib.ek },
          { modal, toast, onDownload: () => void triggerInboxDownload(ib) },
        );
      }
    }
  });

  draw();
}

// ---------- Événements ----------

document.addEventListener('click', async (e) => {
  const target = e.target as HTMLElement;
  const el = target.closest<HTMLElement>('[data-act]');
  if (!el) {
    const inboxCard = target.closest<HTMLElement>('[data-inbox-id]');
    if (inboxCard && inboxCard.classList.contains('unread')) {
      markInboxRead(inboxCard.dataset.inboxId!);
      renderInbox();
      renderHistory();
      renderDevices();
      return;
    }
    const histCard = target.closest<HTMLElement>('[data-hist-id]');
    if (histCard && histCard.classList.contains('unread')) {
      markHistoryRead(histCard.dataset.histId!);
      renderInbox();
      renderHistory();
      renderDevices();
    }
    return;
  }
  const id = el.dataset.id || '';
  const t = mgr.transfers.find((x) => x.id === id);
  switch (el.dataset.act) {
    case 'device': {
      const dev = devices().find((d) => d.id === id);
      return share && dev && (dev.online || dev.paired) ? sendShare(id) : deviceSheet(id);
    }
    case 'notifs':
      return notificationsModal();
    case 'mark-all-read':
      markAllRead();
      renderInbox();
      renderHistory();
      renderDevices();
      return;
    case 'exch-filter':
      exchFilter = (id as typeof exchFilter) || 'all';
      return renderHistory();
    case 'pair':
      return pairModal();
    case 'multi':
      return multiSendModal();
    case 'share-link':
      return shareLinkModal();
    case 'send-fav': {
      const fav = devices().find((d) => d.fav && (d.online || d.paired));
      if (fav) sendShare(fav.id);
      return;
    }
    case 'multi-share':
      if (share) multiSendModal(share);
      return;
    case 'settings':
      return settingsModal();
    case 'rename': {
      const n = prompt('Nom de cet appareil :', me.name);
      if (n?.trim()) {
        setName(n);
        location.reload();
      }
      return;
    }
    case 'accept':
      if (!t) return;
      try {
        mgr.accept(t, await prepareReceiver(t.files));
      } catch (err: any) {
        if (err?.name !== 'AbortError') toast(err?.message || 'Impossible de préparer la réception');
      }
      return;
    case 'reject':
      return t && mgr.reject(t);
    case 'cancel':
      if (r2Aborts.has(id)) {
        r2Aborts.get(id)!.abort();
        return;
      }
      return t && mgr.cancel(t);
    case 'dl-inbox': {
      const item = getInbox().find((x) => x.id === id);
      if (item) void triggerInboxDownload(item);
      return;
    }
    case 'preview-inbox': {
      const item = getInbox().find((x) => x.id === id);
      if (item) {
        markInboxRead(id);
        renderInbox();
        renderHistory();
        renderDevices();
        void previewItemModal(
          { name: item.name, url: item.url, size: item.size, type: item.type, ek: item.ek },
          { modal, toast, onDownload: () => void triggerInboxDownload(item) },
        );
      }
      return;
    }
    case 'copy-inbox': {
      const item = getInbox().find((x) => x.id === id);
      if (item) {
        markInboxRead(id);
        renderInbox();
        renderHistory();
        renderDevices();
        void copyItemContent({ name: item.name, url: item.url, ek: item.ek }, toast);
      }
      return;
    }
    case 'share-inbox': {
      const item = getInbox().find((x) => x.id === id);
      if (item) {
        markInboxRead(id);
        renderInbox();
        renderHistory();
        renderDevices();
        void shareFileNative({ name: item.name, url: item.url, type: item.type, ek: item.ek }, toast);
      }
      return;
    }
    case 'clear-inbox':
      for (const item of getInbox()) void deleteFromR2(item.id);
      clearInbox();
      renderInbox();
      renderHistory();
      renderDevices();
      return;
    case 'del-inbox':
      removeInbox(id);
      renderInbox();
      renderHistory();
      renderDevices();
      void deleteFromR2(id);
      return;
    case 'dismiss':
      mgr.transfers = mgr.transfers.filter((x) => x.id !== id);
      return renderTransfers();
    case 'cancel-share':
      share = null;
      return renderBanner();
    case 'clear-history':
      clearHistory();
      renderHistory();
      renderDevices();
      return;
    case 'open-hist-url':
      markHistoryRead(id);
      setTimeout(() => {
        renderInbox();
        renderHistory();
        renderDevices();
      }, 50);
      return;
    case 'copy-hist': {
      const item = getHistory().find((h) => h.id === id);
      if (item?.text) {
        markHistoryRead(id);
        toast((await copyText(item.text)) ? 'Copié' : 'Copie impossible');
        renderInbox();
        renderHistory();
        renderDevices();
      }
      return;
    }
    case 'share-hist': {
      const item = getHistory().find((h) => h.id === id);
      if (item?.text) {
        markHistoryRead(id);
        renderInbox();
        renderHistory();
        renderDevices();
        void shareTextNative(item.text, toast);
      }
      return;
    }
  }
});

// Glisser-déposer global (sur un appareil ou n'importe où sur la page)
document.addEventListener('dragover', (e) => {
  e.preventDefault();
  document.querySelectorAll('.dev.over').forEach((n) => n.classList.remove('over'));
  (e.target as HTMLElement).closest('.dev')?.classList.add('over');
});
document.addEventListener('dragleave', (e) => (e.target as HTMLElement).closest?.('.dev')?.classList.remove('over'));
document.addEventListener('drop', async (e) => {
  e.preventDefault();
  document.querySelectorAll('.dev.over').forEach((n) => n.classList.remove('over'));
  if (!e.dataTransfer) return;
  const id = (e.target as HTMLElement).closest<HTMLElement>('.dev')?.dataset.id;
  if (id) {
    guard(fromDrop(e.dataTransfer).then((items) => sendFilesGuaranteed(id, items)));
    return;
  }
  const items = await fromDrop(e.dataTransfer);
  if (!items.length) return;
  share = { items };
  renderBanner();
  toast('Choisissez un appareil destinataire');
});

// Collage global (Ctrl+V d'une image, d'un fichier ou d'un texte)
document.addEventListener('paste', (e) => {
  const tag = (e.target as HTMLElement)?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  const cd = e.clipboardData;
  if (!cd) return;
  if (cd.files.length) {
    e.preventDefault();
    handleShareArrival(fromFileList(cd.files));
    return;
  }
  const text = cd.getData('text');
  if (text.trim()) {
    e.preventDefault();
    handleShareArrival([], text);
  }
});

// ---------- Démarrage ----------

applyTheme();
$('#me').textContent = `${me.kind === 'phone' ? '📱' : '💻'} ${me.name} ✎`;
connectRoom('local');
getPairs().forEach((p) => connectRoom('pair:' + p.pairId));
renderDevices();
renderTransfers();
renderInbox();
renderHistory();
syncUnreadBadges();

const params = new URLSearchParams(location.search);
const initialHash = location.hash;
const pairParam = params.get('pair') || '';
const dlParam = params.get('dl') || '';
const shareParam = params.has('share');
const action = params.get('action');
if (params.size) history.replaceState({}, '', '/');

if (shareParam) void loadShare();
if (/^\d{6}$/.test(pairParam)) pairModal(pairParam);
if (dlParam) void openShareLink(dlParam, initialHash);
if (action === 'share-link') shareLinkModal();
else if (action === 'send-file') {
  const fav = devices().find((d) => d.fav && (d.online || d.paired));
  if (fav) pickFiles(false, (items) => guard(sendFilesGuaranteed(fav.id, items)));
  else toast('Choisissez un appareil puis envoyez vos fichiers');
} else if (action === 'send-text') {
  const fav = devices().find((d) => d.fav && (d.online || d.paired));
  if (fav) textModal(fav.id);
  else toast('Choisissez un appareil puis envoyez votre texte');
}

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  navigator.serviceWorker
    .register('/sw.js')
    .then(() => {
      if (getSettings().notify) void syncPushSub();
    })
    .catch(() => {});
}
