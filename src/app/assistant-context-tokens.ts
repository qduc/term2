import type { Tiktoken, TiktokenEncoding } from 'js-tiktoken';
import type { ModelRef, ModelRequest } from '../model/index.js';

const encoders = new Map<TiktokenEncoding, Tiktoken>();

export async function countAssistantContextTokens(
  model: ModelRef,
  context: Pick<ModelRequest, 'instructions' | 'tools'>,
): Promise<{ total: number; estimated: boolean }> {
  const { getEncodingNameForModel, getEncoding } = await import('js-tiktoken');
  let matched: TiktokenEncoding | undefined;
  if (model.provider === 'openai' || model.provider === 'codex') {
    try {
      matched = getEncodingNameForModel(model.model as Parameters<typeof getEncodingNameForModel>[0]);
    } catch {
      // Model names beyond the local library's mapping use the estimate.
    }
  }
  const encoding = matched ?? 'o200k_base';
  let tokenizer = encoders.get(encoding);
  if (!tokenizer) {
    tokenizer = getEncoding(encoding);
    encoders.set(encoding, tokenizer);
  }

  // Count reserved token spellings in user instructions and tool descriptions as ordinary text.
  const promptTokens = tokenizer.encode(context.instructions, [], []).length;
  const definitionTokens = context.tools.length ? tokenizer.encode(JSON.stringify(context.tools), [], []).length : 0;
  return { total: promptTokens + definitionTokens, estimated: !matched };
}
