// The storyteller bridge (mac/storyteller.cjs) run in-process, with a pseudo `codex` first on PATH: a bash script that
// records its arguments, working folder and stdin, and writes its answer to the --output-last-message file the way the
// real one does. What it does is set by a `mode` file beside it.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import storyteller from '../mac/storyteller.cjs';
import { portOf } from './helpers.ts';

const needsBash = spawnSync('sh', ['-c', 'command -v bash']).status === 0 ? false : 'needs bash';

const FAKE_CODEX = `#!/bin/bash
here="$(dirname "$0")"
mode="$(cat "$here/mode" 2>/dev/null)"
case "$1" in
  --version) echo "codex-cli 9.9.9"; exit 0 ;;
  login) echo "Logged in using ChatGPT"; exit 0 ;;
esac
printf '%s\\n' "$@" > "$here/args"
pwd > "$here/cwd"
out=""; prev=""
for a in "$@"; do [ "$prev" = "--output-last-message" ] && out="$a"; prev="$a"; done
prompt="$(cat)"
printf '%s' "$prompt" > "$here/prompt"
case "$mode" in
  slow) sleep 1 ;;
  hang) sleep 30 ;;
  nologin) echo "Error: Not logged in. Run codex login." >&2; exit 1 ;;
  garbage) echo "I would rather not." > "$out"; exit 0 ;;
  old) for a in "$@"; do [ "$a" = "--output-schema" ] && { echo "error: unexpected argument '--output-schema' found" >&2; exit 2; }; done ;;
esac
if [ "$mode" = fenced ] || [ "$mode" = old ]; then
  printf 'Here you go:\\n\`\`\`json\\n{"narration":"A wolf howls.","commands":["say hi"]}\\n\`\`\`\\n' > "$out"
else
  printf '{"narration":"Told: %s","commands":["say hi","time set night"]}' "\${prompt:0:12}" > "$out"
fi
`;

type Reply = { status: number; body: any };

async function bridge(t: TestContext, { mode = '', timeoutMs = 10_000, codex = true, shareBase = undefined as string | undefined } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'graftkit-story-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin'), dir = path.join(root, 'graft');
  fs.mkdirSync(bin);
  if (codex) { fs.writeFileSync(path.join(bin, 'codex'), FAKE_CODEX); fs.chmodSync(path.join(bin, 'codex'), 0o755); }
  fs.writeFileSync(path.join(bin, 'mode'), mode);
  const logs: string[] = [];
  const env = { ...process.env, PATH: codex ? `${bin}:${process.env.PATH}` : bin };
  const b = await storyteller.start({ dir, port: 0, host: '127.0.0.1', env, timeoutMs, shareBase, log: (l: string) => logs.push(l) });
  t.after(() => b.stop());
  const call = async (p: string, { method = 'GET', body = undefined as string | undefined, token = b.token as string | null } = {}): Promise<Reply> => {
    const r = await fetch(`http://127.0.0.1:${b.port}${p}`, { method, body, headers: token === null ? {} : { Authorization: `Bearer ${token}` } });
    return { status: r.status, body: await r.json() };
  };
  const story = (prompt: unknown) => call('/story', { method: 'POST', body: JSON.stringify({ prompt }) });
  const seen = (name: string) => { try { return fs.readFileSync(path.join(bin, name), 'utf8'); } catch { return ''; } };
  return { b, dir, bin, logs, call, story, seen };
}

