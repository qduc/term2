import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createShellToolDefinition } from '../../../../src/tools/system/shell.js';
import { presentBareShell } from '../../../../src/tools/system/bare-shell.js';
import { createRunCodeToolDefinition } from '../../../../src/delegation/run-code/run-code-tool.js';
import { buildAgentTools, type AgentFactoryDeps } from '../../../../src/app/lib/agent-factory.js';
import { createEditorImpl } from '../../../../src/tools/editor-impl.js';
import { createMockSettingsService } from '../../../helpers/settings-service.mock.js';
import { ExecutionContext } from '../../../../src/tools/execution-context.js';
import { createDirectShellTools } from '../../../../src/app/shell-tools.js';
import { createSourceToolRegistry, executeSourceChild } from '../../../../src/app/source-tools.js';
import { DirectBackgroundTasks } from '../../../../src/session/background/background.js';
import { directShellTasks } from '../../../../src/session/background/shell-tasks.js';
import type { ConversationDeps } from '../../../../src/session/types.js';
import type { InteractionDecision, ToolContext, ToolInteractionRequest } from '../../../../src/tools/index.js';
import { ToolApprovalPolicyRegistry } from '../../../../src/session/approval/tool-approval-policy-registry.js';
import { SessionAccessState } from '../../../../src/session/session/session-access-state.js';
import type { ShellSandboxRunner } from '../../../../src/tools/shell/sandbox/sandbox-policy.js';

const logger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  security() {},
  setCorrelationId() {},
  getCorrelationId: () => undefined,
  clearCorrelationId() {},
};
const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

async function harness(
  options: {
    sandboxRunner?: ShellSandboxRunner;
    approve?: (request: ToolInteractionRequest) => string | undefined;
    owner?: boolean;
    bare?: boolean;
    restrictEscape?: boolean;
    escapeApproval?: boolean;
  } = {},
) {
  const cwd = await mkdtemp(join(tmpdir(), 'term2-script-shell-'));
  cleanups.push(() => rm(cwd, { recursive: true, force: true }));
  const settings = createMockSettingsService({
    'sandbox.enabled': Boolean(options.sandboxRunner),
    'sandbox.readPolicy': 'strict',
    'shell.autoApproveMode': 'off',
    'shell.timeout': 5000,
    'shell.backgroundTimeout': 5000,
  });
  const executionContext = ExecutionContext.pin(cwd);
  const approvalPolicyRegistry = new ToolApprovalPolicyRegistry();
  const tasks = new DirectBackgroundTasks({
    sessionId: 'script-shell-session',
    sink: { accept() {}, publish() {}, failed() {} },
  });
  const shellTools = createDirectShellTools();
  const seen: ToolInteractionRequest[] = [];
  let pending: ((decision: InteractionDecision) => void) | undefined;
  const decide = (answer: string) => {
    const resolve = pending;
    pending = undefined;
    resolve?.(
      answer === 'n' || answer === 'reject'
        ? { kind: 'deny' }
        : { kind: 'allow', ...(answer === 'unsandboxed-once' ? { grant: answer } : {}) },
    );
  };
  const access = new SessionAccessState(settings);
  cleanups.push(async () => {
    await tasks.close();
    shellTools.dispose();
    access.dispose();
  });
  let correlationId: string | undefined;
  const harnessLogger = {
    ...logger,
    setCorrelationId(id: string) {
      correlationId = id;
    },
    getCorrelationId: () => correlationId,
    clearCorrelationId() {
      correlationId = undefined;
    },
  };
  const shell = createShellToolDefinition({
    settingsService: settings,
    loggingService: harnessLogger,
    executionContext,
    sessionAccess: access,
    backgroundShellRegistry: shellTools.registry,
    postExecuteDeniedRead: true,
    shellSandboxRunner: options.sandboxRunner,
    allowUnsandboxed: !options.restrictEscape,
  });
  const code = createRunCodeToolDefinition({
    loggingService: logger,
    approvalPolicyRegistry,
    executionContext,
    sessionAccess: access,
  });
  const deps: AgentFactoryDeps = {
    settings,
    logger,
    executionContext,
    approvalPolicyRegistry,
    sessionAccess: access,
    withToolInvocation: shellTools.withInvocation,
    executeScriptedTool: executeSourceChild,
    editor: createEditorImpl({ settingsService: settings, loggingService: logger, executionContext }),
    providerId: 'openai',
    serviceTierOverrideForNextRequest: null,
    createMentor: async () => '',
    runSubagent: async () => ({ finalText: '' }),
    runSubagentAsync: async () => ({ runId: 'unused', status: 'running' }),
    getSubagentResult: async () => ({}),
    sendSubagentMessage: () => ({}),
    cancelSubagentRun: () => ({}),
    checkToolInterceptors: async () => null,
  };
  const tools = buildAgentTools({
    toolDefinitions: [options.bare ? presentBareShell(shell) : shell, code],
    resolvedModel: 'gpt-4o',
    shouldUseNativePatchTool: false,
    deps,
  });
  const registry = createSourceToolRegistry(tools, {
    withWorkspace: (operation) => operation(),
    policies: approvalPolicyRegistry,
    settings,
    sessionAccess: access,
    sessionId: 'script-shell-session',
    withAnswer: (_answer, operation) => operation(),
    ...(options.escapeApproval ? { shellEscapeCwd: () => executionContext.getCwd() } : {}),
  });
  cleanups.push(() => registry.dispose());
  const context = (signal: AbortSignal): ToolContext => {
    const parent: Parameters<NonNullable<ConversationDeps['shellTasks']>>[0] = {
      turnId: 'test-turn' as Parameters<NonNullable<ConversationDeps['shellTasks']>>[0]['turnId'],
      parentExecutionId: 'test-execution' as Parameters<
        NonNullable<ConversationDeps['shellTasks']>
      >[0]['parentExecutionId'],
      signal,
    };
    return {
      app: {
        workspace: { root: cwd, access: 'read_write', target: 'local' },
        settings: { get: () => undefined, watch: () => () => {} },
        shellTasks: directShellTasks(tasks, parent),
      },
      signal,
      runNested: async () => {
        throw new Error('Unexpected nested run');
      },
      progress() {},
      executeChild: async (_descriptor, operation) => operation(),
      ...(options.owner === false
        ? {}
        : {
            interact: (request: ToolInteractionRequest) =>
              new Promise<InteractionDecision>((resolve) => {
                seen.push(request);
                const finish = (decision: InteractionDecision) => {
                  signal.removeEventListener('abort', abort);
                  pending = undefined;
                  resolve(decision);
                };
                const abort = () => finish({ kind: 'deny' });
                pending = finish;
                signal.addEventListener('abort', abort, { once: true });
                const answer = options.approve?.(request);
                if (answer) decide(answer);
                else if (signal.aborted) abort();
              }),
          }),
    };
  };
  const run = async (script: string, signal = new AbortController().signal, timeout = 3000, inputs?: unknown) => {
    const tool = registry.get('run_code')!;
    try {
      return (
        await tool.execute(
          tool.parse({
            code: script,
            description: 'shell integration',
            timeout_ms: timeout,
            ...(inputs === undefined ? {} : { inputs }),
          }),
          context(signal),
        )
      ).output;
    } catch (error) {
      if (signal.aborted) return String(error);
      throw error;
    } finally {
      tasks.releaseParent('test-turn');
    }
  };
  return {
    cwd,
    tools,
    registry,
    context,
    run,
    seen,
    decide,
    isPending: () => Boolean(pending),
    tasks,
    settings,
    getCorrelationId: () => correlationId,
  };
}

