// CI-only feasibility probe: can Node 24 adopt a connected Windows pipe whose
// listener was created with its own security descriptor? This publishes no
// discovery state and is not a daemon, control, or Discord endpoint.
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect, Socket } from 'node:net';

assert.equal(process.platform, 'win32');
assert.equal(process.arch, 'x64', 'The probe describes the x64 OVERLAPPED layout');
type Caller = { sid: string; admin: boolean };

function caller(): Caller {
  const [sid, admin] = execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '$identity = [Security.Principal.WindowsIdentity]::GetCurrent(); ' +
        '$principal = [Security.Principal.WindowsPrincipal]::new($identity); ' +
        '"$($identity.User.Value) $($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator))"',
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 10_000 },
  )
    .trim()
    .split(' ');
  assert.match(sid, /^S-1-\d+(?:-\d+)+$/u);
  assert(admin === 'True' || admin === 'False');
  return { sid, admin: admin === 'True' };
}

async function exchange(client: Socket): Promise<void> {
  try {
    const signal = AbortSignal.timeout(10_000);
    if (client.connecting) await once(client, 'connect', { signal });
    const response = once(client, 'data', { signal });
    client.write('a');
    assert.equal(String((await response)[0]), 'b');
    const closed = once(client, 'close', { signal });
    client.destroy();
    await closed;
  } finally {
    client.destroy();
  }
}

const [role, testId, grantedSid] = process.argv.slice(2);
assert(role === undefined || ['--server', '--client', '--denied', '--foreign-server', '--reject-peer'].includes(role));
if (role) assert.match(testId, /^[0-9a-f-]{36}$/u);
if (role === '--foreign-server') assert.match(grantedSid, /^S-1-\d+(?:-\d+)+$/u);
else assert.equal(grantedSid, undefined);
const name = `\\\\.\\pipe\\term2-ci-probe-${testId ?? randomUUID()}`;
const identity = caller();
if (role) assert.equal(identity.admin, false, 'Multi-account probes must run with ordinary user tokens');
if (role === '--denied') {
  const client = connect(name);
  try {
    // libuv translates Win32 ERROR_ACCESS_DENIED to EPERM, not EACCES.
    await assert.rejects(once(client, 'connect', { signal: AbortSignal.timeout(10_000) }), {
      code: 'EPERM',
      syscall: 'connect',
      address: name,
    });
  } finally {
    client.destroy();
  }
  console.log(`DENIED ${identity.sid}`);
  process.exit(0);
}

const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi');
const kernel = koffi.load('kernel32.dll');
const advapi = koffi.load('advapi32.dll');
const nodeRuntime = koffi.load(null);
const attributes = koffi.struct({ length: 'uint32_t', descriptor: 'void *', inherit: 'int' });
const outPointer = koffi.out(koffi.pointer('void', 2));
const overlapped = koffi.struct({
  internal: 'uintptr_t',
  internalHigh: 'uintptr_t',
  offset: 'uint32_t',
  offsetHigh: 'uint32_t',
  event: 'void *',
});
const decodeSddl = advapi.func('__stdcall', 'ConvertStringSecurityDescriptorToSecurityDescriptorW', 'int', [
  'str16',
  'uint32_t',
  outPointer,
  'void *',
]);
const convertSid = advapi.func('__stdcall', 'ConvertStringSidToSidW', 'int', ['str16', outPointer]);
const equalSid = advapi.func('__stdcall', 'EqualSid', 'int', ['void *', 'void *']);
const securityInfo = advapi.func('__stdcall', 'GetSecurityInfo', 'uint32_t', [
  'void *',
  'int',
  'uint32_t',
  outPointer,
  'void *',
  'void *',
  'void *',
  outPointer,
]);
const free = kernel.func('__stdcall', 'LocalFree', 'void *', ['void *']);
const openPipe = kernel.func('__stdcall', 'CreateFileW', 'void *', [
  'str16',
  'uint32_t',
  'uint32_t',
  'void *',
  'uint32_t',
  'uint32_t',
  'void *',
]);
const createPipe = kernel.func('__stdcall', 'CreateNamedPipeW', 'void *', [
  'str16',
  'uint32_t',
  'uint32_t',
  'uint32_t',
  'uint32_t',
  'uint32_t',
  'uint32_t',
  koffi.pointer(attributes),
]);
const accept = kernel.func('__stdcall', 'ConnectNamedPipe', 'int', ['void *', 'void *']);
const result = kernel.func('__stdcall', 'GetOverlappedResult', 'int', ['void *', 'void *', 'void *', 'int']);
const createEvent = kernel.func('__stdcall', 'CreateEventW', 'void *', ['void *', 'int', 'int', 'void *']);
const waitEvent = kernel.func('__stdcall', 'WaitForSingleObject', 'uint32_t', ['void *', 'uint32_t']);
const cancelIo = kernel.func('__stdcall', 'CancelIoEx', 'int', ['void *', 'void *']);
const error = kernel.func('__stdcall', 'GetLastError', 'uint32_t', []);
const closeHandle = kernel.func('__stdcall', 'CloseHandle', 'int', ['void *']);
// A separately loaded CRT has a different descriptor table than node.exe.
const openFd = nodeRuntime.func('uv_open_osfhandle', 'int', ['void *']);

