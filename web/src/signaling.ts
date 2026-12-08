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

  constructor(
    public key: string,
    private me: PeerInfo,
    private h: RoomHandlers,
  ) {
    this.connect();
  }

  private connect() {
    const q = new URLSearchParams({ room: this.key, id: this.me.id, name: this.me.name, kind: this.me.kind });
    const ws = (this.ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?${q}`));
    ws.onopen = () => {
      this.retry = 0;
      this.open = true;
      this.h.onStatus?.(true);
      this.ping = window.setInterval(() => ws.readyState === 1 && ws.send('{}'), 25000);
    };
    ws.onmessage = (e) => {
      let m: any;
      try {
        m = JSON.parse(e.data);
      } catch {
        return;
      }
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
      clearInterval(this.ping);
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

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.ws?.close();
  }
}
