// Serveur local : signalement WebSocket + service de la PWA (web/dist).
// Les appareils d'un même réseau privé sont regroupés dans la salle "lan".
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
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

const R2_DIR = path.join(os.tmpdir(), 'filesend-r2');
fs.mkdirSync(R2_DIR, { recursive: true });
const VALID_ID = /^[A-Za-z0-9_-]{16,40}$/;

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

async function handleLocalR2(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  const p = url.pathname;
  const json = (d: unknown, code = 200) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(d));
  };

  if (req.method === 'PUT' && p === '/api/r2/put') {
    const id = crypto.randomBytes(18).toString('base64url');
    const name = (url.searchParams.get('name') || 'fichier').slice(0, 255);
    const burn = url.searchParams.get('burn') === '1';
    const enc = url.searchParams.get('enc') === '1';
    fs.writeFileSync(path.join(R2_DIR, id), await readBody(req));
    fs.writeFileSync(
      path.join(R2_DIR, id + '.json'),
      JSON.stringify({ name, type: req.headers['content-type'] || 'application/octet-stream', burn, enc }),
    );
    return json({ id, url: '/api/r2/get/' + id });
  }
  if (req.method === 'POST' && p === '/api/r2/start') {
    const b = JSON.parse((await readBody(req)).toString() || '{}');
    const id = crypto.randomBytes(18).toString('base64url');
    fs.writeFileSync(path.join(R2_DIR, id + '.part'), '');
    fs.writeFileSync(
      path.join(R2_DIR, id + '.json'),
      JSON.stringify({ name: b.name || 'fichier', type: b.type || 'application/octet-stream', burn: !!b.burn, enc: !!b.enc }),
    );
    return json({ id, uploadId: id });
  }
  if (req.method === 'PUT' && p === '/api/r2/part') {
    const id = url.searchParams.get('id') || '';
    const part = Number(url.searchParams.get('part'));
    if (!VALID_ID.test(id)) return json({ error: 'bad' }, 400);
    fs.appendFileSync(path.join(R2_DIR, id + '.part'), await readBody(req));
    return json({ partNumber: part, etag: String(part) });
  }
  if (req.method === 'POST' && p === '/api/r2/complete') {
    const b = JSON.parse((await readBody(req)).toString() || '{}');
    if (!VALID_ID.test(b.id || '')) return json({ error: 'bad' }, 400);
    fs.renameSync(path.join(R2_DIR, b.id + '.part'), path.join(R2_DIR, b.id));
    return json({ ok: true, url: '/api/r2/get/' + b.id });
  }
  if (req.method === 'POST' && p === '/api/r2/abort') {
    const b = JSON.parse((await readBody(req)).toString() || '{}');
    if (VALID_ID.test(b.id || '')) {
      fs.rmSync(path.join(R2_DIR, b.id + '.part'), { force: true });
      fs.rmSync(path.join(R2_DIR, b.id + '.json'), { force: true });
    }
    return json({ ok: true });
  }
  if (req.method === 'GET' && p.startsWith('/api/r2/meta/')) {
    const id = p.slice('/api/r2/meta/'.length);
    const file = path.join(R2_DIR, id);
    if (!VALID_ID.test(id) || !fs.existsSync(file)) {
      res.writeHead(404).end('Introuvable');
      return;
    }
    const meta = JSON.parse(fs.readFileSync(file + '.json', 'utf8'));
    const stat = fs.statSync(file);
    return json({
      id,
      name: meta.name || 'fichier',
      size: stat.size,
      type: meta.type || 'application/octet-stream',
      burn: !!meta.burn,
      encrypted: !!meta.enc,
    });
  }
  if (req.method === 'GET' && p.startsWith('/api/r2/get/')) {
    const id = p.slice('/api/r2/get/'.length);
    const file = path.join(R2_DIR, id);
    if (!VALID_ID.test(id) || !fs.existsSync(file)) {
      res.writeHead(404).end('Introuvable');
      return;
    }
    const meta = JSON.parse(fs.readFileSync(file + '.json', 'utf8'));
    const stat = fs.statSync(file);
    const disp = url.searchParams.get('inline') === '1' ? 'inline' : 'attachment';
    const rangeHdr = req.headers.range;
    if (rangeHdr && stat.size > 0) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHdr.trim());
      if (m && (m[1] !== '' || m[2] !== '')) {
        let start = m[1] === '' ? Math.max(0, stat.size - Number(m[2])) : Number(m[1]);
        let end = m[1] === '' ? stat.size - 1 : m[2] === '' ? stat.size - 1 : Math.min(Number(m[2]), stat.size - 1);
        if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= stat.size) {
          res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }).end();
          return;
        }
        res.writeHead(206, {
          'Content-Type': meta.type || 'application/octet-stream',
          'Content-Length': end - start + 1,
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Content-Disposition': `${disp}; filename*=UTF-8''${encodeURIComponent(meta.name)}`,
          'Accept-Ranges': 'bytes',
        });
        fs.createReadStream(file, { start, end }).pipe(res);
        return;
      }
    }
    res.writeHead(200, {
      'Content-Type': meta.type || 'application/octet-stream',
      'Content-Length': stat.size,
      'Content-Disposition': `${disp}; filename*=UTF-8''${encodeURIComponent(meta.name)}`,
      'Accept-Ranges': 'bytes',
    });
    const stream = fs.createReadStream(file);
    let completed = false;
    if (meta.burn && disp !== 'inline') {
      stream.on('end', () => {
        completed = true;
      });
      res.on('finish', () => {
        if (completed) {
          fs.rmSync(file, { force: true });
          fs.rmSync(file + '.json', { force: true });
        }
      });
    }
    stream.pipe(res);
    return;
  }
  if (req.method === 'DELETE' && p.startsWith('/api/r2/del/')) {
    const id = p.slice('/api/r2/del/'.length);
    if (VALID_ID.test(id)) {
      fs.rmSync(path.join(R2_DIR, id), { force: true });
      fs.rmSync(path.join(R2_DIR, id + '.json'), { force: true });
    }
    return json({ ok: true });
  }
  res.writeHead(404).end();
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://x');
  const pathname = decodeURIComponent(url.pathname);
  if (pathname.startsWith('/api/r2/')) {
    void handleLocalR2(req, res, url);
    return;
  }
  if (pathname === '/api/push/vapid') {
    res.writeHead(501, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Push indisponible en mode local' }));
    return;
  }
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
const pending = new Map<string, { from: string; fromName: string; data: unknown; at: number }[]>();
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
    if (!room) {
      room = new Room(roomMax(key), (to, from, data: any) => {
        if (!key.startsWith('pair:') || (data?.t !== 'r2-file' && data?.t !== 'text' && data?.t !== 'enc' && data?.t !== 'ack')) return;
        const pk = `${key}:${to}`;
        const now = Date.now();
        const list = (pending.get(pk) ?? []).filter((x) => now - x.at < 24 * 3600_000);
        list.push({ from: from.id, fromName: from.name, data, at: now });
        const next = list.slice(-50);
        while (next.length > 1 && JSON.stringify(next).length > 512_000) next.shift();
        pending.set(pk, next);
      });
      rooms.set(key, room);
    }
    const conn = {
      ...peer,
      send: (s: string) => ws.readyState === ws.OPEN && ws.send(s),
      close: (c?: number, r?: string) => ws.close(c, r),
    };
    if (room.join(conn) && key.startsWith('pair:')) {
      const pk = `${key}:${conn.id}`;
      const list = pending.get(pk);
      if (list?.length) {
        pending.delete(pk);
        for (const m of list) conn.send(JSON.stringify({ t: 'signal', from: m.from, fromName: m.fromName, data: m.data }));
      }
    }
    ws.on('message', (d) => {
      const raw = d.toString();
      if (key.startsWith('pair:')) {
        try {
          if (JSON.parse(raw)?.t === 'push-sub') return;
        } catch {}
      }
      room!.message(conn, raw);
    });
    ws.on('close', () => {
      room!.leave(conn);
      if (room!.size === 0) rooms.delete(key);
    });
  });
});

server.listen(PORT, () => console.log(`FileSend sur http://localhost:${PORT}`));
