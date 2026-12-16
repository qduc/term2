'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { bffRequest } from '@/lib/transport';

/** The launcher's authorization can end even while the chat is idle. */
export function LanConnection() {
  const [status, setStatus] = useState<'online' | 'offline' | 'revoked'>('online');
  useEffect(() => {
    if (!/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(location.hostname)) return;
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const check = async () => {
      const result = await bffRequest('/api/term2/lan', { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(5000) }).catch(() => null);
      if (stopped || result?.status === 404) return;
      if (result?.status === 401) {
        setStatus('revoked');
        return;
      }
      setStatus(result?.ok ? 'online' : 'offline');
      timer = setTimeout(check, result?.ok ? 10000 : 3000);
    };
    void check();
    return () => { stopped = true; clearTimeout(timer); };
  }, []);
  if (status === 'online') return null;
  if (status === 'offline') return (
    <p role="status" className="fixed inset-x-0 top-0 z-50 bg-muted p-2 text-center text-ui text-foreground">
      Connection lost. Retrying every 3 seconds…
    </p>
  );
  return (
    <Dialog open>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>This browser is no longer paired</DialogTitle>
          <DialogDescription>Access expired or was revoked. Get a new code from your server.</DialogDescription>
        </DialogHeader>
        <Button onClick={() => location.replace('/')}>Pair again</Button>
      </DialogContent>
    </Dialog>
  );
}
