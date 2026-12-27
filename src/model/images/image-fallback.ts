import type { ISettingsService } from '../../shared/service-interfaces.js';
import type { ModelEvent, ModelRequest } from '../index.js';
import { toModelFailure } from '../failure.js';
import { rememberUnsupportedImageInput } from './image-input.js';
import { resolveImageInput } from '../model-service.js';
import type { StreamedModelTurnInput, StreamedModelTurnRequest } from '../streamed-model-turn.js';

const omitted = { type: 'text', text: '[Image omitted. This model cannot inspect images.]' } as const;
const guidance =
  'You have text input only. Do not try to view images or claim to have seen them. ' +
  'You can generate images and check files programmatically. If visual inspection is necessary, ' +
  'ask the user for the relevant text or suggest switching to a vision model.';

// Only transform typed content parts. Preserve IDs, tool pairing, text, files and opaque provider data.
export function withoutImages(input: readonly StreamedModelTurnInput[]): StreamedModelTurnInput[] {
  return input.map((item) => {
    if (item.type === 'message' && item.role !== 'system')
      return { ...item, content: item.content.map((part) => (part.type === 'image' ? omitted : part)) };
    if (item.type === 'tool_result' && typeof item.output !== 'string')
      return { ...item, output: item.output.map((part) => (part.type === 'image' ? omitted : part)) };
    return item;
  });
}

function hasImage(item: StreamedModelTurnInput): boolean {
  if (item.type === 'message') return item.content.some((part) => part.type === 'image');
  return (
    item.type === 'tool_result' && typeof item.output !== 'string' && item.output.some((part) => part.type === 'image')
  );
}

// A corrupt image, unsupported format, size limit or unrelated 400 says nothing about vision.
const imageRefusals = [
  /\bdoes not read pictures over its serve line protocol yet\b/iu,
  /\b(?:does not|doesn't|cannot|can't) (?:read|accept|support|process|handle) (?:image inputs?|images|pictures|vision|visual inputs?)(?: as input)?(?=[.!;\n"']|$)/iu,
  /(?:^|[.:;\n"]\s*|^400 )(?:image inputs?|images|vision|visual inputs?) (?:is |are )?(?:not supported|unsupported)(?: (?:by|for|on|in) (?:this |the )?(?:model|engine|endpoint))?(?=[.!;\n"']|$)/iu,
  /\bimage_url is only supported by certain models\b/iu,
];

function rejectsImages(message: string): boolean {
  return imageRefusals.some((pattern) => pattern.test(message.trim()));
}

export async function* withImageFallback(options: {
  settings: ISettingsService;
  request: ModelRequest;
  prepared: StreamedModelTurnRequest;
  signal: AbortSignal;
  onOmitted?: (model: string, conversationKey?: string) => void;
  attempt: (request: StreamedModelTurnRequest) => AsyncIterable<ModelEvent>;
}): AsyncGenerator<ModelEvent, void> {
  const { settings, request, prepared, signal, attempt } = options;
  const { provider, model } = request.model;
  const images = prepared.input.some(hasImage);
  if (resolveImageInput(settings, provider, model) !== false) {
    let produced = false;
    try {
      for await (const event of attempt(prepared)) {
        produced = true;
        yield event;
      }
      return;
    } catch (error) {
      const failure = toModelFailure(error, signal);
      if (
        !images ||
        produced ||
        signal.aborted ||
        failure.kind !== 'invalid_request' ||
        !rejectsImages(failure.message)
      )
        throw failure;
      rememberUnsupportedImageInput(settings, provider, model);
      if (request.recovery && !request.recovery.budget.claimPhysicalAttempt()) throw failure;
    }
  }
  signal.throwIfAborted();
  if (images) options.onOmitted?.(model, request.affinity?.conversationKey);
  yield* attempt({
    ...prepared,
    input: images ? withoutImages(prepared.input) : prepared.input,
    instructions: [prepared.instructions, guidance].filter(Boolean).join('\n\n'),
    tools: prepared.tools.map((tool) =>
      tool.name === 'read_file'
        ? {
            ...tool,
            description: (tool.description ?? '')
              .replace('images return as image content.', 'image reads return metadata only.')
              .replace(
                'Image files are returned as image content for visual models.',
                'Image reads return metadata only.',
              ),
          }
        : tool,
    ),
  });
}
