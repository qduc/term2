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
const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi');
const kernel = koffi.load('kernel32.dll');
const advapi = koffi.load('advapi32.dll');
const nodeRuntime = koffi.load(null);
const attributes = koffi.struct({ length: 'uint32_t', descriptor: 'void *', inherit: 'int' });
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
const error = kernel.func('__stdcall', 'GetLastError', 'uint32_t', []);
const closeHandle = kernel.func('__stdcall', 'CloseHandle', 'int', ['void *']);
// A separately loaded CRT has a different descriptor table than node.exe.
const openFd = nodeRuntime.func('uv_open_osfhandle', 'int', ['void *']);

const sid = execFileSync(
  'powershell.exe',
  ['-NoProfile', '-NonInteractive', '-Command', '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value'],
  { encoding: 'utf8', windowsHide: true, timeout: 10_000 },
).trim();
assert.match(sid, /^S-1-\d+(?:-\d+)+$/u);
const descriptor = [null];
assert(decodeSddl(`O:${sid}D:P(A;;GA;;;${sid})`, 1, descriptor, null), `Security descriptor: ${error()}`);

const name = `\\\\.\\pipe\\term2-ci-probe-${randomUUID()}`;
let handle: unknown;
let fd: number | undefined;
let server: Socket | undefined;
let client: Socket | undefined;
// x64 OVERLAPPED, pinned until the connect result has been collected.
const pending = Buffer.alloc(32);
try {
  const pipe = createPipe(name, 0x4008_0003, 0x8, 1, 4096, 4096, 0, {
    length: koffi.sizeof(attributes),
    descriptor: descriptor[0],
    inherit: 0,
  }); // OVERLAPPED | FIRST_PIPE_INSTANCE | DUPLEX, REJECT_REMOTE_CLIENTS
  assert(pipe && koffi.address(pipe) !== 0xffff_ffff_ffff_ffffn, `CreateNamedPipeW: ${error()}`);
  handle = pipe;
  assert(!accept(pipe, pending) && error() === 997, 'Expected a pending accept before opening the client');
  client = connect(name);
  const signal = AbortSignal.timeout(10_000);
  await once(client, 'connect', { signal });
  assert(result(pipe, pending, Buffer.alloc(4), 1), `GetOverlappedResult: ${error()}`);

  const adoptedFd = openFd(pipe);
  assert(adoptedFd > 2, `Could not allocate a CRT file descriptor: ${adoptedFd}`);
  fd = adoptedFd;
  handle = undefined; // The descriptor in Node's runtime now owns the Win32 handle.
  server = new Socket({ fd, readable: true, writable: true });
  fd = undefined; // Node now owns the file descriptor.
  const request = once(server, 'data', { signal });
  client.write('a');
  assert.equal(String((await request)[0]), 'a');
  const response = once(client, 'data', { signal });
  server.write('b');
  assert.equal(String((await response)[0]), 'b');
  console.log('[windows-pipe-stream-probe] Node on Windows adopted an ACL-configured pipe and exchanged bytes');
} finally {
  client?.destroy();
  server?.destroy();
  if (fd !== undefined) closeSync(fd);
  if (handle !== undefined) closeHandle(handle);
  free(descriptor[0]);
}
