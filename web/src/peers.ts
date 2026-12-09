import { addHistory } from './state';
import type { Item } from './files';
import type { FileMeta, Receiver } from './sink';
import { uid } from './util';

const STUN: RTCIceServer[] = [
  { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] },
];
const hasTurn = (servers: RTCIceServer[]) =>
  servers.some((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]).some((u) => /^turns?:/i.test(u)));

let iceCache: { expires: number; servers: RTCIceServer[] } | null = null;
let icePending: Promise<RTCIceServer[]> | null = null;

async function getIce(): Promise<RTCIceServer[]> {
  if (iceCache && Date.now() < iceCache.expires) return iceCache.servers;
  if (icePending) return icePending;
  icePending = fetch('/turn')
    .then((r) => (r.ok ? r.json() : null))
    .then((d: any) => {
      if (Array.isArray(d?.iceServers) && d.iceServers.length) {
        const servers = d.iceServers as RTCIceServer[];
        iceCache = { expires: Date.now() + (hasTurn(servers) ? 30 * 60_000 : 60_000), servers };
        return servers;
      }
      return STUN;
    })
    .catch(() => STUN)
    .finally(() => {
      icePending = null;
    });
  return icePending;
}
const CHUNK = 64 * 1024;
const READ = 1024 * 1024;
const HIGH = 4 * 1024 * 1024;
const WINDOW = 32 * 1024 * 1024;
const ACK_EVERY = 4 * 1024 * 1024;
const CONNECT_TIMEOUT = 20000;

export interface Transfer {
  id: string;
  dir: 'in' | 'out';
  peerId: string;
  peerName: string;
  files: FileMeta[];
  total: number;
  done: number;
  status: 'pending' | 'active' | 'done' | 'failed' | 'cancelled' | 'rejected';
  error?: string;
  startedAt?: number;
  speed?: number;
}

export interface Hooks {
  sendSignal(to: string, data: unknown): boolean;
  nameOf(id: string): string;
  onChange(): void;
  onText(peerId: string, text: string, kind: string): void;
  onOffer(t: Transfer): void;
}

interface Incoming {
  t: Transfer;
  rec?: Receiver;
  cur?: { meta: FileMeta; got: number; acked: number };
  finished: number;
}

interface Outgoing {
  t: Transfer;
  answer: (ok: boolean) => void;
  doneWaiters: Map<string, () => void>;
  acked: number;
  cancelled: boolean;
  failed?: string;
}

class Conn {
  pc: RTCPeerConnection;
  dc?: DataChannel;
  initiator: boolean;
  pendingCands: RTCIceCandidateInit[] = [];
  remoteSet = false;
  ready: Promise<void>;
  resolveReady!: () => void;
  rejectReady!: (e: Error) => void;
  incoming = new Map<string, Incoming>();
  outgoing = new Map<string, Outgoing>();
  queue: Promise<void> = Promise.resolve();
  waker?: () => void;
  dead = false;
  gotAnswer = false;
  localCands = new Set<string>();
  remoteCands = new Set<string>();

  constructor(public peerId: string, initiator: boolean, iceServers: RTCIceServer[]) {
    this.initiator = initiator;
    this.pc = new RTCPeerConnection({ iceServers });
    this.ready = new Promise((res, rej) => {
      this.resolveReady = res;
      this.rejectReady = rej;
    });
    this.ready.catch(() => {});
  }

  wake() {
    this.waker?.();
  }
}

type DataChannel = RTCDataChannel;

export class PeerManager {
  transfers: Transfer[] = [];
  private conns = new Map<string, Conn>();
  private earlyCands = new Map<string, RTCIceCandidateInit[]>();

  constructor(
    private myId: string,
    private hooks: Hooks,
  ) {
    void getIce();
  }

  // ---------- Signalisation WebRTC ----------

