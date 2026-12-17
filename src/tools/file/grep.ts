import path from 'node:path';
import { z } from 'zod';
import { exec } from 'child_process';
import util from 'util';
import { trimOutput } from '../../shared/utils/output/output-trim.js';
import type { ScriptedToolDefinition, FormatCommandMessage } from '../types.js';
import { isReadPreApproved, isSessionReadGranted } from './read-access.js';
import type { FileReadAccessPort, NestedReadAccessPort } from '../access-port.js';
import type { ISettingsService } from '../../shared/service-interfaces.js';
import { resolveWorkspacePath, relaxedNumber } from '../utils.js';
import { grepGlobPathHint, looksLikeGlob } from './glob-path-hint.js';
import { expandHome } from '../workspace/path-identity.js';
import {
  getOutputText,
  isSuccessOutput,
  normalizeToolArguments,
  createBaseMessage,
  getCallIdFromItem,
  safeJsonParse,
} from '../format-helpers.js';

const execPromise = util.promisify(exec);

/** Context beyond this is a file read, not a search result. */
const GREP_MAX_CONTEXT_LINES = 10;
/** Upper bound on the direct-call line cap once context lines widen each match. */
const GREP_MAX_LINES_WITH_CONTEXT = 300;

const searchParametersSchema = z.object({
  pattern: z.string().describe('Uses normal JSON string escaping.'),
  path: z.string().describe('Directory or file to search; "." for the current directory.'),
  fixed_strings: z.boolean().optional().describe('Treat pattern as a literal string, not a regex.'),
  ignore_case: z.boolean().optional().describe('Case-insensitive search.'),
  include: z.string().optional().describe('Search only files matching this glob.'),
  exclude: z.string().optional().describe('Skip files matching this glob.'),
  no_ignore: z.boolean().optional().describe('Also search ignored files.'),
  context_lines: relaxedNumber
    .int()
    .min(0)
    .max(GREP_MAX_CONTEXT_LINES)
    .optional()
    .describe('Lines shown before and after each match, so the code around it needs no separate read.'),
});

export type SearchToolParams = z.infer<typeof searchParametersSchema>;

import { ExecutionContext } from '../execution-context.js';
import { executeFileSearch } from './file-search-shell.js';
import { isScriptedToolCall, resolveResultMaxBytesForCall } from '../../shared/utils/output/bound-tool-result.js';

let hasRg: boolean | null = null;
let hasRgRemote: boolean | null = null;

/**
 * Result cap for a grep issued from inside a script.
 *
 * Mirrors `SCRIPTED_GLOB_MAX_RESULTS`: the match list goes to the script, not
 * into model context, and a silently short list (or the mid-list "lines
 * trimmed" / trailing "lines exceed" prose) makes whatever the script
 * computes from it wrong. Same starting cap (50) as glob, so the same 100x
 * headroom applies.
 */
const SCRIPTED_GREP_MAX_RESULTS = 5_000;

function shellQuoteArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

// Local commands must not rely on the child shell's HOME: sandboxed or
// containerized shells can resolve `~` to a different user (for example
// /root). Remote commands intentionally leave it for the remote shell, whose
// home directory is not available to the local process.
/**
 * Name a search root inside the working directory relative to it. The command
 * runs in `cwd`, so both spellings reach the same directory, but the tool prints
 * the root on every match line: a scripted call arrives with its path bound to
 * an absolute one, and repeating the workspace prefix per match is pure cost.
 * A root outside `cwd` (or `~`) is left as given.
 */
function relativeToCwd(value: string, cwd: string, isRemote: boolean): string {
  const paths = isRemote ? path.posix : path;
  if (!paths.isAbsolute(value) || !paths.isAbsolute(cwd)) return value;
  const relative = paths.relative(cwd, value);
  if (relative === '') return '.';
  return relative === '..' || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative) ? value : relative;
}

function shellQuoteSearchPath(value: string, isRemote: boolean): string {
  if (!isRemote) {
    // The same spelling rule as the approval check (resolveWorkspacePath), so the searched path is the one approved.
    return shellQuoteArg(expandHome(value));
  }

  if (value === '~') {
    return value;
  }
  if (value.startsWith('~/')) {
    return `~/${shellQuoteArg(value.slice(2))}`;
  }
  return shellQuoteArg(value);
}

