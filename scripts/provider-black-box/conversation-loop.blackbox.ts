import { createServer, type ServerResponse } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { readHarnessApplied, readHarnessApprovalReady } from '../../src/shared/lib/harness-input-idle.js';
import { createIsolatedWorkspaceLease, writePtyTextAndSubmit } from './provider-test-harness.js';

it('edits and retracts pending steering while one turn crosses two manual approvals, then handles release and cancellation without duplicate fallback', async () => {
  const requests: Record<string, unknown>[] = [];
  const pending: ServerResponse[] = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const part of request) body += String(part);
    requests.push(JSON.parse(body) as Record<string, unknown>);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(': fixture connection accepted\n\n');
    pending.push(response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture failed to bind');
  const lease = await createIsolatedWorkspaceLease({
    prefix: 'term2-readable-loop-',
    env: { OPENAI_BASE_URL: `http://127.0.0.1:${address.port}` },
    prepare: async (_root, paths) => {
      await mkdir(paths.logDir, { recursive: true });
      await writeFile(
        join(paths.logDir, 'settings.json'),
        JSON.stringify({
          agent: {
            modelSelection: { model: 'gpt-5.6-luna', provider: 'openai' },
            transport: 'http',
            retryAttempts: 0,
            openai: { apiKey: 'fixture' },
          },
          app: { liteMode: true },
          shell: { autoApproveMode: 'off' },
          sandbox: { enabled: true, allowNetworking: false },
        }),
      );
    },
  });
  const child = await lease.start({
    command: process.execPath,
    args: [
      process.env.TERM2_TEST_CLI ? resolve(process.env.TERM2_TEST_CLI) : join(process.cwd(), 'dist/cli.js'),
      '--lite',
    ],
    cwd: lease.root,
    cols: 120,
    rows: 40,
  });
  const complete = (index: number, output: Record<string, unknown>[]) => {
    const response = pending[index];
    if (!response) throw new Error(`Missing request ${index}`);
    const id = `loop-response-${index}`;
    for (const frame of [
      { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
      { type: 'response.completed', response: { id, status: 'completed', output } },
    ])
      response.write(`data: ${JSON.stringify(frame)}\n\n`);
    response.end();
  };
  const call = (id: string) => ({
    id: `item-${id}`,
    type: 'function_call',
    status: 'completed',
    call_id: id,
    name: 'shell',
    arguments: JSON.stringify({ command: 'printf x >> approval-effects.txt', sandbox: 'unsandboxed' }),
  });
  const message = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
  // The composer clears on Enter, before the daemon has admitted the message, so an empty composer (or the
  // typed text still on screen) proves nothing about admission. Admission is the accepted batch carrying the
  // message's request id: the TUI counts its own acknowledged commands and publishes the count, so waiting for
  // the Nth ack means the Nth message was taken. That keeps the parent turn from finishing, or the next key
  // from landing, before a steer exists.
  let sent = 0;
  const submitMessage = async (text: string) => {
    sent += 1;
    // submit-ok: submitMessage serves steer and stop lines the test sends while the turn they start is running
    await writePtyTextAndSubmit(child, text);
    await child.waitForAcked(sent);
  };
  const submitSteer = submitMessage;
  const queueRevision = () => readHarnessApplied(lease.paths.idlePath)?.queueRevision;
  const waitForQueueChange = async (before: number | undefined) => {
    if (before === undefined) throw new Error('Missing applied queue revision');
    await child.waitForState(() => (queueRevision() ?? -1) > before);
  };
  const waitForApproval = (id: string) =>
    child.waitForState(() => readHarnessApprovalReady(lease.paths.idlePath)?.callId === id);
  // A queue edit carries no request id, so no accepted batch names it, and the composer is not free when the batch
  // lands: the TUI restores the draft it set aside for the edit once the session's answer arrives, replacing any text
  // typed before then. The TUI counts that instant with its acknowledged commands, so wait for the next count.
  const submitEdit = async (text: string, typedAfterApplied?: string) => {
    await child.waitForAcked(sent);
    const before = queueRevision();
    // submit-ok: queue edits are typed while the turn holding the queued message is still running
    await writePtyTextAndSubmit(child, text);
    await waitForQueueChange(before);
    // The accepted batch is applied; the session's answer (which ends edit mode and restores the set-aside draft)
    // may not be. Typing here, without waiting for it, must not lose the text.
    // Take the revision before the key: the editor publishes it at once, so a baseline read after the key would
    // already include it and the wait below could never see a newer revision.
    const typedRevision = child.readComposerRevision();
    if (typedAfterApplied) await child.write(typedAfterApplied);
    sent += 1;
    await child.waitForAcked(sent);
    // The text stays in the composer and leads the next message, so it is proven to survive without a key sent
    // into the editor's remount that ends edit mode.
    if (typedAfterApplied) await child.waitForComposerValue(typedAfterApplied, { afterRevision: typedRevision });
  };
  // Types `text` after text already in the composer and sends both as one message.
  const submitAfterDraft = async (draft: string, text: string) => {
    sent += 1;
    const afterRevision = child.readComposerRevision();
    await child.write(text);
    await child.waitForComposerValue(draft + text, { afterRevision });
    // submit-ok: the test queues this steer mid-turn and waits for its acknowledgement instead of quiet
    await child.write('\r');
    await child.waitForAcked(sent);
  };
  try {
    await child.waitForIdleInput();
    await submitMessage('FIRST_LOOP_INPUT');
    await child.waitForState(() => requests.length === 1);
    let revision: number;
    await submitSteer('ORIGINAL_STEER');
    await child.write('\u001b[A');
    await child.waitForVisibleOutput('e edit');
    revision = child.readComposerRevision();
    await child.write('e');
    await child.waitForComposerValue('ORIGINAL_STEER', { afterRevision: revision });
    for (let remaining = 'ORIGINAL_STEER'.length - 1; remaining >= 0; remaining--) {
      revision = child.readComposerRevision();
      await child.write('\u007f');
      await child.waitForComposerValue('ORIGINAL_STEER'.slice(0, remaining), { afterRevision: revision });
    }
    // The new draft can be byte-for-byte identical to the just-submitted edit.
    await submitEdit('EDITED_STEER', 'EDITED_STEER');
    await submitAfterDraft('EDITED_STEER', 'RETRACTED_STEER');
    const selectMarker = child.getOutput().length;
    await child.write('\u001b[A');
    await child.waitForState((s) => s.output.slice(selectMarker).includes('e edit'));
    const deleteMarker = child.getOutput().length;
    const beforeDelete = queueRevision();
    await child.write('d');
    await waitForQueueChange(beforeDelete);
    await child.waitForState((s) => s.output.slice(deleteMarker).includes('select queued'));
    complete(0, [call('loop-first')]);
    await child.waitForVisibleOutput('Allow this action?');
    await waitForApproval('loop-first');
    await expect(readFile(join(lease.root, 'approval-effects.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await child.write('y');
    await child.waitForState(() => requests.length === 2);
    const next = JSON.stringify(requests[1]);
    expect(next).toContain('EDITED_STEER');
    expect(next).not.toContain('ORIGINAL_STEER');
    expect(next).not.toContain('RETRACTED_STEER');
    expect(
      (requests[1]!.input as Record<string, unknown>[]).filter(
        (item) => item.type === 'function_call_output' && item.call_id === 'loop-first',
      ),
    ).toHaveLength(1);
    expect(requests[1]!.previous_response_id).toBe('loop-response-0');
    expect(await readFile(join(lease.root, 'approval-effects.txt'), 'utf8')).toBe('x');
    const secondApprovalMarker = child.getOutput().length;
    complete(1, [call('loop-second')]);
    await child.waitForState((s) => s.output.slice(secondApprovalMarker).includes('Allow this action?'));
    await waitForApproval('loop-second');
    expect(await readFile(join(lease.root, 'approval-effects.txt'), 'utf8')).toBe('x');
    await child.write('y');
    await child.waitForState(() => requests.length === 3);
    complete(2, [message('TWO_APPROVALS_DONE')]);
    await child.waitForVisibleOutput('TWO_APPROVALS_DONE');
    await child.waitForIdleInput({ after: 1 });
    // `after: 1` is satisfied by an earlier idle edge, so it does not show the turn ended in the TUI: a
    // message sent now would still steer the finished turn. Settled is the TUI's applied state: no turn, queue at rest.
    await child.waitForSettled();
    expect(requests).toHaveLength(3);
    expect(
      (requests[2]!.input as Record<string, unknown>[]).filter(
        (item) => item.type === 'function_call_output' && item.call_id === 'loop-second',
      ),
    ).toHaveLength(1);
    expect(requests[2]!.previous_response_id).toBe('loop-response-1');
    expect(await readFile(join(lease.root, 'approval-effects.txt'), 'utf8')).toBe('xx');
    const idle = child.readIdleGeneration();
    await submitMessage('FALLBACK_PARENT');
    await child.waitForState(() => requests.length === 4);
    await submitSteer('RELEASED_FOLLOWUP');
    complete(3, [message('PARENT_DONE')]);
    await child.waitForState(() => requests.length === 5);
    expect(JSON.stringify(requests[4]!.input).match(/RELEASED_FOLLOWUP/g)).toHaveLength(1);
    complete(4, [message('FOLLOWUP_DONE')]);
    await child.waitForVisibleOutput('FOLLOWUP_DONE');
    await child.waitForIdleInput({ after: idle });
    await child.waitForSettled();
    expect(requests).toHaveLength(5);
    const beforeStop = child.readIdleGeneration();
    await submitMessage('STOP_PARENT');
    await child.waitForState(() => requests.length === 6);
    await submitSteer('CANCELLED_STEER');
    await child.write('\u0003');
    await child.waitForIdleInput({ after: beforeStop });
    await child.waitForSettled();
    await child.waitForState(() => pending[5]!.destroyed);
    expect(pending[5]!.destroyed).toBe(true);
    const stopped = child.readIdleGeneration();
    await submitMessage('AFTER_STOP');
    await child.waitForState(() => requests.length === 7);
    expect(JSON.stringify(requests[6]!.input)).not.toContain('CANCELLED_STEER');
    expect(requests[6]!.previous_response_id).toBeUndefined();
    complete(6, [message('STOP_SUCCESSOR_DONE')]);
    await child.waitForVisibleOutput('STOP_SUCCESSOR_DONE');
    await child.waitForIdleInput({ after: stopped });
    await child.waitForSettled();
    expect(requests).toHaveLength(7);
    await submitMessage('STOP_AT_APPROVAL');
    await child.waitForState(() => requests.length === 8);
    complete(7, [call('never-approved')]);
    await waitForApproval('never-approved');
    const beforeCancel = child.readIdleGeneration();
    const output = child.getOutput().length;
    await child.write('\u001b'); // Interrupt the foreground approval.
    await child.waitForSettled();
    await child.waitForIdleInput({ after: beforeCancel });
    await child.waitForState((s) => s.output.slice(output).includes('Stopped'));
    expect(await readFile(join(lease.root, 'approval-effects.txt'), 'utf8')).toBe('xx');
    expect(requests).toHaveLength(8);
  } finally {
    await child.cleanup();
    await lease.cleanup();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
});
