// Every mode end to end, with fake-agents.js standing in for the three programs: free, fast and the same every time.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function start(t, env = {}) {
  const probe = http.createServer().listen(0, '127.0.0.1'); // Windows picks a free port, so test runs side by side never clash
  await new Promise((ok) => probe.on('listening', ok));
  const { port } = probe.address(), home = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-modes-'));
  probe.close();
  const p = spawn(process.execPath, ['server.js'], { cwd: import.meta.dirname, env: { ...process.env, USERPROFILE: home, HOME: home, PORT: String(port), TRIO_DATA: path.join(home, 'sessions'), TRIO_APP: '', TRIO_CLI: path.join(import.meta.dirname, 'fake-agents.js'), ...env } });
  let log = '';
  p.stderr.on('data', (d) => (log += d));
  await new Promise((ok, bad) => { p.stdout.on('data', (d) => /running/.test(d) && ok()); p.on('exit', () => bad(new Error('server exited: ' + log))); });
  const base = `http://127.0.0.1:${port}`, token = (await (await fetch(base)).text()).match(/const TOKEN = '(\w+)'/)[1];
  const api = (u, body) => fetch(`${base}/api/${u}`, { method: body ? 'POST' : 'GET', headers: { 'x-token': token }, body: body && JSON.stringify(body) }).then((r) => r.json());
  t.after(async () => { // stop what the goal started first, or its folder can't be removed
    for (const c of await api('sessions').catch(() => [])) await api(`sessions/${c.id}/runstop`, {}); // a test may have closed Trio already
    await new Promise((r) => setTimeout(r, 700));
    p.kill();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const idle = async (id) => { for (;;) { const s = await api(`sessions/${id}`); if (!s.busy) return s; await new Promise((r) => setTimeout(r, 60)); } };
  const chat = async (text, o = {}) => { const { id } = o.id ? o : await api('sessions', {}); const r = await api(`sessions/${id}/send`, { text, mode: 'one', agent: 'claude', speed: 'auto', ...o }); assert.ok(r.ok, r.error); return idle(id); };
  return { api, chat, idle, home, base, token, p };
}
const last = (s) => s.messages.at(-1);

test('modes: one, all three, @mentions, split, and a check by another agent', async (t) => {
  const { api, chat, idle } = await start(t);
  let s = await chat('Write a poem');
  assert.equal(last(s).text, 'claude on claude-sonnet-5-6: Write a poem');
  assert.deepEqual([last(s).model, last(s).usage], ['Sonnet 5.6', { input: 100, output: 10 }]);

  s = await chat('Write a poem', { mode: 'all' });
  assert.deepEqual(s.messages.slice(1).map((m) => [m.agent, m.status]), [['claude', 'done'], ['gpt', 'done'], ['gemini', 'done']]);

  s = await chat('@gemini find X, @gpt check Y');
  assert.deepEqual(s.messages.slice(1).map((m) => [m.agent, m.task]), [['gemini', 'find X'], ['gpt', 'check Y']]);

  s = await chat('Plan my trip', { mode: 'split' });
  assert.deepEqual(s.messages.slice(1).map((m) => `${m.agent} ${m.kind}`), ['claude plan', 'gpt subtask', 'gemini subtask', 'claude merge']);

  const drawn = last(await chat('Draw a kite', { agent: 'gpt' }));
  assert.deepEqual([drawn.status, drawn.text, drawn.files?.length], ['done', '', 1], 'a picture without words is an answer');

  await api(`sessions/${s.id}/review`, { messageId: last(s).id, agent: 'gpt' });
  assert.deepEqual([last(await idle(s.id)).agent, last(await idle(s.id)).kind], ['gpt', 'review']);
});

test('models: the task picks one, Fast and Deep override it, your own pick wins, and an unavailable one steps down', async (t) => {
  const { api, chat } = await start(t);
  const used = async (text, o) => last(await chat(text, o)).model;
  assert.equal(await used('What is the capital of Japan?'), 'Haiku 5.5');
  assert.equal(await used('Debug this function'), 'Opus 5.6');
  assert.equal(await used('Debug this function', { speed: 'fast' }), 'Sonnet 5.6');
  assert.equal(await used('What is the capital of Japan?', { speed: 'deep' }), 'Opus 5.6');
  assert.equal(await used('Debug this, needs model sonnet'), 'Sonnet 5.6', 'Opus is missing on this plan: Sonnet answers');
  await api('models', { agent: 'claude', model: 'claude-opus-4-8' });
  assert.equal(await used('What is the capital of Japan?'), 'Opus 4.8');
  const s = await chat('Say hi, needs model sonnet');
  assert.deepEqual([last(s).status, last(s).model], ['error', 'Opus 4.8'], 'a model you chose is never swapped silently');
});

test('limits: read from all three, and Auto saves the last of a plan', async (t) => {
  const { api, chat } = await start(t, { FAKE_GPT_USED: '95' });
  const { limits } = await api('agents/limits');
  assert.deepEqual(Object.entries(limits).map(([a, l]) => [a, l.map((x) => [x.name, x.left])]), [['claude', [['5 hours', 70], ['Week', 50]]], ['gpt', [['5 hours', 60], ['Week', 5]]], ['gemini', [['Week', 95]]]].sort(([a], [b]) => Object.keys(limits).indexOf(a) - Object.keys(limits).indexOf(b)));
  const s = await chat('Debug this function', { agent: 'gpt' });
  assert.match(last(s).model, /Sol/, '5% of the week left: not the strongest model');
  assert.deepEqual(s.low, { gpt: 5 });
  assert.match(last(await chat('Debug this function', { agent: 'gpt', speed: 'deep' })).model, /Astra/, 'Deep still means deep');
  assert.ok((await api('agents/limits')).used.gpt >= 440);
});

test('failures: the card knows why, and the question can go to another agent', async (t) => {
  const { api, chat, idle } = await start(t);
  let s = await chat("Hello. fail claude: You've hit your limit · resets 3pm (Asia/Kolkata)", { files: [] });
  assert.deepEqual([last(s).status, last(s).problem, last(s).text], ['error', 'limit', ''], 'the error is not shown as an answer too');
  assert.match(last(s).error, /resets 3pm/);
  await api(`sessions/${s.id}/retry`, { messageId: last(s).id, agent: 'gemini' });
  s = await idle(s.id);
  assert.deepEqual([last(s).agent, last(s).status, last(s).group], ['gemini', 'done', s.messages[0].group]);
  assert.match(last(s).text, /Hello\./);

  s = await chat('fail gpt: 401 Unauthorized: please log in again', { agent: 'gpt' });
  assert.equal(last(s).problem, 'signin');
  assert.ok((await api(`sessions/${s.id}/retry`, { messageId: 'nope', agent: 'gpt' })).error);

  const { id } = await api('sessions', {});
  await api(`sessions/${id}/send`, { text: 'wait for me', mode: 'one', agent: 'claude' });
  await new Promise((r) => setTimeout(r, 400));
  await api(`sessions/${id}/stop`, {});
  s = await idle(id);
  assert.deepEqual([last(s).status, last(s).problem], ['stopped', '']);
});

test('approval: a refused command waits for the OK, then the agent goes on', async (t) => {
  const { api, chat, idle, home } = await start(t);
  const { id } = await api('sessions', {}), work = path.join(home, 'app');
  fs.mkdirSync(work);
  await api(`sessions/${id}/settings`, { workspace: work });
  let s = await chat('This needs a command', { id });
  assert.deepEqual(last(s).approvals.map((a) => a.command), ['npm run lint']);
  await api(`sessions/${id}/approve`, { messageId: last(s).id });
  s = await idle(id);
  assert.deepEqual([last(s).kind, last(s).text, s.allowed], ['continue', 'Done after your OK.', ['npm run lint']]);
});

test('goal: builds, fixes what the check and the review find, and stops when it is really done', async (t) => {
  const { api, chat, idle, home } = await start(t);
  let s = await chat('Build a tiny site', { mode: 'goal' });
  const plan = last(s);
  assert.ok(plan.goal, plan.error + plan.text);
  assert.deepEqual([plan.goal.state, plan.approvals.map((a) => a.command)], ['waiting', ['node setup.js', 'node check.js', 'node site.js']]);
  assert.equal(s.workspace, path.join(home, 'Trio Projects', 'build-a-tiny-site'));
  assert.ok(!fs.existsSync(path.join(s.workspace, 'site.js')), 'nothing is built before the OK');

  await api(`sessions/${s.id}/approve`, { messageId: plan.id });
  s = await idle(s.id);
  const g = s.messages.find((m) => m.goal).goal;
  assert.equal(g.state, 'done', g.step);
  assert.match(g.step, /Gemini and GPT found nothing left to fix/);
  assert.equal(g.round, 3);
  const builds = s.messages.filter((m) => m.kind === 'build');
  assert.deepEqual(builds[0].checks.map((c) => [c.name, c.ok]), [['node setup.js', true], ['node check.js', false]], 'round 1: the check fails, so the app is not started');
  assert.match(builds[0].checks[1].out, /the total is wrong/);
  assert.ok(builds[1].checks.length === 3 && builds[1].checks.every((c) => c.ok), 'round 2: check, start and page are fine');
  assert.deepEqual(s.messages.filter((m) => m.kind === 'review').map((m) => `${m.agent} ${m.task}`), ['gpt round 2', 'gemini round 2', 'gpt round 3'], 'only the one with open points looks again');
  assert.ok(s.messages.every((m) => m.kind === 'goal' || !m.approvals), 'after the first OK nothing asks again');
  assert.deepEqual([s.run.running, /^http:\/\/127\.0\.0\.1:\d+/.test(s.run.url)], [true, true], 'the finished app is left running');
  assert.deepEqual([...new Set(builds.map((m) => m.model))], ['Sonnet 5.6']);
});

test('goal: a review the builder does not follow comes to you, not around again', async (t) => {
  const { api, chat, idle } = await start(t);
  let s = await chat('Build a stubborn site', { mode: 'goal' });
  await api(`sessions/${s.id}/approve`, { messageId: last(s).id });
  s = await idle(s.id);
  const g = s.messages.find((m) => m.goal).goal;
  assert.deepEqual([g.state, g.round, g.step], ['stuck', 3, 'It runs and passes its checks. GPT still has a point, but Claude saw nothing to change. Read both and decide.']);
  assert.match(g.feedback, /GPT's review:\n1\. site\.js: no title/);
  assert.deepEqual(s.messages.filter((m) => m.kind === 'review').map((m) => `${m.agent} ${m.task}`), ['gpt round 2', 'gemini round 2']);
});

const NO_CLAUDE = 'fail claude: Not logged in · Please run /login';
const cards = (s) => s.messages.slice(1).map((m) => `${m.agent} ${m.kind} ${m.status}`);

test('lead: without Claude, GPT leads Split, and a part that fails is done by the leader', async (t) => {
  const { api, chat, idle } = await start(t);
  let s = await chat(`Plan my trip\n${NO_CLAUDE}`, { mode: 'split' });
  assert.deepEqual(cards(s), ['gpt plan done', 'gpt subtask done', 'gemini subtask done', 'gpt merge done']);
  assert.equal(s.messages[1].task, "Claude isn't signed in, so GPT leads");

  s = await chat('Plan my trip\nfail gemini: quota used up', { mode: 'split' });
  assert.deepEqual(cards(s), ['claude plan done', 'gpt subtask done', 'gemini subtask error', 'claude subtask done', 'claude merge done']);

  s = await chat('Plan my trip, needs model luna please', { mode: 'split' }); // a free ChatGPT account may only have the smallest model
  assert.match(s.messages[1].model, /luna/i);
  assert.deepEqual([s.messages[1].agent, last(s).kind, last(s).status], ['gpt', 'merge', 'done']);

  s = await chat(`Plan my trip\n${NO_CLAUDE}\nfail gpt: You've hit your usage limit.\nfail gemini: quota used up`, { mode: 'split' });
  assert.deepEqual([cards(s), last(s).problem], [['gpt plan error'], 'limit'], 'one card, and it is about the agent you use');
  assert.match(last(s).error, /^Claude: Not logged in.*\nGPT: You've hit.*\nGemini: quota/);
  await api(`sessions/${s.id}/retry`, { messageId: last(s).id, agent: 'gpt' });
  assert.deepEqual(cards(await idle(s.id)), ['gpt plan error', 'gpt plan error'], 'Try again splits again');
});

test('lead: without Claude, GPT builds the goal and Gemini reviews it', async (t) => {
  const { api, chat, idle } = await start(t);
  let s = await chat(`Build a tiny site\n${NO_CLAUDE}`, { mode: 'goal' });
  assert.deepEqual([last(s).agent, last(s).task, last(s).goal?.state], ['gpt', "Claude isn't signed in, so GPT leads", 'waiting']);
  await api(`sessions/${s.id}/approve`, { messageId: last(s).id });
  s = await idle(s.id);
  assert.match(s.messages.find((m) => m.goal).goal.step, /^It runs, passes its checks, and Gemini found nothing left to fix\.$/);
  assert.deepEqual(cards(s).slice(1), ['gpt build done', 'gpt build done', 'gemini review done'], 'Claude is not asked for a review it cannot give');
});

test('quit: closing the window also stops the app it runs', { timeout: 20e3 }, async (t) => {
  const { api, home, base, token, p } = await start(t, { TRIO_APP: '1', TRIO_REST: '2000' });
  const { id } = await api('sessions', {}), dir = path.join(home, 'app');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'app.cjs'), "require('fs').writeFileSync('pid', String(process.pid)); setTimeout(() => {}, 8e3)"); // ends by itself, should Trio not do it
  const page = http.get(`${base}/api/sessions/${id}/events?token=${token}`);
  await new Promise((ok) => page.on('response', ok));
  await api(`sessions/${id}/settings`, { workspace: dir });
  await api(`sessions/${id}/run`, { cmd: 'node app.cjs' });
  let app = 0;
  while (!app) { await new Promise((r) => setTimeout(r, 50)); try { app = Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8')); } catch { /* not started yet */ } }
  page.destroy();
  await new Promise((ok) => p.on('exit', ok));
  assert.throws(() => process.kill(app, 0), { code: 'ESRCH' }, 'the app is still running');
});

test('update notice: a newer release is offered, and GitHub is not asked on every visit', async (t) => {
  let asked = 0;
  const github = http.createServer((q, r) => { asked++; r.end('{"tag_name":"v99.0.0"}'); });
  await new Promise((ok) => github.listen(0, '127.0.0.1', ok));
  t.after(() => github.close());
  const { api } = await start(t, { TRIO_RELEASE: `http://127.0.0.1:${github.address().port}` });
  assert.deepEqual([await api('update'), await api('update'), asked], [{ version: '99.0.0' }, { version: '99.0.0' }, 1]);

  const offline = await start(t, { TRIO_RELEASE: 'http://127.0.0.1:1' });
  assert.deepEqual(await offline.api('update'), { version: '' });
});
