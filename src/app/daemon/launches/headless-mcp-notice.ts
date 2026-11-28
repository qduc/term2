import fs from 'node:fs';
import { loadMcpConfig } from '../../../tools/mcp/mcp-config.js';

/**
 * Prints the MCP config notices a headless run over the daemon would otherwise miss: the daemon's
 * MCP loader reports them to its own log. This reads the same files, read only, from the client,
 * and starts no server. Suppressed by `--quiet`, as in-process.
 */
export async function announceHeadlessMcpNotices(request: {
  readonly quiet?: boolean;
  readonly io: { readonly stderr: { write(text: string): unknown } };
}): Promise<void> {
  if (request.quiet) return;
  // The daemon reads the settings directory its client's environment names, so this does too.
  const settingsDir = process.env['TERM2_SETTINGS_DIR']?.trim();
  await loadMcpConfig({
    workspaceRoot: fs.realpathSync(process.cwd()),
    ...(settingsDir ? { settingsDir } : {}),
    onNote: (message) => request.io.stderr.write(`MCP: ${message}\n`),
  }).catch(() => undefined);
}
