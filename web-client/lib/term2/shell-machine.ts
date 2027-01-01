/**
 * The chat shell's policy as one pure function: `step(state, action) → { state, commands }`. No React, no I/O.
 * `shell/shell-runtime.ts` holds the state and runs the returned commands in one place
 * (docs/plans/web-client/web-transcript-single-source-spec.md, section 5).
 *
 * The address bar owns which chat is open: `URL_CHANGED` is the only action that changes it. Every change of
 * what the page shows (another chat, a new or discarded draft) bumps `generation`. A command carries the
 * `{ sessionId, generation }` it was issued under and its result action echoes that tag; a result whose tag is no
 * longer current is dropped. That single rule is what stops a late response from one chat landing on another:
 * a config read, a send's outcome, a rewound prompt put back, an image that finished reading.
 *
 * Slices: selection and draft (the open chat, the draft and its first send, the open chat's config and the staged
 * model/effort); the composer (the message box, sending, notices, the user's chosen folder, the transcript pin, the
 * delayed post-tool status and the background-notice drain); the panels (running tasks, sidebar, dialogs, the skills
 * picker); and per-chat intent (a settings change in flight, a Retry's error, a switch's draft offer) with the page's
 * error banner. Handlers that change the open chat emit `navigate`; only the command runner writes the address bar
 * (lib/term2/chat-navigation.ts). Types and constants are in shell-state.ts.
 */
export * from './shell-state';
import {
  currentTag,
  isCurrentTag,
  EMPTY_COMPOSER,
  NO_NOTICES,
  BACKGROUND_DRAIN_RETRY_MS,
  type Delivery,
  type DraftConfig,
  type OutgoingMessage,
  type Panels,
  type SendContext,
  type ShellAction,
  type ShellCommand,
  type ShellState,
} from './shell-state';
import { INHERITED_ASSISTANT_INSTRUCTIONS } from './assistant-instructions';

const isCurrent = isCurrentTag;
const result = (state: ShellState, commands: readonly ShellCommand[] = []) => ({ state, commands });

/** The commands a just-opened chat needs. */
const opened = (state: ShellState): readonly ShellCommand[] =>
  state.openChat ? [{ type: 'loadConfig', tag: currentTag(state) }] : [];

/**
 * What leaving the current screen clears: the message box, its notices, a send in flight and the drain boundary.
 */
const LEFT_SCREEN: Pick<ShellState, 'composer' | 'notices' | 'sending' | 'pinned' | 'drain' | 'firstSend'> = {
  composer: EMPTY_COMPOSER,
  notices: NO_NOTICES,
  sending: null,
  pinned: true,
  drain: null,
  firstSend: null,
};

function afterSubmit(composer: ShellState['composer'], message: OutgoingMessage) {
  if (!message.fromComposer) return composer;
  // Leave text, images and a different skill chosen in flight in the next draft.
  return {
    ...composer,
    input: composer.input.trim() === message.text ? '' : composer.input,
    attachments: composer.attachments.filter((image) => !message.attachments?.some((sent) => sent.id === image.id)),
    armedSkill: composer.armedSkill === message.skill ? null : composer.armedSkill,
    historyIndex: null,
  };
}

/** Navigating away is not evidence of rejection. Keep the exact submission and any new draft
 * in this page only. Reopening the chat checks its receipts without issuing another write. */
function leaveScreen(state: ShellState, destination: string | null = null) {
  if (!state.remote) return LEFT_SCREEN;
  const unresolved = new Map(state.unresolved);
  const message = state.firstSend?.uncertain ? state.firstSend.message : !state.staged && state.sending;
  if (state.openChat && message) {
    const composer = state.firstSend ? state.composer : afterSubmit(state.composer, message);
    unresolved.set(state.openChat, { message, composer });
  }
  const pending = destination && unresolved.get(destination);
  if (!destination || !pending) return { ...LEFT_SCREEN, unresolved };
  unresolved.delete(destination);
  return {
    ...LEFT_SCREEN,
    unresolved,
    composer: pending.composer,
    firstSend: { message: pending.message, composer: pending.composer, uncertain: true as const },
  };
}

