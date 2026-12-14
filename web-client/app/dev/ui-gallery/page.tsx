import { notFound } from 'next/navigation';
import {
  AlertTriangle,
  ArrowDown,
  Check,
  Info,
  OctagonAlert,
  Plus,
  Search,
  Settings,
  X,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Chip } from '@/components/ui/chip';
import { Input } from '@/components/ui/input';
import { Kbd } from '@/components/ui/kbd';
import { Notice } from '@/components/ui/notice';
import { SectionHeading } from '@/components/ui/section-heading';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { StatusDot } from '@/components/ui/status-dot';
import { Switch } from '@/components/ui/switch';

// Development-only specimen for the token system (docs/plans/web-client/web-ui-token-system.md,
// section 4.8): every token, and every components/ui component and primitive in every variant,
// rendered light and dark side by side. Run `pnpm dev:web` and open /dev/ui-gallery.
// Overlay contents (dialog, popover, menu, tooltip) are static renditions with the same token
// classes the real portals render; everything else is the real component.

function Panel({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="rounded-card border border-border bg-sidebar p-4">
      <div className="mb-3 text-meta font-medium tracking-wide text-muted-foreground uppercase">{label}</div>
      {children}
    </div>
  );
}

/** The same specimen in light and dark: the second column redefines the tokens under `.dark`. */
function Both({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <section>
      <SectionHeading label={label} className="mb-2" />
      <div className="grid gap-3 lg:grid-cols-2">
        <Panel label="Light">
          <div className="text-foreground">{children}</div>
        </Panel>
        <div className="dark rounded-card border border-border bg-sidebar p-4 text-foreground">
          <div className="mb-3 text-meta font-medium tracking-wide text-muted-foreground uppercase">Dark</div>
          {children}
        </div>
      </div>
    </section>
  );
}

const COLOUR_SWATCHES: readonly { token: string; className: string }[] = [
  { token: '--background', className: 'bg-background' },
  { token: '--sidebar', className: 'bg-sidebar' },
  { token: '--card', className: 'bg-card' },
  { token: '--muted', className: 'bg-muted' },
  { token: '--accent', className: 'bg-accent' },
  { token: '--selected', className: 'bg-selected' },
  { token: '--border', className: 'bg-border' },
  { token: '--input', className: 'bg-input' },
  { token: '--primary', className: 'bg-primary' },
  { token: '--brand', className: 'bg-brand' },
  { token: '--brand-subtle', className: 'bg-brand-subtle' },
  { token: '--brand-border', className: 'bg-brand-border' },
  { token: '--success', className: 'bg-success' },
  { token: '--success-subtle', className: 'bg-success-subtle' },
  { token: '--warning', className: 'bg-warning' },
  { token: '--warning-subtle', className: 'bg-warning-subtle' },
  { token: '--warning-border', className: 'bg-warning-border' },
  { token: '--destructive', className: 'bg-destructive' },
  { token: '--destructive-subtle', className: 'bg-destructive-subtle' },
  { token: '--destructive-border', className: 'bg-destructive-border' },
  { token: '--overlay', className: 'bg-overlay' },
];

const TEXT_SWATCHES: readonly { token: string; className: string }[] = [
  { token: '--foreground', className: 'text-foreground' },
  { token: '--muted-foreground', className: 'text-muted-foreground' },
  { token: '--primary-foreground', className: 'text-primary-foreground' },
  { token: '--brand-text', className: 'text-brand-text' },
  { token: '--success', className: 'text-success' },
  { token: '--warning', className: 'text-warning' },
  { token: '--destructive', className: 'text-destructive' },
];

