import { readFileSync } from 'node:fs';
import type { ProtocolWelcomeResult } from '../../../protocol/client-api/client-api-schema.js';

// Capture once at startup. A later build can replace dist underneath a live daemon.
function readBuildId(): string | undefined {
  try {
    const receipt = new URL('../../../../.term2-build-provenance.json', import.meta.url);
    const { daemonBuildId } = JSON.parse(readFileSync(receipt, 'utf8'));
    if (typeof daemonBuildId === 'string' && /^[a-f0-9]{64}$/.test(daemonBuildId)) return daemonBuildId;
  } catch {
    // Source runs and older distributions may have no build receipt.
  }
  return undefined;
}

export const daemonBuildId = readBuildId();

// A built client can also retire a legacy daemon that predates build IDs.
export function buildMismatch(welcome: ProtocolWelcomeResult, clientVersion: string): string | undefined {
  if (welcome.daemonVersion !== clientVersion)
    return `the running term2 daemon is version ${welcome.daemonVersion} and this term2 is ${clientVersion}`;
  if (daemonBuildId && welcome.daemonBuildId !== daemonBuildId) {
    const running = welcome.daemonBuildId?.slice(0, 12) ?? 'unknown';
    const local = daemonBuildId.slice(0, 12);
    return `the running term2 daemon has a different build of ${clientVersion} (daemon ${running}, client ${local})`;
  }
  return undefined;
}
