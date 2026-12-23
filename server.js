// Trio: one chat where Claude, GPT and Gemini work together, on your own subscriptions through their official CLIs.
// Start: node server.js, then open http://127.0.0.1:4317
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as L from './lib.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = process.env.TRIO_DATA || path.join(ROOT, 'data', 'sessions'); // tests point this at a temp folder
const PORT = Number(process.env.PORT) || 4317;
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const TOKEN = crypto.randomBytes(24).toString('hex'); // every API call must carry it; only the page served here knows it
const PATHS = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
const NPM = [path.join(process.env.APPDATA || '', 'npm'), ...PATHS].map((d) => path.join(d, 'node_modules')); // npm's global folder sits on PATH (nvm, custom prefixes)
const EXE = process.platform === 'win32' ? '.exe' : '';
// Where each CLI can be: its npm package, its own installer's folder, or any folder on PATH.
const AGENT_CLI = {
  claude: { npm: ['@anthropic-ai', 'claude-code', 'bin', 'claude.exe'], dirs: [path.join(os.homedir(), '.local', 'bin')], exe: 'claude',
    status: ['auth', 'status'], login: ['auth', 'login'], install: 'irm https://claude.ai/install.ps1 | iex' },
  gpt: { npm: ['@openai', 'codex', 'bin', 'codex.js'], dirs: [path.join(process.env.LOCALAPPDATA || '', 'Programs', 'OpenAI', 'Codex', 'bin')], exe: 'codex',
    status: ['login', 'status'], login: ['login'], install: 'irm https://chatgpt.com/codex/install.ps1 | iex' },
  gemini: { npm: null, dirs: [path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin')], exe: 'agy', // Google's Antigravity CLI, on your Google sign-in
    status: ['login', '--status'], login: ['login'], install: 'irm https://antigravity.google/cli/install.ps1 | iex' },
};
// Looked up on every use, so an agent installed while Trio runs works without a restart.
function findCli(agent) {
  if (process.env.TRIO_CLI) return [process.execPath, process.env.TRIO_CLI, agent]; // tests: one stand-in script plays all three
  const w = AGENT_CLI[agent];
  const f = [...(w.npm ? NPM.map((d) => path.join(d, ...w.npm)) : []), ...[...w.dirs, ...PATHS].map((d) => path.join(d, w.exe + EXE))].find((x) => fs.existsSync(x));
  return f ? (f.endsWith('.js') ? [process.execPath, f] : [f]) : null;
}
// One of the CLIs' own quick commands (status, models, limits): what it printed, or '' if it failed. With `until`, a program that keeps running is ended once it printed that.
const output = (agent, args, { input = '', until } = {}) => new Promise((resolve) => {
  const cli = findCli(agent);
  if (!cli) return resolve('');
  const p = execFile(cli[0], [...cli.slice(1), ...args], { env: ENV, timeout: 30e3, windowsHide: true, maxBuffer: 20e6 }, (err, out) => resolve(err && !until ? '' : out || ' '));
  p.stdin.on('error', () => {}); // it may exit before reading
  if (!until) return p.stdin.end(input);
  let seen = '';
  p.stdin.write(input);
  p.stdout.on('data', (d) => { if (until.test(seen += d)) p.stdin.end(); });
});
// Installed and signed in? Only the yes/no leaves this function: the CLIs also print the account's email.
const agentStatus = () => Promise.all(Object.keys(L.AGENTS).map(async (agent) => {
  const installed = Boolean(findCli(agent)), out = await output(agent, AGENT_CLI[agent].status);
  return { agent, name: L.AGENTS[agent], install: AGENT_CLI[agent].install, installed, signedIn: Boolean(out) && !/"loggedIn"\s*:\s*false/.test(out) };
}));
// Sign-in and install run in a window of their own, so you see the browser hand-off and any error.
function openConsole(agent, what) {
  if (process.platform !== 'win32') throw httpError(400, `Run this in a terminal: ${AGENT_CLI[agent].install}`);
  const q = (x) => `'${x.replace(/'/g, "''")}'`, cli = findCli(agent);
  if (what === 'login' && !cli) throw httpError(400, `Install ${L.AGENTS[agent]} first.`);
  const title = `Trio: ${what === 'login' ? 'sign in to' : 'install'} ${L.AGENTS[agent]}`;
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const cmd = what === 'login' ? `& ${cli.map(q).join(' ')} ${AGENT_CLI[agent].login.join(' ')}`
    : `& ${q(ps)} -NoProfile -ExecutionPolicy Bypass -Command ${q(AGENT_CLI[agent].install)}`; // in a PowerShell of its own: these scripts exit on failure, which would close the window on the error
  const script = `${cmd}; Write-Host ''; Write-Host 'Done? Close this window and go back to Trio.'`; // single quotes only, so it sits safely inside cmd's double quotes
  // start gives the window its own console: with no input attached, PowerShell would quit at once
  spawn(process.env.ComSpec || 'cmd.exe', [`/d /c start "${title}" "${ps}" -NoProfile -ExecutionPolicy Bypass -NoExit -Command "${script}"`],
    { env: ENV, windowsHide: true, windowsVerbatimArguments: true }).on('error', (e) => console.error(`Couldn't open a window: ${e.message}`));
}
const READ = { claude: L.readClaude, gpt: L.readCodex, gemini: L.readGemini };
// Children never see Claude/Anthropic variables from whatever started this server, so Claude runs on your own Pro sign-in.
const ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC|TRIO_|PORT$)/i.test(k))); // nor Trio's own port, which your apps would then fight over
const PATH_KEY = Object.keys(ENV).find((k) => /^path$/i.test(k)) || 'PATH';
ENV[PATH_KEY] = [ENV[PATH_KEY], path.dirname(process.execPath)].filter(Boolean).join(path.delimiter); // a PC without Node.js still runs what the agents build, with the copy Trio ships
const hasNpm = () => PATHS.some((d) => fs.existsSync(path.join(d, EXE ? 'npm.cmd' : 'npm')));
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

