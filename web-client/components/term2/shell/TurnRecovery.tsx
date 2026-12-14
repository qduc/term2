'use client';

import { ChevronRight, CircleAlert, CircleStop, RotateCcw } from 'lucide-react';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { openSettings } from '../../../lib/term2/navigation';
import type { Term2TurnView } from '../../../lib/term2/types';
import { useChatFacts, useShell, useShellEnv } from './ShellContext';

function explanation(turn: Term2TurnView) {
  if (turn.interruptedByFault) return 'Reload the chat to check what was saved.';
  if (turn.status === 'aborted') return 'Stopped';
  if (turn.status === 'unknown') return 'The outcome of this request is unknown.';
  if (turn.status === 'rejected') return 'The request was declined.';
  switch (turn.error) {
    case 'authentication_error': return 'The provider couldn’t verify your credentials.';
    case 'network_error': return 'The connection to the provider was lost.';
    case 'rate_limit': return 'The provider’s rate limit was reached. Wait before trying again.';
    case 'context_overflow': return 'This conversation exceeds the model’s context window.';
    case 'invalid_request': return 'The provider rejected the request. Retrying unchanged may fail again.';
    case 'validation_error': return 'The request didn’t pass validation.';
    case 'compaction_failed': return 'The conversation couldn’t be shortened.';
    case 'retry_exhausted': return 'The request failed after several attempts.';
    case 'cancelled': return 'The request was cancelled.';
    case 'provider_error': return 'The provider couldn’t complete the request.';
    default: return 'The agent couldn’t complete the request.';
  }
}

// A generic retry-tool can rewind into another exchange. Only use the specific, settled
// root result at the end of this turn. Never skip over later text or a steering message.
function finalResult(turn: Term2TurnView) {
  const last = turn.items?.findLast((item) => item.kind !== 'notice');
  if (last?.kind !== 'tool') return;
  const command = turn.commands.at(-1);
  const tool = command?.nativeTool;
  if (!command || command.callId !== last.executionId || tool?.status !== 'completed' ||
      tool.turnId !== turn.turnId || tool.parentExecutionId) return;
  return command.callId;
}

