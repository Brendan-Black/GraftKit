// The storyteller bridge: a small HTTP server on a friend's Mac that runs her own Codex CLI for prompts the Minecraft
// server's AiStoryTeller mod sends, so the stories come from her Codex login and nothing on the PC needs an API key.
//   node ~/graft/storyteller.cjs <share base, e.g. http://192.168.x.y:8765>
// The sync downloads it, installs a LaunchAgent that keeps it running from login, and checks /health. Plain Node (18 or later) with no dependencies, and
// CommonJS so GraftKit's tests can require it.
//
// Protocol (the mod relies on it exactly):
//   every request needs  Authorization: Bearer <token>      otherwise 401
//   GET  /health   -> 200 {"ok":true,"codex":"<codex --version>","busy":<bool>}
//   POST /story    {"prompt":"..."}  -> 200 {"narration":"...","commands":["..."]}
//                  or 502 {"error":"..."}, 429 {"error":"busy"} while another story runs, 400/413 for a bad body
// On start and every minute it registers {port, token} with the share, which records this Mac's address (as its own
// socket sees it) for the mod. The token is 32 random bytes in ~/graft/storyteller-token (mode 600), kept across runs
// so a restart doesn't need the mod to learn a new one before the next registration.
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const DEFAULT_PORT = 8766;
const MAX_BODY = 64 * 1024;
const TIMEOUT_MS = 240_000;
const REGISTER_EVERY_MS = 60_000;
const TOKEN_RE = /^[0-9a-f]{64}$/;
const REASONING = 'model_reasoning_effort="low"';

// What Codex must answer with. --output-schema makes it conform; the parsing below still checks, because an older
// Codex may run without the schema (see runCodex).
const SCHEMA = {
  type: 'object',
  properties: { narration: { type: 'string' }, commands: { type: 'array', items: { type: 'string' } } },
  required: ['narration', 'commands'],
  additionalProperties: false,
};

/** The bridge's token: read from <dir>/storyteller-token, or made (64 hex chars, mode 600) if missing or damaged. */
function loadToken(dir) {
  const file = path.join(dir, 'storyteller-token');
  try {
    const t = fs.readFileSync(file, 'utf8').trim();
    if (TOKEN_RE.test(t)) { fs.chmodSync(file, 0o600); return t; }
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const token = crypto.randomBytes(32).toString('hex');
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, token + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600); // the mode above is filtered by the umask; this isn't
  fs.renameSync(tmp, file);
  return token;
}

/** Constant-time check of an Authorization header. Both sides are hashed first so their lengths can't leak either. */
function authorized(header, token) {
  const m = /^Bearer (\S+)$/.exec(String(header || ''));
  const given = crypto.createHash('sha256').update(m ? m[1] : '').digest();
  const want = crypto.createHash('sha256').update(token).digest();
  return crypto.timingSafeEqual(given, want) && !!m;
}

/**
 * The JSON object in a Codex answer. With the schema it is the whole message; without it models like to wrap it in a
 * ```json fence or a sentence, so this falls back to the first {...} that parses. Throws if there is none.
 */
function extractJson(text) {
  const s = String(text || '').trim();
  try { return JSON.parse(s); } catch { /* not bare JSON; look inside */ }
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  if (fence) { try { return JSON.parse(fence[1].trim()); } catch { /* keep looking */ } }
  // From the first '{', try each '}' from the last backwards: the longest object that parses wins.
  const start = s.indexOf('{');
  if (start >= 0) {
    for (let end = s.lastIndexOf('}'); end > start; end = s.lastIndexOf('}', end - 1)) {
      try { return JSON.parse(s.slice(start, end + 1)); } catch { /* shorter */ }
    }
  }
  throw new Error('no JSON object in the answer');
}

