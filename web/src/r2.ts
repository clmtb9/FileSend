import { zip } from 'fflate';
import { encryptFse1Chunk, FSE1_CHUNK, makeFse1Header } from './crypto';
import type { Item } from './files';

const PART_SIZE = FSE1_CHUNK; // 8 Mio (>= 5 Mio requis par R2 multipart, < 100 Mio limite Worker)

export interface Packaged {
  file: Blob;
  name: string;
  type: string;
}

export interface UploadOptions {
  burn?: boolean;
  encKey?: CryptoKey;
}

export interface R2Meta {
  id: string;
  name: string;
  size: number;
  type: string;
  burn: boolean;
  encrypted: boolean;
}

class HttpError extends Error {
  constructor(public status: number) {
    super(`Erreur HTTP ${status}`);
  }
}

async function withRetry<T>(fn: () => Promise<T>, signal?: AbortSignal, retries = 3): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (e: any) {
      if (signal?.aborted || e?.name === 'AbortError' || e?.message === 'Annulé' || e?.message === 'R2_DISABLED') {
        throw e;
      }
      const status = e instanceof HttpError ? e.status : 0;
      const retryable = e?.message === 'Erreur réseau' || status === 429 || status >= 500;
      if (!retryable || attempt >= retries) throw e;
      const delay = 1000 * 2 ** attempt++;
      await new Promise<void>((res, rej) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          res();
        }, delay);
        const onAbort = () => {
          clearTimeout(timer);
          rej(new Error('Annulé'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
}

export async function preparePackage(items: Item[], signal?: AbortSignal): Promise<Packaged> {
  if (signal?.aborted) throw new Error('Annulé');
  if (items.length === 1 && !items[0].path.includes('/')) {
    const f = items[0].file;
    return { file: f, name: f.name, type: f.type || 'application/octet-stream' };
  }
  const entries: Record<string, Uint8Array> = {};
  for (const item of items) {
    if (signal?.aborted) throw new Error('Annulé');
    entries[item.path] = new Uint8Array(await item.file.arrayBuffer());
  }
  if (signal?.aborted) throw new Error('Annulé');
  const data = await new Promise<Uint8Array>((res, rej) => {
    zip(entries, { level: 0 }, (err, out) => (err ? rej(err) : res(out)));
  });
  const roots = new Set(items.map((i) => i.path.split('/')[0]));
  const name = roots.size === 1 && items.some((i) => i.path.includes('/')) ? `${[...roots][0]}.zip` : 'fichiers.zip';
  return { file: new Blob([data as Uint8Array<ArrayBuffer>], { type: 'application/zip' }), name, type: 'application/zip' };
}

function xhrPut(url: string, body: Blob, type: string, onProg: (loaded: number) => void, signal?: AbortSignal): Promise<string> {
  return new Promise((res, rej) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.setRequestHeader('Content-Type', type);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProg(e.loaded);
    xhr.onload = () => {
      if (xhr.status === 503) rej(new Error('R2_DISABLED'));
      else if (xhr.status >= 200 && xhr.status < 300) res(xhr.responseText);
      else rej(new HttpError(xhr.status));
    };
    xhr.onerror = () => rej(new Error('Erreur réseau'));
    xhr.onabort = () => rej(new Error('Annulé'));
    signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(body);
  });
}

export async function uploadToR2(
  pkg: Packaged,
  onProgress: (done: number, total: number) => void,
  signal?: AbortSignal,
  opts?: UploadOptions,
): Promise<{ id: string; url: string; name: string; size: number; type: string; burn: boolean; encrypted: boolean }> {
  const total = pkg.file.size;
  const burn = !!opts?.burn;
  const encKey = opts?.encKey;
  const encrypted = !!encKey;

  if (total <= PART_SIZE) {
    let body: Blob = pkg.file;
    if (encKey) {
      const { header, noncePrefix } = makeFse1Header(total, PART_SIZE);
      const plain = new Uint8Array(await pkg.file.arrayBuffer());
      const frame = await encryptFse1Chunk(encKey, header, noncePrefix, 0, plain);
      body = new Blob([header, frame], { type: 'application/octet-stream' });
    }
    const qs = new URLSearchParams({ name: pkg.name });
    if (burn) qs.set('burn', '1');
    if (encrypted) qs.set('enc', '1');
    const ratio = body.size ? total / body.size : 1;
    const raw = await withRetry(
      () =>
        xhrPut(
          `/api/r2/put?${qs}`,
          body,
          pkg.type,
          (loaded) => onProgress(Math.min(total, Math.round(loaded * ratio)), total),
          signal,
        ),
      signal,
    );
    const { id, url } = JSON.parse(raw);
    onProgress(total, total);
    return { id, url, name: pkg.name, size: total, type: pkg.type, burn, encrypted };
  }

  const startRes = await fetch('/api/r2/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: pkg.name, type: pkg.type, burn, enc: encrypted }),
    signal,
  });
  if (startRes.status === 503) throw new Error('R2_DISABLED');
  if (!startRes.ok) throw new HttpError(startRes.status);
  const { id, uploadId } = (await startRes.json()) as { id: string; uploadId: string };

  const fse = encKey ? makeFse1Header(total, PART_SIZE) : null;
  const parts: { partNumber: number; etag: string }[] = [];
  let partNum = 1;
  try {
    for (let off = 0; off < total; off += PART_SIZE) {
      if (signal?.aborted) throw new Error('Annulé');
      const idx = partNum - 1;
      const plainSlice = pkg.file.slice(off, off + PART_SIZE);
      let partBlob: Blob = plainSlice;
      if (encKey && fse) {
        const plain = new Uint8Array(await plainSlice.arrayBuffer());
        const frame = await encryptFse1Chunk(encKey, fse.header, fse.noncePrefix, idx, plain);
        partBlob = idx === 0 ? new Blob([fse.header, frame]) : new Blob([frame]);
      }
      const ratio = partBlob.size ? plainSlice.size / partBlob.size : 1;
      const raw = await withRetry(
        () =>
          xhrPut(
            `/api/r2/part?id=${encodeURIComponent(id)}&uploadId=${encodeURIComponent(uploadId)}&part=${partNum}`,
            partBlob,
            'application/octet-stream',
            (loaded) => onProgress(Math.min(total, off + Math.round(loaded * ratio)), total),
            signal,
          ),
        signal,
      );
      parts.push(JSON.parse(raw));
      partNum++;
    }
    const compRes = await withRetry(async () => {
      const r = await fetch('/api/r2/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, uploadId, parts }),
        signal,
      });
      if (!r.ok) throw new HttpError(r.status);
      return r;
    }, signal);
    const { url } = (await compRes.json()) as { url: string };
    onProgress(total, total);
    return { id, url, name: pkg.name, size: total, type: pkg.type, burn, encrypted };
  } catch (e) {
    void fetch('/api/r2/abort', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, uploadId }),
    }).catch(() => {});
    throw e;
  }
}

export async function getR2Meta(id: string): Promise<R2Meta> {
  const res = await fetch(`/api/r2/meta/${encodeURIComponent(id)}`);
  if (!res.ok) throw new Error(res.status === 404 ? 'Fichier expiré ou introuvable' : `Erreur HTTP ${res.status}`);
  return res.json();
}

export async function deleteFromR2(id: string): Promise<void> {
  await fetch(`/api/r2/del/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
}
