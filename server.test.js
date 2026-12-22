// Starts the real server on a spare port with a throwaway data folder, and checks the file route that serves files from disk.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('file route: needs the token, stays in uploads, serves ranges', async (t) => {
  const port = 4390 + Math.floor(Math.random() * 100);
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-test-'));
  const p = spawn(process.execPath, ['server.js'], { cwd: import.meta.dirname, env: { ...process.env, PORT: String(port), TRIO_DATA: data, TRIO_APP: '' } });
  t.after(() => { p.kill(); fs.rmSync(data, { recursive: true, force: true }); });
  await new Promise((ok, bad) => { p.stdout.on('data', (d) => /running/.test(d) && ok()); p.on('exit', () => bad(new Error('server exited'))); });

  const base = `http://127.0.0.1:${port}`;
  const token = (await (await fetch(base)).text()).match(/const TOKEN = '(\w+)'/)[1];
  const api = (u, o = {}) => fetch(base + '/api/sessions' + u, { ...o, headers: { 'x-token': token, ...o.headers } });

  const { id } = await (await api('', { method: 'POST', body: '{}' })).json();
  fs.rmSync(path.join(data, id, 'uploads'), { recursive: true }); // as after copying a chat folder: upload must recreate it
  const { name } = await (await api(`/${id}/upload?name=dot.png`, { method: 'POST', body: Buffer.from('0123456789') })).json();

  const file = `${base}/api/sessions/${id}/file/`;
  let r = await fetch(file + name);
  assert.equal(r.status, 403, 'no token, no file');
  r = await fetch(`${file}${name}?token=${token}`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/png');
  assert.equal(await r.text(), '0123456789');
  for (const bad of ['..%5Csession.json', 'session.json', '%2e%2e%2fsession.json']) assert.equal((await fetch(`${file}${bad}?token=${token}`)).status, 404, bad);

  r = await fetch(`${file}${name}?token=${token}`, { headers: { range: 'bytes=2-4' } });
  assert.equal(r.status, 206);
  assert.equal(await r.text(), '234');
  r = await fetch(`${file}${name}?token=${token}`, { headers: { range: 'bytes=-3' } });
  assert.equal(await r.text(), '789', 'bytes=-3 is the last 3 bytes');

  // chat list: rename and pin change only what was sent, search finds titles, delete moves the chat to the trash
  const { id: other } = await (await api('', { method: 'POST', body: '{}' })).json();
  await api(`/${id}/settings`, { method: 'POST', body: JSON.stringify({ title: 'Heart diagram' }) });
  await api(`/${other}/settings`, { method: 'POST', body: JSON.stringify({ pinned: true }) });
  let list = await (await api('')).json();
  assert.deepEqual(list.map((c) => [c.title, c.pinned]), [['New chat', true], ['Heart diagram', false]]);
  assert.equal((await (await api(`/${id}`)).json()).workspace, '', 'renaming kept the project folder setting');
  assert.deepEqual((await (await api('?q=heart')).json()).map((c) => c.id), [id]);
  assert.equal((await api(`/${id}/delete`, { method: 'POST', body: '{}' })).status, 200);
  list = await (await api('')).json();
  assert.deepEqual(list.map((c) => c.id), [other]);
  assert.ok(fs.existsSync(path.join(data, '..', 'trash', id, 'session.json')), 'deleted chat is in the trash');
  fs.rmSync(path.join(data, '..', 'trash', id), { recursive: true });
});

test('agents route: a PC with nothing installed says so, and never signs in to a missing agent', async (t) => {
  const port = 4490 + Math.floor(Math.random() * 100);
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-test-'));
  const { PATH, Path, ...rest } = process.env;
  const p = spawn(process.execPath, ['server.js'], { cwd: import.meta.dirname, env: { ...rest, PATH: data, APPDATA: data, LOCALAPPDATA: data, USERPROFILE: data, HOME: data, PORT: String(port), TRIO_DATA: path.join(data, 'sessions'), TRIO_APP: '' } });
  t.after(() => { p.kill(); fs.rmSync(data, { recursive: true, force: true }); });
  await new Promise((ok, bad) => { p.stdout.on('data', (d) => /running/.test(d) && ok()); p.on('exit', () => bad(new Error('server exited'))); });

  const base = `http://127.0.0.1:${port}`;
  const token = (await (await fetch(base)).text()).match(/const TOKEN = '(\w+)'/)[1];
  const agents = (u = '', o = {}) => fetch(base + '/api/agents' + u, { ...o, headers: { 'x-token': token } });
  assert.equal((await fetch(base + '/api/agents')).status, 403, 'needs the token');
  const all = await (await agents()).json();
  assert.deepEqual(all.map((a) => [a.agent, a.installed, a.signedIn]), [['claude', false, false], ['gpt', false, false], ['gemini', false, false]]);
  assert.equal((await agents('/claude/login', { method: 'POST' })).status, 400);
  assert.equal((await agents('/nobody/install', { method: 'POST' })).status, 404);
  assert.equal((await agents('/claude/other', { method: 'POST' })).status, 404);

  // your own model pick is kept, an unknown one is refused, and '' goes back to Auto
  const models = (body) => fetch(base + '/api/models', { method: body ? 'POST' : 'GET', headers: { 'x-token': token }, body: body && JSON.stringify(body) });
  assert.equal((await models({ agent: 'claude', model: 'x --dangerous' })).status, 400);
  assert.equal((await (await models({ agent: 'claude', model: 'claude-opus-5-6' })).json())[0].choice, 'claude-opus-5-6');
  assert.equal((await (await models({ agent: 'claude', model: '' })).json())[0].choice, '');

  // a goal without a project folder gets one of its own, and a missing agent ends it with a clear error
  const chat = (u = '', body) => fetch(base + '/api/sessions' + u, { method: body ? 'POST' : 'GET', headers: { 'x-token': token }, body: body && JSON.stringify(body) }).then((r) => r.json());
  const { id } = await chat('', {});
  await chat(`/${id}/send`, { text: 'Build me a habit tracker please', mode: 'goal' });
  let c;
  do { await new Promise((r) => setTimeout(r, 50)); c = await chat(`/${id}`); } while (c.busy);
  assert.equal(c.workspace, path.join(data, 'Trio Projects', 'build-me-a-habit-tracker'));
  assert.ok(fs.statSync(c.workspace).isDirectory());
  assert.match(c.messages.at(-1).error, /isn't installed/);
  assert.ok((await chat(`/${id}/goal`, { messageId: c.messages.at(-1).id })).error, 'a failed plan cannot be continued');
});