async function waitUntil(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await delay(10);
  }
  throw new Error('Expected shell lifecycle event did not occur');
}

function sandboxFixture() {
  const configs: unknown[] = [];
  const runner: ShellSandboxRunner = {
    availability: async () => ({ type: 'available' }),
    wrap: async (command, { config }) => {
      configs.push(config);
      const allowed = config?.filesystem.allowRead?.includes('/outside-script-shell');
      return {
        command: allowed ? command : "printf 'cat: /outside-script-shell/data.txt: Permission denied\\n' >&2; exit 1",
      };
    },
    annotateFailure: (_command, stderr) => stderr,
  };
  return { runner, configs };
}

describe('shell inside run_code through the wrapped tool graph', () => {
  it('requires a one-time escape grant in a restricted session and never silently downgrades', async () => {
    const fixture = sandboxFixture();
    const denied = await harness({ sandboxRunner: fixture.runner, restrictEscape: true, approve: () => 'y' });
    const command = 'printf denied > denied.txt';
    const script = `return await tools.shell(${JSON.stringify({ command, sandbox: 'unsandboxed' })});`;
    expect(await denied.run(script)).toContain('Command not executed');
    expect(existsSync(join(denied.cwd, 'denied.txt'))).toBe(false);

    const approved = await harness({
      sandboxRunner: fixture.runner,
      restrictEscape: true,
      escapeApproval: true,
      approve: () => 'unsandboxed-once',
    });
    const direct = approved.registry.get('shell')!;
    const input = direct.parse({ command, sandbox: 'unsandboxed' });
    const context = approved.context(new AbortController().signal);
    const approval = await direct.approval!(input, context);
    expect(approval).toMatchObject({ kind: 'ask', grants: ['unsandboxed-once'] });
    expect((await direct.execute(input, context)).output).toContain('explicit outside-sandbox grant');
    expect(existsSync(join(approved.cwd, 'denied.txt'))).toBe(false);
    expect(await direct.approval!(input, context)).toMatchObject({ kind: 'ask', grants: ['unsandboxed-once'] });
    const defaultInput = direct.parse({ command, sandbox: 'default' });
    const defaultControl = denied.registry.get('shell')!;
    expect(await direct.approval!(defaultInput, context)).toEqual(
      await defaultControl.approval!(
        defaultControl.parse({ command, sandbox: 'default' }),
        denied.context(new AbortController().signal),
      ),
    );
    expect((await direct.execute(input, { ...context, approvalGrant: 'unsandboxed-once' })).output).toContain('exit 0');
    expect(await readFile(join(approved.cwd, 'denied.txt'), 'utf8')).toBe('denied');

    const rejected = await harness({
      sandboxRunner: fixture.runner,
      restrictEscape: true,
      escapeApproval: true,
      approve: () => 'reject',
    });
    await rejected.run(script);
    expect(existsSync(join(rejected.cwd, 'denied.txt'))).toBe(false);
  });

  it('does not transfer a foreground grant to a background job or reuse a spent background grant', async () => {
    const h = await harness({ sandboxRunner: sandboxFixture().runner, restrictEscape: true, escapeApproval: true });
    const shell = h.registry.get('shell')!;
    const context = h.context(new AbortController().signal);
    const marker = join(h.cwd, 'one-shot');
    const input = shell.parse({ command: `printf once >> ${quote(marker)}`, sandbox: 'unsandboxed' });
    const approved = { ...context, approvalGrant: 'unsandboxed-once' };
    expect(await shell.approval!(input, context)).toMatchObject({ grants: ['unsandboxed-once'] });
    Object.assign(input as object, { background: true });
    expect((await shell.execute(input, approved)).isError).toBe(true);
    expect(h.tasks.list()).toHaveLength(0);
    expect(await shell.approval!(input, context)).toMatchObject({ grants: ['unsandboxed-once'] });
    await shell.execute(input, approved);
    expect((await shell.execute(input, approved)).isError).toBe(true);
    expect(h.tasks.list()).toHaveLength(1);
    h.tasks.releaseParent('test-turn');
    await waitUntil(() => existsSync(marker) && h.tasks.list()[0]?.status === 'completed');
    expect(await readFile(marker, 'utf8')).toBe('once');
  });

  it.each([false, true])('binds scripted escape to one command before launch (background=%s)', async (background) => {
    const h = await harness({ sandboxRunner: sandboxFixture().runner, restrictEscape: true, escapeApproval: true });
    const marker = join(h.cwd, 'approved.txt');
    const command = `printf granted >> ${quote(marker)}`;
    const script = `return await tools.shell(${JSON.stringify({ command, sandbox: 'unsandboxed', background })});`;
    const first = h.run(script);
    await waitUntil(h.isPending);
    expect(h.seen[0]).toMatchObject({
      toolName: 'shell',
      grants: ['unsandboxed-once'],
      input: { command, background },
    });
    expect(existsSync(marker)).toBe(false);
    expect(h.tasks.list()).toHaveLength(0);
    h.decide('unsandboxed-once');
    await first;
    await waitUntil(() => existsSync(marker));
    const count = h.tasks.list().length;
    for (const answer of ['y', 'reject']) {
      const next = h.run(script);
      await waitUntil(h.isPending);
      h.decide(answer);
      await next;
      expect(h.tasks.list()).toHaveLength(count);
    }
    expect(await readFile(marker, 'utf8')).toBe('granted');
  });

  it('reports missing sandbox dependencies and refuses to execute the command', async () => {
    let wrapped = false;
    const f = await harness({
      approve: () => 'y',
      sandboxRunner: {
        availability: async () => ({ type: 'missing_dependency', reason: 'socat not installed' }),
        wrap: async (command) => {
          wrapped = true;
          return { command };
        },
        annotateFailure: (_command, stderr) => stderr,
      },
    });
    const target = join(f.cwd, 'must-not-exist.txt');
    const command = `printf unexpected > ${quote(target)}`;
    const result = await f.run(`return await tools.shell({ command: ${JSON.stringify(command)} });`);
    expect(result).toContain('Shell sandbox unavailable (missing_dependency): socat not installed');
    expect(result).toContain('The command was not run. Resolve the sandbox issue before retrying');
    expect(result).toContain('If policy and interactive approval allow it');
    expect(result).not.toContain('Sandbox blocked this command');
    expect(result).toContain('sandbox="unsandboxed"');
    expect(wrapped).toBe(false);
    expect(existsSync(target)).toBe(false);
  });

  it('keeps nested JSON and prototype-like input keys as data in the script realm', async () => {
    const f = await harness();
    const inputs = JSON.parse('{"nested":[{"name":"Bob","values":[null,true,3]}],"__proto__":{"polluted":"data"}}');
    const result = await f.run(
      'return [inputs.nested[0].name, inputs.nested[0].values[0] === null, inputs.nested[0].values[1], inputs.nested[0].values[2], Object.hasOwn(inputs, "__proto__"), inputs.__proto__.polluted, Object.getPrototypeOf(inputs).polluted === undefined].join("|");',
      undefined,
      3000,
      inputs,
    );
    expect(result).toContain('Bob|true|true|3|true|data|true');
    expect(f.seen).toEqual([]);
  });

  it('keeps canonical validation and normalization when bare advertises fewer shell options', async () => {
    const graph = await harness({ bare: true });
    const shell = graph.registry.get('shell')!;
    const context = graph.context(new AbortController().signal);
    for (const [index, extra] of [
      { background: null, monitor: null, check_in: null },
      { background: 'false' },
    ].entries()) {
      const file = `normalized-${index}.txt`;
      const output = await shell.execute(shell.parse({ command: `printf canonical > ${file}`, ...extra }), context);
      expect(output.output).toContain('exit 0');
      expect(await readFile(join(graph.cwd, file), 'utf8')).toBe('canonical');
      expect(graph.tasks.list().filter((task) => task.mode === 'background')).toEqual([]);
    }
    for (const extra of [{ background: 'garbage' }, { monitor: { pattern: 5 } }]) {
      const params = { command: 'printf invalid > must-not-exist.txt', ...extra };
      const input = shell.parse(params);
      expect((await shell.approval(input, context)).kind).toBe('none');
      expect((await shell.execute(input, context)).output).toContain('Tool input did not match schema for shell');
      expect(existsSync(join(graph.cwd, 'must-not-exist.txt'))).toBe(false);
    }
  });

  it('preserves bare failure evidence and nested approval denial with a projected shell schema', async () => {
    const graph = await harness({ bare: true, approve: () => 'approve' });
    graph.settings.set('shell.autoApproveMode', 'always');
    const failed = await graph.run(
      'return await tools.shell({command:"printf failure-evidence; exit 7", description:"Run a failing check"});',
    );
    expect(failed).toContain('exit 7');
    expect(failed).toContain('failure-evidence');
    const deniedGraph = await harness({ bare: true, approve: () => 'reject' });
    const denied = await deniedGraph.run(
      'return await tools.shell({command:"printf denied > denied.txt", sandbox:"unsandboxed", description:"Requires approval"});',
    );
    expect(denied).toContain('not approved');
    expect(existsSync(join(deniedGraph.cwd, 'denied.txt'))).toBe(false);
  });

  it('keeps direct shell and executes a scripted shell only after approval', async () => {
    let executedBeforeApproval = false;
    const h = await harness({
      approve: (snapshot) => {
        executedBeforeApproval = existsSync(join(h.cwd, 'approved.txt'));
        expect(snapshot.input).toMatchObject({ sandbox: 'unsandboxed' });
        return 'y';
      },
    });
    expect(h.tools.map((t) => t.name)).toEqual(['shell', 'run_code']);
    const command = `printf approved > ${quote(join(h.cwd, 'approved.txt'))}`;
    const result = await h.run(`return await tools.shell(${JSON.stringify({ command, sandbox: 'unsandboxed' })});`);
    expect(result).toContain('exit 0');
    expect(executedBeforeApproval).toBe(false);
    expect(await readFile(join(h.cwd, 'approved.txt'), 'utf8')).toBe('approved');
    expect(h.seen).toHaveLength(1);
  });

  it('refuses rejected and ownerless approvals without spawning the command', async () => {
    for (const owner of [true, false]) {
      const h = await harness({ owner, approve: () => 'n' });
      const command = `printf forbidden > ${quote(join(h.cwd, 'forbidden.txt'))}`;
      const result = await h.run(
        `try { await tools.shell(${JSON.stringify({
          command,
          sandbox: 'unsandboxed',
        })}); } catch (e) { return e.message; }`,
      );
      expect(result).toMatch(/not approved|requires approval|interaction capability is unavailable/);
      expect(existsSync(join(h.cwd, 'forbidden.txt'))).toBe(false);
    }
  });

  it.each(['allow-once', 'unsandboxed-once', 'n'])(
    'routes sandbox denied-read decision %s without using the root gate',
    async (answer) => {
      const fixture = sandboxFixture();
      const h = await harness({ sandboxRunner: fixture.runner, approve: () => answer });
      const result = await h.run('return await tools.shell({command:"printf recovered"});');
      expect(h.seen).toHaveLength(1);
      expect(h.seen[0]!.presentation?.deniedRead).toMatchObject({ deniedPath: '/outside-script-shell/data.txt' });
      // A refusal names the command in the report, so the word in the command is
      // present. What must stay absent is the command's own output.
      if (answer === 'n') {
        expect(result).toContain('blocked: read of /outside-script-shell/data.txt');
        expect(result).not.toContain('exit 0');
      } else expect(result).toContain('recovered');
      expect(fixture.configs).toHaveLength(answer === 'allow-once' ? 2 : 1);
    },
  );

  it('pauses the work clock while awaiting approval and asks again for the next call', async () => {
    const h = await harness();
    const result = h.run(
      'const args = {command:"printf approved", sandbox:"unsandboxed"}; return [await tools.shell(args), await tools.shell(args)];',
      undefined,
      250,
    );
    await waitUntil(() => h.seen.length === 1);
    await delay(350);
    h.decide('y');
    await waitUntil(() => h.seen.length === 2);
    h.decide('y');
    expect(await result).toContain('approved');
    expect(h.seen[0]!.sourceCallId).not.toBe(h.seen[1]!.sourceCallId);
  });

  it('cancels a pending approval without executing it', async () => {
    const h = await harness();
    const controller = new AbortController();
    const command = `printf forbidden > ${quote(join(h.cwd, 'forbidden.txt'))}`;
    const result = h.run(
      `return await tools.shell(${JSON.stringify({ command, sandbox: 'unsandboxed' })});`,
      controller.signal,
    );
    await waitUntil(() => h.isPending());
    controller.abort();
    await result;
    expect(h.isPending()).toBe(false);
    expect(existsSync(join(h.cwd, 'forbidden.txt'))).toBe(false);
  });

  it.each(['abort', 'deadline'])('terminates a real foreground process on %s', async (reason) => {
    const h = await harness({ approve: () => 'y' });
    const controller = new AbortController();
    const started = join(h.cwd, 'started');
    const done = join(h.cwd, 'done');
    const command = `printf started > ${quote(started)}; sleep 1; printf done > ${quote(done)}`;
    const result = h.run(
      `return await tools.shell(${JSON.stringify({ command, sandbox: 'unsandboxed' })});`,
      controller.signal,
      reason === 'deadline' ? 350 : 3000,
    );
    await waitUntil(() => existsSync(started));
    if (reason === 'abort') controller.abort();
    await result;
    await delay(1100);
    expect(existsSync(done)).toBe(false);
  });

  it('detaches invocation cancellation when a real foreground command is adopted', async () => {
    const h = await harness({ approve: () => 'y' });
    const controller = new AbortController();
    const started = join(h.cwd, 'adopt-started');
    const done = join(h.cwd, 'adopt-done');
    const command = `${process.execPath} -e "require('fs').writeFileSync('${started}','yes'); setTimeout(()=>require('fs').writeFileSync('${done}','yes'),700)"`;
    const running = h.run(
      `return await tools.shell(${JSON.stringify({ command, sandbox: 'unsandboxed' })});`,
      controller.signal,
      3000,
    );
    await waitUntil(() => existsSync(started));
    const task = h.tasks.list().find((task) => task.kind === 'shell' && task.mode === 'foreground');
    expect(task).toBeDefined();
    expect(h.tasks.moveToBackground(task!.taskId).ok).toBe(true);
    expect(String(await running)).toContain(task!.taskId);
    controller.abort();
    await waitUntil(() => existsSync(done));
    await waitUntil(() => h.tasks.get(task!.taskId)?.status === 'completed');
  });

  it('keeps a launched background job alive after script completion and parent abort', async () => {
    const h = await harness({ approve: () => 'y' });
    const controller = new AbortController();
    const done = join(h.cwd, 'background-done');
    const command = `sleep 0.2; printf completed > ${quote(done)}`;
    const result = await h.run(
      `return await tools.shell(${JSON.stringify({ command, sandbox: 'unsandboxed', background: true })});`,
      controller.signal,
    );
    expect(result).toContain('jobId');
    controller.abort();
    await waitUntil(() => existsSync(done));
    expect(await readFile(done, 'utf8')).toBe('completed');
    await waitUntil(() =>
      h.tasks
        .list()
        .filter((task) => task.mode === 'background')
        .every((task) => task.status !== 'running'),
    );
    expect(h.tasks.list().filter((task) => task.mode === 'background')).toMatchObject([{ status: 'completed' }]);
  });
});

