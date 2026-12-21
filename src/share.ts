// The share: what a friend's Mac talks to over the local network. It serves the sync, debug and launcher-setup scripts,
// the mod list, Graft and the published mods, and the storyteller bridge, and accepts reports and bridge registrations. The scripts are fixed files with one slot, filled
// only with this machine's own address (see arrivalBase).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { ROOT, type Config } from './config.ts';
import { errorMessage } from './errors.ts';
import * as mods from './mods.ts';

const MAC = path.join(ROOT, 'mac');
const MAX_REPORT = 2_000_000;
const MAX_REGISTER = 4096;

/** Something a Mac did, for the dashboard's event list. */
export interface ShareEvent { time: number; ip: string; what: string; file?: string; report?: string; summary?: string; message?: string }

/** LAN addresses worth telling a friend about: no loopback, link-local or WSL/Hyper-V adapters. */
export function lanAddresses(): { ifname: string; address: string }[] {
  const out = [];
  for (const [ifname, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.') && !/vEthernet|WSL|Hyper-V/i.test(ifname)) out.push({ ifname, address: a.address });
    }
  }
  return out;
}

/**
 * The share's own address that a request arrived on, as http://<ipv4>:<port>: one of this machine's addresses, as the
 * OS reports the connection, never anything the request says (its Host header is ignored). Null if it isn't one.
 */
function arrivalBase(req: http.IncomingMessage): string | null {
  const local = String(req.socket.localAddress || '').replace(/^::ffff:/, '');
  const own = Object.values(os.networkInterfaces()).flat().filter((a) => a !== undefined && a.family === 'IPv4').map((a) => a.address);
  if (!own.includes(local)) return null;
  const base = `http://${local}:${req.socket.localPort}`;
  return /^http:\/\/\d{1,3}(\.\d{1,3}){3}:\d{1,5}$/.test(base) ? base : null;
}

// The one slot in the served scripts. Everything else in them is fixed, and the slot only ever receives a value from
// arrivalBase(): an address from this machine's own interface list, checked against a pattern with no shell
// metacharacters, and inside single quotes in the script. That's what lets a friend run plain `curl ... | bash`.
export const SLOT = '@SHARE_URL@';
function script(name: string, base: string | null): string {
  const text = fs.readFileSync(path.join(MAC, name), 'utf8');
  return base ? text.replace(SLOT, base) : text; // no address: the script stops at its own usage message
}

