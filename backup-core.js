'use strict';
/* =====================================================================
   BACKUP CORE (01-01-2027) — the engine shared by the server (backup-server.js) and the fresh-server recovery
   script (scripts/boss-restore.js). Node's own modules only: zlib, crypto, https — nothing that compiles.

   ONE BACKUP FILE (.bossbak)
     "BOSSBAK1"                       8 bytes
     header length                    4 bytes, big-endian
     header JSON (readable)           {v, id, kind: full|diff, base, createdAt, keyId, salt, iv, app}
     AES-256-GCM ciphertext           of gzip(archive); the header is the authenticated data, so it cannot be altered
     GCM tag                          16 bytes
   The key: HKDF-SHA256(master key, salt) — the master key is the RECOVERY KEY, kept on the server outside the
   data and outside every backup, and written down by the administrator. Without it a backup cannot be read.

   THE ARCHIVE (inside, before gzip)
     per entry: one JSON line {p: path, n: bytes} and then the bytes
     last:      {end: true, manifest: {...}} — every entry's path, size, sha256 (and whether this file holds it)
   Paths:  store/<key>   one BOSS store (the text data.json holds for it) — taken from memory at one moment
           data/<file>   every other file of the data folder (users.db as a consistent SQLite copy)
           media/<file>  the media folder (training videos, documents waiting for OneDrive)
   A DIFFERENTIAL backup holds only what changed since its full backup; its manifest still lists everything, so
   full + differential gives the whole state, deletions included.
   ===================================================================== */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { pipeline } = require('stream/promises');
const { Readable, Transform, Writable } = require('stream');

const MAGIC = Buffer.from('BOSSBAK1');
const FORMAT = 1;
const TAG_LEN = 16;

/* ---------------------------------------------------------------- keys */
function newMasterKey() { return crypto.randomBytes(32); }
/* The recovery key as people write it: BOSS1-xxxx-xxxx-… (base32, no look-alike letters), and back. */
const B32 = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function keyToText(buf) {
  let bits = '', out = '';
  for (const b of buf) bits += b.toString(2).padStart(8, '0');
  for (let i = 0; i < bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
  const sum = crypto.createHash('sha256').update(buf).digest()[0];
  out += B32[sum & 31];
  return 'BOSS1-' + out.match(/.{1,4}/g).join('-');
}
function textToKey(text) {
  const s = String(text || '').toUpperCase().replace(/^BOSS1-/, '').replace(/[^A-Z0-9]/g, '');
  if (s.length !== 53) throw new Error('That is not a BOSS recovery key (it should start BOSS1- and have 53 letters and digits after it).');
  let bits = '';
  for (const ch of s.slice(0, 52)) { const v = B32.indexOf(ch); if (v < 0) throw new Error('The recovery key has a character it cannot have: ' + ch); bits += v.toString(2).padStart(5, '0'); }
  const buf = Buffer.alloc(32);
  for (let i = 0; i < 32; i++) buf[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  if (B32[crypto.createHash('sha256').update(buf).digest()[0] & 31] !== s[52]) throw new Error('The recovery key has a typing mistake (its check letter does not match).');
  return buf;
}
function keyId(master) { return crypto.createHash('sha256').update('boss-backup-key-id').update(master).digest('hex').slice(0, 16); }
function fileKey(master, salt) { return Buffer.from(crypto.hkdfSync('sha256', master, salt, Buffer.from('boss-backup-v1'), 32)); }

/* ------------------------------------------------------- QuickXorHash */
/* Microsoft's QuickXorHash, the hash OneDrive reports for every file (file.hashes.quickXorHash): an upload is
   only called good when OneDrive's hash of what it stored equals ours of what we sent. */
class QuickXor {
  constructor() { this.cells = [0n, 0n, 0n]; this.shift = 0; this.len = 0; }
  update(buf) {
    const W = 160, M64 = (1n << 64n) - 1n;
    const n = buf.length;
    let idx = Math.floor(this.shift / 64), off = this.shift % 64;
    const it = Math.min(n, W);
    for (let i = 0; i < it; i++) {
      const last = idx === 2, bitsIn = last ? 32 : 64;
      let x = 0;
      for (let j = i; j < n; j += W) x ^= buf[j];
      const xb = BigInt(x);
      if (off <= bitsIn - 8) this.cells[idx] = (this.cells[idx] ^ (xb << BigInt(off))) & M64;
      else {
        const i2 = last ? 0 : idx + 1, low = bitsIn - off;
        this.cells[idx] = (this.cells[idx] ^ (xb << BigInt(off))) & M64;
        this.cells[i2] = (this.cells[i2] ^ (xb >> BigInt(low))) & M64;
      }
      off += 11;
      while (off >= bitsIn) { idx = last ? 0 : idx + 1; off -= bitsIn; }
    }
    this.shift = (this.shift + 11 * (n % W)) % W;
    this.len += n;
    return this;
  }
  digest() {
    const out = Buffer.alloc(20);
    out.writeBigUInt64LE(this.cells[0], 0);
    out.writeBigUInt64LE(this.cells[1], 8);
    const c2 = Buffer.alloc(8); c2.writeBigUInt64LE(this.cells[2], 0); c2.copy(out, 16, 0, 4);
    const lb = Buffer.alloc(8); lb.writeBigUInt64LE(BigInt(this.len), 0);
    for (let i = 0; i < 8; i++) out[12 + i] ^= lb[i];
    return out.toString('base64');
  }
}

/* ---------------------------------------------------------- writing */
/* A store's text in pieces, never cutting a character in two. */
function* textPieces(s, size) {
  for (let a = 0; a < s.length;) {
    let b = Math.min(s.length, a + size);
    if (b < s.length) { const c = s.charCodeAt(b - 1); if (c >= 0xd800 && c <= 0xdbff) b--; }
    yield Buffer.from(s.slice(a, b), 'utf8');
    a = b;
  }
}
function sha256Text(s) { const h = crypto.createHash('sha256'); for (const p of textPieces(s, 1 << 20)) h.update(p); return h.digest('hex'); }
async function sha256File(file) {
  const h = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), new Writable({ write(c, e, cb) { h.update(c); cb(); } }));
  return h.digest('hex');
}
/* Every file under a folder, as relative paths with size and time. */
async function walk(dir, skip) {
  const out = [];
  async function go(rel) {
    let items = [];
    try { items = await fsp.readdir(path.join(dir, rel), { withFileTypes: true }); } catch (e) { return; }
    for (const it of items) {
      const r = rel ? rel + '/' + it.name : it.name;
      if (skip && skip(r, it)) continue;
      if (it.isDirectory()) await go(r);
      else if (it.isFile()) {
        try { const st = await fsp.stat(path.join(dir, r)); out.push({ rel: r, size: st.size, mtime: Math.floor(st.mtimeMs) }); } catch (e) { /* gone */ }
      }
    }
  }
  await go('');
  return out;
}

