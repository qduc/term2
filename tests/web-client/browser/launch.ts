import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWorld, removeWorld, writeWorldSettings, type World } from '../../helpers/loopback-chat-world.js';

/**
 * Launches what a user gets from `term2-web` (the built gateway plus the built web UI, started by
 * `dist/web.js`) in an isolated world, against a loopback model double. Nothing here reaches a real
 * provider, and every path the product writes is under one per-launch temp directory.
 */

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
// A staged distribution can pair a historical browser build with a different gateway build.
const webLauncher = process.env.TERM2_WEB_FLOW_LAUNCHER ?? path.join(repoRoot, 'dist', 'web.js');
const READY_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 10_000;

/**
 * One model response: assistant text, one tool call, or an HTTP error from the provider. A step with
 * `hold` streams its first chunk (the text, or nothing for a call) and then waits until the flow calls
 * `release(hold)` before it finishes, so a flow can act while a turn is visibly running. A text step can
 * send `afterHoldText` on release. With `holdBefore`, it sends nothing until the flow calls `release(holdBefore)`.
 * The previous state (e.g. a settled tool call) then stays on screen instead of sharing a render with the first chunk.
 */
/** Token counts a step reports in its final chunk, as an OpenAI-compatible provider does. */
export type StepUsage = { readonly input: number; readonly output: number };
export type ModelStep =
  | {
      readonly text: string;
      readonly reasoning?: string;
      readonly hold?: string;
      readonly afterHoldText?: string;
      readonly holdBefore?: string;
      readonly usage?: StepUsage;
    }
  | {
      readonly call: { readonly tool: string; readonly args: Record<string, unknown> };
      /** Further calls in the same response, after `call`, so a turn can run them together. */
      readonly calls?: readonly { readonly tool: string; readonly args: Record<string, unknown> }[];
      readonly reasoning?: string;
      readonly hold?: string;
      readonly usage?: StepUsage;
    }
  | { readonly error: { readonly status: number; readonly message: string } };

type WireMessage = { role: string; content?: unknown };
export type ModelRequest = {
  readonly model?: string;
  readonly messages: WireMessage[];
  readonly tools?: { function: { name: string } }[];
};

export type ModelDouble = {
  readonly baseUrl: string;
  /** Changes the upstream catalog, or makes its endpoint temporarily unavailable. */
  readonly setCatalog: (ids: readonly string[] | null, hold?: string) => void;
  readonly catalogFailures: () => number;
  /** Requests whose latest user message is `prompt`, in arrival order. */
  readonly turn: (prompt: string) => ModelRequest[];
  /** Requests that matched no script; a flow asserts this stays empty. */
  readonly unscripted: () => ModelRequest[];
  /** Resolves once the step named `hold` has sent its first chunk and is waiting. */
  readonly held: (hold: string) => Promise<void>;
  /** Lets the step named `hold` finish. */
  readonly release: (hold: string) => void;
  readonly close: () => Promise<void>;
};

const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
    ? content.map((part) => (typeof part === 'string' ? part : (part as { text?: string }).text ?? '')).join('')
    : '';

