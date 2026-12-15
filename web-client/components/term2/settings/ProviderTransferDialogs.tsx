'use client';

import { useState } from 'react';
import { ArrowDownToLine, ArrowUpFromLine, Check, CircleAlert, Copy, Eye, EyeOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { Switch } from '@/components/ui/switch';
import { useServerData } from '../shell/ShellContext';

function formatImportSummary(res: {
  readonly imported: readonly string[];
  readonly overwritten: readonly string[];
  readonly skipped: readonly string[];
}): string {
  const parts: string[] = [];
  if (res.imported.length > 0) parts.push(`imported ${res.imported.length} (${res.imported.join(', ')})`);
  if (res.overwritten.length > 0) parts.push(`overwrote ${res.overwritten.length} (${res.overwritten.join(', ')})`);
  if (res.skipped.length > 0) parts.push(`skipped ${res.skipped.length} existing (${res.skipped.join(', ')})`);
  if (parts.length === 0) return 'No providers found in bundle.';
  const joined = parts.join('; ');
  return `${joined.charAt(0).toUpperCase()}${joined.slice(1)}.`;
}

export function ProviderTransferActions() {
  const [exportOpen, setExportOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);

  return (
    <>
      <div className="mt-2 flex items-center gap-1 border-t border-border pt-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="flex-1 justify-start text-muted-foreground"
          onClick={() => setExportOpen(true)}
        >
          <ArrowUpFromLine />
          Export
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="flex-1 justify-start text-muted-foreground"
          onClick={() => setImportOpen(true)}
        >
          <ArrowDownToLine />
          Import
        </Button>
      </div>
      <ExportProvidersDialog open={exportOpen} onOpenChange={setExportOpen} />
      <ImportProvidersDialog open={importOpen} onOpenChange={setImportOpen} />
    </>
  );
}

export function ExportProvidersDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const data = useServerData();
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ bundle: string; providerIds: string[] } | null>(null);
  const [copied, setCopied] = useState(false);

  const reset = () => {
    setPassword('');
    setShowPassword(false);
    setBusy(false);
    setError(null);
    setResult(null);
    setCopied(false);
  };

  const handleOpenChange = (next: boolean) => {
    if (!next) reset();
    onOpenChange(next);
  };

  const handleExport = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await data.providers.exportProviders(password);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setPassword('');
      setResult({ bundle: res.bundle, providerIds: res.providerIds });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to export providers.');
    } finally {
      setBusy(false);
    }
  };

  const handleCopy = async () => {
    if (!result) return;
    try {
      await navigator.clipboard.writeText(result.bundle);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setError('Could not copy automatically. Select the text above and copy it manually.');
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Export providers</DialogTitle>
          <DialogDescription>
            Encrypt your saved API-key providers with a password to copy and paste onto another computer. Model
            preferences and OAuth sign-ins are not included.
          </DialogDescription>
        </DialogHeader>

        {!result ? (
          <form onSubmit={handleExport} className="space-y-3">
            <div className="space-y-1.5">
              <label htmlFor="export-providers-password" className="block text-ui font-medium text-foreground">
                Encryption password
              </label>
              <div className="flex items-center gap-1.5">
                <Input
                  id="export-providers-password"
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Enter a password for this export"
                  autoComplete="new-password"
                  autoFocus
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  onClick={() => setShowPassword((prev) => !prev)}
                >
                  {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </Button>
              </div>
            </div>

            {error && (
              <Notice tone="destructive" icon={<CircleAlert />}>
                {error}
              </Notice>
            )}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={!password || busy}>
                {busy ? 'Encrypting…' : 'Export'}
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <div className="space-y-3">
            <Notice tone="success">
              Encrypted {result.providerIds.length} provider{result.providerIds.length === 1 ? '' : 's'}:{' '}
              {result.providerIds.join(', ')}.
            </Notice>
            <div className="space-y-1.5">
              <label htmlFor="export-providers-bundle" className="block text-ui font-medium text-foreground">
                Encrypted string
              </label>
              <textarea
                id="export-providers-bundle"
                readOnly
                rows={4}
                value={result.bundle}
                onFocus={(e) => e.currentTarget.select()}
                className="w-full resize-none rounded-control border border-input bg-muted px-2.5 py-2 font-mono text-code text-foreground break-all focus:border-brand focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>

            {error && (
              <Notice tone="destructive" icon={<CircleAlert />}>
                {error}
              </Notice>
            )}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>
                Done
              </Button>
              <Button type="button" onClick={handleCopy}>
                {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
                {copied ? 'Copied' : 'Copy string'}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function ImportProvidersDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const data = useServerData();
  const [bundle, setBundle] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [overwrite, setOverwrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<string | null>(null);

  const reset = () => {
    setBundle('');
    setPassword('');
    setShowPassword(false);
    setOverwrite(false);
    setBusy(false);
    setError(null);
    setSummary(null);
  };

  const handleOpenChange = (next: boolean) => {
    if (!next) reset();
    onOpenChange(next);
  };

  const handleImport = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!bundle.trim() || !password || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await data.providers.importProviders({ bundle, password, overwrite });
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setBundle('');
      setPassword('');
      setSummary(formatImportSummary(res));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to import providers.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Import providers</DialogTitle>
          <DialogDescription>
            Paste an encrypted provider string exported from another computer and enter its password.
          </DialogDescription>
        </DialogHeader>

        {!summary ? (
          <form onSubmit={handleImport} className="space-y-3">
            <div className="space-y-1.5">
              <label htmlFor="import-providers-bundle" className="block text-ui font-medium text-foreground">
                Encrypted string
              </label>
              <textarea
                id="import-providers-bundle"
                rows={4}
                value={bundle}
                onChange={(e) => setBundle(e.target.value)}
                placeholder="term2-providers-v1:..."
                autoFocus
                className="w-full resize-none rounded-control border border-input bg-card px-2.5 py-2 font-mono text-code text-foreground placeholder:text-muted-foreground break-all focus:border-brand focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="import-providers-password" className="block text-ui font-medium text-foreground">
                Decryption password
              </label>
              <div className="flex items-center gap-1.5">
                <Input
                  id="import-providers-password"
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Enter export password"
                  autoComplete="off"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  onClick={() => setShowPassword((prev) => !prev)}
                >
                  {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </Button>
              </div>
            </div>

            <div className="flex items-center justify-between gap-3 rounded-control border border-border px-2.5 py-2">
              <div className="min-w-0">
                <label htmlFor="import-providers-overwrite" className="block text-ui font-medium text-foreground">
                  Overwrite existing providers
                </label>
                <p className="text-meta text-muted-foreground">
                  When off, providers already configured here are skipped.
                </p>
              </div>
              <Switch
                id="import-providers-overwrite"
                checked={overwrite}
                onCheckedChange={setOverwrite}
              />
            </div>

            {error && (
              <Notice tone="destructive" icon={<CircleAlert />}>
                {error}
              </Notice>
            )}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={!bundle.trim() || !password || busy}>
                {busy ? 'Importing…' : 'Import'}
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <div className="space-y-3">
            <Notice tone="success">{summary}</Notice>
            <DialogFooter>
              <Button type="button" onClick={() => handleOpenChange(false)}>
                Done
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
