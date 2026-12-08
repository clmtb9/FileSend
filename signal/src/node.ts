// Serveur local : signalement WebSocket + service de la PWA (web/dist).
// Les appareils d'un même réseau privé sont regroupés dans la salle "lan".
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { Room, roomKey, roomMax, sanitizePeer } from '../../shared/room';

const PORT = Number(process.env.PORT || 8787);
const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

const server = http.createServer((req, res) => {
  const pathname = decodeURIComponent(new URL(req.url || '/', 'http://x').pathname);
  if (pathname === '/turn') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ iceServers: [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }] }));
    return;
  }
  let file = path.join(DIST, pathname);
  if (!file.startsWith(DIST)) {
    res.writeHead(403).end();
    return;
  }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(DIST, 'index.html');
  if (!fs.existsSync(file)) {
    res.writeHead(404).end('Lancez "npm run build" d\'abord.');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

const rooms = new Map<string, Room>();
const wss = new WebSocketServer({ noServer: true });

const isPrivate = (ip: string) =>
  /^(::1|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|f[cd][0-9a-f]{2}:|fe80:)/i.test(ip);

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', 'http://x');
  if (url.pathname !== '/ws') return socket.destroy();
  let ip = (req.socket.remoteAddress || 'unknown').replace(/^::ffff:/, '');
  if (isPrivate(ip)) ip = 'lan';
  const key = roomKey(url.searchParams.get('room'), ip);
  const peer = sanitizePeer(url.searchParams);
  if (!key || !peer) return socket.destroy();

  wss.handleUpgrade(req, socket, head, (ws) => {
    let room = rooms.get(key);
    if (!room) rooms.set(key, (room = new Room(roomMax(key))));
    const conn = {
      ...peer,
      send: (s: string) => ws.readyState === ws.OPEN && ws.send(s),
      close: (c?: number, r?: string) => ws.close(c, r),
    };
    room.join(conn);
    ws.on('message', (d) => room!.message(conn, d.toString()));
    ws.on('close', () => {
      room!.leave(conn);
      if (room!.size === 0) rooms.delete(key);
    });
  });
});

server.listen(PORT, () => console.log(`FileSend sur http://localhost:${PORT}`));
