import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { Config } from '../src/config.ts';
import * as mods from '../src/mods.ts';
import * as share from '../src/share.ts';
import { tempServer, graftMod, portOf } from './helpers.ts';

async function startShare(t: TestContext, cfg: Config) {
  const events: share.ShareEvent[] = [];
  const server = await share.listen(cfg, (e) => events.push(e), 0);
  t.after(() => new Promise((res) => { server.closeAllConnections(); server.close(res); }));
  const base = `http://127.0.0.1:${portOf(server)}`;
  const get = (p: string) => fetch(base + p).then(async (r) => ({ status: r.status, text: await r.text() }));
  return { base, events, get };
}

test('the manifest names Minecraft, the launcher installation, Graft and each mod', async (t) => {
  const { cfg } = tempServer(t);
  fs.writeFileSync(path.join(cfg.modsDir, 'zoom-1.0.jar'), graftMod('zoom', '1.0'));
  const { get } = await startShare(t, cfg);
  const lines = (await get('/manifest.txt')).text.trim().split('\n').map((l) => l.split('\t'));
  assert.deepEqual(lines[0], ['minecraft', '26.3']);
  assert.deepEqual(lines[1], ['profile', 'Graft (26.3)']);
  assert.equal(lines[2][0], 'graft');
  assert.deepEqual([lines[3][0], lines[3][3], lines[3][4], lines[3][5]], ['mod', 'zoom-1.0.jar', 'zoom', '1.0']);
});

test('the manifest gives this PC\'s name, unless it\'s an odd one', (t) => {
  const m = mods.manifest(tempServer(t).cfg);
  assert.ok(share.manifestText(m, 'GAMING-PC').endsWith('\nhost\tGAMING-PC\n'));
  for (const odd of ['', "pc';touch x;'", 'a b', 'a\nmod\tx']) assert.doesNotMatch(share.manifestText(m, odd), /^host/m, odd);
});

test('the instructions give the exact command, with the address it was reached on', async (t) => {
  const { cfg } = tempServer(t);
  const { base, get } = await startShare(t, cfg);
  assert.ok((await get('/')).text.includes(`curl -fsSL ${base}/sync | bash`));
});

test('the scripts are served as written, with only the slot filled: the address the Mac connected to', async (t) => {
  const { cfg } = tempServer(t);
  const { base, get } = await startShare(t, cfg);
  for (const name of ['sync', 'debug']) {
    const file = fs.readFileSync(path.join(import.meta.dirname, '..', 'mac', `${name}.sh`), 'utf8');
    assert.equal(file.split(share.SLOT).length, 2, `${name}.sh has exactly one slot`);
    assert.equal((await get(`/${name}`)).text, file.replace(share.SLOT, base));
  }
});

test('the slot never takes what the request says about itself', async (t) => {
  const { cfg } = tempServer(t);
  const server = await share.listen(cfg, () => {}, 0);
  t.after(() => new Promise((res) => { server.closeAllConnections(); server.close(res); }));
  const body = await new Promise<string>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: portOf(server), path: '/sync', headers: { Host: "evil.com';touch /tmp/x;'" } }, (res) => {
      let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve(b));
    }).on('error', reject);
  });
  assert.ok(!body.includes('evil.com'));
  assert.ok(body.includes(`SHARE_URL='http://127.0.0.1:${portOf(server)}'`));
});

test('only files the manifest lists can be downloaded', async (t) => {
  const { cfg } = tempServer(t);
  fs.writeFileSync(path.join(cfg.modsDir, 'zoom-1.0.jar'), graftMod('zoom', '1.0'));
  fs.writeFileSync(path.join(cfg.serverDir, 'secret.jar'), 'x');
  const { get, events } = await startShare(t, cfg);
  assert.equal((await get('/files/mods/zoom-1.0.jar')).status, 200);
  assert.equal((await get('/files/graft.jar')).status, 200);
  for (const p of ['/files/mods/..%2Fsecret.jar', '/files/mods/secret.jar', '/files/server.properties', '/files/mods/']) assert.equal((await get(p)).status, 404, p);
  assert.deepEqual(events.filter((e) => e.what === 'download').map((e) => e.file), ['zoom-1.0.jar', 'graft.jar']);
});

