// The Mac side: the launcher setup's JSON transform, and sync.sh run for real in bash against a live share, with
// macOS-only tools (shasum, osascript, pgrep, open, and sleep to skip waits) replaced by pseudos on PATH.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import profile from '../mac/profile.cjs';
import * as share from '../src/share.ts';
import { tempServer, graftMod, portOf } from './helpers.ts';

const { upsert } = profile;

const NOW = '2026-11-26T00:00:00.000Z';

test('the launcher installation is added without touching the others', () => {
  const before = JSON.stringify({ profiles: { a: { name: 'Latest', type: 'latest-release' } }, settings: { x: 1 } });
  const after = JSON.parse(upsert(before, '/Users/x/graft/graft.jar', '26.3', 'Graft (26.3)', NOW));
  assert.deepEqual(after.profiles.a, { name: 'Latest', type: 'latest-release' });
  assert.deepEqual(after.settings, { x: 1 });
  const p = after.profiles.graftkit;
  assert.equal(p.lastVersionId, '26.3');
  assert.equal(p.type, 'custom');
  assert.match(p.javaArgs, /^-javaagent:\/Users\/x\/graft\/graft\.jar -Xmx4G /);
});

test('running it again repairs the agent path and keeps the player\'s own JVM settings', () => {
  const before = JSON.stringify({ profiles: { graftkit: { name: 'old', javaArgs: '-Xmx8G -javaagent:/Users/typo/graft/graft.jar -XX:+UseZGC', created: 'then' } } });
  const p = JSON.parse(upsert(before, '/Users/x/graft/graft.jar', '26.3', 'Graft (26.3)', NOW)).profiles.graftkit;
  assert.equal(p.javaArgs, '-javaagent:/Users/x/graft/graft.jar -Xmx8G -XX:+UseZGC');
  assert.equal(p.created, 'then');
  assert.equal(p.name, 'Graft (26.3)');
});

test('a damaged launcher file is refused, not overwritten', () => {
  assert.throws(() => upsert('{ not json', '/a', '26.3', 'n', NOW), /not valid JSON/);
  assert.ok(JSON.parse(upsert('', '/a', '26.3', 'n', NOW)).profiles.graftkit);
});

test('the installation becomes the selected one: the launcher picks the latest lastUsed', () => {
  const others = { a: { name: 'Latest', type: 'latest-release', lastUsed: '2026-11-25T00:00:00.000Z' }, b: { name: 'Snap', lastUsed: 'garbage' } };
  const data = JSON.parse(upsert(JSON.stringify({ profiles: { ...others, graftkit: { lastUsed: '2020-01-01T00:00:00.000Z' } } }), '/a', '26.3', 'n', NOW));
  assert.equal(data.profiles.graftkit.lastUsed, NOW);
  assert.deepEqual(data.profiles.a, others.a);
  assert.deepEqual(data.profiles.b, others.b);
  // Another installation used "later" than now (a clock that was ahead): GraftKit's still comes out on top.
  const ahead = JSON.parse(upsert(JSON.stringify({ profiles: { a: { lastUsed: '2027-01-01T00:00:00.000Z' } } }), '/a', '26.3', 'n', NOW));
  assert.equal(ahead.profiles.graftkit.lastUsed, '2027-01-01T00:00:01.000Z');
});

const tools = ['bash', 'curl', 'sha256sum', 'grep', 'id', 'mktemp', 'ps', 'sed', 'tail'];
const missing = tools.filter((t) => spawnSync('sh', ['-c', `command -v ${t}`]).status !== 0);
const needsTools = missing.length ? `needs ${missing.join(', ')}` : false; // node:test skips on any non-false value, even 0
const realSleep = spawnSync('sh', ['-c', 'command -v sleep'], { encoding: 'utf8' }).stdout.trim();
// Codex is whatever the test puts in bin: a codex installed on this machine is kept off PATH (node is linked into bin,
// since npm puts both in the same folder), so the storyteller only ever starts against the pseudo one.
const PATH_WITHOUT_CODEX = String(process.env.PATH).split(':').filter((d) => !fs.existsSync(path.join(d, 'codex'))).join(':');
// Exactly what a friend types: curl the script from the share and pipe it to bash, with no arguments.
const runSync = (base: string, home: string, bin: string, env: Record<string, string> = {}) => new Promise<{ code: number | null; out: string }>((resolve) => {
  const p = spawn('bash', ['-c', 'curl -fsSL "$0/sync" | bash', base], { env: { ...process.env, HOME: home, PATH: `${bin}:${PATH_WITHOUT_CODEX}`, TMPDIR: home, ...env } });
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { out += d; });
  p.on('close', (code) => resolve({ code, out }));
});

/**
 * Just enough of Apple's XML property lists for a LaunchAgent: dict, array, string, integer, true and false, with the
 * three entities sync.sh escapes. Throws on anything else, so a malformed plist fails the test. Plain JavaScript once
 * its types are stripped, so the pseudo launchctl below runs this very function.
 */
