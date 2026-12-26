'use strict';
/*
 * Servidor da Tavola: salas por codigo + hospedagem do build Web.
 * Sem dependencias obrigatorias. Uso: node server.js [--port 8080] [--web pasta-do-build]
 *
 * O servidor nao conhece as regras: so repassa mensagens entre o anfitriao da
 * mesa (que decide tudo) e os jogadores. Por isso qualquer aparelho hospeda,
 * inclusive o navegador, que nao pode abrir portas.
 *
 * Cliente -> servidor                  Servidor -> cliente
 *   {op:'host', name, token?, code?}     {op:'room', code, id, token}
 *   {op:'join', code, name, token?}      {op:'joined', code, id, token, hostOnline}
 *   {op:'to', id, data}  (anfitriao)     {op:'msg', from, data}
 *   {op:'all', data}     (anfitriao)     {op:'peer', id, name, online} (ao anfitriao)
 *   {op:'msg', data}     (jogador)       {op:'host', online} | {op:'error', code, text}
 *   {op:'kick', id}      (anfitriao)
 *   {op:'meta', meta}    (anfitriao)     dados para a lista de mesas abertas
 *   {op:'list'}                          {op:'tables', tables:[...]}
 *   {op:'ia'}                            {op:'ia', on}   ha narrador por IA neste servidor?
 *   {op:'ia', n, brief}                  {op:'ia', n, reply}   reply null = use o narrador do jogo
 *
 * O lugar de cada pessoa vem do proprio token: o mesmo token devolve o mesmo
 * lugar mesmo que o servidor tenha reiniciado. O anfitriao tambem recupera o
 * codigo antigo se ele estiver livre, entao uma turma usa sempre o mesmo codigo.
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { createTeller } = require('./narrador.js');

const MAX_MSG = 1 << 20;        // 1 MiB por mensagem
const MAX_PEERS = 16;          // pessoas na mesa, contando o anfitriao
const MAX_SEATS = 64;           // lugares lembrados, inclusive ausentes
const MAX_LIST = 60;
const MAX_ROOMS = 5000;
const ROOM_TTL = 10 * 60e3;     // tempo para o anfitriao voltar
const RATE = 60;                // mensagens por segundo (rajada de 2x)
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sem 0/O, 1/I/L

function createServer(opts = {}) {
  const web = opts.web ? path.resolve(opts.web) : null;
  const ttl = opts.ttl || ROOM_TTL;
  const rooms = new Map();
  const conns = new Set();
  const teller = opts.teller || createTeller();

  const newCode = () => {
    let c;
    do c = Array.from({ length: 6 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join(''); while (rooms.has(c));
    return c;
  };
  const token = () => crypto.randomBytes(24).toString('base64url');
  const good = (t) => typeof t === 'string' && /^[\w-]{16,100}$/.test(t);
  const seatOf = (t) => 'p' + crypto.createHash('sha256').update(t).digest('hex').slice(0, 12);
  const same = (a, b) => typeof a === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const clean = (s) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 40) : '') || 'Visitante';
  const slug = (s) => (typeof s === 'string' && /^[\w-]{1,40}$/.test(s) ? s : '');
  function setMeta(r, m) {
    if (!m || typeof m !== 'object') return;
    r.meta = {
      title: typeof m.title === 'string' ? m.title.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 60) : '',
      by: clean(m.by), system: slug(m.system), scenario: typeof m.scenario === 'string' && /^[\w:-]{1,90}$/.test(m.scenario) ? m.scenario : '', gm: !!m.gm, playing: !!m.playing,
    };
    r.public = !!m.public;
    r.locked = !!m.locked;
    r.seats = Math.min(MAX_PEERS, Math.max(2, m.seats | 0 || MAX_PEERS));
  }
  const present = (r) => { let n = 1; for (const q of r.peers.values()) if (q.conn) n++; return n; };

  // ------------------------------------------------------------ WebSocket
  class Conn {
    constructor(sock, ip) {
      this.sock = sock;
      this.ip = ip;
      this.asking = false;
      this.buf = Buffer.alloc(0);
      this.parts = [];
      this.partLen = 0;
      this.alive = true;
      this.open = true;
      this.room = null;
      this.id = null;
      this.credit = RATE * 2;
      this.last = Date.now();
      sock.setNoDelay(true);
      sock.on('data', (d) => this.feed(d));
      sock.on('close', () => this.gone());
      sock.on('error', () => sock.destroy());
      conns.add(this);
    }
    frame(op, data) {
      if (!this.open || this.sock.destroyed) return;
      const n = data.length;
      const head = n < 126 ? Buffer.from([0x80 | op, n]) : n < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
      if (n >= 126) {
        head[0] = 0x80 | op;
        if (n < 65536) { head[1] = 126; head.writeUInt16BE(n, 2); } else { head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
      }
      // cliente lento demais: melhor cair e reconectar que acumular memoria
      if (this.sock.writableLength > 8 * MAX_MSG) return this.sock.destroy();
      this.sock.write(Buffer.concat([head, data]));
    }
    send(obj) { this.frame(1, Buffer.from(JSON.stringify(obj))); }
    fail(code, text) { this.send({ op: 'error', code, text }); }
    close(status = 1000) {
      if (!this.open) return;
      const b = Buffer.alloc(2);
      b.writeUInt16BE(status);
      this.frame(8, b);
      this.open = false;
      this.sock.end();
      setTimeout(() => this.sock.destroy(), 2000).unref();
    }
    feed(d) {
      this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
      while (this.open) {
        const b = this.buf;
        if (b.length < 2) return;
        const fin = b[0] & 0x80, op = b[0] & 15;
        let n = b[1] & 127, p = 2;
        if (b[0] & 0x70 || !(b[1] & 0x80)) return this.close(1002); // cliente precisa mascarar
        if (n === 126) { if (b.length < 4) return; n = b.readUInt16BE(2); p = 4; }
        else if (n === 127) { if (b.length < 10) return; const big = b.readBigUInt64BE(2); if (big > BigInt(MAX_MSG)) return this.close(1009); n = Number(big); p = 10; }
        if (n > MAX_MSG || this.partLen + n > MAX_MSG) return this.close(1009);
        if (op >= 8 && (n > 125 || !fin)) return this.close(1002);
        if (b.length < p + 4 + n) return;
        const mask = b.subarray(p, p + 4), body = Buffer.from(b.subarray(p + 4, p + 4 + n));
        for (let i = 0; i < n; i++) body[i] ^= mask[i & 3];
        this.buf = b.subarray(p + 4 + n);
        if (op === 8) return this.close();
        else if (op === 9) this.frame(10, body);
        else if (op === 10) this.alive = true;
        else if (op <= 2) {
          if ((op === 0) !== (this.parts.length > 0)) return this.close(1002);
          this.parts.push(body);
          this.partLen += n;
          if (fin) {
            const text = Buffer.concat(this.parts).toString('utf8');
            this.parts = [];
            this.partLen = 0;
            this.message(text);
          }
        } else return this.close(1002);
      }
    }
    message(text) {
      const now = Date.now();
      this.credit = Math.min(RATE * 2, this.credit + ((now - this.last) / 1000) * RATE);
      this.last = now;
      this.alive = true;
      if (--this.credit < 0) return this.close(1008);
      let m;
      try { m = JSON.parse(text); } catch { return this.fail('formato', 'Mensagem inválida.'); }
      if (!m || typeof m !== 'object') return this.fail('formato', 'Mensagem inválida.');
      handle(this, m);
    }
    gone() {
      if (!conns.delete(this)) return;
      this.open = false;
      const r = this.room;
      if (!r) return;
      if (r.host.conn === this) {
        r.host.conn = null;
        r.expires = Date.now() + ttl;
        for (const q of r.peers.values()) if (q.conn) q.conn.send({ op: 'host', online: false });
      } else {
        const q = r.peers.get(this.id);
        if (q && q.conn === this) { q.conn = null; if (r.host.conn) r.host.conn.send({ op: 'peer', id: q.id, name: q.name, online: false }); }
      }
    }
  }

  // ------------------------------------------------------------ salas
  function attach(conn, room, seat) {
    const old = seat.conn;
    seat.conn = conn;
    conn.room = room;
    conn.id = seat.id;
    if (old && old !== conn) old.close(4001); // mesmo jogador em outra aba
  }
  function handle(c, m) {
    if (m.op === 'ping') return c.send({ op: 'pong' });
    if (m.op === 'ia') {
      if (!m.brief) return c.send({ op: 'ia', on: teller.on() });
      const n = m.n | 0;
      if (c.asking) return c.send({ op: 'ia', n, reply: null });
      c.asking = true;
      teller.tell(m.brief, c.ip).catch(() => null).then((reply) => { c.asking = false; c.send({ op: 'ia', n, reply }); });
      return;
    }
    if (m.op === 'list') {
      const now = Date.now(), tables = [];
      for (const r of rooms.values()) {
        if (!r.public || r.locked || !r.host.conn) continue;
        tables.push({ code: r.code, ...r.meta, players: present(r), seats: r.seats, minutes: Math.floor((now - r.born) / 60e3) });
      }
      // primeiro quem ainda tem lugar e nao comecou
      tables.sort((a, b) => (a.players >= a.seats) - (b.players >= b.seats) || a.playing - b.playing || a.minutes - b.minutes);
      return c.send({ op: 'tables', tables: tables.slice(0, MAX_LIST) });
    }
    if (m.op === 'host') {
      if (c.room) return c.fail('estado', 'Você já está em uma mesa.');
      const prev = typeof m.code === 'string' ? rooms.get(m.code.toUpperCase()) : null;
      if (prev && same(m.token, prev.host.token)) {
        attach(c, prev, prev.host);
        setMeta(prev, m.meta);
        c.send({ op: 'room', code: prev.code, id: 'host', token: prev.host.token });
        for (const q of prev.peers.values()) { c.send({ op: 'peer', id: q.id, name: q.name, online: !!q.conn }); if (q.conn) q.conn.send({ op: 'host', online: true }); }
        return;
      }
      if (rooms.size >= MAX_ROOMS) return c.fail('cheio', 'Servidor lotado. Tente mais tarde.');
      const want = typeof m.code === 'string' ? m.code.toUpperCase() : '';
      const back = !prev && good(m.token) && want.length === 6 && [...want].every((x) => ALPHABET.includes(x));
      const r = { code: back ? want : newCode(), host: { id: 'host', token: back ? m.token : token(), conn: null }, peers: new Map(), banned: new Set(), born: Date.now(), expires: 0, seats: MAX_PEERS, public: false, locked: false, meta: {} };
      setMeta(r, m.meta);
      rooms.set(r.code, r);
      attach(c, r, r.host);
      return c.send({ op: 'room', code: r.code, id: 'host', token: r.host.token });
    }
    if (m.op === 'join') {
      if (c.room) return c.fail('estado', 'Você já está em uma mesa.');
      const r = typeof m.code === 'string' ? rooms.get(m.code.trim().toUpperCase()) : null;
      if (!r) return c.fail('sala', 'Mesa não encontrada. Confira o código.');
      const tk = good(m.token) ? m.token : token(), id = seatOf(tk);
      if (r.banned.has(id)) return c.fail('fora', 'Você foi removido desta mesa.');
      let q = r.peers.get(id);
      if (!q) {
        if (r.locked) return c.fail('fechada', 'Esta mesa não aceita novos jogadores agora.');
        if (present(r) >= r.seats) return c.fail('cheio', 'Esta mesa está cheia.');
        if (r.peers.size >= MAX_SEATS) for (const o of r.peers.values()) if (!o.conn) { r.peers.delete(o.id); break; }
        q = { id, token: tk, name: '', conn: null };
        r.peers.set(id, q);
      }
      q.name = clean(m.name);
      attach(c, r, q);
      c.send({ op: 'joined', code: r.code, id: q.id, token: q.token, hostOnline: !!r.host.conn });
      if (r.host.conn) r.host.conn.send({ op: 'peer', id: q.id, name: q.name, online: true });
      return;
    }
    const r = c.room;
    if (!r) return c.fail('estado', 'Entre em uma mesa primeiro.');
    const isHost = r.host.conn === c;
    if (m.op === 'msg' && !isHost) {
      if (!r.host.conn) return c.fail('host', 'O anfitrião está desconectado.');
      return r.host.conn.send({ op: 'msg', from: c.id, data: m.data });
    }
    if (isHost && m.op === 'to') { const q = r.peers.get(m.id); if (q && q.conn) q.conn.send({ op: 'msg', from: 'host', data: m.data }); return; }
    if (isHost && m.op === 'all') { for (const q of r.peers.values()) if (q.conn) q.conn.send({ op: 'msg', from: 'host', data: m.data }); return; }
    if (isHost && m.op === 'meta') return setMeta(r, m.meta);
    if (isHost && m.op === 'kick') { const q = r.peers.get(m.id); if (q) { r.peers.delete(q.id); if (r.banned.size < 500) r.banned.add(q.id); if (q.conn) { q.conn.fail('fora', 'Você saiu da mesa.'); q.conn.close(4003); } } return; }
    c.fail('op', 'Operação não permitida.');
  }

  // ------------------------------------------------------------ HTTP
  const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
  const server = http.createServer((req, res) => {
    // isolamento exigido pelo WebAssembly com threads
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const end = (code, text) => { res.statusCode = code; res.setHeader('Content-Type', 'text/plain; charset=utf-8'); res.end(text); };
    if (req.method !== 'GET' && req.method !== 'HEAD') return end(405, 'Método não permitido');
    let url;
    try { url = decodeURIComponent(req.url.split('?')[0]); } catch { return end(400, 'Endereço inválido'); }
    if (url === '/saude') return end(200, JSON.stringify({ ok: true, rooms: rooms.size, conns: conns.size, ia: teller.on() }));
    if (!web) return end(404, 'Servidor de salas da Tavola. Use --web para hospedar o jogo.');
    let file = path.join(web, path.normalize(url));
    if (file !== web && !file.startsWith(web + path.sep)) return end(403, 'Proibido');
    if (url.endsWith('/')) file = path.join(file, 'index.html');
    const ext = path.extname(file).toLowerCase();
    // usa o .br gerado pelo empacotador quando o navegador aceita
    const packed = fs.existsSync(file + '.br'), plain = fs.existsSync(file);
    const br = packed && !req.headers.range && /\bbr\b/.test(req.headers['accept-encoding'] || '');
    // publicado so com o .br: quem nao aceita recebe descomprimido na hora
    const open = packed && !plain && !br;
    fs.stat(br || open ? file + '.br' : file, (err, st) => {
      if (err || !st.isFile()) return end(404, 'Não encontrado');
      res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
      if (!open) res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Vary', 'Accept-Encoding');
      // o navegador guarda tudo e so pergunta se mudou: nao baixa o jogo de novo nem mistura versoes
      const tag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}${br ? '-br' : ''}"`;
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('ETag', tag);
      if ((req.headers['if-none-match'] || '').split(/,\s*/).some((t) => t.replace(/^W\//, '') === tag)) { res.statusCode = 304; return res.end(); }
      if (br) res.setHeader('Content-Encoding', 'br');
      if (open) {
        if (req.method === 'HEAD') return res.end();
        return fs.createReadStream(file + '.br').on('error', () => res.destroy()).pipe(zlib.createBrotliDecompress()).on('error', () => res.destroy()).pipe(res);
      }
      let start = 0, stop = st.size - 1;
      // o navegador guardou pedacos de outra versao (If-None-Match ou If-Range que nao bate): vai o arquivo inteiro,
      // senao ele emenda o velho com o novo e o jogo nao abre
      const same = !req.headers['if-none-match'] && (!req.headers['if-range'] || req.headers['if-range'].trim() === tag);
      const rg = same && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (rg && (rg[1] || rg[2])) {
        if (rg[1]) { start = +rg[1]; if (rg[2]) stop = Math.min(stop, +rg[2]); } else start = Math.max(0, st.size - +rg[2]);
        if (start > stop) { res.setHeader('Content-Range', 'bytes */' + st.size); return end(416, 'Intervalo inválido'); }
        res.statusCode = 206;
        res.setHeader('Content-Range', `bytes ${start}-${stop}/${st.size}`);
      }
      res.setHeader('Content-Length', Math.max(0, stop - start + 1));
      if (req.method === 'HEAD' || st.size === 0) return res.end();
      fs.createReadStream(br ? file + '.br' : file, { start, end: stop }).on('error', () => res.destroy()).pipe(res);
    });
  });
  server.on('upgrade', (req, sock, head) => {
    const key = req.headers['sec-websocket-key'];
    if ((req.headers.upgrade || '').toLowerCase() !== 'websocket' || !key || req.headers['sec-websocket-version'] !== '13') return sock.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    // o WebSocket do Unreal exige que um subprotocolo pedido seja confirmado
    const proto = (req.headers['sec-websocket-protocol'] || '').split(',')[0].trim();
    const line = /^[\w.+-]{1,60}$/.test(proto) ? `Sec-WebSocket-Protocol: ${proto}\r\n` : '';
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${line}\r\n`);
    // atras da hospedagem, o endereco real vem no cabecalho dela
    const c = new Conn(sock, String(req.headers['cf-connecting-ip'] || (req.headers['x-forwarded-for'] || '').split(',')[0] || req.socket.remoteAddress || '').trim().slice(0, 60));
    if (head.length) c.feed(head);
  });

  const beat = setInterval(() => {
    for (const c of conns) { if (!c.alive) { c.sock.destroy(); continue; } c.alive = false; c.frame(9, Buffer.alloc(0)); }
    const now = Date.now();
    for (const r of rooms.values()) if (!r.host.conn && now > r.expires) { rooms.delete(r.code); for (const q of r.peers.values()) if (q.conn) { q.conn.fail('sala', 'A mesa foi encerrada.'); q.conn.close(); } }
  }, opts.beat || 20e3);
  server.on('close', () => { clearInterval(beat); for (const c of conns) c.sock.destroy(); });
  /** Derruba as conexoes e encerra; close() sozinho espera todo mundo sair. */
  server.stop = () => { for (const c of conns) c.sock.destroy(); server.close(); };
  server.rooms = rooms;
  return server;
}

module.exports = { createServer };

if (require.main === module) {
  const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
  const port = +(arg('--port', process.env.PORT || 8080));
  createServer({ web: arg('--web', null) }).listen(port, () => console.log(`Tavola: http://localhost:${port} | salas em ws://localhost:${port}`));
}
