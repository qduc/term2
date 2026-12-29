'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ChevronDown, Monitor } from 'lucide-react';
import { isRemoteShell } from '@/lib/transport';

const pathLabels = {
  direct: 'Direct WebRTC',
  turn: 'Encrypted TURN relay',
  websocket: 'Encrypted WebSocket relay',
};
type RemoteState = {
  name: string;
  status: 'connecting' | 'connected' | 'disconnected' | 'revoked';
  path?: keyof typeof pathLabels;
  limited?: boolean;
};
type RemoteWindow = Window & {
  __TERM2_REMOTE_UI__?: boolean;
  __TERM2_REMOTE_STATE__?: RemoteState;
  __TERM2_REMOTE_SWITCH__?: () => void;
  __TERM2_REMOTE_DISCONNECT__?: () => void;
};

/** The injected adapter remains optional so older remote hosts keep working. */
export function RemoteConnection() {
  const [state, setState] = useState<RemoteState | null>(null);
  useEffect(() => {
    if (!isRemoteShell()) return;
    const remote = window as RemoteWindow;
    const update = () => {
      if (!remote.__TERM2_REMOTE_STATE__) return;
      remote.__TERM2_REMOTE_UI__ = true;
      setState(remote.__TERM2_REMOTE_STATE__);
    };
    window.addEventListener('term2-remote-state', update);
    update();
    window.dispatchEvent(new Event('term2-remote-ready'));
    return () => {
      delete remote.__TERM2_REMOTE_UI__;
      window.removeEventListener('term2-remote-state', update);
    };
  }, []);
  if (!state) return null;
  const labels = {
    connecting: 'Connecting',
    connected: 'Connected',
    disconnected: state.limited ? 'Relay busy' : 'Disconnected',
    revoked: 'Access removed',
  };
  const remote = window as RemoteWindow;
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-meta text-muted-foreground" role="status">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="sm" className="min-w-0 max-w-full">
            <Monitor aria-hidden="true" />
            <span className="truncate">{state.name || 'Computer'} · {labels[state.status]}</span>
            <ChevronDown aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-max max-w-(--radix-dropdown-menu-content-available-width)">
          {state.status === 'connected' && state.path && pathLabels[state.path] && (
            <>
              <DropdownMenuLabel className="text-muted-foreground">
                {pathLabels[state.path]}
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
            </>
          )}
          {remote.__TERM2_REMOTE_SWITCH__ && <DropdownMenuItem onSelect={remote.__TERM2_REMOTE_SWITCH__}>Switch computers</DropdownMenuItem>}
          {remote.__TERM2_REMOTE_DISCONNECT__ && <DropdownMenuItem onSelect={remote.__TERM2_REMOTE_DISCONNECT__}>Disconnect</DropdownMenuItem>}
        </DropdownMenuContent>
      </DropdownMenu>
      {state.status === 'disconnected' && <Button variant="ghost" size="sm" onClick={() => location.reload()}>Retry</Button>}
    </div>
  );
}