export function TurnRecovery({ turn, current }: { turn: Term2TurnView; current: boolean }) {
  const shell = useShell();
  const { localControlEnabled } = useShellEnv();
  const blocked = useChatFacts((f) => f.commandDisabled || f.sendBlocked);
  const provider = useChatFacts((f) => f.providerId);
  const canPick = useChatFacts((f) => Boolean(f.pickerConfig) && !f.pickerDisabled);
  const staged = useChatFacts((f) => f.stagedForChat?.modelSelection);
  const message = explanation(turn);
  const stopped = turn.status === 'aborted';
  const progress = Boolean(turn.text || turn.commands.length || turn.items?.some((item) => item.kind === 'user'));
  const result = finalResult(turn);
  const Icon = stopped ? CircleStop : CircleAlert;
  const details = turn.errorMessage && turn.errorMessage !== message && (
    <details className="group/details min-w-0 text-xs text-muted-foreground">
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded-sm py-1 hover:text-foreground [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden className="size-3.5 group-open/details:rotate-90" />
        Error details
      </summary>
      <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted px-3 py-2 leading-5 text-foreground" tabIndex={0}>
        {turn.errorMessage}
      </pre>
    </details>
  );
  if (!current) return (
    <div className="flex items-start gap-2 text-xs text-muted-foreground">
      <Icon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <div className="min-w-0">{stopped ? 'Stopped' : turn.status === 'unknown' ? 'Status unavailable' : progress ? 'Reply interrupted' : 'Request failed'}{details}</div>
    </div>
  );

  const auth = turn.error === 'authentication_error' && localControlEnabled && !staged;
  const choose = !staged && canPick && (turn.error === 'invalid_request' || turn.error === 'context_overflow');
  const followUp = !result && progress && !stopped && !auth && !choose && !staged;
  const recoverable = !turn.interruptedByFault && (stopped || turn.status === 'failed');
  const restart = progress || !turn.userMessageId;
  const heading = stopped ? 'Stopped' : turn.status === 'unknown' ? 'Status unavailable'
    : progress ? 'Reply interrupted' : 'Couldn’t start a reply';
  return (
    <section aria-label="Request status" className="flex items-start gap-3 rounded-xl bg-muted/60 px-4 py-3 text-sm">
      <Icon aria-hidden className={stopped ? 'mt-0.5 size-4 shrink-0 text-muted-foreground' : 'mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-400'} />
      <div className="min-w-0 flex-1">
        <h3 className="font-medium">{heading}</h3>
        {!stopped && !(progress && turn.error === 'runtime_error' && !turn.interruptedByFault) && <p className="mt-0.5 leading-5 text-muted-foreground">{message}</p>}
        {recoverable && result && (
          <p className="mt-1 leading-5 text-muted-foreground">Continue uses the last saved tool result.</p>
        )}
        {recoverable && followUp && (
          <p className="mt-1 leading-5 text-muted-foreground">Send a follow-up to keep the work above in context.</p>
        )}
        {recoverable && staged && (
          <p className="mt-1 break-words text-muted-foreground">Your next attempt will use {staged.provider} · {staged.model}.</p>
        )}
        {details}
        <div className="mt-2 flex flex-wrap items-center gap-2 empty:hidden">
          {turn.interruptedByFault && (
            <Button size="sm" variant="outline" onClick={() => shell.session.refresh()}>Reload chat</Button>
          )}
          {recoverable && choose && (
            <Button size="sm" onClick={() => shell.composer.current?.openModelPicker()}>Choose model</Button>
          )}
          {recoverable && followUp && (
            <Button size="sm" disabled={blocked} onClick={() => shell.composer.current?.focus()}>Write follow-up</Button>
          )}
          {recoverable && auth && (
            <Button size="sm" onClick={() => openSettings('providers', provider || null)}>Provider settings</Button>
          )}
          {recoverable && result && (
            <Button size="sm" variant={auth || choose ? 'outline' : 'default'} disabled={blocked}
              onClick={() => void shell.ops.retryLastTurn(turn.turnId, result)}>Continue</Button>
          )}
          {recoverable && !restart && (
            <Button size="sm" variant={auth || choose ? 'outline' : 'default'} disabled={blocked}
              onClick={() => void shell.ops.retryLastTurn(turn.turnId)}>
              <RotateCcw aria-hidden /> Retry
            </Button>
          )}
          {recoverable && restart && (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button size="sm" variant={result || auth || choose || followUp ? 'ghost' : 'outline'} disabled={blocked}>Restart turn</Button>
              </AlertDialogTrigger>
              <RecoveryConfirmation disabled={blocked} onConfirm={() => void shell.ops.retryLastTurn(turn.turnId)} />
            </AlertDialog>
          )}
        </div>
      </div>
    </section>
  );
}

function RecoveryConfirmation({ disabled, onConfirm, fromTool = false }: {
  disabled: boolean;
  onConfirm: () => void;
  fromTool?: boolean;
}) {
  return (
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>{fromTool ? 'Continue from the last tool result?' : 'Restart from your last message?'}</AlertDialogTitle>
        <AlertDialogDescription>
          {fromTool
            ? 'This removes all messages and results after the last tool result, even if it was in an earlier turn.'
            : 'This replaces the reply and tool results after your message.'}
          {' '}File changes stay in place. The agent may repeat actions it already took.
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel>Cancel</AlertDialogCancel>
        <AlertDialogAction disabled={disabled} onClick={onConfirm}>
          {fromTool ? 'Continue' : 'Restart turn'}
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  );
}

/** Explicit history commands from the + menu and command palette can reach beyond a failed turn. */
export function RecoveryDialog({ turnId, action, dismiss }: {
  turnId: string;
  action: 'retry-turn' | 'retry-tool';
  dismiss: () => void;
}) {
  const shell = useShell();
  const turn = useChatFacts((f) => f.lastTurn);
  const blocked = useChatFacts((f) => f.commandDisabled || f.sendBlocked || f.lastTurn?.turnId !== turnId);
  return (
    <AlertDialog open onOpenChange={(open) => { if (!open) dismiss(); }}>
      <RecoveryConfirmation disabled={blocked} fromTool={action === 'retry-tool'} onConfirm={() => {
        if (blocked || !turn) return;
        if (action === 'retry-turn' && (turn.status === 'aborted' || turn.status === 'failed')) {
          void shell.ops.retryLastTurn(turnId);
        } else void shell.session.invokeCommand(action);
      }} />
    </AlertDialog>
  );
}
