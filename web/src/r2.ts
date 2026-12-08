import { zip } from 'fflate';
import type { Item } from './files';

const PART_SIZE = 8 * 1024 * 1024; // 8 Mio (>= 5 Mio requis par R2 multipart, < 100 Mio limite Worker)

export interface Packaged {
  file: Blob;
  name: string;
  type: string;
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
      else rej(new Error(`Erreur HTTP ${xhr.status}`));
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
): Promise<{ id: string; url: string; name: string; size: number }> {
  const total = pkg.file.size;
  if (total <= PART_SIZE) {
    const raw = await xhrPut(
      `/api/r2/put?name=${encodeURIComponent(pkg.name)}`,
      pkg.file,
      pkg.type,
      (loaded) => onProgress(loaded, total),
      signal,
    );
    const { id, url } = JSON.parse(raw);
    onProgress(total, total);
    return { id, url, name: pkg.name, size: total };
  }

  const startRes = await fetch('/api/r2/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: pkg.name, type: pkg.type }),
    signal,
  });
  if (startRes.status === 503) throw new Error('R2_DISABLED');
  if (!startRes.ok) throw new Error(`Erreur HTTP ${startRes.status}`);
  const { id, uploadId } = (await startRes.json()) as { id: string; uploadId: string };

  const parts: { partNumber: number; etag: string }[] = [];
  let partNum = 1;
  try {
    for (let off = 0; off < total; off += PART_SIZE) {
      if (signal?.aborted) throw new Error('Annulé');
      const slice = pkg.file.slice(off, off + PART_SIZE);
      const raw = await xhrPut(
        `/api/r2/part?id=${encodeURIComponent(id)}&uploadId=${encodeURIComponent(uploadId)}&part=${partNum}`,
        slice,
        'application/octet-stream',
        (loaded) => onProgress(Math.min(total, off + loaded), total),
        signal,
      );
      parts.push(JSON.parse(raw));
      partNum++;
    }
    const compRes = await fetch('/api/r2/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, uploadId, parts }),
      signal,
    });
    if (!compRes.ok) throw new Error(`Erreur HTTP ${compRes.status}`);
    const { url } = (await compRes.json()) as { url: string };
    onProgress(total, total);
    return { id, url, name: pkg.name, size: total };
  } catch (e) {
    void fetch('/api/r2/abort', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, uploadId }),
    }).catch(() => {});
    throw e;
  }
}

export async function deleteFromR2(id: string): Promise<void> {
  await fetch(`/api/r2/del/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
}