// Auto: model and effort follow the task. Fast: never the strong model, little thinking. Deep: the strong model, thinking hard.
const SPEEDS = ['auto', 'fast', 'deep'];
// What each agent can use. GPT's and Gemini's lists are replaced at start by what your own plan offers; Claude's CLI has no list.
// shortcut: Claude's ids are fixed here (its "opus" and "sonnet" names still point to 5.5 in this CLI); update them when new ones come out.
const MODELS = {
  claude: [['Opus 5.6', 'strong'], ['Sonnet 5.6', 'standard'], ['Haiku 5.5', 'light'], ['Opus 5.5'], ['Sonnet 5.5'], ['Haiku 4.5'], ['Opus 5'], ['Sonnet 5'], ['Opus 4.8'], ['Opus 4.7'], ['Opus 4.6']]
    .map(([name, tier]) => ({ id: `claude-${name.toLowerCase().replace(/[ .]/g, '-')}`, name, ...(tier && { tier }) })), // not Fable: it needs paid credits on top of a plan
  gpt: [{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', tier: 'strong' }, { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', tier: 'standard' }, { id: 'gpt-6-luna', name: 'GPT-6 Luna', tier: 'light' }],
  gemini: [{ id: 'gemini-helium', name: 'Gemini Helium', efforts: ['low', 'medium', 'high'] }],
};
const CHOICES = path.join(DATA, 'models.json'); // your own picks: { gpt: 'gpt-6.2-sol' }; an agent that isn't here is on Auto
let choices = {};
try { choices = Object(JSON.parse(fs.readFileSync(CHOICES, 'utf8'))); } catch { /* none yet */ }

async function refreshModels() {
  for (const [agent, args, read] of [['gpt', ['debug', 'models'], L.gptModels], ['gemini', ['models'], L.geminiModels]]) {
    try { const list = read(await output(agent, args) || '{}'); if (list.length) MODELS[agent] = list; } catch (e) { console.warn(`Couldn't read ${L.AGENTS[agent]}'s models: ${e.message}`); }
  }
}

// How much of each plan is left. The programs tell without using any of it: Claude's /usage is a command, not a question.
const LIMITS = {
  claude: async () => { const o = await output('claude', ['-p', '--output-format', 'json', '--safe-mode', '--no-session-persistence', '--model', 'claude-haiku-5-5', '--tools', ''], { input: '/usage' }); return L.claudeLimits(JSON.parse(o.slice(o.indexOf('{')) || '{}').result); },
  gpt: async () => L.gptLimits(await output('gpt', ['app-server'], { until: /"id":2\b/, input: [{ id: 1, method: 'initialize', params: { clientInfo: { name: 'trio', title: 'Trio', version: VERSION } } }, { method: 'initialized' }, { id: 2, method: 'account/rateLimits/read' }].map((x) => JSON.stringify(x) + '\n').join('') })),
  gemini: async () => L.geminiLimits(await output('gemini', ['usage'])),
};
const limits = {};
let limitsAt = 0, limitsJob = null;
function refreshLimits(maxAge = 5 * 60e3) {
  if (Date.now() - limitsAt < maxAge) return Promise.resolve();
  return limitsJob ||= Promise.all(Object.keys(LIMITS).map(async (a) => {
    try { const l = await LIMITS[a](); if (l.length) limits[a] = l; } catch (e) { console.warn(`Couldn't read ${L.AGENTS[a]}'s limits: ${e.message}`); }
  })).then(() => {
    limitsAt = Date.now();
    limitsJob = null;
    for (const s of sessions.values()) if (s.rt.clients.size) pushState(s);
  });
}
// The tightest of an agent's limits, in percent. One that has refilled since we asked counts as full; unknown counts as full too.
const left = (agent) => Math.min(100, ...(limits[agent] || []).filter((l) => !l.at || l.at > Date.now()).map((l) => l.left));
const LOW = 10;

// The number of a newer Trio on GitHub, or ''. Asked at most every 6 hours; offline just means no notice.
const RELEASE = process.env.TRIO_RELEASE || 'https://api.github.com/repos/memoriesrohit/trio/releases/latest'; // tests point this at a stand-in
let released = '', releaseAt = 0;
async function newerTrio() {
  if (Date.now() - releaseAt > 6 * 3600e3) {
    releaseAt = Date.now();
    try { released = (await (await fetch(RELEASE, { signal: AbortSignal.timeout(10e3) })).json()).tag_name || released; } catch { /* next time */ }
  }
  return L.newer(released, VERSION);
}

const modelArgs = (agent, m, effort) => agent === 'gpt' ? ['-m', m.id, '-c', `model_reasoning_effort=${effort}`]
  : agent === 'claude' ? ['--model', m.id, '--effort', effort]
  : ['--model', `${m.id}-${m.efforts.includes(effort) ? effort : m.efforts[0]}`];