function validHandle(handle: unknown): boolean {
  return Boolean(handle && koffi.address(handle) !== 0xffff_ffff_ffff_ffffn);
}

/** Takes ownership even on failure. Call only after native peer checks. */
function adoptPipe(pipe: unknown): Socket {
  const fd = openFd(pipe);
  if (fd < 0) {
    closeHandle(pipe);
    throw new Error(`Could not allocate a Node file descriptor: ${fd}`);
  }
  try {
    return new Socket({ fd, readable: true, writable: true });
  } catch (cause) {
    closeSync(fd);
    throw cause;
  }
}

function hasExpectedOwner(pipe: unknown, sid: string): boolean {
  const descriptor = [null];
  const actual = [null];
  const expected = [null];
  try {
    assert.equal(securityInfo(pipe, 6, 1, actual, null, null, null, descriptor), 0, 'Read owner from connected handle');
    assert(actual[0], 'Pipe owner SID missing');
    assert(convertSid(sid, expected), `ConvertStringSidToSidW: ${error()}`);
    return Boolean(equalSid(actual[0], expected[0]));
  } finally {
    if (expected[0]) free(expected[0]);
    if (descriptor[0]) free(descriptor[0]); // Also owns the actual SID pointer.
  }
}

// Include FILE_READ_ATTRIBUTES in the client mask: CreateFileW adds it when
// opening the pipe. Avoid generic write (which permits creating instances).
const clientAccess = 0x0012_0083;
if (role === '--client' || role === '--reject-peer') {
  // FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION
  let pipe = openPipe(name, clientAccess, 0, null, 3, 0x4011_0000, null);
  assert(validHandle(pipe), `CreateFileW: ${error()}`);
  try {
    const trusted = hasExpectedOwner(pipe, identity.sid);
    assert.equal(trusted, role === '--client', 'Unexpected connected pipe owner');
    if (trusted) {
      const authenticated = pipe;
      pipe = undefined;
      await exchange(adoptPipe(authenticated));
    }
    console.log(`${trusted ? 'EXCHANGED' : 'REJECTED'} ${identity.sid}`);
  } finally {
    if (pipe !== undefined) closeHandle(pipe);
  }
  process.exit(0);
}

const descriptor = [null];
// Only the test's foreign-owner server deliberately lets another account open
// it; we need a reachable fixture to prove client-side rejection independently.
const foreignGrant = grantedSid ? `(A;;0x${clientAccess.toString(16)};;;${grantedSid})` : '';
assert(
  decodeSddl(`O:${identity.sid}D:P(A;;GA;;;${identity.sid})${foreignGrant}`, 1, descriptor, null),
  `Security descriptor: ${error()}`,
);

