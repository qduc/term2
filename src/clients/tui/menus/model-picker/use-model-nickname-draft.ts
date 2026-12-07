import { useCallback, useEffect, useState } from 'react';
import type { MenuModelInfo, MenuNicknameConflict, TuiModelSettings } from '../../integration.js';
import { serializeFavorite } from './model-catalog.js';

/** A nickname edit is bound to one visible row and never borrows the filter buffer. */
export type NicknameDraftState = Readonly<{
  provider: string;
  modelId: string;
  text: string;
  existingNickname: boolean;
  error: string | null;
  pendingReplace: MenuNicknameConflict | null;
}>;

type NicknameStore = Pick<TuiModelSettings, 'nicknameEntries' | 'commitNickname' | 'removeNickname' | 'providerIds'>;

export function useModelNicknameDraft(
  store: NicknameStore,
  visibleModels: readonly MenuModelInfo[],
  nicknameKeys: ReadonlySet<string>,
  getSelectedItem: () => MenuModelInfo | undefined,
  onChange: () => void,
) {
  const [nicknameDraft, setNicknameDraft] = useState<NicknameDraftState | null>(null);

  useEffect(() => {
    if (!nicknameDraft) return;
    const { provider, modelId, existingNickname } = nicknameDraft;
    const stillEligible = !existingNickname || nicknameKeys.has(serializeFavorite(provider, modelId));
    const stillListed = visibleModels.some(
      (model) => model.provider.toLowerCase() === provider.toLowerCase() && model.id === modelId,
    );
    if (!stillEligible || !stillListed) setNicknameDraft(null); // eslint-disable-line react-hooks/set-state-in-effect
  }, [visibleModels, nicknameDraft, nicknameKeys]);

  const startNicknameEdit = useCallback(() => {
    const selected = getSelectedItem();
    if (!selected) return;
    const { provider, id: modelId } = selected;
    const existing = store
      .nicknameEntries()
      .find((entry) => entry.provider.toLowerCase() === provider.toLowerCase() && entry.modelId === modelId);
    setNicknameDraft({
      provider,
      modelId,
      text: existing?.nickname ?? '',
      existingNickname: existing != null,
      error: null,
      pendingReplace: null,
    });
  }, [store, getSelectedItem]);

  const typeNicknameDraft = useCallback((text: string) => {
    if (!text) return;
    setNicknameDraft((draft) =>
      draft ? { ...draft, text: draft.text + text, error: null, pendingReplace: null } : draft,
    );
  }, []);

  const backspaceNicknameDraft = useCallback(() => {
    setNicknameDraft((draft) =>
      draft ? { ...draft, text: draft.text.slice(0, -1), error: null, pendingReplace: null } : draft,
    );
  }, []);

  const cancelNicknameDraft = useCallback(() => setNicknameDraft(null), []);

  const commitNicknameDraft = useCallback(() => {
    if (!nicknameDraft) return;
    const result = store.commitNickname(nicknameDraft, store.providerIds());
    if (!result.saved) {
      // Keep the draft open; a collision requires a second Enter without edits.
      setNicknameDraft({ ...nicknameDraft, error: result.error, pendingReplace: result.pendingReplace });
      return;
    }
    cancelNicknameDraft();
    onChange();
  }, [nicknameDraft, store, cancelNicknameDraft, onChange]);

  const removeNicknameDraft = useCallback(() => {
    if (!nicknameDraft?.existingNickname) return;
    store.removeNickname(nicknameDraft);
    cancelNicknameDraft();
    onChange();
  }, [nicknameDraft, store, cancelNicknameDraft, onChange]);

  return {
    nicknameDraft,
    startNicknameEdit,
    typeNicknameDraft,
    backspaceNicknameDraft,
    commitNicknameDraft,
    cancelNicknameDraft,
    removeNicknameDraft,
  };
}