test('the token is made once, 64 hex characters readable only by the owner, then reused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'graftkit-token-'));
  try {
    const first = storyteller.loadToken(dir);
    assert.match(first, /^[0-9a-f]{64}$/);
    const file = path.join(dir, 'storyteller-token');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(storyteller.loadToken(dir), first);
    fs.chmodSync(file, 0o644);
    assert.equal(storyteller.loadToken(dir), first);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'loosened permissions are tightened again');
    fs.writeFileSync(file, 'damaged');
    const fresh = storyteller.loadToken(dir);
    assert.match(fresh, /^[0-9a-f]{64}$/);
    assert.notEqual(fresh, first);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the JSON is found in a bare, fenced or chatty answer', () => {
  const want = { narration: 'n {x}', commands: ['say a'] };
  assert.deepEqual(storyteller.extractJson(JSON.stringify(want)), want);
  assert.deepEqual(storyteller.extractJson('```json\n' + JSON.stringify(want) + '\n```'), want);
  assert.deepEqual(storyteller.extractJson('```\n' + JSON.stringify(want) + '\n```'), want);
  assert.deepEqual(storyteller.extractJson('Sure! ' + JSON.stringify(want) + ' Enjoy {the} night.'), want);
  assert.throws(() => storyteller.extractJson('no story today'), /no JSON/);
  assert.throws(() => storyteller.extractJson('{broken'), /no JSON/);
  assert.deepEqual(storyteller.toStory({ narration: 'x', commands: 'say' }).error, 'Codex\'s answer has no "commands" list of strings');
});

test('every request needs the token', { skip: needsBash }, async (t) => {
  const { call, b } = await bridge(t);
  assert.equal((await call('/health', { token: null })).status, 401);
  assert.equal((await call('/health', { token: 'f'.repeat(64) })).status, 401);
  assert.equal((await call('/health', { token: b.token.slice(1) })).status, 401);
  assert.equal((await call('/story', { method: 'POST', body: '{"prompt":"x"}', token: null })).status, 401);
  assert.equal((await call('/nope')).status, 404);
});

test('health reports the Codex version and whether a story is running', { skip: needsBash }, async (t) => {
  const { call } = await bridge(t);
  assert.deepEqual(await call('/health'), { status: 200, body: { ok: true, codex: 'codex-cli 9.9.9', busy: false } });
});

test('a story runs codex exec read-only with the schema, the prompt on stdin, and returns its answer', { skip: needsBash }, async (t) => {
  const { story, seen, dir, logs, b } = await bridge(t);
  const prompt = 'A traveller steps into a dark forest at night. ' + 'x'.repeat(200);
  const r = await story(prompt);
  assert.deepEqual(r, { status: 200, body: { narration: 'Told: A traveller ', commands: ['say hi', 'time set night'] } });
  const args = seen('args').trimEnd().split('\n');
  const work = path.join(dir, 'storyteller-work');
  assert.deepEqual(args.slice(0, 7), ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '-c', 'model_reasoning_effort="low"', '--output-schema'],
    'read-only, at low reasoning effort, with the schema');
  assert.equal(args[7], path.join(dir, 'storyteller-schema.json'));
  assert.equal(args[8], '--output-last-message');
  assert.deepEqual(args.slice(10), ['-C', work, '-']);
  assert.equal(seen('prompt'), prompt);
  assert.equal(seen('cwd').trim(), fs.realpathSync(work));
  const schema = JSON.parse(fs.readFileSync(args[7], 'utf8'));
  assert.deepEqual(schema.required, ['narration', 'commands']);
  assert.equal(schema.additionalProperties, false);
  assert.ok(!fs.existsSync(args[9]), 'the answer file is cleaned up');
  const all = logs.join('\n');
  assert.ok(!all.includes(b.token), 'the token is never logged');
  assert.ok(!all.includes(prompt), 'the prompt is only logged in part');
  assert.match(all, /story done in [\d.]+ s: 2 command\(s\)/);
});

test('a fenced answer is accepted, and an older Codex without --output-schema is retried without it', { skip: needsBash }, async (t) => {
  const { story, seen } = await bridge(t, { mode: 'old' });
  assert.deepEqual(await story('hello'), { status: 200, body: { narration: 'A wolf howls.', commands: ['say hi'] } });
  assert.ok(!seen('args').includes('--output-schema'), 'the second run went without it');
  assert.ok(seen('args').includes('model_reasoning_effort="low"\n'), 'still at low reasoning effort');
});