/** Per-chat intent: cleared by every transition that changes what the page shows (it bumps `generation`). */
const NO_CHAT_INTENT: Pick<ShellState, 'configApply' | 'retryError' | 'retryDraft'> = {
  configApply: null,
  retryError: null,
  retryDraft: null,
};

/**
 * A chat that a failed first send already created keeps its initial instructions and tool switches.
 * Once the draft's context changes, the next send creates a new chat instead of reusing that one.
 */
function withContext<Draft extends NonNullable<ShellState['draft']>>(before: Draft, after: Draft): Draft {
  // Compared with sorted keys: the same switches picked in another order are the same context.
  const sorted = (_key: string, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
      : value;
  const context = (draft: Draft) => JSON.stringify([draft.assistantInstructions, draft.config.toolToggles ?? {}], sorted);
  if (context(before) === context(after)) return after;
  const { createdSessionId: _createdSessionId, ...fresh } = after;
  return fresh as Draft;
}

/**
 * Panels that belong to the chat on screen close when it changes: the rewind dialog (it rewinds that chat) and
 * the skills picker (it arms a skill in that chat's message). The running tasks panel and the sidebar stay as
 * the user left them.
 */
const panelsLeaving = (panels: Panels): Panels => {
  const chatDialog = panels.dialog === 'rewind' || panels.dialog === 'context';
  return chatDialog || panels.skills ? { ...panels, dialog: chatDialog ? null : panels.dialog, skills: false } : panels;
};

/** The message a send carries, fixed now; null when there is nothing to send. */
function outgoing(
  state: ShellState,
  requestId: string,
  context: SendContext,
  delivery: Delivery | undefined,
  overrideText: string | undefined,
  textOnly: boolean,
): OutgoingMessage | null {
  const { composer } = state;
  const text = (overrideText ?? composer.input).trim();
  const withExtras = !textOnly;
  if (!text && !(withExtras && composer.attachments.length > 0)) return null;
  const effective = delivery ?? (context.runningTurnId ? 'steer' : 'auto');
  return {
    requestId,
    text,
    delivery: effective,
    ...(effective === 'steer' && context.runningTurnId ? { expectedSteerTurnId: context.runningTurnId } : {}),
    ...(withExtras && composer.armedSkill ? { skill: composer.armedSkill } : {}),
    ...(withExtras && composer.attachments.length > 0 ? { attachments: composer.attachments } : {}),
    fromComposer: overrideText === undefined,
    restoreOnFailure: overrideText !== undefined && textOnly,
  };
}

/** Starts sending `message` in the open chat: staged picks first when no turn is running, else submit now. */
function sendInChat(state: ShellState, message: OutgoingMessage, running: boolean) {
  const tag = currentTag(state);
  const next = { ...state, sending: message };
  if (state.staged && !running)
    return result(next, [{ type: 'applyStaged', tag, requestId: message.requestId, changes: state.staged }]);
  return result(next, [{ type: 'submit', tag, message }]);
}

function restoreFirstComposer(state: ShellState, original: ShellState['composer']): ShellState['composer'] {
  return { ...original, attachments: [...original.attachments, ...state.composer.attachments].slice(0, 4) };
}

export function step(state: ShellState, action: ShellAction): { state: ShellState; commands: readonly ShellCommand[] } {
  switch (action.type) {
    case 'URL_CHANGED': {
      if (action.sessionId === state.openChat) return result(state);
      // Only a draft handoff starts a submission. Restoring a pending delivery is read-only.
      const handoff = state.firstSend?.readySessionId === action.sessionId ? state.firstSend : null;
      const next: ShellState = {
        ...state,
        ...(handoff ? { pinned: true, sending: handoff.message } : leaveScreen(state, action.sessionId)),
        ...NO_CHAT_INTENT,
        panels: panelsLeaving(state.panels),
        openChat: action.sessionId,
        generation: state.generation + 1,
        // Opening a real chat ends the draft; leaving one (no chat named) keeps a draft just opened.
        draft: action.sessionId ? null : state.draft,
        starting: false,
        config: null,
        staged: null,
      };
      // The draft's picks are already in effect. Admission can run alongside the stream and config read.
      return result(next, handoff
        ? [{ type: 'submit', tag: currentTag(next), message: handoff.message, first: true }, ...opened(next)]
        : opened(next));
    }
    case 'NEW_DRAFT': {
      // Not while a first send is creating its chat (the page disables New chat then too).
      if (state.starting) return result(state);
      // A chat a failed first send already created in this folder is reused by the new draft, not left behind.
      const created =
        state.draft?.workspaceId === action.workspaceId ? state.draft.createdSessionId : undefined;
      return result(
        {
          ...state,
          ...leaveScreen(state),
          ...NO_CHAT_INTENT,
          panels: panelsLeaving(state.panels),
          // A new draft is a new thing on screen: results for an earlier draft no longer apply.
          generation: state.generation + 1,
          chosenFolder: action.workspaceId,
          pageError: null,
          draft: {
            workspaceId: action.workspaceId,
            ...(action.freshDesk ? { freshDesk: true as const } : {}),
            // The reused chat's context is its instructions and its tool switches together.
            config:
              created && state.draft?.config.toolToggles ? { toolToggles: state.draft.config.toolToggles } : {},
            assistantInstructions:
              created && state.draft ? state.draft.assistantInstructions : INHERITED_ASSISTANT_INSTRUCTIONS,
            ...(created ? { createdSessionId: created } : {}),
          },
          staged: null,
        },
        state.openChat ? [{ type: 'navigate', sessionId: null }] : [],
      );
    }
    case 'DRAFT_DISCARDED':
      return result(
        {
          ...state,
          ...leaveScreen(state),
          ...NO_CHAT_INTENT,
          panels: panelsLeaving(state.panels),
          generation: state.generation + 1,
          draft: null,
          starting: false,
        },
        state.openChat ? [{ type: 'navigate', sessionId: null }] : [],
      );
    case 'FOLDER_CHOSEN':
      return result({ ...state, chosenFolder: action.workspaceId });
    case 'DRAFT_CONFIG_PICKED': {
      if (!state.draft) return result(state);
      const nextConfig: DraftConfig = { ...state.draft.config, ...action.selection };
      if ('toolToggles' in action.selection && (!action.selection.toolToggles || Object.keys(action.selection.toolToggles).length === 0)) {
        delete nextConfig.toolToggles;
      }
      return result({ ...state, draft: withContext(state.draft, { ...state.draft, config: nextConfig }) });
    }
    case 'DRAFT_ASSISTANT_INSTRUCTIONS_PICKED':
      return state.draft
        ? result({
            ...state,
            draft: withContext(state.draft, { ...state.draft, assistantInstructions: action.selection }),
          })
        : result(state);
    case 'SEND_REQUESTED': {
      if (state.openChat) {
        if (state.sending || state.firstSend?.uncertain) return result(state);
        const message = outgoing(
          state,
          action.requestId,
          action.context,
          action.delivery,
          action.overrideText,
          Boolean(action.textOnly),
        );
        return message ? sendInChat(state, message, Boolean(action.context.runningTurnId)) : result(state);
      }
      // Freeze the first message now. The composer is empty while the transcript shows its local preview.
      if (!state.draft || state.starting) return result(state);
      const message = outgoing(state, action.requestId, { runningTurnId: null }, action.delivery, action.overrideText, Boolean(action.textOnly));
      if (!message) return result(state);
      const tag = currentTag(state);
      const next: ShellState = {
        ...state,
        starting: true,
        composer: EMPTY_COMPOSER,
        firstSend: { message, composer: state.composer },
      };
      const created = state.draft.createdSessionId;
      const { toolToggles, ...setup } = state.draft.config;
      return result(next, [
        created
          ? { type: 'applyDraftConfig', tag, sessionId: created, config: setup }
          : {
              type: 'createSession',
              tag,
              workspaceId: state.draft.workspaceId,
              ...(state.draft.freshDesk ? { freshDesk: true } : {}),
              assistantInstructions: state.draft.assistantInstructions,
              ...(toolToggles ? { initialToolToggles: toolToggles } : {}),
            },
      ]);
    }
    case 'SESSION_CREATED': {
      if (!isCurrent(state, action.tag) || !state.draft || !state.starting) return result(state);
      const draft = { ...state.draft, createdSessionId: action.sessionId };
      const { toolToggles: _initialTools, ...setup } = draft.config;
      return result({ ...state, draft }, [
        { type: 'applyDraftConfig', tag: action.tag, sessionId: action.sessionId, config: setup },
      ]);
    }
    case 'DRAFT_CONFIG_APPLIED': {
      if (!isCurrent(state, action.tag) || !state.draft || !state.firstSend) return result(state);
      return result(
        {
          ...state,
          firstSend: { ...state.firstSend, readySessionId: action.sessionId },
        },
        [{ type: 'navigate', sessionId: action.sessionId }],
      );
    }
    case 'DRAFT_START_FAILED': {
      if (!isCurrent(state, action.tag) || !state.firstSend) return result(state);
      return result({
        ...state,
        starting: false,
        composer: restoreFirstComposer(state, state.firstSend.composer),
        firstSend: null,
        pageError: action.message,
      });
    }
    case 'CONFIG_LOADED':
      return isCurrent(state, action.tag) && action.config.sessionId === state.openChat
        ? result({ ...state, config: action.config })
        : result(state);
    case 'STAGED_CHANGED':
      return result({ ...state, staged: action.staged });
    case 'STAGED_APPLIED': {
      if (!isCurrent(state, action.tag) || state.sending?.requestId !== action.requestId) return result(state);
      // A failed apply keeps the picks staged and the text in the box; its notice says why.
      if (!action.ok) return result({ ...state, sending: null });
      return result({ ...state, staged: null }, [{ type: 'submit', tag: action.tag, message: state.sending }]);
    }
    case 'RETRY_FIRST_SEND': {
      if (!state.openChat || state.sending || !state.firstSend?.uncertain) return result(state);
      const { message } = state.firstSend;
      return result({ ...state, sending: message }, [{ type: 'submit', tag: currentTag(state), message, first: true }]);
    }
    case 'RETURN_TO_DRAFT': {
      if (!state.remote || !state.openChat || state.sending || !state.firstSend?.uncertain) return result(state);
      const { message } = state.firstSend;
      const composer = state.composer;
      return result({
        ...state,
        firstSend: null,
        composer: {
          ...composer,
          input: [message.text, composer.input].filter(Boolean).join('\n\n'),
          attachments: [...(message.attachments ?? []), ...composer.attachments],
          armedSkill: message.skill ?? composer.armedSkill,
        },
        notices: { ...state.notices, resend: 'Check the conversation before sending again. Your computer may have received the original message.' },
      });
    }
    case 'SUBMIT_SETTLED': {
      const message = state.sending;
      if (!isCurrent(state, action.tag) || message?.requestId !== action.requestId) return result(state);
      if (state.firstSend?.message.requestId === message.requestId) {
        if (action.outcome === 'accepted') return result(
          { ...state, sending: null, firstSend: { ...state.firstSend, uncertain: undefined }, notices: { ...state.notices, attachment: null } },
          message.fromComposer && message.text ? [{ type: 'rememberPrompt', text: message.text }] : [],
        );
        // A later failure does not prove that the original attempt was refused.
        if (action.outcome === 'uncertain' || state.firstSend.uncertain) return result({
          ...state, sending: null, firstSend: { ...state.firstSend, uncertain: true },
        });
        return result({
          ...state,
          sending: null,
          composer: restoreFirstComposer(state, state.firstSend.composer),
          firstSend: null,
        });
      }
      if (action.outcome === 'accepted' || action.outcome === 'uncertain') {
        // A remote follow-up can lose its acknowledgement too. Use the existing delivery preview
        // and its explicit same-ID retry, leaving any newer text alone.
        const uncertain = action.outcome === 'uncertain';
        const firstSend: ShellState['firstSend'] = uncertain
          ? { message, composer: state.composer, uncertain: true }
          : state.firstSend;
        if (!message.fromComposer) return result({ ...state, firstSend, sending: null });
        const { composer } = state;
        return result(
          {
            ...state,
            firstSend,
            sending: null,
            composer: afterSubmit(composer, message),
            notices: { ...state.notices, attachment: null },
          },
          !uncertain && message.text ? [{ type: 'rememberPrompt', text: message.text }] : [],
        );
      }
      if (!message.restoreOnFailure) return result({ ...state, sending: null });
      // The chat is already rewound and this turn is gone: the text waits in the message box.
      return result({
        ...state,
        sending: null,
        composer: { ...state.composer, input: message.text },
        notices: { ...state.notices, resend: 'The chat was rewound, but the message wasn’t sent. Send it again from here.' },
      });
    }
    case 'FIRST_MESSAGE_VISIBLE': {
      if (!state.firstSend || action.sessionId !== state.openChat || state.sending) return result(state);
      const { message, uncertain } = state.firstSend;
      return result(
        { ...state, firstSend: null },
        uncertain && message.fromComposer && message.text ? [{ type: 'rememberPrompt', text: message.text }] : [],
      );
    }
    case 'COMPOSER_EDITED':
      return result({ ...state, composer: { ...state.composer, ...action.patch } });
    case 'DRAFT_RESTORED': {
      if (!isCurrent(state, action.tag) || state.starting || state.firstSend) return result(state);
      const { composer } = state;
      const input = action.input !== undefined && !composer.input ? action.input : composer.input;
      const armedSkill =
        action.armedSkill !== undefined && composer.armedSkill === null ? action.armedSkill : composer.armedSkill;
      const attachments =
        action.attachments && action.attachments.length > 0
          ? [
              ...action.attachments.filter((saved) => !composer.attachments.some((cur) => cur.id === saved.id)),
              ...composer.attachments,
            ].slice(0, 4)
          : composer.attachments;
      if (input === composer.input && armedSkill === composer.armedSkill && attachments === composer.attachments) {
        return result(state);
      }
      return result({ ...state, composer: { ...composer, input, armedSkill, attachments } });
    }
    case 'TEXT_RESTORED':
      return isCurrent(state, action.tag)
        ? result({ ...state, composer: { ...state.composer, input: action.text, historyIndex: null } })
        : result(state);
    case 'ATTACHMENTS_ADDED': {
      if (!isCurrent(state, action.tag)) return result(state);
      return result({
        ...state,
        composer: { ...state.composer, attachments: [...state.composer.attachments, ...action.images].slice(0, 4) },
        notices: { ...state.notices, attachment: action.error },
      });
    }
    case 'NOTICE':
      return isCurrent(state, action.tag)
        ? result({ ...state, notices: { ...state.notices, [action.key]: action.message } })
        : result(state);
    case 'SCROLLED':
      return action.pinned === state.pinned ? result(state) : result({ ...state, pinned: action.pinned });
    case 'BOUNDARY': {
      // Ask once per accepted boundary; the Session dedupes concurrent asks from other tabs.
      if (action.sessionId !== state.openChat || state.drain?.boundary === action.boundary) return result(state);
      return result({ ...state, drain: { boundary: action.boundary, retried: false } }, [
        { type: 'drainNotifications', tag: currentTag(state), boundary: action.boundary },
      ]);
    }
    case 'DRAIN_ANSWERED': {
      // A busy or failed ask gets exactly one delayed re-ask for the same boundary: the Session can be busy while
      // a finished turn's completion is held, which ends without a new event.
      const { drain } = state;
      if (!isCurrent(state, action.tag) || !action.retry || drain?.boundary !== action.boundary || drain.retried)
        return result(state);
      return result({ ...state, drain: { ...drain, retried: true } }, [
        {
          type: 'later',
          ms: BACKGROUND_DRAIN_RETRY_MS,
          action: { type: 'DRAIN_RETRY_DUE', tag: action.tag, boundary: action.boundary },
        },
      ]);
    }
    case 'DRAIN_RETRY_DUE':
      if (!isCurrent(state, action.tag) || state.drain?.boundary !== action.boundary) return result(state);
      return result(state, [{ type: 'drainNotifications', tag: action.tag, boundary: action.boundary }]);
    case 'TASKS_PANEL_TOGGLED':
      return result({ ...state, panels: { ...state.panels, tasks: !state.panels.tasks } });
    case 'TASKS_PANEL_CLOSED':
      return state.panels.tasks ? result({ ...state, panels: { ...state.panels, tasks: false } }) : result(state);
    case 'SIDEBAR_SET':
      return state.panels.sidebar === action.open
        ? result(state)
        : result({ ...state, panels: { ...state.panels, sidebar: action.open } });
    case 'FOLDER_REVEALED':
      return result({
        ...state,
        panels: { ...state.panels, sidebar: true },
        sidebarReveal: { workspaceId: action.workspaceId, seq: (state.sidebarReveal?.seq ?? 0) + 1 },
      });
    case 'DIALOG_OPENED':
      return result({
        ...state,
        panels: { ...state.panels, dialog: action.dialog },
      });
    case 'DIALOG_CLOSED':
      return state.panels.dialog === null
        ? result(state)
        : result({ ...state, panels: { ...state.panels, dialog: null } });
    case 'SKILLS_SET':
      return state.panels.skills === action.open
        ? result(state)
        : result({ ...state, panels: { ...state.panels, skills: action.open } });
    case 'CONFIG_APPLY_STARTED':
      // One change at a time per chat.
      return isCurrent(state, action.tag) && state.openChat && !state.configApply
        ? result({ ...state, configApply: { requestId: action.requestId } })
        : result(state);
    case 'CONFIG_APPLY_SETTLED':
      return isCurrent(state, action.tag) && state.configApply?.requestId === action.requestId
        ? result({ ...state, configApply: null })
        : result(state);
    case 'RETRY_ERROR':
      return isCurrent(state, action.tag) ? result({ ...state, retryError: action.error }) : result(state);
    case 'RETRY_DRAFT':
      return isCurrent(state, action.tag) ? result({ ...state, retryDraft: action.draft }) : result(state);
    case 'PAGE_ERROR':
      return action.message === state.pageError ? result(state) : result({ ...state, pageError: action.message });
    case 'CHAT_PICKED':
      // Always navigates, also to the chat already open: picking it adds a history entry, as before.
      return result(action.workspaceId ? { ...state, chosenFolder: action.workspaceId } : state, [
        { type: 'navigate', sessionId: action.sessionId },
      ]);
    case 'USER_CHANGED':
      return result(
        {
          ...state,
          ...LEFT_SCREEN,
          unresolved: new Map(),
          ...NO_CHAT_INTENT,
          panels: panelsLeaving(state.panels),
          generation: state.generation + 1,
          draft: null,
          starting: false,
        },
        [{ type: 'navigate', sessionId: null, history: 'replace' }],
      );
  }
}