/** A story from parsed JSON, or an error message saying what's wrong with it. */
function toStory(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { error: 'Codex answered with something other than a JSON object' };
  if (typeof data.narration !== 'string') return { error: 'Codex\'s answer has no "narration" string' };
  if (!Array.isArray(data.commands) || !data.commands.every((c) => typeof c === 'string')) return { error: 'Codex\'s answer has no "commands" list of strings' };
  return { story: { narration: data.narration, commands: data.commands } };
}

const lastLine = (text) => String(text || '').trim().split('\n').map((l) => l.trim()).filter(Boolean).pop() || '';
const short = (text, n = 200) => { const s = String(text).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

// Commands still running, so stopping the bridge stops a Codex run too (each has its own process group).
const running = new Set();
const killGroup = (child, sig) => { try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* gone */ } } };

/** Runs a command to completion, killing its whole process group after timeoutMs. Never rejects. */
function run(cmd, args, { cwd, env, input = '', timeoutMs }) {
  return new Promise((resolve) => {
    let out = '', err = '', timedOut = false, done = false, killer = null;
    let child;
    try {
      // Its own process group, so a timeout also stops whatever it started (the npm codex is a Node shim around the
      // real binary). An argument array, never a shell string: nothing in a prompt is ever interpreted.
      child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    } catch (e) {
      resolve({ code: null, out, err: String(e.message), notFound: e.code === 'ENOENT', timedOut });
      return;
    }
    const kill = (sig) => killGroup(child, sig);
    running.add(child);
    const timer = setTimeout(() => { timedOut = true; kill('SIGTERM'); killer = setTimeout(() => kill('SIGKILL'), 3000); }, timeoutMs);
    const finish = (r) => { if (done) return; done = true; running.delete(child); clearTimeout(timer); clearTimeout(killer); resolve(r); };
    child.stdout.on('data', (d) => { if (out.length < 200_000) out += d; });
    child.stderr.on('data', (d) => { if (err.length < 200_000) err += d; });
    child.stdin.on('error', () => {}); // a child that exits without reading its input
    child.on('error', (e) => finish({ code: null, out, err: String(e.message), notFound: e.code === 'ENOENT', timedOut }));
    child.on('close', (code) => finish({ code, out, err, notFound: false, timedOut }));
    child.stdin.end(input);
  });
}

const NOT_LOGGED_IN = /not logged in|codex login|unauthori[sz]ed|\b401\b|authenticat|api key/i;

/**
 * One Codex run, non-interactive and read-only, in an empty working folder. Resolves {story} or {error}.
 * --output-schema is newer than the rest; an older Codex that rejects it gets one retry without it.
 */