/**
 * A runner whose lease is exclusive, like `AnthropicShellSandboxRunner`'s
 * process-wide queue, so tests can observe who holds it and when.
 */
function exclusiveSandboxFixture(options: { failWrap?: boolean } = {}) {
  let tail: Promise<void> = Promise.resolve();
  let waiting = 0;
  let held = false;
  let leaseSeq = 0;
  const events: string[] = [];
  const counts = { acquire: 0, wrap: 0, cleanupAfterCommand: 0, release: 0 };
  const runner: ShellSandboxRunner & {
    waiting(): number;
    held(): boolean;
    events: string[];
    counts: typeof counts;
  } = {
    waiting: () => waiting,
    held: () => held,
    events,
    counts,
    availability: async () => ({ type: 'available' }),
    acquire: (signal) => {
      const previous = tail;
      let releaseTail!: () => void;
      tail = new Promise<void>((resolve) => {
        releaseTail = resolve;
      });
      waiting += 1;
      return new Promise<() => void>((resolve, reject) => {
        const abort = () => {
          waiting -= 1;
          // Keep the queue intact behind the earlier holder, as the real runner does.
          void previous.then(releaseTail);
          reject(signal?.reason);
        };
        if (signal?.aborted) return abort();
        signal?.addEventListener('abort', abort, { once: true });
        void previous.then(() => {
          signal?.removeEventListener('abort', abort);
          if (signal?.aborted) return;
          waiting -= 1;
          const id = ++leaseSeq;
          held = true;
          counts.acquire += 1;
          events.push(`acquire:${id}`);
          const release = () => {
            counts.release += 1;
            events.push(`release:${id}`);
            held = false;
            releaseTail();
          };
          resolve(release);
        });
      });
    },
    wrap: async (command) => {
      counts.wrap += 1;
      events.push(`wrap:${leaseSeq}`);
      if (options.failWrap) throw new Error('synthetic wrap failure');
      return { command };
    },
    cleanupAfterCommand: async () => {
      counts.cleanupAfterCommand += 1;
      events.push(`cleanup:${leaseSeq}:${held ? 'held' : 'released'}`);
    },
    annotateFailure: (_command, stderr) => stderr,
  };
  return runner;
}