/** A steered message reaches the model behind an instruction block the runtime adds; scripts key on the user's words. */
const STEERING_PREFIX = /^\[Steering message:[^\]]*\]\s*/;
const BACKGROUND_UPDATE_PREFIX =
  /^(?:Background task update \(task data, not a human instruction or new permission\):|Background subagent run finished \()/;

function latestUserPrompt(request: ModelRequest): { prompt: string; toolResults: number } {
  // A host notice (for example the Freehand status line) rides after the person's message; it is not the prompt.
  const lastUser = request.messages.reduce(
    (found, message, index) =>
      message.role === 'user' && !textOf(message.content).trim().startsWith('[Mode Notice]') ? index : found,
    -1,
  );
  const raw = textOf(request.messages[lastUser]?.content).trim().replace(STEERING_PREFIX, '');
  return {
    prompt: BACKGROUND_UPDATE_PREFIX.test(raw) ? 'background-wakeup' : raw,
    toolResults: request.messages.slice(lastUser).filter((message) => message.role === 'tool').length,
  };
}

/**
 * An OpenAI-compatible model double. A request whose latest user message is a key of `scripts` gets that
 * script's next step: one step per tool result already returned after that message, plus one per error step
 * already served for that prompt (so a retry gets the step after the error). Keying on the prompt,
 * not on arrival order, keeps a request the product makes on its own from consuming a scripted step.
 */
export async function startModelDouble(scripts: Record<string, readonly ModelStep[]>): Promise<ModelDouble> {
  let catalog: readonly string[] | null = ['mock-alpha', 'mock-beta'];
  let catalogHold: string | undefined;
  let catalogFailures = 0;
  const scripted: { prompt: string; request: ModelRequest }[] = [];
  const unscripted: ModelRequest[] = [];
  const errorsServed = new Map<string, number>();
  const gates = new Map<
    string,
    { reached: () => void; reachedP: Promise<void>; open: () => void; openP: Promise<void> }
  >();
  const gate = (name: string) => {
    let entry = gates.get(name);
    if (!entry) {
      let reached!: () => void;
      let open!: () => void;
      const reachedP = new Promise<void>((resolve) => (reached = resolve));
      const openP = new Promise<void>((resolve) => (open = resolve));
      entry = { reached, reachedP, open, openP };
      gates.set(name, entry);
    }
    return entry;
  };
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      const ids = catalog;
      const reply = () => {
        if (!ids) catalogFailures++;
        res.writeHead(ids ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify(ids ? { object: 'list', data: ids.map((id) => ({ id })) } : {}));
      };
      if (catalogHold) {
        const hold = gate(catalogHold);
        catalogHold = undefined;
        hold.reached();
        void hold.openP.then(reply);
      } else reply();
      return;
    }
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const request = JSON.parse(body) as ModelRequest;
      const { prompt, toolResults } = latestUserPrompt(request);
      // A retried request repeats the same prompt and tool results; each error already served moves the
      // script on, so `[error, text]` scripts a failure followed by a successful retry.
      const step = scripts[prompt]?.[toolResults + (errorsServed.get(prompt) ?? 0)];
      if (!step) {
        unscripted.push(request);
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `model double: no scripted step for "${prompt}"` } }));
        return;
      }
      scripted.push({ prompt, request });
      if ('error' in step) {
        errorsServed.set(prompt, (errorsServed.get(prompt) ?? 0) + 1);
        res.writeHead(step.error.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: step.error.message, type: 'invalid_request_error' } }));
        return;
      }
      const id = `chatcmpl-${scripted.length}`;
      const delta =
        'call' in step
          ? {
              tool_calls: [step.call, ...(step.calls ?? [])].map((call, index) => ({
                index,
                id: index === 0 ? `call_${scripted.length}` : `call_${scripted.length}_${index}`,
                type: 'function' as const,
                function: { name: call.tool, arguments: JSON.stringify(call.args) },
              })),
            }
          : { role: 'assistant', content: step.text };
      const finish = [
        `data: ${JSON.stringify({
          id,
          choices: [{ delta: {}, finish_reason: 'call' in step ? 'tool_calls' : 'stop' }],
          ...(step.usage
            ? {
                usage: {
                  prompt_tokens: step.usage.input,
                  completion_tokens: step.usage.output,
                  total_tokens: step.usage.input + step.usage.output,
                },
              }
            : {}),
        })}`,
        'data: [DONE]',
        '',
      ].join('\n\n');
      const reasoningChunk =
        step.reasoning !== undefined
          ? `data: ${JSON.stringify({
              id,
              choices: [{ delta: { role: 'assistant', reasoning_content: step.reasoning } }],
            })}\n\n`
          : '';
      const send = (): void => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (!step.hold) {
          res.end(`${reasoningChunk}data: ${JSON.stringify({ id, choices: [{ delta }] })}\n\n${finish}`);
          return;
        }
        // A held text step streams its reasoning + text now; a held call streams any reasoning now and sends
        // its call only when released, so the turn is visibly thinking or waiting on the model.
        const held = gate(step.hold);
        if (reasoningChunk) res.write(reasoningChunk);
        if (!('call' in step)) res.write(`data: ${JSON.stringify({ id, choices: [{ delta }] })}\n\n`);
        else if (!reasoningChunk) res.flushHeaders();
        held.reached();
        void held.openP.then(() => {
          if ('call' in step) res.write(`data: ${JSON.stringify({ id, choices: [{ delta }] })}\n\n`);
          else if (step.afterHoldText) {
            const tail = { id, choices: [{ delta: { content: step.afterHoldText } }] };
            res.write(`data: ${JSON.stringify(tail)}\n\n`);
          }
          res.end(finish);
        });
      };
      if ('text' in step && step.holdBefore) {
        const before = gate(step.holdBefore);
        before.reached();
        void before.openP.then(send);
      } else send();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/v1`,
    setCatalog: (ids, hold) => {
      catalog = ids;
      catalogHold = hold;
    },
    catalogFailures: () => catalogFailures,
    turn: (prompt) => scripted.filter((entry) => entry.prompt === prompt).map((entry) => entry.request),
    unscripted: () => [...unscripted],
    held: (name) => gate(name).reachedP,
    release: (name) => gate(name).open(),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export type WebApp = {
  /** `http://127.0.0.1:<port>` of the web UI. */
  readonly origin: string;
  /** Name of the folder a flow picks as its workspace; it sits directly under the launch's isolated HOME. */
  readonly workspaceName: string;
  readonly model: ModelDouble;
  /** Everything the gateway and the web server printed, for a failure message. */
  readonly output: () => string;
  /** Stops the gateway, the web server and the model double, then removes the temp directory. */
  readonly close: () => Promise<void>;
};

