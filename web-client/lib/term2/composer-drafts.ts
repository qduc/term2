/**
 * Durable composer drafts keyed by chat (`session:<id>`) or unsent new chat (`draft`). Text and armed skill live in
 * localStorage so restores on switch or reload are synchronous with zero flicker; image attachments live in an
 * in-memory cache for instant same-tab restores and in IndexedDB across reloads (images can be up to 20 MB total,
 * exceeding localStorage quota). No React here.
 */
import type { Composer, ComposerImage, ShellState } from './shell-state';
import type { ImageAttachmentPayload } from './types';

const STORAGE_PREFIX = 'term2.web.composerDraft.v1:';
const IDB_NAME = 'term2-composer-drafts';
const IDB_STORE = 'attachments';
const MAX_STORED_ATTACHMENTS = 4;
const ALLOWED_MEDIA_TYPES = new Set<ImageAttachmentPayload['mediaType']>([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

type StoredTextDraft = {
  readonly input: string;
  readonly armedSkill: string | null;
  readonly updatedAt: number;
};

type StoredImage = {
  readonly id: string;
  readonly name: string;
  readonly type: 'image';
  readonly mediaType: ImageAttachmentPayload['mediaType'];
  readonly data: string;
};

type StoredAttachmentRecord = {
  readonly key: string;
  readonly images: readonly StoredImage[];
  readonly updatedAt: number;
};

export type SyncDraft = {
  readonly input: string;
  readonly armedSkill: string | null;
  readonly attachments: readonly ComposerImage[];
  readonly attachmentsLoaded: boolean;
};

export interface ComposerDrafts {
  setUserScope(userId: string | null): void;
  readSync(contextKey: string): SyncDraft | null;
  loadAttachments(contextKey: string): Promise<readonly ComposerImage[]>;
  save(
    contextKey: string,
    composer: Pick<Composer, 'input' | 'armedSkill' | 'attachments'>,
    attachmentsChanged: boolean,
  ): void;
  clear(contextKey: string): void;
}

/** The draft bucket for the active screen: each thread has its own; new chats share one across folder changes. */
export function composerDraftKey(state: Pick<ShellState, 'openChat' | 'draft'>): string | null {
  if (state.openChat) return `session:${state.openChat}`;
  if (state.draft) return 'draft';
  return null;
}

export function composerContentChanged(a: Composer, b: Composer): boolean {
  return a.input !== b.input || a.armedSkill !== b.armedSkill || a.attachments !== b.attachments;
}

function hasLocalStorage(): boolean {
  return typeof window !== 'undefined' && typeof window.localStorage !== 'undefined';
}

function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined';
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(IDB_NAME, 1);
    let blocked = false;
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(IDB_STORE)) {
        request.result.createObjectStore(IDB_STORE, { keyPath: 'key' });
      }
    };
    request.onsuccess = () => (blocked ? request.result.close() : resolve(request.result));
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      blocked = true;
      reject(new Error('Composer draft storage is blocked.'));
    };
  });
}

async function readIdbAttachments(scopedKey: string): Promise<readonly ComposerImage[]> {
  if (!hasIndexedDb()) return [];
  try {
    const db = await openDatabase();
    try {
      const record = await new Promise<StoredAttachmentRecord | undefined>((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const read = tx.objectStore(IDB_STORE).get(scopedKey);
        tx.oncomplete = () => resolve(read.result as StoredAttachmentRecord | undefined);
        tx.onabort = () => reject(tx.error);
        tx.onerror = () => {
          /* onabort owns the result */
        };
      });
      if (!record || !Array.isArray(record.images)) return [];
      const hydrated: ComposerImage[] = [];
      for (const item of record.images.slice(0, MAX_STORED_ATTACHMENTS)) {
        if (
          !item ||
          typeof item.id !== 'string' ||
          typeof item.name !== 'string' ||
          item.type !== 'image' ||
          typeof item.data !== 'string' ||
          !ALLOWED_MEDIA_TYPES.has(item.mediaType)
        ) {
          continue;
        }
        hydrated.push({
          id: item.id,
          name: item.name,
          type: 'image',
          mediaType: item.mediaType,
          data: item.data,
          previewUrl: `data:${item.mediaType};base64,${item.data}`,
        });
      }
      return hydrated;
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

async function writeIdbAttachments(scopedKey: string, images: readonly ComposerImage[]): Promise<void> {
  if (!hasIndexedDb()) return;
  try {
    const db = await openDatabase();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        const store = tx.objectStore(IDB_STORE);
        if (images.length === 0) {
          store.delete(scopedKey);
        } else {
          const record: StoredAttachmentRecord = {
            key: scopedKey,
            images: images.slice(0, MAX_STORED_ATTACHMENTS).map(({ id, name, type, mediaType, data }) => ({
              id,
              name,
              type,
              mediaType,
              data,
            })),
            updatedAt: Date.now(),
          };
          store.put(record);
        }
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        tx.onerror = () => {
          /* onabort owns the result */
        };
      });
    } finally {
      db.close();
    }
  } catch {
    /* ignore quota or private-mode errors */
  }
}

