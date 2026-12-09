import './style.css';
import QRCode from 'qrcode';
import { addHistory, addInbox, addPair, clearHistory, clearInbox, getHistory, getInbox, getPairs, getSettings, markInboxDownloaded, me, removeInbox, removePair, setName, setSettings, type InboxItem, type Pair } from './state';
import { deleteFromR2, preparePackage, uploadToR2 } from './r2';
import { RoomConn, type PeerInfo } from './signaling';
import { PeerManager, type Transfer } from './peers';
import { prepareReceiver } from './sink';
import { fromDrop, fromFileList, type Item } from './files';
import { copyText, esc, fmtSize, uid } from './util';

const $ = <T extends HTMLElement>(s: string) => document.querySelector<T>(s)!;

// ---------- Salles / appareils ----------

const rooms = new Map<string, RoomConn>();
let share: { items: Item[]; text?: string } | null = null;

interface Device extends PeerInfo {
  local: boolean;
  paired: boolean;
  online: boolean;
}

function devices(): Device[] {
  const map = new Map<string, Device>();
  for (const [key, room] of rooms) {
    for (const p of room.peers.values()) {
      const d = map.get(p.id) ?? { ...p, local: false, paired: false, online: true };
      if (key === 'local') d.local = true;
      else d.paired = true;
      map.set(p.id, d);
    }
  }
  for (const p of getPairs()) {
    if (!map.has(p.peerId)) map.set(p.peerId, { id: p.peerId, name: p.name, kind: 'pc', local: false, paired: true, online: false });
  }
  return [...map.values()].sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
}

const nameOf = (id: string) => devices().find((d) => d.id === id)?.name ?? 'Appareil';

function sendSignal(to: string, data: unknown, allowOffline = false): boolean {
  for (const [k, r] of rooms) if (k.startsWith('pair:') && r.peers.has(to) && r.send(to, data)) return true;
  for (const [k, r] of rooms) if (!k.startsWith('pair:') && r.peers.has(to) && r.send(to, data)) return true;
  if (allowOffline) {
    const pair = getPairs().find((p) => p.peerId === to);
    if (pair) return !!rooms.get('pair:' + pair.pairId)?.send(to, data);
  }
  return false;
}

function connectRoom(key: string) {
  if (rooms.has(key)) return;
  rooms.set(
    key,
    new RoomConn(key, me, {
      onPeers: renderDevices,
      onSignal: (from, data, fromName) => {
        if (data?.t === 'text' && typeof data.text === 'string') {
          const text = data.text.slice(0, 1_000_000);
          const sender = nameOf(from) !== 'Appareil' ? nameOf(from) : fromName || 'Appareil';
          addHistory({ dir: 'in', peer: sender, kind: 'text', name: 'Texte', size: text.length, text, status: 'ok' });
          renderHistory();
          toast(`Texte reçu de ${sender}`, {
            label: 'Copier',
            fn: () => copyText(text).then((ok) => toast(ok ? 'Copié' : 'Copie impossible')),
          });
          alertReceive('FileSend — Texte reçu', `Message de ${sender}`);
          return;
        }
        if (data?.t === 'r2-file' && typeof data.id === 'string' && typeof data.url === 'string') {
          const name = String(data.name || 'fichier').slice(0, 255);
          const size = Number(data.size) || 0;
          const sender = nameOf(from) !== 'Appareil' ? nameOf(from) : fromName || 'Appareil';
          const s = getSettings();
          addInbox({ id: data.id, name, size, url: data.url, from: sender, at: Date.now(), downloaded: s.autoDownload });
          addHistory({ dir: 'in', peer: sender, kind: 'file', name, size, url: data.url, r2Id: data.id, status: 'ok' });
          renderInbox();
          renderHistory();
          toast(`${sender} vous a envoyé ${name}`);
          alertReceive('FileSend — Fichier reçu', `${sender} vous a envoyé ${name}`);
          if (s.autoDownload) {
            const a = document.createElement('a');
            a.href = data.url;
            a.download = name;
            a.click();
          }
          return;
        }
        mgr.handleSignal(from, data).catch((e) => console.warn('signal', e));
      },
      onStatus: renderStatus,
    }),
  );
}

