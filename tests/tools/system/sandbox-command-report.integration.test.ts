import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { describe, expect, it } from 'vitest';
import type { ILoggingService } from '../../../src/shared/service-interfaces.js';
import { AnthropicShellSandboxRunner } from '../../../src/tools/shell/sandbox/shell-sandbox-runner.js';
import type { ShellSandboxRunner } from '../../../src/tools/shell/sandbox/sandbox-policy.js';
import { createShellToolDefinition } from '../../../src/tools/system/shell.js';
import { createMockSettingsService } from '../../helpers/settings-service.mock.js';

const logger = (): ILoggingService => ({
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  security: () => {},
  setCorrelationId: () => {},
  getCorrelationId: () => undefined,
  clearCorrelationId: () => {},
});

function encodeKey(key: string): string {
  return Buffer.from(key.slice(0, 100)).toString('base64');
}

describe('sandbox reports name the command that was denied', () => {
  it('attributes each denial to its own invocation when the commands share a 100-character prefix', async () => {
    const runner = new AnthropicShellSandboxRunner();
    await runner.availability();
    const store = SandboxManager.getSandboxViolationStore();
    const shared = 'A'.repeat(100);
    const commandA = `${shared}-one`;
    const commandB = `${shared}-two`;
    const idA = 'invocation-a-0123456789abcdef';
    const idB = 'invocation-b-0123456789abcdef';
    store.clear();
    try {
      store.addViolation({
        encodedCommand: encodeKey(idA),
        line: 'deny file-read-data /secret/only-a',
        timestamp: new Date(),
      });
      store.addViolation({
        encodedCommand: encodeKey(idB),
        line: 'deny file-read-data /secret/only-b',
        timestamp: new Date(),
      });
      const annotatedA = await runner.annotateFailure(commandA, '', 1, idA);
      const annotatedB = await runner.annotateFailure(commandB, '', 1, idB);
      expect(annotatedA).toContain('/secret/only-a');
      expect(annotatedA).not.toContain('/secret/only-b');
      expect(annotatedB).toContain('/secret/only-b');
      expect(annotatedB).not.toContain('/secret/only-a');
    } finally {
      store.clear();
    }
  });

  it('reports the denied read for that command, including the path, sandbox flag and exit status', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'term2-sandbox-report-'));
    const seen: { commandId?: string; command: string }[] = [];
    const annotated: string[] = [];
    const runner: ShellSandboxRunner = {
      availability: async () => ({ type: 'available' }),
      wrap: async (command, options) => {
        expect(options.commandId).toBeUndefined();
        const commandId = randomUUID();
        seen.push({ command, commandId });
        return {
          command: `printf '%s\\n' 'cat: /home/secret-token-file: Permission denied' >&2; exit 7`,
          commandId,
        };
      },
      annotateFailure: (_command, stderr, _exitCode, commandId) => {
        if (commandId) annotated.push(commandId);
        return stderr;
      },
    };
    const tool = createShellToolDefinition({
      loggingService: logger(),
      settingsService: createMockSettingsService({
        'sandbox.enabled': true,
        'sandbox.readPolicy': 'strict',
      }),
      shellSandboxRunner: runner,
    });
    const shared = 'B'.repeat(100);
    const first = `${shared}-first`;
    const second = `${shared}-second`;
    const context = { context: { sessionId: 'sandbox-report', cwd } };

    const denied = await tool.execute({ command: `printf ${JSON.stringify(first)}` }, context);
    expect(denied).toContain('command: printf');
    expect(denied).toContain('sandboxed: yes');
    expect(denied).toContain('blocked: read of /home/secret-token-file');
    expect(denied).toContain('status: exit 7');
    expect(denied).toContain('Sandbox blocked a read access');
    expect(denied).not.toContain('No models');

    await tool.execute({ command: `printf ${JSON.stringify(second)}` }, context);
    expect(seen).toHaveLength(2);
    expect(seen[0]?.commandId).toEqual(expect.any(String));
    expect(seen[1]?.commandId).toEqual(expect.any(String));
    expect(seen[0]?.commandId).not.toBe(seen[1]?.commandId);
    expect(seen[0]?.commandId).not.toBe(seen[0]?.command);
    expect(seen[1]?.commandId).not.toBe(seen[1]?.command);
    expect(annotated).toEqual([seen[0]?.commandId, seen[1]?.commandId]);
  });

  it('says when an approved unsandboxed command did not run in the sandbox', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'term2-sandbox-unsandboxed-'));
    const tool = createShellToolDefinition({
      loggingService: logger(),
      settingsService: createMockSettingsService({ 'sandbox.enabled': false }),
    });
    const output = await tool.execute(
      { command: 'printf unsandboxed-ok', sandbox: 'unsandboxed' },
      {
        context: { sessionId: 'unsandboxed', cwd },
      },
    );
    expect(output).toContain('exit 0');
    expect(output).toContain('sandboxed: no');
    expect(output).toContain('unsandboxed-ok');
  });
});