function expandBraces(pattern: string): string[] {
  const braceRegex = /\{([^}]+)\}/;
  const match = braceRegex.exec(pattern);
  if (!match) {
    return [pattern];
  }

  const [fullMatch, braceContent] = match;
  const options = braceContent.split(',');
  const prefix = pattern.slice(0, match.index);
  const suffix = pattern.slice(match.index + fullMatch.length);

  const results: string[] = [];
  for (const option of options) {
    const expanded = prefix + option + suffix;
    results.push(...expandBraces(expanded));
  }
  return results;
}

// ripgrep rejects patterns that can match a line terminator unless multiline
// mode is enabled. Models commonly express a cross-line regex as `\\n`, which
// reaches this function as the two characters backslash+n (and is interpreted
// by ripgrep as a line terminator). Enable multiline mode for those patterns so
// a valid search does not become a tool error.
function patternMayMatchLineTerminator(pattern: string): boolean {
  return (
    pattern.includes('\n') ||
    pattern.includes('\r') ||
    pattern.includes('\\n') ||
    pattern.includes('\\r') ||
    /\\x(?:0a|0d|\{0*[ad]\})/i.test(pattern) ||
    /\\u(?:000a|000d)/i.test(pattern)
  );
}

async function checkRgAvailability(executionContext?: ExecutionContext): Promise<boolean> {
  const isRemote = executionContext?.isRemote() ?? false;

  if (isRemote) {
    if (hasRgRemote !== null) return hasRgRemote;
    try {
      const sshService = executionContext?.getSSHService();
      if (!sshService) return false;
      await sshService.executeCommand('rg --version');
      hasRgRemote = true;
    } catch {
      hasRgRemote = false;
    }
    return hasRgRemote;
  } else {
    if (hasRg !== null) return hasRg;
    try {
      await execPromise('rg --version');
      hasRg = true;
    } catch {
      hasRg = false;
    }
    return hasRg;
  }
}

const buildGrepDescription = (globAvailable: boolean, orchestratorMode: boolean): string => {
  const fileListTool = globAvailable ? 'glob' : 'shell';
  const base =
    'Search file contents (regex; fixed_strings for literals). ' +
    `Not for finding files by name (inside run_code, use ${fileListTool === 'glob' ? 'tools.glob(...)' : 'shell'}). ` +
    'Returns up to 50 path:line:text matches (more from inside run_code). ' +
    'With context_lines, context lines read path-line-text and "--" separates groups.';
  if (!orchestratorMode) {
    return base;
  }
  return (
    'Search directly for a symbol, string, or pattern in the codebase. Uses normal JSON escaping. Regex mode is the default; use literal mode for exact fixed-string matching. ' +
    'Delegate broad or separable investigation when it provides meaningful context compression or specialization. ' +
    `Do NOT use this to list files by name (inside run_code, use ${
      fileListTool === 'glob' ? 'tools.glob(...)' : 'shell'
    }) or to explore relationships between files (inside run_code, use tools.code_context_search(...)). ` +
    'Returns up to 50 matches as path:line:matched_text (more from inside run_code), or a note if results are truncated. ' +
    'With context_lines, context lines read path-line-text and "--" separates groups.'
  );
};

