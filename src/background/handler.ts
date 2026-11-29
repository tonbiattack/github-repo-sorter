import { AbortError, ApiError } from '../shared/api';
import type { FetchAllOptions, FetchAllResult, Viewer } from '../shared/api';
import { repoCacheKey } from '../shared/cache';
import type { TtlCache } from '../shared/cache';
import { parseRepoListUrl } from '../shared/protocol';
import type {
  FetchData,
  FetchRequest,
  HandlerResponse,
  Request,
} from '../shared/protocol';
import { t } from '../shared/i18n';
import { sanitizeSettings } from '../shared/settings';
import type { SorterSettings } from '../shared/settings';
import type { AuthMode, FetchErrorInfo } from '../shared/types';
import type { SettingsStore, SnapshotStore, TokenStore } from './storage';

/** Subset of `chrome.runtime.MessageSender` that the handler needs. */
export interface SenderInfo {
  readonly tabId?: number;
  readonly frameId?: number;
  readonly url?: string;
  /** `MessageSender.origin`; Chrome provides it for MV3 content scripts. */
  readonly origin?: string;
}

export interface ProgressEvent {
  readonly tabId?: number;
  readonly requestId: string;
  readonly page: number;
  readonly received: number;
}

export interface HandlerDeps {
  readonly fetchAll: (options: FetchAllOptions) => Promise<FetchAllResult>;
  readonly fetchViewer: (options: { token: string; signal?: AbortSignal }) => Promise<Viewer>;
  readonly cache: TtlCache<FetchData>;
  /** Last complete listing per key, so a worker restart does not refetch. */
  readonly snapshots?: SnapshotStore;
  readonly settings: SettingsStore;
  readonly tokens: TokenStore;
  readonly now: () => number;
  readonly extensionUrlPrefix: string;
  readonly notifyProgress?: (progress: ProgressEvent) => void;
  readonly openOptions?: () => void;
  /** Notify live content scripts when token context changes. Never includes the token. */
  readonly notifyAuthChanged?: () => void;
}

export interface MessageHandler {
  handle(request: Request, sender: SenderInfo): Promise<HandlerResponse | null>;
  cancelAll(): void;
}

const IDENTITY_TTL_MS = 5 * 60 * 1000;
/** Snapshot age after which the content script refreshes in the background. */
const SNAPSHOT_STALE_MS = 5 * 60 * 1000;

function fail(error: FetchErrorInfo): HandlerResponse {
  return { ok: false, error };
}

function operation(): HandlerResponse {
  return { ok: true, kind: 'operation', data: { done: true } };
}

export function toErrorInfo(error: unknown): FetchErrorInfo {
  if (error instanceof ApiError) return error.info;
  if (error instanceof AbortError) return { kind: 'aborted', message: t('apiAborted') };
  return { kind: 'unknown', message: t('errUnexpectedResponse') };
}

const GITHUB_ORIGIN = 'https://github.com';

function originOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * True when a message comes from the extension's own content script in the top
 * frame of a github.com page.
 *
 * Only the origin is checked here. `sender.url` holds the URL Chrome *committed*
 * for the document, so it still names the previous page after GitHub's Turbo
 * navigation — for example a repository page when the repositories tab is
 * reached without loading a new document. Keying validation off that URL
 * rejected every fetch (and every retry) after such a navigation.
 */
function isGithubContentSender(sender: SenderInfo): boolean {
  if (sender.tabId === undefined) return false;
  if (sender.frameId !== undefined && sender.frameId !== 0) return false;
  if (sender.origin !== undefined) return sender.origin === GITHUB_ORIGIN;
  return originOf(sender.url) === GITHUB_ORIGIN;
}

/**
 * Owner of the repository list page the content script reports, or null when
 * the sender is not a github.com tab or the reported page is not a list.
 */
function pageOwner(sender: SenderInfo, pageUrl: string): string | null {
  if (!isGithubContentSender(sender)) return null;
  return parseRepoListUrl(pageUrl)?.owner ?? null;
}

function isExtensionSender(sender: SenderInfo, extensionUrlPrefix: string): boolean {
  return typeof sender.url === 'string' && sender.url.startsWith(extensionUrlPrefix);
}

/**
 * Builds the request handler. All Chrome APIs are injected so the routing,
 * cache and auth rules can be unit tested with fakes.
 */
