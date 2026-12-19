#!/usr/bin/env node
// Summarize how each saved live run ended, to sort failures by cause without re-running a model:
//
//   node bench/turns/explain.mjs bench/turns/results/<dir> [more dirs...] [--calls] [--failed] [--tokens]
//
// Per run: pass/fail and cost from results.json; how the harness stopped (completed, error,
// budget or context pause, timeout); the files it edited; each test-like command with the
// last two summary lines of its output; and the end of its final message. --calls adds the
// tool calls per request (as trace.mjs prints them); --failed keeps only runs that failed;
// --tokens prints only each run's header and its token line (totals, cached share, per-request growth).
// Reads term2's --json events fully and pi's --mode json events on a best-effort basis.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const showCalls = args.includes('--calls');
const failedOnly = args.includes('--failed');
const tokensOnly = args.includes('--tokens');
const dirs = args.filter((arg) => !arg.startsWith('--'));

const events = (text) =>
  text
    .split('\n')
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
const oneLine = (text, max) => {
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};
// The last lines that read like a test summary, else the last lines.
const lastLines = (text, count) => {
  const lines = String(text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const summary = lines.filter((line) => /\b(pass|passed|fail|failed|failures?|errors?|exit code)\b|✖|✘/i.test(line));
  return (summary.length ? summary : lines).slice(-count).join(' | ');
};
const TESTLIKE = /\b(test|tests|pytest|ava|vitest|jest|mocha|unittest|tox|npm run|pnpm|tsc)\b|node --test/;
const EDIT_TOOLS = /edit|write|patch|replace|create_file|str_replace/i;
const pathOf = (input = {}) => input.path ?? input.file_path ?? input.filePath ?? input.target_file ?? null;

// One entry per model request: its tool calls, the text it streamed, its settlement outcome
// (a request that failed and was retried still costs a request) and any retry announced after it.
function term2Run(list) {
  const requests = [];
  const edits = new Set();
  const tests = [];
  const stops = [];
  const commands = new Map();
  const callsById = new Map();
  let pendingText = '';
  let finalText = '';
  let completed = null;
  let tokens = null;
  const inputs = [];
  const outputBytes = {};
  for (const event of list) {
    if (event.type === 'text_delta') pendingText += event.delta ?? '';
    else if (event.type === 'cost_update') {
      const usage = event.record?.usage;
      const input =
        typeof usage?.prompt_tokens === 'number' ? usage.prompt_tokens + (usage.cache_creation_tokens ?? 0) : null;
      if (input !== null) inputs.push(input);
      requests.push({ calls: [], text: pendingText, outcome: event.record?.outcome, retries: [] });
      pendingText = '';
    } else if (event.type === 'retry') {
      requests.at(-1)?.retries.push(`${event.retryType ?? 'retry'}: ${oneLine(event.errorMessage, 90)}`);
    } else if (event.type === 'tool_started') {
      const input = event.arguments ?? {};
      if (typeof input.command === 'string') commands.set(event.toolCallId, input.command);
      const call = { label: `${event.toolName} ${oneLine(pathOf(input) ?? input.command ?? input.pattern ?? '', 60)}` };
      callsById.set(event.toolCallId, call);
      requests.at(-1)?.calls.push(call);
      if (EDIT_TOOLS.test(event.toolName) && pathOf(input)) edits.add(pathOf(input));
      if (event.toolName === 'apply_patch' && typeof input.patch === 'string')
        for (const match of input.patch.matchAll(/\*\*\* (?:Update|Add|Delete) File: (\S+)/g)) edits.add(match[1]);
    } else if (['error', 'run_budget_paused', 'context_paused', 'approval_rejected'].includes(event.type)) {
      stops.push(`${event.type}: ${oneLine(event.message ?? event.error ?? event.reason ?? event.code ?? '', 120)}`);
    } else if (event.type === 'final') {
      if (event.terminalCause) stops.push(`terminalCause: ${oneLine(JSON.stringify(event.terminalCause), 120)}`);
      // Tool results appear only in the final record's turn items.
      for (const item of event.turnItems ?? []) {
        if (item?.type !== 'tool_result') continue;
        const bytes = Buffer.byteLength(
          typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? ''),
        );
        outputBytes[item.toolName] = (outputBytes[item.toolName] ?? 0) + bytes;
        const call = callsById.get(item.callId);
        if (call && (item.status !== 'completed' || item.isError))
          call.error = `${item.status}: ${oneLine(lastLines(item.output, 1), 80)}`;
        const command = commands.get(item.callId);
        if (command && TESTLIKE.test(command))
          tests.push(
            `${item.status === 'completed' ? 'ran ' : item.status}  ${oneLine(command, 70)}  → ${oneLine(
              lastLines(item.output, 2),
              110,
            )}`,
          );
      }
    } else if (event.type === 'run_summary') {
      completed = event.requests?.completed ?? null;
      if (event.tokens)
        tokens = {
          input: event.tokens.input,
          cached: event.tokens.cacheRead,
          output: event.tokens.output,
          reasoning: event.tokens.reasoning ?? null,
          usd: event.cost?.usd ?? null,
        };
      stops.push(`summary: ${event.outcome}${event.error ? ` (${oneLine(event.error, 80)})` : ''}`);
    } else if (event.type === 'completed') {
      finalText = event.finalText ?? '';
    }
  }
  const failedCalls = requests.flatMap((r) => r.calls).filter((call) => call.error).length;
  const notCompleted = requests.filter((r) => r.outcome && r.outcome !== 'completed').length;
  stops.push(
    `requests: ${requests.length} settled, ${
      completed ?? '?'
    } completed per summary, ${notCompleted} not completed; ${failedCalls} tool calls failed`,
  );
  const lines = requests.map((r) => {
    const calls = r.calls.map((call) => (call.error ? `${call.label} ✗ (${call.error})` : call.label));
    const parts = [
      calls.length ? calls.join(', ') : `(text only${r.text ? `: "${oneLine(r.text, 110)}"` : ', no text'})`,
    ];
    if (r.outcome && r.outcome !== 'completed') parts.unshift(`[${r.outcome}]`);
    if (r.retries.length) parts.push(`[then retry ${r.retries.join('; ')}]`);
    return parts.join(' ');
  });
  return { requests: lines, edits, tests, stops, finalText, tokens: tokenLine(tokens, inputs), outputBytes };
}

