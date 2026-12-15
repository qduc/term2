import React, { useEffect, useMemo } from 'react';
import { useInputContext } from './input-context.js';
import { useProviderSelection, type ProviderSelectionPhase } from './use-provider-selection.js';
import ProviderSelectionMenu from './ProviderSelectionMenu.js';
import type { MenuComponentProps } from './menu-registry.js';
import type { MenuEffect, MenuEvent, MenuFrame, MenuInteraction } from './menu-types.js';
import { applyMenuEditorEvent } from './menu-editor.js';
import { useMenuInteraction } from './use-menu-interaction.js';

type Props = MenuComponentProps<Extract<MenuFrame, { kind: 'providers' }>>;

const getProviderWizardPromptLabel = (phase: ProviderSelectionPhase): string | undefined => {
  if (phase === 'wizard_name') return 'Enter Provider Name: ';
  if (phase === 'wizard_url') return 'Enter Base API URL: ';
  if (phase === 'wizard_key') return 'Enter API Key: ';
  if (phase === 'account_login') return 'Paste redirected URL: ';
  if (phase === 'export_password') return 'Encryption Password: ';
  if (phase === 'import_bundle') return 'Paste Exported String: ';
  if (phase === 'import_password') return 'Decryption Password: ';
  return undefined;
};

/**
 * Controller-mounted adapter for the existing provider workflow. The hook
 * remains the owner of provider state and service policy; this component owns
 * only its lifecycle and translation from controller events.
 */
export function ProviderMenuSession({ frame, active, controller, interactions, services }: Props) {
  const { setMenuPromptLabel, menus, sessionId } = useInputContext();
  // Legacy passed its SettingsService; the hook now reaches settings through menus.providers for this session.
  const settingsService = useMemo(() => ({ sessionId }), [sessionId]);
  const onProviderSelected = services.onProviderSelected as ((provider: string) => void) | undefined;
  const codexSelectable = Boolean(onProviderSelected) || menus.providers!.hasCredentials(sessionId, 'codex');
  const providers = useProviderSelection(settingsService!, {
    onProviderSelected,
    allowCodexSelection: codexSelectable,
    onSystemMessage: services.onSystemMessage as ((message: string) => void) | undefined,
  });
  useEffect(() => {
    if (!active) return;
    setMenuPromptLabel(getProviderWizardPromptLabel(providers.phase));
    return () => setMenuPromptLabel(undefined);
  }, [active, providers.phase, setMenuPromptLabel]);

  const interaction = useMemo<MenuInteraction>(() => {
    const keep = (): MenuEffect => ({ stack: { type: 'keep' } });
    const textFromInput = (event: Extract<MenuEvent, { type: 'accept' }>): string =>
      event.input.kind === 'none' ? '' : event.input.text;

    return {
      handle: (event) => {
        if (!('type' in event)) return;

        const editingWizard =
          providers.phase === 'wizard_name' ||
          providers.phase === 'wizard_url' ||
          providers.phase === 'wizard_key' ||
          providers.phase === 'account_login' ||
          providers.phase === 'export_password' ||
          providers.phase === 'import_bundle' ||
          providers.phase === 'import_password';
        if (
          event.type === 'input' ||
          (event.type === 'command' && (event.command === 'left' || event.command === 'right'))
        ) {
          if (applyMenuEditorEvent(controller, event)) return keep();
        }

        switch (event.type) {
          case 'move':
            if (event.direction === 'up') providers.moveUp();
            else if (event.direction === 'down') providers.moveDown();
            return keep();
          case 'command':
            if (event.command === 'backspace' || event.command === 'delete') {
              if (editingWizard || providers.phase === 'presets') applyMenuEditorEvent(controller, event);
              else providers.requestDelete();
            }
            return keep();
          case 'accept':
            if (
              providers.phase === 'wizard_name' ||
              providers.phase === 'wizard_url' ||
              providers.phase === 'wizard_key' ||
              providers.phase === 'account_login' ||
              providers.phase === 'export_password' ||
              providers.phase === 'import_bundle' ||
              providers.phase === 'import_password'
            ) {
              providers.handleTextInputSubmit(textFromInput(event));
            } else {
              providers.selectItem();
            }
            return keep();
          case 'escape':
            providers.goBack();
            return keep();
          default:
            return;
        }
      },
    };
  }, [controller, providers]);

  useMenuInteraction(interactions, frame.id, active, interaction);

  if (!active) return null;

  return (
    <ProviderSelectionMenu
      phase={providers.phase}
      presetQuery={providers.presetQuery}
      selectedIndex={providers.selectedIndex}
      scrollOffset={providers.scrollOffset}
      activeItems={providers.getActiveItems()}
      errorMessage={providers.errorMessage}
      fieldErrors={providers.fieldErrors}
      selectedProviderName={providers.selectedProviderName}
      draft={providers.draft}
      login={providers.login}
      exportResult={providers.exportResult}
      transferBusy={providers.transferBusy}
      allowCodexSelection={codexSelectable}
    />
  );
}
