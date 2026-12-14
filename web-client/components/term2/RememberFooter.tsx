'use client';
import { useEffect, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { PendingInteraction } from '../../lib/term2/types';

type Choice = PendingInteraction['choices'][number];
type Scope = 'session' | 'project';

const RULE_PREFIX = 'rule:';
const button =
  'inline-flex items-center gap-2 rounded-control px-3.5 py-1.5 text-ui font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40';
const filled = `${button} bg-primary text-primary-foreground hover:opacity-90`;
const outline = `${button} border border-input bg-card text-foreground hover:bg-accent`;
const quietDanger = `${button} text-destructive hover:bg-destructive-subtle`;
const kbdClass = 'rounded-sm border border-current px-1 font-mono text-meta opacity-60';

function isTyping(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
}

/** Enter on a focused button or link is that control's own click; a hotkey must not take it over. */
function isActivating(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.closest('button, a[href], [role="radio"]') !== null;
}

/**
 * The approval footer for a prompt that can remember what it allows: a checklist of the commands the prompt
 * covers, a session/project scope, and Allow once as the one filled button. Remembering sends the chosen
 * `docker-rule-<scope>:<rules>` grant as the `remember` answer's approvalAnswer; the host checks it against the
 * grants the request offered. Ticking nothing leaves only Allow once, so nothing is remembered by accident.
 */
export function RememberFooter({
  choices,
  disabled,
  rejectionReason,
  onRejectionReason,
  onSubmit,
}: {
  choices: Choice[];
  disabled: boolean;
  rejectionReason: string;
  onRejectionReason: (value: string) => void;
  /** `approvalAnswer` is the grant id for `remember`. */
  onSubmit: (answer: string, approvalAnswer?: string) => void;
}) {
  const rules = choices.filter((choice) => choice.id.startsWith(RULE_PREFIX));
  const once = choices.find((choice) => choice.id === 'docker-allow-once');
  const reject = choices.find((choice) => choice.id === 'reject');
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [scope, setScope] = useState<Scope>('session');
  const [rejecting, setRejecting] = useState(false);
  const reasonRef = useRef<HTMLInputElement>(null);

  const ordered = rules.map((rule) => rule.id.slice(RULE_PREFIX.length)).filter((rule) => ticked.has(rule));
  const remembered = ordered.length > 0;
  const grant = `docker-rule-${scope}:${ordered.join(',')}`;
  const skipped = rules.map((rule) => rule.label).filter((rule) => !ticked.has(rule));
  const toggle = (rule: string) =>
    setTicked((previous) => {
      const next = new Set(previous);
      if (!next.delete(rule)) next.add(rule);
      return next;
    });
  const allowOnce = () => once && !disabled && onSubmit(once.id);
  const remember = () => remembered && !disabled && onSubmit('remember', grant);
  const sendReject = () => reject && !disabled && onSubmit(reject.id);

  // Hotkeys never fire while a field has focus, so typing in the composer or the reason box is untouched.
  const latest = useRef({ allowOnce, remember, sendReject, toggle, rejecting });
  latest.current = { allowOnce, remember, sendReject, toggle, rejecting };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (isTyping(event.target) || event.metaKey || event.ctrlKey || event.altKey) return;
      const current = latest.current;
      if (event.key === 'Enter') {
        if (event.repeat || isActivating(event.target)) return;
        event.preventDefault();
        if (current.rejecting) current.sendReject();
        else if (event.shiftKey) current.remember();
        else current.allowOnce();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        setRejecting((open) => !open);
      } else if (/^[1-9]$/.test(event.key)) {
        const rule = rules[Number(event.key) - 1];
        if (rule) current.toggle(rule.id.slice(RULE_PREFIX.length));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [rules.length]);
  useEffect(() => {
    if (rejecting) reasonRef.current?.focus();
  }, [rejecting]);

  return (
    <div>
      {rules.length > 0 && (
        <div className="px-4 pt-3.5" role="group" aria-label="Remember for later">
          <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-ui">
            <p className="font-medium text-foreground">
              Also remember for later
              <span className="ml-2 text-meta font-normal text-muted-foreground">skip asking for these, with any arguments</span>
            </p>
            <div role="radiogroup" aria-label="Where to remember" className="inline-flex rounded-control bg-muted p-0.5 text-meta">
              {(['session', 'project'] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={scope === value}
                  onClick={() => setScope(value)}
                  className={`rounded-control px-2.5 py-1 ${
                    scope === value
                      ? 'bg-card text-foreground'
                      : 'text-muted-foreground'
                  }`}
                >
                  {value === 'session' ? 'This session' : 'This project'}
                </button>
              ))}
            </div>
          </div>
          <ul>
            {rules.map((rule, index) => {
              const name = rule.id.slice(RULE_PREFIX.length);
              return (
                <li key={rule.id}>
                  <label className="flex cursor-pointer items-center gap-2.5 rounded-control px-2 py-1.5 text-ui hover:bg-accent">
                    <input
                      type="checkbox"
                      className="h-4 w-4 accent-primary"
                      checked={ticked.has(name)}
                      onChange={() => toggle(name)}
                      disabled={disabled}
                    />
                    <code className="min-w-[7.5rem] font-mono text-ui text-foreground">{rule.label}</code>
                    {rule.description && (
                      <span className="inline-flex items-center gap-1 text-meta text-warning">
                        <AlertTriangle aria-hidden className="h-3 w-3" />
                        {rule.description}
                      </span>
                    )}
                    <kbd className="ml-auto font-mono text-meta text-muted-foreground">{index + 1}</kbd>
                  </label>
                </li>
              );
            })}
          </ul>
          {remembered && (
            <p className="mt-1.5 px-2 text-meta text-muted-foreground">
              A later command runs without asking only if <b>every</b> Docker command in it is remembered.
              {skipped.length > 0 && <> Not remembered: {skipped.join(', ')}.</>}
            </p>
          )}
        </div>
      )}
      <div className="mt-3.5 flex flex-wrap items-center gap-2 border-t border-border bg-muted px-4 py-3">
        {reject && (
          <button type="button" className={quietDanger} disabled={disabled} onClick={() => (rejecting ? sendReject() : setRejecting(true))}>
            Reject <kbd className={kbdClass}>Esc</kbd>
          </button>
        )}
        {rejecting && (
          <input
            ref={reasonRef}
            aria-label="Optional rejection reason"
            value={rejectionReason}
            onChange={(event) => onRejectionReason(event.target.value.slice(0, 2048))}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                sendReject();
              } else if (event.key === 'Escape') setRejecting(false);
            }}
            placeholder="Reason (optional), then Enter"
            disabled={disabled}
            className="min-w-0 flex-1 rounded-control border border-input bg-card px-3 py-1.5 text-ui outline-none placeholder:text-muted-foreground focus:border-brand focus:ring-2 focus:ring-ring"
          />
        )}
        <div className="ml-auto flex flex-wrap gap-2">
          {remembered && (
            <button type="button" className={outline} disabled={disabled} onClick={allowOnce}>
              {once?.label ?? 'Allow once'} <kbd className={kbdClass}>↵</kbd>
            </button>
          )}
          {remembered ? (
            <button type="button" className={filled} disabled={disabled} onClick={remember}>
              Allow &amp; remember {ordered.length} <kbd className={kbdClass}>⇧↵</kbd>
            </button>
          ) : (
            <>
              <button type="button" className={`${outline} opacity-40`} disabled aria-label="Allow and remember: tick a command first">
                Allow &amp; remember <kbd className={kbdClass}>⇧↵</kbd>
              </button>
              <button type="button" className={filled} disabled={disabled} onClick={allowOnce}>
                {once?.label ?? 'Allow once'} <kbd className={kbdClass}>↵</kbd>
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