function pruneOldestLocalDrafts(excludeKey: string): void {
  if (!hasLocalStorage()) return;
  try {
    const entries: Array<{ key: string; updatedAt: number }> = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (!key || !key.startsWith(STORAGE_PREFIX) || key === excludeKey) continue;
      let updatedAt = 0;
      try {
        const parsed = JSON.parse(window.localStorage.getItem(key) ?? '') as Partial<StoredTextDraft>;
        if (typeof parsed.updatedAt === 'number') updatedAt = parsed.updatedAt;
      } catch {
        updatedAt = 0;
      }
      entries.push({ key, updatedAt });
    }
    entries.sort((a, b) => a.updatedAt - b.updatedAt);
    const removeCount = Math.max(1, Math.ceil(entries.length / 2));
    for (const entry of entries.slice(0, removeCount)) {
      window.localStorage.removeItem(entry.key);
    }
  } catch {
    /* ignore */
  }
}

function readLocalDraft(storageKey: string): Pick<StoredTextDraft, 'input' | 'armedSkill'> | null {
  if (!hasLocalStorage()) return null;
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredTextDraft>;
    const input = typeof parsed.input === 'string' ? parsed.input : '';
    const armedSkill = typeof parsed.armedSkill === 'string' && parsed.armedSkill ? parsed.armedSkill : null;
    if (!input && armedSkill === null) return null;
    return { input, armedSkill };
  } catch {
    return null;
  }
}

function writeLocalDraft(storageKey: string, input: string, armedSkill: string | null): void {
  if (!hasLocalStorage()) return;
  try {
    if (!input && armedSkill === null) {
      window.localStorage.removeItem(storageKey);
      return;
    }
    const payload = JSON.stringify({ input, armedSkill, updatedAt: Date.now() } satisfies StoredTextDraft);
    try {
      window.localStorage.setItem(storageKey, payload);
    } catch {
      pruneOldestLocalDrafts(storageKey);
      window.localStorage.setItem(storageKey, payload);
    }
  } catch {
    /* ignore storage errors (quota exceeded, private mode) */
  }
}

export function createComposerDrafts(initialUserId: string | null = null): ComposerDrafts {
  let userScope = initialUserId || 'local';
  const attachmentsCache = new Map<string, readonly ComposerImage[]>();
  const attachmentSeq = new Map<string, number>();
  const writeChains = new Map<string, Promise<void>>();

  const scopedKeyOf = (contextKey: string) => `${userScope}:${contextKey}`;
  const storageKeyOf = (scopedKey: string) => `${STORAGE_PREFIX}${scopedKey}`;

  const enqueueIdbWrite = (scopedKey: string, images: readonly ComposerImage[]) => {
    const prev = writeChains.get(scopedKey) ?? Promise.resolve();
    const next = prev.then(() => writeIdbAttachments(scopedKey, images));
    writeChains.set(scopedKey, next);
    void next.finally(() => {
      if (writeChains.get(scopedKey) === next) writeChains.delete(scopedKey);
    });
  };

  return {
    setUserScope(userId) {
      const nextScope = userId || 'local';
      if (nextScope === userScope) return;
      userScope = nextScope;
      attachmentsCache.clear();
      attachmentSeq.clear();
    },

    readSync(contextKey) {
      const scopedKey = scopedKeyOf(contextKey);
      const textDraft = readLocalDraft(storageKeyOf(scopedKey));
      const attachmentsLoaded = attachmentsCache.has(scopedKey);
      const attachments = attachmentsCache.get(scopedKey) ?? [];
      if (!textDraft && attachments.length === 0) {
        return attachmentsLoaded ? null : { input: '', armedSkill: null, attachments: [], attachmentsLoaded: false };
      }
      return {
        input: textDraft?.input ?? '',
        armedSkill: textDraft?.armedSkill ?? null,
        attachments,
        attachmentsLoaded,
      };
    },

    async loadAttachments(contextKey) {
      const scopedKey = scopedKeyOf(contextKey);
      const cached = attachmentsCache.get(scopedKey);
      if (cached !== undefined) return cached;
      const scopeAtStart = userScope;
      const seqAtStart = attachmentSeq.get(scopedKey) ?? 0;
      const loaded = await readIdbAttachments(scopedKey);
      if (userScope !== scopeAtStart || (attachmentSeq.get(scopedKey) ?? 0) !== seqAtStart) return [];
      attachmentsCache.set(scopedKey, loaded);
      return loaded;
    },

    save(contextKey, composer, attachmentsChanged) {
      const scopedKey = scopedKeyOf(contextKey);
      writeLocalDraft(storageKeyOf(scopedKey), composer.input, composer.armedSkill);
      if (attachmentsChanged) {
        attachmentSeq.set(scopedKey, (attachmentSeq.get(scopedKey) ?? 0) + 1);
        attachmentsCache.set(scopedKey, composer.attachments);
        enqueueIdbWrite(scopedKey, composer.attachments);
      }
    },

    clear(contextKey) {
      const scopedKey = scopedKeyOf(contextKey);
      writeLocalDraft(storageKeyOf(scopedKey), '', null);
      attachmentSeq.set(scopedKey, (attachmentSeq.get(scopedKey) ?? 0) + 1);
      attachmentsCache.set(scopedKey, []);
      enqueueIdbWrite(scopedKey, []);
    },
  };
}
