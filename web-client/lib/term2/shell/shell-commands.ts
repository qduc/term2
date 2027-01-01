/**
 * The one place a `ShellCommand` runs (docs/plans/web-client/web-shell-decomposition.md, section 5.4). Every result
 * goes back through `dispatch` with its command's tag, and `step` drops the stale ones. `dispatch` in
 * shell-runtime.ts is the only caller. No React here.
 */
import { term2Client, Term2ApiError } from '../../api/term2';
import type { BrowserPrefs } from '../browser-prefs';
import type { ServerData } from '../data/server-data';
import * as chatNavigation from '../chat-navigation';
import { isCurrentTag, type ShellAction, type ShellCommand, type ShellState, type Tag } from '../shell-machine';
import type { OpenSession } from './open-session';
import type { ShellOperations } from './shell-operations';

export function createCommandRunner(deps: {
  getState(): ShellState;
  dispatch(action: ShellAction): void;
  session: OpenSession;
  data: ServerData;
  prefs: BrowserPrefs;
  ops: () => Pick<ShellOperations, 'applySessionConfig'>;
  /** Resolves the promise `ops.send` returned for this request id. */
  sendSettled(requestId: string, accepted: boolean): void;
  modelControlEnabled: boolean;
}): (command: ShellCommand) => void {
  const { dispatch, session, data } = deps;
  const isCurrentDraft = (tag: Tag) =>
    isCurrentTag(deps.getState(), tag) && chatNavigation.currentChat() === tag.sessionId;

  /** A draft's first send failed; the machine keeps any chat it already created for the retry. */
  const failDraftStart = (tag: Tag, error: unknown) => {
    if (!isCurrentDraft(tag)) return;
    if (error instanceof Term2ApiError && error.status === 409) void data.chats.refresh().catch(() => undefined);
    const message =
      error instanceof Error && error.message
        ? error.message
        : 'Could not start a new chat. Try again or choose a different folder.';
    // DRAFT_START_FAILED also shows the message in the page's error banner, while the tag is current.
    dispatch({ type: 'DRAFT_START_FAILED', tag, message });
  };

  return (command) => {
    switch (command.type) {
      case 'navigate':
        if (command.history === 'replace') {
          // No history entry and no popstate, so nothing reports this change back: report it here.
          chatNavigation.forgetChatSilently();
          dispatch({ type: 'URL_CHANGED', sessionId: null });
        } else if (command.sessionId) chatNavigation.openChat(command.sessionId);
        else chatNavigation.leaveChat();
        return;
      case 'loadConfig': {
        const id = command.tag.sessionId;
        if (!deps.modelControlEnabled || !id) return;
        void term2Client
          .readSessionConfig(id)
          .then((config) => dispatch({ type: 'CONFIG_LOADED', tag: command.tag, config }))
          .catch(() => undefined);
        return;
      }
      case 'createSession':
        void term2Client.createSession(command.workspaceId, {
          assistantInstructions: command.assistantInstructions,
          initialToolToggles: command.initialToolToggles,
          ...(command.freshDesk ? { freshDesk: true } : {}),
        }).then(
          (projection) => {
            data.chatCreated(projection);
            if (!isCurrentDraft(command.tag)) return;
            // Open the stream now, while the draft config applies, so connecting overlaps it instead of
            // starting after navigation. The runtime's open() for the navigated chat is then a no-op, and it
            // closes this early stream if the draft is discarded before its chat opens.
            session.open(projection.id);
            dispatch({ type: 'SESSION_CREATED', tag: command.tag, sessionId: projection.id });
          },
          (error: unknown) => {
            // A retained daemon can reject freshDesk even when both builds report the same version.
            // Retrying without it could send this draft into the chat the user just left.
            const rejected = command.freshDesk && error instanceof Term2ApiError &&
              error.status === 400 && error.code === 'validation_error';
            failDraftStart(command.tag, rejected
              ? new Error('Could not start a chat. Restart the Assistant daemon and web app from the same build, then send again.')
              : error);
          },
        );
        return;
      case 'applyDraftConfig': {
        const { tag, sessionId: id, config } = command;
        void (async () => {
          if (Object.keys(config).length > 0) {
            const latest = await term2Client.readSessionConfig(id);
            if (!isCurrentDraft(tag)) return;
            const { result } = await term2Client.updateSessionConfig(id, {
              clientRequestId: crypto.randomUUID(),
              expectedRevision: latest.configRevision,
              admission: 'idle',
              ...config,
            });
            if (!result.ok || result.kind !== 'command_finished')
              throw new Error(!result.ok ? result.message : 'The chat settings have not taken effect.');
          }
          if (isCurrentDraft(tag)) dispatch({ type: 'DRAFT_CONFIG_APPLIED', tag, sessionId: id });
        })().catch((error: unknown) => failDraftStart(tag, error));
        return;
      }
      case 'applyStaged': {
        const { tag, requestId, changes } = command;
        void deps
          .ops()
          .applySessionConfig(changes, tag)
          .then((ok) => {
            dispatch({ type: 'STAGED_APPLIED', tag, requestId, ok });
            if (deps.getState().sending?.requestId !== requestId) deps.sendSettled(requestId, false);
          });
        return;
      }
      case 'submit': {
        const { tag, message } = command;
        void session
          .submit(message.requestId, message.text, {
            delivery: message.delivery,
            ...(message.expectedSteerTurnId ? { expectedSteerTurnId: message.expectedSteerTurnId } : {}),
            ...(message.skill ? { skill: message.skill } : {}),
            ...(message.attachments
              ? { attachments: message.attachments.map(({ type, mediaType, data }) => ({ type, mediaType, data })) }
              : {}),
          }, command.first)
          .then((outcome) => {
            dispatch({ type: 'SUBMIT_SETTLED', tag, requestId: message.requestId, outcome });
            deps.sendSettled(message.requestId, outcome === 'accepted');
          });
        return;
      }
      case 'rememberPrompt':
        deps.prefs.rememberPrompt(command.text);
        return;
      case 'drainNotifications': {
        const { tag, boundary } = command;
        if (!tag.sessionId) return;
        term2Client
          .controlTask(tag.sessionId, {
            action: 'drain_notifications',
            clientRequestId: `drain_${crypto.randomUUID()}`,
          })
          .then((answer) => dispatch({ type: 'DRAIN_ANSWERED', tag, boundary, retry: answer.drain === 'busy' }))
          .catch((error: unknown) => {
            console.warn('Background notice drain failed', error);
            dispatch({ type: 'DRAIN_ANSWERED', tag, boundary, retry: true });
          });
        return;
      }
      case 'later':
        window.setTimeout(() => dispatch(command.action), command.ms);
        return;
    }
  };
}