/* The entries of one backup, produced one at a time (an async generator of Buffers: the archive). `plan` is a
   list of {p, kind: 'text'|'file', text?, file?, size?, mtime?}; `base` the full backup's manifest entries when
   this is a differential one. */
async function* archive(plan, base, meta, progress) {
  const baseMap = new Map(((base && base.entries) || []).map((e) => [e.p, e]));
  const entries = [];
  let done = 0;
  for (const it of plan) {
    done++;
    if (progress && done % 25 === 0) progress(done / plan.length);
    if (it.kind === 'text') {
      const h = sha256Text(it.text), n = Buffer.byteLength(it.text, 'utf8');
      const was = baseMap.get(it.p), inc = !base || !was || was.h !== h;
      entries.push({ p: it.p, n, h, inc });
      if (!inc) continue;
      yield Buffer.from(JSON.stringify({ p: it.p, n }) + '\n');
      for (const piece of textPieces(it.text, 1 << 20)) yield piece;
      continue;
    }
    /* a file: unchanged since the full backup when its size and time are the same (big media is not re-read) */
    const was = baseMap.get(it.p);
    if (base && was && was.n === it.size && was.m === it.mtime) { entries.push({ p: it.p, n: it.size, h: was.h, m: it.mtime, inc: false }); continue; }
    if (base && was && was.n === it.size) {
      let h0 = null; try { h0 = await sha256File(it.file); } catch (e) { continue; }
      if (h0 === was.h) { entries.push({ p: it.p, n: it.size, h: h0, m: it.mtime, inc: false }); continue; }
    }
    /* copied exactly `size` bytes as they are read; a file that shrinks meanwhile is padded and noted */
    let fd;
    try { fd = await fsp.open(it.file, 'r'); } catch (e) { continue; }
    try {
      const st = await fd.stat(); const n = st.size;
      yield Buffer.from(JSON.stringify({ p: it.p, n }) + '\n');
      const h = crypto.createHash('sha256');
      let at = 0; const buf = Buffer.alloc(1 << 20);
      while (at < n) {
        const { bytesRead } = await fd.read(buf, 0, Math.min(buf.length, n - at), at);
        let piece;
        if (!bytesRead) { piece = Buffer.alloc(n - at); }           // shrank while read: padded, the hash says what was kept
        else piece = Buffer.from(buf.subarray(0, bytesRead));
        h.update(piece); at += piece.length; yield piece;
      }
      entries.push({ p: it.p, n, h: h.digest('hex'), m: Math.floor(st.mtimeMs), inc: true });
    } finally { await fd.close(); }
  }
  const manifest = Object.assign({ format: FORMAT, entries }, meta || {});
  yield Buffer.from(JSON.stringify({ end: true, manifest }) + '\n');
  if (progress) progress(1);
  return manifest;
}

