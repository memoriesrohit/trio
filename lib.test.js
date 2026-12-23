import test from 'node:test';
import assert from 'node:assert/strict';
import * as L from './lib.js';

test("diagram code never travels in a handoff or a memory update", () => {
  const svg = '<svg viewBox="0 0 9 9">' + 'x'.repeat(5000) + '</svg>';
  const text = `Here it is:\n\`\`\`svg\n${svg}\n\`\`\`\nAnd a code block stays:\n\`\`\`js\nconst a = 1;\n\`\`\``;
  const history = [{ role: 'agent', agent: 'claude', kind: 'answer', group: 'g', status: 'done', text }];
  for (const out of [L.buildPacket({ agent: 'gpt', task: 'next', history, transcriptPath: 't' }), L.foldPrompt('', history)]) {
    assert.ok(!out.includes('xxxxx'));
    assert.ok(out.includes('[diagram shown to the user]') && out.includes('const a = 1;'));
  }
});

const fresh =() => ({ text: '', session: '', error: '', inputs: {}, denials: [] });

test('@mentions split one message between agents', () => {
  assert.deepEqual(L.parseMentions('@gemini research X, @gpt check Y'), [
    { agent: 'gemini', task: 'research X' },
    { agent: 'gpt', task: 'check Y' },
  ]);
  const all = L.parseMentions('Context first. @all compare A and B');
  assert.deepEqual(all.map((p) => p.agent), ['claude', 'gpt', 'gemini']);
  assert.equal(all[0].task, 'Context first.\ncompare A and B');
  assert.equal(L.parseMentions('mail me at me@gpt.com'), null);
  assert.equal(L.parseMentions('no mentions here'), null);
});

test('the handoff packet stays small however long the chat is', () => {
  const big = 'x'.repeat(10000);
  const history = [
    { role: 'user', text: big, group: 'a' },
    { role: 'agent', agent: 'gpt', kind: 'answer', text: big, group: 'a' },
    { role: 'user', text: 'latest question', group: 'b' },
    { role: 'agent', agent: 'gemini', kind: 'answer', text: big, group: 'b' },
  ];
  const p = L.buildPacket({ agent: 'claude', brief: '## Goal\nShip it', history, task: 'Continue', transcriptPath: 'T.md' });
  assert.match(p, /## Goal\nShip it/);
  assert.match(p, /\[GPT\] x{2500}\n\[…7500 more characters/); // older turns are capped
  assert.ok(p.includes('[Gemini] ' + big)); // the latest turn travels whole
  assert.match(p, /<task>\nContinue\n<\/task>$/);
});

test('memory folds old messages into the brief and keeps the newest word for word', () => {
  assert.equal(L.foldRange(10, 0), null);
  assert.deepEqual(L.foldRange(11, 0), [0, 7]);
  assert.equal(L.foldRange(17, 7), null);
  assert.deepEqual(L.foldRange(18, 7), [7, 14]);
});

test("auto-split reads Claude's plan and drops unknown agents", () => {
  const plan = 'Plan:\n[{"agent":"gemini","task":"find prices"},{"agent":"nobody","task":"x"},{"agent":"__proto__","task":"x"},{"agent":"claude","task":"write it up"}]';
  assert.deepEqual(L.parsePlan(plan), [
    { agent: 'gemini', task: 'find prices' },
    { agent: 'claude', task: 'write it up' },
  ]);
  assert.equal(L.parsePlan('no json'), null);
  assert.equal(L.parsePlan('[not json]'), null);
});

test('Claude events: text, tool use, refused actions become approvals', () => {
  const st = fresh();
  const read = (e) => L.readClaude(e, st);
  read({ type: 'system', subtype: 'init', session_id: 's1', tools: [] });
  assert.deepEqual(read({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi' } } }), { delta: 'Hi' });
  read({ type: 'assistant', message: { content: [{ type: 'text', text: 'Writing it now.' }] } });
  const out = read({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: 'C:\\w\\a.txt', content: 'x' } }] } });
  assert.equal(out.activity, 'Write: C:\\w\\a.txt');
  read({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'PowerShell', input: { command: 'npm install', description: 'd' } }] } });
  read({ type: 'system', subtype: 'permission_denied', tool_name: 'Write', tool_use_id: 't1' });
  read({ type: 'system', subtype: 'permission_denied', tool_name: 'PowerShell', tool_use_id: 't2' });
  read({ type: 'system', subtype: 'permission_denied', tool_name: 'PowerShell', tool_use_id: 't2' });
  read({ type: 'assistant', message: { content: [{ type: 'text', text: 'I need your approval.' }] } });
  read({ type: 'result', subtype: 'success', is_error: false, result: 'I need your approval.', session_id: 's1' });
  assert.equal(st.session, 's1');
  assert.equal(st.text, 'Writing it now.\n\nI need your approval.');
  assert.deepEqual(st.denials.map((d) => d.what), ['Write: C:\\w\\a.txt', 'PowerShell: npm install']);
  assert.deepEqual(L.approvalRules(st.denials), ['PowerShell(npm install)']);
  assert.equal(L.approvesEdits(st.denials), true);

  const failed = fresh();
  L.readClaude({ type: 'result', subtype: 'success', is_error: true, result: 'Claude usage limit reached' }, failed);
  assert.equal(failed.error, 'Claude usage limit reached');
});