async function runCodex(prompt, { workDir, schemaFile, env, timeoutMs }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'storyteller-'));
  try {
    const answer = path.join(tmp, 'last-message.txt');
    // Low reasoning effort: the requests are small, and a player is waiting in the game.
    const args = (withSchema) => ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '-c', REASONING,
      ...(withSchema ? ['--output-schema', schemaFile] : []), '--output-last-message', answer, '-C', workDir, '-'];
    let r = await run('codex', args(true), { cwd: workDir, env, input: prompt, timeoutMs });
    if (r.code !== 0 && !r.timedOut && !r.notFound && /output-schema/.test(r.err + r.out) && /unexpected|unrecognized|unknown|invalid|not supported/i.test(r.err + r.out)) {
      r = await run('codex', args(false), { cwd: workDir, env, input: prompt, timeoutMs });
    }
    if (r.notFound) return { error: 'codex not found on this Mac (npm install -g @openai/codex, then codex login)' };
    if (r.timedOut) return { error: `codex took longer than ${Math.round(timeoutMs / 1000)} s and was stopped` };
    if (r.code !== 0) {
      if (NOT_LOGGED_IN.test(r.err + r.out)) return { error: 'codex is not logged in: run codex login on the Mac' };
      return { error: short(`codex failed (exit ${r.code}): ${lastLine(r.err) || lastLine(r.out) || 'no output'}`) };
    }
    let text = '';
    try { text = fs.readFileSync(answer, 'utf8'); } catch { text = r.out; } // -o is written at the end; stdout has it too
    let data;
    try { data = extractJson(text); } catch { return { error: short(`could not parse Codex's answer: ${text.trim() || '(empty)'}`, 160) }; }
    return toStory(data);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Starts the bridge. Options (all optional; the defaults are what the Mac uses):
 *   dir             ~/graft: holds the token, the schema and the storyteller-work folder
 *   port            STORYTELLER_PORT or 8766 (0 picks a free one)
 *   host            0.0.0.0, so the PC can reach it
 *   shareBase       where to register; none means no registration
 *   gameDir         Minecraft's folder, for singleplayer's bridge.json (default: the Mac's; '' writes none)
 *   env             environment for codex (PATH decides which codex runs)
 *   timeoutMs, registerEveryMs, log
 * Resolves {server, port, token, stop()}.
 * @param {{ dir?: string, port?: number, host?: string, shareBase?: string, gameDir?: string, env?: NodeJS.ProcessEnv,
 *   timeoutMs?: number, registerEveryMs?: number, log?: (line: string) => void }} [opts]
 */
async function start(opts = {}) {
  const dir = opts.dir || path.join(os.homedir(), 'graft');
  const log = opts.log || ((line) => console.log(`${new Date().toISOString()} ${line}`));
  const env = opts.env || process.env;
  const timeoutMs = opts.timeoutMs || TIMEOUT_MS;
  const registerEveryMs = opts.registerEveryMs || REGISTER_EVERY_MS;
  const wantPort = opts.port !== undefined ? opts.port : Number(process.env.STORYTELLER_PORT || DEFAULT_PORT);
  if (!Number.isInteger(wantPort) || wantPort < 0 || wantPort > 65535) throw new Error(`bad port: ${wantPort}`);

  const workDir = path.join(dir, 'storyteller-work');
  fs.mkdirSync(workDir, { recursive: true });
  const schemaFile = path.join(dir, 'storyteller-schema.json');
  fs.writeFileSync(schemaFile, JSON.stringify(SCHEMA, null, 2) + '\n');
  const token = loadToken(dir);

  let version = '';
  const refreshVersion = async () => {
    const r = await run('codex', ['--version'], { cwd: workDir, env, timeoutMs: 15_000 });
    version = r.code === 0 ? lastLine(r.out) : '';
    return version;
  };
  await refreshVersion();
  log(version ? `codex: ${version}` : 'codex: not found or not working (codex --version failed)');

  let busy = false;
  const server = http.createServer((req, res) => {
    const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
    const route = (req.url || '/').split('?')[0];
    const who = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    if (!authorized(req.headers.authorization, token)) { log(`401 ${req.method} ${route} from ${who}`); req.resume(); send(401, { error: 'unauthorized' }); return; }

    if (req.method === 'GET' && route === '/health') {
      (version ? Promise.resolve(version) : refreshVersion()).then((v) => send(200, { ok: true, codex: v, busy }));
      return;
    }
    if (req.method !== 'POST' || route !== '/story') { req.resume(); send(404, { error: 'not found' }); return; }

    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size <= MAX_BODY) chunks.push(c); });
    req.on('end', async () => {
      if (size > MAX_BODY) { send(413, { error: 'body over 64 KB' }); return; }
      let prompt;
      try { prompt = JSON.parse(Buffer.concat(chunks).toString('utf8')).prompt; } catch { send(400, { error: 'body is not JSON' }); return; }
      if (typeof prompt !== 'string' || !prompt.trim()) { send(400, { error: 'prompt must be a non-empty string' }); return; }
      // One story at a time: Codex runs are slow and the player can only follow one anyway.
      if (busy) { log(`429 story from ${who}: busy`); send(429, { error: 'busy' }); return; }
      busy = true;
      const started = Date.now();
      log(`story from ${who}: ${JSON.stringify(short(prompt, 60))} (${prompt.length} chars)`);
      try {
        const r = await runCodex(prompt, { workDir, schemaFile, env, timeoutMs });
        const secs = ((Date.now() - started) / 1000).toFixed(1);
        if (r.story) { log(`story done in ${secs} s: ${r.story.commands.length} command(s)`); send(200, r.story); }
        else { log(`story failed after ${secs} s: ${r.error}`); send(502, { error: r.error }); }
      } catch (e) {
        log(`story failed: ${e.message}`);
        send(502, { error: short(`bridge error: ${e.message}`) });
      } finally {
        busy = false;
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(wantPort, opts.host || '0.0.0.0', () => { server.off('error', reject); resolve(); });
  });
  const port = server.address().port;
  log(`listening on port ${port}`);

  // Registration tells the share (and through it the mod) where this Mac is now: its address can change with DHCP,
  // and the PC may have restarted since. Failures are only logged; the next round tries again.
  let timer = null, lastOk = null;
  const register = async () => {
    if (!opts.shareBase) return;
    try {
      const r = await fetch(`${opts.shareBase}/storyteller/register`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ port, token }), signal: AbortSignal.timeout(10_000),
      });
      const text = (await r.text()).trim();
      // Long enough for the share's refusal, which says how to let this bridge in.
      if (!r.ok) throw new Error(`${r.status} ${short(text, 300)}`);
      if (lastOk !== true) log(`registered with ${opts.shareBase}`);
      lastOk = true;
    } catch (e) {
      log(`could not register with ${opts.shareBase}: ${e.cause && e.cause.message ? e.cause.message : e.message}`);
      lastOk = false;
    }
  };
  // Singleplayer: there the mod runs inside this Mac's own game and looks in the game folder, where the share's copy of
  // bridge.json never lands. So the bridge writes one there too, pointing at itself. A failure here only costs
  // singleplayer stories, so it's logged and the bridge carries on.
  const gameDir = opts.gameDir !== undefined ? opts.gameDir
    : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support', 'minecraft') : '';
  if (gameDir) {
    try {
      const out = path.join(gameDir, 'config', 'aistoryteller');
      fs.mkdirSync(out, { recursive: true });
      const body = JSON.stringify({ url: `http://127.0.0.1:${port}`, token, registered: new Date().toISOString() }, null, 2) + '\n';
      fs.writeFileSync(path.join(out, '.bridge.json.part'), body, { mode: 0o600 });
      fs.renameSync(path.join(out, '.bridge.json.part'), path.join(out, 'bridge.json'));
      log('wrote bridge.json in the game folder, for singleplayer');
    } catch (e) {
      log(`could not write bridge.json for singleplayer: ${e.message}`);
    }
  }

  if (opts.shareBase) {
    await register();
    timer = setInterval(register, registerEveryMs);
    timer.unref();
  } else {
    log('no share address given, so not registering');
  }

  const stop = () => new Promise((resolve) => { clearInterval(timer); server.closeAllConnections(); server.close(() => resolve()); });
  return { server, port, token, stop, register };
}

async function main() {
  const shareBase = process.argv[2];
  if (shareBase !== undefined && !/^http:\/\/[A-Za-z0-9.-]+(:[0-9]+)?$/.test(shareBase)) {
    console.error('usage: node storyteller.cjs http://<pc>:8765');
    process.exit(2);
  }
  let bridge;
  try {
    bridge = await start({ shareBase });
  } catch (e) {
    console.log(`${new Date().toISOString()} could not start: ${e.message}`);
    process.exit(1);
  }
  const quit = (sig) => { for (const c of running) killGroup(c, 'SIGTERM'); console.log(`${new Date().toISOString()} stopping (${sig})`); bridge.stop().then(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref(); };
  process.on('SIGTERM', () => quit('SIGTERM'));
  process.on('SIGINT', () => quit('SIGINT'));
}

if (require.main === module) main();

module.exports = { start, loadToken, authorized, extractJson, toStory, runCodex, SCHEMA, DEFAULT_PORT };