function instructions(base: string, m: mods.Manifest): string {
  const host = base.replace(/^http:\/\//, '').replace(/:\d+$/, '');
  return [
    `GraftKit on ${host}: Minecraft ${m.minecraft} with Graft and ${m.mods.length} mod(s):`,
    ...m.mods.map((x) => `  - ${x.file}`),
    '',
    'Set up or update this Mac. In Terminal:',
    `  curl -fsSL ${base}/sync | bash`,
    '',
    'It installs Graft and the mods, removes old ones it installed, sets up and selects a',
    `"${m.profileName}" installation, and opens the Minecraft Launcher. Press Play and join ${host}.`,
    '',
    'It also leaves "Update Minecraft Mods" on the desktop: double-click that to update from then on.',
    '',
    'If the game crashes, this sends a debug report back:',
    `  curl -fsSL ${base}/debug | bash`,
    '',
  ].join('\n');
}

/** 10/8, 172.16/12 or 192.168/16: the only addresses a storyteller bridge may register from. */
export function privateIPv4(ip: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return false;
  const [a, b, c, d] = m.slice(1).map(Number);
  if ([a, b, c, d].some((x) => x > 255)) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** What a bridge hears when another one is already registered: the way to let it take over. */
export const BRIDGE_TAKEN = 'another storyteller is already registered with this server, so this one was refused. To use this one '
  + 'instead, delete config/aistoryteller/bridge.json in the server folder; it registers again within a minute.\n';

/** Whether two tokens are the same, in constant time: both are hashed first, so not even their lengths leak. */
function sameToken(a: string, b: string): boolean {
  const hash = (s: string) => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
}

/**
 * A storyteller bridge (mac/storyteller.cjs) saying where it is; the AiStoryTeller mod reads bridge.json to reach it.
 * The address is the connection's own, never anything the body says, so a bridge can only point the mod at itself,
 * and only from the local network. Trust on first use: once bridge.json exists, only a bridge with the token in it may
 * register again (the bridge keeps its token, so it can, from a new address too); anyone else is refused until the file
 * is deleted. Returns [status, body, url if it changed, else null].
 */
export function registerBridge(cfg: Config, ip: string, body: string): [number, string, string | null] {
  if (!privateIPv4(ip)) return [403, 'only a Mac on the local network can register a storyteller\n', null];
  let data: { port?: unknown; token?: unknown } | null;
  try { data = JSON.parse(body); } catch { return [400, 'body is not JSON\n', null]; }
  const { port, token } = data ?? {};
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535) return [400, 'port must be a whole number from 1024 to 65535\n', null];
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return [400, 'token must be 64 lowercase hex characters\n', null];
  const url = `http://${ip}:${port}`;
  const dir = path.join(cfg.serverDir, 'config', 'aistoryteller');
  const file = path.join(dir, 'bridge.json');
  let old: { url?: unknown; token?: unknown } | null = null;
  if (fs.existsSync(file)) {
    // A file that can't be read, or has no token, can't vouch for anyone: refused too, with the same way out.
    try { old = JSON.parse(fs.readFileSync(file, 'utf8')) ?? {}; } catch { old = {}; }
    if (typeof old?.token !== 'string' || !sameToken(old.token, token)) return [403, BRIDGE_TAKEN, null];
  }
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.bridge.json.${process.pid}.part`);
  fs.writeFileSync(tmp, JSON.stringify({ url, token, registered: new Date().toISOString() }, null, 2) + '\n');
  fs.renameSync(tmp, file); // whole or not at all: the mod may read it at any moment
  return [200, 'registered\n', old?.url === url ? null : url];
}

/**
 * What a Mac syncs to. The host line is this PC's name: a Mac's desktop shortcut tries <name>.local (which Windows answers
 * for) once the address it knows stops working. Left out if the name isn't a plain one.
 */
export function manifestText(m: mods.Manifest, host = os.hostname().split('.')[0]): string {
  return [`minecraft\t${m.minecraft}`, `profile\t${m.profileName}`, `graft\t${m.graft.sha256}\t${m.graft.size}\tgraft.jar`,
    ...m.mods.map((x) => `mod\t${x.sha256}\t${x.size}\t${x.file}\t${x.id}\t${x.version}`),
    ...(/^[A-Za-z0-9-]{1,63}$/.test(host) ? [`host\t${host}`] : [])].join('\n') + '\n';
}

/** The request handler. onEvent gets {time, ip, what, ...} for each thing a Mac does. */
export function createShare(cfg: Config, onEvent: (e: ShareEvent) => void): http.RequestListener {
  const reportsDir = path.join(cfg.dataDir, 'reports');
  return (req, res) => {
    const ip = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    const event = (what: string, extra: Partial<ShareEvent> = {}) => onEvent({ time: Date.now(), ip, what, ...extra });
    const send = (code: number, body: string | Buffer, type = 'text/plain; charset=utf-8') => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
    const url = new URL(req.url ?? '/', 'http://x');
    const route = url.pathname;
    const kind = (url.searchParams.get('kind') || 'report').replace(/[^a-z]/g, '').slice(0, 12) || 'report';
    const fileFor = (name: string) => path.join(MAC, name);

    // The storyteller routes come before the mod list: a bridge registers every minute and needs none of it.
    if (req.method === 'POST' && route === '/storyteller/register') {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (c: Buffer) => { size += c.length; if (size <= MAX_REGISTER) chunks.push(c); });
      req.on('end', () => {
        if (size > MAX_REGISTER) { send(413, 'registration too large\n'); return; }
        try {
          const [code, text, changed] = registerBridge(cfg, ip, Buffer.concat(chunks).toString('utf8'));
          // Only a new address or token is news; the minutely heartbeats would bury everything else in the dashboard.
          if (changed) event('storyteller', { summary: `storyteller bridge at ${changed}` });
          send(code, text);
        } catch (e) {
          event('error', { message: `storyteller registration: ${errorMessage(e)}` });
          send(500, `could not record the storyteller: ${errorMessage(e)}\n`);
        }
      });
      return;
    }
    if (req.method === 'GET' && route === '/storyteller.cjs') { send(200, fs.readFileSync(fileFor('storyteller.cjs')), 'application/javascript'); return; }

    let m: mods.Manifest;
    try {
      m = mods.manifest(cfg);
    } catch (e) {
      event('error', { message: errorMessage(e) });
      send(500, `the share can't list its mods: ${errorMessage(e)}\n`);
      return;
    }

    if (req.method === 'POST' && route === '/report') {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (c: Buffer) => { size += c.length; if (size <= MAX_REPORT) chunks.push(c); });
      req.on('end', () => {
        if (size > MAX_REPORT) { send(413, 'report too large\n'); return; }
        const body = Buffer.concat(chunks);
        const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${kind}.txt`;
        fs.mkdirSync(reportsDir, { recursive: true });
        fs.writeFileSync(path.join(reportsDir, `.${name}.part`), body);
        fs.renameSync(path.join(reportsDir, `.${name}.part`), path.join(reportsDir, name));
        event(kind, { report: name, summary: body.toString('utf8').split('\n')[0].slice(0, 160) });
        send(200, 'Report received. Thanks!\n');
      });
      return;
    }
    if (req.method !== 'GET') { send(405, 'method not allowed\n'); return; }

    const base = arrivalBase(req);
    if (route === '/') { event('instructions'); send(200, instructions(base || `http://<this pc>:${cfg.sharePort}`, m)); return; }
    if (route === '/sync' || route === '/debug') { event(route.slice(1)); send(200, script(`${route.slice(1)}.sh`, base)); return; }
    if (route === '/icon.png') { send(200, fs.readFileSync(fileFor('icon.png')), 'image/png'); return; }
    // Served as profile.js: osascript runs it as JavaScript for Automation. On disk it's .cjs so Node's tests can load it.
    if (route === '/profile.js') { send(200, fs.readFileSync(fileFor('profile.cjs')), 'application/javascript'); return; }
    if (route === '/manifest.txt') { send(200, manifestText(m)); return; }

    let file = null;
    if (route === '/files/graft.jar') file = cfg.graftJar;
    const mm = route.match(/^\/files\/mods\/([^/]+)$/);
    if (mm) {
      const name = decodeURIComponent(mm[1]);
      if (m.mods.some((x) => x.file === name)) file = path.join(cfg.modsDir, name); // only files the manifest lists
    }
    if (!file) { send(404, 'not found\n'); return; }
    event('download', { file: path.basename(file) });
    res.writeHead(200, { 'Content-Type': 'application/java-archive', 'Content-Length': fs.statSync(file).size });
    fs.createReadStream(file).pipe(res);
  };
}

/** Starts the share on every interface; the firewall rule (added separately) admits local networks only. */
export function listen(cfg: Config, onEvent: (e: ShareEvent) => void, port = cfg.sharePort): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(createShare(cfg, onEvent));
    server.once('error', (e) => reject(new Error(`can't share on port ${port}: ${e.message}`, { cause: e })));
    server.listen(port, '0.0.0.0', () => resolve(server));
  });
}
