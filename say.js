#!/usr/bin/env node
'use strict';
/*
 * say.js — testo da stdin (o argomento) → voce clonata via llama.cpp (llama-tts) → ffplay
 *
 * Uso (Windows e Linux):
 *   echo Ciao a tutti. Questa e una prova. | node say.js
 *   type testo.txt | node say.js -v          (Windows)
 *   cat testo.txt | node say.js -v           (Linux/macOS)
 *   node say.js "Testo passato come argomento"
 *
 * Su cmd.exe: esegui prima `chcp 65001` per avere gli accenti corretti in pipe.
 *
 * Requisiti: Node.js, llama-tts (llama.cpp), ffplay (FFmpeg). Nient'altro.
 *
 * Architettura:
 *   stdin ──► frasi ──► chunk (min..max car.) ──► sintesi (1 alla volta, CPU-bound)
 *                                                      │ WAV in memoria
 *                                                      ▼
 *                                   PCM ──► UN solo ffplay (stdin, WAV "da streaming")
 * Mentre ffplay riproduce il chunk N, la CPU sintetizza il chunk N+1.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { Readable } = require('stream');

// ───────────────────────────── configurazione ─────────────────────────────
const IS_WIN = process.platform === 'win32';

const DEFAULTS = {
  backend: 'cli',                    // 'cli' = llama-tts per chunk | 'server' = HTTP verso un server residente
  ttsBin: IS_WIN ? 'llama-tts.exe' : 'llama-tts',   // nome nel PATH oppure percorso completo
  ffplayBin: IS_WIN ? 'ffplay.exe' : 'ffplay',      // idem
  modelsDir: null,                   // se impostato diventa LLAMA_CACHE (cartella dei modelli per -hf)
  hfRepo: null,                      // es. 'BricksDisplay/Qwen3-TTS-12Hz-0.6B-GGUF:Q8_0'
  model: null,                       // alternativa a hfRepo: -m
  mmproj: null,                      //                       -mm
  lang: 'it',
  voice: null,                       // --tts-voice (solo modelli con voci predefinite)
  speakerFile: null,                 // --tts-speaker-file (la "voce preconfigurata" per i modelli Base)
  speakerText: null,                 // --tts-speaker-text (trascrizione esatta del campione)
  seed: 42,                          // seed fisso → voce/prosodia più stabili tra un chunk e l'altro
  threads: 2,
  loadMode: null,                    // null | 'mmap+mlock' (tiene il modello bloccato in RAM)
  promptViaFile: true,               // testo passato con -f (evita problemi di encoding/quoting su Windows)
  tokensPerChar: 1.6,                // euristica per -n: frame ≈ caratteri * tokensPerChar + tokenPad
  tokenPad: 24,
  maxTokensCap: 2048,
  minChars: 30,                      // unisce frasi troppo corte
  maxChars: 220,                     // spezza frasi troppo lunghe
  extraTtsArgs: [],                  // es. ["--temp", "0.7"]
  tmpDir: os.tmpdir(),
  server: {
    url: 'http://127.0.0.1:8080/v1/audio/speech',
    body: { response_format: 'wav' },  // il campo "input" viene aggiunto da solo
    timeoutMs: 180000
  },
  verbose: false
};

function loadConfig(argv) {
  const cfg = { ...DEFAULTS, server: { ...DEFAULTS.server } };
  const merge = (o) => {
    for (const [k, v] of Object.entries(o)) {
      if (k === 'server' && v && typeof v === 'object') cfg.server = { ...cfg.server, ...v };
      else cfg[k] = v;
    }
  };

  // file di config: --config <file> oppure tts.config.json accanto allo script
  let cfgPath = path.join(__dirname, 'tts.config.json');
  const ci = argv.indexOf('--config');
  if (ci !== -1) cfgPath = argv[ci + 1];
  if (fs.existsSync(cfgPath)) merge(JSON.parse(fs.readFileSync(cfgPath, 'utf8')));
  else if (ci !== -1) throw new Error(`Config non trovato: ${cfgPath}`);

  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config') i++;
    else if (a === '--backend') cfg.backend = argv[++i];
    else if (a === '--lang') cfg.lang = argv[++i];
    else if (a === '--voice') cfg.voice = argv[++i];
    else if (a === '--speaker') cfg.speakerFile = argv[++i];
    else if (a === '--verbose' || a === '-v') cfg.verbose = true;
    else if (a === '--help' || a === '-h') cfg.help = true;
    else rest.push(a);
  }
  return { cfg, text: rest.length ? rest.join(' ') : null };
}

// ───────────────────────────── testo → chunk ─────────────────────────────
// Estrae frasi complete da un buffer. In streaming ('final' = false) un punto a
// fine buffer senza spazio dopo potrebbe essere a metà token (es. "3.5"): si aspetta.
function takeSentences(buf, final) {
  const sentences = [];
  const re = /[.!?…]+["'”»)\]]*(?:\s+|$)|\n+/g;
  let start = 0;
  let m;
  while ((m = re.exec(buf)) !== null) {
    if (!/\s$/.test(m[0]) && !final) break;
    const end = m.index + m[0].length;
    const s = buf.slice(start, end).trim();
    if (s) sentences.push(s);
    start = end;
  }
  let rest = buf.slice(start);
  if (final) {
    if (rest.trim()) sentences.push(rest.trim());
    rest = '';
  }
  return { sentences, rest };
}

function splitLong(s, max) {
  const out = [];
  while (s.length > max) {
    let cut = -1;
    const win = s.slice(0, max);
    const m = [...win.matchAll(/[,;:]\s/g)].pop();
    if (m && m.index > max * 0.4) cut = m.index + 1;
    else cut = win.lastIndexOf(' ');
    if (cut <= 0) cut = max;
    out.push(s.slice(0, cut).trim());
    s = s.slice(cut).trim();
  }
  if (s) out.push(s);
  return out;
}

class Chunker {
  constructor(min, max) { this.min = min; this.max = max; this.pending = ''; }
  add(sentence) {
    this.pending = this.pending ? `${this.pending} ${sentence}` : sentence;
    return this._drain(false);
  }
  flush() { return this._drain(true); }
  _drain(final) {
    if (this.pending && (this.pending.length >= this.min || final)) {
      const out = splitLong(this.pending, this.max);
      this.pending = '';
      return out;
    }
    return [];
  }
}

class AsyncQueue {
  constructor() { this.items = []; this.waiters = []; this.closed = false; }
  push(x) {
    if (this.waiters.length) this.waiters.shift()({ value: x, done: false });
    else this.items.push(x);
  }
  close() {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }
  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift(), done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((r) => this.waiters.push(r));
      }
    };
  }
}

function startReading(stream, queue, cfg) {
  const chunker = new Chunker(cfg.minChars, cfg.maxChars);
  let buf = '';
  let first = true;
  const emit = (sentences) => {
    for (const s of sentences) for (const c of chunker.add(s)) queue.push(c);
  };
  stream.setEncoding('utf8');
  stream.on('data', (d) => {
    if (first) { d = d.replace(/^\uFEFF/, ''); first = false; }
    buf += d.replace(/\r/g, '');
    const r = takeSentences(buf, false);
    buf = r.rest;
    emit(r.sentences);
  });
  stream.on('end', () => {
    emit(takeSentences(buf, true).sentences);
    for (const c of chunker.flush()) queue.push(c);
    queue.close();
  });
  stream.on('error', (e) => { console.error(e.message); queue.close(); });
}

// ───────────────────────────── WAV → PCM ─────────────────────────────
function parseWav(buf) {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Il contenuto non è un WAV valido');
  }
  let pos = 12;
  let fmt = null;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    let size = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === 'fmt ') {
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        rate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14)
      };
    } else if (id === 'data') {
      if (!fmt) throw new Error('WAV senza chunk fmt');
      if (size === 0 || size > buf.length - body) size = buf.length - body; // header di streaming / troncato
      return { ...fmt, pcm: buf.subarray(body, body + size) };
    }
    pos = body + size + (size & 1);
  }
  throw new Error('WAV senza chunk data');
}

// Header WAV "da streaming": dimensioni a 0xFFFFFFFF (lunghezza ignota).
// ffplay lo legge da stdin fino all'EOF, quindi i chunk successivi sono solo PCM.
// Così non servono opzioni raw (-f/-ar/-ac/-ch_layout) che cambiano tra versioni di FFmpeg.
function streamingWavHeader(w) {
  if (![8, 16, 24, 32].includes(w.bits)) throw new Error(`Formato audio non gestito: ${w.bits} bit`);
  const isFloat = w.bits === 32 && w.format === 3;
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(0xFFFFFFFF, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(isFloat ? 3 : 1, 20);
  h.writeUInt16LE(w.channels, 22);
  h.writeUInt32LE(w.rate, 24);
  h.writeUInt32LE(w.rate * w.channels * (w.bits / 8), 28);
  h.writeUInt16LE(w.channels * (w.bits / 8), 32);
  h.writeUInt16LE(w.bits, 34);
  h.write('data', 36); h.writeUInt32LE(0xFFFFFFFF, 40);
  return h;
}

// ───────────────────────────── player (un solo ffplay) ─────────────────────────────
class Player {
  constructor(cfg) {
    this.bin = cfg.ffplayBin;
    this.verbose = cfg.verbose;
    this.proc = null; this.key = null; this.closed = null;
  }

  write(w) {
    const key = `${w.rate}/${w.channels}/${w.bits}/${w.format === 3 ? 'f' : 'i'}`;
    if (!this.proc) {
      this._start();
      this.key = key;
      this.proc.stdin.write(streamingWavHeader(w));
    } else if (key !== this.key) {
      throw new Error(`Formato audio cambiato a metà (${this.key} → ${key})`);
    }
    this.proc.stdin.write(w.pcm); // Node accumula in RAM: non blocca la sintesi successiva
  }

  _start() {
    const args = ['-nodisp', '-autoexit', '-loglevel', this.verbose ? 'error' : 'quiet', '-i', 'pipe:0'];
    this.proc = spawn(this.bin, args, { stdio: ['pipe', 'ignore', this.verbose ? 'inherit' : 'ignore'] });
    this.proc.stdin.on('error', () => {}); // EPIPE se ffplay viene chiuso
    this.closed = new Promise((resolve, reject) => {
      this.proc.on('error', (e) => reject(new Error(`Impossibile avviare ffplay (${this.bin}): ${e.message}`)));
      this.proc.on('close', (code) => (code === 0 || code === null ? resolve() : reject(new Error(`ffplay uscito con codice ${code}`))));
    });
    this.closed.catch(() => {}); // evita unhandled rejection prima di finish()
  }

  async finish() {
    if (!this.proc) return;
    this.proc.stdin.end();
    await this.closed;
  }

  kill() { if (this.proc) this.proc.kill(); }
}

// ───────────────────────────── backend: llama-tts ─────────────────────────────
const children = new Set();
const tmpFiles = new Set();

function runTts(cfg, args) {
  return new Promise((resolve, reject) => {
    if (cfg.verbose) console.error(`> ${cfg.ttsBin} ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`);
    const p = spawn(cfg.ttsBin, args, {
      cwd: path.dirname(cfg.ttsBin) !== '.' ? path.dirname(cfg.ttsBin) : undefined,
      env: cfg.modelsDir ? { ...process.env, LLAMA_CACHE: cfg.modelsDir } : process.env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    children.add(p);
    let tail = '';
    const onData = (d) => {
      if (cfg.verbose) process.stderr.write(d);
      tail = (tail + d.toString()).slice(-3000);
    };
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
    p.on('error', (e) => { children.delete(p); reject(new Error(`Impossibile avviare ${cfg.ttsBin}: ${e.message}`)); });
    p.on('close', (code) => {
      children.delete(p);
      if (code === 0) resolve();
      else reject(new Error(`llama-tts uscito con codice ${code}\n${tail.trim()}`));
    });
  });
}

function maxTokensFor(cfg, text) {
  return Math.min(cfg.maxTokensCap, Math.ceil(text.length * cfg.tokensPerChar) + cfg.tokenPad);
}

async function synthCli(cfg, text, n) {
  const base = path.join(cfg.tmpDir, `qwentts_${process.pid}_${n}`);
  const wavPath = `${base}.wav`;
  const txtPath = `${base}.txt`;
  tmpFiles.add(wavPath); tmpFiles.add(txtPath);

  const args = [];
  if (cfg.promptViaFile) {
    fs.writeFileSync(txtPath, text, 'utf8'); // senza newline finale
    args.push('-f', txtPath);
  } else {
    args.push('-p', text);
  }
  if (cfg.lang) args.push('--tts-lang', cfg.lang); // lang: null per modelli che non lo usano (es. Pocket TTS)
  args.push('-t', String(cfg.threads), '-tb', String(cfg.threads),
    '-n', String(maxTokensFor(cfg, text)), '-o', wavPath);

  if (cfg.hfRepo) args.push('-hf', cfg.hfRepo);
  else args.push('-m', cfg.model, '-mm', cfg.mmproj);
  if (cfg.seed !== null && cfg.seed !== undefined) args.push('-s', String(cfg.seed));
  if (cfg.loadMode) args.push('-lm', cfg.loadMode);
  if (cfg.voice) args.push('--tts-voice', cfg.voice);
  if (cfg.speakerFile) args.push('--tts-speaker-file', cfg.speakerFile);
  if (cfg.speakerText) args.push('--tts-speaker-text', cfg.speakerText);
  args.push(...cfg.extraTtsArgs);

  try {
    await runTts(cfg, args);
    return fs.readFileSync(wavPath);
  } finally {
    for (const f of [wavPath, txtPath]) { try { fs.unlinkSync(f); } catch {} tmpFiles.delete(f); }
  }
}

// ───────────────────────────── backend: server HTTP residente ─────────────────────────────
// ATTENZIONE: endpoint e campi del body vanno verificati sulla tua build
// (llama-server --help / README del server). Adatta "server.url" e "server.body" in config.
const agent = {
  http: new http.Agent({ keepAlive: true }),
  https: new https.Agent({ keepAlive: true })
};

function synthServer(cfg, text) {
  return new Promise((resolve, reject) => {
    const u = new URL(cfg.server.url);
    const mod = u.protocol === 'https:' ? https : http;
    const payload = JSON.stringify({ ...cfg.server.body, input: text });
    const req = mod.request(u, {
      method: 'POST',
      agent: u.protocol === 'https:' ? agent.https : agent.http,
      timeout: cfg.server.timeoutMs,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
    }, (res) => {
      const parts = [];
      res.on('data', (d) => parts.push(d));
      res.on('end', () => {
        const body = Buffer.concat(parts);
        if (res.statusCode === 200) resolve(body);
        else reject(new Error(`Server TTS: HTTP ${res.statusCode} ${body.toString('utf8').slice(0, 500)}`));
      });
    });
    req.on('timeout', () => req.destroy(new Error('Timeout server TTS')));
    req.on('error', reject);
    req.end(payload);
  });
}

// ───────────────────────────── orchestrazione ─────────────────────────────
function validate(cfg) {
  if (cfg.backend === 'cli' && !cfg.hfRepo && !(cfg.model && cfg.mmproj)) {
    throw new Error('Config: serve "hfRepo" oppure "model"+"mmproj"');
  }
  if (!['cli', 'server'].includes(cfg.backend)) throw new Error(`Backend sconosciuto: ${cfg.backend}`);
}

async function speak(cfg, source) {
  validate(cfg);
  const queue = new AsyncQueue();
  startReading(source, queue, cfg);
  const player = new Player(cfg);
  const synth = cfg.backend === 'server'
    ? (t) => synthServer(cfg, t)
    : (t, n) => synthCli(cfg, t, n);

  cleanup.player = player;
  let n = 0;
  for await (const chunk of queue) {
    n++;
    const t0 = Date.now();
    const w = parseWav(await synth(chunk, n));
    if (cfg.verbose) {
      const sec = w.pcm.length / (w.rate * w.channels * (w.bits / 8));
      const el = (Date.now() - t0) / 1000;
      console.error(`[#${n}] ${chunk.length} car → ${sec.toFixed(1)}s audio in ${el.toFixed(1)}s (RTF ${(el / sec).toFixed(2)})`);
    }
    player.write(w);
  }
  await player.finish();
}

const cleanup = { player: null };
function cleanupAll() {
  for (const p of children) p.kill();
  if (cleanup.player) cleanup.player.kill();
  for (const f of tmpFiles) { try { fs.unlinkSync(f); } catch {} }
}

async function main() {
  const { cfg, text } = loadConfig(process.argv.slice(2));
  if (cfg.help || (text === null && process.stdin.isTTY)) {
    console.error('Uso: echo "testo" | node say.js [--config f.json] [--lang it] [--speaker voce.wav] [--backend cli|server] [-v]\n' +
                  '     node say.js "testo come argomento"');
    process.exit(cfg.help ? 0 : 1);
  }
  process.on('SIGINT', () => { cleanupAll(); process.exit(130); });
  process.on('SIGTERM', () => { cleanupAll(); process.exit(143); });
  try {
    await speak(cfg, text !== null ? Readable.from([text]) : process.stdin);
  } catch (e) {
    cleanupAll();
    console.error(`Errore: ${e.message}`);
    process.exit(1);
  }
}

if (require.main === module) main();
module.exports = { speak, takeSentences, splitLong, Chunker, parseWav, loadConfig, DEFAULTS, synthCli, cleanupAll };
