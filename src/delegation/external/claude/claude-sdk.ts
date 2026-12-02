/**
 * The Claude Agent SDK, loaded only when the Claude executor launches or `term2 doctor claude` runs. Term2 does not ship
 * it: it is an optional peer dependency (docs/plans/subagents/claude-code-external-agent.md D-C6), installed by the user
 * beside Term2, so an npm install of Term2 carries neither the SDK's code (Anthropic's terms) nor its 400 MB bundled
 * binary, which Term2 never runs (it always passes the user's own `claude`). The version must match the pin exactly:
 * the launch canary and projections were probed against it.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export type ClaudeSdk = typeof import('@anthropic-ai/claude-agent-sdk');

/** Must equal `peerDependencies['@anthropic-ai/claude-agent-sdk']` in package.json (checked by the integration suite). */
export const CLAUDE_SDK_VERSION = '0.3.333';
const SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk';
// `--os=none` skips the SDK's optional platform package (its bundled Claude Code binary, 414 MB unpacked); npm 11
// ignores `--omit=optional` on a global install. An npm that does not know the flag installs the binary too, unused.
const REMEDY = `npm install -g ${SDK_PACKAGE}@${CLAUDE_SDK_VERSION} --os=none`;

export type ClaudeSdkLoad =
  | { readonly ok: true; readonly sdk: ClaudeSdk; readonly version: string; readonly location: string }
  | { readonly ok: false; readonly problem: 'missing' | 'version' | 'broken'; readonly reason: string };

let loading: Promise<ClaudeSdkLoad> | undefined;

/** Resolves, version-checks and imports the SDK once per process; a failed load is retried on the next call. */
export function loadClaudeSdk(): Promise<ClaudeSdkLoad> {
  loading ??= load().then((result) => {
    if (!result.ok) loading = undefined;
    return result;
  });
  return loading;
}

async function load(): Promise<ClaudeSdkLoad> {
  let entry: string;
  try {
    entry = createRequire(import.meta.url).resolve(SDK_PACKAGE);
  } catch {
    return {
      ok: false,
      problem: 'missing',
      reason: `The Claude Code executor needs ${SDK_PACKAGE} ${CLAUDE_SDK_VERSION}, which is not installed. Install it beside Term2 with \`${REMEDY}\` (--os=none skips its bundled Claude Code binary; Term2 runs your own \`claude\`).`,
    };
  }
  let version: unknown;
  try {
    version = (
      JSON.parse(readFileSync(path.join(path.dirname(entry), 'package.json'), 'utf8')) as { version?: unknown }
    ).version;
  } catch {
    version = undefined;
  }
  if (version !== CLAUDE_SDK_VERSION)
    return {
      ok: false,
      problem: 'version',
      reason: `The Claude Code executor needs ${SDK_PACKAGE} exactly ${CLAUDE_SDK_VERSION}, but ${
        typeof version === 'string' ? version : 'an unreadable version'
      } is installed (${path.dirname(entry)}). Install the tested version with \`${REMEDY}\`.`,
    };
  try {
    // The resolved file itself, so the code that runs is the one whose version was read.
    const sdk = (await import(pathToFileURL(entry).href)) as ClaudeSdk;
    if (typeof sdk.query !== 'function') throw new Error('it exports no query()');
    return { ok: true, sdk, version, location: path.dirname(entry) };
  } catch (error) {
    return {
      ok: false,
      problem: 'broken',
      reason: `${SDK_PACKAGE} ${CLAUDE_SDK_VERSION} at ${path.dirname(entry)} could not be loaded (${
        error instanceof Error ? error.message : String(error)
      }). Reinstall it with \`${REMEDY}\`.`,
    };
  }
}