test('reports are saved whole and announced', async (t) => {
  const { cfg } = tempServer(t);
  const { base, events } = await startShare(t, cfg);
  const r = await fetch(`${base}/report?kind=sync`, { method: 'POST', body: 'sync ok: +1\nmore lines' });
  assert.equal(r.status, 200);
  const saved = fs.readdirSync(path.join(cfg.dataDir, 'reports'));
  assert.equal(saved.length, 1);
  assert.match(saved[0], /-sync\.txt$/);
  assert.equal(fs.readFileSync(path.join(cfg.dataDir, 'reports', saved[0]), 'utf8'), 'sync ok: +1\nmore lines');
  assert.equal(events.at(-1)?.summary, 'sync ok: +1');
});

test('an odd Host header never becomes the address in the instructions', async (t) => {
  const { cfg } = tempServer(t);
  const server = await share.listen(cfg, () => {}, 0);
  t.after(() => new Promise((res) => { server.closeAllConnections(); server.close(res); }));
  const text = await new Promise<string>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: portOf(server), path: '/', headers: { Host: 'evil.com;rm -rf' } }, (res) => {
      let body = ''; res.on('data', (d) => { body += d; }); res.on('end', () => resolve(body));
    }).on('error', reject);
  });
  assert.ok(!text.includes('evil.com'));
});

test('the storyteller bridge is served as written, and so is the shortcut\'s picture', async (t) => {
  const { cfg } = tempServer(t);
  const { base, get } = await startShare(t, cfg);
  const icon = await fetch(`${base}/icon.png`);
  assert.equal(icon.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await icon.arrayBuffer()), fs.readFileSync(path.join(import.meta.dirname, '..', 'mac', 'icon.png')));
  assert.equal((await get('/storyteller.cjs')).text, fs.readFileSync(path.join(import.meta.dirname, '..', 'mac', 'storyteller.cjs'), 'utf8'));
});

test('only private IPv4 addresses count as the local network', () => {
  for (const ip of ['10.0.0.1', '172.16.0.1', '172.31.255.254', '192.168.1.20']) assert.ok(share.privateIPv4(ip), ip);
  for (const ip of ['127.0.0.1', '8.8.8.8', '172.15.0.1', '172.32.0.1', '192.169.0.1', '169.254.1.1', '10.0.0.256', '::1', 'fe80::1', '']) assert.ok(!share.privateIPv4(ip), ip);
});

const TOKEN = 'ab'.repeat(32);
const register = (base: string, body: unknown) => fetch(`${base}/storyteller/register`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }).then(async (r) => ({ status: r.status, text: await r.text() }));

test('a bridge registering from outside the local network is refused', async (t) => {
  const { cfg } = tempServer(t);
  const { base, events } = await startShare(t, cfg);
  assert.equal((await register(base, { port: 8766, token: TOKEN })).status, 403); // 127.0.0.1 is no Mac
  assert.ok(!fs.existsSync(path.join(cfg.serverDir, 'config', 'aistoryteller', 'bridge.json')));
  assert.equal(events.filter((e) => e.what === 'storyteller').length, 0);
});

// Registering through one of this machine's own private addresses makes that the connection's remote address, so the
// share sees what it would see from a Mac on the network. Skipped on a machine with no private IPv4 address.
const lan = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal && share.privateIPv4(a.address))?.address;

