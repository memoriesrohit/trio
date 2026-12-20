// Trio: one chat where Claude, GPT and Gemini work together, on your own subscriptions through their official CLIs.
// Start: node server.js, then open http://127.0.0.1:4317
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as L from './lib.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = process.env.TRIO_DATA || path.join(ROOT, 'data', 'sessions'); // tests point this at a temp folder
const PORT = Number(process.env.PORT) || 4317;
const TOKEN = crypto.randomBytes(24).toString('hex'); // every API call must carry it; only the page served here knows it
const NPM = path.join(process.env.APPDATA || '', 'npm', 'node_modules');
const CLI = {
  claude: [path.join(NPM, '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')],
  gpt: [process.execPath, path.join(NPM, '@openai', 'codex', 'bin', 'codex.js')],
  gemini: [path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe')], // Google's Antigravity CLI, on your Google sign-in
};
const READ = { claude: L.readClaude, gpt: L.readCodex, gemini: L.readGemini };
// Children never see Claude/Anthropic variables from whatever started this server, so Claude runs on your own Pro sign-in.
const ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC)/i.test(k)));
const TIMEOUT = 15 * 60e3;
const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
const PICTURE = /\.(png|jpe?g|gif|webp|svg|mp4|webm|mov|mp3|wav|ogg|m4a)$/i; // media agents may make and the chat shows
const TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4' };
// Told to every agent, so pictures show up in the chat instead of being described.
const MEDIA = {
  claude: 'To show a diagram, chart, flowchart or labelled drawing, put one complete, self-contained SVG (with a viewBox, readable labels, no scripts) in a ```svg code block: Trio shows it as a picture. Prefer that to writing image files.',
  gpt: 'When a picture helps (a diagram, illustration or photo-style image), make it with your image tool: Trio shows it in the chat. Make one image unless asked for more. For simple charts or flowcharts you may instead reply with a complete SVG in a ```svg code block.',
  gemini: 'When a picture helps, generate one image and then finish: do not redraw it to fix small details, mention them in your reply instead. Trio shows your image in the chat. For simple charts or flowcharts you may instead reply with a complete SVG in a ```svg code block.',
};
const HOME = process.env.USERPROFILE || process.env.HOME || '';
const UPLOAD = /^\w[\w.-]*$/; // the only names the upload handler creates

// Fast: quicker, cheaper thinking on every agent (and Sonnet for Claude). Deep: each agent's default model, thinking hard.
const SPEEDS = ['fast', 'deep'];
const effort = (speed) => (speed === 'deep' ? 'high' : 'low');
const speedArgs = (agent, speed) => agent === 'gpt' ? ['-c', `model_reasoning_effort=${effort(speed)}`]
  : [...(agent === 'claude' && speed !== 'deep' ? ['--model', 'sonnet'] : []), '--effort', effort(speed)];
// Internal jobs (planning, memory) need no tools, so Claude skips its ~20k-token default setup.
const CLAUDE_QUICK = ['-p', '--output-format', 'stream-json', '--verbose', '--safe-mode', '--permission-prompts', 'none', ...speedArgs('claude', 'fast'),
  '--no-session-persistence', '--system-prompt', 'You are a precise assistant inside a team chat app. Follow the instructions in the message exactly.', '--tools', ''];
// Gemini reads and searches; writing, commands and downloads are refused outright, and it carries on without them (tested).
const GEMINI = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--no-server', '--settings',
  JSON.stringify({ permissions: { deny: ['write_file(*)', 'command(*)', 'download_url(*)', 'execute_url(*)'] } })];
// Without a project folder Claude only reads and searches: each tool's instructions cost tokens on every message.
const claudeArgs = (dir, { resume, edits, rules = [], build = true } = {}) => [
  '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--safe-mode',
  '--permission-prompts', 'none', // whatever needs your OK is refused and comes back as an approval card
  '--add-dir', dir,
  '--tools', 'Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', ...(build ? ['Write', 'Edit', 'PowerShell', 'Bash', 'TaskCreate', 'TaskUpdate'] : []),
  '--allowedTools', 'WebSearch', 'WebFetch', ...rules,
  ...(resume ? ['--resume', resume] : []),
  ...(edits ? ['--permission-mode', 'acceptEdits'] : []),
];
// Gemini building: edits go through, commands need an allow rule (approved once per chat), downloads stay refused.
// shortcut: agy has no folder fence (tested: it also writes outside the project); the user accepted that risk.
const agyBuild = (s, resume) => ['--mode', 'accept-edits', '--input-format', 'stream-json', '--output-format', 'stream-json', '--no-server',
  '--settings', JSON.stringify({ permissions: { allow: s.allowed.map((c) => `command(${c})`), deny: ['download_url(*)', 'execute_url(*)'] } }),
  '--add-dir', dirOf(s), ...(resume ? ['--conversation', resume] : [])];
