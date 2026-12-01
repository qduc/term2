import React, { FC, useEffect, useRef } from 'react';
import { Box, measureElement, type DOMElement } from 'ink';
import { useTerminalColumns } from '../../hooks/use-terminal-columns.js';
import { buildVersion } from '../../../../../shared/utils/output/build-version.js';
import { useSetting } from '../../hooks/use-setting.js';
import type { ISettingsService } from '../../../../../shared/service-interfaces.js';
import { useSkin } from '../../skins/SkinContext.js';

interface BannerProps {
  settingsService: ISettingsService;
  providerLabel: string;
  onHeightChange?: (height: number) => void;
}

const Banner: FC<BannerProps> = ({ settingsService, providerLabel, onHeightChange }) => {
  const container = useRef<DOMElement>(null);
  // Ink recomputes Yoga on resize without rerendering React. The width hook makes
  // the measurement run again after a wrap or a skin's responsive layout changes.
  useTerminalColumns();
  useEffect(() => {
    if (container.current && onHeightChange) onHeightChange(measureElement(container.current).height);
  });
  const { Banner: SkinBanner } = useSkin();
  const selection = useSetting(settingsService, 'agent.modelSelection');
  const model = selection.model;
  const reasoningEffort = useSetting(settingsService, 'agent.reasoningEffort') ?? 'default';

  const banner = (
    <SkinBanner version={buildVersion} providerLabel={providerLabel} model={model} reasoningEffort={reasoningEffort} />
  );
  return onHeightChange ? (
    <Box ref={container} flexDirection="column">
      {banner}
    </Box>
  ) : (
    banner
  );
};

export default Banner;