/* Hashes of whatever passes through (the finished file: sha256 for us, QuickXorHash for OneDrive). */
function hasher() {
  const sha = crypto.createHash('sha256'), qx = new QuickXor();
  let size = 0;
  const t = new Transform({ transform(c, e, cb) { sha.update(c); qx.update(c); size += c.length; cb(null, c); } });
  t.result = () => ({ sha256: sha.digest('hex'), quickXor: qx.digest(), size });
  return t;
}

/* Writes one encrypted backup file from the archive generator. Returns {header, sha256, quickXor, size, manifest}. */
async function writeBackup(outFile, master, header, gen) {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const head = Object.assign({ v: FORMAT }, header, { keyId: keyId(master), salt: salt.toString('base64'), iv: iv.toString('base64'), cipher: 'aes-256-gcm', zip: 'gzip' });
  const hb = Buffer.from(JSON.stringify(head));
  const cipher = crypto.createCipheriv('aes-256-gcm', fileKey(master, salt), iv);
  cipher.setAAD(hb);
  const h = hasher();
  const out = fs.createWriteStream(outFile, { mode: 0o600 });
  const pre = Buffer.concat([MAGIC, Buffer.from([hb.length >>> 24, (hb.length >>> 16) & 255, (hb.length >>> 8) & 255, hb.length & 255]), hb]);
  h.write(pre);                                   // the readable header goes first, not encrypted; then the pipeline
  let manifest = null;
  const src = Readable.from((async function* () { manifest = yield* gen; })());
  const tail = new Transform({ transform(c, e, cb) { cb(null, c); }, flush(cb) { cipher.final(); this.push(cipher.getAuthTag()); cb(); } });
  /* cipher.final() returns nothing for GCM; the tag follows the last ciphertext */
  await pipeline(src, zlib.createGzip({ level: 6 }), new Transform({ transform(c, e, cb) { cb(null, cipher.update(c)); } }), tail, h, out);
  const r = h.result();
  return Object.assign({ header: head, manifest }, r);
}

/* ---------------------------------------------------------- reading */
async function readHeader(file) {
  const fd = await fsp.open(file, 'r');
  try {
    const st = await fd.stat();
    const pre = Buffer.alloc(12); await fd.read(pre, 0, 12, 0);
    if (!pre.subarray(0, 8).equals(MAGIC)) throw new Error('This is not a BOSS backup file.');
    const len = pre.readUInt32BE(8);
    if (len > 1 << 20) throw new Error('The backup header is damaged.');
    const hb = Buffer.alloc(len); await fd.read(hb, 0, len, 12);
    const tag = Buffer.alloc(TAG_LEN); await fd.read(tag, 0, TAG_LEN, st.size - TAG_LEN);
    return { header: JSON.parse(hb.toString('utf8')), hb, tag, start: 12 + len, end: st.size - TAG_LEN, size: st.size };
  } finally { await fd.close(); }
}
/* Decrypts, unzips and reads one backup, handing each entry to onEntry(p, n, stream-of-bytes) — or, without
   onEntry, only checks it. Every entry's sha256 is checked against the manifest, and the GCM tag proves the file
   was not altered (wrong key: refused). Returns the manifest. */