const claudeRules = (s) => s.allowed.flatMap((c) => [`PowerShell(${c})`, `Bash(${c})`]);
const codexArgs = (dir, images = [], search = true, speed = 'fast') => [
  ...(search ? ['--search'] : []), 'exec', '--json', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config',
  '-c', 'approval_policy=never', '--sandbox', 'read-only', '-c', 'windows.sandbox="elevated"', ...speedArgs('gpt', speed), // without a Windows sandbox every command is refused, even reading a file
  ...images.flatMap((f) => ['-i', f]), // before -C, which ends the image list
  '-C', dir, '-',
];

const sessions = new Map();
const running = new Set(); // every CLI process, so closing the server stops them all
const newId = () => crypto.randomBytes(6).toString('hex');
const dirOf = (s) => path.join(DATA, s.id);
const isAgent = (a) => typeof a === 'string' && Object.hasOwn(L.AGENTS, a);
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const httpError = (status, message) => Object.assign(new Error(message), { status });
// Runtime state sits on a hidden property, so it never lands in session.json.
const live = (s) => Object.defineProperty(s, 'rt', { value: { busy: false, stopped: false, folding: false, procs: new Set(), clients: new Set(), lock: Promise.resolve(), waiting: 0, run: null } });

function load() {
  fs.mkdirSync(DATA, { recursive: true });
  for (const id of fs.readdirSync(DATA)) {
    if (!/^[a-z0-9-]+$/.test(id)) continue;
    let s;
    try { s = JSON.parse(fs.readFileSync(path.join(DATA, id, 'session.json'), 'utf8')); } catch { continue; }
    s.allowed ||= [];
    for (const m of s.messages) if (m.status === 'running') Object.assign(m, { status: 'error', error: 'Interrupted: the app was closed while this was running.' });
    sessions.set(id, live(Object.assign(s, { id })));
  }
}

function create() {
  const s = live({ id: `${Date.now().toString(36)}-${newId()}`, title: 'New chat', updated: Date.now(), workspace: '', allowed: [], runCmd: '', brief: '', folded: 0, messages: [] });
  fs.mkdirSync(path.join(DATA, s.id, 'uploads'), { recursive: true });
  sessions.set(s.id, s);
  save(s);
  return s;
}

function save(s) {
  const file = path.join(dirOf(s), 'session.json');
  fs.writeFileSync(file + '.tmp', JSON.stringify(s));
  fs.renameSync(file + '.tmp', file); // a crash mid-write never leaves half a file
}

function emit(s, type, data) {
  const chunk = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of s.rt.clients) res.write(chunk);
}

const pushState = (s) => emit(s, 'state', state(s));

function add(s, m) {
  m = { id: newId(), at: Date.now(), status: 'done', text: '', ...m };
  s.messages.push(m);
  if (m.role === 'user' && s.title === 'New chat') s.title = L.clip(m.text.replace(/\s+/g, ' '), 60, '…');
  update(s, m, {});
  return m;
}

function update(s, m, patch) {
  Object.assign(m, patch);
  s.updated = Date.now();
  save(s);
  emit(s, 'msg', m);
}

// The word-for-word record agents open for exact recall; the brief and recent messages are what they read by default.
const log = (s, m) =>
  fs.appendFileSync(path.join(dirOf(s), 'transcript.md'),
    `## ${L.label(m)} · ${new Date(m.at).toLocaleString()}\n\n${m.text}${m.files?.length ? `\n\n(attached: ${m.files.join(', ')})` : ''}\n\n`);

const state = (s) => ({
  title: s.title, busy: s.rt.busy, folding: s.rt.folding, brief: s.brief, folded: s.folded, workspace: s.workspace, allowed: s.allowed,
  handoffTokens: Math.round(packet(s, 'claude', '').length / 4),
  run: { cmd: s.rt.run?.cmd || s.runCmd || guessRun(s), running: Boolean(s.rt.run?.running), url: s.rt.run?.url || '' },
});

