// Plays Claude, GPT and Gemini in the tests (TRIO_CLI points here): speaks each program's own output format and does simple things the message asks for.
// Not part of the app. Say "fail <agent>: <error>" in a message to make one agent fail, "needs model <name>" to make every other model unavailable, "wait" to keep it busy.
import fs from 'node:fs';

const [agent, ...args] = process.argv.slice(2);
const line = (e) => process.stdout.write(JSON.stringify(e) + '\n');
const after = (...names) => args[args.findIndex((a) => names.includes(a)) + 1];
const DAY = 864e5, soon = Date.now() + 2 * 36e5;

if (args.includes('app-server')) { // stays open until Trio has its answer
  process.stdin.on('data', (d) => {
    if (/"id":1\b/.test(d)) line({ id: 1, result: {} });
    if (/"id":2\b/.test(d)) line({ id: 2, result: { rateLimits: { primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: soon / 1000 }, secondary: { usedPercent: Number(process.env.FAKE_GPT_USED || 20), windowDurationMins: 10080, resetsAt: (soon + DAY) / 1000 } } } });
  });
} else {
  let input = '';
  for await (const d of process.stdin) input += d;
  if (args[0] === 'auth') console.log('{"loggedIn": true}');
  else if (args[0] === 'login') console.log('Signed in');
  else if (args[0] === 'debug') console.log(JSON.stringify({ models: [['gpt-9-astra', 1], ['gpt-9-sol', 2], ['gpt-9-luna', 3]].map(([slug, priority]) => ({ slug, display_name: slug.toUpperCase(), priority, visibility: 'list' })) }));
  else if (args[0] === 'models') console.log('gemini-neon-high\tGemini Neon (High)\ngemini-neon-medium\tGemini Neon (Medium)\ngemini-neon-low\tGemini Neon (Low)');
  else if (args[0] === 'usage') console.log(`Gemini Models\tWeekly Limit Remaining\t95%\t${new Date(soon + DAY).toISOString()}`);
  else if (input === '/usage') line({ result: 'Current session: 30% used · resets Dec 23, 6:20am (Asia/Kolkata)\nCurrent week (all models): 50% used · resets Dec 24, 9am (Asia/Kolkata)' });
  else await answer(agent === 'gemini' ? JSON.parse(input).message.content : input);
}

async function answer(prompt) {
  const task = /<task>\n([\s\S]*)\n<\/task>/.exec(prompt)?.[1] ?? prompt, model = after('--model', '-m'), exists = fs.existsSync;
  const fail = new RegExp(`fail ${agent}: ([^\\n]+)`).exec(task)?.[1] || (/needs model (\S+)/.test(task) && !model.includes(/needs model (\S+)/.exec(task)[1]) && 'There\'s an issue with the selected model. It may not exist or you may not have access to it.');
  if (/^wait/.test(task)) await new Promise((r) => setTimeout(r, 60e3));
  let text = `${agent} on ${model}: ${task.slice(0, 300)}`, denied = '';
  if (/^Split the user's request/.test(task)) text = '[{"agent":"gpt","task":"find facts"},{"agent":"gemini","task":"compare sources"}]';
  if (/^Plan how to reach/.test(task)) text = `Plan: {"summary":"A tiny site","done":["It opens"],"setup":"node setup.js","check":"node check.js","run":"node site.js","size":"${/big/.test(task) ? 'large' : 'small'}"}`;
  if (/Not done yet/.test(task)) { // GPT gets the first request again with it: its runs aren't kept
    if (/the total is wrong/.test(task)) fs.writeFileSync('fixed.txt', 'yes');
    else if (!exists('stubborn.txt')) fs.writeFileSync('reviewed.txt', 'yes'); // a stubborn builder doesn't follow the review
    text = 'Fixed it.';
  } else if (/Build it now, completely/.test(task)) { // first try: the check fails
    fs.writeFileSync('setup.js', 'console.log("installed")');
    fs.writeFileSync('check.js', 'if (!require("fs").existsSync("fixed.txt")) { console.error("the total is wrong"); process.exit(1); }');
    fs.writeFileSync('site.js', 'require("http").createServer((q, r) => r.end("<title>Tiny</title><h1>Hello</h1>")).listen(0, "127.0.0.1", function () { console.log("http://127.0.0.1:" + this.address().port); });');
    if (/stubborn/.test(task)) fs.writeFileSync('stubborn.txt', 'yes');
    text = 'Built the site.';
  }
  if (/Decide independently/.test(task)) text = agent === 'gpt' && !exists('reviewed.txt') ? '1. site.js: no title\nVERDICT: FIX' : 'All fine.\nVERDICT: DONE';
  if (/^You reviewed this project/.test(task)) text = exists('reviewed.txt') ? 'Fixed.\nVERDICT: DONE' : 'Still open.\nVERDICT: FIX';
  if (/needs a command/.test(task) && !/user approved/.test(prompt)) { denied = 'npm run lint'; text = 'I need to run a command.'; }
  if (/^Draw/.test(task)) { // GPT leaves pictures in its own folder, sometimes without a word
    const dir = `${process.env.USERPROFILE}/.codex/generated_images/g1`;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(`${dir}/kite.png`, 'png');
    text = '';
  }
  if (/^The user approved/.test(prompt)) text = 'Done after your OK.';

  if (agent === 'claude') {
    if (fail) { line({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: fail }] } }); return line({ type: 'result', is_error: true, result: fail }); }
    line({ type: 'stream_event', session_id: 'c1', event: { delta: { type: 'text_delta', text } } });
    line({ type: 'assistant', session_id: 'c1', message: { model, content: [{ type: 'text', text }, ...(denied ? [{ type: 'tool_use', id: 't1', name: 'PowerShell', input: { command: denied } }] : [])] } });
    if (denied) line({ type: 'system', subtype: 'permission_denied', tool_name: 'PowerShell', tool_use_id: 't1' });
    line({ type: 'result', is_error: false, result: text, usage: { input_tokens: 100, output_tokens: 10 } });
  } else if (agent === 'gpt') {
    line({ type: 'thread.started', thread_id: 'g1' });
    if (fail) { line({ type: 'turn.failed', error: { message: fail } }); process.exitCode = 1; return; }
    if (text) line({ type: 'item.completed', item: { type: 'agent_message', text } });
    line({ type: 'turn.completed', usage: { input_tokens: 200, output_tokens: 20 } });
  } else {
    if (fail) return line({ event: 'result', result: { status: 'ERROR', error: { message: fail } } });
    if (/Decide independently/.test(task)) line({ step_update: { step_type: 'tool', state: 'ERROR', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'dir' } } } }); // reviewers try commands, and are refused
    line({ step_update: { conversation_id: 'a1', step_type: 'agent_response', state: 'ACTIVE', step_index: 1, text_delta: text } });
    line({ event: 'result', result: { status: 'SUCCESS', response: text, usage: { input_tokens: 300, output_tokens: 30 } } });
  }
}