function pick(agent, speed = 'auto', level = 'standard') {
  const own = MODELS[agent].find((m) => m.id === choices[agent]);
  if (speed === 'deep') level = 'strong';
  if (level === 'strong' && (speed === 'fast' || (speed === 'auto' && left(agent) < LOW))) level = 'standard'; // Auto saves the last of your plan
  const m = own || L.modelFor(MODELS[agent], level), effort = speed === 'fast' ? 'low' : { light: 'low', standard: 'medium', strong: 'high' }[level];
  return { name: m.name, id: m.id, level, own: Boolean(own), args: modelArgs(agent, m, effort) };
}
// Internal jobs (planning, memory) need no tools, so Claude skips its ~20k-token default setup.
const CLAUDE_QUICK = ['-p', '--output-format', 'stream-json', '--verbose', '--safe-mode', '--permission-prompts', 'none',
  '--no-session-persistence', '--system-prompt', 'You are a precise assistant inside a team chat app. Follow the instructions in the message exactly.', '--tools', ''];
// Gemini reads and searches; writing, commands and downloads are refused outright, and it carries on without them (tested).
const GEMINI = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--no-server', '--settings',
  JSON.stringify({ permissions: { deny: ['write_file(*)', 'command(*)', 'download_url(*)', 'execute_url(*)'] } })];
// Without a project folder Claude only reads and searches: each tool's instructions cost tokens on every message.
const claudeArgs = (dir, { resume, edits, rules = [], build = true, shell = build } = {}) => [
  '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--safe-mode',
  '--permission-prompts', 'none', // whatever needs your OK is refused and comes back as an approval card
  '--add-dir', dir,
  '--tools', 'Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', ...(build ? ['Write', 'Edit', 'TaskCreate', 'TaskUpdate'] : []), ...(shell ? ['PowerShell', 'Bash'] : []),
  '--allowedTools', 'WebSearch', 'WebFetch', ...rules,
  ...(resume ? ['--resume', resume] : []),
  ...(edits ? ['--permission-mode', 'acceptEdits'] : []),
];
// Gemini building: edits go through, commands need an allow rule (approved once per chat; none at all while it builds a goal), downloads stay refused.
// shortcut: agy has no folder fence (tested: it also writes outside the project); the user accepted that risk.
const agyBuild = (s, resume, shell) => ['--mode', 'accept-edits', '--input-format', 'stream-json', '--output-format', 'stream-json', '--no-server',
  '--settings', JSON.stringify({ permissions: { allow: shell ? s.allowed.map((c) => `command(${c})`) : [], deny: [...(shell ? [] : ['command(*)']), 'download_url(*)', 'execute_url(*)'] } }),
  '--add-dir', dirOf(s), ...(resume ? ['--conversation', resume] : [])];