// What each agent is told about the project: where it is, what it may do, how to run the app, and the app's latest output.
function workNote(s, agent) {
  const w = s.workspace;
  if (!w) return [agent === 'claude' ? 'In this chat you can read files and search the web, but not create files or run commands. If the user wants something built, tell them to set a project folder at the top of Trio.' : '', MEDIA[agent]].filter(Boolean).join('\n');
  const lines = s.rt.run?.lines.slice(-30) || [];
  return [
    agent === 'gpt'
      ? `The user is building a project in ${w}. On this PC you can read it but cannot edit files or run commands, so give exact changes (file path and complete code) that Claude or Gemini can apply.`
      : `You are building the user's project in ${w}. Create and edit files there directly (only inside that folder); file edits need no approval. A command the user hasn't approved in this chat yet is blocked and shown to them as an approval card, and you continue once they approve, so don't work around a block.${s.allowed.length ? ` Already approved commands: ${s.allowed.join(' | ')}.` : ''}${agent === 'claude' ? ' For work with several steps, keep a short task list with your task tools.' : ''}`,
    `Trio has a Run panel that runs the app for the user. To start or restart the app there (for a dev server or anything long-running), end your reply with one line: RUN: <command>, for example RUN: npm run dev.`,
    lines.length ? `Latest Run panel output (${s.rt.run.running ? 'running' : 'stopped'}: ${s.rt.run.cmd}):\n${lines.join('\n')}` : '',
  ].filter(Boolean).join('\n');
}

// What an agent reads: the brief, the messages not yet folded into it, and its task. Same size whichever agent you switch to.
function packet(s, agent, task, { group, files = [], skip } = {}) {
  const dir = dirOf(s);
  return L.buildPacket({
    agent, task, brief: s.brief,
    history: s.messages.slice(s.folded).filter((m) => m.status === 'done' && m.group !== group && m.id !== skip),
    files: files.map((f) => path.join(dir, 'uploads', f)).map((f) => (fs.existsSync(f + '.txt') ? `${f} (its text: ${f}.txt)` : f)),
    transcriptPath: path.join(dir, 'transcript.md'),
    uploadsPath: path.join(dir, 'uploads'),
    work: workNote(s, agent),
  });
}

