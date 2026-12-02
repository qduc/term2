/**
 * Where an external agent's question goes (docs/plans/subagents/acp-external-agents.md §4.6, "Questions"). A
 * foreground run asks a person through Term2's own question UI (the `ask_user` presentation and answer format); a
 * background run asks the parent model through `askOrchestrator`, the path a native background child's
 * `ask_orchestrator` takes. Either answer is mapped back onto the agent's question IDs: a choice by its title or ID,
 * anything else as free text where the question takes it. No answer, or a declined one, declines.
 */
import { ASK_USER_DECLINE_RESULT, isAskUserTerminalAnswer } from '../../shared/tools/agent/ask-user-constants.js';
import type { ExternalAnswer, ExternalAsker, ExternalQuestion } from '../../session/external/external-agent-port.js';

type Question = ExternalQuestion['questions'][number];

/** Labels the question UI keeps for its own entries (protocol/questions.ts); such a choice is answered as text. */
const RESERVED_LABELS = new Set(['Something else… (type your answer)', 'Decline to answer', 'Submit answer']);

export function createExternalAsker(agentName = 'Antigravity', origin = 'antigravity'): ExternalAsker {
  return async (question, context) => {
    if (context.background) {
      if (!context.askOrchestrator) return 'decline';
      return fromText(question, await context.askOrchestrator(orchestratorText(question)));
    }
    // The native ask_user schema, so every client shows its own question UI and answers in its format.
    const questions = question.questions.map((entry) => {
      const options = (entry.choices ?? []).filter((choice) => !RESERVED_LABELS.has(choice.title));
      return {
        question: entry.title,
        ...(options.length ? { options: options.map((o) => ({ label: o.title })) } : {}),
      };
    });
    const decision = await context.interact({
      kind: 'question',
      toolName: 'ask_user',
      input: { questions },
      summary: `${agentName} asks a question`,
      presentation: { origin, agentName },
    });
    if (decision.kind !== 'answer' || !decision.answer || isAskUserTerminalAnswer(decision.answer)) return 'decline';
    return fromPerson(question, decision.answer);
  };
}

/** The question as the parent model reads it; one line per question, its choices listed by title. */
function orchestratorText(question: ExternalQuestion): string {
  const single = question.questions.length === 1;
  const lines = question.questions.map((entry) => {
    const choices = entry.choices?.length
      ? ` Choices: ${entry.choices.map((choice) => choice.title).join('; ')}${
          entry.freeText ? '; or answer in your own words' : ''
        }.`
      : '';
    return `${single ? '' : `${entry.id}: `}${entry.title}${choices}`;
  });
  const text = single ? lines[0]! : `${lines.join('\n')}\nAnswer each on its own line as "<id>: <answer>".`;
  // ask_orchestrator's bound (task-questions.ts); a longer form is cut, never refused.
  return text.length > 1200 ? `${text.slice(0, 1197)}...` : text;
}

/** The parent's reply: `<id>: <answer>` lines for several questions, the whole text for one. */
function fromText(question: ExternalQuestion, reply: string): ExternalAnswer {
  const text = reply.trim();
  if (!text) return 'decline';
  if (question.questions.length === 1) return answers(question.questions, [text]);
  const byId = new Map<string, string>();
  for (const line of text.split('\n')) {
    const match = /^\s*([\w-]+)\s*:\s*(.+)$/.exec(line);
    if (match && question.questions.some((entry) => entry.id === match[1])) byId.set(match[1]!, match[2]!.trim());
  }
  return answers(
    question.questions,
    question.questions.map((entry) => byId.get(entry.id)),
  );
}

/** A person's answer from the question UI: a JSON array with one value per question (`serializeQuestionAnswers`). */
function fromPerson(question: ExternalQuestion, answer: string): ExternalAnswer {
  if (answer === ASK_USER_DECLINE_RESULT) return 'decline';
  let values: unknown;
  try {
    values = JSON.parse(answer);
  } catch {
    values = [answer];
  }
  const list = Array.isArray(values) ? values : [values];
  return answers(
    question.questions,
    list.map((value) => (Array.isArray(value) ? value.join(', ') : typeof value === 'string' ? value : undefined)),
  );
}

function answers(questions: readonly Question[], values: readonly (string | undefined)[]): ExternalAnswer {
  const content: Record<string, string> = {};
  questions.forEach((entry, index) => {
    const value = values[index]?.trim();
    if (!value) return;
    const choice = entry.choices?.find(
      (candidate) =>
        candidate.id === value ||
        candidate.title.toLowerCase() === value.toLowerCase() ||
        candidate.id.toLowerCase() === value.toLowerCase(),
    );
    // acp-session.ts sends a value that is no choice as the question's free text (`qN_other`) where it has one.
    if (choice) content[entry.id] = choice.id;
    else if (entry.freeText || !entry.choices?.length) content[entry.id] = value;
  });
  return Object.keys(content).length ? content : 'decline';
}
