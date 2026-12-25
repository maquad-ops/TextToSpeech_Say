#!/usr/bin/env node
'use strict';
/*
 * server.js — backend per clonare una voce e farle leggere del testo.
 *
 *   node server.js [--config tts.config.pocket-it.json] [--port 3000]
 *   poi apri http://localhost:3000
 *
 * Solo moduli standard di Node. Riusa la sintesi di say.js (llama-tts). La riproduzione è nel browser (Web Audio API).
 * I campioni di voce stanno in ./voce/<nome>.wav (24 kHz, mono, 16 bit)
 * con un'eventuale trascrizione in ./voce/<nome>.txt.
 *
 * API:
 *   GET    /api/voices            elenco voci
 *   POST   /api/voices/:nome      salva un WAV (?text=trascrizione facoltativa)
 *   DELETE /api/voices/:nome      elimina la voce
 *   GET    /voce/:nome.wav        scarica/ascolta il campione
 *   POST   /api/tts               {voice, text} -> audio/wav (una frase/blocco per richiesta)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const say = require('./say.js');

const VOICE_DIR = path.join(__dirname, 'voce');
const PUBLIC_DIR = path.join(__dirname, 'public');
const HOST = '127.0.0.1';
const NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;
const MAX_UPLOAD = 25 * 1024 * 1024;
const MAX_TEXT = 1000;
const MIN_SAMPLE_SEC = 1;
const MAX_SAMPLE_SEC = 60;

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i !== -1 ? process.argv[i + 1] : null;
}
const PORT = Number(argValue('--port') || process.env.PORT || 3000);

let cfg;
try {
  cfg = say.loadConfig(process.argv.slice(2)).cfg;
} catch (e) {
  console.error(`Config: ${e.message}`);
  process.exit(1);
}
cfg.backend = 'cli';
cfg.voice = null;
cfg.verbose = process.argv.includes('--verbose') || process.argv.includes('-v');

fs.mkdirSync(VOICE_DIR, { recursive: true });

// ───────────────────────────── utilità ─────────────────────────────
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function json(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let n = 0;
    let tooBig = false;
    req.on('data', (d) => {
      n += d.length;
      if (n > limit) { tooBig = true; return; } // scarta il resto, risponderemo 413
      parts.push(d);
    });
    req.on('end', () => (tooBig ? reject(new HttpError(413, 'Contenuto troppo grande')) : resolve(Buffer.concat(parts))));
    req.on('error', reject);
  });
}

function checkName(name) {
  if (!NAME_RE.test(name)) throw new HttpError(400, 'Nome non valido: usa lettere, numeri, "-" e "_" (max 40)');
  return name;
}
const wavPathOf = (name) => path.join(VOICE_DIR, `${name}.wav`);
const txtPathOf = (name) => path.join(VOICE_DIR, `${name}.txt`);

// Un solo llama-tts alla volta: con 2 core non ha senso la concorrenza.
let chain = Promise.resolve();
function enqueue(job) {
  const run = chain.then(job);
  chain = run.catch(() => {});
  return run;
}
let counter = 0;

// ───────────────────────────── handler ─────────────────────────────
function listVoices(res) {
  const out = [];
  for (const f of fs.readdirSync(VOICE_DIR)) {
    const m = f.match(/^([A-Za-z0-9_-]{1,40})\.wav$/);
    if (!m) continue;
    const st = fs.statSync(path.join(VOICE_DIR, f));
    out.push({
      name: m[1],
      size: st.size,
      seconds: Math.max(0, (st.size - 44) / (24000 * 2)),
      hasText: fs.existsSync(txtPathOf(m[1])),
      mtime: st.mtimeMs
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  json(res, 200, out);
}

async function saveVoice(req, res, url, name) {
  const body = await readBody(req, MAX_UPLOAD);
  let wav;
  try { wav = say.parseWav(body); } catch (e) { throw new HttpError(400, `File non valido: ${e.message}`); }
  const seconds = wav.pcm.length / (wav.rate * wav.channels * (wav.bits / 8));
  if (seconds < MIN_SAMPLE_SEC) throw new HttpError(400, `Campione troppo corto (${seconds.toFixed(1)} s, minimo ${MIN_SAMPLE_SEC} s)`);
  if (seconds > MAX_SAMPLE_SEC) throw new HttpError(400, `Campione troppo lungo (${seconds.toFixed(0)} s, massimo ${MAX_SAMPLE_SEC} s)`);

  const target = wavPathOf(name);
  const existed = fs.existsSync(target);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, body);
  fs.renameSync(tmp, target);

  const text = (url.searchParams.get('text') || '').trim().slice(0, 1000);
  if (text) fs.writeFileSync(txtPathOf(name), text, 'utf8');
  else if (fs.existsSync(txtPathOf(name))) fs.unlinkSync(txtPathOf(name));

  json(res, 200, { ok: true, name, seconds, overwritten: existed });
}

function deleteVoice(res, name) {
  const w = wavPathOf(name);
  if (!fs.existsSync(w)) throw new HttpError(404, 'Voce non trovata');
  fs.unlinkSync(w);
  if (fs.existsSync(txtPathOf(name))) fs.unlinkSync(txtPathOf(name));
  json(res, 200, { ok: true });
}

function serveVoiceFile(res, name) {
  const w = wavPathOf(name);
  if (!fs.existsSync(w)) throw new HttpError(404, 'Voce non trovata');
  res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': fs.statSync(w).size, 'Cache-Control': 'no-store' });
  fs.createReadStream(w).pipe(res);
}

function serveIndex(res) {
  const file = path.join(PUBLIC_DIR, 'index.html');
  if (!fs.existsSync(file)) throw new HttpError(500, 'public/index.html mancante');
  const body = fs.readFileSync(file);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
  res.end(body);
}

async function handleTts(req, res) {
  let data;
  try { data = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8')); }
  catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(400, 'JSON non valido'); }

  const text = String(data.text || '').trim();
  if (!text) throw new HttpError(400, 'Testo vuoto');
  if (text.length > MAX_TEXT) throw new HttpError(400, `Testo troppo lungo (max ${MAX_TEXT} caratteri per richiesta)`);
  const name = checkName(String(data.voice || ''));
  const sample = wavPathOf(name);
  if (!fs.existsSync(sample)) throw new HttpError(404, 'Voce non trovata');
  const transcript = fs.existsSync(txtPathOf(name)) ? fs.readFileSync(txtPathOf(name), 'utf8').trim() : null;

  let aborted = false;
  res.on('close', () => { if (!res.writableEnded) aborted = true; });

  const t0 = Date.now();
  const wav = await enqueue(async () => {
    if (aborted) throw new HttpError(499, 'Richiesta annullata');
    return say.synthCli({ ...cfg, speakerFile: sample, speakerText: transcript || null }, text, ++counter);
  });
  if (aborted) return;

  res.writeHead(200, {
    'Content-Type': 'audio/wav',
    'Content-Length': wav.length,
    'Cache-Control': 'no-store',
    'X-Synth-Ms': String(Date.now() - t0)
  });
  res.end(wav);
  if (cfg.verbose) console.error(`[tts] "${text.slice(0, 40)}…" voce=${name} ${Date.now() - t0} ms`);
}

// ───────────────────────────── routing ─────────────────────────────
function checkOrigin(req) {
  // Protezione base da pagine esterne che provano a scrivere sul server locale.
  if (req.method === 'GET' || req.method === 'HEAD') return;
  const origin = req.headers.origin;
  if (!origin) return;
  const ok = [`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`];
  if (!ok.includes(origin)) throw new HttpError(403, 'Origin non consentita');
}

async function route(req, res) {
  checkOrigin(req);
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  let m;

  if (req.method === 'GET' && p === '/') return serveIndex(res);
  if (req.method === 'GET' && p === '/favicon.ico') { res.writeHead(204); return res.end(); }
  if (req.method === 'GET' && p === '/api/voices') return listVoices(res);
  if (req.method === 'POST' && p === '/api/tts') return handleTts(req, res);

  if ((m = p.match(/^\/api\/voices\/([^/]+)$/))) {
    let name;
    try { name = checkName(decodeURIComponent(m[1])); } catch (e) { throw e instanceof HttpError ? e : new HttpError(400, 'Nome non valido'); }
    if (req.method === 'POST') return saveVoice(req, res, url, name);
    if (req.method === 'DELETE') return deleteVoice(res, name);
  }

  if (req.method === 'GET' && (m = p.match(/^\/voce\/([^/]+)\.wav$/))) {
    let name;
    try { name = checkName(decodeURIComponent(m[1])); } catch (e) { throw e instanceof HttpError ? e : new HttpError(400, 'Nome non valido'); }
    return serveVoiceFile(res, name);
  }

  throw new HttpError(404, 'Non trovato');
}

const server = http.createServer(async (req, res) => {
  try {
    await route(req, res);
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) json(res, status, { error: e.message });
    else res.end();
  }
});
server.requestTimeout = 0;      // la sintesi su CPU lenta può durare minuti
server.headersTimeout = 60000;

function shutdown() { say.cleanupAll(); process.exit(0); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, HOST, () => {
  const model = cfg.hfRepo || cfg.model || '(NESSUN MODELLO CONFIGURATO)';
  console.log(`Server pronto su http://localhost:${PORT}`);
  console.log(`  modello:   ${model}`);
  console.log(`  voci in:   ${VOICE_DIR}`);
  if (!cfg.hfRepo && !(cfg.model && cfg.mmproj)) console.warn('  ATTENZIONE: serve "hfRepo" oppure "model"+"mmproj" nel file di config');
});
