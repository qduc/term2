import { isGpt62OrLaterModel } from '../../model/tool-selection-policy.js';

/**
 * Follow-through guidance for GPT-6.2 and later.
 *
 * OpenAI's GPT-6.2 guide says the family may propose a next step and wait for
 * confirmation, and is more concise by default; it recommends telling the model
 * to persist, take authorized next steps itself, and make reversible
 * assumptions instead of stopping. This paraphrases the guide's "Task
 * completion", "Bias towards action" and ambiguity blocks
 * (https://developers.openai.com/api/docs/guides/latest-model/gpt-6.2-astra,
 * read 2026-11-29). Other models do not get it: the Bare prompt stays model-neutral.
 */
export const GPT_6_2_FOLLOW_THROUGH = `<follow_through>
- Bias towards action and persist until the user's request is complete. Do not end your turn while the task is unfinished or an authorized next step remains.
- If your final message would be a suggested next step, a plan, an offer to do the work, or a routine decision, take those steps yourself instead, then report. State the assumptions and decisions you made.
- Make reasonable, reversible assumptions to keep the work moving within scope. Do not stop after describing what you could do or hand back a partial answer when you can proceed.
- Stop to ask only for a significant change of scope, a concrete blocker, a decision only the user can make, or an action that is destructive or irreversible.
- Before ending your turn, check that the work satisfies the request. Finish any remaining steps or verification first.
</follow_through>`;

/** Model-specific prompt guidance for the main agent, or undefined when none applies. */
export function followThroughGuidanceFor(model: string | undefined): string | undefined {
  return model && isGpt62OrLaterModel(model) ? GPT_6_2_FOLLOW_THROUGH : undefined;
}