let handle: unknown;
let server: Socket | undefined;
// Windows retains OVERLAPPED after ConnectNamedPipe returns. Koffi buffers
// are transient across calls, so allocate native storage until completion.
const pending = koffi.alloc(overlapped, 1);
const event = createEvent(null, 1, 0, null);
let acceptPending = false;
let companion: unknown;
try {
  assert(event, `CreateEventW: ${error()}`);
  koffi.encode(pending, overlapped, { internal: 0, internalHigh: 0, offset: 0, offsetHigh: 0, event });
  const securityAttributes = {
    length: koffi.sizeof(attributes),
    descriptor: descriptor[0],
    inherit: 0,
  };
  const bindInstance = (first: boolean) =>
    createPipe(name, first ? 0x4008_0003 : 0x4000_0003, 0x8, 2, 4096, 4096, 0, securityAttributes);
  // OVERLAPPED | FIRST_PIPE_INSTANCE | DUPLEX, REJECT_REMOTE_CLIENTS.
  const pipe = bindInstance(true);
  assert(validHandle(pipe), `CreateNamedPipeW: ${error()}`);
  handle = pipe;
  const duplicate = bindInstance(true);
  const collision = error();
  if (validHandle(duplicate)) {
    closeHandle(duplicate);
    assert.fail('A second first-instance bind unexpectedly succeeded');
  }
  assert([5, 231].includes(collision), `Unexpected first-instance bind error: ${collision}`);
  // Prove the refusal was not merely because the instance limit was reached.
  const extra = bindInstance(false);
  assert(validHandle(extra), `An additional instance was unavailable: ${error()}`);
  companion = extra;
  if (role !== undefined) {
    assert(closeHandle(companion), `CloseHandle on the extra instance: ${error()}`);
    companion = undefined;
  }
  assert(!accept(pipe, pending) && error() === 997, 'Expected a pending accept before opening the client');
  acceptPending = true;
  if (role) console.log(`READY ${identity.sid}`);
  const local = role === undefined ? exchange(connect(name)) : undefined;
  // A local client failure must not become unhandled while acceptance is pending.
  void local?.catch(() => {});
  const signalled = await new Promise<number>((resolve, reject) => {
    waitEvent.async(event, 60_000, (cause: Error | null, status: number) => (cause ? reject(cause) : resolve(status)));
  });
  assert.equal(signalled, 0, 'WaitForSingleObject did not signal the pending accept');
  assert(result(pipe, pending, Buffer.alloc(4), 0), `GetOverlappedResult: ${error()}`);
  acceptPending = false;

  handle = undefined;
  server = adoptPipe(pipe);
  let stage = 'read';
  if (role === '--server') {
    setTimeout(() => {
      console.error(`Pipe owner still running at ${stage}: ${process.getActiveResourcesInfo().join(', ')}`);
    }, 8_000).unref();
  }
  if (role === '--foreign-server') {
    let bytes = 0;
    server.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
    });
    await once(server, 'end', { signal: AbortSignal.timeout(10_000) });
    assert.equal(bytes, 0, 'The rejected client must send no application bytes');
  } else {
    assert.equal(String((await once(server, 'data', { signal: AbortSignal.timeout(10_000) }))[0]), 'a');
    stage = 'write';
    await new Promise<void>((resolve, reject) => server!.write('b', (cause) => (cause ? reject(cause) : resolve())));
    await local;
  }
  stage = 'close';
  if (!server.closed) {
    const closed = once(server, 'close', { signal: AbortSignal.timeout(10_000) });
    server.destroy();
    await closed;
  }
  // No other owner was involved in this immediate handoff. The same name
  // must become available once both ends of the tested connection are closed.
  if (role === undefined) {
    // The spare instance must hold the name through the active socket's close.
    const competing = bindInstance(true);
    if (validHandle(competing)) {
      closeHandle(competing);
      assert.fail('The spare instance did not reserve the live pipe name');
    }
    // Test the actual Windows cancel-and-drain contract on an idle accept.
    const reset = kernel.func('__stdcall', 'ResetEvent', 'int', ['void *']);
    assert(reset(event), `ResetEvent: ${error()}`);
    koffi.encode(pending, overlapped, { internal: 0, internalHigh: 0, offset: 0, offsetHigh: 0, event });
    assert(!accept(companion, pending) && error() === 997, 'Expected a pending accept on the reserved instance');
    try {
      assert(cancelIo(companion, pending), `CancelIoEx: ${error()}`);
      assert(!result(companion, pending, Buffer.alloc(4), 1) && error() === 995, 'Expected ERROR_OPERATION_ABORTED');
    } finally {
      // Drain even if the assertion fails: pending storage must outlive I/O.
      cancelIo(companion, pending);
      result(companion, pending, Buffer.alloc(4), 1);
    }
    assert(closeHandle(companion), `CloseHandle on the reserved instance: ${error()}`);
    companion = undefined;
    const rebound = bindInstance(true);
    assert(validHandle(rebound), `The pipe name remained unavailable after close: ${error()}`);
    assert(closeHandle(rebound), `CloseHandle on the rebound pipe: ${error()}`);
    console.log('[windows-pipe-stream-probe] reserved name through close, drained idle accept, then rebound');
  }
  stage = 'exit';
  console.log(
    role === '--foreign-server'
      ? 'NO APPLICATION BYTES'
      : '[windows-pipe-stream-probe] Node on Windows adopted an ACL-configured pipe and exchanged bytes',
  );
} finally {
  server?.destroy();
  if (handle !== undefined) {
    if (acceptPending) {
      cancelIo(handle, pending);
      result(handle, pending, Buffer.alloc(4), 1);
    }
    closeHandle(handle);
  }
  if (companion !== undefined) closeHandle(companion);
  if (event) closeHandle(event);
  koffi.free(pending);
  free(descriptor[0]);
}