test('only one story runs at a time', { skip: needsBash }, async (t) => {
  const { story, call, seen } = await bridge(t, { mode: 'slow' });
  const first = story('first');
  while (!seen('args')) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(await story('second'), { status: 429, body: { error: 'busy' } });
  assert.equal((await call('/health')).body.busy, true);
  assert.equal((await first).status, 200);
  assert.equal((await call('/health')).body.busy, false);
  assert.equal((await story('third')).status, 200, 'free again');
});

test('a Codex run that takes too long is stopped, with everything it started', { skip: needsBash }, async (t) => {
  const { story, call } = await bridge(t, { mode: 'hang', timeoutMs: 300 });
  const started = Date.now();
  const r = await story('hello');
  assert.equal(r.status, 502);
  assert.match(r.body.error, /took longer than 0 s and was stopped/);
  assert.ok(Date.now() - started < 5000, 'the sleep it started was stopped too, so the run ended promptly');
  assert.equal((await call('/health')).body.busy, false);
});

test('failures come back as short, useful 502s; bad bodies as 400s', { skip: needsBash }, async (t) => {
  const nologin = await bridge(t, { mode: 'nologin' });
  assert.deepEqual(await nologin.story('x'), { status: 502, body: { error: 'codex is not logged in: run codex login on the Mac' } });
  const garbage = await bridge(t, { mode: 'garbage' });
  assert.deepEqual(await garbage.story('x'), { status: 502, body: { error: 'could not parse Codex\'s answer: I would rather not.' } });
  const missing = await bridge(t, { codex: false });
  assert.equal((await missing.call('/health')).body.codex, '');
  assert.match((await missing.story('x')).body.error, /^codex not found/);

  const { call, story } = nologin;
  assert.equal((await story('')).status, 400);
  assert.equal((await story(42)).status, 400);
  assert.equal((await call('/story', { method: 'POST', body: 'not json' })).status, 400);
  assert.equal((await call('/story', { method: 'POST', body: JSON.stringify({ prompt: 'x'.repeat(70_000) }) })).status, 413);
});

test('it registers its port and token with the share, and carries on when the share is away', { skip: needsBash }, async (t) => {
  const got: { url: string; body: string }[] = [];
  const share = http.createServer((req, res) => {
    let body = ''; req.on('data', (d) => { body += d; });
    req.on('end', () => { got.push({ url: req.url ?? '', body }); res.end('registered\n'); });
  });
  await new Promise<void>((r) => share.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { share.closeAllConnections(); share.close(r); }));
  const { b, logs } = await bridge(t, { shareBase: `http://127.0.0.1:${portOf(share)}` });
  assert.equal(got.length, 1);
  assert.equal(got[0].url, '/storyteller/register');
  assert.deepEqual(JSON.parse(got[0].body), { port: b.port, token: b.token });
  assert.match(logs.join('\n'), /registered with http:\/\/127\.0\.0\.1/);

  const away = await bridge(t, { shareBase: 'http://127.0.0.1:9' });
  assert.equal((await away.call('/health')).status, 200);
  assert.match(away.logs.join('\n'), /could not register with http:\/\/127\.0\.0\.1:9/);
});

test('for singleplayer it writes bridge.json in the game folder, pointing at itself', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'graftkit-game-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const gameDir = path.join(root, 'minecraft');
  const b = await storyteller.start({ dir: path.join(root, 'graft'), gameDir, port: 0, host: '127.0.0.1', env: { PATH: root }, log: () => {} });
  t.after(() => b.stop());
  const file = path.join(gameDir, 'config', 'aistoryteller', 'bridge.json');
  const written = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(written.url, "http://127.0.0.1:" + b.port);
  assert.equal(written.token, b.token);
  assert.ok(!Number.isNaN(Date.parse(written.registered)));
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the token stays private');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['bridge.json'], 'no temp file left behind');
});
