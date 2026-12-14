'use client';
import { useId, useState } from 'react';
import { ChevronRight, MessageCircleQuestion, ShieldAlert, TriangleAlert } from 'lucide-react';
import type { InteractionResolveRequest, PendingInteraction, Term2SubagentIdentity } from '../../lib/term2/types';
import { describeCommand } from './CommandCard';
import { ToolInputPreview } from './ToolContent';
import { RememberFooter } from './RememberFooter';

const VARIANT_TITLE: Partial<Record<PendingInteraction['variant'], string>> = {
  folder_read: 'Allow reading this folder?',
  outside_workspace_edit: 'Allow an edit outside this folder?',
  denied_read: 'Allow reading a protected file?',
  docker_host_control: 'Allow control of Docker on this computer?',
  sandbox_network_access: 'Allow internet access?',
  post_execute: 'Approve what this command did?',
  max_turns: 'Keep going? It reached its turn limit',
  run_budget: 'Keep going? It reached its run budget',
};

/** Imperative verbs for an approval question ("Edit src/app.ts?"); describeCommand has the target. */
const TOOL_ASK: Record<string, string> = {
  read_file: 'Read',
  view_file: 'Read',
  grep: 'Search',
  glob: 'List',
  find_files: 'List',
  search_replace: 'Edit',
  apply_patch: 'Apply this patch to',
  create_file: 'Create',
  web_search: 'Search the web for',
  web_fetch: 'Fetch',
};

