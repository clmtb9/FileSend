export const uid = (n = 16): string => {
  const a = crypto.getRandomValues(new Uint8Array(n));
  return btoa(String.fromCharCode(...a)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function fmtSize(b: number): string {
  if (b < 1024) return `${b} o`;
  const u = ['Ko', 'Mo', 'Go', 'To'];
  let i = -1;
  do {
    b /= 1024;
    i++;
  } while (b >= 1024 && i < u.length - 1);
  return `${b.toFixed(b < 10 ? 1 : 0)} ${u[i]}`;
}

export const deviceKind = (): 'phone' | 'pc' =>
  /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) ? 'phone' : 'pc';

export function defaultName(): string {
  const ua = navigator.userAgent;
  const os = /Android/i.test(ua) ? 'Android' : /iPhone|iPad/i.test(ua) ? 'iPhone' : /Windows/i.test(ua) ? 'Windows' : /Mac/i.test(ua) ? 'Mac' : /Linux/i.test(ua) ? 'Linux' : 'Appareil';
  const br = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  return `${os}${br ? ' · ' + br : ''}`;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

export function b64uEncode(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64uDecode(s: string): Uint8Array<ArrayBuffer> {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function extractUrl(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const candidate = /^https?:\/\/\S+$/i.test(trimmed)
    ? trimmed
    : trimmed.match(/https?:\/\/\S+/i)?.[0]?.replace(/[.,;:!?)\]]+$/, '');
  if (!candidate) return null;
  try {
    const u = new URL(candidate);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

export const fmtSpeed = (bps: number): string => `${fmtSize(Math.max(0, Math.round(bps)))}/s`;

export function fmtEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const s = Math.ceil(seconds);
  if (s < 60) return `~${s}s`;
  const m = Math.floor(s / 60);
  const rs = s % 60;
  if (m < 60) return rs ? `~${m}m ${rs}s` : `~${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm ? `~${h}h ${rm}m` : `~${h}h`;
}

export async function compressImageFile(file: File, maxDim = 1920, quality = 0.85): Promise<File> {
  if (!/^image\//i.test(file.type) || /svg|gif/i.test(file.type)) return file;
  try {
    let w = 0;
    let h = 0;
    let drawSource: CanvasImageSource;
    let cleanup: (() => void) | undefined;
    if (typeof createImageBitmap === 'function') {
      const bmp = await createImageBitmap(file);
      w = bmp.width;
      h = bmp.height;
      drawSource = bmp;
      cleanup = () => bmp.close();
    } else {
      const url = URL.createObjectURL(file);
      const img = await new Promise<HTMLImageElement>((res, rej) => {
        const el = new Image();
        el.onload = () => res(el);
        el.onerror = rej;
        el.src = url;
      });
      w = img.naturalWidth;
      h = img.naturalHeight;
      drawSource = img;
      cleanup = () => URL.revokeObjectURL(url);
    }
    try {
      if (!w || !h || (Math.max(w, h) <= maxDim && file.size <= 500_000)) return file;
      const scale = Math.min(1, maxDim / Math.max(w, h));
      const cw = Math.max(1, Math.round(w * scale));
      const ch = Math.max(1, Math.round(h * scale));
      const cv = document.createElement('canvas');
      cv.width = cw;
      cv.height = ch;
      cv.getContext('2d')!.drawImage(drawSource, 0, 0, cw, ch);
      let blob = await new Promise<Blob | null>((res) => cv.toBlob(res, 'image/webp', quality));
      let ext = 'webp';
      if (!blob || blob.type !== 'image/webp') {
        blob = await new Promise<Blob | null>((res) => cv.toBlob(res, 'image/jpeg', quality));
        ext = 'jpg';
      }
      if (!blob || blob.size >= file.size) return file;
      const base = file.name.replace(/\.[^.]+$/, '') || 'photo';
      return new File([blob], `${base}.${ext}`, { type: blob.type, lastModified: file.lastModified });
    } finally {
      cleanup?.();
    }
  } catch {
    return file;
  }
}
