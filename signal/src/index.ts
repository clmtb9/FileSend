import { Room, roomKey, roomMax, sanitizePeer } from '../../shared/room';
import { generateVapidKeys, sendWebPush, vapidFromRawEnv, type PushSub, type VapidKeys } from './push';

interface Env {
  ROOM: DurableObjectNamespace;
  ASSETS: Fetcher;
  BUCKET?: R2Bucket;
  TURN_KEY_ID?: string;
  TURN_API_TOKEN?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
}

const VALID_ID = /^[A-Za-z0-9_-]{16,40}$/;
let cachedVapid: VapidKeys | null = null;

function randId() {
  const b = new Uint8Array(18);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

async function handleR2(req: Request, bucket: R2Bucket | undefined, url: URL, ctx: ExecutionContext): Promise<Response> {
  if (!bucket) return new Response('R2 non configuré', { status: 503 });
  const p = url.pathname;

  if (req.method === 'PUT' && p === '/api/r2/put') {
    const id = randId();
    const name = (url.searchParams.get('name') || 'fichier').slice(0, 255);
    const type = req.headers.get('content-type') || 'application/octet-stream';
    const customMetadata: Record<string, string> = { name };
    if (url.searchParams.get('burn') === '1') customMetadata.burn = '1';
    if (url.searchParams.get('enc') === '1') customMetadata.enc = '1';
    await bucket.put('files/' + id, req.body, { httpMetadata: { contentType: type }, customMetadata });
    return Response.json({ id, url: '/api/r2/get/' + id });
  }

  if (req.method === 'POST' && p === '/api/r2/start') {
    const body: any = await req.json().catch(() => ({}));
    const id = randId();
    const name = String(body.name || 'fichier').slice(0, 255);
    const type = String(body.type || 'application/octet-stream');
    const customMetadata: Record<string, string> = { name };
    if (body.burn) customMetadata.burn = '1';
    if (body.enc) customMetadata.enc = '1';
    const up = await bucket.createMultipartUpload('files/' + id, {
      httpMetadata: { contentType: type },
      customMetadata,
    });
    return Response.json({ id, uploadId: up.uploadId });
  }

  if (req.method === 'PUT' && p === '/api/r2/part') {
    const id = url.searchParams.get('id') || '';
    const uploadId = url.searchParams.get('uploadId') || '';
    const part = Number(url.searchParams.get('part'));
    if (!VALID_ID.test(id) || !uploadId || !Number.isInteger(part) || part < 1 || !req.body) {
      return new Response('Bad request', { status: 400 });
    }
    const up = bucket.resumeMultipartUpload('files/' + id, uploadId);
    const res = await up.uploadPart(part, req.body);
    return Response.json({ partNumber: part, etag: res.etag });
  }

  if (req.method === 'POST' && p === '/api/r2/complete') {
    const body: any = await req.json().catch(() => ({}));
    if (!VALID_ID.test(body.id || '') || !body.uploadId || !Array.isArray(body.parts)) {
      return new Response('Bad request', { status: 400 });
    }
    const up = bucket.resumeMultipartUpload('files/' + body.id, body.uploadId);
    await up.complete(body.parts);
    return Response.json({ ok: true, url: '/api/r2/get/' + body.id });
  }

  if (req.method === 'POST' && p === '/api/r2/abort') {
    const body: any = await req.json().catch(() => ({}));
    if (VALID_ID.test(body.id || '') && body.uploadId) {
      await bucket.resumeMultipartUpload('files/' + body.id, body.uploadId).abort().catch(() => {});
    }
    return Response.json({ ok: true });
  }

  if (req.method === 'GET' && p.startsWith('/api/r2/meta/')) {
    const id = p.slice('/api/r2/meta/'.length);
    if (!VALID_ID.test(id)) return new Response('Bad request', { status: 400 });
    const obj = await bucket.head('files/' + id);
    if (!obj) return new Response('Fichier expiré ou introuvable', { status: 404 });
    return Response.json({
      id,
      name: obj.customMetadata?.name || 'fichier',
      size: obj.size,
      type: obj.httpMetadata?.contentType || 'application/octet-stream',
      burn: obj.customMetadata?.burn === '1',
      encrypted: obj.customMetadata?.enc === '1',
    });
  }

  if (req.method === 'GET' && p.startsWith('/api/r2/get/')) {
    const id = p.slice('/api/r2/get/'.length);
    if (!VALID_ID.test(id)) return new Response('Bad request', { status: 400 });
    const hasRange = req.headers.has('range');
    const obj = await bucket.get('files/' + id, hasRange ? { range: req.headers } : undefined);
    if (!obj) return new Response('Fichier expiré ou introuvable', { status: 404 });
    const headers = new Headers();
    obj.writeHttpMetadata(headers);
    if (!headers.has('content-type')) headers.set('content-type', 'application/octet-stream');
    const name = obj.customMetadata?.name || 'fichier';
    const disp = url.searchParams.get('inline') === '1' ? 'inline' : 'attachment';
    headers.set('content-disposition', `${disp}; filename*=UTF-8''${encodeURIComponent(name)}`);
    headers.set('accept-ranges', 'bytes');
    headers.set('etag', obj.httpEtag);
    if (hasRange && obj.range && 'offset' in obj.range && 'length' in obj.range) {
      const off = obj.range.offset ?? 0;
      const len = obj.range.length ?? 0;
      headers.set('content-range', `bytes ${off}-${off + len - 1}/${obj.size}`);
      headers.set('content-length', String(len));
      return new Response(obj.body, { status: 206, headers });
    }
    headers.set('content-length', String(obj.size));
    if (obj.customMetadata?.burn === '1' && disp !== 'inline' && obj.body) {
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      ctx.waitUntil(
        obj.body
          .pipeTo(writable)
          .then(() => bucket.delete('files/' + id))
          .catch(() => {}),
      );
      return new Response(readable, { status: 200, headers });
    }
    return new Response(obj.body, { status: 200, headers });
  }

  if (req.method === 'DELETE' && p.startsWith('/api/r2/del/')) {
    const id = p.slice('/api/r2/del/'.length);
    if (!VALID_ID.test(id)) return new Response('Bad request', { status: 400 });
    await bucket.delete('files/' + id);
    return Response.json({ ok: true });
  }

  return new Response('Not found', { status: 404 });
}

const STUN = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];

