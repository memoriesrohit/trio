// Pure helpers: shared memory (brief + recent window), @mentions, auto-split plan, review.
import zlib from 'node:zlib';
export const AGENTS = { claude: 'Claude', gpt: 'GPT', gemini: 'Gemini' };

const ROLES = {
  claude: 'In this team you are the go-to for planning, reasoning, writing and doing the actual work.',
  gpt: 'In this team you are the go-to for the most up-to-date facts and research; search the web whenever current information matters.',
  gemini: 'In this team you are the go-to for research backed by Google Search; search the web whenever facts matter.',
};

export const FOLD_AT = 10; // once this many messages sit outside the brief, fold them into it...
export const KEEP = 4; // ...keeping only the newest few word for word
const CAP_OLD = 2500; // chars per older recent message in a handoff
const CAP_LAST = 20000; // the latest turn travels (almost) whole

export const clip = (t = '', n, tail = `\n[…${t.length - n} more characters: see the transcript]`) =>
  t.length > n ? t.slice(0, n) + tail : t;

export const label = (m) =>
  m.role === 'user'
    ? 'User'
    : AGENTS[m.agent] + (m.kind === 'answer' ? '' : ` (${m.kind}${m.task ? ': ' + clip(m.task, 150, '…') : ''})`);

// The handoff packet every agent gets: brief + recent messages + task. Size stays flat however long the chat is.
// Diagram code is for the screen, not for teammates: it would fill most of a handoff.
export const noDiagrams = (t) => t.replace(/^ {0,3}```(?:svg|xml|html)[^\n]*\n\s*(?:<\?xml[^>]*>\s*)?<svg[\s\S]*?^ {0,3}```[ \t]*$/gim, '[diagram shown to the user]');