test('GPT (Codex) events captured from a real run', () => {
  const st = fresh();
  const events = [
    { type: 'thread.started', thread_id: '01a28cc2' },
    { type: 'turn.started' },
    { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'I’ll check the official Node.js release page.', phase: 'commentary' } },
    { type: 'item.started', item: { id: 'item_1', type: 'tool_call', tool: 'exec' } },
    { type: 'item.started', item: { id: 'item_2', type: 'web_search', query: '', action: { type: 'other' } } },
    { type: 'item.completed', item: { id: 'item_2', type: 'web_search', query: 'https://nodejs.org/en/download', action: { type: 'open_page', url: 'https://nodejs.org/en/download' } } },
    { type: 'item.completed', item: { id: 'item_1', type: 'tool_call', tool: 'exec' } },
    { type: 'item.completed', item: { id: 'item_3', type: 'agent_message', text: 'Node.js **v26.15.1 (LTS)**', phase: 'final_answer' } },
    { type: 'turn.completed', usage: { input_tokens: 26515 } },
  ];
  const outs = events.map((e) => L.readCodex(e, st));
  assert.equal(st.session, '01a28cc2');
  assert.equal(st.text, 'Node.js **v26.15.1 (LTS)**');
  assert.deepEqual(outs[2], { activity: 'I’ll check the official Node.js release page.' });
  assert.deepEqual(outs[5], { activity: 'Searched: https://nodejs.org/en/download' });
  assert.deepEqual(outs[7], { delta: 'Node.js **v26.15.1 (LTS)**' });

  const failed = fresh();
  L.readCodex({ type: 'turn.failed', error: { message: 'usage limit' } }, failed);
  assert.equal(failed.error, 'usage limit');
});