function TokenSpecimen() {
  return (
    <Both label="Colour tokens">
      <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
        {COLOUR_SWATCHES.map(({ token, className }) => (
          <div key={token}>
            <div className={`h-9 rounded-control border border-border ${className}`} />
            <div className="mt-1 truncate text-meta text-muted-foreground">{token}</div>
          </div>
        ))}
      </div>
      <div className="mt-3 grid grid-cols-3 gap-2 sm:grid-cols-4">
        {TEXT_SWATCHES.map(({ token, className }) => (
          <div key={token} className="rounded-control border border-border bg-card px-2 py-1.5">
            <span className={`text-ui font-semibold ${className}`}>Aa</span>
            <div className="mt-0.5 truncate text-meta text-muted-foreground">{token}</div>
          </div>
        ))}
        <div className="rounded-control border border-border bg-card px-2 py-1.5">
          <span className="inline-block rounded-sm px-1 ring-2 ring-ring">
            <span className="text-ui font-semibold text-foreground">Aa</span>
          </span>
          <div className="mt-0.5 truncate text-meta text-muted-foreground">--ring</div>
        </div>
        <div className="rounded-control border border-border bg-card px-2 py-1.5">
          <span className="text-ui font-semibold text-foreground">
            Selected{' '}
            <span style={{ background: 'var(--selection)' }}>text</span>
          </span>
          <div className="mt-0.5 truncate text-meta text-muted-foreground">--selection</div>
        </div>
      </div>
    </Both>
  );
}

function TypeSpecimen() {
  const rows = [
    { className: 'text-title', spec: 'text-title · 22/28 · 600 · −0.01em' },
    { className: 'text-body', spec: 'text-body · 14/22' },
    { className: 'text-ui', spec: 'text-ui · 13/18' },
    { className: 'text-meta', spec: 'text-meta · 12/16' },
    { className: 'font-mono text-code', spec: 'text-code · 12/16 with font-mono' },
  ];
  return (
    <Both label="Type scale">
      <div className="space-y-2.5">
        {rows.map(({ className, spec }) => (
          <div key={spec} className="flex flex-wrap items-baseline gap-x-3">
            <span className={className}>The quick brown fox</span>
            <span className="text-meta text-muted-foreground">{spec}</span>
          </div>
        ))}
        <p className="text-meta font-medium tracking-wide text-muted-foreground uppercase">
          Uppercase meta · tracking-wide
        </p>
        <p className="text-body">
          Weights:{' '}
          <span className="font-normal">normal</span> <span className="font-medium">medium</span>{' '}
          <span className="font-semibold">semibold</span>
        </p>
      </div>
    </Both>
  );
}

function ShapeSpecimen() {
  return (
    <Both label="Radius and elevation">
      <div className="flex flex-wrap gap-3">
        {[
          ['rounded-sm', 'rounded-sm · 4'],
          ['rounded-control', 'rounded-control · 6'],
          ['rounded-card', 'rounded-card · 10'],
          ['rounded-full', 'rounded-full'],
          ['rounded-none', 'rounded-none'],
        ].map(([className, label]) => (
          <div key={label} className="text-center">
            <div className={`size-12 border border-input bg-card ${className}`} />
            <div className="mt-1 text-meta text-muted-foreground">{label}</div>
          </div>
        ))}
      </div>
      <div className="mt-4 flex flex-wrap gap-3">
        {[
          ['shadow-none', 'shadow-none'],
          ['shadow-card', 'shadow-card'],
          ['shadow-popover', 'shadow-popover'],
        ].map(([className, label]) => (
          <div key={label} className="text-center">
            <div className={`size-12 rounded-card border border-border bg-card ${className}`} />
            <div className="mt-1 text-meta text-muted-foreground">{label}</div>
          </div>
        ))}
      </div>
    </Both>
  );
}

function ButtonSpecimen() {
  return (
    <Both label="Button">
      <div className="flex flex-wrap items-center gap-2">
        <Button>Default</Button>
        <Button variant="outline">Outline</Button>
        <Button variant="secondary">Secondary (transitional)</Button>
        <Button variant="ghost">Ghost</Button>
        <Button variant="destructive">Destructive</Button>
        <Button variant="warning">Warning</Button>
        <Button variant="link">Link</Button>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button size="sm">Small</Button>
        <Button size="default">Default height</Button>
        <Button size="xs">xs (transitional)</Button>
        <Button size="icon" aria-label="Icon">
          <Plus />
        </Button>
        <Button size="icon-sm" aria-label="Icon small">
          <Plus />
        </Button>
        <Button size="icon-xs" aria-label="Icon xs transitional">
          <Plus />
        </Button>
        <Button disabled>Disabled</Button>
        <Button variant="outline" disabled>
          Outline disabled
        </Button>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button>
          <Search /> With icon
        </Button>
        <Button variant="outline">
          Settings <Settings />
        </Button>
      </div>
    </Both>
  );
}