async function getTurnServers(env: Env) {
  if (!env.TURN_KEY_ID || !env.TURN_API_TOKEN) return STUN;
  try {
    const res = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.TURN_API_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttl: 3600 }),
      },
    );
    if (!res.ok) return STUN;
    const data: any = await res.json();
    const raw = Array.isArray(data?.iceServers) ? data.iceServers : data?.iceServers ? [data.iceServers] : [];
    const list = raw
      .map((s: any) => ({
        ...s,
        urls: (Array.isArray(s.urls) ? s.urls : [s.urls]).filter((u: unknown) => typeof u === 'string' && !/:53(\?|$)/.test(u)),
      }))
      .filter((s: any) => s.urls.length > 0);
    return list.length ? list : STUN;
  } catch {
    return STUN;
  }
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === '/turn') {
      return Response.json({ iceServers: await getTurnServers(env) }, { headers: { 'cache-control': 'no-store' } });
    }
    if (url.pathname === '/api/push/vapid') {
      if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) {
        return Response.json({ publicKey: env.VAPID_PUBLIC_KEY }, { headers: { 'cache-control': 'no-store' } });
      }
      const res = await env.ROOM.get(env.ROOM.idFromName('sys:vapid')).fetch('https://internal/vapid');
      return new Response(res.body, {
        status: res.status,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      });
    }
    if (url.pathname.startsWith('/api/r2/')) {
      return handleR2(req, env.BUCKET, url, ctx);
    }
    if (url.pathname !== '/ws') return env.ASSETS.fetch(req);
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('Expected websocket', { status: 426 });

    const key = roomKey(url.searchParams.get('room'), req.headers.get('CF-Connecting-IP') || 'unknown');
    if (!key || !sanitizePeer(url.searchParams)) return new Response('Bad request', { status: 400 });

    const headers = new Headers(req.headers);
    headers.set('X-Room-Key', key);
    return env.ROOM.get(env.ROOM.idFromName(key)).fetch(new Request(req, { headers }));
  },
};

interface QueuedMsg {
  from: string;
  fromName: string;
  data: unknown;
  at: number;
}

export class RoomDO {
  private room?: Room;
  private storeQ: Promise<void> = Promise.resolve();
  private origin = '';

  constructor(
    private state: DurableObjectState,
    private env: Env,
  ) {}

