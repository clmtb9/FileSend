import { b64uDecode, b64uEncode } from './util';

export const FSE1_MAGIC = [0x46, 0x53, 0x45, 0x31] as const;
export const FSE1_HEADER_LEN = 20;
export const FSE1_CHUNK = 8 * 1024 * 1024;

type KVStore = Pick<Storage, 'getItem' | 'setItem'>;

const enc = new TextEncoder();
const dec = new TextDecoder();

export async function getIdentityKeyPair(
  storage: KVStore | undefined = typeof localStorage !== 'undefined' ? localStorage : undefined,
): Promise<{ pub: JsonWebKey; priv: JsonWebKey }> {
  const raw = storage?.getItem('fs.ecdh');
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed?.pub && parsed?.priv) return parsed;
    } catch {}
  }
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pub = await crypto.subtle.exportKey('jwk', kp.publicKey);
  const priv = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const pair = { pub, priv };
  storage?.setItem('fs.ecdh', JSON.stringify(pair));
  return pair;
}

export async function derivePairKey(
  peerPubJwk: JsonWebKey,
  pairId: string,
  storage: KVStore | undefined = typeof localStorage !== 'undefined' ? localStorage : undefined,
): Promise<string> {
  const { priv } = await getIdentityKeyPair(storage);
  const [privKey, peerPub] = await Promise.all([
    crypto.subtle.importKey('jwk', priv, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']),
    crypto.subtle.importKey('jwk', peerPubJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, []),
  ]);
  const sharedBits = await crypto.subtle.deriveBits({ name: 'ECDH', public: peerPub }, privKey, 256);
  const hkdfKey = await crypto.subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveBits']);
  const derived = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: enc.encode(pairId),
      info: enc.encode('filesend-e2ee-v1'),
    },
    hkdfKey,
    256,
  );
  return b64uEncode(new Uint8Array(derived));
}

async function importAesKey(raw: Uint8Array<ArrayBuffer>, usages: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, usages);
}

export async function encryptJson(keyB64: string, obj: unknown): Promise<{ iv: string; ct: string }> {
  const key = await importAesKey(b64uDecode(keyB64), ['encrypt']);
  const iv = new Uint8Array(new ArrayBuffer(12));
  crypto.getRandomValues(iv);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj)));
  return { iv: b64uEncode(iv), ct: b64uEncode(new Uint8Array(ct)) };
}

export async function decryptJson<T = any>(keyB64: string, env: { iv: string; ct: string }): Promise<T> {
  const key = await importAesKey(b64uDecode(keyB64), ['decrypt']);
  const iv = b64uDecode(env.iv);
  const ct = b64uDecode(env.ct);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  return JSON.parse(dec.decode(plain)) as T;
}

export async function generateFileKey(): Promise<{ key: CryptoKey; keyB64: string }> {
  const raw = new Uint8Array(new ArrayBuffer(32));
  crypto.getRandomValues(raw);
  const key = await importAesKey(raw, ['encrypt', 'decrypt']);
  return { key, keyB64: b64uEncode(raw) };
}

export async function importFileKey(keyB64: string): Promise<CryptoKey> {
  return importAesKey(b64uDecode(keyB64), ['encrypt', 'decrypt']);
}

export async function derivePasswordKey(password: string, saltB64?: string): Promise<{ key: CryptoKey; saltB64: string }> {
  const salt = saltB64 ? b64uDecode(saltB64) : crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));
  const baseKey = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 200_000, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  return { key, saltB64: b64uEncode(salt) };
}

export function makeFse1Header(
  totalBytes: number,
  chunkSize = FSE1_CHUNK,
): { header: Uint8Array<ArrayBuffer>; totalChunks: number; noncePrefix: Uint8Array<ArrayBuffer> } {
  const totalChunks = Math.max(1, Math.ceil(totalBytes / chunkSize));
  const header = new Uint8Array(new ArrayBuffer(FSE1_HEADER_LEN));
  header[0] = FSE1_MAGIC[0];
  header[1] = FSE1_MAGIC[1];
  header[2] = FSE1_MAGIC[2];
  header[3] = FSE1_MAGIC[3];
  const dv = new DataView(header.buffer);
  dv.setUint32(4, chunkSize, false);
  dv.setUint32(8, totalChunks, false);
  const noncePrefix = new Uint8Array(new ArrayBuffer(8));
  crypto.getRandomValues(noncePrefix);
  header.set(noncePrefix, 12);
  return { header, totalChunks, noncePrefix };
}