test('Gemini (agy) events captured from a real run', () => {
  const st = fresh();
  const step = (x) => L.readGemini({ event: 'step_update', step_update: { conversation_id: 'g1', ...x } }, st);
  step({ step_index: 0, state: 'DONE', step_type: 'user_input' });
  assert.deepEqual(step({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Let me search.' }), { delta: 'Let me search.' });
  step({ step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '\n' });
  assert.deepEqual(step({ step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'search_web', tool_info: { name: 'search_web', parameters: { query: 'x' } } }), { activity: 'search_web: x' });
  assert.deepEqual(step({ step_index: 3, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file', tool_info: { parameters: { Path: 'C:\\a.txt' } } }), { activity: 'read_file: C:\\a.txt' });
  step({ step_index: 4, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Answer' });
  L.readGemini({ event: 'result', result: { status: 'SUCCESS', response: 'Answer' } }, st);
  assert.equal(st.session, 'g1');
  assert.equal(st.text, 'Let me search.\n\nAnswer');
  assert.equal(st.error, '');

  const quiet = fresh();
  L.readGemini({ event: 'result', result: { status: 'SUCCESS', response: 'Only here' } }, quiet);
  assert.equal(quiet.text, 'Only here');
  const failed = fresh();
  L.readGemini({ event: 'result', result: { status: 'ERROR', error: { message: 'quota' } } }, failed);
  assert.equal(failed.error, 'quota');
});

test('upload names can never leave the uploads folder', () => {
  assert.equal(L.safeName('..\\..\\Windows\\evil.exe'), 'evil.exe');
  assert.equal(L.safeName('../.ssh/id_rsa'), 'id_rsa');
  assert.equal(L.safeName('my photo (1).png'), 'my_photo_1_.png');
  assert.equal(L.safeName('..'), 'file');
  assert.equal(L.safeName(null), 'file');
});

test('plans from Claude and GPT, and refused Gemini commands', () => {
  const c = fresh();
  const out = L.readClaude({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'TodoWrite', input: { todos: [{ content: 'Make page', status: 'completed' }, { content: 'Style it', status: 'in_progress' }] } }] } }, c);
  assert.deepEqual(out.plan, [{ text: 'Make page', done: true, active: false }, { text: 'Style it', done: false, active: true }]);
  assert.equal(out.activity, 'Updated the plan');
  const n = fresh();
  const tool = (name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id: name + JSON.stringify(input), name, input }] } });
  L.readClaude(tool('TaskCreate', { subject: 'Make page' }), n);
  L.readClaude(tool('TaskCreate', { subject: 'Style it' }), n);
  assert.deepEqual(L.readClaude(tool('TaskUpdate', { taskId: '1', status: 'completed' }), n).plan, [{ text: 'Make page', done: true, active: false }, { text: 'Style it', done: false, active: false }]);
  assert.deepEqual(L.readCodex({ type: 'item.updated', item: { type: 'todo_list', items: [{ text: 'A', completed: true }] } }, fresh()), { plan: [{ text: 'A', done: true }] });
  const g = fresh();
  L.readGemini({ event: 'step_update', step_update: { step_index: 6, state: 'ERROR', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'npm install' }, error: { type: 'TOOL_ERROR' } } } }, g);
  assert.deepEqual(g.denials, [{ tool: 'command', command: 'npm install', what: 'Run: npm install' }]);
});

test('RUN: lines and line diffs', () => {
  assert.equal(L.runRequest('Done.\nRUN: `npm run dev`\n'), 'npm run dev');
  assert.equal(L.runRequest('no request'), '');
  const d = L.lineDiff('a\nb\nc\nd\ne\nf\ng\nh\ni', 'a\nb\nc\nd\nE\nf\ng\nh\ni\nj');
  assert.equal(d.plus, 2);
  assert.equal(d.minus, 1);
  assert.equal(d.diff, '  b\n  c\n  d\n- e\n+ E\n  f\n  g\n  h\n  i\n+ j');
  assert.deepEqual(L.lineDiff('', 'x\ny'), { plus: 2, minus: 0, diff: '+ x\n+ y' });
});

test('a Gemini answer whose stream lost pieces is replaced by its whole final answer', () => {
  const st = fresh();
  L.readGemini({ step_update: { step_index: 1, step_type: 'agent_response', state: 'ACTIVE', text_delta: 'Canberra. It was chosen in 1908 as a' } }, st);
  L.readGemini({ event: 'result', result: { status: 'SUCCESS', response: 'Canberra. It was chosen in 1908 as a compromise.' } }, st);
  assert.equal(st.text, 'Canberra. It was chosen in 1908 as a compromise.');
});

test('token counts from each agent (events captured from real runs)', () => {
  const run = (read, lines) => { const st = fresh(); for (const e of lines) read(e, st); return st.usage; };
  assert.deepEqual(run(L.readClaude, [{ type: 'result', result: 'Hi', usage: { input_tokens: 2, cache_read_input_tokens: 1807, cache_creation_input_tokens: 1770, output_tokens: 11 } }]), { input: 3579, output: 11 });
  assert.deepEqual(run(L.readCodex, [{ type: 'turn.completed', usage: { input_tokens: 12028, cached_input_tokens: 9728, output_tokens: 9 } }]), { input: 12028, output: 9 });
  assert.deepEqual(run(L.readGemini, [{ event: 'result', result: { status: 'SUCCESS', response: 'Hi', usage: { input_tokens: 16676, output_tokens: 39, total_tokens: 16715 } } }]), { input: 16676, output: 39 });
});