// Run one CLI with the prompt on stdin; `on` gets live text and activity. Resolves (never rejects) with the outcome.
function call(s, agent, prompt, { args, cwd, on = () => {}, procs = s.rt.procs, timeout = TIMEOUT }) {
  const st = { text: '', session: '', error: '', inputs: {}, denials: [], stopped: false };
  const [cmd, ...pre] = CLI[agent];
  if (!fs.existsSync(pre[0] || cmd)) return Promise.resolve({ ...st, error: `${L.AGENTS[agent]}'s CLI is not installed (missing ${pre[0] || cmd}).` });
  if (!isDir(cwd)) return Promise.resolve({ ...st, error: `Folder not found: ${cwd}` });
  return new Promise((resolve) => {
    const p = spawn(cmd, [...pre, ...args], { cwd, env: ENV, windowsHide: true });
    procs.add(p);
    running.add(p);
    const timer = setTimeout(() => stop(p, `Timed out after ${timeout / 60e3} minutes.`), timeout);
    let buf = '', err = '', ended = false;
    const line = (l) => {
      let e;
      try { e = JSON.parse(l); } catch { return; } // the CLIs also print plain notices
      const out = READ[agent](e, st);
      if (out) on(out);
    };
    const end = (code) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      procs.delete(p);
      running.delete(p);
      if (buf.trim()) line(buf);
      st.stopped = p.why === 'Stopped.';
      if (p.why) st.error = p.why;
      else if (code && !st.error) st.error = err.trim().split('\n').slice(-6).join('\n') || `${L.AGENTS[agent]} exited with code ${code}.`;
      resolve(st);
    };
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        if (buf.slice(0, i).trim()) line(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    p.stderr.on('data', (d) => (err = (err + d).slice(-4000)));
    p.stdin.on('error', () => {}); // the CLI may exit before it reads everything
    p.stdin.end(agent === 'gemini' ? JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n' : prompt); // agy reads one JSON message
    p.on('error', (e) => {
      st.error ||= e.message;
      if (!p.pid) end(1);
    });
    p.on('close', end);
  });
}

function stop(p, why) {
  if (p.why || !p.pid || p.exitCode !== null) return;
  p.why = why;
  if (process.platform === 'win32') spawn('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true }); // the whole tree: the CLIs start helpers
  else p.kill();
}

// Stream one agent's run into message m.
async function run(s, m, agent, prompt, opts) {
  const started = Date.now();
  const st = await call(s, agent, prompt, {
    ...opts,
    on: (o) => {
      if (o.delta) {
        m.text += o.delta;
        emit(s, 'delta', { id: m.id, text: o.delta });
      }
      if (o.activity) emit(s, 'activity', { id: m.id, text: L.clip(o.activity, 300, '…') });
      if (o.plan) { m.plan = o.plan; emit(s, 'plan', { id: m.id, plan: o.plan }); }
    },
  });
  const text = (st.text || m.text).trim();
  const ok = !st.error && Boolean(text || st.denials.length);
  update(s, m, {
    text,
    status: st.stopped ? 'stopped' : ok ? 'done' : 'error',
    error: ok ? '' : st.error || 'No answer came back.',
    ...(st.session && { cliSession: st.session }),
    ...(st.usage && { usage: st.usage }),
    ...(st.denials.length && (agent !== 'gemini' || s.workspace) && { approvals: st.denials }), // research-mode Gemini is refused on purpose
  });
  const files = pictures(s, agent, st.session, opts.cwd, started);
  if (files.length) update(s, m, { files });
  if (ok) log(s, m);
  return m;
}

// Images an agent made during this run. GPT and Gemini save them in their own folders; Claude writes into the chat folder.
function pictures(s, agent, session, cwd, since) {
  const dirs = [];
  if (session && agent === 'gpt') dirs.push(path.join(HOME, '.codex', 'generated_images', session));
  if (session && agent === 'gemini') dirs.push(path.join(HOME, '.gemini', 'antigravity-cli', 'brain', session));
  if (agent === 'claude' && cwd === dirOf(s)) dirs.push(cwd); // only Claude saves into the chat folder; with a project folder, Changed files shows new images
  try { // a picture that can't be copied must never fail the answer, or the other agents' cards
    const found = dirs.flatMap((d) => {
      try { return fs.readdirSync(d).filter((f) => PICTURE.test(f)).map((f) => path.join(d, f)); } catch { return []; }
    }).map((f) => ({ f, t: fs.statSync(f).mtimeMs })).filter((x) => x.t >= since).sort((a, b) => a.t - b.t).slice(-4); // shortcut: only the last 4 drafts, raise if agents start making galleries
    const uploads = path.join(dirOf(s), 'uploads');
    fs.mkdirSync(uploads, { recursive: true }); // copied chat folders can lose this empty folder
    return found.map(({ f }) => {
      const name = `${newId()}-${L.safeName(path.basename(f)).slice(-60)}`;
      fs.copyFileSync(f, path.join(uploads, name));
      return name;
    });
  } catch (e) {
    console.warn(`Couldn't attach ${L.AGENTS[agent]}'s pictures: ${e.message}`);
    return [];
  }
}

function ask(s, agent, task, { group, files = [], kind = 'answer', show = '', skip, speed } = {}) {
  const dir = dirOf(s);
  const prompt = packet(s, agent, task, { group, files, skip });
  const opts = setup(s, agent, { images: files.filter((f) => IMAGE.test(f)).map((f) => path.join(dir, 'uploads', f)), speed });
  const m = add(s, { role: 'agent', agent, kind, group, task: show, status: 'running', cwd: opts.cwd, speed });
  return work(s, m, agent, prompt, opts);
}

// How each CLI starts. With a project folder, Claude and Gemini build in it; GPT reads it (Codex can't write on Windows: tested).
function setup(s, agent, { images = [], resume, edits = false, rules = [], speed = 'fast' } = {}) {
  const dir = dirOf(s), w = s.workspace;
  if (agent === 'claude') return { cwd: w || dir, args: [...claudeArgs(dir, { resume, edits: Boolean(w) || edits, rules: [...claudeRules(s), ...rules], build: Boolean(w) }), ...speedArgs(agent, speed)] };
  if (agent === 'gpt') return { cwd: w || dir, args: codexArgs(w || dir, images, true, speed) };
  return { cwd: w || dir, args: [...(w ? agyBuild(s, resume) : GEMINI), ...speedArgs(agent, speed)] };
}

// In a project, one agent works at a time (so edits never collide), and each step records the files it changed.
async function work(s, m, agent, prompt, opts) {
  if (!s.workspace) return run(s, m, agent, prompt, opts);
  const before = s.rt.lock;
  let free;
  s.rt.lock = new Promise((r) => (free = r));
  if (s.rt.waiting++) emit(s, 'activity', { id: m.id, text: 'Waiting: one agent works in the project at a time.' });
  try {
    await before;
    if (s.rt.stopped) return update(s, m, { status: 'stopped' }), m;
    const snap = snapshot(s.workspace);
    await run(s, m, agent, prompt, opts);
    const changes = changed(snap, snapshot(s.workspace));
    if (changes.length) update(s, m, { changes });
    const want = m.status === 'done' && L.runRequest(m.text);
    if (want && (s.allowed.includes(want) || want === s.runCmd)) startRun(s, want);
    else if (want) update(s, m, { approvals: [...(m.approvals || []), { tool: 'run', command: want, what: `Start in the Run panel: ${want}` }] });
    return m;
  } finally {
    s.rt.waiting--;
    free();
  }
}

// ---- Changed files: a cheap snapshot of the project (sizes, times, and text of small files) before and after each step.
const SKIP = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.nuxt', '.svelte-kit', '.venv', 'venv', '__pycache__', 'coverage', '.cache', '.turbo', '.parcel-cache', 'target', 'out']);
function snapshot(root) {
  const files = new Map();
  let budget = 25e6; // bytes of text kept for diffs
  const walk = (d, rel) => {
    let list;
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      if (files.size >= 5000) return; // shortcut: huge projects only get their first 5000 files compared
      const p = path.join(d, e.name), r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(p, r); continue; }
      if (!e.isFile()) continue;
      let st, text;
      try { st = fs.statSync(p); } catch { continue; }
      if (st.size < 200e3 && budget > 0) {
        try {
          const b = fs.readFileSync(p);
          if (!b.subarray(0, 8000).includes(0)) { text = b.toString('utf8'); budget -= st.size; }
        } catch {}
      }
      files.set(r, { key: `${st.size}:${st.mtimeMs}`, text });
    }
  };
  walk(root, '');
  return files;
}
function changed(a, b) {
  const one = (file, status, x = '', y = '') =>
    x === undefined || y === undefined ? { file, status, plus: 0, minus: 0, diff: '', note: 'binary or large file' } : { file, status, ...L.lineDiff(x, y) };
  const out = [];
  for (const [f, y] of b) {
    const x = a.get(f);
    if (!x) out.push(one(f, 'added', '', y.text));
    else if (x.key !== y.key && !(x.text !== undefined && x.text === y.text)) out.push(one(f, 'modified', x.text, y.text));
  }
  for (const [f, x] of a) if (!b.has(f)) out.push(one(f, 'deleted', x.text, ''));
  return out.slice(0, 60);
}