  async handleSignal(from: string, data: any) {
    if (data?.sdp?.type === 'offer') {
      let c = this.conns.get(from);
      if (c && c.pc.signalingState === 'have-local-offer') {
        if (this.myId < from) return; // collision : l'identifiant le plus petit garde son offre
        this.drop(c, 'Connexion remplacée');
        c = undefined;
      } else if (c) {
        this.drop(c, 'Connexion remplacée');
        c = undefined;
      }
      const ice = await getIce();
      c = this.create(from, false, ice);
      await c.pc.setRemoteDescription(data.sdp);
      await this.flushCands(c);
      await c.pc.setLocalDescription(await c.pc.createAnswer());
      this.hooks.sendSignal(from, { sdp: c.pc.localDescription });
    } else if (data?.sdp?.type === 'answer') {
      const c = this.conns.get(from);
      if (c && c.pc.signalingState === 'have-local-offer') {
        c.gotAnswer = true;
        await c.pc.setRemoteDescription(data.sdp);
        await this.flushCands(c);
      }
    } else if (data?.cand) {
      const c = this.conns.get(from);
      const typ = /\btyp\s+(\w+)/.exec(data.cand.candidate || '')?.[1] || '?';
      if (!c) {
        const list = this.earlyCands.get(from) ?? [];
        list.push(data.cand);
        this.earlyCands.set(from, list);
        return;
      }
      c.remoteCands.add(typ);
      if (c.remoteSet) c.pc.addIceCandidate(data.cand).catch(() => {});
      else c.pendingCands.push(data.cand);
    }
  }

  private async flushCands(c: Conn) {
    c.remoteSet = true;
    for (const cand of c.pendingCands.splice(0)) await c.pc.addIceCandidate(cand).catch(() => {});
  }

  private diag(c: Conn): string {
    return `ice:${c.pc.iceConnectionState} ans:${c.gotAnswer ? 1 : 0} L:[${[...c.localCands].join(',')}] R:[${[...c.remoteCands].join(',')}]`;
  }

  private create(peerId: string, initiator: boolean, iceServers: RTCIceServer[]): Conn {
    const c = new Conn(peerId, initiator, iceServers);
    const early = this.earlyCands.get(peerId);
    if (early) {
      for (const cand of early) {
        const typ = /\btyp\s+(\w+)/.exec(cand.candidate || '')?.[1] || '?';
        c.remoteCands.add(typ);
      }
      c.pendingCands.push(...early);
      this.earlyCands.delete(peerId);
    }
    this.conns.set(peerId, c);
    c.pc.onicecandidate = (e) => {
      if (!e.candidate) return;
      const cand = e.candidate.toJSON();
      const typ = /\btyp\s+(\w+)/.exec(cand.candidate || '')?.[1] || '?';
      c.localCands.add(typ);
      this.hooks.sendSignal(peerId, { cand });
    };
    c.pc.onconnectionstatechange = () => {
      const s = c.pc.connectionState;
      if (s === 'failed' || s === 'closed') {
        this.drop(c, `Connexion perdue (${this.diag(c)})`);
      }
    };
    c.pc.ondatachannel = (e) => this.setupChannel(c, e.channel);
    return c;
  }

  private setupChannel(c: Conn, dc: DataChannel) {
    c.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = 1024 * 1024;
    dc.onbufferedamountlow = () => c.wake();
    dc.onopen = () => c.resolveReady();
    dc.onclose = () => this.drop(c, 'Connexion fermée');
    dc.onmessage = (e) => {
      if (typeof e.data === 'string') {
        const m = JSON.parse(e.data);
        if (m.k === 'cancel') this.onCancel(c, m.oid);
        else if (m.k === 'ack' || m.k === 'done' || m.k === 'err') this.onSenderMsg(c, m);
        else c.queue = c.queue.then(() => this.onMessage(c, m)).catch((err) => this.fail(c, String(err?.message || err)));
      } else {
        const buf = e.data as ArrayBuffer;
        c.queue = c.queue.then(() => this.onChunk(c, buf)).catch((err) => this.fail(c, String(err?.message || err)));
      }
    };
    if (dc.readyState === 'open') c.resolveReady();
  }

