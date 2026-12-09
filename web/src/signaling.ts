export interface PeerInfo {
  id: string;
  name: string;
  kind: string;
}

export interface RoomHandlers {
  onPeers(): void;
  onSignal(from: string, data: any, fromName?: string): void;
  onStatus?(open: boolean): void;
}

// Connexion WebSocket à une salle du serveur de signalement, avec reconnexion automatique.
export class RoomConn {
  peers = new Map<string, PeerInfo>();
  open = false;
  private ws?: WebSocket;
  private closed = false;
  private retry = 0;
  private timer?: number;
  private ping?: number;
  private pongTimer?: number;
  private lastActivity = 0;
  private onWake: () => void;

  constructor(
    public key: string,
    private me: PeerInfo,
    private h: RoomHandlers,
  ) {
    this.onWake = () => {
      if (this.closed || document.visibilityState === 'hidden') return;
      if (!this.ws || this.ws.readyState === WebSocket.CLOSED) {
        clearTimeout(this.timer);
        this.retry = 0;
        this.connect();
      } else if (this.ws.readyState === WebSocket.OPEN && Date.now() - this.lastActivity > 15_000) {
        this.sendPing();
      }
    };
    document.addEventListener('visibilitychange', this.onWake);
    window.addEventListener('online', this.onWake);
    this.connect();
  }

  private sendPing() {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send('{"t":"ping"}');
    clearTimeout(this.pongTimer);
    this.pongTimer = window.setTimeout(() => {
      if (this.ws === ws && ws.readyState === WebSocket.OPEN) ws.close();
    }, 8000);
  }

  private connect() {
    const q = new URLSearchParams({ room: this.key, id: this.me.id, name: this.me.name, kind: this.me.kind });
    const ws = (this.ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?${q}`));
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.retry = 0;
      this.open = true;
      this.lastActivity = Date.now();
      this.h.onStatus?.(true);
      clearInterval(this.ping);
      this.ping = window.setInterval(() => this.sendPing(), 25000);
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      this.lastActivity = Date.now();
      clearTimeout(this.pongTimer);
      let m: any;
      try {
        m = JSON.parse(e.data);
      } catch {
        return;
      }
      if (m.t === 'pong') return;
      if (m.t === 'hello') {
        this.peers = new Map((m.peers as PeerInfo[]).map((p) => [p.id, p]));
        this.h.onPeers();
      } else if (m.t === 'join') {
        this.peers.set(m.peer.id, m.peer);
        this.h.onPeers();
      } else if (m.t === 'leave') {
        this.peers.delete(m.id);
        this.h.onPeers();
      } else if (m.t === 'signal') {
        this.h.onSignal(m.from, m.data, m.fromName);
      }
    };
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      clearInterval(this.ping);
      clearTimeout(this.pongTimer);
      this.open = false;
      this.peers.clear();
      this.h.onStatus?.(false);
      this.h.onPeers();
      if (this.closed || e.code === 4000 || e.code === 4001) return;
      this.timer = window.setTimeout(() => this.connect(), Math.min(15000, 500 * 2 ** this.retry++));
    };
  }

  send(to: string, data: unknown): boolean {
    if (this.ws?.readyState !== 1) return false;
    this.ws.send(JSON.stringify({ to, data }));
    return true;
  }

  sendRaw(data: unknown): boolean {
    if (this.ws?.readyState !== 1) return false;
    this.ws.send(JSON.stringify(data));
    return true;
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    clearInterval(this.ping);
    clearTimeout(this.pongTimer);
    document.removeEventListener('visibilitychange', this.onWake);
    window.removeEventListener('online', this.onWake);
    this.ws?.close();
  }
}
