// The reasoning behind every repository gate, in one place, so a failure explains itself.
//
// A gate's number is a prompt for judgement, not a target. Each rule here says why it exists, what usually
// fixes it, which "fixes" only satisfy the number, and how to record a deliberate deviation. A deviation is an
// entry with a `reason` in the rule's exception file; `node scripts/gate-exceptions.mjs` lists them, and
// check-baselines shows the ones a change adds so a reviewer can judge each reason.
// Policy: docs/architecture/layers.md#when-a-gate-fails.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const POLICY = 'docs/architecture/layers.md#when-a-gate-fails';

// `exceptions` names where a deliberate deviation is recorded; `null` means the rule has no exception route
// and a disagreement goes to the user instead.
export const RULES = {
  'layer-direction': {
    title: 'Dependencies point down the layer table',
    why:
      'A layer can then be read, changed and tested knowing only the layers below it. An upward import ties a ' +
      'lower layer to code above it, so a change in a client can break the engine, and the cycle stops either ' +
      'side from being replaced on its own.',
    fix:
      'Move the code to the layer that owns it (`node scripts/arch-whatif.mjs .` lists the legal layers for each ' +
      'allowlisted edge), or have app/ inject the dependency as a port.',
    avoid:
      'Do not hide the dependency to get green: re-exporting it through shared/, passing the module through an ' +
      'untyped parameter, or building the import path at runtime keeps the coupling and removes the signal.',
    exceptions: {
      file: 'scripts/layer-allowlist.json',
      entry: '{ "edge": "<the edge as printed>", "reason": "..." }',
      note: 'and raise maxLayerEdges in scripts/complexity-budget.json by one',
    },
  },
  'log-readers': {
    title: 'Only session/ reads the log',
    why:
      'The live session already holds the replayed log in memory. app/ or clients/ re-parsing it is a second ' +
      'replay that can disagree with live state and costs a full read on every call.',
    fix: 'Ask the live session (store.metadata, session.acceptedHistory) or add a query to session/.',
    avoid: 'Do not copy the parsing code into app/ or clients/ under another name.',
    exceptions: null,
  },
  'one-projection': {
    title: 'Wire events are built only in protocol/',
    why:
      'Every client attached to a session reads the same events from protocol/projection.ts. A second place that ' +
      'builds them is a second translator, and clients start disagreeing about what happened.',
    fix: 'Build the event in protocol/ and have the caller emit the session update it projects from.',
    avoid: 'Do not assemble the envelope in pieces so the checker no longer recognises it.',
    exceptions: {
      file: 'scripts/rule-baseline.json',
      entry: 'wireEventOutsideProtocol: { "file": "...", "type": "...", "reason": "..." }',
    },
  },
  'names-are-jobs': {
    title: 'Names are jobs',
    why:
      '"service", "adapter" and "orchestrator" say what pattern a file is, not what it does, so nothing tells the ' +
      'next author what does not belong there. Files named that way collect unrelated code until nobody can split them.',
    fix: 'Name the file after the one job it does. If you cannot name one job, it has several: split it first.',
    avoid:
      'Do not swap in a synonym for the same non-name (manager, controller, coordinator, handler, helper). A rename ' +
      'only counts if the new name says what the file does.',
    exceptions: {
      file: 'scripts/rule-baseline.json',
      entry: 'jobNameExceptions: { "path": "<path under src/>", "reason": "..." }',
    },
  },
  'unused-exports': {
    title: 'No unused exports',
    why:
      'An export tells readers that something outside the file depends on it. A dead one makes a seam look ' +
      'load-bearing, so people preserve, test and work around code nothing uses.',
    fix: 'Delete it, or drop the `export` if the file still uses it.',
    avoid: 'Do not add a token reference elsewhere just to make it look used.',
    exceptions: {
      file: 'scripts/rule-baseline.json',
      entry: 'unusedExports: { "export": "<path under src/> <name>", "reason": "..." }',
    },
  },
  'one-fold': {
    title: 'One fold',
    why:
      'The order in which the leaf reducers combine is replay semantics. Calling a leaf reducer elsewhere creates ' +
      'a second fold that drifts from session/fold-fact.ts, and two views of the same log stop agreeing.',
    fix: 'Call foldFact from session/fold-fact.ts.',
    avoid: 'Do not re-implement a reducer locally to avoid importing it.',
    exceptions: null,
  },
  'fold-boundary': {
    title: 'The shared fold imports nothing outside itself',
    why:
      'src/protocol/fold/ is the one fold the server, the TUI and the browser all run, and it is meant to move into ' +
      '@qduc/agent-wire as a dependency-free library. One import of session, model or tool code ties every client ' +
      'to term2 internals and makes that move impossible; the browser bundle stops building first.',
    fix:
      'Pass what the fold needs as a parameter (see WireFoldOptions), declare a structural type in the folder and ' +
      'assert it against the original outside it (see src/protocol/wire.ts), or keep the code outside the folder.',
    avoid: 'Do not move the outside module into the folder unless it is itself part of the fold.',
    exceptions: null,
  },
  'web-fold-imports': {
    title: 'Only the session store folds events in the browser',
    why:
      'The web client shows what the shared fold holds, folded in one place (web-client/lib/term2/session-store.ts) ' +
      'and turned into the view in one place (present.ts). A second module that folds events or reads the snapshot ' +
      'is how reload and live came to disagree before.',
    fix:
      'Add the field to present.ts (or to Term2SessionFacts) and read it from the view. A new event type belongs in ' +
      'src/protocol/fold/, which every client shares.',
    avoid:
      'Do not copy wire types into the component or re-export the bundle from another module to get past the check.',
    exceptions: null,
  },
  'browser-owns-no-reducer': {
    title: 'The browser owns no reducer',
    why:
      "event-adapter.ts and native-state.ts were the browser's own folds of session events, kept beside the snapshot " +
      'path; the two disagreed. The browser now folds with the shared fold only.',
    fix: 'Put the transcript rule in web-client/lib/term2/present.ts, or the state change in src/protocol/fold/.',
    avoid: 'Do not bring the module back under another name.',
    exceptions: null,
  },
  'wire-fold-api-current': {
    title: 'The fold interface report is current',
    why:
      'docs/contracts/wire-fold.api.txt is the readable interface of the shared fold, which is meant to become a ' +
      'public library. A changed or removed line is a breaking change the owner approves (architecture-change label).',
    fix: 'Run node scripts/wire-fold-api.mjs --write and commit the diff. Added lines need no approval.',
    avoid: 'Do not edit the report by hand.',
    exceptions: null,
  },
  reachability: {
    title: 'Every file is reached from src/app/cli.ts',
    why:
      'Code production cannot reach is still read, typechecked and refactored, and it looks like live behaviour to ' +
      'the next reader.',
    fix: 'Delete the file, or import it from where production needs it.',
    avoid: 'Do not add an import whose only purpose is to make the file reachable.',
    exceptions: {
      file: 'scripts/reachability-allowlist.json',
      entry: '"<path>": "<reason it stays without a production importer>"',
    },
  },
  'file-size': {
    title: 'Files stay under the line limit',
    why:
      'A long file usually holds more than one job, and one job is easier to name, review and change. The limit is ' +
      'a prompt to look for the second job, not a target.',
    fix:
      'If the file does two jobs, split along that seam so each part reads on its own. In web-client/, a component ' +
      'that outgrows the limit usually renders two regions; a file under components/term2/shell/ over the limit ' +
      "has taken on a second region's job.",
    avoid:
      'Do not split just to get under the number. Files that only make sense together (a *-policy, *-capability ' +
      'and *-registry for one idea, or a factory for one call site) cost readers more than one long file. If there ' +
      'is no second job, record a ceiling instead. A generated data artifact that grows with its source may be ' +
      'listed by exact path in fileSizeExclusions; do not use that list for handwritten files.',
    exceptions: {
      file: 'scripts/complexity-budget.json',
      entry:
        'fileCeilings: "<path>": { "lines": N, "reason": "..." }; or fileSizeExclusions: "<exact generated path>": { "reason": "..." }',
      note: 'when raising an existing ceiling, rewrite its reason to cover the new lines',
    },
  },
  'root-files': {
    title: 'The repository root holds only allowlisted files',
    why:
      'The root is the first thing people and agents read. Reports, manifests and scratch output left there go ' +
      'stale and get mistaken for current project files.',
    fix: "Put task output in .handoff/ or the task's experiment folder; put tooling under scripts/.",
    avoid: 'Do not move the file to another top-level folder to dodge the check.',
    exceptions: {
      file: 'scripts/root-allowlist.json',
      entry: '{ "file": "<name>", "reason": "..." }',
    },
  },
  'duplicate-basenames': {
    title: 'File basenames are unique under src/',
    why:
      'Two files sharing a basename (like generation-guard.ts in app/, session/ and engine/) confuse readers, ' +
      'collide in imports, and invite parallel classes with the same name. Often they are fragments split to pass ' +
      'the line limit rather than real modules.',
    fix: 'Name the file after its specific job, or merge fragments that only make sense together.',
    avoid: 'Do not add meaningless prefixes or suffixes to dodge the check without clarifying what the file does.',
    exceptions: {
      file: 'scripts/rule-baseline.json',
      entry: 'duplicateBasenames: { "file": "<path under src/>", "reason": "..." }',
    },
  },
  'engine-callback-writes': {
    title: 'The engine waits instead of calling up: engine callbacks do not write the log',
    why:
      "A turn's facts reach the log through its events, appended by the turn's reader before each is accepted, " +
      'so the log order is the order the engine emitted them. A callback the engine invokes that writes the log is ' +
      'a second write path: where its facts land depends on when the engine chose to call it, and replay cannot ' +
      'tell the two apart.',
    fix:
      'Emit a TurnEvent and let session/conversation-turn.ts (and the branch reader in session/branches.ts) build ' +
      'and append the fact before accepting it, as request costs do.',
    avoid:
      'Do not move the write behind a port with another name or a value the checker cannot follow; that hides the ' +
      'write path and keeps it.',
    exceptions: {
      file: 'scripts/rule-baseline.json',
      entry:
        'engineCallbackWrites: { "callback": "TurnDeps.<member>", "reason": "why the engine must have the result ' +
        'synchronously, and why its facts still land in a deterministic place" }',
    },
  },
  'folder-fanout': {
    title: 'Folder fan-out stays under the file limit',
    why:
      'A folder with dozens of direct files usually holds multiple modules or over-split fragments. A ceiling ' +
      'prompts authors to group cohesive files into submodules or combine fragments before the folder becomes a catch-all.',
    fix: 'Group cohesive files into a subfolder with its own index.ts, or merge single-importer fragments back into their owners.',
    avoid: 'Do not create arbitrary subfolders with non-names to dodge the limit.',
    exceptions: {
      file: 'scripts/complexity-budget.json',
      entry: 'folderCeilings: "<folder>": { "files": N, "reason": "..." }',
      note: 'when raising an existing ceiling, rewrite its reason to cover the new files',
    },
  },
  'fixed-sleeps': {
    title: 'The slow test tiers wait for conditions, not durations',
    why:
      'A fixed sleep in an integration, e2e or provider black-box test costs its whole length on every CI run, ' +
      'and these tiers already spend most of their time waiting. A wait for a condition costs only what the ' +
      'condition takes. Shapes detected (the list is not complete: a sleep in another shape is not seen): ' +
      '`new Promise((resolve) => setTimeout(resolve, n))`, a call to a function named sleep or delay, ' +
      '`await setTimeout(n)` from node:timers/promises, and any of these inside a for/while/do loop (a ' +
      'fixed-interval poll). Callback timers that nothing awaits, such as a fixture pausing a stream, are not flagged.',
    fix:
      'Wait for what the sleep stood for: waitForOutput, expect.poll, or a harness signal (idle generation, ' +
      '`.composer` revision, `.approval`/`.confirmation` readiness), and turn a hand-written poll loop into ' +
      'expect.poll. A sleep that only observes that nothing happens, where no signal exists, stays with a ' +
      'comment on the line(s) directly above it: `// sleep-ok: <what absence or window is observed>; <why this ' +
      'length is enough>` (both parts required). See the testing skill, "Keeping the slow tiers fast".',
    avoid:
      'Do not hide the sleep in another shape (a renamed helper, a busy loop, a timer the checker does not ' +
      'recognise), do not write a sleep-ok reason that only says it is needed, and do not shorten a sleep until ' +
      'the test only passes on a fast machine.',
    exceptions: {
      file: 'scripts/rule-baseline.json',
      entry: 'fixedSleeps: { "file": "<test file>", "count": N, "reason": "..." }',
      note: 'the count is a per-file ceiling that only goes down; prefer a sleep-ok comment',
    },
  },
  'raw-submits': {
    title: 'Slow-tier tests submit a line with sendLine',
    why:
      'A test that types a line, presses Enter and then acts again races the TUI: its next read or keystroke can ' +
      'land before the line was handled, or in the moment between a background notice being delivered and its ' +
      'turn starting. Reading a counter or the screen right after submitting, then waiting "after" that value, is ' +
      'the usual shape, and it held most of the e2e flakes fixed in late November 2026. Flagged: a call to ' +
      "writePtyTextAndSubmit, and a `.write(...)` of some text ending in '\\r'. A bare '\\r' key press is not flagged.",
    fix:
      'Use `sendLine(session, workspace.paths.idlePath, text)` from tests/helpers/harness-waits.ts. It returns once ' +
      'the TUI counted the line as handled while the session was quiet (no turn, no queued work, no undelivered ' +
      'background notice), and returns the idle generation published with it. Screen paints are not part of ' +
      'that: still wait for the text you check. A line sendLine cannot cover (it waits on the person, replaces ' +
      'the process, is typed mid-turn on purpose, or the test is about raw Enter handling) stays with a comment ' +
      'directly above it: `// submit-ok: <why sendLine does not fit>`.',
    avoid:
      'Do not split the text and the Enter into separate writes to dodge the checker, and do not write a ' +
      'submit-ok reason that only says the raw submit is needed.',
    exceptions: {
      file: 'scripts/rule-baseline.json',
      entry: 'rawSubmits: { "file": "<test file>", "count": N, "reason": "..." }',
      note: 'the count is a per-file ceiling that only goes down; prefer sendLine or a submit-ok comment',
    },
  },
  'inferred-absence': {
    title: 'Tests do not infer an absence from one read after a wait for something else',
    why:
      'A test that waits for some screen text and then reads the screen once to assert that something is absent ' +
      'passes only while the absent thing has not painted yet. The wait proves the waited-for text arrived, not ' +
      'that the absent thing had its chance; over the daemon paint order changes and the test flakes. Waiting for ' +
      "the composer to read '' as proof that a submission was accepted is the same inference: the composer " +
      'clearing is a side effect of acceptance. Flagged: a negative screen assertion (`.not.toContain` / ' +
      '`.not.toMatch` on getVisibleOutput()/getOutput(), or on a variable assigned from one) within a few ' +
      "statements after waitForOutput/waitForVisibleOutput or waitFor(Harness)ComposerValue(..., ''), with no " +
      'other wait in between.',
    fix:
      'Wait on the event itself before asserting absence: an ack, a seq or a settled signal ' +
      '(waitForHarnessSettled / waitForHarnessSeq, idle generation, `.approval`/`.confirmation` readiness), or ' +
      'poll the screen until it is stable. If the absent thing is a previous state that must have been replaced, ' +
      'wait for that replacement. If no signal exists and absence is the point, a bounded observation window with ' +
      'a justified sleep (see fixed-sleeps) is acceptable. A deliberate single read stays with a comment directly ' +
      'above the assertion: `// absence-ok: <the signal that proves the absent thing could already have painted>; ' +
      '<why that is enough>` (both parts required).',
    avoid:
      'Do not add a second positive wait on text that paints at the same moment, do not insert a short sleep ' +
      'just to move the assertion later, and do not write an absence-ok reason that only says the test passes.',
    exceptions: {
      file: 'scripts/rule-baseline.json',
      entry: 'inferredAbsence: { "file": "<test file>", "count": N, "reason": "..." }',
      note: 'the count is a per-file ceiling that only goes down; prefer an absence-ok comment',
    },
  },
  'web-shell-effects': {
    title: 'Shell components do not write state from an effect',
    why:
      'An effect that sets state or dispatches when other state changes keeps a second, delayed copy of that state: ' +
      'for one render the two disagree, and a run that fires late lands on another chat. Six fixes went into effects ' +
      "of this kind before the shell's policy moved into web-client/lib/term2/shell-machine.ts. Shapes detected (the " +
      'list is not complete): a useState or useReducer setter, or a call named dispatch, made directly in the body of ' +
      'useEffect, useLayoutEffect or useInsertionEffect, each called bare or as React.<hook>. Calls inside a listener, timer, promise callback or the ' +
      'cleanup are not flagged.',
    fix:
      'Derive the value while rendering (a selector, or web-client/lib/term2/shell/chat-facts.ts), or make the change ' +
      'part of the transition that causes it in shell-machine.ts. An effect that reads the DOM, subscribes to a ' +
      'browser event or starts a request is fine.',
    avoid:
      'Do not wrap the write in a helper, a timer or a promise so the checker stops seeing it, and do not move the ' +
      'component out of components/term2/shell/ to leave the scan.',
    exceptions: {
      file: 'scripts/rule-baseline.json',
      entry: 'webShellEffects: { "file": "<component file>", "count": N, "reason": "..." }',
      note: 'the count is a per-file ceiling that only goes down; a new feed belongs in ShellFeeds.tsx',
    },
  },
  'web-shell-requests': {
    title: 'Components do not call the server',
    why:
      'Server data has one home, web-client/lib/term2/data/server-data.ts, with one meaning of loading, failed and ' +
      'refreshed, one rule for a response that arrives late, and one queue for settings writes. A request made from ' +
      'a component brings back its own loading flag, error string, stale check and copy of the data: the settings ' +
      'page once kept a second settings projection this way and reported it to the shell through a callback.',
    fix:
      'Read through a resource in server-data.ts (add one there for new data) with useStoreSelector, or ' +
      'hooks/useLoadOnOpen.ts for a screen that asks when it opens. Put a write that makes other data stale beside ' +
      'the re-read it needs (data.providers, data.writeSettings). Put an action with several steps in ' +
      'web-client/lib/term2/shell/shell-operations.ts and call it as shell.ops.<name>.',
    avoid: 'Do not pass term2Client in through props or context, and do not re-export it from another module.',
    exceptions: {
      file: 'scripts/rule-baseline.json',
      entry: 'webShellRequests: { "file": "<component file>", "reason": "..." }',
      note: 'for a component whose requests are steps of its own flow and leave nothing to share',
    },
  },
  'web-chat-navigation': {
    title: 'Only the navigate command writes the open chat into the address bar',
    why:
      'The address bar owns which chat is open, and the shell machine learns of a change only as URL_CHANGED. A ' +
      'handler that writes history itself changes the chat without the machine deciding it: the machine cannot ' +
      'clear what belongs to the old chat first, and shell.machine-rules cannot see the move. Three handlers did ' +
      'this until they were moved (docs/plans/web-client/web-shell-decomposition-part2.md, section 5).',
    fix:
      'Dispatch an action whose step() case returns a navigate command (CHAT_PICKED, NEW_DRAFT, DRAFT_DISCARDED, ' +
      'USER_CHANGED), or add one. The settings parameters are not the open chat: use lib/term2/navigation.ts.',
    avoid: 'Do not copy the history write into another module or call window.history from a component.',
    exceptions: null,
  },
  'web-ui-tokens': {
    title: 'Web UI classes stay inside the token vocabulary',
    why:
      'The web UI is being rebuilt on one closed set of role tokens (docs/plans/web-client/web-ui-token-system.md). ' +
      'Each patch that adds a raw zinc or teal shade, a dark: override, an arbitrary font size, radius or shadow ' +
      'moves the screen one step further from that system, and the drift is invisible on any single screen: 478 ' +
      'zinc classes sat next to 117 hand-placed teal mixes before the plan. The guard keeps the vocabulary closed ' +
      'while the migration runs.',
    fix:
      'Use a token class from section 2.3 of the plan, or the section 5 replacement each finding prints. The ' +
      'codemod covers the mechanical cases: node scripts/web-ui-codemod.mjs <files>; what it leaves behind is ' +
      'decided in the plan\u0027s Appendix B.',
    avoid:
      'Do not move a raw value into a CSS file or an inline style to get green; do not add a token to make one ' +
      'component\u0027s value legal.',
    exceptions: {
      file: 'scripts/rule-baseline.json',
      entry: 'webUiTokens: { "file": "<component file>", "count": N, "reason": "..." }',
      note: 'the count is a per-file ceiling that only goes down; an entry is deleted when the count reaches zero',
    },
  },
  'setting-wiring': {
    title: 'Every visible setting key is wired with a UI label and consistent tab visibility',
    why:
      'A setting added to SETTING_KEYS without a SETTING_LABELS entry falls back to a humanized key name in ' +
      '/settings, and listing a key in both HIDDEN_SETTINGS and CATEGORY_KEYS (or in two tabs) makes visibility ' +
      'contradictory. This replaces the mechanical checklist previously maintained only as prose in setting-wiring.',
    fix:
      'Add a human-readable label to SETTING_LABELS in src/config/settings/settings-ui-metadata.ts (or add internal ' +
      'plumbing keys to HIDDEN_SETTINGS in src/app/settings/settings-completion-config.ts), and keep each key in at ' +
      'most one CATEGORY_KEYS tab.',
    avoid: 'Do not omit keys from SETTING_KEYS to dodge the check; downstream consumers rely on SETTING_KEYS.',
    exceptions: null,
  },
  'harness-waits-import': {
    title: 'Tests import fail-fast harness waits from tests/helpers/harness-waits.ts',
    why:
      'The raw waitForHarnessIdleGeneration and waitForHarnessComposerValue functions in ' +
      'src/shared/lib/harness-input-idle.ts do not watch child exit or fatal markers, so a broken child hangs for ' +
      'the full 30-60s timeout instead of failing fast.',
    fix: 'Import waitForHarnessIdleGeneration and waitForHarnessComposerValue from tests/helpers/harness-waits.ts.',
    avoid: 'Do not re-export or wrap src/shared/lib/harness-input-idle.ts in a second helper without fail-fast.',
    exceptions: null,
  },
  'no-async-dist-copy': {
    title: 'Tests copy dist/ with copyBuiltCli() instead of fs.promises.cp()',
    why:
      'fs.promises.cp() schedules each of dist/ thousands of entries as separate thread-pool work, taking 1.15-3s ' +
      'under load versus ~0.1s for copyBuiltCli() (synchronous fs.cpSync skipping maps and declarations).',
    fix: 'Use copyBuiltCli() from tests/helpers/copy-built-cli.ts (or fs.cpSync for small fixtures).',
    avoid: 'Do not alias fs.promises.cp to bypass the check.',
    exceptions: null,
  },
  'provider-contract-registry': {
    title: 'provider-contract.test.ts obtains models through src/model/providers/registry.ts',
    why:
      'Constructing provider transport classes directly in provider-contract.test.ts bypasses provider registration, ' +
      'option normalization, and capability wiring, letting registry regressions slip past the black-box suite.',
    fix: 'Resolve the provider via getProvider() from src/model/providers/registry.ts.',
    avoid: 'Do not re-export a transport class through another helper to bypass the registry.',
    exceptions: null,
  },
  'agent-docs-integrity': {
    title: 'Agent instructions and skills only cite existing files, valid links, and symbols',
    why:
      'Agents treat AGENTS.md, CONTEXT.md, and .agents/skills/ as authoritative before touching code. Broken paths, ' +
      'dead relative links, and drifting ~line anchors waste turns and send agents to deleted or moved modules.',
    fix: 'Update moved file paths, fix relative links, and cite greppable symbol names instead of ~line numbers.',
    avoid: 'Do not drop backticks around a broken path to hide it from the checker.',
    exceptions: null,
  },
  'surface-parity': {
    title: 'Terminal and web surfaces stay in parity unless a gap is recorded',
    why:
      'Term2 ships both a terminal UI (launch-tui.tsx) and a web surface (launch-serve.ts + src/host/server*.ts + ' +
      'web-client/) on the same direct application. Without a parity check, new runtime capabilities, WireCommands, ' +
      'WireEvents, or TUI settings silently default off or get dropped on the web surface.',
    fix:
      'Wire the capability in launch-serve.ts, support the WireCommand/WireEvent in src/host/ and web-client/, or ' +
      'add the setting to src/config/settings/web-settings-policy.ts and web-client/components/term2/settings/.',
    avoid:
      'Do not hide a capability behind an optional flag, silently swallow a WireEvent, or write a placeholder reason ' +
      'in scripts/surface-parity-exceptions.json.',
    exceptions: {
      file: 'scripts/surface-parity-exceptions.json',
      entry: '"<key>": { "status": "deferred" | "by-design", "reason": "..." }',
      note: 'remove the entry as soon as parity is implemented; stale entries fail the gate',
    },
  },
  baselines: {
    title: 'Recorded deviations carry reasons',
    why:
      'An exception entry is a decision to deviate from a rule. It may be added, but only with a reason a future ' +
      'agent or reviewer can judge; otherwise the exception lists grow by habit and the rules stop meaning anything.',
    fix: 'Fix the underlying violation and drop the new entry, or give the entry a reason that would convince a reviewer.',
    avoid: 'Do not write a reason that restates the rule or says only that it is needed.',
    exceptions: null,
  },
};