function BadgeChipSpecimen() {
  return (
    <Both label="Badge and Chip">
      <div className="flex flex-wrap items-center gap-2">
        <Badge>Default</Badge>
        <Badge variant="brand">Brand</Badge>
        <Badge variant="success">Success</Badge>
        <Badge variant="warning">Warning</Badge>
        <Badge variant="destructive">Destructive</Badge>
        <Badge variant="outline">Outline (transitional)</Badge>
        <Badge variant="secondary">Secondary (transitional)</Badge>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Chip>model chip</Chip>
        <Chip variant="warning">Needs approval</Chip>
        <Chip variant="brand">Default</Chip>
        <Chip asChild>
          <button type="button">
            <Plus /> Queue
          </button>
        </Chip>
      </div>
    </Both>
  );
}

function FormSpecimen() {
  return (
    <Both label="Input, Select, Switch">
      <div className="grid max-w-sm gap-3">
        <Input placeholder="Placeholder text" aria-label="Default input" />
        <Input placeholder="Disabled" aria-label="Disabled input" disabled />
        <div>
          <Input defaultValue="Invalid value" aria-label="Invalid input" aria-invalid />
          <p className="mt-1 text-meta text-destructive">Something is wrong with this value.</p>
        </div>
        <Select defaultValue="alpha">
          <SelectTrigger aria-label="Model">
            <SelectValue placeholder="Choose a model" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="alpha">mock-alpha</SelectItem>
            <SelectItem value="beta">mock-beta</SelectItem>
          </SelectContent>
        </Select>
        <div className="flex flex-wrap items-center gap-4">
          <span className="inline-flex items-center gap-2 text-ui">
            <Switch defaultChecked aria-label="On switch" /> On
          </span>
          <span className="inline-flex items-center gap-2 text-ui">
            <Switch aria-label="Off switch" /> Off
          </span>
          <span className="inline-flex items-center gap-2 text-ui">
            <Switch disabled aria-label="Disabled switch" /> Disabled
          </span>
        </div>
      </div>
    </Both>
  );
}

function PrimitiveSpecimen() {
  return (
    <Both label="Notice, StatusDot, Kbd, SectionHeading, Spinner">
      <div className="grid max-w-lg gap-2">
        <Notice tone="info" icon={<Info />} title="Heads up" action={<Button size="sm" variant="outline">Open</Button>}>
          Body text in the info tone.
        </Notice>
        <Notice tone="warning" icon={<AlertTriangle />} title="Careful">
          Body text in the warning tone.
        </Notice>
        <Notice tone="destructive" icon={<OctagonAlert />} title="Blocked">
          Body text in the destructive tone.
        </Notice>
        <Notice tone="success" icon={<Check />} title="Done">
          Body text in the success tone.
        </Notice>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-4 text-ui">
        <span className="inline-flex items-center gap-1.5">
          <StatusDot tone="brand" pulse /> running
        </span>
        <span className="inline-flex items-center gap-1.5">
          <StatusDot tone="success" /> ok
        </span>
        <span className="inline-flex items-center gap-1.5">
          <StatusDot tone="warning" /> waiting
        </span>
        <span className="inline-flex items-center gap-1.5">
          <StatusDot tone="destructive" /> failed
        </span>
        <span className="inline-flex items-center gap-1.5">
          <StatusDot tone="off" /> idle
        </span>
        <span className="inline-flex items-center gap-1.5">
          Press <Kbd>/</Kbd> to search, <Kbd>⌘K</Kbd> for commands
        </span>
        <span className="inline-flex items-center gap-1.5">
          <Spinner /> Working
        </span>
      </div>
      <div className="mt-3">
        <SectionHeading label="Providers" description="One explanation, said once." />
      </div>
    </Both>
  );
}

