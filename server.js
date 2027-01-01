// Kaboo online server. No packages to install: run it with "node server.js".
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Game, Runner } = require('./game.js');

const PORT = process.env.PORT || 3000;
const ROOM_LIFE_MS = 6 * 60 * 60 * 1000;
const MAX_ROOMS = 300;
const rooms = new Map(); // code -> { game, runner, tokens: Map(token -> playerId), streams: Map(playerId -> Set(res)), touched }

const random = (max) => crypto.randomInt(max);
const secureRandom = () => crypto.randomInt(2 ** 32) / 2 ** 32;

function newRoom() {
  if (rooms.size >= MAX_ROOMS) throw new Error('The server is full right now, try again later');
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code;
  do { code = Array.from({ length: 4 }, () => letters[random(letters.length)]).join(''); } while (rooms.has(code));
  const room = { code, game: new Game({ rng: secureRandom }), tokens: new Map(), streams: new Map(), touched: Date.now() };
  room.runner = new Runner(room.game, () => push(room));
  rooms.set(code, room);
  return room;
}
function seat(room, name) {
  const p = room.game.addPlayer(name);
  const token = crypto.randomBytes(18).toString('hex');
  room.tokens.set(token, p.id);
  room.runner.changed();
  return { code: room.code, token };
}
function push(room) {
  const now = Date.now();
  for (const [id, set] of room.streams) {
    const p = room.game.p(id);
    const data = p && !p.out ? room.game.view(id, now) : { gone: true };
    data.code = room.code;
    const msg = 'data: ' + JSON.stringify(data) + '\n\n';
    for (const res of set) res.write(msg);
  }
}
function findRoom(code) {
  const room = rooms.get(String(code || '').trim().toUpperCase());
  if (!room) throw new Error('No room with that code');
  room.touched = Date.now();
  return room;
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', (d) => { s += d; if (s.length > 4000) { reject(new Error('Too big')); req.destroy(); } });
    req.on('end', () => { try { const b = JSON.parse(s || '{}'); resolve(b && typeof b === 'object' ? b : {}); } catch (e) { reject(new Error('Bad request')); } });
    req.on('error', reject);
  });
}
function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
const FILES = { '/': ['index.html', 'text/html; charset=utf-8'], '/game.js': ['game.js', 'text/javascript; charset=utf-8'] };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && FILES[url.pathname]) {
      const [file, type] = FILES[url.pathname];
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
      return fs.createReadStream(path.join(__dirname, file)).pipe(res);
    }
    if (req.method === 'GET' && url.pathname === '/api/events') return events(url, req, res);
    if (req.method !== 'POST') return json(res, 404, { error: 'Not found' });
    const b = await readBody(req);
    if (url.pathname === '/api/create') {
      if (!String(b.name || '').trim()) throw new Error('Enter your name first');
      return json(res, 200, seat(newRoom(), b.name));
    }
    if (url.pathname === '/api/join') return json(res, 200, seat(findRoom(b.code), b.name));
    if (url.pathname === '/api/act') {
      const room = findRoom(b.code);
      const id = room.tokens.get(b.token);
      if (!id) throw new Error('You are not in this room');
      room.runner.act(id, b.a);
      return json(res, 200, { ok: true });
    }
    if (url.pathname === '/api/ping') return json(res, 200, { ok: true });
    json(res, 404, { error: 'Not found' });
  } catch (e) {
    if (!res.headersSent) json(res, 400, { error: e.message });
  }
});

function events(url, req, res) {
  const room = rooms.get(String(url.searchParams.get('code') || ''));
  const id = room && room.tokens.get(url.searchParams.get('token'));
  const p = id && room.game.p(id);
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
  if (!p || p.out) { res.end('data: {"gone":true}\n\n'); return; }
  if (!room.streams.has(id)) room.streams.set(id, new Set());
  const set = room.streams.get(id);
  set.add(res);
  room.touched = Date.now();
  p.connected = true;
  push(room);
  const beat = setInterval(() => res.write(': hi\n\n'), 20000);
  req.on('close', () => {
    clearInterval(beat);
    set.delete(res);
    if (!set.size) { room.streams.delete(id); p.connected = false; push(room); }
  });
}

setInterval(() => {
  for (const [code, room] of rooms) {
    if (Date.now() - room.touched > ROOM_LIFE_MS) {
      room.runner.stop();
      for (const set of room.streams.values()) for (const r of set) r.end('data: {"gone":true}\n\n');
      rooms.delete(code);
    }
  }
}, 10 * 60 * 1000).unref();

server.listen(PORT, () => console.log('Kaboo is running on port ' + PORT));