// ---- Run panel: one long-running command per chat (a dev server, usually), started by you or, once approved, by an agent.
function guessRun(s) {
  if (!s.workspace) return '';
  try {
    const sc = JSON.parse(fs.readFileSync(path.join(s.workspace, 'package.json'), 'utf8')).scripts || {};
    return sc.dev ? 'npm run dev' : sc.start ? 'npm start' : '';
  } catch { return ''; }
}
function startRun(s, cmd) {
  if (!s.workspace || !isDir(s.workspace)) throw httpError(400, 'Set a project folder first.');
  stopRun(s);
  const p = spawn(cmd, { cwd: s.workspace, env: ENV, shell: true, windowsHide: true }); // your own command line, so a shell
  const r = (s.rt.run = { proc: p, cmd, lines: [], url: '', running: true });
  running.add(p);
  s.runCmd = cmd;
  save(s);
  const out = (d) => {
    for (let line of String(d).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split(/\r?\n/)) {
      if (!line.trim()) continue;
      line = L.clip(line, 2000, '…');
      r.lines.push(line);
      if (r.lines.length > 500) r.lines.shift();
      const u = !r.url && line.match(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::\d+)?[^\s'"]*/);
      if (u) { r.url = u[0].replace('0.0.0.0', 'localhost').replace(/[.,;)]+$/, ''); pushState(s); }
      if (r === s.rt.run) emit(s, 'runlog', { line });
    }
  };
  p.stdout.on('data', out);
  p.stderr.on('data', out);
  p.on('error', (e) => out(e.message));
  p.on('close', (code) => {
    running.delete(p);
    r.running = false;
    out(`[stopped${code === null ? '' : `, exit code ${code}`}]`);
    if (r === s.rt.run) pushState(s);
  });
  pushState(s);
}
function stopRun(s) {
  const p = s.rt.run?.proc;
  if (p && s.rt.run.running) stop(p, 'Stopped.');
}

// Planning and memory updates are small: a stuck agent gets 3 minutes, then the next one takes over.
const quick = (s, agent) => ({ cwd: dirOf(s), timeout: 3 * 60e3, args: agent === 'claude' ? CLAUDE_QUICK : agent === 'gpt' ? codexArgs(dirOf(s), [], false) : [...GEMINI, ...speedArgs(agent, 'fast')] });

// One turn at a time per chat; the HTTP request returns at once and progress streams over SSE.
function turn(s, job) {
  if (s.rt.busy) throw httpError(409, 'The agents are still on the last message. Wait, or press Stop.');
  Object.assign(s.rt, { busy: true, stopped: false });
  pushState(s);
  job()
    .catch((e) => {
      console.error(e);
      for (const m of s.messages) if (m.status === 'running') update(s, m, { status: 'error', error: e.message });
    })
    .finally(() => {
      s.rt.busy = false;
      pushState(s);
      fold(s).catch((e) => console.error(e));
    });
}

