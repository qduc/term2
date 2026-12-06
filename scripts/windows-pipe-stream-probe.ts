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

async function useClient(name: string, expectDenied: boolean): Promise<void> {
  const client = connect(name);
  try {
    const signal = AbortSignal.timeout(10_000);
    if (expectDenied) {
      // libuv translates Win32 ERROR_ACCESS_DENIED to EPERM, not EACCES.
      await assert.rejects(once(client, 'connect', { signal }), { code: 'EPERM', syscall: 'connect', address: name });
      return;
    }
    await once(client, 'connect', { signal });
    const response = once(client, 'data', { signal });
    client.write('a');
    assert.equal(String((await response)[0]), 'b');
  } finally {
    client.destroy();
  }
}

const [role, testId] = process.argv.slice(2);
assert(role === undefined || role === '--server' || role === '--client' || role === '--denied');
if (role) assert.match(testId, /^[0-9a-f-]{36}$/u);
const name = `\\\\.\\pipe\\term2-ci-probe-${testId ?? randomUUID()}`;
const identity = caller();
if (role) assert.equal(identity.admin, false, 'Multi-account probes must run with ordinary user tokens');
if (role === '--client' || role === '--denied') {
  await useClient(name, role === '--denied');
  console.log(`${role === '--denied' ? 'DENIED' : 'EXCHANGED'} ${identity.sid}`);
  process.exit(0);
}

const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi');
const kernel = koffi.load('kernel32.dll');
const advapi = koffi.load('advapi32.dll');
const nodeRuntime = koffi.load(null);
const attributes = koffi.struct({ length: 'uint32_t', descriptor: 'void *', inherit: 'int' });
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
  koffi.out(koffi.pointer('void', 2)),
  'void *',
]);
const free = kernel.func('__stdcall', 'LocalFree', 'void *', ['void *']);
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

const descriptor = [null];
assert(
  decodeSddl(`O:${identity.sid}D:P(A;;GA;;;${identity.sid})`, 1, descriptor, null),
  `Security descriptor: ${error()}`,
);

let handle: unknown;
let fd: number | undefined;
let server: Socket | undefined;
// Windows retains OVERLAPPED after ConnectNamedPipe returns. Koffi buffers
// are transient across calls, so allocate native storage until completion.
const pending = koffi.alloc(overlapped, 1);
const event = createEvent(null, 1, 0, null);
let acceptPending = false;
try {
  assert(event, `CreateEventW: ${error()}`);
  koffi.encode(pending, overlapped, { internal: 0, internalHigh: 0, offset: 0, offsetHigh: 0, event });
  const pipe = createPipe(name, 0x4008_0003, 0x8, 1, 4096, 4096, 0, {
    length: koffi.sizeof(attributes),
    descriptor: descriptor[0],
    inherit: 0,
  }); // OVERLAPPED | FIRST_PIPE_INSTANCE | DUPLEX, REJECT_REMOTE_CLIENTS
  assert(pipe && koffi.address(pipe) !== 0xffff_ffff_ffff_ffffn, `CreateNamedPipeW: ${error()}`);
  handle = pipe;
  assert(!accept(pipe, pending) && error() === 997, 'Expected a pending accept before opening the client');
  acceptPending = true;
  if (role === '--server') console.log(`READY ${identity.sid}`);
  const local = role === undefined ? useClient(name, false) : undefined;
  // A local client failure must not become unhandled while acceptance is pending.
  void local?.catch(() => {});
  const signalled = await new Promise<number>((resolve, reject) => {
    waitEvent.async(event, 60_000, (cause: Error | null, status: number) => (cause ? reject(cause) : resolve(status)));
  });
  assert.equal(signalled, 0, 'WaitForSingleObject did not signal the pending accept');
  assert(result(pipe, pending, Buffer.alloc(4), 0), `GetOverlappedResult: ${error()}`);
  acceptPending = false;

  const adoptedFd = openFd(pipe);
  assert(adoptedFd > 2, `Could not allocate a CRT file descriptor: ${adoptedFd}`);
  fd = adoptedFd;
  handle = undefined; // The descriptor in Node's runtime now owns the Win32 handle.
  server = new Socket({ fd, readable: true, writable: true });
  fd = undefined; // Node now owns the file descriptor.
  let stage = 'read';
  if (role === '--server') {
    setTimeout(() => {
      console.error(`Pipe owner still running at ${stage}: ${process.getActiveResourcesInfo().join(', ')}`);
    }, 8_000).unref();
  }
  assert.equal(String((await once(server, 'data', { signal: AbortSignal.timeout(10_000) }))[0]), 'a');
  stage = 'write';
  await new Promise<void>((resolve, reject) => server!.write('b', (cause) => (cause ? reject(cause) : resolve())));
  await local;
  stage = 'close';
  if (!server.closed) {
    const closed = once(server, 'close', { signal: AbortSignal.timeout(10_000) });
    server.destroy();
    await closed;
  }
  stage = 'exit';
  console.log('[windows-pipe-stream-probe] Node on Windows adopted an ACL-configured pipe and exchanged bytes');
} finally {
  server?.destroy();
  if (fd !== undefined) closeSync(fd);
  if (handle !== undefined) {
    if (acceptPending) {
      cancelIo(handle, pending);
      result(handle, pending, Buffer.alloc(4), 1);
    }
    closeHandle(handle);
  }
  if (event) closeHandle(event);
  koffi.free(pending);
  free(descriptor[0]);
}