// A reason is read later by someone who was not there. It has to name what was weighed.
const PLACEHOLDER =
  /^(todo|tbd|temp(orary)?|needed|required|necessary|legacy|wip|later|fix later|n\/?a|none|ok|see above|same)\b/i;
export function reasonProblem(reason) {
  if (typeof reason !== 'string' || !reason.trim()) return 'has no reason';
  const text = reason.trim();
  if (text.length < 40)
    return `has a reason too short to judge ("${text}"); say what you weighed and when the entry could go`;
  if (PLACEHOLDER.test(text)) return `has a placeholder reason ("${text.slice(0, 40)}")`;
  return null;
}

// Exception entries are either legacy strings, grandfathered when the gate was introduced, or objects that carry
// a reason. Returns the set of keys and reports objects whose reason does not hold.
export function exceptionKeys(list, field, report) {
  const keys = new Set();
  for (const entry of list ?? []) {
    if (typeof entry === 'string') {
      keys.add(entry);
      continue;
    }
    const key = entry?.[field];
    if (typeof key !== 'string') {
      report(`exception entry without "${field}": ${JSON.stringify(entry)}`);
      continue;
    }
    const problem = reasonProblem(entry.reason);
    if (problem) report(`exception ${key} ${problem}`);
    else keys.add(key);
  }
  return keys;
}