async function sendJob(s, { text, files, mode, agent, speed }) {
  const group = newId();
  log(s, add(s, { role: 'user', text, files, group }));
  const parts = L.parseMentions(text); // @mentions override the mode
  if (parts) await Promise.all(parts.map((p) => ask(s, p.agent, p.task, { group, files, speed, show: parts.length > 1 ? p.task : '' })));
  else if (mode === 'all') await Promise.all(Object.keys(L.AGENTS).map((a) => ask(s, a, text, { group, files, speed })));
  else if (mode === 'split') await split(s, text, group, files, speed);
  else await ask(s, agent, text, { group, files, speed });
}

// Auto-split: Claude plans, the parts run in parallel on the best agents, then Claude combines them.
async function split(s, text, group, files, speed) {
  const plan = add(s, { role: 'agent', agent: 'claude', kind: 'plan', group, status: 'running' });
  const st = await call(s, 'claude', packet(s, 'claude', L.planTask(text), { group }), quick(s, 'claude'));
  if (st.stopped) return update(s, plan, { status: 'stopped' });
  const steps = !st.error && L.parsePlan(st.text);
  update(s, plan, {
    status: 'done',
    ...(st.usage && { usage: st.usage }),
    text: steps
      ? steps.map((x) => `- **${L.AGENTS[x.agent]}**: ${x.task}`).join('\n')
      : `Couldn't split this one${st.error ? ` (${st.error})` : ''}, so Claude answers it directly.`,
  });
  log(s, plan);
  if (!steps) return ask(s, 'claude', text, { group, files, speed });
  const note = `\n\n(This is one part of a bigger request that teammates are handling in parallel. Do only this part. The whole request: "${L.clip(text, 800, '…')}")`;
  const parts = await Promise.all(steps.map((x) => ask(s, x.agent, x.task + note, { group, files, speed, kind: 'subtask', show: x.task })));
  if (s.rt.stopped) return;
  const results = parts.map((m) => ({ agent: m.agent, task: m.task, text: m.status === 'done' ? m.text : m.error || 'no result', error: m.status !== 'done' }));
  await ask(s, 'claude', L.mergeTask(text, results), { group, files, speed, kind: 'merge' });
}

// Approved commands stay allowed for the rest of this chat; then the agent's own session resumes with them.
async function approveJob(s, m) {
  update(s, m, { approved: true });
  for (const a of m.approvals) if (a.command && !s.allowed.includes(a.command)) s.allowed.push(a.command);
  save(s);
  const runs = m.approvals.filter((a) => a.tool === 'run');
  if (runs.length) startRun(s, runs.at(-1).command);
  const rest = m.approvals.filter((a) => a.tool !== 'run');
  if (!rest.length || !m.cliSession || m.agent === 'gpt') return;
  const opts = setup(s, m.agent, { resume: m.cliSession, edits: L.approvesEdits(rest), rules: L.approvalRules(rest.filter((a) => !a.command)), speed: m.speed });
  const c = add(s, { role: 'agent', agent: m.agent, kind: 'continue', group: newId(), status: 'running', cwd: opts.cwd, speed: m.speed });
  const prompt = `The user approved these actions:\n${rest.map((a) => '- ' + a.what).join('\n')}\nPermissions have changed since your last attempt, so retry them now and finish the task.`;
  await work(s, c, m.agent, prompt, opts);
}

// Shared memory: once enough messages pile up, fold the oldest into the brief so every handoff stays small.
async function fold(s) {
  const range = L.foldRange(s.messages.length, s.folded);
  if (!range || s.rt.folding) return;
  s.rt.folding = true;
  pushState(s);
  const msgs = s.messages.slice(...range).filter((m) => m.status === 'done');
  try {
    for (const agent of ['gpt', 'gemini', 'claude']) { // GPT's limit resets every few hours, Gemini's weekly, your Claude usage last
      const st = await call(s, agent, L.foldPrompt(s.brief, msgs), { ...quick(s, agent), procs: new Set() }); // Stop leaves memory updates alone
      if (!st.error && st.text.trim()) {
        Object.assign(s, { brief: st.text.trim(), folded: range[1] });
        save(s);
        break;
      }
      console.warn(`Memory update with ${L.AGENTS[agent]} failed: ${st.error || 'empty reply'}`);
    }
  } finally {
    s.rt.folding = false;
    pushState(s);
  }
}

const reply = (res, code, data) => {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
};

