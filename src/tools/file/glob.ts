import { z } from 'zod';
import { exec } from 'child_process';
import util from 'util';
import path from 'path';
import { resolveWorkspacePath, relaxedNumber } from '../utils.js';
import type { ScriptedToolDefinition, FormatCommandMessage } from '../types.js';
import {
  getOutputText,
  normalizeToolArguments,
  createBaseMessage,
  getCallIdFromItem,
  isSuccessOutput,
} from '../format-helpers.js';
import { isReadPreApproved, isSessionReadGranted } from './read-access.js';
import type { FileReadAccessPort, NestedReadAccessPort } from '../access-port.js';
import type { ISettingsService } from '../../shared/service-interfaces.js';
import { resolveGlobSearchTarget } from './glob-target.js';
import { globGlobPathHint, looksLikeGlob } from './glob-path-hint.js';

const execPromise = util.promisify(exec);

const findFilesParametersSchema = z.object({
  pattern: z.string().describe('e.g. "*.ts", "src/**/*.ts".'),
  path: z.string().optional().describe('Default: current directory.'),
  max_results: relaxedNumber.int().positive().optional().describe('Default 50.'),
  no_ignore: z.boolean().optional().describe('Include ignored and hidden files (fd only).'),
});

export type FindFilesToolParams = z.infer<typeof findFilesParametersSchema>;

import { ExecutionContext } from '../execution-context.js';
import { executeFileSearch } from './file-search-shell.js';
import { isScriptedToolCall } from '../../shared/utils/output/bound-tool-result.js';

let hasFd: boolean | null = null;
let hasFdRemote: boolean | null = null;

/**
 * Result cap for a glob issued from inside a script.
 *
 * High enough that a script enumerating a source tree gets the whole tree,
 * while still bounding a pathological pattern.
 */
const SCRIPTED_GLOB_MAX_RESULTS = 5_000;

async function checkFdAvailability(executionContext?: ExecutionContext): Promise<boolean> {
  const isRemote = executionContext?.isRemote() ?? false;

  if (isRemote) {
    if (hasFdRemote !== null) return hasFdRemote;
    try {
      const sshService = executionContext?.getSSHService();
      if (!sshService) return false;
      await sshService.executeCommand('fd --version');
      hasFdRemote = true;
    } catch {
      hasFdRemote = false;
    }
    return hasFdRemote;
  } else {
    if (hasFd !== null) return hasFd;
    try {
      await execPromise('fd --version');
      hasFd = true;
    } catch {
      hasFd = false;
    }
    return hasFd;
  }
}

const formatFindFilesCommandMessage: FormatCommandMessage = (item, index, toolCallArgumentsById) => {
  const callId = getCallIdFromItem(item);
  const fallbackArgs = callId && toolCallArgumentsById.has(callId) ? toolCallArgumentsById.get(callId) : null;
  const normalizedArgs = item?.rawItem?.arguments ?? item?.arguments;
  const args = normalizeToolArguments(normalizedArgs) ?? normalizeToolArguments(fallbackArgs) ?? {};

  const pattern = args?.pattern ?? '';
  const searchPath = args?.path ?? '.';
  const maxResults = args?.max_results;

  const parts = [`glob "${pattern}"`];
  if (searchPath !== '.' && searchPath) {
    parts.push(`"${searchPath}"`);
  }
  if (maxResults) {
    parts.push(`--max ${maxResults}`);
  }

  const command = parts.join(' ');
  const output = getOutputText(item) || 'No output';
  const success = isSuccessOutput(output) && !output.startsWith('No files found');

  return [
    createBaseMessage(item, index, 0, false, {
      command,
      output,
      success,
      toolName: 'glob',
      toolArgs: args,
    }),
  ];
};

const GLOB_EMPTY_RESULT_DESCRIPTION = 'Ignored and hidden files are skipped unless no_ignore: true (fd only).';
const GLOB_DESCRIPTION =
  'Find workspace files by name or glob pattern. ' +
  'Not for content search (inside run_code, use tools.grep(...)). ' +
  'Returns up to max_results paths. ' +
  GLOB_EMPTY_RESULT_DESCRIPTION;
const GLOB_DESCRIPTION_OUTSIDE =
  'Find files anywhere on the filesystem by name or glob pattern. ' +
  'Not for content search (inside run_code, use tools.grep(...)). ' +
  'Returns up to max_results paths. ' +
  GLOB_EMPTY_RESULT_DESCRIPTION;