// Why the legacy (string) entries in each list exist. They predate per-entry reasons.
export const LEGACY_REASONS = {
  'scripts/layer-allowlist.json': 'Crossing edges that predate the layer guard.',
  jobNameExceptions: 'Paths moved in from the old source/ tree (#87); rename each when you next touch it.',
  unusedExports: 'Exports found unused when the rule was added; still to delete or wire.',
  'scripts/root-allowlist.json': 'Standard project files present when the root check was added.',
};

// Every recorded deviation, read through `read(relativePath) -> text | null` so the same reader works on the
// working tree and on a git revision. `present` lists the exception files that exist in that tree.
export function readDeviations(read) {
  const deviations = [];
  const present = new Set();
  const json = (file) => {
    const text = read(file);
    if (text == null) return null;
    present.add(file);
    try {
      return JSON.parse(text);
    } catch {
      // An older layer allowlist was a bare list of quoted edges; keep reading it.
      const edges = [...text.matchAll(/"([^"]+ -> [^"]+ \([^)]+\))"/g)].map((m) => m[1]);
      if (edges.length) return edges;
      throw new Error(`cannot parse ${file}`);
    }
  };
  const add = (rule, file, entry, field, legacyKey, extra = {}) => {
    const legacy = typeof entry === 'string';
    deviations.push({
      rule,
      file,
      key: legacy ? entry : entry?.[field],
      reason: legacy ? null : entry?.reason ?? null,
      legacy,
      legacyReason: legacy ? LEGACY_REASONS[legacyKey] : undefined,
      ...extra,
    });
  };

  const layer = json('scripts/layer-allowlist.json');
  for (const entry of layer ?? [])
    add('layer-direction', 'scripts/layer-allowlist.json', entry, 'edge', 'scripts/layer-allowlist.json');

  const rules = json('scripts/rule-baseline.json');
  for (const entry of rules?.wireEventOutsideProtocol ?? [])
    deviations.push({
      rule: 'one-projection',
      file: 'scripts/rule-baseline.json',
      key: `${entry.file} ${entry.type}`,
      reason: entry.reason ?? null,
      legacy: false,
    });
  for (const entry of rules?.jobNameExceptions ?? [])
    add('names-are-jobs', 'scripts/rule-baseline.json', entry, 'path', 'jobNameExceptions');
  for (const entry of rules?.unusedExports ?? [])
    add('unused-exports', 'scripts/rule-baseline.json', entry, 'export', 'unusedExports');
  for (const entry of rules?.duplicateBasenames ?? [])
    add('duplicate-basenames', 'scripts/rule-baseline.json', entry, 'file', 'duplicateBasenames');
  for (const entry of rules?.fixedSleeps ?? [])
    add('fixed-sleeps', 'scripts/rule-baseline.json', entry, 'file', 'fixedSleeps', { count: entry?.count });
  for (const entry of rules?.inferredAbsence ?? [])
    add('inferred-absence', 'scripts/rule-baseline.json', entry, 'file', 'inferredAbsence', { count: entry?.count });
  for (const entry of rules?.webShellEffects ?? [])
    add('web-shell-effects', 'scripts/rule-baseline.json', entry, 'file', 'webShellEffects', { count: entry?.count });
  for (const entry of rules?.webShellRequests ?? [])
    add('web-shell-requests', 'scripts/rule-baseline.json', entry, 'file', 'webShellRequests');
  for (const entry of rules?.engineCallbackWrites ?? [])
    add('engine-callback-writes', 'scripts/rule-baseline.json', entry, 'callback', 'engineCallbackWrites');

  const reach = json('scripts/reachability-allowlist.json');
  for (const [file, reason] of Object.entries(reach ?? {}))
    deviations.push({
      rule: 'reachability',
      file: 'scripts/reachability-allowlist.json',
      key: file,
      reason,
      legacy: false,
    });

  const budget = json('scripts/complexity-budget.json');
  for (const [file, info] of Object.entries(budget?.fileCeilings ?? {}))
    deviations.push({
      rule: 'file-size',
      file: 'scripts/complexity-budget.json',
      key: file,
      reason: info.reason ?? null,
      legacy: false,
      lines: info.lines,
    });
  for (const [file, info] of Object.entries(budget?.fileSizeExclusions ?? {}))
    deviations.push({
      rule: 'file-size',
      file: 'scripts/complexity-budget.json',
      key: file,
      reason: info?.reason ?? null,
      legacy: false,
      excluded: true,
    });
  for (const [folder, info] of Object.entries(budget?.folderCeilings ?? {}))
    deviations.push({
      rule: 'folder-fanout',
      file: 'scripts/complexity-budget.json',
      key: folder,
      reason: info.reason ?? null,
      legacy: false,
      files: info.files,
    });

  const root = json('scripts/root-allowlist.json');
  for (const entry of root ?? [])
    add('root-files', 'scripts/root-allowlist.json', entry, 'file', 'scripts/root-allowlist.json');

  const parity = json('scripts/surface-parity-exceptions.json');
  for (const section of ['appWiring', 'serverCommands', 'webEvents', 'settings']) {
    for (const [key, entry] of Object.entries(parity?.[section] ?? {}))
      deviations.push({
        rule: 'surface-parity',
        file: 'scripts/surface-parity-exceptions.json',
        key: `${section}.${key}`,
        reason: entry?.reason ?? null,
        legacy: false,
      });
  }

  return { deviations, present, budget };
}

