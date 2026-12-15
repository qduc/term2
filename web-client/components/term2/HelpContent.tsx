'use client';

import { Folder, ImagePlus, Keyboard, ShieldCheck, Sparkles } from 'lucide-react';

const KBD_CLASS =
  'inline-flex items-center rounded-sm border border-border bg-muted px-1.5 py-0.5 font-mono text-meta leading-none text-foreground';

export function HelpContent({ allowWrite }: { allowWrite: boolean }) {
  return (
    <div className="space-y-4 text-ui text-foreground">
      <section>
        <h3 className="flex items-center gap-2 font-semibold text-foreground">
          <Sparkles className="h-4 w-4 text-brand-text" />
          Getting started
        </h3>
        <ol className="mt-1.5 list-decimal space-y-1 pl-5 text-ui">
          <li>
            <strong>Connect an AI provider</strong> in <em>Settings → Providers</em> (API key, OAuth sign-in,
            or a local server like Ollama / LM Studio).
          </li>
          <li>
            <strong>Add a folder</strong> with <em>+</em> in the sidebar&apos;s Folders view, then switch between folders
            from the menu above a new chat. Term2 only accesses files inside the folder you approve.
          </li>
          <li>
            <strong>Start chatting</strong> — switch models or reasoning effort anytime right from the message bar, or
            click <em>New chat</em> to start a fresh conversation in the same folder.
          </li>
        </ol>
      </section>

      <section>
        <h3 className="flex items-center gap-2 font-semibold text-foreground">
          <ImagePlus className="h-4 w-4 text-brand-text" />
          Files, images &amp; skills
        </h3>
        <ul className="mt-1.5 space-y-1 text-ui">
          <li>
            Type <kbd className={KBD_CLASS}>@</kbd>{' '}
            in the message box to search and insert a file path from your folder.
          </li>
          <li>
            Paste screenshots from your clipboard, drag-and-drop images onto the composer, or click the image icon to
            attach up to 4 images.
          </li>
          <li>
            Type <kbd className={KBD_CLASS}>/skill</kbd> and press Enter, or choose <strong>Use a skill…</strong> from
            the <kbd className={KBD_CLASS}>+</kbd> menu. Search by name and press Enter to attach the first match to
            your next message.
          </li>
          <li>
            Hover any previous message to <strong>Copy</strong> or <strong>Rewind &amp; edit</strong> the conversation
            from that point.
          </li>
        </ul>
      </section>

      <section>
        <h3 className="flex items-center gap-2 font-semibold text-foreground">
          <ShieldCheck className="h-4 w-4 text-brand-text" />
          Approvals &amp; folder permissions
        </h3>
        <p className="mt-1.5 text-ui text-muted-foreground">
          For your safety, tool actions ask for your approval before running.{' '}
          {allowWrite ? (
            <>Write access is enabled for folders granted read-and-write access.</>
          ) : (
            <>
              This web session is currently <strong>read-only</strong>. To allow file editing, launch with{' '}
              <code className="rounded-sm bg-muted px-1.5 py-0.5 font-mono text-meta">
                term2-web --allow-write
              </code>
              .
            </>
          )}
        </p>
      </section>

      <section>
        <h3 className="flex items-center gap-2 font-semibold text-foreground">
          <Keyboard className="h-4 w-4 text-brand-text" />
          Keyboard shortcuts
        </h3>
        <dl className="mt-2 grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-1.5 text-ui">
          <dt>
            <kbd className={KBD_CLASS}>Enter</kbd>
          </dt>
          <dd>Send message (or steer the active turn while streaming)</dd>
          <dt>
            <kbd className={KBD_CLASS}>Shift + Enter</kbd>
          </dt>
          <dd>Insert a new line</dd>
          <dt>
            <kbd className={KBD_CLASS}>Alt + Enter</kbd>
          </dt>
          <dd>Queue a follow-up message to run after the current turn</dd>
          <dt>
            <kbd className={KBD_CLASS}>⌘K / Ctrl+K</kbd>
          </dt>
          <dd>Open quick actions menu (or type / at the start of an empty message)</dd>
          <dt>
            <kbd className={KBD_CLASS}>↑ / ↓</kbd>
          </dt>
          <dd>Browse your recent sent prompts on an empty composer</dd>
          <dt>
            <kbd className={KBD_CLASS}>Esc</kbd>
          </dt>
          <dd>Close open menus or dialogs</dd>
        </dl>
      </section>

      <div className="flex items-center gap-2 rounded-card bg-muted px-3.5 py-2.5 text-meta text-muted-foreground">
        <Folder className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span>Everything stays local on your machine — conversations are saved in your Term2 state directory.</span>
      </div>
    </div>
  );
}
