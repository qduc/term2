import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { access, mkdir, writeFile } from 'fs/promises';
import path from 'path';
import { isProtectedHookPath, isWorkspacePathPhysicallyInside, resolveWorkspacePath } from '../utils.js';
import { protectedWriteForFileTool } from '../workspace/protected-write-paths.js';
import { SANDBOX_TEMP_DIR } from '../../shared/utils/shell/temp-dir.js';
import type { ScriptedToolDefinition, FormatCommandMessage } from '../types.js';
import { TOOL_NAME_CREATE_FILE } from '../tool-names.js';
import type { ILoggingService, ISettingsService, ISSHService } from '../../shared/service-interfaces.js';
import type { FileEditAccessPort } from '../access-port.js';
import {
  getOutputText,
  isSuccessOutput,
  safeJsonParse,
  normalizeToolArguments,
  createBaseMessage,
} from '../format-helpers.js';
import { ExecutionContext } from '../execution-context.js';
import { introducedSyntaxError } from './result-context/index.js';
import { isScriptedToolCall } from '../../shared/utils/output/bound-tool-result.js';

const CREATE_FILE_DESCRIPTION =
  'Create a file (overwrite=true to replace one). To edit, use search_replace; inside run_code, use tools.search_replace(...).';

const createFileParametersSchema = z.object({
  path: z.string(),
  content: z.string(),
  overwrite: z.boolean().optional().default(false),
  confirmOverwriteCode: z.string().optional().describe('Code from a previous failed overwrite attempt.'),
});

export type CreateFileToolParams = z.infer<typeof createFileParametersSchema>;

type PendingOverwrite = {
  path: string;
  targetPath: string;
  content: string;
  code: string;
  createdAt: number;
};

const formatCreateFileCommandMessage: FormatCommandMessage = (item, index, _toolCallArgumentsById) => {
  const normalizedArgs = item?.rawItem?.arguments ?? item?.arguments;
  const args = normalizeToolArguments(normalizedArgs) ?? {};

  const filePath = args?.path ?? 'unknown';
  const command = `create_file "${filePath}"`;
  const rawOutput = getOutputText(item) || 'No output';

  // Backward compatibility: old outputs were JSON strings.
  const parsedOutput = rawOutput.startsWith('{') ? safeJsonParse(rawOutput) : undefined;
  const output =
    typeof parsedOutput?.message === 'string'
      ? parsedOutput.message
      : typeof parsedOutput?.error === 'string'
      ? parsedOutput.error
      : rawOutput;
  const success = typeof parsedOutput?.success === 'boolean' ? parsedOutput.success : isSuccessOutput(output);

  return [
    createBaseMessage(item, index, 0, false, {
      command,
      output,
      success,
      toolName: TOOL_NAME_CREATE_FILE,
      toolArgs: args,
    }),
  ];
};

