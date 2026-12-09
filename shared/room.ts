// Logique de salle partagée entre le Worker Cloudflare et le serveur Node local.
// Le serveur ne fait que relayer des messages de signalement (jamais les fichiers).

export interface Conn {
  id: string;
  name: string;
  kind: string;
  send(msg: string): void;
  close(code?: number, reason?: string): void;
}

const info = (c: Conn) => ({ id: c.id, name: c.name, kind: c.kind });

const MAX_MSG = 131_072;
const STALE_MS = 90_000;

export class Room {
  conns = new Map<string, Conn>();
  private seen = new WeakMap<Conn, number>();
  constructor(
    private max = Infinity,
    private onUndelivered?: (to: string, from: Conn, data: unknown) => void,
  ) {}

  private prune(now = Date.now()) {
    for (const c of [...this.conns.values()]) {
      if (now - (this.seen.get(c) ?? 0) > STALE_MS) {
        this.leave(c);
        c.close(4002, 'timeout');
      }
    }
  }

  join(c: Conn): boolean {
    this.prune();
    const old = this.conns.get(c.id);
    if (old) {
      this.conns.delete(c.id);
      old.close(4000, 'replaced');
    }
    if (this.conns.size >= this.max) {
      c.close(4001, 'full');
      return false;
    }
    c.send(JSON.stringify({ t: 'hello', peers: [...this.conns.values()].map(info) }));
    this.broadcast({ t: 'join', peer: info(c) });
    this.conns.set(c.id, c);
    this.seen.set(c, Date.now());
    return true;
  }

  message(from: Conn, raw: string) {
    const now = Date.now();
    this.seen.set(from, now);
    if (raw.length > MAX_MSG) return;
    let m: any;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (m && m.t === 'ping') {
      this.prune(now);
      from.send('{"t":"pong"}');
      return;
    }
    if (m && typeof m.to === 'string' && m.data !== undefined) {
      let target = this.conns.get(m.to);
      if (target && now - (this.seen.get(target) ?? 0) > STALE_MS) {
        this.leave(target);
        target.close(4002, 'timeout');
        target = undefined;
      }
      if (target) target.send(JSON.stringify({ t: 'signal', from: from.id, fromName: from.name, data: m.data }));
      else this.onUndelivered?.(m.to, from, m.data);
    }
  }

  leave(c: Conn) {
    if (this.conns.get(c.id) === c) {
      this.conns.delete(c.id);
      this.broadcast({ t: 'leave', id: c.id });
    }
  }

  get size() {
    return this.conns.size;
  }

  private broadcast(m: unknown) {
    const s = JSON.stringify(m);
    for (const c of this.conns.values()) c.send(s);
  }
}

// Retourne la clé de salle côté serveur, ou null si invalide.
// "local" regroupe les appareils partageant la même IP publique (même Wi-Fi).
export function roomKey(room: string | null, ip: string): string | null {
  if (room === 'local') return 'local:' + ip;
  if (room && /^pair:[A-Za-z0-9_-]{16,64}$/.test(room)) return room;
  if (room && /^code:\d{6}$/.test(room)) return room;
  return null;
}

export const roomMax = (key: string) => (key.startsWith('code:') ? 2 : Infinity);

export function sanitizePeer(p: URLSearchParams) {
  const id = p.get('id') || '';
  if (!/^[A-Za-z0-9_-]{6,40}$/.test(id)) return null;
  return {
    id,
    name: (p.get('name') || 'Appareil').slice(0, 40),
    kind: p.get('kind') === 'phone' ? 'phone' : 'pc',
  };
}