export const createFindFilesToolDefinition = (
  deps: {
    executionContext?: ExecutionContext;
    allowOutsideWorkspace?: boolean;
    forceFindFallback?: boolean;
    /** Root clients receive this handle-owned capability. */
    sessionAccess?: FileReadAccessPort;
    /** Isolated legacy protocol for nested tools only. */
    nestedCompatibility?: NestedReadAccessPort;
    /** YOLO (autoApproveMode 'always') read bypass. */
    settingsService?: ISettingsService;
  } = {},
): ScriptedToolDefinition<typeof findFilesParametersSchema> => {
  const {
    executionContext,
    allowOutsideWorkspace = false,
    forceFindFallback = false,
    sessionAccess,
    nestedCompatibility,
    settingsService,
  } = deps;
  return {
    name: 'glob',
    scriptedReturnShape: '{ paths: string[], total: number, truncated: boolean }, or an error string',
    // Successful scripted calls return this object; validation errors retain
    // the legacy string result, so both are part of the exact script contract.
    scriptedReturnSchema: z.union([
      z.object({ paths: z.array(z.string()), total: z.number(), truncated: z.boolean() }).strict(),
      z.string(),
    ]),
    description: allowOutsideWorkspace ? GLOB_DESCRIPTION_OUTSIDE : GLOB_DESCRIPTION,
    parameters: findFilesParametersSchema,
    canRequireApproval: true,
    parallelSafe: true,
    argumentParsing: 'strict',
    needsApproval: async (params, context) => {
      if (allowOutsideWorkspace) {
        return false;
      }

      // YOLO mode ('always') approves read-only operations without a prompt,
      // even outside the workspace. The shared tool wrapper applies the same
      // mode to mutating tools.
      if (settingsService?.get('shell.autoApproveMode') === 'always') {
        return false;
      }

      const { targetPath } = resolveGlobSearchTarget(params.pattern, params.path);
      if (process.platform === 'win32' && !executionContext?.isRemote()) {
        // The script bridge binds to a real path, while cwd may use an 8.3 alias.
        return !(await isReadPreApproved({
          path: targetPath,
          context,
          executionContext,
          sessionAccess,
          nestedCompatibility,
        }));
      }
      try {
        const cwd = executionContext?.getCwd() || process.cwd();
        const resolvedPath = resolveWorkspacePath(targetPath, cwd, { allowOutsideWorkspace: true });
        if (isSessionReadGranted(resolvedPath, cwd, context, { sessionAccess, nestedCompatibility })) {
          return false;
        }

        resolveWorkspacePath(targetPath, cwd);
        return false;
      } catch {
        return true;
      }
    },
    execute: async (params, context) => {
      const { pattern: rawPattern, path: searchPath, max_results, no_ignore } = params;

      if (!rawPattern || rawPattern.trim() === '') {
        return 'Error: Search pattern cannot be empty. Please provide a valid file name or glob pattern.';
      }

      // A scripted call is not protected by the 50-result default: the list
      // goes to the script, not into model context, and a silently short list
      // makes whatever the script computes from it wrong. Observed in the
      // field test: a script asked for every file under source/tools, received
      // 50 of 86, and reported the wrong longest file
      // (docs/plans/tools/run-code/code-mode-field-test.md).
      const limit = max_results ?? (isScriptedToolCall(context) ? SCRIPTED_GLOB_MAX_RESULTS : 50);
      const cwd = executionContext?.getCwd() || process.cwd();

      // When the pattern itself is an absolute path (e.g. "/data/llamacpp/models/run_*.sh"),
      // extract the directory as the search root and use only the basename as the glob pattern.
      const { pattern, targetPath, directChildrenOnly } = resolveGlobSearchTarget(rawPattern, searchPath);

      // The workspace boundary is enforced by needsApproval in the default mode.
      const absolutePath = resolveWorkspacePath(targetPath, cwd, { allowOutsideWorkspace: true });

      const useFd = forceFindFallback ? false : await checkFdAvailability(executionContext);
      const shellPath =
        process.platform === 'win32' && !executionContext?.isRemote() ? absolutePath.replace(/\\/g, '/') : absolutePath;
      const executable = useFd ? 'fd' : 'find';

      let args: string[];
      if (useFd) {
        args = ['--color=never', '--type', 'f'];
        const hasPathSegment = patternHasPathSegments(pattern);
        if (hasPathSegment) {
          args.push('--full-path', '--glob');
          // If the pattern doesn't start with wildcard, dot or slash, prepend **/ to match absolute/relative paths
          let adjustedPattern = pattern;
          if (!pattern.startsWith('*') && !pattern.startsWith('.') && !pattern.startsWith('/')) {
            adjustedPattern = `**/${pattern}`;
          }
          args.push(adjustedPattern);
        } else {
          args.push('--glob', pattern);
        }
        if (no_ignore) args.push('--no-ignore', '--hidden');
        if (directChildrenOnly) args.push('--max-depth', '1');
        args.push(shellPath);
      } else {
        const hasPathSegment = patternHasPathSegments(pattern);
        const matchArg = hasPathSegment ? '-path' : '-name';
        const matchPatterns = hasPathSegment
          ? expandGlobStarStar(pattern).map((variant) =>
              path.join(absolutePath, variant.replace(/\*+/g, '*')).replace(/\\/g, '/'),
            )
          : [pattern];
        const matchExpr = matchPatterns.flatMap((variant, index) => [...(index ? ['-o'] : []), matchArg, variant]);
        args = [
          shellPath,
          ...(directChildrenOnly ? ['-maxdepth', '1'] : []),
          '-type',
          'f',
          ...(matchPatterns.length === 1 ? matchExpr : ['(', ...matchExpr, ')']),
        ];
      }

      const command = [executable, ...args.map((arg) => `'${arg.replace(/'/g, "'\\''")}'`)].join(' ');
      const sshService = executionContext?.getSSHService();
      const result = await executeFileSearch(command, [executable, ...args], {
        maxBuffer: 10 * 1024 * 1024, // 10MB buffer
        cwd,
        sshService,
      });

      if (result.exitCode !== 0 && result.exitCode !== null) {
        const detail = result.stderr.trim() || `exit code ${result.exitCode}`;
        const globHint =
          searchPath && looksLikeGlob(searchPath) && /no such file|not found|cannot find|not a directory/i.test(detail)
            ? globGlobPathHint(searchPath, cwd)
            : '';
        throw new Error(`File search failed: ${detail}${globHint}`);
      }

      const trimmed = result.stdout.trim();
      const cleanedLines = trimmed
        ? trimmed
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => toRelative(line, absolutePath))
        : [];

      // A script gets fields, not prose. The text form signals "no matches" and
      // "results were capped" in sentences, which a script splitting on
      // newlines reads as more paths — the failure that made a model examine 33
      // of 51 files and miss the one it was asked for
      // (docs/plans/tools/run-code/code-mode-field-test.md).
      if (isScriptedToolCall(context)) {
        return {
          paths: cleanedLines.slice(0, limit),
          total: cleanedLines.length,
          truncated: cleanedLines.length > limit,
        };
      }

      if (!trimmed) {
        if (!useFd || no_ignore) {
          return `No files found matching pattern: ${pattern}`;
        }

        return (
          `No files found matching pattern: ${pattern}. ` +
          'The search respects .gitignore/.ignore and skips hidden files by default; ' +
          'retry with no_ignore: true to include ignored or hidden files.'
        );
      }

      let resultText = cleanedLines.slice(0, limit).join('\n');
      if (cleanedLines.length > limit) {
        resultText += `\n\nNote: Results limited to ${limit} files. Found ${cleanedLines.length} total matches. Use max_results parameter to see more.`;
      }

      return resultText;
    },
    formatCommandMessage: formatFindFilesCommandMessage,
  };
};

function patternHasPathSegments(pattern: string): boolean {
  return pattern.replace(/\\/g, '/').includes('/');
}

// Expand each globstar-slash (zero or more directories) into the find -path
// variants that can match it. find's `*` already crosses `/`, so each occurrence
// is either dropped (zero directories) or kept as `*/` (one or more directories,
// the `*` absorbing the rest). n occurrences give at most 2^n deduplicated variants.
function expandGlobStarStar(pattern: string): string[] {
  const segments = pattern.split('**/');
  let variants = [segments[0]];
  for (const segment of segments.slice(1)) {
    variants = variants.flatMap((prefix) => [prefix + segment, prefix + '*/' + segment]);
  }
  return [...new Set(variants)];
}

function toRelative(line: string, absolutePath: string): string {
  const normalized = line.replace(/\\/g, '/');
  if (normalized.startsWith('./')) return normalized.slice(2);
  const root = absolutePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const rel = path.posix.relative(root, normalized);
  return rel || normalized;
}