function readBody(req, limit) {
  if (Number(req.headers['content-length']) > limit) return Promise.reject(httpError(413, `Too big: ${Math.round(limit / 1e6)} MB at most.`));
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(httpError(413, `Too big: ${Math.round(limit / 1e6)} MB at most.`));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function page(res) {
  const nonce = crypto.randomBytes(16).toString('base64');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8').replaceAll('__TOKEN__', TOKEN).replaceAll('__NONCE__', nonce);
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    // Only this page's own script runs, even if an agent's answer smuggled in markup.
    'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; media-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  });
  res.end(html);
}

function events(s, req, res) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
  res.write('retry: 2000\n\n');
  s.rt.clients.add(res);
  watch(1);
  req.on('close', () => { s.rt.clients.delete(res); watch(-1); });
}

// App mode (started by the Trio shortcut): quit 30 s after the last window closes, unless an agent is still working
let windows = 0, idle = null;
function watch(change) {
  windows += change;
  clearTimeout(idle);
  if (process.env.TRIO_APP && !windows) idle = setTimeout(() => {
    if ([...sessions.values()].some((x) => x.rt?.busy)) return watch(0);
    for (const x of sessions.values()) if (x.rt?.run) stopRun(x);
    process.emit('SIGTERM');
  }, 30000);
}

// Pinned chats first, then newest. With q: chats whose title or messages contain it, with the matching bit.
function chatList(q) {
  const want = String(q || '').trim().toLowerCase();
  const out = [];
  for (const s of [...sessions.values()].sort((a, b) => (b.pinned || 0) - (a.pinned || 0) || b.updated - a.updated)) {
    let hit = '';
    if (want && !s.title.toLowerCase().includes(want)) {
      const m = s.messages.find((x) => x.text.toLowerCase().includes(want));
      if (!m) continue;
      const i = m.text.toLowerCase().indexOf(want);
      hit = (i > 12 ? '…' : '') + m.text.slice(Math.max(0, i - 12), i + want.length + 60).replace(/\s+/g, ' ');
    }
    out.push({ id: s.id, title: s.title, pinned: Boolean(s.pinned), ...(hit && { hit }) });
  }
  return out;
}

