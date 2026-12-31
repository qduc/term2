'use client';

import { useEffect, useRef } from 'react';
import { useStoreSelector } from '../../../hooks/useStoreSelector';
import { useAssistantDesk, useChatFacts, useShell, useShellEnv, useShellState } from './ShellContext';

/**
 * Renders nothing. The only effects in the chat page that dispatch: each turns a prop, or a fact derived from the
 * open chat, into a machine action after the commit (docs/plans/web-client/web-shell-decomposition.md, section 5.3).
 * They stay effects on purpose: a store subscription would dispatch inside another dispatch's notification. A new
 * feed belongs here, where the web-shell-effects rule counts it.
 */
export function ShellFeeds({ initialSessionId, authUserId }: { initialSessionId: string | null; authUserId: string | null }) {
  const shell = useShell();
  const { dispatch } = shell;
  const { settingsOpen } = useShellEnv();

  // The address bar owns the open chat.
  useEffect(() => {
    dispatch({ type: 'URL_CHANGED', sessionId: initialSessionId });
  }, [initialSessionId, dispatch]);

  // Settle the sidebar to what CSS already shows (open on desktop screens) and load saved UI preferences.
  useEffect(() => {
    dispatch({ type: 'SIDEBAR_SET', open: window.innerWidth >= 1024 });
    shell.prefs.hydrate();
  }, [dispatch, shell.prefs]);

  // Another user signed in: no chat, no draft and an empty message box.
  const prevUserIdRef = useRef(authUserId);
  useEffect(() => {
    if (prevUserIdRef.current !== authUserId) {
      prevUserIdRef.current = authUserId;
      shell.drafts.setUserScope(authUserId);
      dispatch({ type: 'USER_CHANGED' });
    }
  }, [authUserId, dispatch, shell.drafts]);

  // A ready landing page is a draft, not a setup step. Don't steal focus or navigate; NEW_DRAFT only sets up
  // local state here. Read the current state after the URL/user feeds above, which may have changed it this commit.
  const readyWorkspaceId = useChatFacts((f) => f.readyWorkspaceId);
  const assistant = useAssistantDesk();
  // The landing draft's folder infers the last-used one from the conversation list, so the draft must
  // not be created before that list arrives: NEW_DRAFT pins the folder it is given.
  const chatsLoaded = useStoreSelector(shell.data.chats, (s) => s.loaded);
  const landing = useShellState((s) => !s.openChat && !s.draft && !s.pageError && !s.panels.dialog);
  useEffect(() => {
    if (initialSessionId || settingsOpen || !landing || !readyWorkspaceId || !chatsLoaded) return;
    const current = shell.store.get();
    const workspaceId = shell.facts.get().readyWorkspaceId;
    if (!current.openChat && !current.draft && !current.pageError && !current.panels.dialog && workspaceId) {
      // Match the daemon's most recently updated desk, not sidebar order (last human message).
      const deskChat = assistant && shell.data.chats.get().data.sessions
        .filter(chat => chat.workspaceId === workspaceId)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      if (deskChat) shell.ops.selectChat(deskChat.id);
      else dispatch({ type: 'NEW_DRAFT', workspaceId });
    }
  }, [initialSessionId, settingsOpen, landing, readyWorkspaceId, chatsLoaded, assistant, shell, dispatch]);

  // Once the stream has the first user message, retire the local preview after admission settles.
  const firstMessageVisible = useChatFacts((f) => f.firstMessageVisible);
  const sessionId = useChatFacts((f) => f.sessionId);
  const previewSettled = useShellState((s) => Boolean(s.firstSend && !s.sending));
  useEffect(() => {
    if (firstMessageVisible && sessionId && previewSettled) dispatch({ type: 'FIRST_MESSAGE_VISIBLE', sessionId });
  }, [firstMessageVisible, sessionId, previewSettled, dispatch]);

  // A background task that finishes while the chat is idle only records a notice; the Session admits the silent
  // turn that tells the agent once an attached client asks it to drain (the TUI does the same). The machine asks
  // once per accepted boundary, with one delayed re-ask after a busy or failed answer.
  const drainBoundary = useChatFacts((f) => f.drainBoundary);
  useEffect(() => {
    if (drainBoundary && sessionId) dispatch({ type: 'BOUNDARY', sessionId, boundary: drainBoundary });
  }, [drainBoundary, sessionId, dispatch]);

  return null;
}