// One line on what the run's input was made of: totals, the cached share, and how the input of a
// single request grew from the first request (system prompt, tools, task) to the last.
function tokenLine(tokens, inputs) {
  if (!tokens || typeof tokens.input !== 'number') return null;
  const share =
    tokens.input && typeof tokens.cached === 'number' ? Math.round((100 * tokens.cached) / tokens.input) : '?';
  const growth = inputs.length
    ? `; per request ${inputs[0]} first, ${inputs.at(-1)} last, ${Math.max(...inputs)} max`
    : '';
  const usd = typeof tokens.usd === 'number' ? `; $${tokens.usd.toFixed(3)}` : '';
  // Reasoning is part of output; pi reports no count, only whether its replies carried thinking.
  const reasoning =
    typeof tokens.reasoning === 'number'
      ? ` (${tokens.reasoning} reasoning)`
      : typeof tokens.thinkingReplies === 'number'
      ? ` (${tokens.thinkingReplies} of ${inputs.length} replies carried thinking)`
      : '';
  return `input ${tokens.input} (${share}% cached), output ${tokens.output ?? '?'}${reasoning}${growth}${usd}`;
}

function piRun(list) {
  const requests = [];
  const edits = new Set();
  const tests = [];
  const stops = [];
  const pendingCommands = new Map();
  let finalText = '';
  const piTokens = { input: 0, cached: 0, output: 0, usd: 0, thinkingReplies: 0, seen: false };
  const outputBytes = {};
  const inputs = [];
  for (const event of list) {
    const message = event.message ?? {};
    if (event.type === 'message_end' && (message.role ?? 'assistant') === 'assistant' && message.usage) {
      const u = message.usage;
      const input = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
      piTokens.seen = true;
      piTokens.input += input;
      piTokens.cached += u.cacheRead ?? 0;
      piTokens.output += u.output ?? 0;
      piTokens.usd += u.cost?.total ?? 0;
      if (
        (Array.isArray(message.content) ? message.content : []).some((part) =>
          /thinking|reasoning/i.test(part.type ?? ''),
        )
      )
        piTokens.thinkingReplies += 1;
      inputs.push(input);
    }
    if (event.type === 'message_end' && (message.role ?? 'assistant') === 'assistant') {
      const parts = Array.isArray(message.content) ? message.content : [];
      const calls = parts.filter((part) => /tool/i.test(part.type ?? ''));
      requests.push(
        calls.map((part) => {
          const input = part.arguments ?? part.input ?? part.args ?? {};
          const name = part.name ?? part.toolName ?? '?';
          if (EDIT_TOOLS.test(name) && pathOf(input)) edits.add(pathOf(input));
          if (input.command) pendingCommands.set(part.id ?? part.toolCallId, input.command);
          return `${name} ${oneLine(pathOf(input) ?? input.command ?? '', 60)}`;
        }),
      );
      const text = parts
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n');
      if (text) finalText = text;
      if (message.stopReason && !['stop', 'toolUse', 'tool_use', 'end_turn'].includes(message.stopReason))
        stops.push(
          `stopReason: ${message.stopReason}${message.errorMessage ? ` (${oneLine(message.errorMessage, 100)})` : ''}`,
        );
    } else if (event.type === 'message_end' && /tool/i.test(message.role ?? '')) {
      const text = (Array.isArray(message.content) ? message.content : []).map((part) => part.text ?? '').join('\n');
      const name = message.toolName ?? 'tool';
      outputBytes[name] = (outputBytes[name] ?? 0) + Buffer.byteLength(text);
      const command = pendingCommands.get(message.toolCallId);
      if (command && TESTLIKE.test(command)) {
        const output = (Array.isArray(message.content) ? message.content : [])
          .map((part) => part.text ?? '')
          .join('\n');
        tests.push(
          `${message.isError ? 'err ' : 'ran '}  ${oneLine(command, 70)}  → ${oneLine(lastLines(output, 2), 110)}`,
        );
      }
    }
  }
  return {
    requests,
    edits,
    tests,
    stops,
    finalText,
    tokens: piTokens.seen ? tokenLine({ ...piTokens, usd: piTokens.usd || null }, inputs) : null,
    outputBytes,
  };
}