export const readWorkingTree = (file) => {
  const full = path.join(repo, file);
  return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null;
};

// Print each failing rule once with its reasoning, then exit. `failures` maps a rule id to its violation lines.
export function reportAndExit(failures, passMessage) {
  const failing = [...failures].filter(([, lines]) => lines.length);
  if (!failing.length) {
    if (passMessage) console.log(passMessage);
    return;
  }
  const out = [];
  for (const [id, lines] of failing) {
    const rule = RULES[id];
    out.push(`FAIL ${rule.title} [${id}] (${lines.length})`);
    for (const line of [...new Set(lines)].sort()) out.push(`  ${line}`);
    out.push('', `  Why this rule exists: ${rule.why}`, `  Usual fix: ${rule.fix}`, `  Not a fix: ${rule.avoid}`);
    if (rule.exceptions) {
      const { file, entry, note } = rule.exceptions;
      out.push(
        `  If you judge the rule wrong here: record ${entry} in ${file}${note ? ` (${note})` : ''}.`,
        '    The reason is read by future agents and the reviewer: say what you weighed and when the entry could go.',
        `    Precedent: node scripts/gate-exceptions.mjs ${id}`,
      );
    } else
      out.push('  This rule has no exception list. If you think it is wrong here, stop and raise it with the user.');
    out.push(`  Policy: ${POLICY}`, '');
  }
  console.error(out.join('\n'));
  process.exit(1);
}

export function failureMap() {
  const map = new Map();
  const add = (rule) => (line) => {
    if (!map.has(rule)) map.set(rule, []);
    map.get(rule).push(line);
  };
  return { map, add };
}