const claudeRules = (s) => s.allowed.flatMap((c) => [`PowerShell(${c})`, `Bash(${c})`]);
// Without a Windows sandbox GPT's every command is refused, even reading a file. "elevated" is the stronger one, but needs a one-time admin setup
// (Codex notes it in its config) and can't start inside AppData (tested: commands land in C:\); "unelevated" needs neither. Both keep GPT's writing inside the project folder, or off (tested).
function sandbox(dir) {
  let config = '';
  try { config = fs.readFileSync(path.join(HOME, '.codex', 'config.toml'), 'utf8'); } catch { /* no config yet */ }
  const ready = /^\[windows\][^[]*?^\s*sandbox\s*=\s*"elevated"/m.test(config), hidden = path.resolve(dir).toLowerCase().startsWith(path.join(HOME, 'AppData').toLowerCase() + path.sep);
  return ready && !hidden ? 'elevated' : 'unelevated';
}
const codexArgs = (dir, model, images = [], search = true, write = false) => [
  ...(search ? ['--search'] : []), 'exec', '--json', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config',
  '-c', 'approval_policy=never', '--sandbox', write ? 'workspace-write' : 'read-only', '-c', `windows.sandbox="${sandbox(dir)}"`, ...model,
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
    for (const m of s.messages) if (m.goal?.state === 'running') Object.assign(m.goal, { state: 'stopped', step: 'Trio was closed while this was running.' });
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
  low: Object.fromEntries(Object.keys(L.AGENTS).map((a) => [a, left(a)]).filter(([, n]) => n < LOW)),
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
function packet(s, agent, task, { group, files = [], skip, work = workNote(s, agent) } = {}) {
  const dir = dirOf(s);
  return L.buildPacket({
    agent, task, brief: s.brief,
    history: s.messages.slice(s.folded).filter((m) => m.status === 'done' && m.group !== group && m.id !== skip),
    files: files.map((f) => path.join(dir, 'uploads', f)).map((f) => (fs.existsSync(f + '.txt') ? `${f} (its text: ${f}.txt)` : f)),
    transcriptPath: path.join(dir, 'transcript.md'),
    uploadsPath: path.join(dir, 'uploads'),
    work,
  });
}

// Run an agent. When Trio picked a model this plan can't use right now, try the next smaller one, as long as nothing was written yet.
async function call(s, agent, prompt, opts) {
  for (;;) {
    let wrote = false;
    const st = await callOnce(s, agent, prompt, { ...opts, on: (o) => { wrote ||= Boolean(o.delta?.trim()); opts.on?.(o); } });
    st.model = opts.model?.name;
    const next = st.error && !st.stopped && !wrote && !st.denials.length && L.modelProblem(st.error) && opts.lower?.();
    if (!next) return st;
    opts.on?.({ activity: `${opts.model.name} isn't available right now, so ${next.model.name} takes over` });
    opts = { ...opts, ...next };
  }
}

// One CLI run with the prompt on stdin; `on` gets live text and activity. Resolves (never rejects) with the outcome.
function callOnce(s, agent, prompt, { args, cwd, on = () => {}, procs = s.rt.procs, timeout = TIMEOUT }) {
  const st = { text: '', session: '', error: '', inputs: {}, denials: [], stopped: false };
  const cli = findCli(agent);
  if (!cli) return Promise.resolve({ ...st, error: `${L.AGENTS[agent]} isn't installed on this PC. Open Agents in the sidebar to install it.` });
  const [cmd, ...pre] = cli;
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

function stop(p, why, wait) {
  if (p.why || !p.pid || p.exitCode !== null) return;
  p.why = why;
  if (process.platform === 'win32') (wait ? spawnSync : spawn)('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true }); // the whole tree: the CLIs start helpers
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
  const files = pictures(s, agent, st.session, opts.cwd, started);
  const ok = !st.error && Boolean(text || files.length || st.denials.length); // a picture without words is an answer too
  update(s, m, {
    text,
    status: st.stopped ? 'stopped' : ok ? 'done' : 'error',
    error: ok ? '' : st.error || 'No answer came back.',
    problem: ok || st.stopped ? '' : L.problem(st.error),
    ...(st.session && { cliSession: st.session }),
    ...(st.usage && { usage: st.usage }),
    ...(st.model && { model: st.model }),
    ...(files.length && { files }),
    ...(st.denials.length && opts.asks && { approvals: st.denials }),
  });
  if (ok) log(s, m);
  if (m.problem === 'limit') refreshLimits(0);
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

const imagesOf = (s, files) => files.filter((f) => IMAGE.test(f)).map((f) => path.join(dirOf(s), 'uploads', f)); // GPT gets pictures handed over; the others open them
function ask(s, agent, task, { group, files = [], kind = 'answer', show = '', skip, speed, level = L.taskLevel(task, { files: files.length, work: Boolean(s.workspace) }) } = {}) {
  const prompt = packet(s, agent, task, { group, files, skip });
  const opts = setup(s, agent, { images: imagesOf(s, files), speed, level });
  const m = add(s, { role: 'agent', agent, kind, group, task: show, status: 'running', cwd: opts.cwd, speed, level, model: opts.model.name });
  return work(s, m, agent, prompt, opts);
}

// How each CLI starts. With a project folder, Claude and Gemini build in it and GPT reads it.
// readOnly: a planner or reviewer, which looks at the project but never changes it. builder: builds a goal, so it writes files (GPT too) and leaves the commands to Trio.
function setup(s, agent, o = {}) {
  const { images = [], resume, edits = false, rules = [], speed, level, builder = false, readOnly = false } = o;
  const dir = dirOf(s), w = s.workspace, cwd = w || dir, model = pick(agent, speed, level);
  const args = agent === 'claude' ? [...claudeArgs(dir, { resume, edits: Boolean(w) || edits, rules: [...claudeRules(s), ...rules], build: Boolean(w) && !readOnly, shell: Boolean(w) && !readOnly && !builder }), ...model.args]
    : agent === 'gpt' ? codexArgs(cwd, model.args, images, true, builder)
    : [...(w && !readOnly ? agyBuild(s, resume, !builder) : [...GEMINI, ...(w ? ['--add-dir', dir] : [])]), ...model.args];
  const lower = () => { // your own pick is never swapped behind your back
    const l = L.LEVELS[L.LEVELS.indexOf(model.level) - 1];
    return !model.own && l && pick(agent, 'auto', l).id !== model.id ? setup(s, agent, { ...o, speed: speed === 'fast' ? 'fast' : 'auto', level: l }) : null;
  };
  const asks = !readOnly && !builder && (agent !== 'gemini' || Boolean(w)); // otherwise what is refused is refused on purpose, and no card asks for your OK
  return { cwd, args, model, lower, asks };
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
    const want = m.status === 'done' && m.kind !== 'build' && L.runRequest(m.text); // in Goal mode Trio starts the app itself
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
const quick = (s, agent, level = 'light') => { // Trio's own small jobs: a fixed small model, whatever you picked for chatting
  const model = L.modelFor(MODELS[agent], level), args = modelArgs(agent, model, 'low');
  const lower = () => { const l = L.LEVELS[L.LEVELS.indexOf(level) - 1]; return l ? quick(s, agent, l) : null; }; // a free account may only have the smallest
  return { model, lower, cwd: dirOf(s), timeout: 3 * 60e3, args: agent === 'claude' ? [...CLAUDE_QUICK, ...args] : agent === 'gpt' ? codexArgs(dirOf(s), args, [], false) : [...GEMINI, ...args] };
};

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
      refreshLimits();
      fold(s).catch((e) => console.error(e));
    });
}

async function sendJob(s, { text, files, mode, agent, speed }) {
  const group = newId();
  log(s, add(s, { role: 'user', text, files, group }));
  if (mode === 'goal') return goal(s, text, group, files, speed);
  const parts = L.parseMentions(text); // @mentions override the mode
  if (parts) await Promise.all(parts.map((p) => ask(s, p.agent, p.task, { group, files, speed, show: parts.length > 1 ? p.task : '' })));
  else if (mode === 'all') await Promise.all(Object.keys(L.AGENTS).map((a) => ask(s, a, text, { group, files, speed })));
  else if (mode === 'split') await split(s, text, group, files, speed);
  else await ask(s, agent, text, { group, files, speed });
}

// Claude leads Split and Goal. When it can't, for whatever reason (a free account, its limit, not installed), GPT and then Gemini take the same card over.
const CANT = { signin: "isn't signed in", limit: 'has reached its limit', offline: "can't be reached" };
async function lead(s, m, job) {
  const failed = [];
  for (const agent of Object.keys(L.AGENTS)) {
    const why = failed.filter((f) => f.problem !== 'missing').map((f) => `${L.AGENTS[f.agent]} ${CANT[f.problem] || "couldn't do it"}`).join(' and '); // one you never installed is no news
    update(s, m, { agent, task: why && `${why}, so ${L.AGENTS[agent]} leads` });
    const out = failed.map((f) => f.agent), st = await job(agent, out);
    if (st.stopped || s.rt.stopped) return update(s, m, { status: 'stopped' });
    if (!st.error) return { ...st, out };
    failed.push({ agent, error: st.error, problem: L.problem(st.error) });
    console.warn(`${L.AGENTS[agent]} couldn't lead: ${st.error}`);
  }
  const main = failed.find((f) => !['missing', 'signin'].includes(f.problem)) || failed[0]; // the one you use, so its trouble is the news
  update(s, m, { agent: main.agent, task: '', status: 'error', problem: main.problem,
    error: failed.map((f) => (f.error.startsWith(L.AGENTS[f.agent]) ? f.error : `${L.AGENTS[f.agent]}: ${f.error}`)).join('\n') });
}
// The agents in turn, until one can do it. Those that couldn't keep a card that says why.
async function firstOf(agents, job) {
  let m;
  for (const a of new Set(agents)) if ((m = await job(a)).status !== 'error') break;
  return m;
}
// Installed, and not one that just failed
const team = (out) => ['gpt', 'gemini', 'claude'].filter((a) => findCli(a) && !out.includes(a));

// Auto-split: one agent plans, the parts run in parallel on the best agents, then the planner combines them.
async function split(s, text, group, files, speed) {
  const plan = add(s, { role: 'agent', agent: 'claude', kind: 'plan', group, status: 'running' });
  const st = await lead(s, plan, (a, out) => call(s, a, packet(s, a, L.planTask(text, team(out), team(out).filter((x) => left(x) < LOW)), { group }), quick(s, a, 'standard')));
  if (!st) return;
  const boss = plan.agent, steps = L.parsePlan(st.text);
  update(s, plan, {
    status: 'done',
    model: st.model,
    ...(st.usage && { usage: st.usage }),
    text: steps
      ? steps.map((x) => `- **${L.AGENTS[x.agent]}**: ${x.task}`).join('\n')
      : `Couldn't split this one, so ${L.AGENTS[boss]} answers it directly.`,
  });
  log(s, plan);
  if (!steps) return ask(s, boss, text, { group, files, speed });
  const note = `\n\n(This is one part of a bigger request that teammates are handling in parallel. Do only this part. The whole request: "${L.clip(text, 800, '…')}")`;
  const parts = await Promise.all(steps.map((x) => firstOf([x.agent, boss], (a) => ask(s, a, x.task + note, { group, files, speed, kind: 'subtask', show: x.task, level: L.taskLevel(x.task, { files: files.length, work: true }) }))));
  if (s.rt.stopped) return;
  const results = parts.map((m) => ({ agent: m.agent, task: m.task, text: m.status === 'done' ? m.text : m.error || 'no result', error: m.status !== 'done' }));
  await firstOf([boss, ...team(st.out)], (a) => ask(s, a, L.mergeTask(text, results), { group, files, speed, kind: 'merge', level: L.taskLevel(text, { work: true }) }));
}

// ---- Goal mode. One approval covers the plan's commands; then build -> run and look -> review repeats until it works.
const ROUNDS = 5; // then Trio stops and asks, so a goal it can't reach never eats your whole plan limit
const EDGE = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].map((d) => path.join(d || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
const MANIFEST = /(^|\/)(package\.json|requirements[^/]*\.txt|pyproject\.toml)$/;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function newProject(text) {
  const base = path.join(HOME, 'Trio Projects', L.slug(text));
  let dir = base;
  for (let i = 2; fs.existsSync(dir); i++) dir = `${base}-${i}`;
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// The first port nothing answers on, so the apps of two chats never fight over 3000.
async function freePort() {
  const taken = (port) => new Promise((r) => { const c = net.connect({ port, host: 'localhost' }, () => { c.destroy(); r(true); }).on('error', () => r(false)); });
  let port = 3000;
  while (await taken(port)) port++;
  return port;
}

async function goal(s, text, group, files, speed) {
  if (!s.workspace) { s.workspace = newProject(text); save(s); pushState(s); }
  const m = add(s, { role: 'agent', agent: 'claude', kind: 'goal', group, status: 'running', speed });
  const port = freePort(); // looks while the plan is made
  const st = await lead(s, m, (a) => {
    const planner = setup(s, a, { speed, level: 'strong', readOnly: true, images: imagesOf(s, files) }); // a good plan saves whole rounds
    update(s, m, { model: planner.model.name });
    return call(s, a, packet(s, a, L.goalPlanTask(text), { group, files, work: `The project folder is ${s.workspace}.${hasNpm() ? '' : " npm is not installed on this PC: use only Node's built-in modules, leave setup empty, and test with node."}` }), {
      ...planner,
      on: (o) => o.activity && emit(s, 'activity', { id: m.id, text: L.clip(o.activity, 300, '…') }),
    });
  });
  if (!st) return;
  const plan = L.parseGoal(st.text);
  if (!plan) return update(s, m, { status: 'error', error: `${L.AGENTS[m.agent]}'s plan couldn't be read. Send the goal again, maybe with a bit more detail.`, text: st.text });
  const need = [...new Set([plan.setup, plan.check, plan.run])].filter((c) => c && !s.allowed.includes(c));
  update(s, m, {
    status: 'done', text: L.goalText(plan), model: st.model, ...(st.usage && { usage: st.usage }),
    goal: { ...plan, text, files, out: st.out, port: await port, round: 0, max: ROUNDS, state: need.length ? 'waiting' : 'running', step: '', feedback: '', session: '', open: {}, passed: [] },
    ...(need.length && { approvals: need.map((command) => ({ tool: 'goal', command, what: command })) }),
  });
  log(s, m);
  if (!need.length) await goalLoop(s, m);
}

async function goalLoop(s, m) {
  const g = m.goal, by = m.agent, name = L.AGENTS[by], speed = m.speed, level = g.size === 'large' ? 'strong' : 'standard'; // whoever made the plan builds it
  const set = (patch) => { Object.assign(g, patch); update(s, m, {}); };
  const halted = () => s.rt.stopped && (set({ state: 'stopped', step: 'You stopped it.' }), true);
  if (g.round && !g.feedback) g.feedback = 'You were interrupted. Finish whatever is incomplete; if nothing is, change nothing.';
  set({ state: 'running', max: g.round + ROUNDS });
  let touched = true; // whether the files changed since the last review
  while (g.round < g.max) {
    const show = `round ${g.round + 1}`;
    set({ round: g.round + 1, step: g.feedback ? `${name} is fixing problems` : `${name} is building` });
    const opts = setup(s, by, { resume: g.session, speed, level, builder: true, images: imagesOf(s, g.files) });
    const task = L.buildTask(g, g.feedback);
    const prompt = g.session ? task : packet(s, by, g.feedback ? `${L.buildTask(g)}\n\nThe project is partly built. ${task}` : task, { group: m.group, files: g.files, work: L.goalWork(s.workspace, by, true) });
    const c = add(s, { role: 'agent', agent: by, kind: 'build', group: newId(), task: show, status: 'running', cwd: opts.cwd, speed, model: opts.model.name });
    await work(s, c, by, prompt, opts);
    if (halted()) return;
    if (c.status !== 'done') return set({ state: 'stuck', step: `${name} couldn't finish this round: ${c.error}`, session: '' }); // Keep going starts a fresh session
    touched ||= !!c.changes;
    set({ session: by === 'gpt' ? '' : c.cliSession || '' }); // GPT's runs aren't kept (--ephemeral): it reads the project again each round

    set({ step: 'Trio is running and testing it' });
    const checks = [], picture = await verify(s, g, c, checks);
    if (halted()) return;
    const bad = checks.filter((x) => !x.ok);
    if (bad.length) { set({ feedback: L.report(bad) }); continue; }
    // One full review each. After that a reviewer only checks its own open points: fresh hunts every round never end and eat your limits.
    const open = Object.keys(g.open), who = open.length ? open : team([by, ...(g.out || [])]), names = (list) => list.map((a) => L.AGENTS[a]).join(' and ');
    if (open.length && !touched) return set({ state: 'stuck', step: `It runs and passes its checks. ${names(open)} still ${open.length > 1 ? 'have' : 'has'} a point, but ${name} saw nothing to change. Read both and decide.` }); // the same files would only get the same review
    g.feedback = ''; // it works; from here only a reviewer can send it back
    if (who.length) set({ step: `${names(who)} ${who.length > 1 ? 'are' : 'is'} reviewing it` });
    const group = newId();
    const reviews = await Promise.all(who.map((a) => {
      const images = picture ? [path.join(dirOf(s), 'uploads', picture)] : [];
      const opts = setup(s, a, { speed, level: g.open[a] ? 'standard' : level, images, readOnly: true }); // checking known points is lighter work
      const r = add(s, { role: 'agent', agent: a, kind: 'review', group, task: show, status: 'running', cwd: opts.cwd, speed, model: opts.model.name });
      return run(s, r, a, L.buildPacket({ agent: a, task: L.goalReviewTask(g, L.report(checks), picture, g.open[a]), brief: '', history: [], files: images, transcriptPath: path.join(dirOf(s), 'transcript.md'), work: L.goalWork(opts.cwd, a) }), opts);
    }));
    if (halted()) return;
    touched = false;
    const result = (v) => reviews.filter((r) => (r.status === 'done' ? L.verdict(r.text) : '') === v);
    set({ passed: [...g.passed, ...result('done').map((r) => r.agent)], open: Object.fromEntries(result('fix').map((r) => [r.agent, r.text])) });
    if (result('fix').length) { set({ feedback: result('fix').map((r) => `${L.AGENTS[r.agent]}'s review:\n${r.text}`).join('\n\n') }); continue; }
    const missing = result('').map((r) => r.agent);
    return set({ state: 'done', step: [g.passed.length ? `It runs, passes its checks, and ${names(g.passed)} found nothing left to fix.` : 'It runs and passes its checks.', missing.length ? `${names(missing)} couldn't give a verdict, so try it yourself too.` : !who.length && 'No other agent was there to review it, so try it yourself too.'].filter(Boolean).join(' ') });
  }
  set({ state: 'stuck', step: `Not finished after ${g.round} rounds. The last problems are below.` });
}

// Install, check, start, open the page. Fills `checks` (shown live on the card), stops at the first failure, returns the screenshot's name.
async function verify(s, g, c, checks) {
  const step = async (name, job) => {
    if (s.rt.stopped) return false;
    emit(s, 'activity', { id: c.id, text: name });
    const r = await job().catch((e) => ({ ok: false, out: e.message }));
    checks.push({ name, ok: r.ok, out: L.clip(r.out.trim().slice(-6000), 6000) });
    update(s, c, { checks });
    return r.ok;
  };
  if (g.setup && (!g.ready || c.changes?.some((x) => MANIFEST.test(x.file)))) {
    if (!(await step(g.setup, () => exec(s, g.setup, 10)))) return '';
    g.ready = true;
  }
  if (g.check && !(await step(g.check, () => exec(s, g.check, 5)))) return '';
  if (!g.run || !(await step(g.run, () => boot(s, g.run)))) return '';
  if (!s.rt.run.url) return '';
  let picture = '';
  await step(`Open ${s.rt.run.url}`, async () => {
    const r = await look(s, s.rt.run.url);
    picture = r.picture;
    return r;
  });
  if (picture) update(s, c, { files: [picture] });
  return picture;
}

// One command that ends, with its output. Same trust as the Run panel: you approved exactly this line.
function exec(s, cmd, minutes) {
  return new Promise((resolve) => {
    const p = spawn(cmd, { cwd: s.workspace, env: { ...ENV, CI: '1' }, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); // CI: test runners finish instead of watching
    let out = '';
    s.rt.procs.add(p);
    running.add(p);
    const timer = setTimeout(() => stop(p, `It was still running after ${minutes} minutes, so Trio stopped it.`), minutes * 60e3);
    for (const x of [p.stdout, p.stderr]) x.setEncoding('utf8').on('data', (d) => (out = (out + d.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')).slice(-20000)));
    p.on('error', (e) => (out += e.message));
    p.on('close', (code) => {
      clearTimeout(timer);
      s.rt.procs.delete(p);
      running.delete(p);
      resolve({ ok: code === 0 && !p.why, out: [out.trim(), p.why || (code ? `(exit code ${code})` : '')].filter(Boolean).join('\n') });
    });
  });
}

// Start the app in the Run panel and wait until it answers.
async function boot(s, cmd) {
  const old = s.rt.run;
  stopRun(s);
  for (let i = 0; old?.running && i < 50; i++) await wait(100); // its port must be free before the new one starts
  startRun(s, cmd);
  const r = s.rt.run, tail = () => r.lines.slice(-40).join('\n');
  for (let i = 0; i < 120 && r.running && !s.rt.stopped; i++) {
    if (r.url) try {
      const a = await fetch(r.url, { signal: AbortSignal.timeout(5000) });
      if (a.ok) return { ok: true, out: '' };
      if (i > 20) return { ok: false, out: `${r.url} answers with error ${a.status}.\n${tail()}` };
    } catch { /* not up yet */ }
    await wait(500);
  }
  if (r.running && !r.url) return { ok: true, out: `It keeps running, but printed no http://localhost address, so Trio couldn't open it.\n${tail()}` };
  return { ok: false, out: `${r.running ? `${r.url} never answered.` : 'It stopped right after starting.'}\n${tail()}` };
}

// Open the page in a hidden Edge: a screenshot, plus any errors the page printed.
async function look(s, url) {
  const edge = EDGE.find((f) => fs.existsSync(f));
  if (!edge) return { ok: true, out: 'It answers. No screenshot: Microsoft Edge was not found.', picture: '' };
  const name = `${newId()}-app.png`, file = path.join(dirOf(s), 'uploads', name), profile = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-look-'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const err = await new Promise((resolve) => {
    const p = spawn(edge, ['--headless=new', '--disable-gpu', '--no-first-run', `--user-data-dir=${profile}`, '--window-size=1280,900', '--hide-scrollbars', '--virtual-time-budget=8000', '--enable-logging=stderr', `--screenshot=${file}`, url], { windowsHide: true });
    let log = '';
    s.rt.procs.add(p);
    running.add(p);
    const timer = setTimeout(() => stop(p, 'Took too long.'), 45e3);
    p.stderr.on('data', (d) => (log = (log + d).slice(-200e3)));
    p.on('error', (e) => (log += e.message));
    p.on('close', () => { clearTimeout(timer); s.rt.procs.delete(p); running.delete(p); resolve(log); });
  });
  fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }, () => {}); // Edge lets go of it a moment later
  const errors = L.pageErrors(err), picture = fs.existsSync(file) ? name : '';
  return { ok: !errors.length, picture, out: errors.length ? `The page printed errors:\n${errors.join('\n')}` : picture ? '' : 'It answers, but no screenshot could be taken.' };
}

// Approved commands stay allowed for the rest of this chat; then the agent's own session resumes with them.
async function approveJob(s, m) {
  update(s, m, { approved: true });
  for (const a of m.approvals) if (a.command && !s.allowed.includes(a.command)) s.allowed.push(a.command);
  save(s);
  if (m.goal) return goalLoop(s, m);
  const runs = m.approvals.filter((a) => a.tool === 'run');
  if (runs.length) startRun(s, runs.at(-1).command);
  const rest = m.approvals.filter((a) => a.tool !== 'run');
  if (!rest.length || !m.cliSession || m.agent === 'gpt') return;
  const opts = setup(s, m.agent, { resume: m.cliSession, edits: L.approvesEdits(rest), rules: L.approvalRules(rest.filter((a) => !a.command)), speed: m.speed, level: m.level });
  const c = add(s, { role: 'agent', agent: m.agent, kind: 'continue', group: newId(), status: 'running', cwd: opts.cwd, speed: m.speed, level: m.level, model: opts.model.name });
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
    'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; media-src 'self'; frame-src http://localhost:* http://127.0.0.1:*; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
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
const REST = Number(process.env.TRIO_REST) || 30e3; // tests shorten it
let windows = 0, idle = null;
function watch(change) {
  windows += change;
  clearTimeout(idle);
  if (process.env.TRIO_APP && !windows) idle = setTimeout(() => {
    if ([...sessions.values()].some((x) => x.rt?.busy)) return watch(0);
    process.emit('SIGTERM'); // stops the apps in the Run panel too
  }, REST);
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
  if (api === 'api' && kind === 'agents') {
    if (req.method === 'GET' && !id) return reply(res, 200, await agentStatus());
    if (req.method === 'GET' && id === 'limits') {
      await refreshLimits(60e3);
      const today = new Date().setHours(0, 0, 0, 0), used = {};
      for (const s of sessions.values()) for (const m of s.messages) if (m.usage && m.at >= today) used[m.agent] = (used[m.agent] || 0) + m.usage.input + m.usage.output;
      return reply(res, 200, { limits, used });
    }
    if (req.method === 'POST' && isAgent(id) && ['login', 'install'].includes(action)) return openConsole(id, action), reply(res, 200, { ok: true });
    return reply(res, 404, { error: 'Not found.' });
  }
  if (api === 'api' && kind === 'models' && !id) {
    if (req.method === 'POST') {
      const b = Object(JSON.parse((await readBody(req, 1e4)).toString() || '{}'));
      if (!isAgent(b.agent) || (b.model && !MODELS[b.agent].some((m) => m.id === b.model))) throw httpError(400, 'Unknown model.');
      if (b.model) choices[b.agent] = b.model; else delete choices[b.agent];
      fs.writeFileSync(CHOICES, JSON.stringify(choices));
    }
    return reply(res, 200, Object.keys(L.AGENTS).map((a) => ({ agent: a, name: L.AGENTS[a], choice: MODELS[a].some((m) => m.id === choices[a]) ? choices[a] : '',
      auto: [...new Set(L.LEVELS.map((l) => L.modelFor(MODELS[a], l).name))], models: MODELS[a].map((m) => ({ id: m.id, name: m.name, tier: m.tier })) })));
  }
  if (api === 'api' && kind === 'update' && req.method === 'GET') return reply(res, 200, { version: await newerTrio() });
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
    const mode = ['all', 'split', 'goal'].includes(b.mode) ? b.mode : 'one';
    turn(s, () => sendJob(s, { text, files, mode, agent: isAgent(b.agent) ? b.agent : 'claude', speed: SPEEDS.includes(b.speed) ? b.speed : 'auto' }));
    return reply(res, 200, { ok: true });
  }
  if (action === 'review') {
    const target = s.messages.find((m) => m.id === b.messageId && m.role === 'agent' && m.status === 'done');
    if (!target || !isAgent(b.agent)) throw httpError(400, 'Nothing to check.');
    turn(s, () => ask(s, b.agent, L.reviewTask(target), { group: newId(), kind: 'review', show: `${L.AGENTS[target.agent]}'s answer`, skip: target.id, speed: SPEEDS.includes(b.speed) ? b.speed : 'auto' }));
    return reply(res, 200, { ok: true });
  }
  if (action === 'retry') { // the same question again, to the same agent or another one
    const m = s.messages.find((x) => x.id === b.messageId && x.role === 'agent' && x.status !== 'running' && ['answer', 'plan', 'goal'].includes(x.kind));
    const q = m && s.messages.find((x) => x.role === 'user' && x.group === m.group), files = q?.files || [];
    if (!q || !isAgent(b.agent)) throw httpError(400, 'Nothing to try again.');
    const speed = SPEEDS.includes(b.speed) ? b.speed : 'auto', group = q.group;
    turn(s, () => m.kind !== 'answer' ? { plan: split, goal }[m.kind](s, q.text, group, files, speed)
      : ask(s, b.agent, m.task || L.parseMentions(q.text)?.find((p) => p.agent === m.agent)?.task || q.text, { group, files, speed, skip: m.id, show: m.task }));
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
  if (action === 'goal') { // keep going after Stop, a restart, or running out of rounds
    const m = s.messages.find((x) => x.id === b.messageId && ['stuck', 'stopped'].includes(x.goal?.state));
    if (!m) throw httpError(400, 'This goal is not waiting to continue.');
    turn(s, () => goalLoop(s, m));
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
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { for (const p of running) stop(p, 'Stopped.', true); process.exit(0); }); // wait for each stop: Windows ends taskkill together with Trio
load();
server.listen(PORT, '127.0.0.1', () => { console.log(`Trio is running. Open http://127.0.0.1:${PORT}`); watch(0); });
setTimeout(() => refreshModels().then(() => refreshLimits()), 3000).unref(); // after the window is up, so it opens fast
