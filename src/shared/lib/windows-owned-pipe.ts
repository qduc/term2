import { closeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Socket } from 'node:net';

// Specific pipe rights, not GENERIC_WRITE (which includes creating pipe instances).
const CLIENT_ACCESS = 0x0012_0083; // SYNCHRONIZE | READ_CONTROL | READ_ATTRIBUTES | WRITE_DATA | READ_DATA
const CLIENT_FLAGS = 0x4011_0000; // OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION
const LOCAL_TERM2_PIPE = /^\\\\\.\\pipe\\term2-[A-Za-z0-9_-]{1,128}$/u;

function loadNative() {
  if (process.platform !== 'win32') throw new Error('Windows named pipes are not available on this platform');
  const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi');
  const kernel = koffi.load('kernel32.dll');
  const security = koffi.load('advapi32.dll');
  const pointerOut = koffi.out(koffi.pointer('void', 2));
  return {
    koffi,
    createFile: kernel.func('__stdcall', 'CreateFileW', 'void *', [
      'str16',
      'uint32_t',
      'uint32_t',
      'void *',
      'uint32_t',
      'uint32_t',
      'void *',
    ]),
    lastError: kernel.func('__stdcall', 'GetLastError', 'uint32_t', []),
    close: kernel.func('__stdcall', 'CloseHandle', 'int', ['void *']),
    free: kernel.func('__stdcall', 'LocalFree', 'void *', ['void *']),
    process: kernel.func('__stdcall', 'GetCurrentProcess', 'void *', []),
    openToken: security.func('__stdcall', 'OpenProcessToken', 'int', ['void *', 'uint32_t', pointerOut]),
    tokenInfo: security.func('__stdcall', 'GetTokenInformation', 'int', [
      'void *',
      'int',
      'void *',
      'uint32_t',
      'void *',
    ]),
    ownerInfo: security.func('__stdcall', 'GetSecurityInfo', 'uint32_t', [
      'void *',
      'int',
      'uint32_t',
      pointerOut,
      'void *',
      'void *',
      'void *',
      pointerOut,
    ]),
    equalSid: security.func('__stdcall', 'EqualSid', 'int', ['void *', 'void *']),
    // Use the descriptor table inside node.exe, not a separately loaded CRT.
    openFd: koffi.load(null).func('uv_open_osfhandle', 'int', ['void *']),
  };
}

let binding: ReturnType<typeof loadNative> | undefined;

export class WindowsPipeOwnerMismatch extends Error {
  constructor() {
    super('The connected pipe does not belong to the current Windows account');
    this.name = 'WindowsPipeOwnerMismatch';
  }
}

/** Check the connected object, not its name or an advertisement that could have changed. */
function verifyOwner(native: ReturnType<typeof loadNative>, pipe: unknown): void {
  const token: unknown[] = [null];
  const descriptor: unknown[] = [null];
  const owner: unknown[] = [null];
  // TOKEN_USER holds a SID_AND_ATTRIBUTES followed by a SID of at most 68 bytes.
  const tokenUserCapacity = 128;
  const tokenUser = native.koffi.alloc('uint8_t', tokenUserCapacity);
  try {
    if (!native.openToken(native.process(), 8, token)) throw new Error(`OpenProcessToken: ${native.lastError()}`);
    if (!native.tokenInfo(token[0], 1, tokenUser, tokenUserCapacity, Buffer.alloc(4))) {
      throw new Error(`GetTokenInformation(TokenUser): ${native.lastError()}`);
    }
    const expected = native.koffi.decode(tokenUser, 'void *');
    const status = native.ownerInfo(pipe, 6, 1, owner, null, null, null, descriptor);
    if (status !== 0 || !owner[0] || !expected) throw new Error(`Could not read connected pipe owner (${status})`);
    if (!native.equalSid(owner[0], expected)) throw new WindowsPipeOwnerMismatch();
  } finally {
    if (descriptor[0]) native.free(descriptor[0]);
    if (token[0]) native.close(token[0]);
    native.koffi.free(tokenUser);
  }
}

/** Open a local Term2 pipe and yield a Node socket only after checking its owner SID. */
export function connectWindowsOwnedPipe(name: string): Socket {
  if (!LOCAL_TERM2_PIPE.test(name)) throw new Error('Expected a local Term2 Windows pipe name');
  const native = (binding ??= loadNative());
  const pipe = native.createFile(name, CLIENT_ACCESS, 0, null, 3, CLIENT_FLAGS, null);
  if (!pipe || native.koffi.address(pipe) === 0xffff_ffff_ffff_ffffn) {
    throw new Error(`CreateFileW for Windows pipe: ${native.lastError()}`);
  }
  let fd: number;
  try {
    verifyOwner(native, pipe);
    fd = native.openFd(pipe);
    if (fd < 0) throw new Error('Could not allocate a Node file descriptor for the Windows pipe');
  } catch (cause) {
    native.close(pipe);
    throw cause;
  }
  try {
    return new Socket({ fd, readable: true, writable: true });
  } catch (cause) {
    closeSync(fd);
    throw cause;
  }
}