function parsedArgs(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The card's heading: what is being asked, as a plain question, not the tool's internal name. */
function approvalTitle(interaction: PendingInteraction): string {
  const { toolName, argumentsText } = interaction.descriptor;
  if (interaction.askUser) return 'A question for you';
  if (toolName === 'sandbox_network_access') {
    const { host, port } = parsedArgs(argumentsText);
    if (typeof host === 'string' && host) {
      const shownPort = typeof port === 'number' && port !== 443 && port !== 80 ? `:${port}` : '';
      return `Allow internet access to ${host}${shownPort}?`;
    }
  }
  const byVariant = VARIANT_TITLE[interaction.variant];
  if (byVariant) return byVariant;
  if (toolName === 'shell') return 'Run this command?';
  const verb = TOOL_ASK[toolName];
  if (verb) {
    const { target } = describeCommand({ callId: '', toolName, status: 'pending', argumentsText });
    return target ? `${verb} ${target}?` : `${verb}?`;
  }
  return `Allow ${toolName.replace(/_/g, ' ')}?`;
}

type Advisory = NonNullable<PendingInteraction['descriptor']['llmAdvisory']>;

const SAFETY_BLOCK = 'Blocked by safety heuristics';

/**
 * The session's approval review, shown as the TUI's approval prompt shows it: the reviewer's verdict,
 * its model and risk, and its reasoning. A system safety block arrives as reasoning text only.
 */
function AdvisoryNote({ advisory }: { advisory: Advisory }) {
  const blocked = advisory.reasoning.startsWith(SAFETY_BLOCK);
  const tone = blocked
    ? 'border-destructive-border bg-destructive-subtle text-foreground'
    : advisory.approved
      ? 'border-brand-border bg-brand-subtle text-brand-text'
      : 'border-warning-border bg-warning-subtle text-foreground';
  const title = blocked ? 'Safety check blocked this' : advisory.approved ? 'AI reviewer: looks safe' : 'AI reviewer: be careful';
  const meta = [blocked ? 'automated check' : advisory.model, advisory.riskLevel && `${advisory.riskLevel} risk`]
    .filter(Boolean)
    .join(' · ');
  return (
    <div aria-label="Approval review" className={`rounded-card border px-3.5 py-2.5 text-ui ${tone}`}>
      <p className="flex flex-wrap items-baseline gap-x-2">
        <span className="font-medium">{title}</span>
        {meta && <span className="text-meta opacity-70">{meta}</span>}
      </p>
      <p className="mt-1 whitespace-pre-wrap break-words opacity-90">{advisory.reasoning}</p>
    </div>
  );
}

export function InteractionPanel({
  interaction,
  recovered,
  subagent,
  onResolve,
  disabled,
  shellSandboxNotice,
}: {
  interaction: PendingInteraction;
  recovered?: boolean;
  /** Set when the pending interaction belongs to a child run. */
  subagent?: Term2SubagentIdentity;
  onResolve: (request: InteractionResolveRequest) => void;
  disabled?: boolean;
  /** Machine fact for a shell card. It does not change the choice. */
  shellSandboxNotice?: string | null;
}) {
  const [answer, setAnswer] = useState('');
  const [rejectionReason, setRejectionReason] = useState('');
  const [busy, setBusy] = useState(false);
  const questionId = useId();
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const submit = async (value: string, approvalAnswer?: string) => {
    const snapshot = { interactionId: interaction.interactionId, revision: interaction.revision };
    setBusy(true);
    try {
      await onResolve({
        ...snapshot,
        answer: value,
        ...(approvalAnswer === undefined ? {} : { approvalAnswer }),
        ...(interaction.kind === 'tool_approval' && rejectionReason ? { rejectionReason } : {}),
      });
    } finally {
      setBusy(false);
    }
  };
  if (recovered)
    return (
      <section
        role="alert"
        className="t2-enter flex gap-3 rounded-card border border-warning-border bg-warning-subtle p-4 text-ui text-foreground"
      >
        <TriangleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
        <div>
          <h2 className="font-medium">Interaction recovered after restart</h2>
          <p className="mt-0.5 text-foreground">
            This interaction cannot be answered. Reload the session to continue safely.
          </p>
        </div>
      </section>
    );
  const askUser = interaction.askUser;
  const question = askUser?.questions[askUser.currentQuestionIndex];
  const multiSelect = question?.multiSelect === true;
  const toggleOption = (optionIndex: number) =>
    setSelected((previous) => {
      const next = new Set(previous);
      if (!next.delete(optionIndex)) next.add(optionIndex);
      return next;
    });
  // A multi-select answer is a JSON array of the chosen labels, in option order. The gateway validates
  // it on the `custom` choice. The TUI sends the same shape (a JSON array of labels) but orders it by
  // click order and allows an empty submit; the web orders by option and requires at least one.
  const submitSelection = () => {
    if (!question || selected.size === 0) return;
    const labels = question.options.filter((_, optionIndex) => selected.has(optionIndex)).map((option) => option.label);
    void submit('custom', JSON.stringify(labels));
  };
  const display = interaction.descriptor.display;
  // An external agent (Antigravity) is named, as the TUI names it; a native child is its role.
  const external = interaction.descriptor.agentName !== 'assistant' ? interaction.descriptor.agentName : undefined;
  const asker = external
    ? `Asked by ${external}${subagent ? ` (${subagent.role})` : ''}`
    : subagent && `Asked by the ${subagent.role} subagent`;
  const primaryChoiceId = interaction.choices.find((choice) => !choice.destructive)?.id;
  const HeaderIcon = askUser ? MessageCircleQuestion : ShieldAlert;
  const field = 'min-w-0 flex-1 basis-full rounded-control sm:basis-0 border border-input bg-card px-3 py-1.5 text-ui outline-none transition-colors placeholder:text-muted-foreground focus:border-brand focus:ring-2 focus:ring-ring';
  const secondaryButton = 'rounded-control border border-input bg-card px-3.5 py-1.5 text-ui font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50';
  const primaryButton = 'rounded-control bg-primary px-3.5 py-1.5 text-ui font-medium text-primary-foreground transition-colors hover:opacity-90 disabled:opacity-50';
  const destructiveButton = 'rounded-control border border-input bg-card px-3.5 py-1.5 text-ui font-medium text-destructive transition-colors hover:border-destructive-border hover:bg-destructive-subtle disabled:opacity-50';
  return (
    <section
      aria-labelledby="term2-interaction-heading"
      className="t2-enter overflow-hidden rounded-card border border-border bg-card shadow-popover ring-1 ring-warning-border"
    >
      <div className="flex items-center gap-3 px-4 pt-4">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-control bg-warning-subtle text-warning">
          <HeaderIcon aria-hidden className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 id="term2-interaction-heading" className="break-words font-medium text-foreground">
            {approvalTitle(interaction)}
          </h2>
          {(display?.warning || asker) && (
            <p className="mt-0.5 text-ui text-muted-foreground">{display?.warning || asker}</p>
          )}
          {shellSandboxNotice && interaction.descriptor.toolName === 'shell' && (
            <p
              role="alert"
              className="mt-2 rounded-control border border-warning-border bg-warning-subtle px-2.5 py-1.5 text-meta text-foreground"
            >
              {shellSandboxNotice}
            </p>
          )}
        </div>
      </div>
      <div aria-label="Interaction details" className="space-y-2 px-4 pt-3 text-ui">
        {display?.command && (
          <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-card bg-muted px-3.5 py-2.5 font-mono text-meta text-foreground">
            <span className="select-none text-brand">$ </span>
            {display.command}
          </pre>
        )}
        {(display?.target || display?.scope || interaction.descriptor.deniedRead) && (
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-ui">
            {display?.target && (
              <>
                <dt className="text-muted-foreground">Target</dt>
                <dd className="min-w-0 break-words font-mono text-meta">{display.target}</dd>
              </>
            )}
            {display?.scope && (
              <>
                <dt className="text-muted-foreground">Scope</dt>
                <dd className="min-w-0 break-words">{display.scope}</dd>
              </>
            )}
            {interaction.descriptor.deniedRead && (
              <>
                <dt className="text-muted-foreground">Denied path</dt>
                <dd className="min-w-0 break-words font-mono text-meta">
                  {interaction.descriptor.deniedRead.displayPath}
                </dd>
                <dt className="text-muted-foreground">Denied parent</dt>
                <dd className="min-w-0 break-words font-mono text-meta">
                  {interaction.descriptor.deniedRead.displayParent}
                </dd>
                <dt className="text-muted-foreground">Sensitive read</dt>
                <dd>{interaction.descriptor.deniedRead.sensitive ? 'Yes' : 'No'}</dd>
              </>
            )}
          </dl>
        )}
        {interaction.descriptor.llmAdvisory && <AdvisoryNote advisory={interaction.descriptor.llmAdvisory} />}
        {interaction.descriptor.argumentsText &&
          (display?.command ? (
            <details className="group/args">
              <summary className="flex cursor-pointer list-none items-center gap-1 text-meta text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
                <ChevronRight aria-hidden className="h-3 w-3 transition-transform group-open/args:rotate-90" />
                Details
              </summary>
              <p className="mt-1.5 text-meta text-muted-foreground">
                Tool <span className="font-mono">{interaction.descriptor.toolName}</span>
              </p>
              <pre
                aria-label="Interaction arguments"
                className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-card bg-muted px-3 py-2.5 font-mono text-meta"
              >
                {interaction.descriptor.argumentsText}
              </pre>
            </details>
          ) : (
            <div className="space-y-2" aria-label="Interaction arguments">
              {/* The heading already names the host; its table would repeat it. */}
              {interaction.descriptor.toolName !== 'sandbox_network_access' && (
                <ToolInputPreview
                  toolName={interaction.descriptor.toolName}
                  argumentsText={interaction.descriptor.argumentsText}
                />
              )}
              <details className="group/args">
                <summary className="flex cursor-pointer list-none items-center gap-1 text-meta text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
                  <ChevronRight aria-hidden className="h-3 w-3 transition-transform group-open/args:rotate-90" />
                  Details
                </summary>
                <p className="mt-1.5 text-meta text-muted-foreground">
                  Tool <span className="font-mono">{interaction.descriptor.toolName}</span>
                </p>
                <pre className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-card bg-muted px-3 py-2.5 font-mono text-meta">
                  {interaction.descriptor.argumentsText}
                </pre>
              </details>
            </div>
          ))}
      </div>
      {askUser && (
        <div className="px-4 pt-3">
          {askUser.questions.length > 1 && (
            <p className="mb-1 text-meta font-medium text-brand-text">
              Question {askUser.currentQuestionIndex + 1} of {askUser.questions.length}
            </p>
          )}
          <p id={questionId} className="font-medium text-foreground">
            {question?.question}
          </p>
          <div
            className="mt-2.5 flex flex-wrap gap-2"
            role={multiSelect ? 'group' : undefined}
            aria-labelledby={multiSelect ? questionId : undefined}
          >
            {multiSelect
              ? question?.options.map((option, optionIndex) => (
                  <label
                    key={optionIndex}
                    title={option.description}
                    className="inline-flex cursor-pointer items-start gap-2 rounded-control border border-input px-3 py-2 text-ui transition-colors hover:bg-accent has-[:checked]:border-brand-border has-[:checked]:bg-brand-subtle"
                  >
                    <input
                      type="checkbox"
                      className="mt-0.5 accent-brand"
                      checked={selected.has(optionIndex)}
                      disabled={disabled || busy}
                      onChange={() => toggleOption(optionIndex)}
                    />
                    <span>
                      <span className="block font-medium">{option.label}</span>
                      {option.description && (
                        <span className="block text-meta text-muted-foreground">{option.description}</span>
                      )}
                    </span>
                  </label>
                ))
              : question?.options.map((option, optionIndex) => (
                  <button
                    type="button"
                    key={optionIndex}
                    title={option.description}
                    className={`${secondaryButton} text-left`}
                    disabled={disabled || busy}
                    onClick={() => void submit(`option:${optionIndex}`)}
                  >
                    <span className="block">{option.label}</span>
                    {option.description && (
                      <span className="mt-0.5 block text-meta font-normal text-muted-foreground">
                        {option.description}
                      </span>
                    )}
                  </button>
                ))}
          </div>
        </div>
      )}
      {!askUser && interaction.choices.some((choice) => choice.id === 'remember') ? (
        <RememberFooter
          choices={interaction.choices}
          disabled={disabled || busy}
          rejectionReason={rejectionReason}
          onRejectionReason={setRejectionReason}
          onSubmit={(value, approvalAnswer) => void submit(value, approvalAnswer)}
        />
      ) : (
      <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-border bg-muted px-4 py-3">
        {interaction.kind === 'tool_approval' && (
          <input
            aria-label="Optional rejection reason"
            className={field}
            value={rejectionReason}
            onChange={(event) => setRejectionReason(event.target.value.slice(0, 2048))}
            placeholder="Reason for rejecting (optional)"
            disabled={disabled || busy}
          />
        )}
        {askUser && (
          <>
            <input
              aria-label="Custom answer"
              className={field}
              value={answer}
              onChange={(event) => setAnswer(event.target.value.slice(0, 16384))}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && answer.trim() && !disabled && !busy) {
                  event.preventDefault();
                  void submit('custom', answer);
                }
              }}
              placeholder="Or type your own answer…"
              disabled={disabled || busy}
            />
            <button
              type="button"
              className={primaryButton}
              disabled={disabled || busy || !answer.trim()}
              onClick={() => void submit('custom', answer)}
            >
              Send
            </button>
            {multiSelect && (
              <button
                type="button"
                className={primaryButton}
                disabled={disabled || busy || selected.size === 0}
                onClick={submitSelection}
              >
                Submit answer
              </button>
            )}
            {interaction.choices
              .filter((choice) => choice.id === 'decline' || choice.id === 'cancel')
              .map((choice) => (
                <button
                  type="button"
                  key={choice.id}
                  className={destructiveButton}
                  disabled={disabled || busy}
                  onClick={() => void submit(choice.id)}
                >
                  {choice.label}
                </button>
              ))}
          </>
        )}
        {!askUser && (
          <div className="ml-auto flex flex-wrap gap-2">
            {interaction.choices.map((choice) => (
              <button
                type="button"
                key={choice.id}
                title={choice.description}
                className={
                  choice.destructive ? destructiveButton : choice.id === primaryChoiceId ? primaryButton : secondaryButton
                }
                disabled={disabled || busy}
                onClick={() => void submit(choice.id)}
              >
                {choice.label}
              </button>
            ))}
          </div>
        )}
      </div>
      )}
    </section>
  );
}