test('the text of a Word file', async () => {
  const zlib = await import('node:zlib');
  // a minimal .docx: one deflated word/document.xml in a zip
  const xml = Buffer.from('<w:document><w:body><w:p><w:r><w:t>Owner: Meera &amp; Dev</w:t></w:r></w:p><w:p><w:r><w:t>Code</w:t><w:tab/><w:t>TANGERINE</w:t></w:r></w:p></w:body></w:document>');
  const data = zlib.deflateRawSync(xml), name = Buffer.from('word/document.xml');
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(data.length, 18); local.writeUInt16LE(name.length, 26);
  const cen = Buffer.alloc(46); cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(8, 10); cen.writeUInt32LE(data.length, 20); cen.writeUInt16LE(name.length, 28);
  const dirAt = 30 + name.length + data.length;
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(46 + name.length, 12); eocd.writeUInt32LE(dirAt, 16);
  assert.equal(L.docxText(Buffer.concat([local, name, data, cen, name, eocd])), 'Owner: Meera & Dev\nCode\tTANGERINE');
  assert.equal(L.docxText(Buffer.from('not a zip')), '');
});

test('goal mode: plan, verdicts, page errors and folder names', () => {
  const g = L.parseGoal('Here it is:\n```json\n{"summary":"A list app","done":["Add items",""],"setup":"","check":"npm test ","run":"node server.js"}\n```');
  assert.deepEqual(g, { summary: 'A list app', size: 'small', done: ['Add items'], setup: '', check: 'npm test', run: 'node server.js' });
  assert.equal(L.parseGoal('{"summary":"x","done":["y"],"check":"npm test\\ndel *"}'), null, 'a hidden second line is refused');
  assert.equal(L.parseGoal('{"summary":"x","done":[]}'), null);
  assert.equal(L.parseGoal('no plan'), null);
  assert.equal(L.verdict('Use VERDICT: FIX or not.\n**VERDICT: DONE**'), 'done');
  assert.equal(L.verdict('VERDICT: **FIX**'), 'fix');
  assert.equal(L.verdict('looks good'), '');
  const log = ['[1:2:INFO:CONSOLE(3)] "Uncaught ReferenceError: x is not defined", source: http://localhost:3000/ (3)', '[1:2:INFO:CONSOLE(0)] "Failed to load resource: 404", source: http://localhost:3000/favicon.ico (0)', '[1:2:INFO:CONSOLE(1)] "hello", source: a (1)', '[1:2:ERROR:gpu] Error'].join('\r\n');
  assert.deepEqual(L.pageErrors(log), ['"Uncaught ReferenceError: x is not defined", source: http://localhost:3000/ (3)']);
  assert.equal(L.slug('Build me a Civic Reporting app!'), 'build-me-a-civic-reporting');
  assert.equal(L.slug('../..'), 'project');
});

test('models: the task sets the level, and the plan sets what is available', () => {
  const lv = (t, o) => L.taskLevel(t, o);
  assert.deepEqual(['What is the capital of Japan?', 'thanks!', 'Translate good night to Hindi'].map((t) => lv(t)), ['light', 'light', 'light']);
  assert.deepEqual(['What is the best phone under 60000?', 'Write a poem about rain', 'mujhe ek website chahiye'].map((t) => lv(t)), ['standard', 'standard', 'standard']);
  assert.deepEqual(['Debug this race condition', 'Do an in-depth market analysis', 'x'.repeat(1600)].map((t) => lv(t)), ['strong', 'strong', 'strong']);
  assert.equal(lv('What is in this file?', { files: 1 }), 'standard');
  const m = (slug, priority, visibility = 'list') => ({ slug, display_name: slug.toUpperCase(), priority, visibility });
  const gpt = L.gptModels(JSON.stringify({ models: [m('gpt-6-luna', 9), m('gpt-6.3-astra', 1), m('gpt-6.2-sol', 3), m('gpt-6-sol', 8), m('gpt-hidden-sol', 0, 'hide'), m('bad slug; rm', 0)] }));
  assert.deepEqual(gpt.map((x) => [x.id, x.tier]), [['gpt-6.3-astra', 'strong'], ['gpt-6.2-sol', 'standard'], ['gpt-6-sol', undefined], ['gpt-6-luna', 'light']]);
  assert.equal(L.modelFor(gpt.slice(1), 'strong').id, 'gpt-6.2-sol', 'no Astra on this plan: Sol');
  assert.equal(L.modelFor(gpt.slice(0, 1), 'light').id, 'gpt-6.3-astra');
  assert.deepEqual(L.geminiModels('Fetching available models...\r\ngemini-helium-high\tGemini Helium (High)\r\ngemini-helium-low\tGemini Helium (Low)\r\n'), [{ id: 'gemini-helium', name: 'Gemini Helium', efforts: ['high', 'low'] }]);
  assert.ok(L.modelProblem("You're out of usage credits. Switch to another model") && L.modelProblem("There's an issue with the selected model (x)"));
  assert.ok(!L.modelProblem('Folder not found: C:\\x') && !L.modelProblem('Timed out after 15 minutes.'));
});

