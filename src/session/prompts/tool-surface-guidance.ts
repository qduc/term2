/** Routing for file/search/web/edit tools, selected by whether run_code exists. */

export type ScriptEditorSurface = 'patch' | 'editors' | 'none';

const BARE_TOOLS_BLOCK = /\n*<tools>\n\{\{bare_tool_list\}\}\n\nAdditional tools may be available\.\n<\/tools>\n*/;
const BARE_FILE_PATHS_RULE = /^- Show file paths clearly when working with files\.\n/m;

const TOOL_RULES_LINE = /^\{\{bare_tool_rules\}\}\n/m;

/** Bare without its tool guidance: the instructions a chat may replace with its own. */
export function bareInstructionTemplate(content: string): string {
  return content.replace(BARE_TOOLS_BLOCK, '\n\n').replace(TOOL_RULES_LINE, '');
}

/** Bare's tool guidance alone, to follow instructions a chat supplied itself. */
export function renderBareToolGuidanceOnly(
  content: string,
  options: Parameters<typeof renderBareToolGuidance>[1],
): string {
  const tools = content.match(BARE_TOOLS_BLOCK)?.[0].trim() ?? '';
  return renderBareToolGuidance(`\n\n${tools}\n\n<rules>\n{{bare_tool_rules}}\n</rules>`, options)
    .replace(/<rules>\n<\/rules>/, '')
    .trim();
}

/** Render Bare's tool guidance from the same effective surface used by registration. */
export function renderBareToolGuidance(
  content: string,
  options: {
    fileReadEnabled: boolean;
    shellEnabled: boolean;
    backgroundShellEnabled?: boolean;
    editorSurface: ScriptEditorSurface;
    hasAdditionalTools?: boolean;
  },
): string {
  const { hasAdditionalTools = true } = options;
  const tools: string[] = [];
  const rules: string[] = [];
  if (options.fileReadEnabled) tools.push('- read_file: Read file contents');
  if (options.shellEnabled) {
    tools.push('- shell: Execute shell commands');
    rules.push('- Use shell for file operations like ls, rg, and find.');
  }
  if (options.backgroundShellEnabled) {
    rules.push(
      '- To wait for something (CI, a deploy, a slow command), start one background shell command that exits when the wait is over, say what you are waiting for, and end your turn: its exit wakes you. Make it exit on every final state (success, failure, cancelled, timeout), not only success. Never sleep or poll in the foreground.',
    );
  }
  if (options.fileReadEnabled) rules.push('- Use read_file to examine files instead of cat or sed.');
  if (options.editorSurface === 'editors') {
    tools.push(
      '- search_replace: Make precise edits to existing files using exact text replacement',
      '- create_file: Create files',
    );
    rules.push(
      "- Use search_replace for targeted changes. Match the tool's exact replacement schema.",
      '- Keep replacement matches short and unique; avoid including large unchanged regions.',
      '- Use create_file for new files.',
    );
  } else if (options.editorSurface === 'patch') {
    tools.push('- apply_patch: Apply patches to edit, create, or delete files');
    rules.push(
      '- Use apply_patch for targeted changes and new files. Match the patch format in its tool description.',
      '- Keep patches focused; avoid including large unchanged regions.',
    );
  }

  // Each extra response re-sends the whole history; models that issue one call
  // per response spent most of a task's input tokens on those round trips. Late in
  // repo tasks most of those responses were one edit or one check at a time
  // (docs/research/round-trips-2026-12-16.md).
  if (tools.length > 0) {
    rules.push(
      '- Issue independent reads, searches and shell calls together in one response.',
      '- Put edits to several files in one response, with the command that checks them. Run independent checks (tests, typecheck, lint, format) in one shell command, not one per response.',
    );
  }

  let rendered = content;
  if (BARE_TOOLS_BLOCK.test(rendered)) {
    const toolsBody = [
      ...(tools.length > 0 ? [tools.join('\n')] : []),
      ...(hasAdditionalTools ? ['Additional tools may be available.'] : []),
    ].join('\n\n');
    rendered = rendered.replace(BARE_TOOLS_BLOCK, toolsBody ? `\n\n<tools>\n${toolsBody}\n</tools>\n\n` : '\n\n');
  } else {
    rendered = rendered.replace('{{bare_tool_list}}', tools.join('\n'));
  }

  rendered =
    rules.length > 0
      ? rendered.replace('{{bare_tool_rules}}', rules.join('\n'))
      : rendered.replace(/\{\{bare_tool_rules\}\}\n?/, '');

  if (!options.fileReadEnabled && !options.shellEnabled && options.editorSurface === 'none') {
    rendered = rendered.replace(BARE_FILE_PATHS_RULE, '');
  }
  return rendered;
}