function parsePlist(xml: string): any {
  const tokens: string[] = xml.replace(/^<\?xml[^>]*\?>\s*<!DOCTYPE[^>]*>/, '').match(/<[^>]+>|[^<]+/g) ?? [];
  let i = 0;
  const text = () => { let s = ''; while (i < tokens.length && !tokens[i].startsWith('<')) s += tokens[i++]; return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'); };
  const space = () => { while (i < tokens.length && !tokens[i].startsWith('<')) { if (tokens[i].trim()) throw new Error(`stray text: ${tokens[i]}`); i++; } };
  const expect = (tag: string) => { space(); if (tokens[i] !== tag) throw new Error(`expected ${tag}, found ${tokens[i]}`); i++; };
  const value = (): any => {
    space();
    const tag = tokens[i++];
    if (tag === '<true/>') return true;
    if (tag === '<false/>') return false;
    if (tag === '<string>') { const s = text(); expect('</string>'); return s; }
    if (tag === '<integer>') { const s = text(); expect('</integer>'); if (!/^-?\d+$/.test(s)) throw new Error(`bad integer: ${s}`); return Number(s); }
    if (tag === '<array>') { const a: any[] = []; for (space(); tokens[i] !== '</array>'; space()) a.push(value()); i++; return a; }
    if (tag === '<dict>') {
      const d: Record<string, any> = {};
      for (space(); tokens[i] !== '</dict>'; space()) { expect('<key>'); const k = text(); expect('</key>'); d[k] = value(); }
      i++;
      return d;
    }
    throw new Error(`unexpected ${tag}`);
  };
  expect('<plist version="1.0">');
  const v = value();
  expect('</plist>');
  space();
  if (i !== tokens.length) throw new Error('more after </plist>');
  return v;
}

// launchctl for the pretend Mac, run by node: bootstrap or load starts the plist's program the way launchd would (its
// arguments, environment, folder and log files) and keeps its pid in $HOME/state/launchd.pid; bootout or unload stops
// it. Every call is logged in $HOME/state/launchctl.log. bootstrap fails while $HOME/state/no-bootstrap exists.
const LAUNCHD = `const fs = require('node:fs'), path = require('node:path'), { spawn } = require('node:child_process');
const parsePlist = ${parsePlist.toString()};
const state = path.join(process.env.HOME, 'state'), pidFile = path.join(state, 'launchd.pid');
const [cmd, ...args] = process.argv.slice(2);
fs.appendFileSync(path.join(state, 'launchctl.log'), [cmd, ...args].join(' ') + '\\n');
const alive = (p) => { try { process.kill(p, 0); return true; } catch { return false; } };
const running = () => { try { const p = Number(fs.readFileSync(pidFile, 'utf8')); return p && alive(p) ? p : 0; } catch { return 0; } };
(async () => {
  if (cmd === 'bootstrap' || cmd === 'load') {
    if (cmd === 'bootstrap' && fs.existsSync(path.join(state, 'no-bootstrap'))) { console.error('Bootstrap failed: 5: Input/output error'); process.exit(5); }
    if (running()) { console.error('service already loaded'); process.exit(37); }
    const p = parsePlist(fs.readFileSync(args.at(-1), 'utf8'));
    const out = fs.openSync(p.StandardOutPath, 'a'), err = fs.openSync(p.StandardErrorPath, 'a');
    const child = spawn(p.ProgramArguments[0], p.ProgramArguments.slice(1), { cwd: p.WorkingDirectory, env: { HOME: process.env.HOME, ...p.EnvironmentVariables }, detached: true, stdio: ['ignore', out, err] });
    fs.writeFileSync(pidFile, String(child.pid));
    child.unref();
    process.exit(0);
  }
  if (cmd === 'bootout' || cmd === 'unload') {
    const p = running();
    if (!p) { console.error('Boot-out failed: 3: No such process'); process.exit(3); }
    process.kill(p, 'SIGTERM');
    for (let n = 0; n < 100 && alive(p); n++) await new Promise((r) => setTimeout(r, 30));
    fs.rmSync(pidFile);
    process.exit(0);
  }
  process.exit(1);
})();
`;

// A share with one mod, and a pretend Mac: a throwaway HOME, and pseudo macOS tools whose state lives in $HOME/state.
// The launcher is "open" while state/launcher exists; asking it to quit removes that unless state/stuck exists; the
// game is "running" while state/game exists; open(1) starts the launcher unless state/no-launcher exists. sleep is a
// no-op so waiting for the launcher takes no time, except for the storyteller's sub-second waits, which are real.
async function pretendMac(t: TestContext) {
  const { cfg } = tempServer(t);
  fs.writeFileSync(path.join(cfg.modsDir, 'zoom-1.0.jar'), graftMod('zoom', '1.0'));
  const events: share.ShareEvent[] = [];
  const server = await share.listen(cfg, (e) => events.push(e), 0);
  t.after(() => new Promise((res) => { server.closeAllConnections(); server.close(res); }));
  const base = `http://127.0.0.1:${portOf(server)}`;

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'graftkit-mac-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin'), state = path.join(home, 'state');
  fs.mkdirSync(bin);
  fs.mkdirSync(state);
  const tool = (name: string, body: string) => { fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`); fs.chmodSync(path.join(bin, name), 0o755); };
  tool('shasum', '[ "$1" = "-a" ] && shift 2; exec sha256sum "$@"');
  tool('sleep', `case "$1" in 0.*) exec ${JSON.stringify(realSleep)} "$1" ;; esac; exit 0`);
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  fs.writeFileSync(path.join(bin, 'launchd.cjs'), LAUNCHD);
  tool('launchctl', 'exec "$(dirname "$0")/node" "$(dirname "$0")/launchd.cjs" "$@"');
  tool('pgrep', 'case "$*" in *Minecraft.app*) [ -e "$HOME/state/launcher" ] ;; *minecraft.launcher.brand*) [ -e "$HOME/state/game" ] ;; *) exit 1 ;; esac');
  tool('open', 'echo "$*" >> "$HOME/state/open.log"\nif [ -e "$HOME/state/no-launcher" ]; then echo "Unable to find application named \'Minecraft\'" >&2; exit 1; fi\ntouch "$HOME/state/launcher"');
  // osascript -e <AppleScript>: logged, and asks the launcher to quit. osascript -l JavaScript <script> <file> <agent>
  // <version> <name>: runs the same upsert() under Node.
  tool('osascript', [
    'if [ "$1" = "-e" ]; then echo "$2" >> "$HOME/state/osascript.log"; [ -e "$HOME/state/stuck" ] || rm -f "$HOME/state/launcher"; exit 0; fi',
    // osascript -l JavaScript -e <script> <picture> <file>: macOS setting the shortcut's picture.
    `if [ "$3" = "-e" ]; then [ -e "$HOME/state/no-icon" ] && { echo "execution error: no" >&2; exit 1; }; cmp -s "$5" ${JSON.stringify(path.join(import.meta.dirname, '..', 'mac', 'icon.png'))} && [ -x "$6" ] && basename "$6" >> "$HOME/state/icon.log"; exit; fi`,
    `exec node -e 'const fs=require("fs");const {upsert}=require(${JSON.stringify(path.join(import.meta.dirname, '..', 'mac', 'profile.cjs'))});const [,f,a,v,n]=process.argv.slice(1);fs.writeFileSync(f, upsert(fs.existsSync(f)?fs.readFileSync(f,"utf8"):"", a, v, n, new Date().toISOString()))' -- "$3" "$4" "$5" "$6" "$7"`,
  ].join('\n'));
  const mc = path.join(home, 'Library', 'Application Support', 'minecraft');
  const profiles = path.join(mc, 'launcher_profiles.json');
  const log = (name: string) => { try { return fs.readFileSync(path.join(state, name), 'utf8'); } catch { return ''; } };
  return { cfg, events, base, mc, home, profiles, state, log, tool, run:(env: Record<string, string> = {}) => runSync(base, home, bin, env) };
}

test('sync.sh installs Graft and the mods, sets up the launcher, opens it, then follows the server\'s changes', { skip: needsTools }, async (t) => {
  const { cfg, events, mc, home, profiles, state, log, run } = await pretendMac(t);
  fs.mkdirSync(mc, { recursive: true });
  fs.writeFileSync(profiles, JSON.stringify({ profiles: { a: { name: 'Latest', type: 'latest-release', lastUsed: '2026-01-01T00:00:00.000Z' } } }));

  const first = await run();
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /Graft: installed/);
  assert.match(first.out, /\+ zoom-1\.0\.jar/);
  assert.match(first.out, /opening with "Graft \(26\.3\)" selected/);
  assert.ok(fs.existsSync(path.join(home, 'graft', 'graft.jar')));
  const data = JSON.parse(fs.readFileSync(profiles, 'utf8'));
  assert.equal(data.profiles.graftkit.javaArgs.split(' ')[0], `-javaagent:${path.join(home, 'graft', 'graft.jar')}`);
  assert.ok(data.profiles.graftkit.lastUsed > data.profiles.a.lastUsed, 'selected');
  assert.equal(data.profiles.a.lastUsed, '2026-01-01T00:00:00.000Z');
  assert.equal(log('osascript.log'), '', 'the launcher was closed, so nothing was asked to quit');
  assert.equal(log('open.log'), '-b com.mojang.minecraftlauncher\n');
  assert.match(events.findLast((e) => e.what === 'sync')?.summary ?? '', /^sync ok: \+1 ~0 =0 -0 >0, installation ok, launcher opened, storyteller skipped$/);

  // The server swaps zoom 1.0 for 1.1, the friend has a stray jar of their own, and the launcher is still open.
  fs.rmSync(path.join(cfg.modsDir, 'zoom-1.0.jar'));
  fs.writeFileSync(path.join(cfg.modsDir, 'zoom-1.1.jar'), graftMod('zoom', '1.1'));
  fs.writeFileSync(path.join(mc, 'mods', 'theirs.jar'), 'x');
  assert.ok(fs.existsSync(path.join(state, 'launcher')));
  const second = await run();
  assert.equal(second.code, 0, second.out);
  assert.match(second.out, /Graft: up to date/);
  assert.match(second.out, /- zoom-1\.0\.jar \(no longer on the server\)/);
  assert.match(second.out, /> theirs\.jar \(not on the server; moved to mods-set-aside\)/);
  assert.deepEqual(fs.readdirSync(path.join(mc, 'mods')), ['zoom-1.1.jar']);
  assert.deepEqual(fs.readdirSync(path.join(mc, 'mods-set-aside')), ['theirs.jar']);
  assert.match(second.out, /Launcher: closing it/);
  assert.match(log('osascript.log'), /^tell application id "com\.mojang\.minecraftlauncher" to quit\n$/);
  assert.equal(log('open.log').split('\n').filter(Boolean).length, 2, 'opened again');
  assert.match(second.out, /opening with "Graft \(26\.3\)" selected/);
});

test('sync.sh leaves the installation alone while the launcher won\'t quit or the game is running, and never kills it', { skip: needsTools }, async (t) => {
  const { events, profiles, state, log, run } = await pretendMac(t);
  fs.writeFileSync(path.join(state, 'launcher'), '');
  fs.writeFileSync(path.join(state, 'stuck'), '');
  const stuck = await run();
  assert.equal(stuck.code, 0, stuck.out);
  assert.match(stuck.out, /\+ zoom-1\.0\.jar/);
  assert.match(stuck.out, /still open after 60 seconds/);
  assert.ok(!fs.existsSync(profiles));
  assert.ok(fs.existsSync(path.join(state, 'launcher')));
  assert.equal(log('open.log'), '', 'already open, so not opened again');
  assert.match(events.findLast((e) => e.what === 'sync')?.summary ?? '', /^sync skipped: .*installation skipped, launcher not opened, storyteller skipped$/);

  fs.rmSync(path.join(state, 'stuck'));
  fs.writeFileSync(path.join(state, 'game'), '');
  const playing = await run();
  assert.equal(playing.code, 0, playing.out);
  assert.match(playing.out, /Minecraft is running: quit the game/);
  assert.equal(log('osascript.log'), 'tell application id "com.mojang.minecraftlauncher" to quit\n', 'only the first run asked it to quit');
  assert.ok(!fs.existsSync(profiles));
});

test('sync.sh says so when the Minecraft Launcher isn\'t installed, after installing everything else', { skip: needsTools }, async (t) => {
  const { events, profiles, home, state, run } = await pretendMac(t);
  fs.writeFileSync(path.join(state, 'no-launcher'), '');
  const r = await run();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /\+ zoom-1\.0\.jar/);
  assert.ok(fs.existsSync(path.join(home, 'graft', 'graft.jar')));
  assert.ok(fs.existsSync(profiles), 'the installation is ready for when the launcher is installed');
  assert.match(r.out, /the Minecraft Launcher isn't installed\. Get it from https:\/\/www\.minecraft\.net\/download/);
  assert.doesNotMatch(r.out, /Done\./);
  assert.match(events.findLast((e) => e.what === 'sync')?.summary ?? '', /^sync failed: .*installation ok, launcher failed, storyteller skipped$/);
});

test('sync.sh refuses a missing or odd address', { skip: needsTools }, () => {
  for (const arg of [[], ['http://x;rm -rf ~'], ['https://x']]) {
    const r = spawnSync('bash', [path.join(import.meta.dirname, '..', 'mac', 'sync.sh'), ...arg], { encoding: 'utf8' });
    assert.equal(r.status, 2, String(arg));
    assert.match(r.stdout, /usage:/);
  }
});

// A free port for a bridge started by sync.sh, so a test never meets a real one on 8766.
const freePort = () => new Promise<number>((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = portOf(s); s.close(() => resolve(p)); }); });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('sync.sh says how to get the storyteller when Codex isn\'t installed, and still succeeds', { skip: needsTools }, async (t) => {
  const { home, run } = await pretendMac(t);
  const r = await run();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Storyteller: skipped, Codex isn't installed\. To add it: npm install -g @openai\/codex \(or brew install --cask codex\), then codex login/);
  assert.ok(!fs.existsSync(path.join(home, 'graft', 'storyteller.cjs')));
});

const LABEL = 'net.graftkit.storyteller';
const agentPlist = (home: string) => path.join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);

test('sync.sh installs the storyteller as a LaunchAgent with Codex installed, and reloads it on the next run', { skip: needsTools }, async (t) => {
  const { events, home, state, log, tool, run } = await pretendMac(t);
  tool('codex', 'case "$1" in --version) echo "codex-cli 9.9.9" ;; login) if [ -e "$HOME/state/no-login" ]; then echo "Not logged in"; exit 1; fi; echo "Logged in using ChatGPT" ;; esac');
  const env = { STORYTELLER_PORT: String(await freePort()) };
  const graft = path.join(home, 'graft');
  const pids: number[] = [];
  t.after(() => { for (const p of pids) if (alive(p)) process.kill(p, 'SIGKILL'); });
  const pid = () => { const p = Number(fs.readFileSync(path.join(state, 'launchd.pid'), 'utf8')); pids.push(p); return p; };

  const first = await run(env);
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /Storyteller: running \(Codex codex-cli 9\.9\.9\)\. It starts by itself whenever this Mac logs in\./);
  assert.match(first.out, /macOS may say a background item was added \(node\): that's the storyteller\. Leave it on in System Settings > General > Login Items\./);
  const uid = String(process.getuid!());
  assert.deepEqual(log('launchctl.log').trim().split('\n'), [`bootout gui/${uid}/${LABEL}`, `unload ${agentPlist(home)}`, `bootstrap gui/${uid} ${agentPlist(home)}`],
    'nothing to stop the first time; then bootstrapped into the login session');
  assert.ok(!fs.existsSync(path.join(graft, 'storyteller.pid')), 'no pid file: launchd keeps track');
  assert.match(events.findLast((e) => e.what === 'sync')?.summary ?? '', /, storyteller running$/);
  assert.equal(fs.readFileSync(path.join(graft, 'storyteller.cjs'), 'utf8'), fs.readFileSync(path.join(import.meta.dirname, '..', 'mac', 'storyteller.cjs'), 'utf8'));
  assert.ok(!fs.existsSync(path.join(graft, 'storyteller.cjs.part')));
  const one = pid();
  assert.ok(alive(one));
  const token = fs.readFileSync(path.join(graft, 'storyteller-token'), 'utf8').trim();
  assert.ok(!first.out.includes(token), 'the token is never printed');
  const health = await fetch(`http://127.0.0.1:${env.STORYTELLER_PORT}/health`, { headers: { Authorization: `Bearer ${token}` } });
  assert.deepEqual(await health.json(), { ok: true, codex: 'codex-cli 9.9.9', busy: false });

  fs.writeFileSync(path.join(state, 'no-login'), '');
  const second = await run(env);
  assert.equal(second.code, 0, second.out);
  assert.match(second.out, /Storyteller: Codex isn't logged in, so stories will fail\. Run: codex login/);
  assert.match(events.findLast((e) => e.what === 'sync')?.summary ?? '', /, storyteller not-logged-in$/);
  const two = pid();
  assert.notEqual(two, one);
  assert.ok(!alive(one), 'the old bridge was stopped');
  assert.ok(alive(two));
  assert.deepEqual(log('launchctl.log').trim().split('\n').slice(3), [`bootout gui/${uid}/${LABEL}`, `bootstrap gui/${uid} ${agentPlist(home)}`], 'booted out, then in again');
  assert.doesNotMatch(second.out, /background item/, 'the notice only comes with a new LaunchAgent');
  assert.equal(fs.readFileSync(path.join(graft, 'storyteller-token'), 'utf8').trim(), token, 'the token survives a restart');
  const logged = fs.readFileSync(path.join(graft, 'storyteller.log'), 'utf8');
  assert.match(logged, /listening on port/);
  assert.ok(!logged.includes(token), 'nor logged');
});