describe('sandbox lease ordering', () => {
  it('runs a sandboxed call that follows a background launch in the same model step', async () => {
    // One model response: a background sandboxed shell, then a foreground one.
    // The background body is kickoff-gated until the next model dispatch, so it
    // must not hold the sandbox lease while it waits for that dispatch.
    const h = await harness({ sandboxRunner: exclusiveSandboxFixture() });
    const shell = h.registry.get('shell')!;
    const context = h.context(new AbortController().signal);
    const marker = join(h.cwd, 'background-ran');
    const launch = await shell.execute(
      shell.parse({ command: `printf ran > ${quote(marker)}`, background: true }),
      context,
    );
    expect(launch.output).toContain('jobId');

    const foreground = await shell.execute(
      shell.parse({ command: 'printf foreground-done', timeout_ms: 3000 }),
      context,
    );
    expect(foreground.output).toContain('foreground-done');
    expect(existsSync(marker)).toBe(false);

    h.tasks.releaseParent('test-turn');
    await waitUntil(() => existsSync(marker));
  });

  it('counts the wait for a busy sandbox against the foreground timeout and does not run the command', async () => {
    const runner = exclusiveSandboxFixture();
    const h = await harness({ sandboxRunner: runner });
    const shell = h.registry.get('shell')!;
    const context = h.context(new AbortController().signal);
    const release = await runner.acquire!();
    const target = join(h.cwd, 'must-not-exist.txt');
    const startedAt = Date.now();
    const busy = await shell.execute(
      shell.parse({ command: `printf unexpected > ${quote(target)}`, timeout_ms: 300 }),
      context,
    );
    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(busy.output).toContain('sandbox is busy');
    expect(busy.output).toContain('The command was not run');
    expect(existsSync(target)).toBe(false);

    release();
    const after = await shell.execute(shell.parse({ command: 'printf after-release', timeout_ms: 3000 }), context);
    expect(after.output).toContain('after-release');
  });

  it('fails a background job whose sandbox wait outlasts its timeout without running it', async () => {
    const runner = exclusiveSandboxFixture();
    const h = await harness({ sandboxRunner: runner });
    const shell = h.registry.get('shell')!;
    const context = h.context(new AbortController().signal);
    const release = await runner.acquire!();
    const target = join(h.cwd, 'must-not-exist.txt');
    const launch = await shell.execute(
      shell.parse({ command: `printf unexpected > ${quote(target)}`, background: true, timeout_ms: 300 }),
      context,
    );
    const { jobId } = JSON.parse(String(launch.output)) as { jobId: string };
    h.tasks.releaseParent('test-turn');
    await waitUntil(() => h.tasks.get(jobId)?.status === 'failed');
    const value = h.tasks.get(jobId)?.result?.value as { output?: string } | undefined;
    expect(value?.output).toContain('sandbox is busy');
    expect(existsSync(target)).toBe(false);
    release();
  });

  it('stops waiting for the sandbox when a foreground call is aborted, without running it', async () => {
    const runner = exclusiveSandboxFixture();
    const h = await harness({ sandboxRunner: runner });
    const shell = h.registry.get('shell')!;
    const release = await runner.acquire!();
    const controller = new AbortController();
    const target = join(h.cwd, 'must-not-exist.txt');
    const pending = shell.execute(
      shell.parse({ command: `printf unexpected > ${quote(target)}`, timeout_ms: 5000 }),
      h.context(controller.signal),
    );
    await waitUntil(() => runner.waiting() === 1);
    controller.abort();
    await expect(pending).rejects.toBeDefined();
    expect(existsSync(target)).toBe(false);

    // The aborted waiter must not wedge the queue behind the holder.
    release();
    const context = h.context(new AbortController().signal);
    const after = await shell.execute(shell.parse({ command: 'printf queue-moved', timeout_ms: 3000 }), context);
    expect(after.output).toContain('queue-moved');
  });

  it('charges a partial sandbox wait against the command deadline instead of starting the full timeout after the wait', async () => {
    const runner = exclusiveSandboxFixture();
    const h = await harness({ sandboxRunner: runner });
    const shell = h.registry.get('shell')!;
    const context = h.context(new AbortController().signal);
    const release = await runner.acquire!();
    const marker = join(h.cwd, 'partial-wait.txt');
    // The holder keeps the lease for 250ms. The command writes only after 750ms
    // and its own budget is 900ms, so a charged wait leaves too little time and
    // an uncharged wait lets the write land inside the original timeout.
    setTimeout(release, 250);
    const result = await shell.execute(
      shell.parse({
        command: `${process.execPath} -e ${quote(
          `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran'), 750)`,
        )}`,
        timeout_ms: 900,
      }),
      context,
    );
    expect(result.output).not.toContain('sandbox is busy');
    expect(result.output).toContain('timeout');
    expect(existsSync(marker)).toBe(false);
  });

  it('cancels a background job stopped while it waits for the sandbox, without running it', async () => {
    const runner = exclusiveSandboxFixture();
    const h = await harness({ sandboxRunner: runner });
    const shell = h.registry.get('shell')!;
    const context = h.context(new AbortController().signal);
    const release = await runner.acquire!();
    const target = join(h.cwd, 'must-not-exist.txt');
    const launch = await shell.execute(
      shell.parse({ command: `printf unexpected > ${quote(target)}`, background: true, timeout_ms: 5000 }),
      context,
    );
    const { jobId } = JSON.parse(String(launch.output)) as { jobId: string };
    expect(runner.counts).toEqual({ acquire: 1, wrap: 0, cleanupAfterCommand: 0, release: 0 });
    h.tasks.releaseParent('test-turn');
    // Stop the job only once its body is queued for the lease, not before kickoff.
    await waitUntil(() => runner.waiting() === 1);
    expect(h.tasks.requestStop(jobId).ok).toBe(true);
    await waitUntil(() => h.tasks.get(jobId)?.status === 'cancelled');
    expect(existsSync(target)).toBe(false);
    expect(runner.held()).toBe(true);
    expect(runner.counts).toEqual({ acquire: 1, wrap: 0, cleanupAfterCommand: 0, release: 0 });
    expect(runner.events).toEqual(['acquire:1']);

    release();
    const after = await shell.execute(shell.parse({ command: 'printf queue-moved', timeout_ms: 3000 }), context);
    expect(after.output).toContain('queue-moved');
    expect(runner.held()).toBe(false);
    expect(runner.counts).toEqual({ acquire: 2, wrap: 1, cleanupAfterCommand: 1, release: 2 });
    expect(runner.events).toEqual(['acquire:1', 'release:1', 'acquire:2', 'wrap:2', 'cleanup:2:held', 'release:2']);
  });

  it('releases sandbox resources exactly once in cleanup-before-release order on normal foreground exit', async () => {
    const runner = exclusiveSandboxFixture();
    const h = await harness({ sandboxRunner: runner });
    const shell = h.registry.get('shell')!;
    const context = h.context(new AbortController().signal);
    const result = await shell.execute(shell.parse({ command: 'printf ok', timeout_ms: 3000 }), context);
    expect(result.output).toContain('ok');
    expect(result.output).toContain('exit 0');
    expect(runner.held()).toBe(false);
    expect(runner.counts).toEqual({ acquire: 1, wrap: 1, cleanupAfterCommand: 1, release: 1 });
    expect(runner.events).toEqual(['acquire:1', 'wrap:1', 'cleanup:1:held', 'release:1']);
    expect(h.getCorrelationId()).toBeUndefined();
  });

  it('releases sandbox resources exactly once when setup or registry handoff fails before execution', async () => {
    const wrapFailRunner = exclusiveSandboxFixture({ failWrap: true });
    const wrapFailHarness = await harness({ sandboxRunner: wrapFailRunner });
    const wrapFailShell = wrapFailHarness.registry.get('shell')!;
    const wrapFailResult = await wrapFailShell.execute(
      wrapFailShell.parse({ command: 'printf never', timeout_ms: 3000 }),
      wrapFailHarness.context(new AbortController().signal),
    );
    expect(wrapFailResult.output).toContain('Shell sandbox initialization failed');
    expect(wrapFailRunner.held()).toBe(false);
    expect(wrapFailRunner.counts).toEqual({ acquire: 1, wrap: 1, cleanupAfterCommand: 0, release: 1 });
    expect(wrapFailRunner.events).toEqual(['acquire:1', 'wrap:1', 'release:1']);
    expect(wrapFailHarness.getCorrelationId()).toBeUndefined();

    const handoffFailRunner = exclusiveSandboxFixture();
    const handoffFailHarness = await harness({ sandboxRunner: handoffFailRunner });
    const handoffFailShell = handoffFailHarness.registry.get('shell')!;
    await handoffFailHarness.tasks.close();
    const handoffFailResult = await handoffFailShell.execute(
      handoffFailShell.parse({ command: 'printf never', timeout_ms: 3000 }),
      handoffFailHarness.context(new AbortController().signal),
    );
    expect(handoffFailResult.isError).toBe(true);
    expect(handoffFailResult.output).toMatch(/admission is closed/i);
    expect(handoffFailRunner.held()).toBe(false);
    expect(handoffFailRunner.counts).toEqual({ acquire: 1, wrap: 1, cleanupAfterCommand: 1, release: 1 });
    expect(handoffFailRunner.events).toEqual(['acquire:1', 'wrap:1', 'cleanup:1:held', 'release:1']);
    expect(handoffFailHarness.getCorrelationId()).toBeUndefined();
  });

  it('keeps sandbox resources live across foreground adoption and parent cancellation until the job settles', async () => {
    const runner = exclusiveSandboxFixture();
    const h = await harness({ sandboxRunner: runner });
    const shell = h.registry.get('shell')!;
    const controller = new AbortController();
    const started = join(h.cwd, 'adopted-started');
    const proceed = join(h.cwd, 'adopted-proceed');
    const done = join(h.cwd, 'adopted-done');
    const command = `${process.execPath} -e ${quote(
      `const fs = require('fs'); fs.writeFileSync(${JSON.stringify(
        started,
      )}, 'yes'); const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(
        proceed,
      )})) { clearInterval(t); fs.writeFileSync(${JSON.stringify(done)}, 'yes'); } }, 10);`,
    )}`;
    const pending = shell.execute(shell.parse({ command, timeout_ms: 5000 }), h.context(controller.signal));
    await waitUntil(() => existsSync(started));

    expect(runner.held()).toBe(true);
    expect(runner.counts).toEqual({ acquire: 1, wrap: 1, cleanupAfterCommand: 0, release: 0 });
    expect(h.getCorrelationId()).toBeDefined();

    const task = h.tasks.list().find((entry) => entry.kind === 'shell' && entry.mode === 'foreground');
    expect(task).toBeDefined();
    expect(h.tasks.moveToBackground(task!.taskId).ok).toBe(true);
    const adopted = await pending;
    expect(JSON.parse(String(adopted.output))).toEqual({ jobId: task!.taskId, status: 'running' });

    // Adoption tears down foreground UI state without releasing command resources.
    expect(h.getCorrelationId()).toBeUndefined();
    expect(runner.held()).toBe(true);
    expect(runner.counts).toEqual({ acquire: 1, wrap: 1, cleanupAfterCommand: 0, release: 0 });

    // Parent cancellation must neither kill the adopted job nor release its resources early.
    controller.abort();
    expect(h.tasks.get(task!.taskId)?.status).toBe('running');
    expect(runner.held()).toBe(true);
    expect(runner.counts).toEqual({ acquire: 1, wrap: 1, cleanupAfterCommand: 0, release: 0 });

    await writeFile(proceed, 'go');
    await waitUntil(() => existsSync(done));
    await waitUntil(() => h.tasks.get(task!.taskId)?.status === 'completed');
    expect(runner.held()).toBe(false);
    expect(runner.counts).toEqual({ acquire: 1, wrap: 1, cleanupAfterCommand: 1, release: 1 });
    expect(runner.events).toEqual(['acquire:1', 'wrap:1', 'cleanup:1:held', 'release:1']);

    const after = await shell.execute(
      shell.parse({ command: 'printf after-adoption', timeout_ms: 3000 }),
      h.context(new AbortController().signal),
    );
    expect(after.output).toContain('after-adoption');
  });
});