/** Whether any process is left in the process group led by `group`. */
function groupAlive(group: number): boolean {
  try {
    process.kill(-group, 0);
    return true;
  } catch {
    return false;
  }
}

/** Resolves once `predicate` holds; the timer only bounds the wait, the condition ends it. */
function waitFor(predicate: () => boolean, timeoutMs: number, describe: () => string): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = setInterval(() => {
      try {
        if (predicate()) {
          clearInterval(poll);
          resolve();
        } else if (Date.now() - started > timeoutMs) {
          clearInterval(poll);
          reject(new Error(describe()));
        }
      } catch (error) {
        clearInterval(poll);
        reject(error);
      }
    }, 25);
  });
}

export async function launchWebApp(options: {
  /** Run the isolated local Assistant desk rather than the ordinary folder picker. */
  readonly assistant?: boolean;
  /** Connect's cross-repo flow enrolls this isolated HOME before launching the packaged --server. */
  readonly enroll?: (env: NodeJS.ProcessEnv) => Promise<void>;
  readonly scripts: Record<string, readonly ModelStep[]>;
  /** Files to create in the workspace before the gateway starts, by relative path. */
  readonly files?: Record<string, string | Buffer>;
  /** More folders to create beside the workspace, under the launch's HOME, for flows that switch folders. */
  readonly folders?: readonly string[];
  /** Seeds the isolated world after its default settings are written and before the gateway starts. */
  readonly prepareWorld?: (world: World) => void;
}): Promise<WebApp> {
  if (
    !fs.existsSync(webLauncher) ||
    !fs.existsSync(path.join(path.dirname(webLauncher), 'web-client', '.next', 'BUILD_ID'))
  ) {
    throw new Error('The built web UI is missing. Run `pnpm build && node scripts/build-web.mjs` first.');
  }
  const model = await startModelDouble(options.scripts);
  const world: World = createWorld('t2web');
  // The folder picker starts at HOME and the gateway admits folders under it, so the workspace is a
  // folder there. `world.workspace` is only the directory the launcher starts in.
  const workspaceName = 'flow-workspace';
  const workspace = path.join(world.home, workspaceName);
  fs.mkdirSync(workspace);
  for (const folder of options.folders ?? []) fs.mkdirSync(path.join(world.home, folder));
  for (const [name, content] of Object.entries(options.files ?? {})) {
    const full = path.join(workspace, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  // Product defaults, apart from the provider and `retryAttempts: 0` that the helper writes.
  writeWorldSettings(world, model.baseUrl);
  options.prepareWorld?.(world);

  // Its own process group, so teardown can account for every descendant (gateway, Next server).
  if (options.enroll) {
    try {
      await options.enroll(world.env);
    } catch (error) {
      await model.close();
      removeWorld(world);
      throw error;
    }
  }
  const cli = path.join(path.dirname(webLauncher), 'cli.js');
  const launcher = options.assistant
    ? [cli, 'assistant', '--web', '--port', '0']
    : options.enroll
    ? [cli, '--remote']
    : process.env.TERM2_WEB_FLOW_LAUNCHER
    ? [webLauncher]
    : [cli, '--web'];
  const child = spawn(process.execPath, launcher, {
    cwd: world.workspace,
    env: { ...world.env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  let exit: string | undefined;
  const closed = new Promise<void>((resolve) =>
    child.once('close', (code, signal) => {
      exit = `code=${code} signal=${signal}`;
      resolve();
    }),
  );
  const group = child.pid!;

  const close = async (): Promise<void> => {
    if (process.platform === 'win32') {
      try {
        if (exit === undefined) {
          spawnSync('taskkill.exe', ['/pid', String(group), '/t', '/f'], { stdio: 'ignore' });
        }
        await waitFor(
          () => exit !== undefined,
          STOP_TIMEOUT_MS,
          () => `term2-web process tree ${group} is still alive after teardown`,
        );
      } finally {
        await model.close();
        removeWorld(world);
      }
      return;
    }
    // dist/web.js stops its children on SIGTERM; the group kill covers anything that outlives it.
    if (exit === undefined) child.kill('SIGTERM');
    const forced = setTimeout(() => {
      try {
        process.kill(-group, 'SIGKILL');
      } catch {
        // The group is already gone.
      }
    }, STOP_TIMEOUT_MS);
    await closed;
    clearTimeout(forced);
    try {
      process.kill(-group, 'SIGKILL');
    } catch {
      // No process is left in the group, which is the expected case.
    }
    try {
      await waitFor(
        () => !groupAlive(group),
        STOP_TIMEOUT_MS,
        () => `term2-web process group ${group} is still alive after teardown`,
      );
    } finally {
      await model.close();
      removeWorld(world);
    }
  };

  try {
    let origin: string | undefined;
    await waitFor(
      () => {
        if (exit !== undefined) throw new Error(`term2-web exited before it was ready (${exit})\n${output}`);
        origin = output.match(/Local:\s+(http:\/\/127\.0\.0\.1:\d+)/)?.[1];
        return origin !== undefined && /Ready in/.test(output);
      },
      READY_TIMEOUT_MS,
      () => `term2-web did not become ready within ${READY_TIMEOUT_MS} ms\n${output}`,
    );
    // The page's first request needs the signed gateway route, not only the Next listener.
    const probe = await fetch(`${origin}/api/agent/workspaces`, { signal: AbortSignal.timeout(READY_TIMEOUT_MS) });
    if (!probe.ok) throw new Error(`Gateway route answered ${probe.status}: ${await probe.text()}\n${output}`);
    return { origin: origin!, workspaceName, model, output: () => output, close };
  } catch (error) {
    await close();
    throw error;
  }
}
