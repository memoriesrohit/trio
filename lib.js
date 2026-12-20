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

export const planTask = (text) => `Split the user's request below into 2-4 independent subtasks that can run in parallel, and assign each one to the best agent:
- gpt: the most up-to-date facts, news and current events; web research
- gemini: broad web research with Google Search; comparing sources; long documents
- claude: planning, reasoning, writing, code
Each task must make sense on its own. Do not do the work yourself and do not use tools.
Reply with ONLY a JSON array, for example [{"agent":"gemini","task":"..."},{"agent":"claude","task":"..."}]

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
  if (e.type === 'assistant') {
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
    if (!st.text) st.text = e.result || '';
    if (e.is_error) st.error = e.result || e.subtype;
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