test('sync.sh leaves alone a process that merely has the old bridge\'s pid', { skip: needsTools }, async (t) => {
  const { home, tool, run } = await pretendMac(t);
  tool('codex', 'case "$1" in --version) echo "codex-cli 9.9.9" ;; login) echo "Logged in" ;; esac');
  const other = spawn(realSleep, ['30']);
  t.after(() => { other.kill('SIGKILL'); });
  fs.mkdirSync(path.join(home, 'graft'), { recursive: true });
  fs.writeFileSync(path.join(home, 'graft', 'storyteller.pid'), `${other.pid}\n`);
  const r = await run({ STORYTELLER_PORT: String(await freePort()) });
  const started = Number(fs.readFileSync(path.join(home, 'state', 'launchd.pid'), 'utf8'));
  t.after(() => { if (alive(started)) process.kill(started, 'SIGKILL'); });
  assert.equal(r.code, 0, r.out);
  assert.ok(alive(other.pid!), 'not ours, so not killed');
  assert.ok(!fs.existsSync(path.join(home, 'graft', 'storyteller.pid')), 'the stale pid file is gone');
  assert.match(r.out, /Storyteller: running/);
});

test('sync.sh stops a bridge an older sync started with nohup, then hands the port to the LaunchAgent', { skip: needsTools }, async (t) => {
  const { home, state, tool, run } = await pretendMac(t);
  tool('codex', 'case "$1" in --version) echo "codex-cli 9.9.9" ;; login) echo "Logged in" ;; esac');
  const port = String(await freePort());
  const graft = path.join(home, 'graft');
  fs.mkdirSync(graft, { recursive: true });
  const js = path.join(graft, 'storyteller.cjs');
  fs.copyFileSync(path.join(import.meta.dirname, '..', 'mac', 'storyteller.cjs'), js);
  // The old way: node on the bridge, detached, its pid in ~/graft/storyteller.pid, on the same port.
  const old = spawn(process.execPath, [js], { env: { ...process.env, HOME: home, STORYTELLER_PORT: port }, detached: true, stdio: 'ignore' });
  t.after(() => { if (alive(old.pid!)) process.kill(old.pid!, 'SIGKILL'); });
  fs.writeFileSync(path.join(graft, 'storyteller.pid'), `${old.pid}\n`);
  for (let i = 0; i < 100 && !fs.existsSync(path.join(graft, 'storyteller-token')); i++) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 300)); // and listening

  const r = await run({ STORYTELLER_PORT: port });
  const started = Number(fs.readFileSync(path.join(state, 'launchd.pid'), 'utf8'));
  t.after(() => { if (alive(started)) process.kill(started, 'SIGKILL'); });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Storyteller: running/);
  await new Promise((res) => { if (old.exitCode !== null || old.signalCode !== null) res(null); else old.once('exit', res); });
  assert.ok(!fs.existsSync(path.join(graft, 'storyteller.pid')));
  assert.ok(alive(started), 'the LaunchAgent\'s bridge has the port now');
});

