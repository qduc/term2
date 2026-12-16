/** Send a BFF request through the host's injected transport, or fetch locally.
 * A remote shell must never fall back to its own origin when injection fails.
 */
export function bffRequest(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  if (!isRemoteShell()) return fetch(input, init);
  const transport = (window as Window & { __TERM2_TRANSPORT__?: (request: Request) => Promise<Response> }).__TERM2_TRANSPORT__;
  if (!transport) return Promise.reject(new Error('Remote transport unavailable'));
  return transport(new Request(input, init));
}

export function isRemoteShell(): boolean {
  return typeof document !== 'undefined' && document.documentElement.hasAttribute('data-term2-remote');
}
