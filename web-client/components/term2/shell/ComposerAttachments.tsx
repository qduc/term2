'use client';

import { Wand2, X } from 'lucide-react';
import { ImagePreview } from '../ImagePreview';
import { useChatFacts, useShell, useShellState } from './ShellContext';

/** The armed skill and the attached images, above the message box. */
export function ComposerAttachments() {
  const { dispatch } = useShell();
  const armedSkill = useShellState((s) => s.composer.armedSkill);
  const attachments = useShellState((s) => s.composer.attachments);
  const imageInput = useChatFacts((facts) => facts.imageInput);
  if (!(armedSkill || attachments.length > 0)) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 px-4 pt-3">
      {armedSkill && (
        <span className="inline-flex items-center gap-1.5 rounded-full bg-brand-subtle px-2.5 py-1 text-meta font-medium text-brand-text">
          <Wand2 className="h-3 w-3" />
          Skill: {armedSkill}
          <button
            type="button"
            aria-label="Remove skill"
            onClick={() => dispatch({ type: 'COMPOSER_EDITED', patch: { armedSkill: null } })}
            className="rounded-full p-0.5 hover:bg-brand-subtle"
          >
            <X className="h-3 w-3" />
          </button>
        </span>
      )}
      {attachments.map((img) => (
        <div
          key={img.id}
          className="relative flex items-center gap-1.5 rounded-card border border-border bg-muted p-1 pr-2"
        >
          <ImagePreview src={img.previewUrl} alt={img.name} className="h-12 w-12 shrink-0 rounded-control [&>span]:hidden" imageClassName="h-full w-full object-cover" />
          <span className="max-w-[7rem] truncate text-meta text-muted-foreground">
            {img.name}
          </span>
          <button
            type="button"
            aria-label={`Remove ${img.name}`}
            onClick={() =>
              dispatch({ type: 'COMPOSER_EDITED', patch: { attachments: attachments.filter((a) => a.id !== img.id) } })
            }
            className="rounded-full p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      ))}
      {attachments.length > 0 && imageInput === false && (
        <p role="status" className="w-full text-meta text-warning">
          This model can’t read images. Switch models or describe the image in text.
        </p>
      )}
    </div>
  );
}
