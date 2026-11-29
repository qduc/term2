/**
 * Reads the ACP client's first frame before `term2 acp` picks a host, then hands every byte
 * back unchanged. Since the Step 14f flip `term2 acp` runs over the daemon, which offers ACP
 * v2 sessions only (worth-revisiting item 11): an ACP v1 client may choose Assisted or
 * Unattended approval, and its shell asks before escaping the sandbox, which the daemon's
 * `clientMode: 'acp'` cannot express. A v1 `initialize` therefore selects the in-process host,
 * as before the flip. `serveAcp` still negotiates the version from the same frame.
 */

/** The first line is the `initialize` request; nothing larger is plausible, and past this cap the default (daemon) applies. */
const MAX_PEEK_BYTES = 1_048_576;

export type PeekedAcpStream = {
  /** Every byte read so far, then the rest of the original stream. */
  readonly stdin: ReadableStream<Uint8Array>;
  /** True only when the first frame is `initialize` offering protocol version 1. */
  readonly v1: boolean;
};

function offersV1(line: string): boolean {
  try {
    const message: unknown = JSON.parse(line);
    if (typeof message !== 'object' || message === null || Array.isArray(message)) return false;
    const { method, params } = message as { method?: unknown; params?: unknown };
    return (
      method === 'initialize' &&
      typeof params === 'object' &&
      params !== null &&
      (params as { protocolVersion?: unknown }).protocolVersion === 1
    );
  } catch {
    return false;
  }
}

export async function peekAcpProtocolVersion(source: ReadableStream<Uint8Array>): Promise<PeekedAcpStream> {
  const reader = source.getReader();
  const chunks: Uint8Array[] = [];
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  let ended = false;
  for (;;) {
    const next = await reader.read();
    if (next.done) {
      ended = true;
      break;
    }
    chunks.push(next.value);
    bytes += next.value.byteLength;
    text += decoder.decode(next.value, { stream: true });
    if (text.includes('\n') || bytes > MAX_PEEK_BYTES) break;
  }
  const newline = text.indexOf('\n');
  const v1 = offersV1(newline === -1 ? text : text.slice(0, newline));
  const stdin = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      if (ended) controller.close();
    },
    async pull(controller) {
      if (ended) return;
      const next = await reader.read();
      if (next.done) {
        ended = true;
        controller.close();
      } else {
        controller.enqueue(next.value);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return { stdin, v1 };
}
