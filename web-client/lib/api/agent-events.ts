import { httpClient } from '../http';
import { apiError, id, Term2ApiError } from './term2-response';
import { readOrSilent, SseDecoder } from '../term2/sse';
import type { AgentDetail } from '../../../src/shared/contracts/remote-agent';

async function open(sessionId: string, signal: AbortSignal, detail?: { ref: string; offset: number }) {
  const format = detail ? 'agent-detail-v1' : 'agent-view-v1';
  const query = new URLSearchParams({ format });
  if (detail) {
    query.set('ref', detail.ref);
    query.set('offset', String(detail.offset));
  }
  try {
    const response = await httpClient.get<Response>(
      `/agent/sessions/${encodeURIComponent(id(sessionId))}/events?${query}`,
      { signal, skipAuth: true, skipRetry: true, headers: { Accept: 'text/event-stream' } },
    );
    if (response.data.headers.get('x-term2-event-format') !== format) {
      await response.data.body?.cancel();
      throw new Term2ApiError(400, 'Remote agent view unavailable');
    }
    return response;
  } catch (error) {
    if (signal.aborted) throw error;
    throw apiError(error);
  }
}

export function openAgentEvents(sessionId: string, signal: AbortSignal) {
  return open(sessionId, signal);
}

export async function readAgentDetail(sessionId: string, ref: string, offset: number, signal: AbortSignal): Promise<AgentDetail> {
  const response = await open(sessionId, signal, { ref, offset });
  const reader = response.data.body?.getReader();
  if (!reader) throw new Error('Activity unavailable');
  try {
    const decoder = new TextDecoder();
    const sse = new SseDecoder();
    for (;;) {
      const { value, done } = await readOrSilent(reader);
      if (done || signal.aborted) throw new Error('Activity unavailable');
      for (const frame of sse.read(decoder.decode(value, { stream: true }))) {
        const data = JSON.parse(frame.data);
        if (data?.format !== 'agent-detail-v1' || data.sessionId !== sessionId || data.ref !== ref || data.offset !== offset)
          throw new Error('Activity changed');
        const detail = data.detail;
        if (detail?.kind === 'steps' && Array.isArray(detail.steps)) return detail;
        if (detail?.kind === 'text' && typeof detail.text === 'string') return detail;
        throw new Error('Activity unavailable');
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
