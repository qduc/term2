# External agents: delegation side

An external agent is another coding agent (Google Antigravity, `agy`) that runs a
Term2 subagent task in its own process and reports over the Agent Client
Protocol (ACP). This folder implements the session layer's port
(`session/external/external-agent-port.ts`) over ACP, inside containment. The
design and its rationale are
[docs/plans/subagents/acp-external-agents.md](../../../docs/plans/subagents/acp-external-agents.md);
this file states the interface the code keeps.

**Status.** Phase 1: built and tested, but nothing in the product creates a
runner yet. Phase 2's `external-launch.ts` will build the nested authority for
`run_subagent`. Until then the files are on the reachability allowlist.

## Files

| File | Exports | Job |
| --- | --- | --- |
| `acp-runner.ts` | `createAcpRunner(options): ExternalAgentRunner` | One contained process per run: environment allowlist, launch, ready deadline, newest-prompt tracking for steers, cancel, the shutdown ladder, placeholder bookkeeping. |
| `acp-session.ts` | `connectAcpSession`, `AcpFailure` | The only importer of `@agentclientprotocol/sdk` here. Translates ACP to port events and back; decides nothing. |
| `containment.ts` | `composeContainmentPolicy`, `containedCommand`, `controlLine`, `CONTROL_FD`, `prepareProfilePaths`, `probeContainment`, `ContainmentProfile` | The launch argv and the composed `srt` policy, the profile's prepared paths, the control-channel line, and the availability probe. |
| `containment-sweep.ts` | `ContainedRunStates`, `placeholderCandidates`, `placeholderDenies`, `writableRoots` | Admits a run only while no live run holds a placeholder it would share, records which paths may receive one, and removes them after a run, or on the next start after a crash. |
| `antigravity.ts` | `ANTIGRAVITY_CONTAINMENT`, `antigravityArgv`, `antigravitySessionMeta` | Facts about agy from the probes: its hosts, readable and writable data, protected configuration, argv and system-prompt `_meta`. |

## Runner contract

`createAcpRunner({profile, argv, policy, stateDirectory, env?, sessionMeta?, clientVersion, readyTimeoutMs?})`
returns `{ start(launch, host) }`. A run:

- Inherits only `PATH HOME USER LOGNAME SHELL LANG LC_* TERM TZ TERM2_TEST_OWNER`
  plus `options.env`. `srt`'s `TMPDIR`, where its proxy sockets go, is the
  run's own `<stateDirectory>/runs/<run id>`: it must not be shared (`srt`
  names a socket by PID, and every contained `srt` is PID 1), and every run's
  policy denies reading `runs/` except its own directory. The agent's `TMPDIR`
  (`CLAUDE_CODE_TMPDIR`, which `srt` hands on) is `external-<run id>` under
  the sandboxed shell's scratch root.
- When `launch.confined`, creates the profile's missing `prepare` paths, then
  waits (up to 15 min, cancellable) while another live run holds a
  placeholder one of its denies would share, reporting a `waiting` event once;
  see Placeholders. It refuses to start if a writable root of its policy
  contains `stateDirectory`, whose privacy the sockets and state rely on.
- When `launch.confined`, starts
  `setpriv --pdeathsig KILL -- unshare --user --map-current-user --pid --fork --kill-child --mount --mount-proc -- node srt -s policy.json --control-fd 3 -- <argv>`.
  The PID namespace takes the agent's whole tree with it, `setsid` children
  included; the parent-death signal takes the namespace with a killed Term2.
  Otherwise (supervised mode) it starts `argv` bare.
- Reports `session` once the ACP session is open (60 s deadline from spawn),
  then sends `launch.prompt`. `steer` and `continueAfterRefusal` send further
  prompts; only the newest prompt's end is reported, as `prompt_ended`.
- On `host.signal` abort: answers every pending permission or elicitation
  request `cancelled`, sends `session/cancel`, and reports `cancelled` when the
  prompt settles, or after 10 s.
- `close()` closes stdin and waits 5 s, sends SIGTERM to `srt` (the
  namespace's init; `unshare --fork` ignores SIGTERM) and waits 5 s, then
  SIGKILLs `unshare`. It first waits for a launch in progress, which gives up
  at its next step, so a run closed before it launched leaves no state file,
  directory or process. It resolves only after the launcher has exited, then
  sweeps the run's placeholders and ends `events`. It is idempotent.
- `grantNetwork(domains)` writes the recomposed policy to the control channel.

Permission answers pick the request's `allow_once` or `reject_once` option,
never an `*_always` one. What to answer is the host's `approve`; this folder
holds no approval policy.

## Policy

`composeContainmentPolicy` starts from `createSandboxRuntimeConfig`, the
sandboxed shell's policy, with the same read inputs. It replaces only the
network domain lists (the profile's hosts plus granted domains, `deniedDomains:
[]`, `strictAllowlist: true`), adds the profile's writable data directory,
denies writes to the profile's protected paths, and, when the workspace is
writable, denies the agent's workspace customisation roots (`.agents` and
friends) whether or not they exist.

## Placeholders

For each deny path missing under a writable root, `srt` mounts a 0-byte
read-only placeholder that the user sees in the real filesystem; it removes
them on a clean exit. Each run records its candidates in
`<stateDirectory>/<id>.json` before launch. After the launcher exits, or on the
next `createAcpRunner` for runs whose launcher is gone, a candidate is removed
only if it still looks like a placeholder (a 0-byte file without write bits, or
an empty directory) and no other live run shares its writable root. A real
`.agents` directory the user made stays.

`srt` reuses a deny path that exists, so a run must never rely on another run's
placeholder: that run's clean exit unlinks it. `ContainedRunStates.admit`
therefore checks, under `<stateDirectory>/admission.lock`, that none of the
run's denies (`placeholderDenies`) is at or under a live run's candidate, and
records the run's state in the same critical section; otherwise it polls until
that run's launcher exits. The sweeps take the same lock. A profile's `prepare`
paths (agy: empty `plugins` and `skills`, the Term2 profile file) are created
when missing so that runs sharing agy's data directory never wait on them.

## Tests

`tests/delegation/external/containment.integration.test.ts` (containment,
shutdown, cancel, placeholders) and
`tests/session/external/external-branch.integration.test.ts` (the session
branch) run the scripted agent `tests/fixtures/acp-agent/fake-acp-agent.mjs`
under the real launcher. Linux only.
