'use client';

import { useMemo } from 'react';
import { ExternalLink, FileCode2, FilePlus2, FileText, Pencil, Search, Terminal, Trash2 } from 'lucide-react';
import {
  asNum,
  asStr,
  asStrArray,
  chipEntries,
  clamp,
  computeDiffLines,
  parseApplyPatchInput,
  parseReadFileOutput,
  parseToolArgs,
} from './tool-formats';
import {
  ChipRow,
  CodeBlock,
  DiffBlock,
  formatKeyLabel,
  HeroText,
  ParamChip,
  SmallCopyButton,
} from './tool-preview-shared';

export function ToolInputPreview({
  toolName,
  argumentsText,
  compact = false,
}: {
  toolName: string;
  argumentsText?: string;
  compact?: boolean;
}) {
  const args = useMemo(() => parseToolArgs(argumentsText), [argumentsText]);
  const diffLines = useMemo(() => computeDiffLines(toolName, args), [toolName, args]);

  if (!argumentsText) return null;

  if (!args) {
    return (
      <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-card bg-muted px-3 py-2 font-mono text-meta text-foreground">
        {argumentsText}
      </pre>
    );
  }

  // Shell command preview (bash is the same tool under an alias)
  if ((toolName === 'shell' || toolName === 'bash') && typeof args.command === 'string') {
    const metaChips: Array<{ label: string; value: string }> = [];
    if (typeof args.cwd === 'string' && args.cwd) metaChips.push({ label: 'cwd', value: args.cwd });
    if (typeof args.sandbox === 'string' && args.sandbox !== 'default') {
      metaChips.push({ label: 'sandbox', value: args.sandbox });
    }
    if (args.background === true) metaChips.push({ label: 'mode', value: 'background' });
    if (typeof args.timeout === 'number') metaChips.push({ label: 'timeout', value: `${args.timeout}ms` });
    return (
      <div className="space-y-1.5">
        <div className="overflow-hidden rounded-card border border-border bg-muted text-foreground">
          <div className="flex items-center justify-between border-b border-border px-3 py-1.5 text-meta text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <Terminal className="h-3 w-3 text-brand" />
              Shell command
            </span>
            <SmallCopyButton text={args.command} />
          </div>
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words px-3.5 py-2.5 font-mono text-meta">
            <span className="select-none text-brand">$ </span>
            {args.command}
          </pre>
        </div>
        {metaChips.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {metaChips.map((chip) => (
              <ParamChip key={chip.label} label={chip.label} value={chip.value} />
            ))}
          </div>
        )}
      </div>
    );
  }

  // Code outline preview
  if (toolName === 'read_code_outline' && typeof args.path === 'string') {
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <HeroText icon={<FileCode2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}>{args.path}</HeroText>
        <ParamChip label="view" value="outline" />
      </div>
    );
  }

  // File read preview
  if (
    (toolName === 'read_file' || toolName === 'view_file') &&
    (typeof args.path === 'string' || typeof args.file_path === 'string')
  ) {
    const filePath = String(args.path ?? args.file_path);
    const start =
      typeof args.start_line === 'number' ? args.start_line : typeof args.offset === 'number' ? args.offset : null;
    const end =
      typeof args.end_line === 'number'
        ? args.end_line
        : typeof args.limit === 'number' && start !== null
        ? start + args.limit - 1
        : null;
    if (compact && start === null && end === null) return null;
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="inline-flex items-center gap-1.5 rounded-control border border-border bg-card px-2.5 py-1 font-mono text-meta text-foreground">
          <FileCode2 className="h-3.5 w-3.5 text-muted-foreground" />
          {filePath}
        </span>
        {start !== null && <ParamChip label="lines" value={end !== null ? `${start}–${end}` : `from ${start}`} />}
      </div>
    );
  }

  // apply_patch: one card per file, split on *** Add/Update/Delete File headers
  if (toolName === 'apply_patch' && typeof args.patch === 'string') {
    const sections = parseApplyPatchInput(args.patch);
    if (sections) {
      return (
        <div className="space-y-2">
          {sections.map((section, i) => (
            <div key={i} className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-1.5 text-meta text-muted-foreground">
                {section.kind === 'created' ? (
                  <FilePlus2 className="h-3.5 w-3.5 text-success" />
                ) : section.kind === 'deleted' ? (
                  <Trash2 className="h-3.5 w-3.5 text-destructive" />
                ) : (
                  <Pencil className="h-3.5 w-3.5 text-brand-text" />
                )}
                <span className="font-mono text-foreground">{section.path}</span>
                <ParamChip label="action" value={section.kind} />
                {section.moveTo && <ParamChip label="move to" value={section.moveTo} />}
              </div>
              {section.lines.length > 0 && <DiffBlock lines={section.lines} />}
            </div>
          ))}
        </div>
      );
    }
  }

  // Edit / create diff preview
  if (diffLines) {
    const filePath =
      typeof args.path === 'string' ? args.path : typeof args.file_path === 'string' ? args.file_path : null;
    return (
      <div className="space-y-1.5">
        {filePath && !compact && (
          <div className="flex items-center gap-1.5 text-meta text-muted-foreground">
            <FileCode2 className="h-3.5 w-3.5 text-muted-foreground" />
            <span className="font-mono">{filePath}</span>
          </div>
        )}
        <DiffBlock lines={diffLines} />
      </div>
    );
  }

  // Grep / search preview
  if (
    (toolName === 'grep' || toolName === 'glob' || toolName === 'find_files' || toolName === 'code_context_search') &&
    typeof args.pattern === 'string'
  ) {
    const chips: Array<{ label: string; value: string }> = [];
    if (typeof args.path === 'string' && args.path) chips.push({ label: 'in', value: args.path });
    if (typeof args.glob === 'string' && args.glob) chips.push({ label: 'files', value: args.glob });
    if (typeof args.file_type === 'string' && args.file_type) chips.push({ label: 'type', value: args.file_type });
    if (args.case_insensitive === true) chips.push({ label: 'case', value: 'insensitive' });
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="inline-flex items-center gap-1.5 rounded-control border border-border bg-card px-2.5 py-1 font-mono text-meta text-foreground">
          <Search className="h-3.5 w-3.5 text-brand-text" />
          {args.pattern}
        </span>
        {chips.map((c) => (
          <ParamChip key={c.label} label={c.label} value={c.value} />
        ))}
      </div>
    );
  }

  // Web search / fetch
  if (toolName === 'web_fetch' && typeof args.url === 'string') {
    const safeHttpUrl = /^https?:\/\//i.test(args.url.trim()) ? args.url.trim() : null;
    return (
      <div className="flex flex-wrap items-center gap-2 text-meta">
        {safeHttpUrl ? (
          <a
            href={safeHttpUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 rounded-control border border-border bg-card px-2.5 py-1 font-mono text-brand-text hover:underline"
          >
            <span className="max-w-md truncate">{safeHttpUrl}</span>
            <ExternalLink className="h-3 w-3 shrink-0" />
          </a>
        ) : (
          <span className="inline-flex max-w-md truncate rounded-control border border-border bg-card px-2.5 py-1 font-mono text-foreground">
            {args.url}
          </span>
        )}
      </div>
    );
  }

  // Web search preview
  if (toolName === 'web_search' && typeof args.query === 'string') {
    return (
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <HeroText icon={<Search className="h-3.5 w-3.5 shrink-0 text-brand-text" />}>{asStr(args.query)}</HeroText>
          <ChipRow
            chips={chipEntries([
              ['site', asStr(args.site)],
              ['topic', asStr(args.topic)],
              ['days', asNum(args.days)],
              ['max results', asNum(args.maxResults)],
              ['range', asStr(args.timeRange)],
              ['language', asStr(args.language)],
              ['engines', asStr(args.engines)],
            ])}
          />
        </div>
        {asStrArray(args.includeDomains) && (
          <p className="text-meta text-muted-foreground">Include: {asStrArray(args.includeDomains)!.join(', ')}</p>
        )}
        {asStrArray(args.excludeDomains) && (
          <p className="text-meta text-muted-foreground">Exclude: {asStrArray(args.excludeDomains)!.join(', ')}</p>
        )}
      </div>
    );
  }

  // Code-context search preview (args are query_type/symbol/path, not pattern)
  if (toolName === 'code_context_search' && typeof args.query_type === 'string') {
    const hero = args.query_type === 'symbol' ? asStr(args.symbol) : asStr(args.path);
    if (hero) {
      return (
        <div className="flex flex-wrap items-center gap-1.5">
          <HeroText icon={<Search className="h-3.5 w-3.5 shrink-0 text-brand-text" />}>{hero}</HeroText>
          <ParamChip label="mode" value={args.query_type} />
          <ChipRow chips={chipEntries([['max results', asNum(args.max_results)]])} />
        </div>
      );
    }
  }

  // Script preview (run_code / run_agent_workflow): highlighted code + limits
  if ((toolName === 'run_code' || toolName === 'run_agent_workflow') && typeof args.code === 'string') {
    return (
      <div className="space-y-1.5">
        {asStr(args.description) && <p className="text-meta text-foreground">{asStr(args.description)}</p>}
        <CodeBlock code={args.code} language="javascript" />
        <ChipRow
          chips={chipEntries([
            ['timeout', asNum(args.timeout_ms) !== undefined ? `${asNum(args.timeout_ms)}ms` : undefined],
            [
              'inputs',
              args.inputs && typeof args.inputs === 'object'
                ? Object.keys(args.inputs as Record<string, unknown>).length
                : undefined,
            ],
            ['console', args.include_console === true ? 'included' : undefined],
          ])}
        />
      </div>
    );
  }

  // ask_user: questions with their options
  if (toolName === 'ask_user' && Array.isArray(args.questions)) {
    return (
      <div className="space-y-2">
        {args.questions.map((q, i) => {
          const question = q && typeof q === 'object' ? (q as Record<string, unknown>) : {};
          const options = Array.isArray(question.options) ? (question.options as Array<Record<string, unknown>>) : [];
          return (
            <div key={i} className="rounded-card border border-border bg-card p-3 text-meta">
              <p className="font-medium text-foreground">{asStr(question.question) ?? 'Question'}</p>
              {options.length > 0 && (
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {options.map((opt, j) =>
                    asStr(opt.description) ? (
                      <ParamChip key={j} label={asStr(opt.label) ?? 'option'} value={asStr(opt.description)!} />
                    ) : (
                      <span
                        key={j}
                        className="inline-flex items-center rounded-control border border-border bg-card px-2 py-0.5 font-mono text-meta text-foreground"
                      >
                        {asStr(opt.label) ?? 'option'}
                      </span>
                    ),
                  )}
                </div>
              )}
              {question.is_multi_select === true && <p className="mt-1.5 text-muted-foreground">Multi-select</p>}
            </div>
          );
        })}
      </div>
    );
  }

  // Delegation preview: subagent launches and mentor/orchestrator questions
  if (['run_subagent', 'run_subagent_async', 'run_explorer', 'ask_mentor', 'ask_orchestrator'].includes(toolName)) {
    const spec =
      args.agent_spec && typeof args.agent_spec === 'object' ? (args.agent_spec as Record<string, unknown>) : null;
    const body = asStr(args.task) ?? asStr(args.question) ?? asStr(spec?.goal);
    const hero = asStr(args.role) ?? (spec ? 'custom agent' : null);
    return (
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {hero && <ParamChip label="role" value={hero} />}
          <ChipRow
            chips={chipEntries([
              ['provider', asStr(args.provider)],
              ['model', asStr(args.model)],
              ['name', asStr(args.name) ?? asStr(spec?.name)],
            ])}
          />
        </div>
        {body && (
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-card bg-muted px-3 py-2 font-mono text-meta text-foreground">
            {clamp(body)}
          </pre>
        )}
      </div>
    );
  }

  // Background shell-job control tools: job/watch id + monitor options
  if (['get_shell_job', 'cancel_shell_job', 'monitor_shell_job', 'cancel_shell_monitor'].includes(toolName)) {
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <ChipRow
          chips={chipEntries([
            ['job', asStr(args.job_id)],
            ['watch', asStr(args.watch_id)],
            ['pattern', asStr(args.pattern)],
            ['stream', asStr(args.stream)],
            ['idle', asNum(args.idle_ms) !== undefined ? `${asNum(args.idle_ms)}ms` : undefined],
            ['notify limit', asNum(args.notify_limit)],
            ['once', args.once === true ? 'yes' : undefined],
          ])}
        />
      </div>
    );
  }

  // Persistent memory tools: id/query/scope hero, then title/summary/tags/content
  if (typeof toolName === 'string' && toolName.startsWith('memory_')) {
    const hero = asStr(args.id) ?? asStr(args.query);
    return (
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {hero && (
            <HeroText icon={<FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}>{hero}</HeroText>
          )}
          <ChipRow
            chips={chipEntries([
              ['scope', asStr(args.scope)],
              ['version', asNum(args.version)],
              ['max chars', asNum(args.maxChars)],
            ])}
          />
        </div>
        {(asStr(args.title) || asStr(args.summary) || asStrArray(args.tags)) && (
          <div className="rounded-card border border-border bg-card p-3 text-meta space-y-1">
            {asStr(args.title) && <p className="font-medium text-foreground">{asStr(args.title)}</p>}
            {asStr(args.summary) && <p className="text-muted-foreground">{asStr(args.summary)}</p>}
            {asStrArray(args.tags) && (
              <ChipRow chips={asStrArray(args.tags)!.map((t) => ({ label: 'tag', value: t }))} />
            )}
          </div>
        )}
        {asStr(args.content) && (
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-card bg-muted px-3 py-2 font-mono text-meta text-foreground">
            {clamp(args.content as string)}
          </pre>
        )}
      </div>
    );
  }

  // Session browser tools: id/query hero + kind/limit chips
  if (['session_list', 'session_search', 'session_read'].includes(toolName)) {
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        {(asStr(args.id) ?? asStr(args.query)) && (
          <HeroText icon={<Search className="h-3.5 w-3.5 shrink-0 text-brand-text" />}>
            {asStr(args.id) ?? asStr(args.query)}
          </HeroText>
        )}
        <ChipRow
          chips={chipEntries([
            ['limit', asNum(args.limit)],
            ['index', asNum(args.index)],
            ['from', asStr(args.from)],
            ['kinds', asStrArray(args.kinds)?.join(', ')],
          ])}
        />
      </div>
    );
  }

  // Goal tools
  if (toolName === 'propose_goal') {
    return (
      <div className="space-y-1.5 rounded-card border border-border bg-card p-3 text-meta">
        {asStr(args.outcome) && <p className="text-foreground">{asStr(args.outcome)}</p>}
        {asStr(args.successCriteria) && (
          <p className="text-muted-foreground">Criteria: {asStr(args.successCriteria)}</p>
        )}
      </div>
    );
  }
  if (toolName === 'goal_check') {
    return (
      <div className="space-y-1.5">
        {asStr(args.status) && <ParamChip label="status" value={args.status as string} />}
        {asStr(args.evidence) && (
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-card bg-muted px-3 py-2 font-mono text-meta text-foreground">
            {clamp(args.evidence as string)}
          </pre>
        )}
        {asStr(args.criteriaEvidence) && (
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-card bg-muted px-3 py-2 font-mono text-meta text-foreground">
            {clamp(args.criteriaEvidence as string)}
          </pre>
        )}
      </div>
    );
  }

  // Single-identifier tools: one hero chip instead of a KV table
  if (
    (toolName === 'activate_skill' || toolName === 'enter_worktree' || toolName === 'search_skills') &&
    asStr(args.name) !== undefined
  ) {
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <HeroText icon={<FileCode2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}>
          {asStr(args.name)}
        </HeroText>
      </div>
    );
  }
  if (toolName === 'search_skills' && asStr(args.query)) {
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <HeroText icon={<Search className="h-3.5 w-3.5 shrink-0 text-brand-text" />}>{asStr(args.query)}</HeroText>
      </div>
    );
  }
  if (toolName === 'exit_worktree') {
    return (
      <p className="text-meta text-muted-foreground">Exit the current worktree and return to the home workspace.</p>
    );
  }
  if (toolName === 'session_rollover') {
    return (
      <div className="space-y-1.5">
        {asStr(args.reason) && <ParamChip label="reason" value={args.reason as string} />}
        {asStr(args.brief) && (
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-card bg-muted px-3 py-2 font-mono text-meta text-foreground">
            {clamp(args.brief as string)}
          </pre>
        )}
      </div>
    );
  }
  if (toolName === 'discord_send') {
    return (
      <div className="space-y-1.5">
        <ChipRow
          chips={chipEntries([
            ['action', asStr(args.action)],
            ['request', asStr(args.requestId)],
            ['message', asStr(args.messageId)],
            ['emoji', asStr(args.emoji)],
          ])}
        />
        {asStr(args.text) && (
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-card bg-muted px-3 py-2 font-mono text-meta text-foreground">
            {clamp(args.text as string)}
          </pre>
        )}
      </div>
    );
  }
  if (toolName === 'list_models') {
    return (
      <ChipRow
        chips={chipEntries([
          ['view', asStr(args.view)],
          ['provider', asStr(args.provider)],
          ['query', asStr(args.query)],
          ['sort', asStr(args.sort)],
          ['limit', asNum(args.limit)],
          ['offset', asNum(args.offset)],
        ])}
      />
    );
  }
  if (toolName === 'configure_task_check_in') {
    return (
      <ChipRow
        chips={chipEntries([
          ['target', asStr(args.target)],
          ['enabled', args.enabled === true ? 'yes' : args.enabled === false ? 'no' : undefined],
          ['interval', asNum(args.interval_seconds) !== undefined ? `${asNum(args.interval_seconds)}s` : undefined],
          [
            'next check-in',
            asNum(args.next_check_in_seconds) !== undefined ? `${asNum(args.next_check_in_seconds)}s` : undefined,
          ],
        ])}
      />
    );
  }

  // Generic structured key-value view (no raw 1-line JSON blobs!)
  const entries = Object.entries(args).filter(([, value]) => value !== undefined && value !== null && value !== '');
  if (entries.length === 0) return null;

  return (
    <dl className="grid grid-cols-1 gap-2 rounded-card border border-border bg-card p-3 text-meta sm:grid-cols-[auto_1fr] sm:gap-x-4">
      {entries.map(([key, value]) => {
        const isMultiline = typeof value === 'string' && (value.includes('\n') || value.length > 100);
        const isComplex = typeof value === 'object';
        return (
          <div key={key} className="contents">
            <dt className="font-medium text-muted-foreground">{formatKeyLabel(key)}</dt>
            <dd className="min-w-0 text-foreground">
              {isComplex ? (
                <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-control bg-muted px-2.5 py-1.5 font-mono text-meta">
                  {JSON.stringify(value, null, 2)}
                </pre>
              ) : isMultiline ? (
                <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-control bg-muted px-2.5 py-1.5 font-mono text-meta">
                  {String(value)}
                </pre>
              ) : (
                <span className="break-words font-mono text-meta">{String(value)}</span>
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}