async function readBackup(file, master, onEntry) {
  const hd = await readHeader(file);
  if (hd.header.v > FORMAT) throw new Error('This backup was made by a newer BOSS (format ' + hd.header.v + '); update BOSS first.');
  if (hd.header.keyId !== keyId(master)) throw new Error('This backup was encrypted with a different recovery key (key ' + hd.header.keyId + ').');
  const d = crypto.createDecipheriv('aes-256-gcm', fileKey(master, Buffer.from(hd.header.salt, 'base64')), Buffer.from(hd.header.iv, 'base64'));
  d.setAAD(hd.hb); d.setAuthTag(hd.tag);
  let manifest = null; const seen = new Map();
  let buf = Buffer.alloc(0), cur = null, left = 0, hash = null, sink = null;
  const parser = new Writable({
    async write(chunk, enc, cb) {
      try {
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        while (buf.length) {
          if (cur) {
            const take = Math.min(left, buf.length), piece = buf.subarray(0, take);
            hash.update(piece);
            if (sink && !sink.write(piece)) await new Promise((z) => sink.once('drain', z));
            buf = buf.subarray(take); left -= take;
            if (!left) { if (sink) await new Promise((z, f) => { sink.end(); sink.once('finish', z); sink.once('error', f); }); seen.set(cur.p, { n: cur.n, h: hash.digest('hex') }); cur = null; sink = null; }
            continue;
          }
          const nl = buf.indexOf(10); if (nl < 0) break;
          const line = JSON.parse(buf.subarray(0, nl).toString('utf8')); buf = buf.subarray(nl + 1);
          if (line.end) { manifest = line.manifest; continue; }
          cur = line; left = line.n; hash = crypto.createHash('sha256');
          sink = onEntry ? await onEntry(line.p, line.n) : null;
          if (!left) { if (sink) sink.end(); seen.set(cur.p, { n: 0, h: hash.digest('hex') }); cur = null; sink = null; }
        }
        cb();
      } catch (e) { cb(e); }
    },
  });
  await pipeline(fs.createReadStream(file, { start: hd.start, end: hd.end - 1 }), d, zlib.createGunzip(), parser);
  if (!manifest) throw new Error('The backup ends early — its list of contents is missing.');
  for (const e of manifest.entries) {
    if (!e.inc) continue;
    const s = seen.get(e.p);
    if (!s || s.h !== e.h || s.n !== e.n) throw new Error('The backup is damaged: ' + e.p + ' does not match its checksum.');
  }
  return { header: hd.header, manifest };
}

/* Extracts a backup chain (a full backup, then optionally its differential) into a staging folder:
   staging/store/<key>, staging/data/…, staging/media/…; returns the final manifest. Paths are checked so nothing
   is written outside the staging folder. */
async function extractChain(files, master, staging) {
  await fsp.mkdir(staging, { recursive: true });
  const safe = (p) => { const f = path.resolve(staging, p); if (!f.startsWith(path.resolve(staging) + path.sep)) throw new Error('A path in the backup points outside it: ' + p); return f; };
  let last = null, first = null;
  for (const file of files) {
    const r = await readBackup(file, master, async (p) => { const f = safe(p); await fsp.mkdir(path.dirname(f), { recursive: true }); return fs.createWriteStream(f); });
    if (!first) first = r;
    if (last && r.header.base !== last.header.id) throw new Error('The differential backup does not belong to that full backup.');
    last = r;
  }
  /* the final state: every path in the last manifest, nothing else */
  const keep = new Set(last.manifest.entries.map((e) => e.p));
  for (const top of ['store', 'data', 'media']) {
    for (const f of await walk(path.join(staging, top))) if (!keep.has(top + '/' + f.rel)) await fsp.unlink(path.join(staging, top, f.rel));
  }
  for (const e of last.manifest.entries) {
    let st = null; try { st = await fsp.stat(safe(e.p)); } catch (x) { /* missing */ }
    if (!st || st.size !== e.n) throw new Error('After extracting, ' + e.p + ' is missing or the wrong size.');
  }
  return { header: last.header, manifest: last.manifest, full: first.header };
}