export function createMessageHandler(deps: HandlerDeps): MessageHandler {
  const controllers = new Map<string, AbortController>();
  const inFlight = new Map<string, Promise<FetchData>>();
  const identities = new Map<string, { viewer: Viewer; storedAt: number }>();
  let authRevision = 0;
  let authMutations: Promise<void> = Promise.resolve();

  function serializeAuth<T>(operation: () => Promise<T>): Promise<T> {
    const result = authMutations.then(operation);
    authMutations = result.then(() => undefined, () => undefined);
    return result;
  }

  async function resolveIdentity(token: string): Promise<Viewer> {
    const cached = identities.get(token);
    if (cached && deps.now() - cached.storedAt < IDENTITY_TTL_MS) return cached.viewer;
    const revision = authRevision;
    const viewer = await deps.fetchViewer({ token });
    if (revision !== authRevision) throw new AbortError();
    identities.set(token, { viewer, storedAt: deps.now() });
    return viewer;
  }

  async function handleFetch(request: FetchRequest, sender: SenderInfo): Promise<HandlerResponse> {
    const senderOwner = pageOwner(sender, request.pageUrl);
    if (senderOwner === null) {
      return fail({ kind: 'forbidden', message: t('forbiddenSender') });
    }
    if (senderOwner.toLowerCase() !== request.owner.toLowerCase()) {
      return fail({ kind: 'forbidden', message: t('forbiddenOwner') });
    }

    await authMutations;
    const revision = authRevision;
    const token = await deps.tokens.read();
    if (revision !== authRevision) return fail({ kind: 'aborted', message: t('errAuthChanged') });
    const mode: AuthMode =
      request.authMode === 'public' ? 'public' : token === null ? 'public' : 'authenticated';

    if (request.authMode === 'authenticated' && token === null) {
      return fail({
        kind: 'auth',
        message: t('authTokenMissing'),
      });
    }

    let login: string | null = null;
    if (mode === 'authenticated' && token !== null) {
      try {
        const viewer = await resolveIdentity(token);
        login = viewer.login;
      } catch (error) {
        return fail(toErrorInfo(error));
      }
      if (login.toLowerCase() !== request.owner.toLowerCase()) {
        return fail({
          kind: 'owner-mismatch',
          message: t('ownerMismatch', login, request.owner),
        });
      }
    }

    if (revision !== authRevision) return fail({ kind: 'aborted', message: t('errAuthChanged') });
    const key = repoCacheKey(request.owner, { mode, login });
    if (request.force) deps.cache.invalidate(key);

    if (!request.force) {
      const hit = deps.cache.get(key);
      if (hit) {
        return {
          ok: true,
          kind: 'fetch',
          data: { ...hit.value, fromCache: true, fetchedAt: hit.storedAt },
        };
      }
    }

    // The worker is stopped when idle, so the in-memory cache is often gone.
    // Serve the last complete listing from session storage instead of making
    // the user wait for every page again; the content script refreshes it in
    // the background when it is stale.
    if (!request.force && deps.snapshots) {
      const snapshot = await deps.snapshots.read(key);
      if (snapshot) {
        const age = deps.now() - snapshot.storedAt;
        return {
          ok: true,
          kind: 'fetch',
          data: { ...snapshot.data, fromCache: true, fetchedAt: snapshot.storedAt, stale: age >= SNAPSHOT_STALE_MS },
        };
      }
    }

    if (!request.force) {
      const shared = inFlight.get(key);
      if (shared) {
        try {
          const data = await shared;
          if (revision !== authRevision) throw new AbortError();
          return { ok: true, kind: 'fetch', data };
        } catch (error) {
          return fail(toErrorInfo(error));
        }
      }
    }

    const controller = new AbortController();
    controllers.set(request.requestId, controller);

    const task = (async (): Promise<FetchData> => {
      const result = await deps.fetchAll({
        owner: request.owner,
        token: mode === 'authenticated' ? token : null,
        signal: controller.signal,
        onPage: (progress) => {
          deps.notifyProgress?.({
            tabId: sender.tabId,
            requestId: request.requestId,
            page: progress.page,
            received: progress.received,
          });
        },
      });

      if (revision !== authRevision || controller.signal.aborted) throw new AbortError();
      const data: FetchData = {
        owner: request.owner,
        authMode: mode,
        login,
        repos: result.repos,
        fetchedAt: deps.now(),
        fromCache: false,
        pagesFetched: result.pagesFetched,
        partial: result.partial,
        error: result.error,
      };

      // Only complete listings are cached: partial data must not be served as
      // if it were the full result.
      if (!result.partial && result.error === null) {
        deps.cache.set(key, data);
        await deps.snapshots?.write(key, data, data.fetchedAt);
      }
      return data;
    })();

    inFlight.set(key, task);

    /**
     * Falls back to the last complete listing when a refresh fails.
     *
     * Rate limits, network errors and 5xx responses are transient; blanking the
     * list and forcing the standard view is worse than showing the previous
     * result with a note. Auth failures are not transient and must not expose
     * an older, differently-scoped listing.
     */
    const failWithSnapshot = async (error: FetchErrorInfo): Promise<HandlerResponse> => {
      const transient =
        error.kind !== 'auth' && error.kind !== 'owner-mismatch' && error.kind !== 'aborted';
      if (transient && deps.snapshots) {
        const snapshot = await deps.snapshots.read(key);
        if (snapshot) {
          return {
            ok: true,
            kind: 'fetch',
            data: {
              ...snapshot.data,
              fromCache: true,
              fetchedAt: snapshot.storedAt,
              stale: true,
              error,
            },
          };
        }
      }
      return fail(error);
    };

    try {
      const data = await task;
      if (revision !== authRevision) throw new AbortError();
      if (data.repos.length === 0 && data.error !== null) return failWithSnapshot(data.error);
      return { ok: true, kind: 'fetch', data };
    } catch (error) {
      return failWithSnapshot(toErrorInfo(error));
    } finally {
      controllers.delete(request.requestId);
      if (inFlight.get(key) === task) inFlight.delete(key);
    }
  }

  async function handleSettingsSet(owner: string, raw: unknown): Promise<HandlerResponse> {
    const settings: SorterSettings = sanitizeSettings(raw);
    await deps.settings.write(owner, settings);
    return { ok: true, kind: 'settings', data: settings };
  }

  async function handleAuthStatus(): Promise<HandlerResponse> {
    const token = await deps.tokens.read();
    const persistent = await deps.tokens.isPersistent();
    if (token === null) {
      return { ok: true, kind: 'auth-status', data: { configured: false, login: null, persistent } };
    }
    try {
      const viewer = await resolveIdentity(token);
      return {
        ok: true,
        kind: 'auth-status',
        data: { configured: true, login: viewer.login, persistent },
      };
    } catch (error) {
      return fail(toErrorInfo(error));
    }
  }

  async function handleAuthSet(token: string, persist: boolean): Promise<HandlerResponse> {
    const revision = authRevision;
    let viewer: Viewer;
    try {
      viewer = await deps.fetchViewer({ token });
    } catch (error) {
      return fail(toErrorInfo(error));
    }
    if (revision !== authRevision) return fail({ kind: 'aborted', message: t('errAuthChanged') });
    authRevision += 1;
    for (const controller of controllers.values()) controller.abort();
    controllers.clear();
    inFlight.clear();
    await deps.tokens.write(token, { persist });
    if (revision + 1 !== authRevision) return fail({ kind: 'aborted', message: t('errAuthChanged') });
    identities.clear();
    identities.set(token, { viewer, storedAt: deps.now() });
    deps.cache.clear();
    await deps.snapshots?.clear();
    deps.notifyAuthChanged?.();
    return {
      ok: true,
      kind: 'auth-status',
      data: { configured: true, login: viewer.login, persistent: persist },
    };
  }

  async function handleAuthClear(): Promise<HandlerResponse> {
    authRevision += 1;
    for (const controller of controllers.values()) controller.abort();
    controllers.clear();
    inFlight.clear();
    await deps.tokens.clear();
    identities.clear();
    deps.cache.clear();
    await deps.snapshots?.clear();
    deps.notifyAuthChanged?.();
    return operation();
  }

  async function handle(request: Request, sender: SenderInfo): Promise<HandlerResponse | null> {
    const fromExtension = isExtensionSender(sender, deps.extensionUrlPrefix);
    const fromGithubContent = isGithubContentSender(sender);

    const requireContentOwner = (owner: string, pageUrl: string): boolean => {
      const senderOwner = pageOwner(sender, pageUrl);
      return senderOwner !== null && senderOwner.toLowerCase() === owner.toLowerCase();
    };
    const requireExtension = (): boolean => fromExtension;

    switch (request.type) {
      case 'fetch':
        return handleFetch(request, sender);

      case 'cancel': {
        controllers.get(request.requestId)?.abort();
        return operation();
      }

      case 'settings-get': {
        if (!requireContentOwner(request.owner, request.pageUrl)) {
          return fail({ kind: 'forbidden', message: t('forbiddenSettingsRead') });
        }
        const settings = await deps.settings.read(request.owner);
        return { ok: true, kind: 'settings', data: settings };
      }

      case 'settings-set': {
        if (!requireContentOwner(request.owner, request.pageUrl)) {
          return fail({ kind: 'forbidden', message: t('forbiddenSettingsWrite') });
        }
        return handleSettingsSet(request.owner, request.settings);
      }

      case 'auth-status': {
        if (!requireExtension()) {
          return fail({ kind: 'forbidden', message: t('forbiddenAuthStatus') });
        }
        return handleAuthStatus();
      }

      case 'auth-set': {
        if (!requireExtension()) {
          return fail({ kind: 'forbidden', message: t('forbiddenAuthSet') });
        }
        return serializeAuth(() => handleAuthSet(request.token, request.persist === true));
      }

      case 'auth-clear': {
        if (!requireExtension()) {
          return fail({ kind: 'forbidden', message: t('forbiddenAuthClear') });
        }
        return serializeAuth(handleAuthClear);
      }

      case 'cache-clear': {
        if (!requireExtension()) {
          return fail({ kind: 'forbidden', message: t('forbiddenCacheClear') });
        }
        deps.cache.clear();
        await deps.snapshots?.clear();
        return operation();
      }

      case 'open-options': {
        if (!fromGithubContent) {
          return fail({ kind: 'forbidden', message: t('forbiddenSender') });
        }
        deps.openOptions?.();
        return operation();
      }

      default:
        return null;
    }
  }

  return {
    handle,
    cancelAll(): void {
      for (const controller of controllers.values()) controller.abort();
      controllers.clear();
      inFlight.clear();
    },
  };
}