export const createGrepToolDefinition = (
  deps: {
    executionContext?: ExecutionContext;
    orchestratorMode?: boolean;
    globAvailable?: boolean;
    allowOutsideWorkspace?: boolean;
    /** Root clients receive this handle-owned capability. */
    sessionAccess?: FileReadAccessPort;
    /** Isolated legacy protocol for nested tools only. */
    nestedCompatibility?: NestedReadAccessPort;
    /** YOLO (autoApproveMode 'always') read bypass. */
    settingsService?: ISettingsService;
    /** Overrides the host ripgrep probe so tests can pin either search lane. */
    hasRipgrep?: () => Promise<boolean>;
  } = {},
): ScriptedToolDefinition<typeof searchParametersSchema> => {
  const {
    executionContext,
    orchestratorMode = false,
    globAvailable = true,
    allowOutsideWorkspace = false,
    sessionAccess,
    nestedCompatibility,
    settingsService,
    hasRipgrep,
  } = deps;
  return {
    name: 'grep',
    description: buildGrepDescription(globAvailable, orchestratorMode),
    scriptedReturnShape:
      'string of "path:line: text" lines, or "No matches found."; a trailing "Note:" line when capped',
    scriptedReturnSchema: z.string(),
    parameters: searchParametersSchema,
    canRequireApproval: true,
    parallelSafe: true,
    argumentParsing: 'strict',
    // Read-only, but not necessarily in-bounds: `path` is passed through to a
    // shell `rg`/`grep -r` invocation, so an out-of-workspace path is an
    // unapproved filesystem read. Mirrors the glob tool's boundary check.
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

      const searchPath = params.path?.trim() || '.';
      if (process.platform === 'win32' && !executionContext?.isRemote()) {
        // The script bridge binds to a real path, while cwd may use an 8.3 alias.
        return !(await isReadPreApproved({
          path: searchPath,
          context,
          executionContext,
          sessionAccess,
          nestedCompatibility,
        }));
      }
      try {
        const cwd = executionContext?.getCwd() || process.cwd();
        const resolvedPath = resolveWorkspacePath(searchPath, cwd, { allowOutsideWorkspace: true });
        if (isSessionReadGranted(resolvedPath, cwd, context, { sessionAccess, nestedCompatibility })) {
          return false;
        }

        resolveWorkspacePath(searchPath, cwd);
        return false;
      } catch {
        return true;
      }
    },
    execute: async (params, context) => {
      const {
        pattern,
        path: searchPath,
        fixed_strings = false,
        ignore_case = false,
        include,
        exclude,
        no_ignore,
        context_lines = 0,
      } = params;

      // Validate pattern is not empty
      if (!pattern || pattern.trim() === '') {
        throw new Error('Search pattern cannot be empty. Please provide a valid search term.');
      }

      const useRg = hasRipgrep ? await hasRipgrep() : await checkRgAvailability(executionContext);
      const executable = useRg ? 'rg' : 'grep';
      const isRemote = executionContext?.isRemote() ?? false;
      const searchTarget = relativeToCwd(searchPath, executionContext?.getCwd() || process.cwd(), isRemote);

      // A scripted call is not protected by the 50-line default: the match
      // list goes to the script, not into model context, and a silently
      // short list (plus prose a script splitting on newlines would read as
      // another match) makes whatever the script computes from it wrong.
      // Same defect class as read_file/glob/code_context_search.
      const scripted = isScriptedToolCall(context);
      // Context lines widen each match into a group, so the direct cap grows
      // with them; the character cap still bounds what reaches the model.
      const limit = scripted
        ? SCRIPTED_GREP_MAX_RESULTS
        : Math.min(50 * (1 + 2 * context_lines), GREP_MAX_LINES_WITH_CONTEXT);
      // trimOutput also applies its own character cap independent of the
      // line count; a scripted call must not trip that secondary cap either,
      // so it gets the same larger byte budget the script's return value is
      // bound to one layer out. A direct call passes `undefined` here so it
      // falls back to the module trim config exactly as before this fix.
      const maxCharacters = scripted ? resolveResultMaxBytesForCall(context) : undefined;

      let args: string[];
      if (useRg) {
        args = ['--line-number', '--with-filename', '--no-heading', '--color=never'];
        if (ignore_case) args.push('--ignore-case');
        if (fixed_strings) args.push('--fixed-strings');
        if (!fixed_strings && patternMayMatchLineTerminator(pattern)) {
          args.push('--multiline');
        }
        if (no_ignore) args.push('--no-ignore');
        if (context_lines > 0) args.push('--context', String(context_lines));
        if (include) {
          const patterns = expandBraces(include);
          for (const pattern of patterns) {
            args.push('-g', pattern);
          }
        }
        if (exclude) {
          const patterns = expandBraces(exclude);
          for (const pattern of patterns) {
            args.push('-g', `!${pattern}`);
          }
        }
      } else {
        // Fallback to grep
        args = ['-r', '-n', '-H', '-I']; // -H: name the file even for a single-file path; -I to ignore binary
        if (ignore_case) args.push('-i');
        if (fixed_strings) args.push('-F');
        if (context_lines > 0) args.push(`-C${context_lines}`);
        if (include) {
          const patterns = expandBraces(include);
          for (const pattern of patterns) {
            args.push(`--include=${pattern}`);
          }
        }
        if (exclude) {
          const patterns = expandBraces(exclude);
          for (const pattern of patterns) {
            args.push(`--exclude=${pattern}`);
          }
        }
      }

      // Preserve the pattern as supplied, including regex syntax. Only POSIX
      // shell transport needs quoting; native Windows receives argument values.
      args.push('--', pattern);
      const command = [executable, ...args.map(shellQuoteArg), shellQuoteSearchPath(searchTarget, isRemote)].join(' ');
      const cwd = executionContext?.getCwd() || process.cwd();
      const sshService = executionContext?.getSSHService();

      const result = await executeFileSearch(
        command,
        [executable, ...args, expandHome(searchTarget).replace(/\\/g, '/')],
        { maxBuffer: 10 * 1024 * 1024, cwd, sshService },
      );

      if (result.exitCode === 1) {
        return 'No matches found.';
      }

      if (result.exitCode !== 0 && result.exitCode !== null) {
        const detail = result.stderr.trim() || `exit code ${result.exitCode}`;
        const regexHint =
          !fixed_strings && /regex parse error/i.test(detail)
            ? '\nThe pattern is a regular expression; pass fixed_strings: true for literal text or escape the metacharacters.'
            : '';
        const globHint =
          looksLikeGlob(searchPath) && /no such file|not found|cannot find/i.test(detail)
            ? grepGlobPathHint(searchPath, cwd)
            : '';
        throw new Error(`Search failed: ${detail}${regexHint}${globHint}`);
      }

      const filteredStdout = result.stdout;
      const trimmed = filteredStdout.trim();
      const lineCount = trimmed ? trimmed.split('\n').length : 0;
      const outputTrimmed = trimOutput(trimmed, limit, maxCharacters);

      if (lineCount > limit) {
        const contextHint = context_lines > 0 ? ', or use fewer context_lines' : '';
        return `${outputTrimmed}\n\nNote: ${lineCount} lines exceed the ${limit}-line limit. Narrow your search (pattern, path, or include)${contextHint}.`;
      }

      return outputTrimmed || 'No matches found.';
    },
    formatCommandMessage: formatGrepCommandMessage,
  };
};