test('a bridge registers with the address its connection came from, and only changes are announced', { skip: lan ? false : 'no private IPv4 address' }, async (t) => {
  const { cfg } = tempServer(t);
  const { base, events } = await startShare(t, cfg);
  const viaLan = base.replace('127.0.0.1', lan!);
  const file = path.join(cfg.serverDir, 'config', 'aistoryteller', 'bridge.json');

  assert.deepEqual(await register(viaLan, { port: 8766, token: TOKEN, url: 'http://evil.example:1' }), { status: 200, text: 'registered\n' });
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(saved), ['url', 'token', 'registered']);
  assert.equal(saved.url, `http://${lan}:8766`, 'the socket\'s address, never the body\'s');
  assert.equal(saved.token, TOKEN);
  assert.ok(Math.abs(Date.parse(saved.registered) - Date.now()) < 60_000);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['bridge.json'], 'no temp file left behind');
  const announced = () => events.filter((e) => e.what === 'storyteller');
  assert.equal(announced().length, 1);
  assert.equal(announced()[0].summary, `storyteller bridge at http://${lan}:8766`);
  assert.ok(!JSON.stringify(events).includes(TOKEN), 'the token never reaches the dashboard');

  await register(viaLan, { port: 8766, token: TOKEN }); // a heartbeat
  assert.equal(announced().length, 1, 'heartbeats are not news');
  await register(viaLan, { port: 8767, token: TOKEN });
  assert.equal(announced().length, 2, 'a new port is news');
  assert.deepEqual(await register(viaLan, { port: 8768, token: 'cd'.repeat(32) }), { status: 403, text: share.BRIDGE_TAKEN });
  assert.equal(announced().length, 2, 'a refused bridge is not announced');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).url, `http://${lan}:8767`);

  for (const body of [{ port: 80, token: TOKEN }, { port: 70000, token: TOKEN }, { port: 8766.5, token: TOKEN }, { port: '8766', token: TOKEN },
    { port: 8766, token: 'AB'.repeat(32) }, { port: 8766, token: 'ab' }, { port: 8766 }, 'not json', 'null']) {
    assert.equal((await register(viaLan, body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await register(viaLan, { port: 8766, token: TOKEN, pad: 'x'.repeat(5000) })).status, 413);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).token, TOKEN, 'bad registrations change nothing');
});

// Trust on first use, checked without the network: the first bridge's token is the only one let in afterwards.
test('the first bridge to register is trusted; another is refused until bridge.json is deleted', (t) => {
  const { cfg } = tempServer(t);
  const file = path.join(cfg.serverDir, 'config', 'aistoryteller', 'bridge.json');
  const body = (port: number, token: string) => JSON.stringify({ port, token });
  const other = 'cd'.repeat(32);

  assert.deepEqual(share.registerBridge(cfg, '192.168.1.20', body(8766, TOKEN)), [200, 'registered\n', 'http://192.168.1.20:8766'], 'no file yet: trusted');
  assert.deepEqual(share.registerBridge(cfg, '192.168.1.20', body(8766, TOKEN)), [200, 'registered\n', null], 'the same bridge again');
  assert.deepEqual(share.registerBridge(cfg, '192.168.1.31', body(8766, TOKEN)), [200, 'registered\n', 'http://192.168.1.31:8766'],
    'the same token from a new address: the Mac\'s address changed');

  const [code, text, changed] = share.registerBridge(cfg, '192.168.1.66', body(8766, other));
  assert.equal(code, 403, 'another token is refused');
  assert.equal(changed, null);
  assert.match(text, /delete config\/aistoryteller\/bridge\.json in the server folder/, 'and told how to reset');
  assert.ok(!text.includes(TOKEN) && !text.includes(other), 'no token in the answer');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([saved.url, saved.token], ['http://192.168.1.31:8766', TOKEN], 'the trusted bridge is kept');
  assert.equal(share.registerBridge(cfg, '192.168.1.31', body(8766, TOKEN.slice(0, 62) + 'cd'))[0], 403, 'a token that is nearly right is refused too');

  for (const damaged of ['{ not json', 'null', '{"url":"http://192.168.1.31:8766"}']) {
    fs.writeFileSync(file, damaged);
    assert.equal(share.registerBridge(cfg, '192.168.1.31', body(8766, TOKEN))[0], 403, `a file that vouches for nobody: ${damaged}`);
    assert.equal(fs.readFileSync(file, 'utf8'), damaged, 'and is left as it was');
  }

  fs.rmSync(file);
  assert.deepEqual(share.registerBridge(cfg, '192.168.1.66', body(8770, other)), [200, 'registered\n', 'http://192.168.1.66:8770'], 'deleted: the next one is trusted');
  assert.equal(share.registerBridge(cfg, '192.168.1.31', body(8766, TOKEN))[0], 403, 'and the old one is now the stranger');
});