test('the LaunchAgent runs the found node on the bridge, with Codex\'s and Node\'s folders on PATH, from login, logging to ~/graft', { skip: needsTools }, async (t) => {
  const { base, home, state, log, run } = await pretendMac(t);
  // Codex somewhere of its own, as the Codex app or a custom npm prefix would put it, found by the sync's search.
  const codexDir = path.join(home, '.npm-global', 'bin');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, 'codex'), '#!/bin/bash\ncase "$1" in --version) echo "codex-cli 9.9.9" ;; login) echo "Logged in" ;; esac\n');
  fs.chmodSync(path.join(codexDir, 'codex'), 0o755);
  fs.writeFileSync(path.join(state, 'no-bootstrap'), ''); // and an older macOS: bootstrap fails, load works
  const port = String(await freePort());
  const r = await run({ STORYTELLER_PORT: port, SHELL: '/bin/false' });
  const started = Number(fs.readFileSync(path.join(state, 'launchd.pid'), 'utf8'));
  t.after(() => { if (alive(started)) process.kill(started, 'SIGKILL'); });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /found codex at .*\.npm-global\/bin\/codex/);
  assert.match(r.out, /Storyteller: running \(Codex codex-cli 9\.9\.9\)/);
  assert.match(log('launchctl.log'), /^load -w .*net\.graftkit\.storyteller\.plist$/m, 'fell back to load');
  assert.equal(log('launchctl.log').split('\n').filter((l) => l.startsWith('bootstrap')).length, 5, 'after a few tries');

  const xml = fs.readFileSync(agentPlist(home), 'utf8');
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<!DOCTYPE plist PUBLIC "-\/\/Apple\/\/DTD PLIST 1\.0\/\/EN"/);
  assert.ok(!fs.existsSync(`${agentPlist(home)}.part`));
  const p = parsePlist(xml);
  const graft = path.join(home, 'graft');
  const bin = path.join(home, 'bin');
  assert.equal(p.Label, LABEL);
  assert.deepEqual(p.ProgramArguments, [path.join(bin, 'node'), path.join(graft, 'storyteller.cjs'), base]);
  assert.deepEqual(Object.keys(p.EnvironmentVariables), ['PATH', 'STORYTELLER_PORT']);
  assert.equal(p.EnvironmentVariables.PATH, `${codexDir}:${bin}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`, 'Codex\'s folder, then Node\'s, then the system\'s');
  assert.equal(p.EnvironmentVariables.STORYTELLER_PORT, port);
  assert.equal(p.WorkingDirectory, graft);
  assert.equal(p.RunAtLoad, true);
  assert.equal(p.KeepAlive, true);
  assert.equal(p.ThrottleInterval, 30);
  assert.equal(p.StandardOutPath, path.join(graft, 'storyteller.log'));
  assert.equal(p.StandardErrorPath, path.join(graft, 'storyteller.log'));
  const token = fs.readFileSync(path.join(graft, 'storyteller-token'), 'utf8').trim();
  assert.ok(!xml.includes(token), 'the token stays in its own file');
});