  private drop(c: Conn, reason: string) {
    if (c.dead) return;
    c.dead = true;
    if (this.conns.get(c.peerId) === c) this.conns.delete(c.peerId);
    c.rejectReady(new Error(reason));
    for (const o of c.outgoing.values()) {
      o.failed = reason;
      o.answer(false);
      for (const w of o.doneWaiters.values()) w();
    }
    for (const i of c.incoming.values()) {
      if (i.t.status === 'pending' || i.t.status === 'active') this.finish(i.t, 'failed', reason);
      i.rec?.abort();
    }
    c.wake();
    try {
      c.dc?.close();
      c.pc.close();
    } catch {}
  }

  private async ensure(peerId: string): Promise<Conn> {
    let c = this.conns.get(peerId);
    if (c && (c.dead || c.dc?.readyState === 'closing' || c.dc?.readyState === 'closed')) {
      this.drop(c, 'obsolète');
      c = undefined;
    }
    if (!c) {
      const ice = await getIce();
      c = this.create(peerId, true, ice);
      this.setupChannel(c, c.pc.createDataChannel('d'));
      await c.pc.setLocalDescription(await c.pc.createOffer());
      if (!this.hooks.sendSignal(peerId, { sdp: c.pc.localDescription })) {
        this.drop(c, 'Appareil hors ligne');
      }
    }
    const timer = setTimeout(
      () => this.drop(c!, `Connexion impossible — réseaux différents ou pare-feu strict ? (${this.diag(c!)})`),
      CONNECT_TIMEOUT,
    );
    try {
      await c.ready;
    } finally {
      clearTimeout(timer);
    }
    return c;
  }

  // ---------- Envoi ----------

  async sendText(peerId: string, text: string, kind: 'text' | 'clipboard' = 'text') {
    const c = await this.ensure(peerId);
    c.dc!.send(JSON.stringify({ k: 'text', text, kind }));
    addHistory({ dir: 'out', peer: this.hooks.nameOf(peerId), kind: 'text', name: 'Texte', size: text.length, text, status: 'ok' });
    this.hooks.onChange();
  }

  async sendFiles(peerId: string, items: Item[]) {
    if (!items.length) return;
    const files: FileMeta[] = items.map((i) => ({ id: uid(5), name: i.file.name, size: i.file.size, path: i.path }));
    const t: Transfer = {
      id: uid(6),
      dir: 'out',
      peerId,
      peerName: this.hooks.nameOf(peerId),
      files,
      total: files.reduce((s, f) => s + f.size, 0),
      done: 0,
      status: 'pending',
    };
    this.transfers.unshift(t);
    this.hooks.onChange();
    let c: Conn;
    try {
      c = await this.ensure(peerId);
    } catch (e: any) {
      this.finish(t, 'failed', e.message);
      return;
    }
    if ((t.status as string) === 'cancelled') return;
    const o: Outgoing = { t, answer: () => {}, doneWaiters: new Map(), acked: 0, cancelled: false };
    c.outgoing.set(t.id, o);
    try {
      const accepted = new Promise<boolean>((res) => (o.answer = res));
      c.dc!.send(JSON.stringify({ k: 'offer', oid: t.id, files }));
      if (!(await accepted)) {
        if (o.failed) throw new Error(o.failed);
        this.finish(t, o.cancelled ? 'cancelled' : 'rejected');
        return;
      }
      t.status = 'active';
      t.startedAt = Date.now();
      this.hooks.onChange();
      for (let i = 0; i < files.length; i++) {
        await this.streamFile(c, o, files[i], items[i].file);
        if (o.cancelled) {
          this.finish(t, 'cancelled');
          return;
        }
      }
      this.finish(t, 'done');
    } catch (e: any) {
      this.finish(t, o.cancelled ? 'cancelled' : 'failed', o.failed || e.message);
    } finally {
      c.outgoing.delete(t.id);
    }
  }

  private trackSpeed(t: Transfer, state: { at: number; bytes: number }) {
    const now = performance.now();
    const dt = (now - state.at) / 1000;
    if (dt >= 0.25) {
      const inst = (t.done - state.bytes) / dt;
      t.speed = t.speed ? t.speed * 0.65 + inst * 0.35 : inst;
      state.at = now;
      state.bytes = t.done;
    }
  }