export async function encryptFse1Chunk(
  key: CryptoKey,
  header: Uint8Array<ArrayBuffer>,
  noncePrefix: Uint8Array,
  index: number,
  plain: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const iv = new Uint8Array(new ArrayBuffer(12));
  iv.set(noncePrefix, 0);
  new DataView(iv.buffer).setUint32(8, index, false);

  const aad = new Uint8Array(new ArrayBuffer(FSE1_HEADER_LEN + 4));
  aad.set(header, 0);
  new DataView(aad.buffer).setUint32(FSE1_HEADER_LEN, index, false);

  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, plain));
  const out = new Uint8Array(new ArrayBuffer(4 + ct.byteLength));
  new DataView(out.buffer).setUint32(0, ct.byteLength, false);
  out.set(ct, 4);
  return out;
}

class StreamReader {
  private chunks: Uint8Array[] = [];
  private offset = 0;
  private avail = 0;
  private eof = false;

  constructor(private reader: ReadableStreamDefaultReader<Uint8Array>) {}

  private async pull() {
    if (this.eof) return;
    const { done, value } = await this.reader.read();
    if (done) {
      this.eof = true;
      return;
    }
    if (value && value.byteLength > 0) {
      this.chunks.push(value);
      this.avail += value.byteLength;
    }
  }

  async readExact(n: number): Promise<Uint8Array<ArrayBuffer> | null> {
    while (this.avail < n && !this.eof) await this.pull();
    if (this.avail < n) {
      if (this.avail === 0) return null;
      throw new Error('Flux chiffré tronqué');
    }
    const out = new Uint8Array(new ArrayBuffer(n));
    let written = 0;
    while (written < n) {
      const head = this.chunks[0];
      const take = Math.min(n - written, head.byteLength - this.offset);
      out.set(head.subarray(this.offset, this.offset + take), written);
      written += take;
      this.offset += take;
      this.avail -= take;
      if (this.offset >= head.byteLength) {
        this.chunks.shift();
        this.offset = 0;
      }
    }
    return out;
  }

  async assertEof() {
    while (!this.eof && this.avail === 0) await this.pull();
    if (this.avail > 0) throw new Error('Données supplémentaires après la fin du flux chiffré');
  }
}

export async function decryptFse1Stream(
  body: ReadableStream<Uint8Array>,
  key: CryptoKey,
  onChunk: (plain: Uint8Array<ArrayBuffer>) => Promise<void> | void,
  onProgress?: (done: number) => void,
): Promise<void> {
  const sr = new StreamReader(body.getReader());
  const header = await sr.readExact(FSE1_HEADER_LEN);
  if (!header) throw new Error('Flux chiffré vide');
  if (
    header[0] !== FSE1_MAGIC[0] ||
    header[1] !== FSE1_MAGIC[1] ||
    header[2] !== FSE1_MAGIC[2] ||
    header[3] !== FSE1_MAGIC[3]
  ) {
    throw new Error('Format chiffré invalide');
  }
  const hdv = new DataView(header.buffer);
  const chunkSize = hdv.getUint32(4, false);
  const totalChunks = hdv.getUint32(8, false);
  if (chunkSize === 0 || totalChunks < 1) throw new Error('En-tête chiffré invalide');
  const noncePrefix = header.subarray(12, 20);

  let done = 0;
  for (let index = 0; index < totalChunks; index++) {
    const lenBuf = await sr.readExact(4);
    if (!lenBuf) throw new Error('Flux chiffré tronqué');
    const ctLen = new DataView(lenBuf.buffer).getUint32(0, false);
    if (ctLen < 16 || ctLen > chunkSize + 1024) throw new Error('Taille de bloc chiffré invalide');
    const ct = await sr.readExact(ctLen);
    if (!ct) throw new Error('Flux chiffré tronqué');

    const iv = new Uint8Array(new ArrayBuffer(12));
    iv.set(noncePrefix, 0);
    new DataView(iv.buffer).setUint32(8, index, false);

    const aad = new Uint8Array(new ArrayBuffer(FSE1_HEADER_LEN + 4));
    aad.set(header, 0);
    new DataView(aad.buffer).setUint32(FSE1_HEADER_LEN, index, false);

    const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, ct);
    const plain = new Uint8Array(plainBuf);
    await onChunk(plain);
    done += plain.byteLength;
    onProgress?.(done);
  }
  await sr.assertEof();
}

export async function decryptFse1ToBlob(
  res: Response,
  key: CryptoKey,
  mime = 'application/octet-stream',
  onProgress?: (done: number) => void,
): Promise<Blob> {
  if (!res.body) throw new Error('Réponse vide');
  const parts: Uint8Array<ArrayBuffer>[] = [];
  await decryptFse1Stream(
    res.body,
    key,
    (plain) => {
      parts.push(plain);
    },
    onProgress,
  );
  return new Blob(parts, { type: mime });
}