test('the plist reader used above refuses what launchd would', () => {
  assert.deepEqual(parsePlist('<plist version="1.0"><dict><key>A</key><string>x &amp; &lt;y&gt;</string></dict></plist>'), { A: 'x & <y>' });
  for (const bad of ['<plist version="1.0"><dict><key>A</key></dict></plist>', '<plist version="1.0"><string>x</plist>', '<plist version="1.0"><dict>stray</dict></plist>']) {
    assert.throws(() => parsePlist(bad), Error, bad);
  }
});

// Static checks on the storyteller section, the newest and most shell-heavy part of sync.sh.
const SYNC = fs.readFileSync(path.join(import.meta.dirname, '..', 'mac', 'sync.sh'), 'utf8');
const STORY_SECTION = SYNC.slice(SYNC.indexOf('# The storyteller bridge'), SYNC.indexOf('# The launcher installation'));

/** $-expansions outside double quotes: a small scanner for quotes, $( ) nesting and comments, enough for sync.sh. */
function unquotedExpansions(src: string): string[] {
  const found: string[] = [];
  const stack: ('code' | 'dq' | 'sq' | 'sub')[] = ['code'];
  const depth: number[] = [];
  for (let i = 0; i < src.length; i++) {
    const ch = src[i], top = stack.at(-1);
    if (top === 'sq') { if (ch === "'") stack.pop(); continue; }
    if (ch === '\\') { i++; continue; }
    if (top === 'dq') {
      if (ch === '"') stack.pop();
      else if (ch === '$' && src[i + 1] === '(') { stack.push('sub'); depth.push(0); i++; }
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(src[i - 1]))) { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (ch === "'") stack.push('sq');
    else if (ch === '"') stack.push('dq');
    else if (ch === '$' && src[i + 1] === '(') { stack.push('sub'); depth.push(0); i++; }
    else if (ch === '$' && /[A-Za-z_{]/.test(src[i + 1] ?? '')) found.push(src.slice(i, src.indexOf('\n', i)));
    else if (top === 'sub' && ch === '(') depth[depth.length - 1]++;
    else if (top === 'sub' && ch === ')') { if (depth.at(-1) === 0) { stack.pop(); depth.pop(); } else depth[depth.length - 1]--; }
  }
  return found;
}

test('sync.sh is valid bash', { skip: needsTools }, () => {
  const r = spawnSync('bash', ['-n', path.join(import.meta.dirname, '..', 'mac', 'sync.sh')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('the storyteller section quotes every expansion, never fails the sync and never prints the token', () => {
  assert.ok(STORY_SECTION.length > 500, 'found the section');
  assert.deepEqual(unquotedExpansions('echo $X "$(cat "$Y")" \'$Z\' # $W\n'), ['$X "$(cat "$Y")" \'$Z\' # $W'], 'the scanner itself works');
  assert.deepEqual(unquotedExpansions(STORY_SECTION), []);
  assert.doesNotMatch(STORY_SECTION, /(^|[;&|{(])\s*(fail|exit)\b/m, 'optional, so nothing here stops the sync');
  for (const line of STORY_SECTION.split('\n')) {
    if (/\b(say|echo|printf)\b/.test(line)) assert.doesNotMatch(line, /STORY_TOKEN|storyteller-token/, line);
  }
  assert.doesNotMatch(STORY_SECTION, /nohup node/, 'launchd starts the bridge now, not the sync');
  assert.match(STORY_SECTION, /launchctl bootstrap "\$STORY_DOMAIN" "\$STORY_PLIST"/);
  assert.match(STORY_SECTION, /launchctl bootout "\$STORY_DOMAIN\/\$STORY_LABEL"/);
});

test('the LaunchAgent escapes what it writes into the plist', { skip: needsTools }, () => {
  // story_xml and story_plist on their own, with a home folder that has every character XML cares about.
  const fns = SYNC.slice(SYNC.indexOf('story_xml() {'), SYNC.indexOf('# launchctl\'s newer verbs'));
  const r = spawnSync('bash', ['-c', `${fns}\nSTORY_LABEL=l STORY_JS="$1/s.cjs" BASE=http://h:1 STORY_PORT=8766 GRAFT_DIR="$1" STORY_LOG="$1/log"\nstory_plist /n "/a:/b"`, 'x', '/Users/a&b <c>'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const p = parsePlist(r.stdout);
  assert.deepEqual(p.ProgramArguments, ['/n', '/Users/a&b <c>/s.cjs', 'http://h:1']);
  assert.equal(p.WorkingDirectory, '/Users/a&b <c>');
  assert.equal(p.EnvironmentVariables.PATH, '/a:/b');
});

const SHORTCUT = 'Update Minecraft Mods.command';
/** Double-clicks the shortcut: runs it, waits until it asks for a key, checks it's still open, presses one. */
const doubleClick = (file: string, env: Record<string, string>) => new Promise<{ code: number | null; out: string; waited: boolean }>((resolve, reject) => {
  const p = spawn(file, [], { env: { ...process.env, ...env } });
  let out = '', waited = false;
  const heard = (d: Buffer) => {
    out += d;
    if (!waited && out.includes('Press any key')) setTimeout(() => { waited = p.exitCode === null; p.stdin.write('x'); }, 300);
  };
  p.stdout.on('data', heard);
  p.stderr.on('data', heard);
  p.stdin.on('error', () => {});
  p.on('error', reject);
  p.on('close', (code) => resolve({ code, out, waited }));
});

test('sync.sh leaves a desktop shortcut that syncs again, whatever the home folder is called', { skip: needsTools }, async (t) => {
  const mac = await pretendMac(t);
  const home = path.join(mac.home, `O'Brien "$(touch pwned)" & \`x\` é`), desk = path.join(home, 'Desktop'), bin = path.join(mac.home, 'bin');
  fs.mkdirSync(path.join(home, 'state'), { recursive: true });
  fs.mkdirSync(desk);
  const first = await runSync(mac.base, home, bin);
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /Next time, just double-click "Update Minecraft Mods" on the desktop/);
  assert.deepEqual(fs.readdirSync(desk), [SHORTCUT]);
  const file = path.join(desk, SHORTCUT);
  assert.equal(fs.statSync(file).mode & 0o777, 0o755);
  assert.ok(fs.readFileSync(file, 'utf8').includes(`\nPC='${mac.base}'\n`));

  // Renamed by its owner, and written by an older sync: the double-click finds the new mod and refreshes the file it is.
  const renamed = path.join(desk, 'Mods!.command');
  fs.renameSync(file, renamed);
  fs.appendFileSync(renamed, '# older\n');
  fs.writeFileSync(path.join(mac.cfg.modsDir, 'new-1.0.jar'), graftMod('new', '1.0'));
  const env = { HOME: home, PATH: `${bin}:${PATH_WITHOUT_CODEX}`, TMPDIR: home };
  const again = await doubleClick(renamed, env);
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /\+ new-1\.0\.jar[^]*ALL DONE/);
  assert.ok(again.waited, 'the window stays open until a key is pressed');
  assert.doesNotMatch(again.out, /Next time/);
  assert.deepEqual(fs.readdirSync(desk), ['Mods!.command'], 'no duplicate');
  assert.doesNotMatch(fs.readFileSync(renamed, 'utf8'), /# older/);
  assert.deepEqual(fs.readdirSync(home).filter((f) => /pwned|graftkit-update/.test(f)), [], 'nothing left behind');

  const before = fs.statSync(renamed).ino;
  assert.equal((await runSync(mac.base, home, bin)).code, 0);
  assert.equal(fs.statSync(renamed).ino, before, 'left alone when nothing changed');
});

test('the desktop shortcut never replaces somebody else\'s file, and a Desktop it can\'t use doesn\'t fail the sync', { skip: needsTools }, async (t) => {
  const { home, run, events } = await pretendMac(t);
  const desk = path.join(home, 'Desktop'), file = path.join(desk, SHORTCUT);
  const none = await run();
  assert.equal(none.code, 0, none.out);
  assert.match(none.out, /Desktop shortcut: not added \(.*No such file.*\)\. Everything else carried on/);

  fs.mkdirSync(desk);
  fs.writeFileSync(file, '#!/bin/bash\necho mine\n');
  for (let i = 0; i < 2; i++) assert.equal((await run()).code, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), '#!/bin/bash\necho mine\n');
  const other = 'Update Minecraft Mods (GraftKit).command';
  assert.deepEqual(fs.readdirSync(desk).sort(), [other, SHORTCUT]);

  if (process.getuid!() === 0) return; // root can write anywhere
  fs.rmSync(path.join(desk, other));
  for (const mode of [0o555, 0]) { // read-only, then closed altogether, as when macOS refuses Terminal
    fs.chmodSync(desk, mode);
    const r = await run();
    fs.chmodSync(desk, 0o755); // before any check can fail, so the folder can be cleaned up
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Done\. The Minecraft Launcher is opening[^]*Desktop shortcut: not added \(.*Permission denied\)/);
    assert.match(events.findLast((e) => e.what === 'sync')?.summary ?? '', /^sync ok/);
    assert.ok(!fs.existsSync(path.join(home, 'graft', 'shortcut.part')));
  }
  assert.deepEqual(fs.readdirSync(desk), [SHORTCUT]);
});

test('the desktop shortcut gets its picture when it is written or the picture changes, and does without if macOS refuses', { skip: needsTools }, async (t) => {
  const { home, run, log, state } = await pretendMac(t);
  fs.mkdirSync(path.join(home, 'Desktop'));
  const file = path.join(home, 'Desktop', SHORTCUT), kept = path.join(home, 'graft', 'shortcut-icon.png');
  fs.writeFileSync(path.join(state, 'no-icon'), '');
  const refused = await run();
  assert.equal(refused.code, 0, refused.out);
  assert.match(refused.out, /it works, but its picture could not be set \(.*execution error: no\)[^]*Next time, just double-click/);
  assert.ok(fs.existsSync(file) && !fs.existsSync(kept));

  fs.rmSync(path.join(state, 'no-icon'));
  assert.doesNotMatch((await run()).out, /picture/);
  assert.equal(log('icon.log'), `${SHORTCUT}\n`, 'tried again by the next sync');
  await run();
  assert.equal(log('icon.log'), `${SHORTCUT}\n`, 'left alone when nothing changed');
  fs.appendFileSync(file, '# older\n');
  await run();
  assert.equal(log('icon.log'), `${SHORTCUT}\n`.repeat(2), 'a rewritten file has lost its picture');
  fs.writeFileSync(kept, 'an older picture');
  await run();
  assert.equal(log('icon.log'), `${SHORTCUT}\n`.repeat(3), 'a new picture');
  assert.deepEqual(fs.readdirSync(path.join(home, 'graft')).filter((f) => f.endsWith('.part')), []);
});

test('the desktop shortcut finds a PC whose address changed by its name, and explains one that\'s off or broken', { skip: needsTools }, async (t) => {
  const { base, home, tool, run } = await pretendMac(t);
  fs.mkdirSync(path.join(home, 'Desktop'));
  assert.equal((await run()).code, 0);
  const file = path.join(home, 'Desktop', SHORTCUT);
  const text = fs.readFileSync(file, 'utf8');
  const env = { HOME: home, PATH: `${path.join(home, 'bin')}:${PATH_WITHOUT_CODEX}`, TMPDIR: home };
  const dead = `http://127.0.0.1:${await freePort()}`;
  const point = (pc: string, name: string) => fs.writeFileSync(file, text.replace(/^PC=.*$/m, () => `PC='${pc}'`).replace(/^PC_BY_NAME=.*$/m, () => `PC_BY_NAME='${name}'`));

  // The pretend Mac's mDNS: curl told where gaming-pc.local is.
  const port = new URL(base).port;
  const realCurl = spawnSync('sh', ['-c', 'command -v curl'], { encoding: 'utf8' }).stdout.trim();
  tool('curl', `exec ${JSON.stringify(realCurl)} --resolve gaming-pc.local:${port}:127.0.0.1 "$@"`);
  if (/^[A-Za-z0-9-]+$/.test(os.hostname().split('.')[0])) assert.ok(text.includes(`\nPC_BY_NAME='http://${os.hostname().split('.')[0]}.local:${port}'\n`));
  point(dead, `http://gaming-pc.local:${port}`);
  const moved = await doubleClick(file, env);
  assert.equal(moved.code, 0, moved.out);
  assert.match(moved.out, /ALL DONE/);
  assert.equal(fs.readFileSync(file, 'utf8'), text, 'and now it knows the new address');

  point(dead, '');
  const off = await doubleClick(file, env);
  assert.equal(off.code, 1);
  assert.ok(off.waited);
  assert.match(off.out, /COULDN'T REACH THE MINECRAFT PC, so nothing was changed/);
  assert.doesNotMatch(off.out, /curl|line \d+/);

  // A PC that breaks off halfway, one that answers with an error, and something else altogether at its address.
  const odd = http.createServer((req, res) => {
    const body = '# GraftKit sync\ntouch "$HOME/pwned"\n';
    if (req.url === '/cut/sync') { res.writeHead(200, { 'Content-Length': 9999 }); res.write(body, () => setTimeout(() => res.destroy(), 50)); }
    else if (req.url === '/broken/sync') { res.writeHead(500); res.end(body); }
    else res.end('<html>touch "$HOME/pwned"</html>');
  });
  await new Promise<void>((resolve) => { odd.listen(0, '127.0.0.1', resolve); });
  t.after(() => { odd.closeAllConnections(); odd.close(); });
  for (const [route, says] of [['cut', /COULDN'T REACH/], ['broken', /THE MINECRAFT PC HAS A PROBLEM/], ['other', /COULDN'T REACH/]] as const) {
    point(`http://127.0.0.1:${portOf(odd)}/${route}`, '');
    const r = await doubleClick(file, env);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, says);
    assert.ok(!fs.existsSync(path.join(home, 'pwned')), `${route}: nothing it sent was run`);
  }
});