export function buildPacket({ agent, brief, history, task, files = [], transcriptPath, uploadsPath, work }) {
  const lastGroup = history.at(-1)?.group;
  const lines = history.map(
    (m) =>
      `[${label(m)}] ${clip(noDiagrams(m.text), m.group === lastGroup ? CAP_LAST : CAP_OLD)}` +
      (m.files?.length ? `\n(attached: ${m.files.join(', ')})` : ''),
  );
  return [
    `You are ${AGENTS[agent]}, one of three AI agents (GPT, Gemini, Claude) working with one user in a shared session. ${ROLES[agent]} The user can switch agents at any time, so the shared memory below IS the conversation so far: continue from it naturally and answer the task directly.`,
    `<session_brief>\n${brief || '(empty: nothing older than the recent messages)'}\n</session_brief>`,
    `<recent_messages>\n${lines.join('\n\n') || '(none yet)'}\n</recent_messages>`,
    `Everything older is summarized in the brief. The full word-for-word transcript is in ${transcriptPath}${uploadsPath ? ` and files the user attached are in ${uploadsPath}` : ''}; open them only when you need an exact earlier detail.`,
    work || '',
    files.length ? `Files the user attached to this message:\n${files.map((f) => '- ' + f).join('\n')}` : '',
    `<task>\n${task}\n</task>`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

// Which messages to fold into the brief now: [from, to) or null.
export const foldRange = (count, folded) => (count - folded > FOLD_AT ? [folded, count - KEEP] : null);

export const foldPrompt = (brief, msgs) => `You maintain the shared memory of a chat where one user works with three AI agents (GPT, Gemini, Claude). Update the brief with the new messages below so that any agent can continue the work from the brief alone.
Keep: the user's goals and preferences, decisions made, key facts and findings (numbers, names, sources), files and paths, open tasks and questions, and what was happening most recently. Drop greetings and filler. When new information replaces old, keep only the new.
At most 350 words of markdown with these sections: Goal, Decisions, Key facts, Files, Open tasks, Latest.
Reply with the updated brief only. Do not use any tools.

<current_brief>
${brief || '(empty)'}
</current_brief>

<new_messages>
${msgs.map((m) => `[${label(m)}] ${clip(noDiagrams(m.text), 6000)}`).join('\n\n')}
</new_messages>`;

const ALIASES = { gpt: 'gpt', chatgpt: 'gpt', openai: 'gpt', codex: 'gpt', gemini: 'gemini', google: 'gemini', claude: 'claude', anthropic: 'claude', all: 'all' };

// "@gemini research X, @gpt check Y" -> [{agent:'gemini', task:'research X'}, {agent:'gpt', task:'check Y'}]; null without mentions.
export function parseMentions(text) {
  const hits = [...text.matchAll(/(^|[\s(\[,;:])@(gpt|chatgpt|openai|codex|gemini|google|claude|anthropic|all)\b/gi)];
  if (!hits.length) return null;
  const preamble = text.slice(0, hits[0].index).trim();
  const parts = {};
  hits.forEach((m, i) => {
    const seg = text
      .slice(m.index + m[0].length, hits[i + 1]?.index ?? text.length)
      .trim()
      .replace(/^[,:;–-]\s*/, '')
      .replace(/[,;]\s*$/, '');
    const key = ALIASES[m[2].toLowerCase()];
    for (const a of key === 'all' ? Object.keys(AGENTS) : [key]) parts[a] = [parts[a], seg].filter(Boolean).join('\n');
  });
  return Object.entries(parts).map(([agent, seg]) => ({ agent, task: [preamble, seg].filter(Boolean).join('\n') || text }));
}

const GOOD_AT = {
  gpt: 'the most up-to-date facts, news and current events; web research',
  gemini: 'broad web research with Google Search; comparing sources; long documents',
  claude: 'planning, reasoning, writing, code',
};
// team: who can take a part right now; low: who should be spared
export const planTask = (text, team, low = []) => `Split the user's request below into 2-4 independent subtasks that can run in parallel, and assign each one to the best agent:
${team.map((a) => `- ${a}: ${GOOD_AT[a]}`).join('\n')}
${team.length > 1 ? 'Spread the work: use at least two different agents, and give explanations and facts to gpt or gemini.' : 'You are the only one here, so every part goes to you.'}${low.length ? ` Give nothing to ${low.join(' or ')} if another agent can do it: almost none of that plan is left.` : ''}
Each task must make sense on its own. Do not do the work yourself and do not use tools.
Reply with ONLY a JSON array, for example ${JSON.stringify(team.slice(-2).map((agent) => ({ agent, task: '...' })))}

User request:
${text}`;

export function parsePlan(out) {
  const m = String(out).match(/\[[\s\S]*\]/);
  if (!m) return null;
  try {
    const plan = JSON.parse(m[0])
      .filter((s) => Object.hasOwn(AGENTS, s?.agent ?? '') && typeof s.task === 'string' && s.task.trim())
      .slice(0, 4);
    return plan.length ? plan : null;
  } catch {
    return null;
  }
}

export const mergeTask = (text, results) => `Your teammates worked on parts of the user's request in parallel. Their results:

${results.map((r) => `### ${AGENTS[r.agent]}: ${r.task}\n${r.error ? `(this part failed: ${r.text})` : r.text}`).join('\n\n')}

Now write the final answer to the user's request: combine the results, resolve conflicts, and point out anything uncertain or missing.

User request:
${text}`;

export const reviewTask = (m) => `Check ${AGENTS[m.agent]}'s answer below for factual errors, outdated information, gaps and weak reasoning. Verify the important claims (search the web if useful). Be specific and brief: list each problem with its correction; if the answer is solid, say so.

<answer>
${m.text}
</answer>`;

// ---- CLI output: each reader folds one JSON event into the call state `st` ({text, session, error, inputs, denials})
// and returns what to show live: {delta} streams answer text, {activity} shows what the agent is doing.

export const describe = (tool, input = {}) =>
  clip(`${tool}: ${input.command ?? input.file_path ?? input.absolute_path ?? input.query ?? input.url ?? input.pattern ?? input.path ?? input.prompt ?? input.Path ?? input.CommandLine ?? input.Url ?? ''}`, 200, '…');

// Claude's task list: newer CLIs use TaskCreate/TaskUpdate (ids count up from 1), older ones TodoWrite.
// shortcut: ids are counted here, not read from the tool result; fine because Trio never deletes Claude's tasks itself.
function taskList(tools, st) {
  let changed = false;
  for (const b of tools) {
    const i = b.input || {};
    if (b.name === 'TodoWrite' && Array.isArray(i.todos)) { st.tasks = i.todos.map((t, n) => ({ id: String(n + 1), text: t.content, status: t.status })); changed = true; }
    if (b.name === 'TaskCreate') { st.tasks = [...(st.tasks || []), { id: String((st.taskSeq = (st.taskSeq || 0) + 1)), text: i.subject || i.description || 'Task', status: 'pending' }]; changed = true; }
    if (b.name === 'TaskUpdate') {
      st.tasks = (st.tasks || []).flatMap((t) => String(i.taskId) !== t.id ? [t] : i.status === 'deleted' ? [] : [{ ...t, status: i.status || t.status, text: i.subject || t.text }]);
      changed = true;
    }
  }
  return changed ? st.tasks.map((t) => ({ text: t.text, done: t.status === 'completed', active: t.status === 'in_progress' })) : undefined;
}

export function readClaude(e, st) {
  if (e.session_id) st.session = e.session_id;
  if (e.type === 'stream_event' && e.event?.delta?.type === 'text_delta') return { delta: e.event.delta.text };
  const block = e.type === 'stream_event' && e.event?.type === 'content_block_start' && e.event.content_block;
  if (block?.type === 'thinking') return { activity: 'Thinking it through…' }; // otherwise long thinking looks like a hang
  if (block?.type === 'tool_use') return { activity: `Working: ${block.name}…` };
  if (e.type === 'assistant' && e.message?.model !== '<synthetic>') { // synthetic: the CLI's own error, which the result repeats
    const blocks = e.message?.content || [];
    const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
    if (text) st.text += (st.text ? '\n\n' : '') + text; // every text block: what Claude wrote before a tool call counts too
    const tools = blocks.filter((b) => b.type === 'tool_use');
    for (const b of tools) st.inputs[b.id] = { tool: b.name, input: b.input };
    const plan = taskList(tools, st);
    const PLAN = /^(TodoWrite|TaskCreate|TaskUpdate)$/;
    if (tools.length) return { activity: tools.filter((b) => !PLAN.test(b.name)).map((b) => describe(b.name, b.input)).join(' · ') || 'Updated the plan', delta: '\n\n', plan };
  }
  if (e.type === 'system' && e.subtype === 'permission_denied') {
    const { tool, input = {} } = st.inputs[e.tool_use_id] || { tool: e.tool_name };
    const what = `${tool}: ${input.command ?? input.file_path ?? input.notebook_path ?? JSON.stringify(input)}`; // never clipped: the user approves exactly this
    if (!st.denials.some((d) => d.what === what)) st.denials.push({ tool, command: input.command, what });
  }
  if (e.type === 'result') {
    const u = e.usage || {};
    st.usage = { input: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), output: u.output_tokens || 0 };
    if (e.is_error) st.error = e.result || e.subtype;
    else if (!st.text) st.text = e.result || '';
  }
}

export function readCodex(e, st) {
  const it = e.item || {};
  if (it.type === 'todo_list' && Array.isArray(it.items)) return { plan: it.items.map((i) => ({ text: i.text, done: Boolean(i.completed) })) };
  if (e.type === 'thread.started') st.session = e.thread_id;
  else if (e.type === 'turn.failed') st.error = e.error?.message || 'GPT failed';
  else if (e.type === 'turn.completed' && e.usage) st.usage = { input: e.usage.input_tokens || 0, output: e.usage.output_tokens || 0 }; // input includes the cached part
  else if (e.type === 'error') return { activity: e.message }; // transient (reconnects); a real failure ends in turn.failed
  else if (e.type === 'item.completed' && it.type === 'agent_message') {
    if (it.phase === 'commentary') return { activity: it.text };
    const delta = (st.text ? '\n\n' : '') + it.text;
    st.text += delta;
    return { delta };
  } else if (e.type === 'item.completed' && it.type === 'web_search') return { activity: `Searched: ${it.action?.url || it.action?.query || it.query}` };
  else if (e.type === 'item.started' && it.type === 'command_execution') return { activity: `Running: ${it.command}` };
}

// Antigravity (agy) stream-json: step_update events per step, then one result.
export function readGemini(e, st) {
  const u = e.step_update;
  if (u?.conversation_id) st.session = u.conversation_id;
  if (u?.step_type === 'agent_response' && u.state === 'ACTIVE' && u.text_delta) {
    const delta = (st.text && st.step !== u.step_index ? '\n\n' : '') + u.text_delta;
    st.step = u.step_index;
    st.text += delta;
    return { delta };
  }
  if (u?.step_type === 'tool' && u.state === 'ACTIVE') return { activity: describe(u.tool_name, u.tool_info?.parameters) };
  if (u?.step_type === 'tool' && u.state === 'ERROR') {
    const command = u.tool_info?.parameters?.CommandLine;
    if (u.tool_name === 'run_command' && command && !st.denials.some((d) => d.command === command)) st.denials.push({ tool: 'command', command, what: `Run: ${command}` });
    return { activity: `${u.tool_name} was refused` };
  }
  if (e.event === 'result') {
    const r = e.result || {};
    if (r.response?.trim() && !st.text.includes(r.response.trim())) st.text = r.response; // the stream can miss pieces; the final answer is whole
    if (r.usage) st.usage = { input: r.usage.input_tokens || 0, output: r.usage.output_tokens || 0 };
    if (r.status !== 'SUCCESS') st.error = (typeof r.error === 'string' ? r.error : r.error?.message) || `Gemini stopped (${r.status})`;
  }
}

// ---- Approvals: blocked commands become exact allow rules for the resumed Claude session; blocked edits switch it to acceptEdits.
// shortcut: acceptEdits lets Claude make any edit inside its folders during that resumed step, not only the listed ones; upgrade to per-path Edit(...) rules if that is too broad.
const EDITS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];
export const approvalRules = (list = []) => list.filter((a) => !EDITS.includes(a.tool)).map((a) => (a.command ? `${a.tool}(${a.command})` : a.tool));
export const approvesEdits = (list = []) => list.some((a) => EDITS.includes(a.tool));

// Upload names: keep the last path part and safe characters only, so a name can never leave the uploads folder.
export const safeName = (n) =>
  String(n ?? '')
    .split(/[\\/]/)
    .pop()
    .replace(/[^\w.-]+/g, '_')
    .replace(/^[.-]+/, '')
    .slice(-80) || 'file';

// "RUN: npm run dev" on its own line asks Trio to start that command in the Run panel. The last one wins.
export const runRequest = (text = '') => [...text.matchAll(/^\s*RUN:\s*`?([^`\n]+?)`?\s*$/gm)].at(-1)?.[1] ?? '';

// Line diff for the "Changed files" view: changed lines with 3 lines of context, gaps shown as "…".
export function lineDiff(a = '', b = '', maxLines = 400) {
  const A = a ? a.split('\n') : [], B = b ? b.split('\n') : [];
  let p = 0;
  while (p < A.length && p < B.length && A[p] === B[p]) p++;
  let q = 0;
  while (q < A.length - p && q < B.length - p && A[A.length - 1 - q] === B[B.length - 1 - q]) q++;
  const x = A.slice(p, A.length - q), y = B.slice(p, B.length - q);
  const mid = [];
  if (x.length * y.length > 4e6) mid.push(...x.map((t) => ['-', t]), ...y.map((t) => ['+', t])); // too big to align: old block out, new block in
  else {
    const n = x.length, m = y.length;
    const T = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) T[i][j] = x[i] === y[j] ? T[i + 1][j + 1] + 1 : Math.max(T[i + 1][j], T[i][j + 1]);
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && x[i] === y[j]) { mid.push([' ', x[i]]); i++; j++; }
      else if (j < m && (i === n || T[i][j + 1] > T[i + 1][j])) mid.push(['+', y[j++]]);
      else mid.push(['-', x[i++]]);
    }
  }
  const ops = [...A.slice(0, p).map((t) => [' ', t]), ...mid, ...A.slice(A.length - q).map((t) => [' ', t])];
  const near = new Uint8Array(ops.length);
  ops.forEach((o, k) => { if (o[0] !== ' ') for (let z = Math.max(0, k - 3); z <= Math.min(ops.length - 1, k + 3); z++) near[z] = 1; });
  const out = [];
  let gap = false;
  ops.forEach((o, k) => {
    if (!near[k]) return void (gap = true);
    if (gap && out.length) out.push('…');
    gap = false;
    out.push(o[0] + ' ' + o[1].replace(/\r$/, ''));
  });
  return {
    plus: ops.filter((o) => o[0] === '+').length,
    minus: ops.filter((o) => o[0] === '-').length,
    diff: out.length > maxLines ? [...out.slice(0, maxLines), `… ${out.length - maxLines} more lines`].join('\n') : out.join('\n'),
  };
}

// ---- Word files: the text of word/document.xml, so agents that can't open .docx (Claude) can still read it.
export function docxText(buf) {
  const end = buf.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1')); // zip directory
  if (end < 0) return '';
  for (let p = buf.readUInt32LE(end + 16), n = buf.readUInt16LE(end + 10); n-- > 0;) {
    const nameLen = buf.readUInt16LE(p + 28), skip = 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    if (buf.toString('utf8', p + 46, p + 46 + nameLen) === 'word/document.xml') {
      const local = buf.readUInt32LE(p + 42), start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const raw = buf.subarray(start, start + buf.readUInt32LE(p + 20));
      const xml = (buf.readUInt16LE(p + 10) === 8 ? zlib.inflateRawSync(raw) : raw).toString('utf8');
      const ents = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
      return xml.replace(/<w:tab\/>/g, '\t').replace(/<w:br\/>|<\/w:p>/g, '\n').replace(/<[^>]+>/g, '')
        .replace(/&(amp|lt|gt|quot|apos);/g, (x, e) => ents[e]).replace(/\n{3,}/g, '\n\n').trim();
    }
    p += skip;
  }
  return '';
}

// ---- Goal mode: one agent plans and builds, Trio runs the approved commands and looks at the app, the others review.
export const goalPlanTask = (goal) => `Plan how to reach the user's goal below in the project folder. Look at what is already there first. Do not build anything yet.
Trio does the running: it runs the commands you list here (after the user approves them once), opens the app and gives you the results. While building you can only write files, so these commands must be enough for the whole job, and they cannot change later.
- setup: installs what the project needs, or "" if nothing. Prefer few dependencies.
- check: a command that ENDS and fails when the goal isn't met: tests, a build, a type check. Always give one; you will write what it runs.
- run: starts the app and keeps running, or "" if there is nothing to start. A web app must print its http://localhost address; for a plain HTML page, write a small server.js without dependencies and use "node server.js".
Each command is one line that works in Windows cmd, inside the project folder. Never deploy, publish, push, delete or touch anything outside the folder.
Reply with ONLY this JSON object:
{"summary":"what you will build, 1-3 simple sentences","done":["3 to 7 things the user can see or do when the goal is met"],"setup":"npm install","check":"npm test","run":"npm start","size":"small"}
size is "small" for one screen or a simple tool, "large" for several connected parts, accounts, a database or tricky logic; it decides which model builds it.

The user's goal:
${goal}`;

export function parseGoal(out) {
  const m = String(out).match(/\{[\s\S]*\}/);
  if (!m) return null;
  let p;
  try { p = JSON.parse(m[0]); } catch { return null; }
  const cmds = ['setup', 'check', 'run'].map((k) => [k, typeof p[k] === 'string' ? p[k].trim() : '']);
  const done = Array.isArray(p.done) ? p.done.filter((d) => typeof d === 'string' && d.trim()).slice(0, 7) : [];
  if (!done.length || cmds.some(([, c]) => /[\r\n]/.test(c))) return null; // the user must see exactly what will run
  return { summary: String(p.summary || ''), size: p.size === 'large' ? 'large' : 'small', done, ...Object.fromEntries(cmds) };
}

export const goalText = (g) => `${g.summary}\n\n**Done when:**\n${g.done.map((d) => `- ${d}`).join('\n')}`;

const goalFacts = (g) => `The user's goal:\n${g.text}\n\nIt is done when:\n${g.done.map((d) => `- ${d}`).join('\n')}\n\nCommands Trio runs (fixed):\n- setup: ${g.setup || '(none)'}\n- check: ${g.check || '(none)'}\n- run: ${g.run || '(none)'}${g.port ? `\n\nPort: a new web app listens on ${g.port}, which is free on this PC; an existing project keeps the port it has.` : ''}`;

export const goalWork = (dir, agent, building) => building
  ? `You are building the user's project in ${dir}. Create and edit files only inside that folder. ${agent === 'gpt' ? 'Use commands only to read and write files there, not to install, start or test anything' : 'You cannot run commands'}: Trio runs the setup, check and run commands after your turn and sends you the output.`
  : `You are reviewing a project in ${dir}. Read its files; do not change anything.`;

export const buildTask = (g, feedback) => feedback
  ? `Not done yet. Fix these problems in the project, at their cause (never by weakening the check):\n\n${feedback}\n\nThen say in 1-3 simple sentences what you changed.`
  : `${goalFacts(g)}\n\nBuild it now, completely: real, working code with no placeholders or "to do" parts, and a check that tests the behaviour the user asked for. Design it like a careful product designer: neutral colours with one accent, clear type, even spacing, works on a phone; no gradients, glows or decorative emoji unless the user asked for them. Handle errors and empty states. Finish by saying in 2-4 simple sentences what you built.`;

const ELSEWHERE = 'What can only be tried somewhere else, such as on a real phone or with a paid account, is not a reason for FIX: say in one line what the user should try.';

export const goalReviewTask = (g, report, picture, open) => open
  ? `You reviewed this project and found the problems below. It has been changed since, and Trio's automatic checks pass. Read only the files involved and check that each problem is fixed and the fix broke nothing. Do not look for new problems.

${open}

The user's goal: ${g.text}

Say in one short line per problem if it is fixed. ${ELSEWHERE}
End with exactly one line: VERDICT: DONE if all are fixed, or VERDICT: FIX if any still needs a change in the project.`
  : `A teammate built this and Trio's automatic checks passed. Decide independently if the user's goal is really met. Read the important files${picture ? ' and look at the attached screenshot of the running app' : ''}.

${goalFacts(g)}

What Trio saw:
${report}

Report only problems that matter to the user: something on the "done when" list that is missing or broken, a real bug, lost data, a security hole, or a page that looks broken. Name the file and the fix. No style opinions or extra features, and nothing its user would hardly ever meet, such as the same page open in two tabs, or attacks on an app that only runs on this PC. At most 5, most serious first. ${ELSEWHERE}
End with exactly one line: VERDICT: DONE if none of these remain, or VERDICT: FIX if any does.`;

export const verdict = (text = '') => [...text.matchAll(/VERDICT:\W*(DONE|FIX)\b/gi)].at(-1)?.[1].toLowerCase() ?? '';

export const report = (checks) => checks.map((c) => `[${c.ok ? 'passed' : 'FAILED'}] ${c.name}${c.out ? `\n${clip(c.out, 6000, '…')}` : ''}`).join('\n\n');

// Errors a page printed while Trio looked at it. A missing favicon is noise every new site has.
export const pageErrors = (log = '') => [...new Set(log.split(/\r?\n/).filter((l) => /CONSOLE/.test(l) && /Uncaught|Error|Failed to load/i.test(l) && !/favicon\.ico/.test(l))
  .map((l) => clip(l.replace(/^\[[^\]]*\]\s*/, ''), 500, '…')))].slice(0, 8);

