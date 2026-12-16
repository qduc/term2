'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { StatusDot } from '@/components/ui/status-dot';
import { bffRequest } from '@/lib/transport';

const LAN_ENDPOINT = '/api/term2/lan';

interface Device {
  id: string;
  name: string;
  client: string;
  address: string;
  paired: number;
  lastSeen: number;
  until: number;
  online: boolean;
}

interface LanDevices {
  admin: boolean;
  auth: boolean;
  origin: string;
  current: string | null;
  pairingExpires?: number | null;
  devices: Device[];
}

type DeviceAction =
  | { action: 'rename'; id: string; name: string }
  | { action: 'revoke'; id: string }
  | { action: 'revoke-all' | 'pair' | 'logout' };

interface Pairing {
  code: string;
  expires: number;
  qr: string;
}

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function DeviceTime({ value }: { value: number }) {
  if (!value) return <>—</>;
  return <time dateTime={new Date(value).toISOString()}>{dateTime.format(value)}</time>;
}

async function readLanDevices(signal?: AbortSignal): Promise<LanDevices | null> {
  const response = await bffRequest(LAN_ENDPOINT, { cache: 'no-store', signal });
  if (response.status === 404) return null;
  if (response.status !== 200) throw new Error('Device settings could not be loaded.');
  const data = await response.json() as LanDevices | null;
  if (!data || typeof data.auth !== 'boolean' || typeof data.admin !== 'boolean' || !Array.isArray(data.devices)) {
    throw new Error('Invalid device settings response.');
  }
  return data;
}

/** undefined while checking; null if the endpoint is unavailable. Other settings don't wait on this. */
export function useLanDevices() {
  const [lan, setLan] = useState<LanDevices | null>();
  const refresh = useCallback(async (signal?: AbortSignal) => {
    const next = await readLanDevices(signal);
    if (!signal?.aborted) setLan(next);
    return next;
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal).catch(() => {
      if (!controller.signal.aborted) setLan(null);
    });
    return () => controller.abort();
  }, [refresh]);

  return { lan, refresh };
}

