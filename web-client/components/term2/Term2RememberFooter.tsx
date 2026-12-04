'use client';
import { useEffect, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { PendingInteraction } from '../../lib/term2/types';

type Choice = PendingInteraction['choices'][number];
type Scope = 'session' | 'project';

const RULE_PREFIX = 'rule:';
const button =
  'inline-flex items-center gap-2 rounded-lg px-3.5 py-1.5 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40';
const filled = `${button} bg-zinc-900 text-white shadow-sm hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white`;
const outline = `${button} border border-black/[0.1] bg-white text-zinc-800 hover:bg-zinc-50 dark:border-white/10 dark:bg-transparent dark:text-zinc-200 dark:hover:bg-white/[0.06]`;
const quietDanger = `${button} text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40`;
const kbdClass = 'rounded border border-current px-1 font-mono text-[10.5px] leading-4 opacity-60';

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
export function Term2RememberFooter({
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
          <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[13px]">
            <p className="font-medium text-zinc-900 dark:text-zinc-100">
              Also remember for later
              <span className="ml-2 text-xs font-normal text-zinc-500">skip asking for these, with any arguments</span>
            </p>
            <div role="radiogroup" aria-label="Where to remember" className="inline-flex rounded-lg bg-zinc-100 p-0.5 text-xs dark:bg-white/[0.06]">
              {(['session', 'project'] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={scope === value}
                  onClick={() => setScope(value)}
                  className={`rounded-md px-2.5 py-1 ${
                    scope === value
                      ? 'bg-white text-zinc-900 shadow-sm dark:bg-zinc-800 dark:text-zinc-100'
                      : 'text-zinc-600 dark:text-zinc-400'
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
                  <label className="flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-[13px] hover:bg-zinc-50 dark:hover:bg-white/[0.04]">
                    <input
                      type="checkbox"
                      className="h-4 w-4 accent-zinc-900 dark:accent-zinc-100"
                      checked={ticked.has(name)}
                      onChange={() => toggle(name)}
                      disabled={disabled}
                    />
                    <code className="min-w-[7.5rem] font-mono text-[13px] text-zinc-900 dark:text-zinc-100">{rule.label}</code>
                    {rule.description && (
                      <span className="inline-flex items-center gap-1 text-xs text-amber-700 dark:text-amber-400">
                        <AlertTriangle aria-hidden className="h-3 w-3" />
                        {rule.description}
                      </span>
                    )}
                    <kbd className="ml-auto font-mono text-[11px] text-zinc-400">{index + 1}</kbd>
                  </label>
                </li>
              );
            })}
          </ul>
          {remembered && (
            <p className="mt-1.5 px-2 text-xs text-zinc-500">
              A later command runs without asking only if <b>every</b> Docker command in it is remembered.
              {skipped.length > 0 && <> Not remembered: {skipped.join(', ')}.</>}
            </p>
          )}
        </div>
      )}
      <div className="mt-3.5 flex flex-wrap items-center gap-2 border-t border-black/[0.06] bg-zinc-50/70 px-4 py-3 dark:border-white/[0.06] dark:bg-white/[0.02]">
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
            className="min-w-0 flex-1 rounded-lg border border-black/[0.08] bg-white px-3 py-1.5 text-sm outline-none placeholder:text-zinc-400 focus:border-teal-500/60 focus:ring-2 focus:ring-teal-500/15 dark:border-white/10 dark:bg-zinc-950/60"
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