/** Static renditions of the portal surfaces, with the token classes the real components render. */
function OverlaySpecimen() {
  return (
    <Both label="Dialog, popover, menu, tooltip surfaces (static renditions)">
      <div className="grid max-w-lg gap-3">
        <div className="rounded-card border border-border bg-card p-4 text-foreground shadow-popover">
          <div className="text-body font-semibold">Dialog title</div>
          <p className="mt-1 text-ui text-muted-foreground">Dialog description in muted text.</p>
          <div className="mt-3 flex justify-end gap-2">
            <Button variant="outline" size="sm">
              Cancel
            </Button>
            <Button size="sm">Save</Button>
          </div>
        </div>
        <div className="flex items-center justify-between rounded-card border border-border bg-card p-2.5 text-foreground shadow-popover">
          <span className="inline-flex items-center gap-2 text-ui">
            <ArrowDown className="size-4 text-muted-foreground" /> Jump to latest
          </span>
          <span className="inline-flex items-center gap-1.5 text-meta text-muted-foreground">
            <Kbd>Esc</Kbd>
          </span>
          <X className="size-4 text-muted-foreground" />
        </div>
        <div className="rounded-card border border-border bg-card p-1 text-foreground shadow-popover">
          <div className="flex items-center gap-1.5 rounded-control bg-accent px-1.5 py-1 text-ui">
            Highlighted item
            <span className="ml-auto text-meta tracking-wide text-muted-foreground">⌘A</span>
          </div>
          <div className="flex items-center gap-1.5 rounded-control px-1.5 py-1 text-ui">Plain item</div>
          <div className="flex items-center gap-1.5 rounded-control px-1.5 py-1 text-ui text-destructive">
            Destructive item
          </div>
        </div>
        <div>
          <span className="inline-flex items-center gap-1.5 rounded-control bg-primary px-3 py-1.5 text-meta text-primary-foreground">
            Tooltip text <Kbd>?</Kbd>
          </span>
        </div>
      </div>
    </Both>
  );
}

/** Real sidebar row content, messy titles included, styled with token classes directly. */
function SidebarContentSpecimen() {
  const rows = [
    { title: '# Continuation briefing', meta: 'folder-one · 2h' },
    { title: '<system-notice>urgent</system-notice>', meta: 'folder-one · 3h' },
    { title: '```', meta: 'scratch · 1d' },
    { title: 'https://example.com/some/really/long/path/that/keeps/going-and-going/checkpoint', meta: 'links · 2d' },
    { title: 'Review the release checklist before Friday', meta: 'release · 3d' },
  ];
  return (
    <Both label="Sidebar rows with real titles">
      <div className="w-72 rounded-card border border-border bg-sidebar p-1.5">
        {rows.map(({ title, meta }, index) => (
          <div
            key={title}
            className={`rounded-control px-2 py-1.5 ${index === 0 ? 'bg-selected' : 'hover:bg-accent'}`}
          >
            <div className="truncate text-ui font-medium">{title}</div>
            <div className="truncate text-meta text-muted-foreground">{meta}</div>
          </div>
        ))}
      </div>
    </Both>
  );
}

export default function UiGalleryPage() {
  if (process.env.NODE_ENV !== 'development') notFound();
  return (
    <main className="min-h-dvh bg-background p-6 text-foreground">
      <div className="mx-auto max-w-6xl">
        <h1 className="text-title">Web UI token system</h1>
        <p className="mt-1 max-w-2xl text-body text-muted-foreground">
          The closed vocabulary of plan section 2.3: every token, component and primitive, light and dark.
          Development only — this page returns 404 in production builds.
        </p>
        <div className="mt-6 space-y-8">
          <TokenSpecimen />
          <TypeSpecimen />
          <ShapeSpecimen />
          <ButtonSpecimen />
          <BadgeChipSpecimen />
          <FormSpecimen />
          <PrimitiveSpecimen />
          <OverlaySpecimen />
          <SidebarContentSpecimen />
        </div>
      </div>
    </main>
  );
}
