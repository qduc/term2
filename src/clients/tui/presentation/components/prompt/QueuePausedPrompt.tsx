import React, { FC, useRef } from 'react';
import { Text, useInput, usePaste } from 'ink';
import { MenuFooter } from '../../../menus/MenuContainer.js';
import { GLYPH_WARNING, useTheme } from '../theme.js';
import { useSkin } from '../../skins/SkinContext.js';

export interface QueuePausedPromptProps {
  queueLength: number;
  pauseReason?: string | null;
  onResume: () => void;
  onDiscard: () => void;
  onCommand: (input: string) => void;
  onSubmitCommand: (input: string) => void;
}

/** Legacy source/components/prompt/QueuePausedPrompt.tsx. */
const QueuePausedPrompt: FC<QueuePausedPromptProps> = ({
  queueLength,
  pauseReason,
  onResume,
  onDiscard,
  onCommand,
  onSubmitCommand,
}) => {
  const theme = useTheme();
  const { MenuFrame } = useSkin();
  const command = useRef<string | null>(null);
  const openCommand = (text: string) => {
    if (!text.startsWith('/')) return;
    command.current = text;
    onCommand(text);
  };
  usePaste(openCommand);
  useInput((input, key) => {
    // Paste and Enter can reach Ink in one read, before the composer mounts.
    // Only this still-mounted owner can submit the draft in that batch.
    if (command.current !== null) {
      if (key.return) {
        const draft = command.current;
        command.current = null;
        onSubmitCommand(draft);
      }
      return;
    }
    if (input.startsWith('/')) {
      openCommand(input);
      return;
    }

    if (input === 'r' || input === 'R') {
      onResume();
      return;
    }

    if (input === 'x' || input === 'X') {
      onDiscard();
      return;
    }

    // Esc must never implicitly discard queued messages.
    if (key.escape) return;
  });

  return (
    <MenuFrame borderColor={theme.borderActive} hasItems={false} footerPlacement="outside">
      <Text color={theme.warning}>
        {GLYPH_WARNING} Queue paused: {queueLength} {queueLength === 1 ? 'item' : 'items'} pending.
        {pauseReason === 'failure' ? ' Last turn failed.' : ''}
      </Text>
      <MenuFooter
        hints={[
          ['r', 'resume'],
          ['x', 'discard'],
          ['/', 'commands (keep paused)'],
        ]}
      />
    </MenuFrame>
  );
};

export default QueuePausedPrompt;