/* data.json written from the extracted stores, exactly as BOSS writes it ({"key":"<the store's text>",…}). */
async function composeDataJson(staging, out) {
  const dir = path.join(staging, 'store');
  let names = []; try { names = (await fsp.readdir(dir)).sort(); } catch (e) { /* no stores */ }
  const ws = fs.createWriteStream(out, { mode: 0o600 });
  const w = (s) => new Promise((z) => { if (ws.write(s)) z(); else ws.once('drain', z); });
  await w('{');
  let n = 0;
  for (const name of names) {
    const key = decodeURIComponent(name);
    const text = await fsp.readFile(path.join(dir, name), 'utf8');
    await w((n++ ? ',' : '') + JSON.stringify(key) + ':' + JSON.stringify(text));
  }
  await w('}');
  await new Promise((z, f) => { ws.end(); ws.once('finish', z); ws.once('error', f); });
  return n;
}
/* What a backup says it holds, checked against the extracted copy: every store parses and has the rows the
   manifest recorded; the data folder's users.db opens and passes SQLite's own check. */
async function validateStaging(staging, manifest, opts) {
  const problems = [], counts = {};
  const dir = path.join(staging, 'store');
  for (const e of manifest.entries.filter((x) => x.p.startsWith('store/'))) {
    const key = decodeURIComponent(e.p.slice(6));
    let v;
    try { v = JSON.parse(await fsp.readFile(path.join(dir, e.p.slice(6)), 'utf8')); } catch (x) { problems.push('store ' + key + ' does not parse'); continue; }
    counts[key] = Array.isArray(v) ? v.length : (v && typeof v === 'object' ? Object.keys(v).length : 1);
    const want = manifest.counts && manifest.counts[key];
    if (want !== undefined && want !== counts[key]) problems.push('store ' + key + ' has ' + counts[key] + ' rows, the backup recorded ' + want);
  }
  const need = (opts && opts.required) || ['team', 'clients', 'config'];
  need.forEach((k) => { if (manifest.counts && k in manifest.counts && counts[k] === undefined) problems.push('store ' + k + ' is missing'); });
  const udb = path.join(staging, 'data', 'users.db');
  if (fs.existsSync(udb)) {
    try {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(udb, { readOnly: true });
      const ok = db.prepare('PRAGMA integrity_check').get();
      const users = db.prepare('SELECT COUNT(*) AS n FROM users').get();
      db.close();
      if (!ok || Object.values(ok)[0] !== 'ok') problems.push('users.db failed its integrity check');
      counts['(sign-in accounts)'] = users.n;
    } catch (x) { problems.push('users.db does not open: ' + x.message); }
  }
  if (!(manifest.format <= FORMAT)) problems.push('made by a newer BOSS backup format (' + manifest.format + ')');
  return { ok: !problems.length, problems, counts };
}

/* --------------------------------------------------------- OneDrive */
/* Microsoft Graph with the firm's app registration (client credentials — the same Microsoft 365 connection
   client documents use). The addresses can be pointed elsewhere (CRM_MS_LOGIN_URL / CRM_MS_GRAPH_URL) for tests. */