  private async streamFile(c: Conn, o: Outgoing, meta: FileMeta, file: File) {
    const dc = c.dc!;
    o.acked = 0;
    let sent = 0;
    const speedState = { at: performance.now(), bytes: o.t.done };
    const done = new Promise<void>((res) => o.doneWaiters.set(meta.id, res));
    dc.send(JSON.stringify({ k: 'start', oid: o.t.id, id: meta.id }));
    for (let off = 0; off < file.size && !o.cancelled; off += READ) {
      const buf = await file.slice(off, off + READ).arrayBuffer();
      for (let p = 0; p < buf.byteLength; p += CHUNK) {
        while (!o.cancelled && !o.failed && (dc.bufferedAmount > HIGH || sent - o.acked > WINDOW)) {
          await new Promise<void>((r) => {
            c.waker = r;
            setTimeout(r, 500);
          });
        }
        if (o.cancelled) return;
        if (o.failed || c.dead || dc.readyState !== 'open') throw new Error(o.failed || 'Connexion perdue');
        const len = Math.min(CHUNK, buf.byteLength - p);
        dc.send(new Uint8Array(buf, p, len));
        sent += len;
        o.t.done += len;
        this.trackSpeed(o.t, speedState);
        this.notify();
      }
    }
    if (o.cancelled) return;
    dc.send(JSON.stringify({ k: 'end', oid: o.t.id, id: meta.id }));
    await done;
    if (o.failed) throw new Error(o.failed);
  }

  private onSenderMsg(c: Conn, m: any) {
    const o = c.outgoing.get(m.oid);
    if (!o) return;
    if (m.k === 'ack') {
      o.acked = m.n;
      c.wake();
    } else if (m.k === 'done') {
      o.doneWaiters.get(m.id)?.();
    } else if (m.k === 'err') {
      o.failed = m.msg || 'Erreur côté destinataire';
      for (const w of o.doneWaiters.values()) w();
      c.wake();
    }
  }

  // ---------- Réception ----------

  private async onMessage(c: Conn, m: any) {
    if (m.k === 'text') {
      const text = String(m.text).slice(0, 1_000_000);
      addHistory({
        dir: 'in',
        peer: this.hooks.nameOf(c.peerId),
        peerId: c.peerId,
        kind: 'text',
        name: 'Texte',
        size: text.length,
        text,
        status: 'ok',
        unread: true,
      });
      this.hooks.onChange();
      this.hooks.onText(c.peerId, text, m.kind);
    } else if (m.k === 'answer') {
      c.outgoing.get(m.oid)?.answer(!!m.ok);
    } else if (m.k === 'offer') {
      const files: FileMeta[] = (m.files as FileMeta[]).slice(0, 5000).map((f) => ({
        id: String(f.id),
        name: String(f.name),
        size: Number(f.size) || 0,
        path: String(f.path || f.name),
      }));
      const t: Transfer = {
        id: String(m.oid),
        dir: 'in',
        peerId: c.peerId,
        peerName: this.hooks.nameOf(c.peerId),
        files,
        total: files.reduce((s, f) => s + f.size, 0),
        done: 0,
        status: 'pending',
      };
      c.incoming.set(t.id, { t, finished: 0 });
      this.transfers.unshift(t);
      this.hooks.onChange();
      this.hooks.onOffer(t);
    } else if (m.k === 'start') {
      const inc = c.incoming.get(m.oid);
      const meta = inc?.t.files.find((f) => f.id === m.id);
      if (!inc?.rec || !meta || inc.t.status !== 'active') return;
      inc.cur = { meta, got: 0, acked: 0 };
      await inc.rec.open(meta);
    } else if (m.k === 'end') {
      const inc = c.incoming.get(m.oid);
      if (!inc?.rec || !inc.cur || inc.t.status !== 'active') return;
      await inc.rec.close();
      inc.cur = undefined;
      c.dc!.send(JSON.stringify({ k: 'done', oid: m.oid, id: m.id }));
      if (++inc.finished === inc.t.files.length) this.finish(inc.t, 'done');
    }
  }

