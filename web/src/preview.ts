import { unzip } from 'fflate';
import { decryptFse1Stream, decryptFse1ToBlob, importFileKey } from './crypto';
import { copyText, esc, fmtSize } from './util';

export interface PreviewModalHandle {
  el: HTMLElement;
  close(): void;
  onclose?: () => void;
}

export const isImg = (n: string) => /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(n);
export const isPdf = (n: string) => /\.pdf$/i.test(n);
export const isVideo = (n: string) => /\.(mp4|webm|mov|m4v|ogv)$/i.test(n);
export const isAudio = (n: string) => /\.(mp3|wav|ogg|m4a|flac|aac|opus|weba)$/i.test(n);
export const isZip = (n: string) => /\.zip$/i.test(n);
export const isTextFile = (n: string) => /\.(txt|md|json|csv|log|xml|html|css|js|ts|yml|yaml|ini|sh|py)$/i.test(n);
export const canPreview = (n: string) => isImg(n) || isPdf(n) || isVideo(n) || isAudio(n) || isZip(n) || isTextFile(n);
export const canCopy = (n: string) => isImg(n) || isTextFile(n);

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  txt: 'text/plain',
  json: 'application/json',
  zip: 'application/zip',
};

export function guessMime(name: string, fallback = 'application/octet-stream'): string {
  const ext = name.split('.').pop()?.toLowerCase() || '';
  return MIME_BY_EXT[ext] || fallback;
}

async function resolveKey(opts: { ek?: string; key?: CryptoKey }): Promise<CryptoKey | null> {
  if (opts.key) return opts.key;
  if (opts.ek) return importFileKey(opts.ek);
  return null;
}

export async function fetchDecryptedBlob(opts: {
  url: string;
  name: string;
  type?: string;
  ek?: string;
  key?: CryptoKey;
  inline?: boolean;
  onProgress?: (done: number) => void;
}): Promise<Blob> {
  const fetchUrl = opts.inline ? `${opts.url}?inline=1` : opts.url;
  const res = await fetch(fetchUrl);
  if (!res.ok) throw new Error(res.status === 404 ? 'Fichier expiré ou introuvable' : `Erreur HTTP ${res.status}`);
  const cryptoKey = await resolveKey(opts);
  const mime = guessMime(opts.name, opts.type || res.headers.get('content-type') || 'application/octet-stream');
  if (!cryptoKey) return res.blob();
  return decryptFse1ToBlob(res, cryptoKey, mime, opts.onProgress);
}

