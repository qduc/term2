import { protectHistoryTraversal } from './lib/term2/navigation';

// A component's popstate listener can run after the App Router unmounts it, even in capture mode.
window.addEventListener('popstate', protectHistoryTraversal, true);

// HTTP on a private address lacks randomUUID, but getRandomValues remains available.
// Install before hydration: command IDs and attachments both need secure v4 UUIDs.
if (!globalThis.isSecureContext && typeof crypto.randomUUID !== 'function') {
  crypto.randomUUID = () => {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes, (n) => n.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };
}
