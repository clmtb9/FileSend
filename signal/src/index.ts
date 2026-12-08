import { Room, roomKey, roomMax, sanitizePeer } from '../../shared/room';

interface Env {
  ROOM: DurableObjectNamespace;
  ASSETS: Fetcher;
  TURN_KEY_ID?: string;
  TURN_API_TOKEN?: string;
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
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === '/turn') {
      return Response.json({ iceServers: await getTurnServers(env) }, { headers: { 'cache-control': 'no-store' } });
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

export class RoomDO {
  private room?: Room;

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const key = req.headers.get('X-Room-Key') || '';
    const peer = sanitizePeer(url.searchParams);
    if (!peer) return new Response('Bad request', { status: 400 });
    this.room ??= new Room(roomMax(key));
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
    room.join(conn);
    server.addEventListener('message', (e) => {
      if (typeof e.data === 'string') room.message(conn, e.data);
    });
    const leave = () => room.leave(conn);
    server.addEventListener('close', leave);
    server.addEventListener('error', leave);
    return new Response(null, { status: 101, webSocket: client });
  }
}