export function triggerBlobDownload(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export async function downloadItem(opts: {
  url: string;
  name: string;
  type?: string;
  ek?: string;
  key?: CryptoKey;
  onProgress?: (done: number) => void;
}): Promise<void> {
  const cryptoKey = await resolveKey(opts);
  if (!cryptoKey) {
    const a = document.createElement('a');
    a.href = opts.url;
    a.download = opts.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    return;
  }
  const w = window as any;
  if (typeof w.showSaveFilePicker === 'function') {
    const handle = await w.showSaveFilePicker({ suggestedName: opts.name });
    const writable = await handle.createWritable();
    try {
      const res = await fetch(opts.url);
      if (!res.ok) throw new Error(res.status === 404 ? 'Fichier expiré ou introuvable' : `Erreur HTTP ${res.status}`);
      if (!res.body) throw new Error('Réponse vide');
      await decryptFse1Stream(
        res.body,
        cryptoKey,
        async (plain) => {
          await writable.write(plain);
        },
        opts.onProgress,
      );
      await writable.close();
      return;
    } catch (e) {
      await writable.abort().catch(() => {});
      throw e;
    }
  }
  const blob = await fetchDecryptedBlob({ ...opts, inline: false });
  triggerBlobDownload(blob, opts.name);
}

export async function copyItemContent(
  opts: { name: string; url: string; ek?: string; key?: CryptoKey },
  toast: (msg: string) => void,
) {
  try {
    const blob = await fetchDecryptedBlob({ ...opts, inline: true });
    if (isTextFile(opts.name)) {
      const ok = await copyText(await blob.text());
      toast(ok ? 'Contenu copié' : 'Copie impossible');
      return;
    }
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

export async function shareFileNative(
  opts: { name: string; url: string; type?: string; ek?: string; key?: CryptoKey },
  toast: (msg: string) => void,
) {
  try {
    const blob = await fetchDecryptedBlob({ ...opts, inline: true });
    const file = new File([blob], opts.name, { type: guessMime(opts.name, blob.type) });
    if (!navigator.canShare?.({ files: [file] })) {
      toast('Partage natif de ce fichier non supporté');
      return;
    }
    await navigator.share({ files: [file], title: opts.name });
  } catch (e: any) {
    if (e?.name !== 'AbortError') toast(e?.message || 'Partage impossible');
  }
}

export async function shareTextNative(text: string, toast: (msg: string) => void) {
  try {
    const trimmed = text.trim();
    if (/^https?:\/\/\S+$/i.test(trimmed)) {
      await navigator.share({ url: trimmed });
    } else {
      await navigator.share({ text });
    }
  } catch (e: any) {
    if (e?.name !== 'AbortError') toast(e?.message || 'Partage impossible');
  }
}

export async function previewItemModal(
  opts: { name: string; url: string; size: number; type?: string; ek?: string; key?: CryptoKey },
  ui: {
    modal: (html: string) => PreviewModalHandle;
    toast: (msg: string) => void;
    onDownload?: () => void;
  },
): Promise<void> {
  const encrypted = !!(opts.ek || opts.key);
  const m = ui.modal(
    `<h3>${esc(opts.name)}</h3><div id="pv-body"><p class="muted">Chargement de l'aperçu…</p></div>
    <div class="row" style="margin:0;flex-wrap:wrap">
      ${isImg(opts.name) || isTextFile(opts.name) ? '<button class="btn" data-a="copy">Copier</button>' : ''}
      ${'canShare' in navigator ? '<button class="btn alt" data-a="share">Partager</button>' : ''}
      <button class="btn alt" data-a="dl">Télécharger</button>
      <button class="btn alt" data-close>Fermer</button>
    </div>`,
  );
  const bodyEl = m.el.querySelector<HTMLElement>('#pv-body')!;
  const objUrls: string[] = [];
  let closed = false;
  m.onclose = () => {
    closed = true;
    for (const u of objUrls) URL.revokeObjectURL(u);
  };

  m.el.addEventListener('click', (e) => {
    const a = (e.target as HTMLElement).closest<HTMLElement>('[data-a]')?.dataset.a;
    if (a === 'copy') void copyItemContent(opts, ui.toast);
    else if (a === 'share') void shareFileNative(opts, ui.toast);
    else if (a === 'dl') {
      if (ui.onDownload) ui.onDownload();
      else void downloadItem(opts).catch((err) => ui.toast(err?.message || 'Téléchargement impossible'));
    }
  });

  try {
    if (isZip(opts.name)) {
      if (opts.size > 150 * 1024 * 1024) {
        bodyEl.innerHTML = `<p class="muted">Archive trop volumineuse (${fmtSize(opts.size)}) pour l'aperçu en mémoire. Téléchargez-la directement.</p>`;
        return;
      }
      const blob = await fetchDecryptedBlob({ ...opts, inline: true });
      if (closed) return;
      const buf = new Uint8Array(await blob.arrayBuffer());
      const files = await new Promise<Record<string, Uint8Array>>((res, rej) => {
        unzip(buf, (err, out) => (err ? rej(err) : res(out)));
      });
      if (closed) return;
      const entries = Object.entries(files)
        .filter(([p]) => !p.endsWith('/'))
        .sort(([a], [b]) => a.localeCompare(b));
      if (!entries.length) {
        bodyEl.innerHTML = '<p class="muted">Archive vide.</p>';
        return;
      }
      bodyEl.innerHTML = `<div class="zip-list">${entries
        .map(([p, data], idx) => {
          const base = p.split('/').pop() || p;
          const prev = isImg(base) || isTextFile(base);
          return `<div class="item" style="margin-bottom:6px"><div class="grow"><div class="name">${esc(p)}</div><small>${fmtSize(data.byteLength)}</small></div>
            ${prev ? `<button class="btn alt" data-zp="${idx}">Aperçu</button>` : ''}
            <button class="btn" data-zd="${idx}">Télécharger</button></div>`;
        })
        .join('')}</div>`;
      bodyEl.addEventListener('click', async (ev) => {
        const btn = (ev.target as HTMLElement).closest<HTMLElement>('[data-zp],[data-zd]');
        if (!btn) return;
        const idx = Number(btn.dataset.zp ?? btn.dataset.zd);
        const entry = entries[idx];
        if (!entry) return;
        const [entryPath, data] = entry;
        const base = entryPath.split('/').pop() || entryPath;
        const ab = new Uint8Array(new ArrayBuffer(data.byteLength));
        ab.set(data);
        const entryBlob = new Blob([ab], { type: guessMime(base) });
        if (btn.dataset.zd !== undefined) {
          triggerBlobDownload(entryBlob, base);
          return;
        }
        const inner = ui.modal(`<h3>${esc(base)}</h3><div id="zi"></div><button class="btn alt" data-close>Fermer</button>`);
        const zi = inner.el.querySelector<HTMLElement>('#zi')!;
        if (isImg(base)) {
          const u = URL.createObjectURL(entryBlob);
          inner.onclose = () => URL.revokeObjectURL(u);
          zi.innerHTML = `<img src="${u}" alt="${esc(base)}" class="media-preview" />`;
        } else {
          const text = await entryBlob.text();
          zi.innerHTML = `<pre class="txt-preview">${esc(text.slice(0, 200_000))}</pre>`;
        }
      });
      return;
    }

    if (isTextFile(opts.name)) {
      const blob = await fetchDecryptedBlob({ ...opts, inline: true });
      if (closed) return;
      const text = await blob.text();
      bodyEl.innerHTML = `<pre class="txt-preview">${esc(text.slice(0, 200_000))}${text.length > 200_000 ? '\n… (tronqué)' : ''}</pre>`;
      return;
    }

    let mediaUrl: string;
    if (encrypted) {
      const blob = await fetchDecryptedBlob({ ...opts, inline: true });
      if (closed) return;
      mediaUrl = URL.createObjectURL(blob);
      objUrls.push(mediaUrl);
    } else {
      mediaUrl = `${opts.url}?inline=1`;
    }

    if (isPdf(opts.name)) {
      bodyEl.innerHTML = `<iframe src="${esc(mediaUrl)}" style="width:100%;height:70vh;border:0;border-radius:10px;background:#fff"></iframe>`;
    } else if (isVideo(opts.name)) {
      bodyEl.innerHTML = `<video src="${esc(mediaUrl)}" controls playsinline class="media-preview"></video>`;
    } else if (isAudio(opts.name)) {
      bodyEl.innerHTML = `<audio src="${esc(mediaUrl)}" controls style="width:100%"></audio>`;
    } else {
      bodyEl.innerHTML = `<img src="${esc(mediaUrl)}" alt="${esc(opts.name)}" class="media-preview" />`;
    }
  } catch (e: any) {
    if (!closed) bodyEl.innerHTML = `<p class="muted">${esc(e?.message || 'Aperçu impossible')}</p>`;
  }
}