async function handle(req, res) {
  if (req.headers.host !== `127.0.0.1:${PORT}` && req.headers.host !== `localhost:${PORT}`) return reply(res, 421, { error: 'Unknown host.' }); // blocks DNS rebinding
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/') return page(res);
  const token = Buffer.from(String(req.headers['x-token'] || url.searchParams.get('token') || ''));
  if (token.length !== TOKEN.length || !crypto.timingSafeEqual(token, Buffer.from(TOKEN))) return reply(res, 403, { error: 'Reload the page.' });

  const [, api, kind, id, action, file] = url.pathname.split('/');
  if (api !== 'api' || kind !== 'sessions') return reply(res, 404, { error: 'Not found.' });
  if (!id && req.method === 'GET') return reply(res, 200, chatList(url.searchParams.get('q')));
  if (!id && req.method === 'POST') return reply(res, 200, { id: create().id });
  const s = sessions.get(id);
  if (!s) return reply(res, 404, { error: 'No such chat.' });
  if (req.method === 'GET' && !action) return reply(res, 200, { ...s, ...state(s), runLog: s.rt.run?.lines || [] });
  if (req.method === 'GET' && action === 'events') return events(s, req, res);
  if (req.method === 'GET' && action === 'file') {
    if (!UPLOAD.test(file || '') || !PICTURE.test(file)) return reply(res, 404, { error: 'Not found.' });
    const f = path.join(dirOf(s), 'uploads', file);
    if (!fs.existsSync(f)) return reply(res, 404, { error: 'Not found.' });
    const size = fs.statSync(f).size, range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || ''); // ranges let videos seek
    const tail = range && !range[1] && range[2]; // bytes=-N means the last N bytes
    const start = tail ? Math.max(0, size - Number(range[2])) : range ? Number(range[1] || 0) : 0, end = range && range[2] && !tail ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start > end) return reply(res, 416, { error: 'Bad range.' });
    res.writeHead(range ? 206 : 200, { 'content-type': TYPES[path.extname(f).slice(1).toLowerCase()], 'content-length': end - start + 1, 'accept-ranges': 'bytes', ...(range && { 'content-range': `bytes ${start}-${end}/${size}` }),
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'", 'x-content-type-options': 'nosniff', 'cache-control': 'private, max-age=86400' });
    return fs.createReadStream(f, { start, end }).pipe(res);
  }
  if (req.method !== 'POST') return reply(res, 405, { error: 'Not allowed.' });

  if (action === 'upload') {
    const data = await readBody(req, 25e6);
    const name = `${newId()}-${L.safeName(url.searchParams.get('name')).slice(-60)}`;
    fs.mkdirSync(path.join(dirOf(s), 'uploads'), { recursive: true });
    fs.writeFileSync(path.join(dirOf(s), 'uploads', name), data);
    if (/\.docx$/i.test(name)) try { fs.writeFileSync(path.join(dirOf(s), 'uploads', name + '.txt'), L.docxText(data)); } catch (e) { console.warn(`Couldn't read the text of ${name}: ${e.message}`); }
    return reply(res, 200, { name });
  }
  const raw = await readBody(req, 1e6);
  let b;
  try { b = Object(JSON.parse(raw.toString() || '{}')); } catch { throw httpError(400, 'Bad request.'); }

  if (action === 'stop') {
    s.rt.stopped = true;
    for (const p of s.rt.procs) stop(p, 'Stopped.');
    return reply(res, 200, { ok: true });
  }
  if (action === 'settings') { // only the fields sent change
    if ('title' in b) s.title = L.clip(String(b.title).replace(/\s+/g, ' ').trim(), 80, '…') || s.title;
    if ('pinned' in b) s.pinned = Boolean(b.pinned);
    if (!('workspace' in b)) { save(s); pushState(s); return reply(res, 200, { ok: true }); }
    const w = String(b.workspace ?? '').trim();
    if (w && !(path.isAbsolute(w) && isDir(w))) throw httpError(400, 'The project folder must be the full path of a folder that exists, like C:\\Users\\you\\Projects\\site.');
    if (s.rt.busy) throw httpError(409, 'Wait until the agents finish before changing the project folder.');
    if ((w && path.resolve(w)) !== s.workspace) { stopRun(s); s.runCmd = ''; }
    s.workspace = w && path.resolve(w);
    save(s);
    pushState(s);
    return reply(res, 200, { ok: true });
  }
  if (action === 'delete') { // into data/trash, so a deleted chat can still be brought back by moving its folder
    if (s.rt.busy) throw httpError(409, 'Wait until the agents finish, or press Stop, before deleting this chat.');
    stopRun(s);
    for (const c of s.rt.clients) c.end();
    const trash = path.join(DATA, '..', 'trash');
    fs.mkdirSync(trash, { recursive: true });
    fs.renameSync(dirOf(s), path.join(trash, s.id));
    sessions.delete(s.id);
    return reply(res, 200, { ok: true });
  }
  if (action === 'send') {
    const text = String(b.text ?? '').trim();
    const files = Array.isArray(b.files) ? b.files.map(String) : [];
    if (!text) throw httpError(400, 'Type a message first.');
    for (const f of files) if (!UPLOAD.test(f) || !fs.existsSync(path.join(dirOf(s), 'uploads', f))) throw httpError(400, `Unknown file: ${f}`);
    const mode = ['all', 'split'].includes(b.mode) ? b.mode : 'one';
    turn(s, () => sendJob(s, { text, files, mode, agent: isAgent(b.agent) ? b.agent : 'claude', speed: SPEEDS.includes(b.speed) ? b.speed : 'fast' }));
    return reply(res, 200, { ok: true });
  }
  if (action === 'review') {
    const target = s.messages.find((m) => m.id === b.messageId && m.role === 'agent' && m.status === 'done');
    if (!target || !isAgent(b.agent)) throw httpError(400, 'Nothing to check.');
    turn(s, () => ask(s, b.agent, L.reviewTask(target), { group: newId(), kind: 'review', show: `${L.AGENTS[target.agent]}'s answer`, skip: target.id, speed: SPEEDS.includes(b.speed) ? b.speed : 'fast' }));
    return reply(res, 200, { ok: true });
  }
  if (action === 'run') {
    const cmd = String(b.cmd ?? '').trim();
    if (!cmd) throw httpError(400, 'Type the command that starts your app, like npm run dev.');
    startRun(s, cmd);
    return reply(res, 200, { ok: true });
  }
  if (action === 'runstop') {
    stopRun(s);
    return reply(res, 200, { ok: true });
  }
  if (action === 'approve') {
    const m = s.messages.find((x) => x.id === b.messageId && x.approvals?.length && !x.approved);
    if (!m) throw httpError(400, 'Nothing to approve.');
    turn(s, () => approveJob(s, m));
    return reply(res, 200, { ok: true });
  }
  return reply(res, 404, { error: 'Not found.' });
}

const server = http.createServer((req, res) =>
  handle(req, res).catch((e) => {
    if (!e.status) console.error(e);
    if (!res.headersSent) reply(res, e.status || 500, { error: e.message });
  }),
);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { for (const p of running) stop(p, 'Stopped.'); process.exit(0); });
load();
server.listen(PORT, '127.0.0.1', () => { console.log(`Trio is running. Open http://127.0.0.1:${PORT}`); watch(0); });
