'use client';

import { Folder, ImagePlus, Keyboard, ShieldCheck, Sparkles } from 'lucide-react';

const KBD_CLASS =
  'inline-flex items-center rounded border border-border bg-muted/60 px-1.5 py-0.5 font-mono text-[11px] leading-none text-foreground shadow-[0_1px_0_rgba(0,0,0,0.04)]';

export function HelpContent({ allowWrite }: { allowWrite: boolean }) {
  return (
    <div className="space-y-4 text-sm text-zinc-700 dark:text-zinc-300">
      <section>
        <h3 className="flex items-center gap-2 font-semibold text-zinc-900 dark:text-zinc-100">
          <Sparkles className="h-4 w-4 text-teal-600 dark:text-teal-400" />
          Getting started
        </h3>
        <ol className="mt-1.5 list-decimal space-y-1 pl-5 text-sm leading-5">
          <li>
            <strong>Connect an AI provider</strong> in <em>Settings → Providers</em> (API key, OAuth sign-in,
            or a local server like Ollama / LM Studio).
          </li>
          <li>
            <strong>Choose a folder</strong> from the sidebar or landing page. Term2 only accesses files inside the
            folder you approve.
          </li>
          <li>
            <strong>Start chatting</strong> — switch models or reasoning effort anytime right from the message bar, or
            click <em>New chat</em> to start a fresh conversation in the same folder.
          </li>
        </ol>
      </section>

      <section>
        <h3 className="flex items-center gap-2 font-semibold text-zinc-900 dark:text-zinc-100">
          <ImagePlus className="h-4 w-4 text-teal-600 dark:text-teal-400" />
          Files, images &amp; skills
        </h3>
        <ul className="mt-1.5 space-y-1 text-sm leading-5">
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
        <h3 className="flex items-center gap-2 font-semibold text-zinc-900 dark:text-zinc-100">
          <ShieldCheck className="h-4 w-4 text-teal-600 dark:text-teal-400" />
          Approvals &amp; folder permissions
        </h3>
        <p className="mt-1.5 text-sm leading-5 text-zinc-600 dark:text-zinc-400">
          For your safety, tool actions ask for your approval before running.{' '}
          {allowWrite ? (
            <>Write access is enabled for folders granted read-and-write access.</>
          ) : (
            <>
              This web session is currently <strong>read-only</strong>. To allow file editing, launch with{' '}
              <code className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-xs dark:bg-zinc-800">
                term2-web --allow-write
              </code>
              .
            </>
          )}
        </p>
      </section>

      <section>
        <h3 className="flex items-center gap-2 font-semibold text-zinc-900 dark:text-zinc-100">
          <Keyboard className="h-4 w-4 text-teal-600 dark:text-teal-400" />
          Keyboard shortcuts
        </h3>
        <dl className="mt-2 grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-1.5 text-sm">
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

      <div className="flex items-center gap-2 rounded-xl bg-zinc-100/80 px-3.5 py-2.5 text-xs text-zinc-600 dark:bg-zinc-800/70 dark:text-zinc-400">
        <Folder className="h-4 w-4 shrink-0 text-zinc-400" />
        <span>Everything stays local on your machine — conversations are saved in your Term2 state directory.</span>
      </div>
    </div>
  );
}