  private async notifyPush(to: string, origin: string) {
    try {
      const sub = await this.state.storage.get<PushSub>('push:' + to);
      if (!sub?.endpoint) return;
      if (!cachedVapid) {
        if (this.env.VAPID_PUBLIC_KEY && this.env.VAPID_PRIVATE_KEY) {
          cachedVapid = vapidFromRawEnv(this.env.VAPID_PUBLIC_KEY, this.env.VAPID_PRIVATE_KEY);
        }
        if (!cachedVapid) {
          const res = await this.env.ROOM.get(this.env.ROOM.idFromName('sys:vapid')).fetch('https://internal/vapid-keys');
          if (res.ok) cachedVapid = (await res.json()) as VapidKeys;
        }
      }
      if (!cachedVapid) return;
      const result = await sendWebPush(sub, cachedVapid, this.env.VAPID_SUBJECT || origin);
      if (result === 'gone') await this.state.storage.delete('push:' + to);
    } catch {}
  }

  private enqueue(key: string, to: string, msg: QueuedMsg) {
    if (!key.startsWith('pair:')) return;
    const origin = this.origin;
    this.storeQ = this.storeQ
      .then(async () => {
        const k = 'pending:' + to;
        const now = Date.now();
        const prev = ((await this.state.storage.get<QueuedMsg[]>(k)) || []).filter((x) => now - x.at < 24 * 3600_000);
        const next = [...prev, msg].slice(-50);
        while (next.length > 1 && JSON.stringify(next).length > 512_000) next.shift();
        await this.state.storage.put(k, next);
        if ((msg.data as any)?.t !== 'ack') {
          this.state.waitUntil(this.notifyPush(to, origin));
        }
      })
      .catch(() => {});
  }

  private flush(to: string, send: (s: string) => void) {
    this.storeQ = this.storeQ
      .then(async () => {
        const k = 'pending:' + to;
        const list = await this.state.storage.get<QueuedMsg[]>(k);
        if (!list?.length) return;
        await this.state.storage.delete(k);
        const now = Date.now();
        for (const m of list) {
          if (now - m.at < 24 * 3600_000) {
            send(JSON.stringify({ t: 'signal', from: m.from, fromName: m.fromName, data: m.data }));
          }
        }
      })
      .catch(() => {});
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.hostname === 'internal') {
      let keys = await this.state.storage.get<VapidKeys>('vapid');
      if (!keys) {
        keys = await generateVapidKeys();
        await this.state.storage.put('vapid', keys);
      }
      if (url.pathname === '/vapid') return Response.json({ publicKey: keys.publicKey });
      if (url.pathname === '/vapid-keys') return Response.json(keys);
      return new Response('Not found', { status: 404 });
    }

    this.origin = url.origin;
    const key = req.headers.get('X-Room-Key') || '';
    const peer = sanitizePeer(url.searchParams);
    if (!peer) return new Response('Bad request', { status: 400 });
    this.room ??= new Room(roomMax(key), (to, from, data: any) => {
      if (data?.t === 'r2-file' || data?.t === 'text' || data?.t === 'enc' || data?.t === 'ack') {
        this.enqueue(key, to, { from: from.id, fromName: from.name, data, at: Date.now() });
      }
    });
    const room = this.room;

    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    const conn = {
      ...peer,
      send: (s: string) => {
        try {
          server.send(s);
        } catch {}
      },
      close: (code?: number, reason?: string) => {
        try {
          server.close(code, reason);
        } catch {}
      },
    };
    if (room.join(conn) && key.startsWith('pair:')) this.flush(conn.id, conn.send);
    server.addEventListener('message', (e) => {
      if (typeof e.data === 'string') {
        if (key.startsWith('pair:')) {
          try {
            const m = JSON.parse(e.data);
            if (m?.t === 'push-sub') {
              this.storeQ = this.storeQ
                .then(async () => {
                  if (m.sub) await this.state.storage.put('push:' + conn.id, m.sub as PushSub);
                  else await this.state.storage.delete('push:' + conn.id);
                })
                .catch(() => {});
              return;
            }
          } catch {}
        }
        room.message(conn, e.data);
      }
    });
    const leave = () => room.leave(conn);
    server.addEventListener('close', leave);
    server.addEventListener('error', leave);
    return new Response(null, { status: 101, webSocket: client });
  }
}
