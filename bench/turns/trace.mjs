#!/usr/bin/env node
// Print, for each saved live run, the tool calls the model made in each request:
//
//   node bench/turns/trace.mjs bench/turns/results/<time> [more dirs...]
//
// One line per request: `r3: read_file src/a.js, read_file src/b.js`. Reads term2's
// --json events and pi's --mode json events; other harnesses print their counts only.
import fs from 'node:fs';
import path from 'node:path';

const brief = (name, args = {}) => {
  const detail = args.path ?? args.file_path ?? args.command ?? args.pattern ?? '';
  return `${name}${detail ? ` ${String(detail).replace(/\s+/g, ' ').slice(0, 70)}` : ''}`;
};

function events(text) {
  return text
    .split('\n')
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

// term2: a request's tool calls start after its cost_update record.
function term2Requests(list) {
  const requests = [];
  for (const event of list) {
    if (event.type === 'cost_update') requests.push([]);
    else if (event.type === 'tool_started' && requests.length)
      requests.at(-1).push(brief(event.toolName, event.arguments));
  }
  return requests;
}

// pi: each assistant message is one request; its tool calls are content parts.
function piRequests(list) {
  return list
    .filter((event) => event.type === 'message_end' && (event.message?.role ?? 'assistant') === 'assistant')
    .map((event) =>
      (event.message?.content ?? [])
        .filter((part) => part.type === 'toolCall' || part.type === 'tool_use' || part.type === 'tool-call')
        .map((part) => brief(part.name ?? part.toolName, part.arguments ?? part.input ?? part.args)),
    );
}

for (const dir of process.argv.slice(2)) {
  for (const file of fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.out'))
    .sort()) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    const list = events(text);
    const harness = path.basename(file).split('.')[1];
    const requests = harness === 'term2' ? term2Requests(list) : harness === 'pi' ? piRequests(list) : [];
    const calls = requests.reduce((sum, request) => sum + request.length, 0);
    console.log(`\n== ${file}: ${requests.length} requests, ${calls} tool calls`);
    requests.forEach((request, i) =>
      console.log(`  r${i + 1}: ${request.length ? request.join(', ') : '(text only)'}`),
    );
  }
}