const mgr = new PeerManager(me.id, {
  sendSignal,
  nameOf,
  onChange: () => {
    renderTransfers();
    renderHistory();
  },
  onText(peerId, text) {
    const sender = nameOf(peerId);
    toast(`Texte reçu de ${sender}`, { label: 'Copier', fn: () => copyText(text).then((ok) => toast(ok ? 'Copié' : 'Copie impossible')) });
    alertReceive('FileSend — Texte reçu', `Message de ${sender}`);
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

const dirIcon = (dir: 'in' | 'out') =>
  `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex:none;color:${dir === 'in' ? 'var(--ok)' : 'var(--accent)'}" aria-hidden="true"><path d="M16 16h2a4 4 0 0 0 .8-7.9A5.5 5.5 0 0 0 8.2 6.8 4 4 0 0 0 6 14.5h2"/>${
    dir === 'out'
      ? '<path d="M12 20v-9m-3.5 3.5L12 11l3.5 3.5"/>'
      : '<path d="M12 11v9m-3.5-3.5L12 20l3.5-3.5"/>'
  }</svg>`;

function renderStatus() {
  $('#status').classList.toggle('on', !!rooms.get('local')?.open);
  $('#status').title = rooms.get('local')?.open ? 'Connecté au serveur' : 'Serveur injoignable';
}

function renderDevices() {
  renderStatus();
  const list = devices();
  $('#devices').innerHTML = list.length
    ? list
        .map(
          (d) => `<button class="dev ${d.online ? '' : 'off'}" data-act="device" data-id="${esc(d.id)}">
            <span class="ico">${d.kind === 'phone' ? '📱' : '💻'}</span><b>${esc(d.name)}</b>
            <small>${d.online ? [d.local ? 'Même réseau' : '', d.paired ? 'Couplé' : ''].filter(Boolean).join(' · ') : 'Couplé · hors ligne'}</small>
          </button>`,
        )
        .join('')
    : `<div class="empty">Aucun appareil détecté.<br/>Ouvrez FileSend sur un autre appareil du même Wi-Fi, ou couplez-le avec le bouton ci-dessus (fonctionne aussi via Internet).</div>`;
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
      const btns =
        t.dir === 'in' && t.status === 'pending'
          ? `<button class="btn" data-act="accept" data-id="${t.id}">Accepter</button><button class="btn alt" data-act="reject" data-id="${t.id}">Refuser</button>`
          : live
            ? `<button class="btn danger" data-act="cancel" data-id="${t.id}">Stopper</button>`
            : `<button class="link" data-act="dismiss" data-id="${t.id}">✕</button>`;
      return `<div class="item">${dirIcon(t.dir)}<div class="grow">
        <div class="name">${esc(label(t))}</div>
        <small>${t.dir === 'in' ? 'de' : 'vers'} ${esc(t.peerName)} · ${STATUS[t.status]}${t.error ? ' — ' + esc(t.error) : ''}${t.status === 'active' ? ` · ${pct}%` : ''}</small>
        ${t.status === 'active' ? `<progress max="100" value="${pct}"></progress>` : ''}
      </div>${btns}</div>`;
    })
    .join('');
}

const isImg = (n: string) => /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(n);
const isPdf = (n: string) => /\.pdf$/i.test(n);
const isTextFile = (n: string) => /\.(txt|md|json|csv|log|xml|html|css|js|ts)$/i.test(n);

function fmtExpiry(at: number) {
  const rem = at + 24 * 3600_000 - Date.now();
  if (rem <= 0) return 'expiré';
  if (rem < 3600_000) return `expire dans ${Math.ceil(rem / 60_000)} min`;
  return `expire dans ${Math.ceil(rem / 3600_000)} h`;
}

function renderInbox() {
  const list = getInbox();
  $('#inbox-sec').hidden = !list.length;
  $('#inbox').innerHTML = list
    .map((i) => {
      const prev = isImg(i.name) || isPdf(i.name);
      const copy = isImg(i.name) || isTextFile(i.name);
      return `<div class="item">${dirIcon('in')}<div class="grow">
        <div class="name">${esc(i.name)}</div>
        <small>de ${esc(i.from)} · ${fmtSize(i.size)} · ${fmtExpiry(i.at)}</small>
      </div>
      ${prev ? `<button class="btn alt" data-act="preview-inbox" data-id="${esc(i.id)}">Aperçu</button>` : ''}
      ${copy ? `<button class="btn alt" data-act="copy-inbox" data-id="${esc(i.id)}">Copier</button>` : ''}
      <a class="btn" data-act="dl-inbox" data-id="${esc(i.id)}" href="${esc(i.url)}" download="${esc(i.name)}">${i.downloaded ? 'Retélécharger' : 'Télécharger'}</a>
      <button class="btn alt" data-act="del-inbox" data-id="${esc(i.id)}">Supprimer</button></div>`;
    })
    .join('');
}

function previewInbox(item: InboxItem) {
  const src = `${item.url}?inline=1`;
  const body = isPdf(item.name)
    ? `<iframe src="${esc(src)}" style="width:100%;height:70vh;border:0;border-radius:10px;background:#fff"></iframe>`
    : `<img src="${esc(src)}" alt="${esc(item.name)}" style="max-width:100%;max-height:70vh;object-fit:contain;border-radius:10px" />`;
  const m = modal(`<h3>${esc(item.name)}</h3>${body}
    ${isImg(item.name) ? `<button class="btn" data-a="copy">Copier l'image</button>` : ''}
    <a class="btn alt" href="${esc(item.url)}" download="${esc(item.name)}">Télécharger</a>
    <button class="btn alt" data-close>Fermer</button>`);
  m.el.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).dataset.a === 'copy') void copyInboxFile(item);
  });
}

async function copyInboxFile(item: InboxItem) {
  try {
    const res = await fetch(`${item.url}?inline=1`);
    if (!res.ok) throw new Error('Fichier expiré ou introuvable');
    if (isTextFile(item.name)) {
      const ok = await copyText(await res.text());
      return toast(ok ? 'Contenu copié' : 'Copie impossible');
    }
    const blob = await res.blob();
    let png = blob;
    if (blob.type !== 'image/png') {
      const url = URL.createObjectURL(blob);
      try {
        const img = await new Promise<HTMLImageElement>((r, j) => {
          const el = new Image();
          el.onload = () => r(el);
          el.onerror = j;
          el.src = url;
        });
        const cv = document.createElement('canvas');
        cv.width = img.naturalWidth;
        cv.height = img.naturalHeight;
        cv.getContext('2d')!.drawImage(img, 0, 0);
        png = await new Promise<Blob>((r, j) => cv.toBlob((b) => (b ? r(b) : j(new Error('Conversion impossible'))), 'image/png'));
      } finally {
        URL.revokeObjectURL(url);
      }
    }
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
    toast('Image copiée');
  } catch (e: any) {
    toast(e?.message || 'Copie impossible dans ce navigateur');
  }
}

function renderHistory() {
  const h = getHistory();
  $('#history').innerHTML = h.length
    ? h
        .slice(0, 30)
        .map(
          (i) => `<div class="item">${dirIcon(i.dir)}<div class="grow">
            ${i.text ? `<div class="txt">${esc(i.text)}</div>` : `<div class="name">${esc(i.name)}</div>`}
            <small>${i.dir === 'in' ? 'de' : 'vers'} ${esc(i.peer)} · ${i.kind === 'file' ? fmtSize(i.size) + ' · ' : ''}${new Date(i.at).toLocaleString('fr-FR')}${i.status === 'fail' ? ' · échec' : i.status === 'cancel' ? ' · annulé' : ''}</small>
          </div>${i.text ? `<button class="btn alt" data-act="copy-hist" data-id="${i.id}">Copier</button>` : i.url ? `<a class="btn alt" href="${esc(i.url)}" download="${esc(i.name)}">Retélécharger</a>` : ''}</div>`,
        )
        .join('')
    : '<p class="muted">Rien pour le moment.</p>';
}

function renderBanner() {
  const n = share ? share.items.length + (share.text ? 1 : 0) : 0;
  $('#banner').innerHTML = share
    ? `<div class="banner"><span style="display:flex;align-items:center;gap:8px">${dirIcon('out')} ${n} élément(s) à envoyer — choisissez un appareil</span><button class="btn alt" data-act="cancel-share">Annuler</button></div>`
    : '';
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

function toast(msg: string, action?: { label: string; fn: () => void }) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = `<span>${esc(msg)}</span>`;
  if (action) {
    const b = document.createElement('button');
    b.className = 'btn';
    b.textContent = action.label;
    b.onclick = () => {
      action.fn();
      el.remove();
    };
    el.appendChild(b);
  }
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), action ? 9000 : 4000);
}

interface Modal {
  el: HTMLElement;
  close(): void;
  onclose?: () => void;
}

function modal(html: string): Modal {
  const el = document.createElement('div');
  el.className = 'modal';
  el.innerHTML = `<div class="sheet">${html}</div>`;
  const m: Modal = {
    el,
    close() {
      m.onclose?.();
      m.onclose = undefined;
      el.remove();
    },
  };
  el.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    if (t === el || t.closest('[data-close]')) m.close();
  });
  document.body.appendChild(el);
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
    cb(fromFileList(inp.files));
    cleanup();
  };
  inp.oncancel = cleanup;
  document.body.appendChild(inp);
  inp.click();
}

// ---------- Envoi ----------

const r2Aborts = new Map<string, AbortController>();

async function sendFilesGuaranteed(peerId: string, items: Item[]) {
  if (!items.length) return;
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
  };
  const ac = new AbortController();
  r2Aborts.set(t.id, ac);
  mgr.transfers.unshift(t);
  renderTransfers();
  try {
    const pkg = await preparePackage(items, ac.signal);
    t.total = pkg.file.size;
    t.files = [{ id: t.id, name: pkg.name, size: pkg.file.size, path: pkg.name }];
    let last = 0;
    const up = await uploadToR2(
      pkg,
      (done) => {
        t.done = done;
        const now = performance.now();
        if (now - last > 80 || done >= t.total) {
          last = now;
          renderTransfers();
        }
      },
      ac.signal,
    );
    if (!sendSignal(peerId, { t: 'r2-file', id: up.id, name: up.name, size: up.size, url: up.url }, true)) {
      throw new Error('Appareil destinataire hors ligne');
    }
    t.status = 'done';
    t.done = t.total;
    addHistory({ dir: 'out', peer: t.peerName, kind: 'file', name: up.name, size: up.size, url: up.url, r2Id: up.id, status: 'ok' });
    toast('Fichier envoyé');
  } catch (e: any) {
    if (e?.message === 'R2_DISABLED') {
      mgr.transfers = mgr.transfers.filter((x) => x.id !== t.id);
      r2Aborts.delete(t.id);
      renderTransfers();
      return mgr.sendFiles(peerId, items);
    }
    t.status = ac.signal.aborted ? 'cancelled' : 'failed';
    if (t.status === 'failed') t.error = e?.message || String(e);
    addHistory({ dir: 'out', peer: t.peerName, kind: 'file', name: t.files[0]?.name || 'Fichier', size: t.total, status: t.status === 'cancelled' ? 'cancel' : 'fail' });
    if (t.error) toast(t.error);
  } finally {
    r2Aborts.delete(t.id);
    renderTransfers();
    renderHistory();
  }
}

const WS_TEXT_MAX = 120_000;

async function sendTextGuaranteed(peerId: string, text: string, kind: 'text' | 'clipboard' = 'text'): Promise<'sent' | 'queued'> {
  const payload = { t: 'text', text, kind };
  const encodedLen = JSON.stringify({ to: peerId, data: payload }).length;
  const online = [...rooms.values()].some((r) => r.peers.has(peerId));
  if (encodedLen > WS_TEXT_MAX) {
    if (!online) throw new Error('Texte trop volumineux pour un envoi hors ligne (max ~100 Ko)');
    await mgr.sendText(peerId, text, kind);
    return 'sent';
  }
  if (!sendSignal(peerId, payload, true)) {
    throw new Error([...rooms.values()].some((r) => r.open) ? 'Appareil destinataire hors ligne' : 'Serveur injoignable');
  }
  addHistory({ dir: 'out', peer: nameOf(peerId), kind: 'text', name: 'Texte', size: text.length, text, status: 'ok' });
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

function deviceSheet(id: string) {
  const d = devices().find((x) => x.id === id);
  if (!d) return;
  const m = modal(`<h3>${esc(d.name)}</h3>
    ${
      d.online
        ? `<button class="btn" data-a="files">📄 Envoyer des fichiers</button>
           <button class="btn" data-a="folder">📁 Envoyer un dossier</button>
           <button class="btn" data-a="text">✍️ Envoyer du texte / un lien</button>
           <button class="btn" data-a="clip">📋 Envoyer mon presse-papier</button>`
        : d.paired
          ? `<p class="muted">Appareil hors ligne : fichiers et textes seront livrés automatiquement dès sa prochaine connexion.</p>
             <button class="btn" data-a="files">📄 Envoyer des fichiers</button>
             <button class="btn" data-a="folder">📁 Envoyer un dossier</button>
             <button class="btn" data-a="text">✍️ Envoyer du texte / un lien</button>
             <button class="btn" data-a="clip">📋 Envoyer mon presse-papier</button>`
          : '<p class="muted">Appareil hors ligne : ouvrez FileSend dessus pour l\'atteindre.</p>'
    }
    ${d.paired ? '<button class="btn danger" data-a="forget">Oublier cet appareil</button>' : ''}
    <button class="btn alt" data-close>Fermer</button>`);
  m.el.addEventListener('click', (e) => {
    const a = (e.target as HTMLElement).closest<HTMLElement>('[data-a]')?.dataset.a;
    if (!a) return;
    if (a === 'files' || a === 'folder') {
      pickFiles(a === 'folder', (items) => guard(sendFilesGuaranteed(id, items)));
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
    } else if (a === 'forget') {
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
  const m = modal(`<h3>Envoyer du texte</h3><textarea placeholder="Texte ou lien…"></textarea>
    <p id="tmsg" class="muted"></p>
    <button class="btn alt" data-a="paste">Coller depuis le presse-papier</button>
    <button class="btn" data-a="send">Envoyer</button><button class="btn alt" data-close>Annuler</button>`);
  const ta = m.el.querySelector('textarea')!;
  const tmsg = m.el.querySelector<HTMLElement>('#tmsg')!;
  ta.focus();
  m.el.addEventListener('click', async (e) => {
    const a = (e.target as HTMLElement).dataset.a;
    if (a === 'paste') ta.value = await navigator.clipboard.readText().catch(() => (toast('Collage impossible'), ''));
    if (a === 'send' && ta.value.trim()) {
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
      }
    }
  });
}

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
    <label class="opt"><span>Accepter automatiquement les transferts P2P</span><input type="checkbox" id="sauto" ${s.autoAccept ? 'checked' : ''} /></label>
    <label class="opt"><span>Télécharger automatiquement les fichiers reçus</span><input type="checkbox" id="sdl" ${s.autoDownload ? 'checked' : ''} /></label>
    <label class="opt"><span>Vibrer à la réception (mobile)</span><input type="checkbox" id="svib" ${s.vibrate ? 'checked' : ''} /></label>
    <label class="opt"><span>Son discret à la réception</span><input type="checkbox" id="ssnd" ${s.sound ? 'checked' : ''} /></label>
    <label class="opt"><span>Notifications système (en arrière-plan)</span><input type="checkbox" id="snote" ${s.notify ? 'checked' : ''} /></label>
    <button class="btn" data-a="save">Enregistrer</button>
    <button class="btn alt" data-close>Fermer</button>`);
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
      autoAccept: m.el.querySelector<HTMLInputElement>('#sauto')!.checked,
      autoDownload: m.el.querySelector<HTMLInputElement>('#sdl')!.checked,
      vibrate: m.el.querySelector<HTMLInputElement>('#svib')!.checked,
      sound: m.el.querySelector<HTMLInputElement>('#ssnd')!.checked,
      notify,
    });
    applyTheme();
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
        req.onclick = (e) => {
          const r = (e.target as HTMLElement).dataset.r;
          if (r === 'y') {
            const pair = { pairId: uid(18), peerId: from, name };
            c.send(from, { t: 'pair-ok', pairId: pair.pairId, name: me.name });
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
    body.innerHTML = `<input id="code" inputmode="numeric" maxlength="7" placeholder="123 456" value="${esc(code)}" /><p id="pmsg" class="muted"></p><button class="btn" id="go">Se coupler</button>`;
    const input = body.querySelector<HTMLInputElement>('#code')!;
    const msg = body.querySelector<HTMLElement>('#pmsg')!;
    const go = () => {
      const v = input.value.replace(/\D/g, '');
      if (v.length !== 6) return void (msg.textContent = 'Le code comporte 6 chiffres.');
      join(v, msg);
    };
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
      onPeers() {
        if (hostId) return;
        const h = [...c.peers.values()][0];
        if (!c.open || !h) return fail('Code invalide, expiré ou déjà utilisé.');
        hostId = h.id;
        c.send(hostId, { t: 'pair-req' });
        msg.textContent = `En attente de confirmation sur « ${h.name} »…`;
      },
      onSignal(from, data) {
        if (from !== hostId) return;
        if (data?.t === 'pair-ok' && typeof data.pairId === 'string' && /^[\w-]{16,64}$/.test(data.pairId)) {
          const pair = { pairId: data.pairId, peerId: from, name: String(data.name || 'Appareil').slice(0, 40) };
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
    if (items.length || text) share = { items, text };
  } catch (e) {
    console.warn('share', e);
  }
  renderBanner();
}

// ---------- Événements ----------

document.addEventListener('click', async (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
  if (!el) return;
  const id = el.dataset.id || '';
  const t = mgr.transfers.find((x) => x.id === id);
  switch (el.dataset.act) {
    case 'device': {
      const dev = devices().find((d) => d.id === id);
      return share && dev && (dev.online || dev.paired) ? sendShare(id) : deviceSheet(id);
    }
    case 'pair':
      return pairModal();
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
    case 'dl-inbox':
      markInboxDownloaded(id);
      setTimeout(renderInbox, 200);
      return;
    case 'preview-inbox': {
      const item = getInbox().find((x) => x.id === id);
      if (item) previewInbox(item);
      return;
    }
    case 'copy-inbox': {
      const item = getInbox().find((x) => x.id === id);
      if (item) void copyInboxFile(item);
      return;
    }
    case 'clear-inbox':
      for (const item of getInbox()) void deleteFromR2(item.id);
      clearInbox();
      renderInbox();
      renderHistory();
      return;
    case 'del-inbox':
      removeInbox(id);
      renderInbox();
      renderHistory();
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
      return renderHistory();
    case 'copy-hist': {
      const item = getHistory().find((h) => h.id === id);
      if (item?.text) toast((await copyText(item.text)) ? 'Copié' : 'Copie impossible');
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
    share = { items: fromFileList(cd.files) };
    renderBanner();
    toast('Choisissez un appareil destinataire');
    return;
  }
  const text = cd.getData('text');
  if (text.trim()) {
    e.preventDefault();
    share = { items: [], text };
    renderBanner();
    toast('Choisissez un appareil destinataire');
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

const params = new URLSearchParams(location.search);
if (params.has('share')) loadShare();
if (/^\d{6}$/.test(params.get('pair') || '')) pairModal(params.get('pair')!);
if (params.size) history.replaceState({}, '', '/');

if (import.meta.env.PROD && 'serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