export function DevicesSection({ lan, refresh, onConfirm }: {
  lan: LanDevices;
  refresh: (signal?: AbortSignal) => Promise<LanDevices | null>;
  onConfirm: (request: { title: string; description: string; confirmLabel: string; action: () => void }) => void;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);

  // The terminal or another local tab can replace the code, and browsers can pair while this dialog is open.
  useEffect(() => {
    if (!lan.admin || !lan.auth || busy) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const update = async () => {
      try {
        const latest = await refresh(controller.signal);
        if (controller.signal.aborted) return;
        setStale(false);
        if (pairing && latest?.pairingExpires !== pairing.expires) setPairing(null);
      } catch {
        if (!controller.signal.aborted) setStale(true);
      }
      if (!controller.signal.aborted) timer = setTimeout(update, pairing ? 2000 : 10000);
    };
    timer = setTimeout(update, pairing ? 2000 : 10000);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [busy, lan.admin, lan.auth, pairing, refresh]);

  const act = async (request: DeviceAction) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await bffRequest(LAN_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      if (response.status !== 200) throw new Error('Device action failed.');
      if (request.action === 'logout') {
        window.location.replace('/');
        return;
      }
      if (request.action === 'pair') {
        setPairing(await response.json() as Pairing);
        return;
      }
      if (request.action === 'rename' || request.action === 'revoke' || request.action === 'revoke-all') {
        setExpanded(null);
      }
      try {
        await refresh();
      } catch {
        setError('The action succeeded, but the device list could not be refreshed. Reopen Settings to see the latest list.');
      }
    } catch {
      setError('The device action could not be completed. Try again.');
    } finally {
      setBusy(false);
    }
  };

  if (!lan.auth) {
    return (
      <Notice tone="warning" title="Device authentication is off">
        Browsers that can reach term2 on the local network can connect without pairing.
      </Notice>
    );
  }

  const devices = lan.admin ? lan.devices : lan.devices.filter((device) => device.id === lan.current);
  return (
    <div className="mt-4 space-y-4">
      {lan.origin.startsWith('http:') && (
        <Notice tone="warning" title="Unencrypted connection">
          Network traffic, including codes and session cookies, can be intercepted. Use HTTPS on untrusted networks.
        </Notice>
      )}
      {error && <p role="alert" className="text-ui text-destructive">{error}</p>}
      {stale && <p role="status" className="text-ui text-muted-foreground">Could not refresh devices. Retrying…</p>}
      {lan.admin ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-ui text-muted-foreground">This browser has local admin access.</p>
          <Button type="button" size="sm" disabled={busy} onClick={() => void act({ action: 'pair' })}>
            Generate pairing code
          </Button>
        </div>
      ) : (
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void act({ action: 'logout' })}>
          Log out of this browser
        </Button>
      )}

      {devices.length === 0 ? (
        <p className="text-ui text-muted-foreground">{lan.admin ? 'No paired devices.' : 'No device information is available.'}</p>
      ) : (
        <ul className="divide-y border-y">
          {devices.map((device) => {
            const open = expanded === device.id;
            const label = device.name || device.client || 'Unnamed browser';
            return (
              <li key={device.id} className="space-y-2 py-2.5">
                <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1">
                  <div className="min-w-0">
                    <span className="break-words text-body font-semibold">{label}</span>
                    {device.id === lan.current && <span className="ml-2 text-meta text-muted-foreground">This browser</span>}
                  </div>
                  <span className="flex items-center gap-1.5 text-meta text-muted-foreground">
                    <StatusDot tone={device.online ? 'success' : 'off'} />
                    {device.online ? 'Online' : 'Offline'}
                  </span>
                  <p className="break-words text-meta text-muted-foreground">
                    {device.client && device.client !== label && <>{device.client} · </>}
                    {device.address && <>{device.address} · </>}
                    Last seen <DeviceTime value={device.lastSeen} />
                  </p>
                  {lan.admin && (
                    <Button type="button" size="sm" variant="ghost" aria-expanded={open} aria-label={`Manage ${label}`}
                      disabled={busy} onClick={() => { setExpanded(open ? null : device.id); setName(device.name); }}>
                      {open ? 'Close' : 'Manage'}
                    </Button>
                  )}
                </div>
                <p className="text-meta text-muted-foreground">
                  Paired <DeviceTime value={device.paired} /> · Access expires <DeviceTime value={device.until} />
                </p>
                {lan.admin && open && (
                  <form data-settings-inline-open className="flex flex-wrap items-center gap-2 border-t pt-2" onSubmit={(event) => {
                    event.preventDefault();
                    if (name.trim() && name.trim() !== device.name) void act({ action: 'rename', id: device.id, name: name.trim() });
                  }}>
                    <Input aria-label="Device name" maxLength={60} value={name} onChange={(event) => setName(event.target.value)}
                      disabled={busy} className="min-w-32 flex-1" />
                    <Button type="submit" size="sm" variant="outline" disabled={busy || !name.trim() || name.trim() === device.name}>
                      Save name
                    </Button>
                    <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => onConfirm({
                      title: `Revoke access for ${label}?`,
                      description: 'This browser will need to pair again to use term2.',
                      confirmLabel: 'Revoke access',
                      action: () => void act({ action: 'revoke', id: device.id }),
                    })}>Revoke access</Button>
                  </form>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {lan.admin && devices.length > 0 && (
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => onConfirm({
          title: 'Revoke access for all paired devices?',
          description: 'All paired browsers will need to pair again. Local admin access is not affected.',
          confirmLabel: 'Revoke all access',
          action: () => void act({ action: 'revoke-all' }),
        })}>Revoke all access</Button>
      )}

      {lan.admin && (
        <Dialog open={pairing !== null} onOpenChange={(open) => {
          if (open) return;
          setPairing(null);
          setError(null);
          setBusy(true);
          void refresh()
            .catch(() => setError('The device list could not be refreshed. Reopen Settings to try again.'))
            .finally(() => setBusy(false));
        }}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Pair a device</DialogTitle>
              <DialogDescription>
                On the device you want to pair, scan the QR code, or open <span className="break-all">{lan.origin}</span> and enter the code.
              </DialogDescription>
            </DialogHeader>
            {pairing && (
              <div className="grid justify-items-center gap-2">
                {/* The server sends a data URL; no image optimization or network request is needed. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={pairing.qr} alt="Device pairing QR code" className="size-48" />
                <p className="text-title font-semibold">{pairing.code}</p>
                <p className="text-meta text-muted-foreground">Expires <DeviceTime value={pairing.expires} /></p>
              </div>
            )}
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
