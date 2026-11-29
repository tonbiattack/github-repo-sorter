import type { SorterSettings } from '../shared/settings';
import { sanitizeSettings } from '../shared/settings';
import type { FetchData } from '../shared/protocol';

/**
 * Minimal promise-based storage surface, injected so the stores can be tested
 * without the `chrome.storage` implementation.
 */
export interface KeyValueArea {
  get(keys: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

export const TOKEN_KEY = 'grs:pat';
/** Opt-in flag: when true the token is mirrored into `chrome.storage.local`. */
export const TOKEN_PERSIST_KEY = 'grs:pat-persist';

export interface SettingsStore {
  read(owner: string): Promise<SorterSettings>;
  write(owner: string, settings: SorterSettings): Promise<void>;
}

export function createSettingsStore(area: KeyValueArea): SettingsStore {
  return {
    async read(owner: string): Promise<SorterSettings> {
      const key = settingsStorageKey(owner);
      const stored = await area.get(key);
      return sanitizeSettings(stored[key]);
    },
    async write(owner: string, settings: SorterSettings): Promise<void> {
      await area.set({ [settingsStorageKey(owner)]: settings });
    },
  };
}

function settingsStorageKey(owner: string): string {
  return `grs:settings:${owner.toLowerCase()}`;
}

export interface TokenStore {
  read(): Promise<string | null>;
  write(token: string, options?: { readonly persist?: boolean }): Promise<void>;
  clear(): Promise<void>;
  /** True when the token is currently mirrored into persistent storage. */
  isPersistent(): Promise<boolean>;
}

/**
 * Token storage.
 *
 * Default: `chrome.storage.session` only. It survives service-worker restarts
 * but not a browser restart, and it is never handed to content scripts.
 *
 * Opt-in: when the user explicitly enables "remember across restarts", the
 * token is *also* written to `chrome.storage.local`. That area is plain-text on
 * disk (protected only by the OS user profile), so the options page explains
 * the trade-off before enabling it. `clear()` always removes both copies.
 */
export function createTokenStore(session: KeyValueArea, local?: KeyValueArea): TokenStore {
  async function readPersistFlag(): Promise<boolean> {
    if (!local) return false;
    const stored = await local.get(TOKEN_PERSIST_KEY);
    return stored[TOKEN_PERSIST_KEY] === true;
  }

  return {
    async read(): Promise<string | null> {
      const sessionStored = await session.get(TOKEN_KEY);
      const fromSession = sessionStored[TOKEN_KEY];
      if (typeof fromSession === 'string' && fromSession.trim() !== '') return fromSession;

      // A browser restart clears the session area; fall back to the opt-in copy.
      if (!local) return null;
      const localStored = await local.get(TOKEN_KEY);
      const fromLocal = localStored[TOKEN_KEY];
      if (typeof fromLocal !== 'string' || fromLocal.trim() === '') return null;
      // Promote it back into the session area so the fast path works again.
      await session.set({ [TOKEN_KEY]: fromLocal });
      return fromLocal;
    },

    async write(token: string, options: { readonly persist?: boolean } = {}): Promise<void> {
      await session.set({ [TOKEN_KEY]: token });
      if (!local) return;
      if (options.persist === true) {
        await local.set({ [TOKEN_KEY]: token, [TOKEN_PERSIST_KEY]: true });
        return;
      }
      // Writing without persistence must not leave an older copy behind.
      await local.remove([TOKEN_KEY, TOKEN_PERSIST_KEY]);
    },

    async clear(): Promise<void> {
      await session.remove(TOKEN_KEY);
      if (local) await local.remove([TOKEN_KEY, TOKEN_PERSIST_KEY]);
    },

    isPersistent: readPersistFlag,
  };
}

/** One cached listing, with the time it was stored. */
export interface SnapshotEntry {
  readonly data: FetchData;
  readonly storedAt: number;
}

/**
 * Last complete listing per cache key, kept in `chrome.storage.session`.
 *
 * The service worker is stopped when idle, which drops the in-memory cache, so
 * every revisit used to refetch every page. Session storage survives worker
 * restarts but lives in memory only: it is cleared when the browser closes and
 * never written to disk.
 */
export interface SnapshotStore {
  read(key: string): Promise<SnapshotEntry | null>;
  write(key: string, data: FetchData, storedAt: number): Promise<void>;
  clear(): Promise<void>;
}

export const SNAPSHOTS_KEY = 'grs:snapshots';

function isSnapshotEntry(value: unknown): value is SnapshotEntry {
  if (value === null || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.storedAt === 'number' &&
    record.data !== null &&
    typeof record.data === 'object'
  );
}

export function createSnapshotStore(area: KeyValueArea): SnapshotStore {
  async function readAll(): Promise<Record<string, unknown>> {
    const stored = await area.get(SNAPSHOTS_KEY);
    const all = stored[SNAPSHOTS_KEY];
    return all !== null && typeof all === 'object' ? (all as Record<string, unknown>) : {};
  }

  return {
    async read(key: string): Promise<SnapshotEntry | null> {
      const all = await readAll();
      const entry = all[key];
      return isSnapshotEntry(entry) ? entry : null;
    },

    async write(key: string, data: FetchData, storedAt: number): Promise<void> {
      const all = await readAll();
      all[key] = { data, storedAt } satisfies SnapshotEntry;
      await area.set({ [SNAPSHOTS_KEY]: all });
    },

    async clear(): Promise<void> {
      await area.remove(SNAPSHOTS_KEY);
    },
  };
}