test('plan limits (texts captured from the real programs) and kinds of trouble', () => {
  const now = new Date('Dec 23, 2026 3:50 am').getTime();
  assert.deepEqual(L.claudeLimits('Current session: 38% used · 2h 17m of 5h · resets Dec 23, 6:20am (Asia/Kolkata)\nCurrent week (all models): 83% used · day 7 of 7 · resets Jan 2, 9am (Asia/Kolkata)\nCurrent week (Opus): 5% used\n\nLast 24h · 164 requests', now),
    [{ name: '5 hours', left: 62, at: new Date('Dec 23, 2026 6:20 am').getTime() }, { name: 'Week', left: 17, at: new Date('Jan 2, 2027 9:00 am').getTime() }, { name: 'Week, Opus', left: 95, at: 0 }]);
  assert.deepEqual(L.gptLimits('{"id":1,"result":{}}\n{"id":2,"result":{"rateLimits":{"primary":{"usedPercent":0,"windowDurationMins":300,"resetsAt":1797994921},"secondary":null}}}\n'), [{ name: '5 hours', left: 100, at: 1797994921000 }]);
  assert.deepEqual(L.geminiLimits('Gemini Models\tWeekly Limit Remaining\t99%\t2026-12-27T18:53:27Z\r\nGemini Models\tFive Hour Limit Remaining\t97%\t2026-12-23T02:32:45Z\r\n').map((l) => [l.name, l.left]), [['5 hours', 97], ['Week', 99]]);
  assert.deepEqual([L.claudeLimits('Unknown command: /usage'), L.gptLimits(''), L.geminiLimits('')], [[], [], []]);
  assert.deepEqual(["You've hit your limit · resets 3pm", "You've hit your usage limit. Upgrade to Pro or try again at 5:12 PM.", "You're out of usage credits.", 'RESOURCE_EXHAUSTED'].map(L.problem), Array(4).fill('limit'));
  assert.deepEqual(['Invalid API key · Please run /login', '401 Unauthorized', 'Your access token could not be refreshed. Please log out and sign in again.'].map(L.problem), Array(3).fill('signin'));
  assert.deepEqual(['getaddrinfo ENOTFOUND api.anthropic.com', 'error sending request for url'].map(L.problem), ['offline', 'offline']);
  assert.equal(L.problem("Claude isn't installed on this PC. Open Agents in the sidebar to install it."), 'missing');
  assert.deepEqual(['Folder not found: C:\\x', 'Timed out after 15 minutes.', undefined].map(L.problem), ['', '', '']);
  const st = { text: '', inputs: {}, denials: [] };
  for (const e of [{ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Out of credits' }] } }, { type: 'result', is_error: true, result: 'Out of credits' }]) L.readClaude(e, st);
  assert.deepEqual([st.text, st.error], ['', 'Out of credits']);
});

test('updates: only a higher version number counts as newer', () => {
  assert.deepEqual(['v1.0.10', '1.1.0', 'v2.0.0'].map((t) => L.newer(t, '1.0.9')), ['1.0.10', '1.1.0', '2.0.0']);
  assert.deepEqual(['v1.0.9', 'v1.0.8', 'v0.9.99', 'v1.1', 'beta', '<b>9.9.9', '', undefined].map((t) => L.newer(t, '1.0.9')), Array(8).fill(''));
});
