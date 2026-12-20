/** Browser-owned unsent/uncertain edit intent. Session owns acceptance and deduplication. */
import type { ImageAttachmentPayload } from './types';

export type EditRetryRequest = {
  clientRequestId: string;
  expectedRevision?: string;
  targetId: string;
  text: string;
  attachments?: ImageAttachmentPayload[];
};
export type PendingEdit = { sessionId: string; request: EditRetryRequest };

async function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('term2-pending-edits', 1);
    let blocked = false;
    open.onupgradeneeded = () => open.result.createObjectStore('edits', { keyPath: 'sessionId' });
    open.onsuccess = () => blocked ? open.result.close() : resolve(open.result);
    open.onerror = () => reject(open.error);
    open.onblocked = () => { blocked = true; reject(new Error('Pending edit storage is blocked.')); };
  });
}

/** Reserve with add, not put: another tab's unresolved intent cannot be overwritten. */
export async function reserveEdit(edit: PendingEdit): Promise<void> {
  const db = await database();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('edits', 'readwrite');
      tx.objectStore('edits').add(edit);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('Another edit needs review first.'));
      tx.onerror = () => { /* onabort owns the result */ };
    });
  } finally { db.close(); }
}

export async function loadEdit(sessionId: string): Promise<PendingEdit | null> {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('edits', 'readonly');
      const read = tx.objectStore('edits').get(sessionId);
      tx.oncomplete = () => {
        const value = read.result as PendingEdit | undefined;
        if (value !== undefined && (value.sessionId !== sessionId || !value.request ||
          typeof value.request.clientRequestId !== 'string' || typeof value.request.targetId !== 'string' ||
          typeof value.request.text !== 'string' || (value.request.attachments !== undefined &&
            (!Array.isArray(value.request.attachments) || value.request.attachments.some((image) =>
              !image || image.type !== 'image' || typeof image.mediaType !== 'string' || typeof image.data !== 'string'))))) {
          reject(new Error('Saved edit is invalid. No edit was sent.'));
        } else resolve(value ?? null);
      };
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

/** Compare-and-delete in one transaction; a delayed completion cannot delete a newer edit. */
export async function forgetEdit(edit: PendingEdit): Promise<void> {
  const db = await database();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('edits', 'readwrite');
      const store = tx.objectStore('edits');
      const read = store.get(edit.sessionId);
      read.onsuccess = () => {
        if (read.result?.request?.clientRequestId === edit.request.clientRequestId) store.delete(edit.sessionId);
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}
