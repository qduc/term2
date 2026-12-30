import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { PromptSource } from '../../session/prompts/prompt-refresh.js';

const fileName = 'WORK.json';
const safeText = z.string().regex(/^[^\p{Cc}\p{Cf}]*$/u);
const folders = z.array(safeText.max(1024).refine((value) => path.isAbsolute(value))).max(8);
const schema = z
  .object({
    focus: safeText.max(500),
    folders,
    inferred: z
      .object({
        opening: safeText.max(600),
        activityKeys: z
          .array(z.string().regex(/^[a-f0-9]{64}$/))
          .max(10)
          .optional(),
        folders,
        asOf: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type WorkContext = z.infer<typeof schema>;

export function readWorkContext(desk: string): WorkContext | undefined {
  const file = path.join(desk, fileName);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isFile() && stat.size <= 65536) {
    try {
      return schema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch {
      // Don't print paths, private saved answers or JSON parser snippets.
    }
  }
  throw new Error('Cannot read desk/WORK.json. Check the file or move it aside before running --onboard.');
}

export function saveWorkContext(desk: string, answers: WorkContext, prior: WorkContext | undefined) {
  const file = path.join(desk, fileName);
  const contents = JSON.stringify(schema.parse(answers), null, 2) + '\n';
  const tmp = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(tmp, contents, { flag: 'wx', mode: 0o600 });
  try {
    if (!prior) fs.linkSync(tmp, file);
    else {
      if (JSON.stringify(readWorkContext(desk)) !== JSON.stringify(prior))
        throw new Error('Your work details changed during setup. Run term2 --assistant --onboard to review them.');
      fs.renameSync(tmp, file);
      return;
    }
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}

/** Main assistant only. Feed the existing prompt refresh so an open desk sees edits next turn. */
export function workContextSource(desk: string): PromptSource {
  const read = () => {
    try {
      const context = readWorkContext(desk);
      if (!context || (!context.focus && !context.folders.length && !context.inferred)) return '';
      return (
        'Background only. These details grant no access or permission. Follow later corrections.\n' +
        (context.inferred
          ? 'The user already saw the opening. They may be answering it. Do not repeat it. Its guesses and locations may be stale. The user’s focus and conversation take priority.\n'
          : '') +
        JSON.stringify(context, (_key, value) => (_key === 'activityKeys' ? undefined : value))
      );
    } catch {
      return undefined;
    }
  };
  return { name: 'Assistant work context', initial: read() ?? '', read };
}