const formatGrepCommandMessage: FormatCommandMessage = (item, index, toolCallArgumentsById) => {
  const parsedOutput = safeJsonParse(getOutputText(item));
  const rawItem = item?.rawItem ?? item;
  const lookupCallId = rawItem?.callId ?? rawItem?.id ?? item?.callId ?? item?.id ?? getCallIdFromItem(item);
  const fallbackArgs =
    lookupCallId && toolCallArgumentsById.has(lookupCallId) ? toolCallArgumentsById.get(lookupCallId) : null;
  const normalizedArgs = item?.rawItem?.arguments ?? item?.arguments;
  const args =
    normalizeToolArguments(normalizedArgs) ?? normalizeToolArguments(fallbackArgs) ?? parsedOutput?.arguments;
  const pattern = args?.pattern ?? '';
  const searchPath = args?.path ?? '.';
  const fixed_strings = args?.fixed_strings ?? false;

  const parts = [`grep "${pattern}"`, `"${searchPath}"`];

  if (fixed_strings) {
    parts.push('--fixed-strings');
  }

  if (args?.ignore_case === true) {
    parts.push('--ignore-case');
  }
  if (args?.include) {
    parts.push(`--include "${args.include}"`);
  }
  if (args?.exclude) {
    parts.push(`--exclude "${args.exclude}"`);
  }
  if (typeof args?.context_lines === 'number' && args.context_lines > 0) {
    parts.push(`--context ${args.context_lines}`);
  }

  const command = parts.join(' ');
  const output = parsedOutput?.output ?? getOutputText(item) ?? 'No output';
  const success = isSuccessOutput(output);

  return [
    createBaseMessage(item, index, 0, false, {
      command,
      output,
      success,
      toolName: 'grep',
      toolArgs: args,
    }),
  ];
};