function graphClient(k, opts) {
  opts = opts || {};
  const LOGIN = String(opts.login || process.env.CRM_MS_LOGIN_URL || 'https://login.microsoftonline.com').replace(/\/+$/, '');
  const GRAPH = String(opts.graph || process.env.CRM_MS_GRAPH_URL || 'https://graph.microsoft.com/v1.0').replace(/\/+$/, '');
  const CHUNK = opts.chunk || 10 * 1024 * 1024;            // a multiple of 320 KiB, as Graph asks
  const sleep = (ms) => new Promise((z) => setTimeout(z, ms));
  const W = opts.waitMs || Number(process.env.CRM_BACKUP_RETRY_MS) || 1000;   // the pause between tries grows from this
  function call(url, o) {
    o = o || {};
    return new Promise((resolve, reject) => {
      const u = new URL(url), lib = u.protocol === 'http:' ? http : https;
      const headers = Object.assign({}, o.headers || {});
      if (o.body !== undefined && headers['Content-Length'] === undefined) headers['Content-Length'] = Buffer.byteLength(o.body);
      const req = lib.request(u, { method: o.method || 'GET', headers, timeout: o.timeout || 120000 }, (res) => {
        if (o.stream && [301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && (o.hops || 0) < 5) {
          res.resume();
          const h = Object.assign({}, o.headers || {}); delete h.Authorization;          // never our token to the file host
          return call(new URL(res.headers.location, url).toString(), Object.assign({}, o, { headers: h, hops: (o.hops || 0) + 1 })).then(resolve, reject);
        }
        if (o.stream && res.statusCode === 200) return resolve({ status: 200, stream: res, headers: res.headers });
        const chunks = []; res.on('data', (d) => chunks.push(d));
        res.on('end', () => { const body = Buffer.concat(chunks).toString('utf8'); let json = null; try { json = JSON.parse(body); } catch (e) { /* not json */ }
          resolve({ status: res.statusCode, json, body, headers: res.headers }); });
      });
      req.on('timeout', () => req.destroy(new Error('Microsoft did not answer in time')));
      req.on('error', reject);
      if (o.body !== undefined) req.write(o.body);
      req.end();
    });
  }
  let tok = { value: '', until: 0 };
  async function token() {
    if (tok.value && tok.until > Date.now() + 60000) return tok.value;
    const body = new URLSearchParams({ client_id: k.client, client_secret: k.secret, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }).toString();
    const r = await call(LOGIN + '/' + encodeURIComponent(k.tenant) + '/oauth2/v2.0/token', { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    if (r.status !== 200 || !r.json || !r.json.access_token) throw new Error('Microsoft refused the sign-in' + (r.json && r.json.error_description ? ': ' + String(r.json.error_description).split('\n')[0] : ' (' + r.status + ')'));
    tok = { value: r.json.access_token, until: Date.now() + (Number(r.json.expires_in) || 3600) * 1000 };
    return tok.value;
  }
  async function g(method, url, body, headers) {
    let fresh = false;
    for (let i = 0; ; i++) {
      const h = Object.assign({ Authorization: 'Bearer ' + await token() }, headers || {});
      let b = body;
      if (body !== undefined && !Buffer.isBuffer(body) && typeof body !== 'string') { b = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
      let r;
      try { r = await call(url, { method, headers: h, body: b }); }
      catch (e) { if (i < 3) { await sleep(1.5 * W * (i + 1)); continue; } throw e; }
      if ((r.status === 401 || r.status === 403) && !fresh) { fresh = true; tok = { value: '', until: 0 }; continue; }
      if ((r.status === 429 || r.status >= 500) && i < 3) { await sleep(Math.min(10000, (Number(r.headers['retry-after']) || 0) * 1000) || 1.5 * W * (i + 1)); continue; }
      return r;
    }
  }
  function fail(r, what) {
    const ms = r.json && r.json.error ? [r.json.error.code, r.json.error.message].filter(Boolean).join(' — ').slice(0, 200) : '';
    return new Error(r.status === 401 || r.status === 403
      ? 'Microsoft refused to ' + what + ': the app registration needs the Files.ReadWrite.All application permission, with admin consent' + (ms ? ' (' + ms + ')' : '') + '.'
      : 'OneDrive could not ' + what + ' (' + r.status + (ms ? ': ' + ms : '') + ').');
  }
  const drive = GRAPH + '/users/' + encodeURIComponent(k.user) + '/drive';
  const enc = (p) => String(p).split('/').map(encodeURIComponent).join('/');
  const folderPath = String(k.folder || 'BOSS Backups').replace(/^\/+|\/+$/g, '');
  let folderId = '';
  async function folder() {
    if (folderId) return folderId;
    let id = 'root';
    for (const part of folderPath.split('/').filter(Boolean)) {
      const at = id === 'root' ? drive + '/root' : drive + '/items/' + encodeURIComponent(id);
      const look = await g('GET', at + ':/' + enc(part) + ':?$select=id,name,folder');
      if (look.status === 200 && look.json && look.json.folder) { id = look.json.id; continue; }
      if (look.status !== 404) throw fail(look, 'open the folder “' + part + '”');
      const mk = await g('POST', at + '/children', { name: part, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' });
      if (mk.status === 200 || mk.status === 201) { id = mk.json.id; continue; }
      if (mk.status === 409) { const again = await g('GET', at + ':/' + enc(part) + ':?$select=id'); if (again.status === 200) { id = again.json.id; continue; } }
      throw fail(mk, 'make the folder “' + part + '”');
    }
    folderId = id;
    return id;
  }
  /* Upload a file in chunks through an upload session; a chunk that fails is sent again (the session says what it
     still expects), so a dropped connection does not start the whole file over. */
  async function upload(file, name, onProgress) {
    const fid = await folder();
    const size = (await fsp.stat(file)).size;
    const s = await g('POST', drive + '/items/' + encodeURIComponent(fid) + ':/' + enc(name) + ':/createUploadSession', { item: { '@microsoft.graph.conflictBehavior': 'replace' } });
    if (s.status !== 200 || !s.json || !s.json.uploadUrl) throw fail(s, 'start uploading ' + name);
    const url = s.json.uploadUrl;
    const fd = await fsp.open(file, 'r');
    try {
      let at = 0, last = null, tries = 0;
      while (at < size) {
        const n = Math.min(CHUNK, size - at), buf = Buffer.alloc(n);
        await fd.read(buf, 0, n, at);
        let r;
        try { r = await call(url, { method: 'PUT', body: buf, headers: { 'Content-Range': 'bytes ' + at + '-' + (at + n - 1) + '/' + size } }); }
        catch (e) { r = { status: 0, error: e }; }
        if ([200, 201, 202].includes(r.status)) {
          tries = 0; last = r;
          const next = r.json && r.json.nextExpectedRanges && r.json.nextExpectedRanges[0];
          at = next ? Number(String(next).split('-')[0]) : at + n;
          if (r.status === 200 || r.status === 201) at = size;
          if (onProgress) onProgress(Math.min(1, at / size));
          continue;
        }
        if (++tries > 5) throw r.error || fail(r, 'upload ' + name);
        await sleep(2 * W * tries);
        const st = await call(url, { method: 'GET' }).catch(() => null);        // where the session stands
        const next = st && st.json && st.json.nextExpectedRanges && st.json.nextExpectedRanges[0];
        if (next) at = Number(String(next).split('-')[0]);
      }
      return last && last.json;
    } finally { await fd.close(); }
  }
  async function putSmall(name, buf) {
    const fid = await folder();
    const r = await g('PUT', drive + '/items/' + encodeURIComponent(fid) + ':/' + enc(name) + ':/content?@microsoft.graph.conflictBehavior=replace', buf, { 'Content-Type': 'application/json' });
    if (r.status === 200 || r.status === 201) return r.json;
    throw fail(r, 'store ' + name);
  }
  async function item(id) {
    const r = await g('GET', drive + '/items/' + encodeURIComponent(id) + '?$select=id,name,size,file,webUrl,parentReference,lastModifiedDateTime,@microsoft.graph.downloadUrl');
    if (r.status === 200) return r.json;
    if (r.status === 404) return null;
    throw fail(r, 'read an item');
  }
  async function list() {
    const fid = await folder();
    let url = drive + '/items/' + encodeURIComponent(fid) + '/children?$top=200&$select=id,name,size,file,webUrl,lastModifiedDateTime';
    const out = [];
    while (url) {
      const r = await g('GET', url);
      if (r.status !== 200) throw fail(r, 'list the backup folder');
      (r.json.value || []).forEach((x) => out.push(x));
      url = r.json['@odata.nextLink'] || '';
    }
    return out;
  }
  async function download(id, file) {
    const r = await call(drive + '/items/' + encodeURIComponent(id) + '/content', { headers: { Authorization: 'Bearer ' + await token() }, stream: true });
    if (r.status !== 200 || !r.stream) throw fail(r, 'download the backup');
    await pipeline(r.stream, fs.createWriteStream(file, { mode: 0o600 }));
  }
  async function readJson(id) {
    const tmp = path.join(require('os').tmpdir(), 'boss-' + crypto.randomBytes(6).toString('hex'));
    try { await download(id, tmp); return JSON.parse(await fsp.readFile(tmp, 'utf8')); } finally { fsp.unlink(tmp).catch(() => {}); }
  }
  async function remove(id) {
    const r = await g('DELETE', drive + '/items/' + encodeURIComponent(id));
    if (r.status === 204 || r.status === 200 || r.status === 404) return true;
    throw fail(r, 'delete the backup');
  }
  return { folder, upload, putSmall, item, list, download, readJson, remove, path: folderPath, user: k.user };
}

/* The file a download gave us, checked against what its sidecar says before anything reads it. */
async function fileHashes(file) {
  const h = hasher();
  await pipeline(fs.createReadStream(file), h, new Writable({ write(c, e, cb) { cb(); } }));
  return h.result();
}

module.exports = { FORMAT, MAGIC, newMasterKey, keyToText, textToKey, keyId, QuickXor, sha256Text, sha256File, walk, archive, writeBackup,
  readHeader, readBackup, extractChain, composeDataJson, validateStaging, graphClient, fileHashes };