export function createCreateFileToolDefinition(deps: {
  loggingService: ILoggingService;
  settingsService: ISettingsService;
  executionContext?: ExecutionContext;
  sessionAccess?: FileEditAccessPort;
}): ScriptedToolDefinition<typeof createFileParametersSchema> {
  const { loggingService, settingsService, executionContext, sessionAccess } = deps;
  const pendingOverwrites = new Map<string, PendingOverwrite>();
  const pendingOverwriteTtlMs = 10 * 60 * 1000;

  const purgeStalePendingOverwrites = (now = Date.now()) => {
    for (const [targetPath, pending] of pendingOverwrites.entries()) {
      if (now - pending.createdAt > pendingOverwriteTtlMs) {
        pendingOverwrites.delete(targetPath);
      }
    }
  };

  const fileExists = async (targetPath: string, sshService?: ISSHService) => {
    if (sshService) {
      try {
        await sshService.readFile(targetPath);
        return true;
      } catch {
        return false;
      }
    }

    try {
      await access(targetPath);
      return true;
    } catch {
      return false;
    }
  };

  return {
    name: TOOL_NAME_CREATE_FILE,
    description: CREATE_FILE_DESCRIPTION,
    scriptedReturnShape: '"Created <path>" | "Overwrote <path>" | "Error: \u2026" (approval denials reject)',
    effect: 'mutating',
    canRequireApproval: true,
    scriptedReturnSchema: z.string(),
    parameters: createFileParametersSchema,
    needsApproval: async (params) => {
      if (sessionAccess?.isReadOnly) return false;
      if (settingsService.get('shell.autoApproveMode') === 'always') {
        loggingService.security('create_file needsApproval: auto-approved in YOLO mode', {
          path: params.path,
        });
        return false;
      }
      if (protectedWriteForFileTool(TOOL_NAME_CREATE_FILE, params)) return true; // the floor, in off/auto/unattended
      try {
        const { path: filePath } = params;
        const cwd = executionContext?.getCwd() || process.cwd();
        const targetPath = resolveWorkspacePath(filePath, cwd, { allowOutsideWorkspace: true });
        const insideWorkspace = targetPath.startsWith(cwd + path.sep) || targetPath === cwd;
        const insideSandbox = targetPath === SANDBOX_TEMP_DIR || targetPath.startsWith(SANDBOX_TEMP_DIR + path.sep);
        const cwdInsideSandbox = cwd === SANDBOX_TEMP_DIR || cwd.startsWith(SANDBOX_TEMP_DIR + path.sep);
        const explicitlyInSandbox = path.isAbsolute(filePath) && insideSandbox;
        // The shared physical check is local-only; remote symlink state is not
        // visible through the local filesystem, so remote writes fail closed to
        // explicit approval instead of being auto-approved lexically.
        const isRemote = executionContext?.isRemote() ?? false;
        const physicallyInsideWorkspace =
          !isRemote &&
          !isProtectedHookPath(targetPath, cwd) &&
          ((insideWorkspace && (await isWorkspacePathPhysicallyInside(targetPath, cwd))) ||
            (!insideWorkspace &&
              insideSandbox &&
              (explicitlyInSandbox || !cwdInsideSandbox) &&
              (await isWorkspacePathPhysicallyInside(targetPath, SANDBOX_TEMP_DIR))));

        // Auto-approve only when both lexical and physical containment hold.
        // This prevents an in-workspace symlink from redirecting the write.
        return !physicallyInsideWorkspace && !sessionAccess?.allowsEdit(targetPath, cwd);
      } catch (_error) {
        // Outside workspace or other error => require approval
        return true;
      }
    },
    execute: async (params, context) => {
      if (sessionAccess?.isReadOnly) return 'Error: create_file is unavailable in a read-only session.';
      // A syntax error in what was just written comes back with the result, so no check run is needed to find it.
      const withSyntaxNote = async (message: string, filePath: string, written: string, local: boolean) => {
        if (isScriptedToolCall(context)) return message;
        const note = await introducedSyntaxError(filePath, undefined, written, { local });
        return note ? `${message}\n${note}` : message;
      };
      const enableFileLogging = settingsService.get('tools.logFileOperations');
      try {
        const { path: filePath, content, overwrite = false } = params;
        const cwd = executionContext?.getCwd() || process.cwd();
        // Standard modes enforce the workspace boundary in `needsApproval`;
        // YOLO deliberately reaches execute without a permission prompt.
        const targetPath = resolveWorkspacePath(filePath, cwd, { allowOutsideWorkspace: true });

        const sshService = executionContext?.getSSHService();
        const isRemote = executionContext?.isRemote() && !!sshService;

        purgeStalePendingOverwrites();

        if (enableFileLogging) {
          loggingService.debug(`File operation started: create_file`, {
            path: filePath,
            targetPath,
          });
        }

        const exists = await fileExists(targetPath, isRemote ? sshService : undefined);

        if (exists && !overwrite) {
          const code = randomBytes(3).toString('hex');
          pendingOverwrites.set(targetPath, {
            path: filePath,
            targetPath,
            content,
            code,
            createdAt: Date.now(),
          });

          return `Error: File already exists at ${filePath}. To overwrite, call create_file again with overwrite=true and confirmOverwriteCode=${code}.`;
        }

        if (exists && overwrite) {
          const pending = pendingOverwrites.get(targetPath);

          // Validate confirmation code only when one is explicitly provided
          // (i.e. completing the two-step flow). When overwrite=true is used
          // without a code, overwrite directly regardless of stale pending entries.
          const confirmCode = params.confirmOverwriteCode === 'undefined' ? undefined : params.confirmOverwriteCode;
          if (confirmCode) {
            if (!pending || confirmCode !== pending.code) {
              return `Error: No matching overwrite confirmation exists for ${filePath}.`;
            }
          }

          // Use pending content when completing the two-step flow, otherwise use provided content
          const contentToWrite = confirmCode && pending ? pending.content : content;

          const parentDir = path.dirname(targetPath);
          if (isRemote && sshService) {
            await sshService.mkdir(parentDir, { recursive: true });
            await sshService.writeFile(targetPath, contentToWrite);
          } else {
            await mkdir(parentDir, { recursive: true });
            await writeFile(targetPath, contentToWrite, { encoding: 'utf8' });
          }

          // Invalidate pending code after successful write
          pendingOverwrites.delete(targetPath);

          if (enableFileLogging) {
            loggingService.debug('File overwritten', { path: filePath });
          }

          return withSyntaxNote(`Overwrote ${filePath}`, filePath, contentToWrite, !isRemote);
        }

        if (!exists) {
          pendingOverwrites.delete(targetPath);
        }

        // Ensure parent directory exists
        const parentDir = path.dirname(targetPath);
        if (isRemote && sshService) {
          await sshService.mkdir(parentDir, { recursive: true });
          await sshService.writeFile(targetPath, content);
        } else {
          await mkdir(parentDir, { recursive: true });
          // Use 'wx' flag to fail if file exists
          await writeFile(targetPath, content, { encoding: 'utf8', flag: 'wx' });
        }

        sessionAccess?.recordCreatedFile(targetPath, cwd);

        if (enableFileLogging) {
          loggingService.debug('File created', { path: filePath });
        }

        return withSyntaxNote(`Created ${filePath}`, filePath, content, !isRemote);
      } catch (error: any) {
        if (enableFileLogging) {
          loggingService.error('File operation failed: create_file', {
            path: params.path,
            error: error.message || String(error),
          });
        }

        let errorMessage = error.message || String(error);
        if (error.code === 'EEXIST') {
          errorMessage = `Error: File already exists at ${params.path}. Use the overwrite confirmation flow to replace it.`;
        }

        return `Error: ${errorMessage}`;
      }
    },
    formatCommandMessage: formatCreateFileCommandMessage,
  };
}