// "Build me a Civic Reporting app!" -> "build-me-a-civic-reporting"
export const slug = (t) => t.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').slice(0, 5).join('-').slice(0, 40).replace(/-+$/, '') || 'project';

// ---- Models: each agent has a quick, an everyday and a strong one; Trio picks by task unless you chose one yourself.
// shortcut: a word list, not a model call, so it costs nothing and adds no wait; when unsure it says "standard". Ask a small model instead if it guesses wrong too often.
const HARD = /\b(debug\w*|refactor\w*|architect\w*|algorithms?|prove|proof|optimi[sz]\w*|security|vulnerab\w*|migrat\w*|strateg\w*|business plan|in[- ]depth|deep(ly)?|thorough\w*|trade-?offs?|legal|contracts?|diagnos\w*|full[- ]stack|platform|from scratch|root cause|race condition|bugs?|crash\w*|not working|doesn'?t work|system design|database (design|schema))\b/i;
const EASY = /^(hi|hey|hello|thanks?|thank you|ok(ay)?|what('s| is| are| was)|who|when|where|define|translate|convert|spell|how (many|much|old|far|tall|long))\b/i;
const NOT_EASY = /\b(build|code|write|compare|why|explain|plan|best|latest|news|should|difference)\b/i;
export function taskLevel(text, { files = 0, work = false } = {}) {
  const t = String(text).trim();
  if (t.length > 1500 || HARD.test(t)) return 'strong';
  return !work && !files && t.length < 140 && EASY.test(t) && !NOT_EASY.test(t) ? 'light' : 'standard';
}

// GPT's own catalog, strongest first (codex debug models). Astra is the strong family, Sol the everyday one, Luna the quick one.
export function gptModels(json) {
  const all = (JSON.parse(json).models || []).filter((m) => m.visibility === 'list' && /^[\w.-]+$/.test(m.slug)).sort((a, b) => a.priority - b.priority);
  const newest = (family) => all.find((m) => m.slug.includes(family))?.slug;
  const tier = { [newest('luna')]: 'light', [newest('sol')]: 'standard', [newest('astra')]: 'strong' };
  return all.map((m) => ({ id: m.slug, name: String(m.display_name || m.slug).replace(/^GPT-([\d.]+)[- ]/, 'GPT-$1 '), ...(tier[m.slug] && { tier: tier[m.slug] }) }));
}
// "gemini-helium-high<tab>Gemini Helium (High)" lines (agy models): one model with several efforts, newest first
export function geminiModels(text) {
  const out = [];
  for (const [, id, effort, name] of text.matchAll(/^([\w.-]+)-(low|medium|high|xhigh)\t(.+?) \([^)]*\)\s*$/gm)) {
    let m = out.find((x) => x.id === id);
    if (!m) out.push((m = { id, name, efforts: [] }));
    m.efforts.push(effort);
  }
  return out;
}
export const LEVELS = ['light', 'standard', 'strong'];
// The model for a level; when a plan lacks it, the nearest one below, then above. Gemini has one model for all levels.
export function modelFor(models, level) {
  const at = LEVELS.indexOf(level);
  return [...LEVELS.slice(0, at + 1).reverse(), ...LEVELS.slice(at + 1)].map((l) => models.find((m) => m.tier === l)).find(Boolean) || models[0];
}
// Errors where a smaller model may still work: not on this plan, out of its limit, or overloaded
export const modelProblem = (error = '') => /\bmodel\b|usage limit|rate limit|limit reached|hit your|out of .*credits|quota|capacity|overloaded/i.test(error);

// A release's tag ("v1.0.10") against this copy's version ("1.0.9"): its number if it is newer, else ''
export function newer(tag, mine) {
  const v = /^v?(\d+\.\d+\.\d+)$/.exec(tag)?.[1];
  return v && v.localeCompare(mine, 'en', { numeric: true }) > 0 ? v : '';
}

// ---- Plan limits, as each program prints them: [{ name, left (percent), at (when it refills, ms) }]
const span = (mins) => (mins >= 10080 ? 'Week' : mins >= 1440 ? `${Math.round(mins / 1440)} days` : `${Math.round(mins / 60)} hours`);
const shortFirst = (list) => list.sort((a, b) => a.name.startsWith('Week') - b.name.startsWith('Week'));
// "Dec 23, 6:20am", in this PC's time zone and without a year: the next time it can be
export function resetAt(text, now = Date.now()) {
  const m = /^([A-Z][a-z]{2}) (\d+)(?:,| at) (\d+)(?::(\d+))?(am|pm)$/.exec(String(text).trim());
  if (!m) return 0;
  const on = (year) => new Date(`${m[1]} ${m[2]}, ${year} ${m[3]}:${m[4] || '00'} ${m[5]}`).getTime();
  const year = new Date(now).getFullYear();
  return on(year) < now - 864e5 ? on(year + 1) : on(year);
}
export const claudeLimits = (text, now) => shortFirst([...String(text).matchAll(/^Current (session|week[^:\n]*): (\d+)% used(?:[^\n]*?resets ([^(\n]+))?/gm)]
  .map(([, what, used, at]) => ({ name: what === 'session' ? '5 hours' : /all models/.test(what) ? 'Week' : `Week, ${/\((.+)\)/.exec(what)?.[1] || 'all models'}`, left: Math.max(0, 100 - used), at: resetAt(at, now) })));
export function gptLimits(out) {
  for (const line of String(out).split('\n')) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    const r = e.id === 2 && e.result?.rateLimits;
    if (r) return [r.primary, r.secondary].filter(Boolean).map((w) => ({ name: span(w.windowDurationMins), left: Math.max(0, Math.round(100 - w.usedPercent)), at: (w.resetsAt || 0) * 1000 }));
  }
  return [];
}
export const geminiLimits = (out) => shortFirst([...String(out).matchAll(/^Gemini[^\t\n]*\t(Weekly|Five Hour)[^\t\n]*\t(\d+)%\t(\S+)/gm)]
  .map(([, w, left, at]) => ({ name: w === 'Weekly' ? 'Week' : '5 hours', left: Number(left), at: Date.parse(at) || 0 })));

// What kind of trouble an error is, so the card can say what to do instead of only repeating it.
export const problem = (e = '') =>
  /isn't installed on this PC/.test(e) ? 'missing'
  : /(hit|reached|exceeded|exhausted) (your|the) [^.]*(limit|quota|capacity)|usage limit|limit reached|out of [^.]*credits|quota|RESOURCE_EXHAUSTED|rate limit/i.test(e) ? 'limit'
  : /\/login\b|not (logged|signed) in|(log|sign) ?in again|please (log|sign) ?in|unauthori[sz]ed|unauthenticated|\b401\b|token (has |was )?(expired|revoked)/i.test(e) ? 'signin'
  : /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|getaddrinfo|network error|connection error|could not connect|error sending request|no such host|dial tcp/i.test(e) ? 'offline' : '';
