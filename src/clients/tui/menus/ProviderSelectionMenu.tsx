import React, { FC } from 'react';
import { Box, Text } from 'ink';
import type {
  ProviderSelectionPhase,
  CustomProviderDraft,
  ProviderSelectionMenuItem,
  ProviderLoginView,
  ProviderExportView,
} from './use-provider-selection.js';
import { MenuContainer, MenuFooter, type MenuHint, SelectionMarker } from './MenuContainer.js';
import { GLYPH_WARNING, useTheme } from '../presentation/components/theme.js';
import { useSkin } from '../presentation/skins/SkinContext.js';

type Props = {
  phase: ProviderSelectionPhase;
  selectedIndex: number;
  scrollOffset?: number;
  activeItems: ProviderSelectionMenuItem[];
  errorMessage: string | null;
  fieldErrors?: Record<string, string>;
  selectedProviderName?: string;
  draft: CustomProviderDraft | null;
  login?: ProviderLoginView | null;
  exportResult?: ProviderExportView | null;
  transferBusy?: boolean;
  allowCodexSelection?: boolean;
  presetQuery?: string;
};

const ProviderSelectionMenu: FC<Props> = ({
  phase,
  selectedIndex,
  scrollOffset,
  activeItems,
  errorMessage,
  fieldErrors,
  selectedProviderName,
  draft,
  login = null,
  exportResult = null,
  transferBusy = false,
  allowCodexSelection = false,
  presetQuery = '',
}) => {
  const theme = useTheme();
  const { MenuFrame } = useSkin();
  const getHeader = () => {
    switch (phase) {
      case 'list':
        return 'Your Providers';
      case 'presets':
        return 'Add Provider';
      case 'accounts':
        return `Accounts: ${selectedProviderName ?? 'Provider'}`;
      case 'account_login':
        return `Log in: ${selectedProviderName ?? 'Provider'}`;
      case 'wizard_type':
        return 'Step 2: Provider Type';
      case 'edit_fields':
        return 'Review & Save Provider';
      case 'confirm_delete':
        return `Delete Provider: ${selectedProviderName}`;
      case 'confirm_discard':
        return 'Discard Changes?';
      case 'wizard_name':
        return 'Step 1: Provider Name';
      case 'wizard_url':
        return 'Step 3: Base URL';
      case 'wizard_key':
        return 'Step 4: API Key';
      case 'export_password':
        return 'Export API-Key Providers';
      case 'export_result':
        return 'Exported Providers';
      case 'import_bundle':
        return 'Import API-Key Providers (1/3)';
      case 'import_password':
        return 'Import API-Key Providers (2/3)';
      case 'import_mode':
        return 'Import API-Key Providers (3/3)';
      default:
        return 'Manage Providers';
    }
  };

  const getFooter = () => {
    let hints: MenuHint[];
    switch (phase) {
      case 'list':
        hints = [
          ['↑↓', 'navigate'],
          ['⏎', 'edit provider (enable/disable, API key)'],
          ['Del', 'delete custom provider'],
          ['Esc', 'close'],
        ];
        break;
      case 'accounts':
        hints = [
          ['↑↓', 'navigate'],
          ['⏎', 'use from next session'],
          ['Del', 'sign out'],
          ['Esc', 'back'],
        ];
        break;
      case 'account_login':
        hints = [
          ['type', 'paste redirected URL'],
          ['⏎', 'submit'],
          ['Esc', 'cancel'],
        ];
        break;
      case 'confirm_delete':
      case 'confirm_discard':
      case 'wizard_type':
      case 'import_mode':
        hints = [
          ['↑↓', 'navigate'],
          ['⏎', 'select'],
          ['Esc', 'back'],
        ];
        break;
      case 'presets':
        hints = [
          ['type', 'filter presets'],
          ['↑↓', 'navigate'],
          ['⏎', 'select'],
          ['Esc', 'back'],
        ];
        break;
      case 'edit_fields':
        hints = [
          ['↑↓', 'navigate'],
          ['⏎', 'modify field / save'],
          ['Esc', 'cancel'],
        ];
        break;
      case 'wizard_name':
      case 'wizard_url':
      case 'wizard_key':
      case 'export_password':
      case 'import_bundle':
      case 'import_password':
        hints = [
          ['type', 'value below'],
          ['⏎', 'confirm'],
          ['Esc', 'back'],
        ];
        break;
      case 'export_result':
        hints = [
          ['⏎', 'copy to clipboard'],
          ['Esc', 'back'],
        ];
        break;
      default:
        return null;
    }
    return <MenuFooter hints={hints} />;
  };

  const getBorderColor = () => {
    if (errorMessage) return theme.danger;
    if (phase === 'confirm_delete' || phase === 'confirm_discard') return theme.danger;
    return theme.accent;
  };

  // Render a help card for text prompt wizard steps
  const renderTextWizardPrompt = () => {
    let description = '';
    let currentValue = '';

    if (phase === 'wizard_name') {
      description = 'Enter a unique name for this provider. Example: local-llama';
      currentValue = draft?.name || '';
    } else if (phase === 'wizard_url') {
      description = 'Enter the Base API URL (e.g. http://localhost:11434/v1).';
      currentValue = draft?.baseUrl || '';
    } else if (phase === 'wizard_key') {
      description = draft?.apiKey
        ? 'Enter a replacement API key, or leave empty to keep the current key.'
        : 'Enter the API key for credentials. Leave empty if none required.';
      currentValue = draft?.apiKey ? '********' : '';
    } else if (phase === 'export_password') {
      description =
        'Enter a password to encrypt your saved API-key providers. Model preferences and OAuth sign-ins are not included.';
    } else if (phase === 'import_bundle') {
      description = 'Paste the encrypted provider string (term2-providers-v1:...) exported from another computer.';
    } else if (phase === 'import_password') {
      description = 'Enter the password that was used when exporting this provider string.';
    }

    return (
      <MenuFrame
        title={getHeader()}
        borderColor={getBorderColor()}
        hasItems={false}
        footer={getFooter()}
        footerPlacement="inside"
      >
        <Box marginTop={1} flexDirection="column">
          <Text color={theme.textSubtle}>{description}</Text>
          {currentValue && (
            <Box marginTop={1}>
              <Text color={theme.warning}>Current draft value: </Text>
              <Text color={theme.text}>{currentValue}</Text>
            </Box>
          )}
          {errorMessage && (
            <Box marginTop={1}>
              <Text color={theme.danger}>
                {GLYPH_WARNING} {errorMessage}
              </Text>
            </Box>
          )}
        </Box>
      </MenuFrame>
    );
  };

  const renderLoginPrompt = () => (
    <MenuFrame
      title={getHeader()}
      borderColor={getBorderColor()}
      hasItems={false}
      footer={getFooter()}
      footerPlacement="inside"
    >
      <Box marginTop={1} flexDirection="column">
        {login?.url ? (
          <>
            <Text color={theme.textSubtle}>
              Open this link in a browser and sign in (copied to your clipboard when the terminal allows it):
            </Text>
            <Box marginTop={1}>
              <Text color={theme.text}>{login.url}</Text>
            </Box>
            <Box marginTop={1}>
              <Text color={theme.textSubtle}>
                Waiting for the browser. On a remote host the redirect cannot reach here: copy the localhost URL from
                the address bar and paste it below.
              </Text>
            </Box>
          </>
        ) : (
          <Text color={theme.textSubtle}>Starting sign-in…</Text>
        )}
        {login?.pasteMessage && (
          <Box marginTop={1}>
            <Text color={theme.warning}>
              {GLYPH_WARNING} {login.pasteMessage}
            </Text>
          </Box>
        )}
      </Box>
    </MenuFrame>
  );

  const renderExportResult = () => (
    <MenuFrame
      title={getHeader()}
      borderColor={getBorderColor()}
      hasItems={false}
      footer={getFooter()}
      footerPlacement="inside"
    >
      <Box marginTop={1} flexDirection="column">
        {exportResult ? (
          <>
            <Text color={theme.textSubtle}>
              Encrypted {exportResult.providerIds.length} provider{exportResult.providerIds.length === 1 ? '' : 's'} (
              {exportResult.providerIds.join(', ')}).
              {exportResult.copied ? ' Copied to clipboard.' : ' Copy the string below:'}
            </Text>
            <Box marginTop={1}>
              <Text color={theme.text}>{exportResult.bundle}</Text>
            </Box>
          </>
        ) : (
          <Text color={theme.textSubtle}>{transferBusy ? 'Encrypting…' : 'No export available.'}</Text>
        )}
        {errorMessage && (
          <Box marginTop={1}>
            <Text color={theme.danger}>
              {GLYPH_WARNING} {errorMessage}
            </Text>
          </Box>
        )}
      </Box>
    </MenuFrame>
  );

  if (phase === 'account_login') return renderLoginPrompt();
  if (phase === 'export_result') return renderExportResult();

  // Text wizard steps are rendered differently
  if (
    phase === 'wizard_name' ||
    phase === 'wizard_url' ||
    phase === 'wizard_key' ||
    phase === 'export_password' ||
    phase === 'import_bundle' ||
    phase === 'import_password'
  ) {
    return renderTextWizardPrompt();
  }

  const labelColumnWidth = (() => {
    let maxLen = 0;
    for (const it of activeItems) {
      let p = '  ';
      let l = it.label;
      if (it.kind === 'add-provider') {
        p = '+ ';
      } else if (it.kind === 'action') {
        p = it.tone === 'destructive' ? '× ' : '  ';
      } else if (it.kind === 'field' && it.detail) {
        l = `${it.label}: ${it.detail}`;
      }
      maxLen = Math.max(maxLen, p.length + l.length);
    }
    return maxLen + 2;
  })();

  const selectedItem = activeItems[selectedIndex];

  return (
    <Box flexDirection="column">
      <Box marginBottom={0}>
        <Text color={theme.accent} bold underline>
          {getHeader()}
        </Text>
      </Box>
      {phase === 'presets' && (
        <Box flexDirection="column">
          <Text color={theme.textSubtle}>Connection templates · Filter: {presetQuery || '<all>'}</Text>
          {selectedItem?.kind === 'preset' && <Text color={theme.textSubtle}>{selectedItem.docsUrl}</Text>}
        </Box>
      )}
      {phase === 'confirm_delete' && (
        <Box marginTop={1} marginBottom={0}>
          <Text color={theme.danger} bold>
            {GLYPH_WARNING} WARNING: Are you sure you want to delete this provider? This action cannot be undone.
          </Text>
        </Box>
      )}
      {phase === 'confirm_discard' && (
        <Box marginTop={1} marginBottom={0}>
          <Text color={theme.warning} bold>
            {GLYPH_WARNING} You have unsaved changes. Discard them?
          </Text>
        </Box>
      )}
      {errorMessage && phase !== 'edit_fields' && (
        <Box marginTop={1} marginBottom={0}>
          <Text color={theme.danger}>
            {GLYPH_WARNING} {errorMessage}
          </Text>
        </Box>
      )}
      <MenuContainer
        items={activeItems}
        selectedIndex={selectedIndex}
        scrollOffset={scrollOffset}
        borderColor={getBorderColor()}
        footer={getFooter()}
        isInactive={(item) => item.kind === 'provider' && item.id === 'codex' && !allowCodexSelection}
        renderItem={(item, index, isSelected, isInactive) => {
          let label = item.label;
          let prefix = '  ';
          let suffix = '';
          let color = isSelected ? theme.accent : theme.text;
          let bold = isSelected;

          if (item.kind === 'provider') {
            const unavailable = item.hasCredentials === false;
            const disabled = item.isDisabled === true;
            color = isInactive
              ? theme.textSubtle
              : unavailable
              ? theme.warning
              : isSelected
              ? theme.accent
              : theme.text;
            if (item.id === 'codex') {
              suffix = unavailable
                ? 'Not logged in on this host · Run `term2 --codex-login`'
                : 'Enter to manage Codex accounts';
            } else if (item.id === 'grok') {
              suffix = unavailable ? 'Not logged in · Enter to log in, or run `term2 --grok-login`' : '';
            } else if (unavailable) {
              suffix = 'API key not configured on this host · Enter to configure';
            }
            if (disabled) {
              color = isSelected ? theme.accent : theme.textSubtle;
            }
          } else if (item.kind === 'add-provider') {
            prefix = '+ ';
            color = isSelected ? theme.accent : theme.warning;
          } else if (item.kind === 'action') {
            prefix = item.tone === 'destructive' ? '× ' : '  ';
            color =
              item.tone === 'destructive'
                ? isSelected
                  ? theme.danger
                  : theme.danger
                : isSelected
                ? theme.accent
                : theme.text;
            bold = isSelected || item.tone === 'destructive';
          } else if (item.kind === 'field' || item.kind === 'type') {
            prefix = '  ';
            if (item.kind === 'field' && item.detail) {
              label = `${item.label}: ${item.detail}`;
            }
          } else if (item.kind === 'account') {
            // "in use" is what this session is authenticating as right now;
            // "next session" is a selection that has not taken effect yet.
            prefix = item.isInUse ? '● ' : item.isSelected ? '◉ ' : '  ';
            color = item.isInUse
              ? theme.success
              : item.isSelected
              ? theme.accent
              : isSelected
              ? theme.accent
              : theme.text;
            bold = item.isInUse;
            suffix = item.isInUse
              ? item.isSelected
                ? 'in use'
                : 'in use · reverts next session'
              : item.isSelected
              ? 'selected · takes effect next session'
              : '';
          } else if (item.kind === 'note') {
            prefix = '  ';
            color = theme.textSubtle;
          }

          const isDestructive = item.kind === 'action' && item.tone === 'destructive';
          if (isDestructive) {
            color = isSelected ? theme.danger : theme.danger;
          }

          if (phase === 'edit_fields' && item.kind === 'field') {
            const error = item.fieldKey ? fieldErrors?.[item.fieldKey] : undefined;
            return (
              <Box key={`${index}-${item.kind}-${item.label}`} flexDirection="column">
                <Box flexDirection="row">
                  <SelectionMarker selected={isSelected} />
                  <Box width={labelColumnWidth} flexDirection="row" flexShrink={0}>
                    <Text color={color} bold={bold}>
                      {prefix}
                      {label}
                    </Text>
                  </Box>
                  {suffix ? <Text color={theme.textSubtle}>{suffix}</Text> : null}
                </Box>
                {error ? (
                  <Box marginLeft={4}>
                    <Text color={theme.danger}>
                      {GLYPH_WARNING} {error}
                    </Text>
                  </Box>
                ) : null}
              </Box>
            );
          }

          return (
            <Box key={`${index}-${item.kind}-${item.label}`} flexDirection="row">
              <SelectionMarker selected={isSelected} />
              <Box width={labelColumnWidth} flexDirection="row" flexShrink={0}>
                <Text color={color} bold={bold}>
                  {prefix}
                  {label}
                </Text>
              </Box>
              {suffix ? <Text color={theme.textSubtle}>{suffix}</Text> : null}
            </Box>
          );
        }}
      />
    </Box>
  );
};

export default ProviderSelectionMenu;