for (const dir of dirs) {
  let rows = [];
  try {
    rows = JSON.parse(fs.readFileSync(path.join(dir, 'results.json'), 'utf8')).rows ?? [];
  } catch {
    // a run still in progress has no results.json; pass/fail then reads as unknown
  }
  for (const file of fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.out'))
    .sort()) {
    const [task, harness, label, n] = path.basename(file, '.out').split('.');
    const row = rows.find((r) => r.task === task && r.harness === harness && String(r.run) === n) ?? {};
    if (failedOnly && row.passed !== false) continue;
    const list = events(fs.readFileSync(path.join(dir, file), 'utf8'));
    const run = harness === 'pi' ? piRun(list) : term2Run(list);
    const timedOut = row.exitCode === null || (row.seconds ?? 0) >= 29 * 60;
    console.log(
      `\n== ${task} ${harness}/${label} #${n}: ${row.passed === undefined ? '?' : row.passed ? 'PASS' : 'FAIL'}${
        row.passedIssue === undefined ? '' : ` (issue-only ${row.passedIssue ? 'PASS' : 'FAIL'})`
      }, ${row.requests ?? run.requests.length} requests, ${row.inputTokens ?? '?'} input tokens, ${
        row.seconds ?? '?'
      }s, exit ${row.exitCode ?? 'none'}${timedOut ? ' (timed out)' : ''}`,
    );
    // Bytes of tool output the run put into its own history, by tool: what later requests carry.
    const outputs = Object.entries(run.outputBytes ?? {})
      .sort((a, b) => b[1] - a[1])
      .map(([name, bytes]) => `${name} ${Math.round(bytes / 1000)}k`)
      .join(', ');
    if (tokensOnly) {
      console.log(`  tokens: ${run.tokens ?? '(not recorded)'}`);
      console.log(`  tool output: ${outputs || '(not recorded)'}`);
      continue;
    }
    console.log(`  stop: ${run.stops.length ? run.stops.join('; ') : '(no stop record)'}`);
    if (run.tokens) console.log(`  tokens: ${run.tokens}`);
    console.log(`  edited: ${run.edits.size ? [...run.edits].join(', ') : '(nothing)'}`);
    for (const test of run.tests.slice(-6)) console.log(`  test ${test}`);
    if (run.tests.length > 6) console.log(`  (${run.tests.length - 6} earlier test runs not shown)`);
    console.log(`  final: ${oneLine(run.finalText, 400) || '(none)'}`);
    if (showCalls)
      run.requests.forEach((request, i) =>
        console.log(
          `    r${i + 1}: ${
            typeof request === 'string' ? request : request.length ? request.join(', ') : '(text only)'
          }`,
        ),
      );
  }
}
