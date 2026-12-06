import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { createRequire } from 'node:module';

// Windows does not expose CREATE_SUSPENDED in Node's spawn API. This inert
// bootstrap waits for one byte; the host releases it only after assigning its
// process to the job. No shell or descendant can start before assignment.
const bootstrap = `
const { spawn } = require('node:child_process');
const [executable, ...args] = process.argv.slice(1);
process.stdin.once('data', (data) => {
  if (data[0] !== 1) { process.exitCode = 1; return; }
  process.stdin.pause();
  const savedNodeOptions = process.env.TERM2_INTERNAL_SHELL_NODE_OPTIONS;
  delete process.env.TERM2_INTERNAL_SHELL_NODE_OPTIONS;
  if (savedNodeOptions) process.env.NODE_OPTIONS = savedNodeOptions;
  const child = spawn(executable, args, { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
  child.once('error', (error) => { console.error(error.message); process.exitCode = 1; });
  child.once('exit', (code) => { process.exitCode = code ?? 1; });
});
process.stdin.once('end', () => { if (!process.stdin.destroyed) process.stdin.pause(); });
`;

const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const PROCESS_TERMINATE_AND_SET_QUOTA = 0x0101;

function loadKernel() {
  const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi');
  const kernel = koffi.load('kernel32.dll');
  const basic = koffi.struct({
    perProcessUserTimeLimit: 'int64_t',
    perJobUserTimeLimit: 'int64_t',
    limitFlags: 'uint32_t',
    minimumWorkingSetSize: 'size_t',
    maximumWorkingSetSize: 'size_t',
    activeProcessLimit: 'uint32_t',
    affinity: 'uintptr_t',
    priorityClass: 'uint32_t',
    schedulingClass: 'uint32_t',
  });
  const io = koffi.struct({ counters: koffi.array('uint64_t', 6) });
  const extended = koffi.struct({
    basic,
    io,
    processMemoryLimit: 'size_t',
    jobMemoryLimit: 'size_t',
    peakProcessMemoryUsed: 'size_t',
    peakJobMemoryUsed: 'size_t',
  });
  return {
    close: kernel.func('__stdcall', 'CloseHandle', 'int', ['void *']),
    create: kernel.func('__stdcall', 'CreateJobObjectW', 'void *', ['void *', 'str16']),
    setLimits: kernel.func('__stdcall', 'SetInformationJobObject', 'int', ['void *', 'int', 'void *', 'uint32_t']),
    openProcess: kernel.func('__stdcall', 'OpenProcess', 'void *', ['uint32_t', 'int', 'uint32_t']),
    assign: kernel.func('__stdcall', 'AssignProcessToJobObject', 'int', ['void *', 'void *']),
    terminate: kernel.func('__stdcall', 'TerminateJobObject', 'int', ['void *', 'uint32_t']),
    lastError: kernel.func('__stdcall', 'GetLastError', 'uint32_t', []),
    limitBytes: koffi.sizeof(extended),
    limitFlagsOffset: koffi.offsetof(basic, 'limitFlags'),
  };
}

let kernel: ReturnType<typeof loadKernel> | undefined;
const jobs = new WeakMap<ChildProcess, () => boolean>();

export function terminateWindowsShellJob(child: ChildProcess): boolean | undefined {
  return jobs.get(child)?.();
}

export function spawnWindowsShellJob(argv: [string, ...string[]], options: SpawnOptions): ChildProcess {
  const api = (kernel ??= loadKernel());
  const fail = (name: string) => {
    const message = `Windows could not start a managed shell process: ${name} failed (${api.lastError()}).`;
    return Object.assign(new Error(message), { stderr: message });
  };
  const job = api.create(null, null);
  if (!job) throw fail('CreateJobObjectW');
  let child: ChildProcess | undefined;
  try {
    const zero = Buffer.alloc(api.limitBytes);
    zero.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, api.limitFlagsOffset);
    if (!api.setLimits(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, zero, api.limitBytes)) {
      throw fail('SetInformationJobObject');
    }
    const env = { ...options.env };
    const nodeOptions = Object.entries(env).find(([name]) => name.toUpperCase() === 'NODE_OPTIONS')?.[1] ?? '';
    for (const name of Object.keys(env)) {
      if (['NODE_OPTIONS', 'TERM2_INTERNAL_SHELL_NODE_OPTIONS'].includes(name.toUpperCase())) delete env[name];
    }
    env.TERM2_INTERNAL_SHELL_NODE_OPTIONS = nodeOptions;
    child = spawn(process.execPath, ['-e', bootstrap, '--', ...argv], {
      ...options,
      env,
      windowsHide: true,
      shell: false,
    });
    if (!child.pid || !child.stdin) throw fail('CreateProcess');
    const processHandle = api.openProcess(PROCESS_TERMINATE_AND_SET_QUOTA, 0, child.pid);
    if (!processHandle) throw fail('OpenProcess');
    try {
      if (!api.assign(job, processHandle)) throw fail('AssignProcessToJobObject');
    } finally {
      api.close(processHandle);
    }
    jobs.set(child, () => Boolean(api.terminate(job, 1)));
    const managed = child;
    managed.once('exit', () => {
      jobs.delete(managed);
      api.close(job);
    });
    managed.stdin?.on('error', () => {});
    managed.stdin?.write(Buffer.of(1));
    return managed;
  } catch (error) {
    // An unassigned bootstrap never received permission to start the command.
    child?.on('error', () => {});
    child?.stdin?.destroy();
    child?.kill();
    api.close(job);
    throw error;
  }
}