  private inSpeed = new WeakMap<Transfer, { at: number; bytes: number }>();

  private async onChunk(c: Conn, buf: ArrayBuffer) {
    for (const inc of c.incoming.values()) {
      if (inc.t.status !== 'active' || !inc.cur || !inc.rec) continue;
      await inc.rec.write(buf);
      inc.cur.got += buf.byteLength;
      inc.t.done += buf.byteLength;
      let st = this.inSpeed.get(inc.t);
      if (!st) {
        st = { at: performance.now(), bytes: 0 };
        this.inSpeed.set(inc.t, st);
      }
      this.trackSpeed(inc.t, st);
      if (inc.cur.got - inc.cur.acked >= ACK_EVERY) {
        inc.cur.acked = inc.cur.got;
        c.dc!.send(JSON.stringify({ k: 'ack', oid: inc.t.id, n: inc.cur.got }));
      }
      this.notify();
      return;
    }
  }

  accept(t: Transfer, rec: Receiver) {
    const c = this.conns.get(t.peerId);
    const inc = c?.incoming.get(t.id);
    if (!c || !inc || t.status !== 'pending') return;
    inc.rec = rec;
    t.status = 'active';
    t.startedAt = Date.now();
    c.dc!.send(JSON.stringify({ k: 'answer', oid: t.id, ok: true }));
    this.hooks.onChange();
  }

  reject(t: Transfer) {
    const c = this.conns.get(t.peerId);
    if (t.status !== 'pending') return;
    c?.dc?.send(JSON.stringify({ k: 'answer', oid: t.id, ok: false }));
    this.finish(t, 'rejected');
  }

  cancel(t: Transfer) {
    const c = this.conns.get(t.peerId);
    if (t.status !== 'pending' && t.status !== 'active') return;
    if (t.dir === 'out' && !c?.outgoing.has(t.id)) {
      this.finish(t, 'cancelled');
      return;
    }
    try {
      c?.dc?.send(JSON.stringify({ k: 'cancel', oid: t.id }));
    } catch {}
    this.onCancel(c, t.id);
  }

  private onCancel(c: Conn | undefined, oid: string) {
    const o = c?.outgoing.get(oid);
    if (o) {
      o.cancelled = true;
      o.answer(false);
      for (const w of o.doneWaiters.values()) w();
      c!.wake();
    }
    const inc = c?.incoming.get(oid);
    if (inc && (inc.t.status === 'pending' || inc.t.status === 'active')) {
      inc.rec?.abort();
      this.finish(inc.t, 'cancelled');
    }
  }

  private fail(c: Conn, msg: string) {
    for (const [oid, inc] of c.incoming) {
      if (inc.t.status !== 'active') continue;
      try {
        c.dc?.send(JSON.stringify({ k: 'err', oid, msg }));
      } catch {}
      inc.rec?.abort();
      this.finish(inc.t, 'failed', msg);
    }
  }

  // ---------- Suivi ----------

  private lastNotify = 0;
  private notify() {
    const now = performance.now();
    if (now - this.lastNotify > 120) {
      this.lastNotify = now;
      this.hooks.onChange();
    }
  }

  private finish(t: Transfer, status: Transfer['status'], error?: string) {
    if (t.status === 'done' || t.status === 'failed' || t.status === 'cancelled' || t.status === 'rejected') return;
    t.status = status;
    t.error = error;
    if (status === 'done') t.done = t.total;
    const label = t.files.length === 1 ? t.files[0].path : `${t.files.length} fichiers`;
    if (status === 'done' || status === 'failed' || status === 'cancelled') {
      addHistory({
        dir: t.dir,
        peer: t.peerName,
        peerId: t.peerId,
        kind: 'file',
        name: label,
        size: t.total,
        status: status === 'done' ? 'ok' : status === 'failed' ? 'fail' : 'cancel',
        unread: t.dir === 'in' && status === 'done',
      });
    }
    this.hooks.onChange();
  }
}
