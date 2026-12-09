export interface PushSub {
  endpoint: string;
  keys?: { p256dh?: string; auth?: string };
}

export interface VapidKeys {
  publicKey: string;
  privateJwk: JsonWebKey;
}

const enc = new TextEncoder();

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

export function vapidFromRawEnv(publicKeyB64: string, privateKeyB64: string): VapidKeys | null {
  try {
    const pub = b64uDecode(publicKeyB64.trim());
    const priv = b64uDecode(privateKeyB64.trim());
    if (pub.length !== 65 || pub[0] !== 0x04 || priv.length !== 32) return null;
    const x = b64uEncode(pub.subarray(1, 33));
    const y = b64uEncode(pub.subarray(33, 65));
    const d = b64uEncode(priv);
    return {
      publicKey: publicKeyB64.trim(),
      privateJwk: { kty: 'EC', crv: 'P-256', x, y, d, ext: true },
    };
  } catch {
    return null;
  }
}

export async function generateVapidKeys(): Promise<VapidKeys> {
  const kp = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const rawPub = new Uint8Array((await crypto.subtle.exportKey('raw', kp.publicKey)) as ArrayBuffer);
  const privateJwk = (await crypto.subtle.exportKey('jwk', kp.privateKey)) as JsonWebKey;
  return { publicKey: b64uEncode(rawPub), privateJwk };
}

export async function signVapidJwt(
  privateJwk: JsonWebKey,
  audience: string,
  subject: string,
  ttlSec = 12 * 3600,
): Promise<string> {
  const sub = /^https:\/\/|^mailto:/i.test(subject) ? subject : 'mailto:filesend@localhost';
  const hdr = b64uEncode(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const pay = b64uEncode(
    enc.encode(JSON.stringify({ aud: audience, exp: Math.floor(Date.now() / 1000) + ttlSec, sub })),
  );
  const input = `${hdr}.${pay}`;
  const key = await crypto.subtle.importKey('jwk', privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(input));
  return `${input}.${b64uEncode(new Uint8Array(sig))}`;
}

export async function sendWebPush(sub: PushSub, keys: VapidKeys, subject: string): Promise<'ok' | 'gone' | 'error'> {
  try {
    if (!sub?.endpoint || !/^https:\/\//i.test(sub.endpoint)) return 'error';
    const aud = new URL(sub.endpoint).origin;
    const jwt = await signVapidJwt(keys.privateJwk, aud, subject);
    const res = await fetch(sub.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `vapid t=${jwt}, k=${keys.publicKey}`,
        TTL: '86400',
        Urgency: 'high',
        'Content-Length': '0',
      },
    });
    if (res.status === 404 || res.status === 410) return 'gone';
    return res.ok ? 'ok' : 'error';
  } catch {
    return 'error';
  }
}
