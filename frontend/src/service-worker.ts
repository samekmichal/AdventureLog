/// <reference lib="webworker" />
/// <reference types="@sveltejs/kit" />

declare const self: ServiceWorkerGlobalScope;

import { immutable, assets, prerendered } from '$app/manifest';
import { version } from '$app/env';
import { createUuid } from '#lib/uuid.js';

// Browser-side offline support. Server-rendered loads still require the app
// server; API writes can be held here until the next connection is available.
const STATIC_CACHE = `adventurelog-static-${version}`;
const ACCOUNT_CACHE_PREFIX = 'adventurelog-account-';
const OUTBOX_DB = 'adventurelog-offline';
const OUTBOX_VERSION = 2;
const OUTBOX_STORE = 'mutations';
const META_STORE = 'meta';
const PENDING_COLLECTIONS_STORE = 'pendingCollections';
const MAX_QUEUED_BODY_BYTES = 25 * 1024 * 1024;
const ACCOUNT_HEADER = 'X-AdventureLog-Account-Key';
const AUTHENTICATED_ACCOUNT_HEADER = 'X-AdventureLog-Authenticated-Account';
const BACKEND_UNAVAILABLE_HEADER = 'X-AdventureLog-Backend-Unavailable';
const SESSION_STATE_HEADER = 'X-AdventureLog-Session-State';
const ACTIVE_ACCOUNT_KEY = 'active-account';
const ASSETS = [
	...immutable.map((asset) => asset.path),
	...assets.map((asset) => asset.path),
	...prerendered.map((asset) => asset.path)
].map((path) => (path.startsWith('/') ? path : `/${path}`));
const NEVER_CACHE_API_PATHS = [
	'/api/auth/',
	'/api/account/',
	'/api/billing/',
	'/api/backup/',
	'/api/integrations/',
	'/api/jobs/',
	'/api/images/',
	'/api/attachments/',
	'/api/account/password',
	'/api/account/api-keys',
	'/api/account/authenticators',
	'/api/account/sessions'
];
type MutationRecord = {
	id: number;
	operationId: string;
	localId?: string;
	accountKey: string;
	url: string;
	method: string;
	headers: [string, string][];
	body: ArrayBuffer | null;
	createdAt: number;
	attempts: number;
	nextAttemptAt: number;
	lastError?: string;
};
type NewMutationRecord = Omit<MutationRecord, 'id'>;

const clientAccounts = new Map<string, string>();
const flushingAccounts = new Set<string>();

function accountCacheName(accountKey: string): string {
	return `${ACCOUNT_CACHE_PREFIX}${encodeURIComponent(accountKey)}`;
}

function isSameOrigin(url: URL): boolean {
	return url.origin === self.location.origin;
}

function isApiRequest(url: URL): boolean {
	return isSameOrigin(url) && url.pathname.startsWith('/api/');
}

function canCacheApi(url: URL): boolean {
	return (
		isApiRequest(url) && !NEVER_CACHE_API_PATHS.some((prefix) => url.pathname.startsWith(prefix))
	);
}

function isClientIdCreate(url: URL): boolean {
	return (
		/^\/api\/(collections|locations|visits|activities|trails|transportations|lodgings|notes|checklists)\/?$/.test(
			url.pathname
		) ||
		/^\/api\/collections\/[^/]+\/itinerary-items\/?$/.test(url.pathname) ||
		/^\/api\/collections\/[^/]+\/days\/?$/.test(url.pathname) ||
		/^\/api\/collections\/[^/]+\/days\/[^/]+\/duplicate\/?$/.test(url.pathname)
	);
}

function canQueueMutation(url: URL, method: string, request: Request): boolean {
	if (!isApiRequest(url)) return false;
	if (!['POST', 'PATCH', 'DELETE'].includes(method)) return false;
	if (!request.headers.has('X-AdventureLog-Offline-Operation')) return false;
	if (method !== 'DELETE' && request.body) {
		const contentType = request.headers.get('content-type') ?? '';
		if (!contentType.includes('application/json') && !contentType.includes('multipart/form-data'))
			return false;
	}

	const root =
		/^\/api\/(collections|locations|visits|activities|trails|transportations|lodgings|notes|checklists)\/?$/;
	const item =
		/^\/api\/(collections|locations|visits|activities|trails|transportations|lodgings|notes|checklists)\/[^/]+\/?$/;
	if (
		(method === 'POST' && root.test(url.pathname)) ||
		(['PATCH', 'DELETE'].includes(method) && item.test(url.pathname))
	)
		return true;

	if (method === 'POST' && /^\/api\/(locations|lodgings)\/quick-add\/?$/.test(url.pathname))
		return true;
	if (method === 'POST' && /^\/api\/activities\/[^/]+\/log-visit\/?$/.test(url.pathname))
		return true;
	if (
		['POST', 'DELETE'].includes(method) &&
		/^\/api\/locations\/[^/]+\/collections\/[^/]+\/?$/.test(url.pathname)
	)
		return true;

	const itinerary =
		/^\/api\/collections\/[^/]+\/(?:itinerary-items(?:\/[^/]+(?:\/log-visit)?)?|itinerary\/(?:reorder|duration|shift|plan-by-days|auto-generate)|days(?:\/[^/]+(?:\/(?:duplicate|move|log-visit))?)?)\/?$/;
	return itinerary.test(url.pathname);
}

function openDb(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(OUTBOX_DB, OUTBOX_VERSION);
		request.onupgradeneeded = () => {
			const db = request.result;
			if (!db.objectStoreNames.contains(OUTBOX_STORE)) {
				db.createObjectStore(OUTBOX_STORE, { keyPath: 'id', autoIncrement: true });
			}
			if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE);
			if (!db.objectStoreNames.contains(PENDING_COLLECTIONS_STORE)) {
				db.createObjectStore(PENDING_COLLECTIONS_STORE, { keyPath: 'key' });
			}
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

async function withStore<T>(
	storeName: string,
	mode: IDBTransactionMode,
	operation: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
	const db = await openDb();
	return new Promise((resolve, reject) => {
		const transaction = db.transaction(storeName, mode);
		const request = operation(transaction.objectStore(storeName));
		let result!: T;
		request.onsuccess = () => {
			result = request.result;
		};
		request.onerror = () => reject(request.error);
		transaction.onabort = () => reject(transaction.error);
		transaction.oncomplete = () => {
			db.close();
			resolve(result);
		};
	});
}

function clientAccountStorageKey(clientId: string): string {
	return `client-account:${clientId}`;
}

async function accountForClient(clientId: string): Promise<string | null> {
	if (!clientId) return null;
	const inMemory = clientAccounts.get(clientId);
	if (inMemory) return inMemory;
	const persisted =
		(await withStore<string | null>(META_STORE, 'readonly', (store) =>
			store.get(clientAccountStorageKey(clientId))
		)) ?? null;
	if (persisted) clientAccounts.set(clientId, persisted);
	return persisted;
}

async function activeAccount(): Promise<string | null> {
	return (
		(await withStore<string | null>(META_STORE, 'readonly', (store) =>
			store.get(ACTIVE_ACCOUNT_KEY)
		)) ?? null
	);
}

async function bindClientAccount(
	clientId: string,
	accountKey: string,
	updateActiveAccount = false
): Promise<void> {
	if (!clientId || !accountKey) return;
	clientAccounts.set(clientId, accountKey);
	await withStore(META_STORE, 'readwrite', (store) =>
		store.put(accountKey, clientAccountStorageKey(clientId))
	);
	if (updateActiveAccount)
		await withStore(META_STORE, 'readwrite', (store) => store.put(accountKey, ACTIVE_ACCOUNT_KEY));
}

async function hasLiveClientForAccount(
	accountKey: string,
	excludingClientId?: string
): Promise<boolean> {
	const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
	for (const client of windows) {
		if (client.id === excludingClientId) continue;
		if ((await accountForClient(client.id)) === accountKey) return true;
	}
	return false;
}

async function clearClientAccount(clientId: string): Promise<void> {
	if (!clientId) return;
	const existingAccount = await accountForClient(clientId);
	clientAccounts.delete(clientId);
	await withStore(META_STORE, 'readwrite', (store) =>
		store.delete(clientAccountStorageKey(clientId))
	);
	if (existingAccount && (await activeAccount()) === existingAccount) {
		await withStore(META_STORE, 'readwrite', (store) => store.delete(ACTIVE_ACCOUNT_KEY));
	}
	if (existingAccount && !(await hasLiveClientForAccount(existingAccount, clientId))) {
		await caches.delete(accountCacheName(existingAccount));
	}
}

async function notifyClients(message: Record<string, unknown>): Promise<void> {
	const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
	const accountKey = typeof message.accountKey === 'string' ? message.accountKey : null;
	for (const client of windows) {
		if (accountKey && (await accountForClient(client.id)) !== accountKey) continue;
		client.postMessage(message);
	}
}

async function notifyClient(clientId: string, message: Record<string, unknown>): Promise<void> {
	if (!clientId) return;
	const client = await self.clients.get(clientId);
	client?.postMessage(message);
}

async function notifyAccountMismatch(clientId: string, accountKey: string | null): Promise<void> {
	await notifyClient(clientId, {
		type: 'offline-account-mismatch',
		accountKey,
		detail: 'This tab belongs to a different signed-in account. Reload it to continue.'
	});
}

async function notifyQueue(accountKey: string): Promise<void> {
	const records =
		(await withStore<MutationRecord[]>(OUTBOX_STORE, 'readonly', (store) => store.getAll())) ?? [];
	const accountRecords = records.filter((record) => record.accountKey === accountKey);
	const failed = accountRecords.find(
		(record) => record.lastError && record.nextAttemptAt === Number.MAX_SAFE_INTEGER
	);
	await notifyClients({
		type: 'offline-queue-updated',
		accountKey,
		pending: accountRecords.length,
		syncError: failed?.lastError ?? null,
		blockedOperationId: failed?.operationId ?? null
	});
}

type EnqueueResult = { operationId: string; localId?: string; discardedLocal?: boolean };

async function enqueueMutation(
	request: Request,
	accountKey: string,
	providedOperationId?: string
): Promise<EnqueueResult> {
	const body = request.body ? await request.clone().arrayBuffer() : null;
	if (body && body.byteLength > MAX_QUEUED_BODY_BYTES) throw new Error('offline-body-too-large');
	const operationId = providedOperationId ?? createUuid();
	const url = new URL(request.url);
	const collectionLocalMatch = url.pathname.match(/^\/api\/collections\/([^/]+)\/?$/);

	let localId = request.headers.get('X-AdventureLog-Local-Id') ?? undefined;
	if (request.method === 'POST' && /^\/api\/collections\/?$/.test(url.pathname) && body) {
		try {
			const payload = JSON.parse(new TextDecoder().decode(body));
			if (typeof payload.id === 'string') localId = payload.id;
		} catch {
			// The collection endpoint is JSON, but don't invent an id for malformed payloads.
		}
	}
	if (collectionLocalMatch && ['PATCH', 'DELETE'].includes(request.method)) {
		localId = collectionLocalMatch[1];
	}
	if (request.method === 'PATCH' || request.method === 'DELETE') {
		const records =
			(await withStore<MutationRecord[]>(OUTBOX_STORE, 'readonly', (store) => store.getAll())) ??
			[];
		for (const previous of records.filter(
			(record) =>
				record.accountKey === accountKey &&
				record.url === request.url &&
				record.method === request.method &&
				record.nextAttemptAt === Number.MAX_SAFE_INTEGER
		)) {
			await withStore(OUTBOX_STORE, 'readwrite', (store) => store.delete(previous.id));
		}
	}
	await withStore(OUTBOX_STORE, 'readwrite', (store) =>
		store.add({
			operationId,
			localId,
			accountKey,
			url: request.url,
			method: request.method,
			headers: [...request.headers.entries()],
			body,
			createdAt: Date.now(),
			attempts: 0,
			nextAttemptAt: 0
		} satisfies NewMutationRecord)
	);
	await notifyQueue(accountKey);
	return { operationId, localId };
}

function queuedResponse(result: EnqueueResult): Response {
	return Response.json(
		{
			offline: true,
			queued: true,
			operation_id: result.operationId,
			local_id: result.localId,
			discarded_local: result.discardedLocal ?? false,
			detail: 'Saved locally and will synchronize when the server is reachable.'
		},
		{ status: 202, headers: { 'X-AdventureLog-Offline': 'queued' } }
	);
}

async function isProxyUnavailable(response: Response): Promise<boolean> {
	if (response.headers.get(BACKEND_UNAVAILABLE_HEADER) === '1') return true;
	if (response.status !== 502) return false;
	try {
		const body = (await response.clone().json()) as { code?: string };
		return body.code === 'backend_unreachable' || body.code === 'csrf_unavailable';
	} catch {
		return false;
	}
}

async function cachedOfflineResponse(
	request: Request,
	cache: Cache,
	url: URL,
	accountKey: string | null
): Promise<Response | null> {
	const cacheKey = offlineCacheKey(request, url);
	const cached = await cache.match(cacheKey);
	if (cached) return cached;
	if (
		accountKey &&
		(isApiRequest(url) || request.mode === 'navigate' || isOfflineAppPage(request, url))
	) {
		const accountCache = await caches.open(accountCacheName(accountKey));
		return (await accountCache.match(cacheKey)) ?? null;
	}
	return null;
}

function unavailableResponse(detail: string): Response {
	return Response.json({ offline: true, queued: false, detail }, { status: 503 });
}

function queueFailureResponse(error: unknown, fallback: string): Response {
	if (error instanceof Error && error.message === 'offline-body-too-large') {
		return unavailableResponse(
			'This change is too large to save offline. Reconnect and try again.'
		);
	}
	return unavailableResponse(fallback);
}

async function flushOutbox(accountKey: string, clientId = ''): Promise<void> {
	if (clientId && (await accountForClient(clientId)) !== accountKey) return;
	if (flushingAccounts.has(accountKey)) return;
	flushingAccounts.add(accountKey);
	let stoppedOnError = false;
	let started = false;
	try {
		const all =
			(await withStore<MutationRecord[]>(OUTBOX_STORE, 'readonly', (store) => store.getAll())) ??
			[];
		const records = all
			.filter((record) => record.accountKey === accountKey)
			.sort((left, right) => (left.id ?? 0) - (right.id ?? 0));
		if (records.some((record) => record.nextAttemptAt <= Date.now())) {
			started = true;
			await notifyClients({ type: 'offline-sync-start', accountKey });
		}

		for (const record of records) {
			// Writes may depend on a preceding create or plan revision. Never let a later
			// operation overtake a delayed or blocked predecessor.
			if (record.nextAttemptAt > Date.now()) {
				stoppedOnError = true;
				return;
			}
			try {
				const headers = new Headers(record.headers);
				headers.set(ACCOUNT_HEADER, accountKey);
				const response = await fetch(record.url, {
					method: record.method,
					headers,
					body: record.body ?? undefined,
					credentials: 'include'
				});
				if (response.ok || (response.status >= 300 && response.status < 400)) {
					let responseBody: unknown = null;
					const contentType = response.headers.get('content-type') || '';
					if (contentType.includes('application/json')) {
						try {
							responseBody = await response.clone().json();
						} catch {
							responseBody = null;
						}
					}
					const { updatedHeaders, planId, planEtag } = await commitSuccessAndRebase(
						record,
						response,
						accountKey
					);
					for (const later of records) {
						const updated = updatedHeaders.get(later.id);
						if (updated) later.headers = updated;
					}
					await notifyClients({
						type: 'offline-sync-complete',
						accountKey,
						operationId: record.operationId,
						localId: record.localId,
						url: record.url,
						planId,
						planEtag,
						responseBody
					});
					await notifyQueue(accountKey);
					continue;
				}

				if (response.status >= 500) {
					const attempts = record.attempts + 1;
					const nextAttemptAt =
						Date.now() + Math.min(60 * 60 * 1000, 1000 * 2 ** Math.min(attempts, 10));
					await withStore(OUTBOX_STORE, 'readwrite', (store) =>
						store.put({
							...record,
							attempts,
							nextAttemptAt,
							lastError: `Server unavailable (${response.status}).`
						})
					);
					await notifyQueue(accountKey);
					stoppedOnError = true;
					return;
				}

				const detail = `Server rejected the queued request (${response.status}).`;
				await withStore(OUTBOX_STORE, 'readwrite', (store) =>
					store.put({
						...record,
						lastError: detail,
						nextAttemptAt: Number.MAX_SAFE_INTEGER
					})
				);
				await notifyClients({
					type: 'offline-sync-error',
					accountKey,
					operationId: record.operationId,
					localId: record.localId,
					detail
				});
				await notifyQueue(accountKey);
				stoppedOnError = true;
				return;
			} catch {
				const attempts = record.attempts + 1;
				const nextAttemptAt =
					Date.now() + Math.min(60 * 60 * 1000, 1000 * 2 ** Math.min(attempts, 10));
				await withStore(OUTBOX_STORE, 'readwrite', (store) =>
					store.put({
						...record,
						attempts,
						nextAttemptAt,
						lastError: 'Network unavailable.'
					})
				);
				await notifyQueue(accountKey);
				stoppedOnError = true;
				return;
			}
		}
	} finally {
		flushingAccounts.delete(accountKey);
		if (started) await notifyClients({ type: 'offline-sync-finished', accountKey });
		if (!stoppedOnError) {
			const pending =
				(await withStore<MutationRecord[]>(OUTBOX_STORE, 'readonly', (store) => store.getAll())) ??
				[];
			const first = pending
				.filter((record) => record.accountKey === accountKey)
				.sort((left, right) => (left.id ?? 0) - (right.id ?? 0))[0];
			if (first && first.nextAttemptAt <= Date.now() && !first.lastError)
				void flushOutbox(accountKey, clientId);
		}
	}
}

function isOfflineCollectionRead(url: URL): boolean {
	return (
		isApiRequest(url) &&
		(/^\/api\/collections\/?$/.test(url.pathname) ||
			/^\/api\/collections\/[^/]+\/?$/.test(url.pathname))
	);
}

function collectionRoutePath(url: URL): string | null {
	const dataSuffix = '/__data.json';
	const path = url.pathname.endsWith(dataSuffix)
		? url.pathname.slice(0, -dataSuffix.length) || '/'
		: url.pathname;
	return /^\/collections(?:\/[^/]+)?\/?$/.test(path) ? path : null;
}

function isOfflineAppPage(request: Request, url: URL): boolean {
	const isDataRequest = url.pathname.endsWith('/__data.json');
	const routePath = isDataRequest
		? url.pathname.slice(0, -'/__data.json'.length) || '/'
		: url.pathname;
	const isDashboard = routePath === '/dashboard' || routePath === '/dashboard/';
	return (
		(isDashboard || Boolean(collectionRoutePath(url))) &&
		(request.mode === 'navigate' || isDataRequest)
	);
}

function offlineCacheKey(request: Request, url: URL): Request {
	// SvelteKit's invalidation mask changes which data nodes are in a __data.json response.
	// Keep exact URLs as separate cache entries so a partial response cannot satisfy a full load.
	void url;
	return request;
}

async function cacheResponse(
	request: Request,
	response: Response,
	accountKey: string | null
): Promise<void> {
	if (!response.ok) return;
	const url = new URL(request.url);
	const noStore = response.headers.get('cache-control')?.includes('no-store');
	if (noStore && !isOfflineCollectionRead(url) && !isOfflineAppPage(request, url)) return;
	if (isApiRequest(url) && !accountKey) return;
	const cache = await caches.open(accountKey ? accountCacheName(accountKey) : STATIC_CACHE);
	try {
		await cache.put(offlineCacheKey(request, url), response.clone());
	} catch {
		// Storage quota failures must not turn a successful online request into a failure.
	}
}

function withAccountHeader(request: Request, accountKey: string): Request {
	const headers = new Headers(request.headers);
	headers.set(ACCOUNT_HEADER, accountKey);
	return new Request(request, { headers });
}

function planCollectionId(requestUrl: string, headers?: Headers): string | null {
	const declaredPlanId = headers?.get('X-AdventureLog-Plan-Collection');
	if (declaredPlanId) return declaredPlanId;
	const pathname = new URL(requestUrl).pathname;
	const plan = pathname.match(
		/^\/api\/collections\/([^/]+)\/(?:itinerary-items|itinerary|days)(?:\/|$)/
	);
	if (plan) return plan[1];
	const membership = pathname.match(/^\/api\/locations\/[^/]+\/collections\/([^/]+)\/?$/);
	if (membership) return membership[1];
	return pathname.match(/^\/api\/collections\/([^/]+)\/?$/)?.[1] ?? null;
}

function isPlanWrite(requestUrl: string, headers: Headers): boolean {
	if (headers.get('X-AdventureLog-Plan-Write') === '1') return true;
	const pathname = new URL(requestUrl).pathname;
	return (
		/^\/api\/collections\/[^/]+\/?$/.test(pathname) ||
		/^\/api\/collections\/[^/]+\/(?:itinerary-items|itinerary|days)(?:\/|$)/.test(pathname) ||
		/^\/api\/locations\/[^/]+\/collections\/[^/]+\/?$/.test(pathname) ||
		/^\/api\/activities\/[^/]+\/log-visit\/?$/.test(pathname)
	);
}

function sameResourcePath(leftUrl: string, rightUrl: string): boolean {
	return (
		new URL(leftUrl).pathname.replace(/\/+$/, '') === new URL(rightUrl).pathname.replace(/\/+$/, '')
	);
}

function requestTargetsCreatedRecord(create: MutationRecord, later: MutationRecord): boolean {
	if (!create.localId || create.method !== 'POST') return false;
	const createPath = new URL(create.url).pathname.replace(/\/+$/, '');
	const laterPath = new URL(later.url).pathname.replace(/\/+$/, '');
	if (createPath === '/api/collections') {
		return (
			laterPath === `/api/collections/${create.localId}` ||
			laterPath.startsWith(`/api/collections/${create.localId}/`)
		);
	}
	const collectionChild = createPath.match(/^\/api\/collections\/([^/]+)\/(itinerary-items|days)$/);
	if (collectionChild) {
		return laterPath.startsWith(`${createPath}/${create.localId}`);
	}
	const rootModel = createPath.match(
		/^\/api\/(locations|visits|activities|trails|transportations|lodgings|notes|checklists)$/
	);
	return Boolean(rootModel && laterPath === `/api/${rootModel[1]}/${create.localId}`);
}

async function commitSuccessAndRebase(
	record: MutationRecord,
	response: Response,
	accountKey: string
): Promise<{
	updatedHeaders: Map<number, [string, string][]>;
	planId: string | null;
	planEtag: string | null;
}> {
	const rowEtag = response.headers.get('etag');
	const planEtag =
		response.headers.get('X-AdventureLog-Plan-ETag') ??
		(/^\/api\/collections(?:\/[^/]+)?\/?$/.test(new URL(record.url).pathname) ? rowEtag : null);
	const recordHeaders = new Headers(record.headers);
	const appliedIfMatch = recordHeaders.get('If-Match');
	const recordIsPlanWrite = isPlanWrite(record.url, recordHeaders);
	const planId =
		planCollectionId(record.url, recordHeaders) ??
		(/^\/api\/collections\/?$/.test(new URL(record.url).pathname)
			? (record.localId ?? null)
			: null);
	const db = await openDb();
	const updatedHeaders = await new Promise<Map<number, [string, string][]>>((resolve, reject) => {
		const transaction = db.transaction(OUTBOX_STORE, 'readwrite');
		const store = transaction.objectStore(OUTBOX_STORE);
		const request = store.getAll();
		const changedRecords = new Map<number, [string, string][]>();
		request.onerror = () => reject(request.error);
		request.onsuccess = () => {
			store.delete(record.id);
			for (const later of request.result as MutationRecord[]) {
				if ((later.id ?? 0) <= (record.id ?? 0) || later.accountKey !== accountKey) continue;
				const laterHeaders = new Headers(later.headers);
				const originalLaterIfMatch = laterHeaders.get('If-Match');
				let changed = false;

				// Advance a row version only when the queued request was based on the exact
				// version this operation just replaced. Explicit local-create dependencies
				// may receive their first server ETag, but never overwrite a stale tag.
				const dependsOnCreate = requestTargetsCreatedRecord(record, later);
				if (
					rowEtag &&
					!recordIsPlanWrite &&
					['PATCH', 'DELETE'].includes(later.method) &&
					sameResourcePath(record.url, later.url) &&
					!isPlanWrite(later.url, laterHeaders) &&
					((appliedIfMatch !== null && originalLaterIfMatch === appliedIfMatch) ||
						(dependsOnCreate && originalLaterIfMatch === null))
				) {
					laterHeaders.set('If-Match', rowEtag);
					changed = true;
				}

				// A complete-plan write can advance later writes that share its original
				// revision. A separate tab's older revision remains untouched and will
				// correctly surface a 412 instead of being silently accepted.
				if (
					planEtag &&
					recordIsPlanWrite &&
					planId &&
					isPlanWrite(later.url, laterHeaders) &&
					planCollectionId(later.url, laterHeaders) === planId &&
					((appliedIfMatch !== null && originalLaterIfMatch === appliedIfMatch) ||
						(dependsOnCreate && originalLaterIfMatch === null))
				) {
					laterHeaders.set('If-Match', planEtag);
					changed = true;
				}

				if (changed) {
					later.headers = [...laterHeaders.entries()];
					changedRecords.set(later.id, later.headers);
					store.put(later);
				}
			}
		};
		transaction.oncomplete = () => resolve(changedRecords);
		transaction.onabort = () => reject(transaction.error);
		transaction.onerror = () => reject(transaction.error);
	}).finally(() => db.close());
	return { updatedHeaders, planId, planEtag };
}

function authenticatedAccountFrom(response: Response): string | null {
	return response.headers.get(AUTHENTICATED_ACCOUNT_HEADER);
}

async function bindResponseAccount(
	clientId: string,
	response: Response,
	replaceExisting = false
): Promise<void> {
	const actualAccount = authenticatedAccountFrom(response);
	if (!actualAccount || !response.ok || !clientId) return;
	if (!replaceExisting && (await accountForClient(clientId))) return;
	await bindClientAccount(clientId, actualAccount, true);
}

async function respondToGet(request: Request, clientId: string): Promise<Response> {
	const url = new URL(request.url);
	const isAsset = ASSETS.includes(url.pathname);
	const mappedAccountKey = await accountForClient(clientId);
	const activeAccountKey = await activeAccount();
	// Several tabs share one same-origin session cookie. If another tab has switched accounts,
	// do not serve the old tab's private cache while the backend is unreachable.
	const accountKey = mappedAccountKey
		? activeAccountKey === mappedAccountKey
			? mappedAccountKey
			: null
		: isOfflineAppPage(request, url)
			? activeAccountKey
			: null;
	const useAccountCache =
		Boolean(accountKey) &&
		(isApiRequest(url) || request.mode === 'navigate' || isOfflineAppPage(request, url));
	const cacheName = useAccountCache && accountKey ? accountCacheName(accountKey) : STATIC_CACHE;
	const cache = await caches.open(cacheName);

	if (isAsset) return (await cache.match(url.pathname)) ?? fetch(request);

	try {
		// An identified window binds API and warmed PWA-route requests to its account. New
		// navigations have no client id yet; the authenticated response establishes their map.
		const isSvelteDataRequest = url.pathname.endsWith('/__data.json');
		const requestForNetwork =
			mappedAccountKey && (isApiRequest(url) || isSvelteDataRequest)
				? withAccountHeader(request, mappedAccountKey)
				: request;
		const response = await fetch(requestForNetwork);
		await bindResponseAccount(clientId, response, request.mode === 'navigate');
		if (response.status === 409) {
			const responseBody = await response
				.clone()
				.json()
				.catch(() => null);
			if (responseBody?.code === 'account_mismatch')
				await notifyAccountMismatch(clientId, mappedAccountKey);
		}
		if (response.headers.get(SESSION_STATE_HEADER) === 'anonymous')
			await clearClientAccount(clientId);
		if (
			(await isProxyUnavailable(response)) ||
			(response.status >= 500 && isOfflineAppPage(request, url))
		) {
			const cached = await cachedOfflineResponse(request, cache, url, accountKey);
			if (cached) return cached;
			return response;
		}
		const responseAccount = authenticatedAccountFrom(response) ?? mappedAccountKey;
		if (
			canCacheApi(url) ||
			(isOfflineCollectionRead(url) && responseAccount) ||
			(isOfflineAppPage(request, url) && responseAccount)
		) {
			await cacheResponse(request, response, responseAccount);
		}
		if (responseAccount) void flushOutbox(responseAccount, clientId);
		return response;
	} catch {
		const cached = await cachedOfflineResponse(request, cache, url, accountKey);
		if (cached) return cached;
		return unavailableResponse(
			'This page is not available offline yet. Open it once while online first.'
		);
	}
}

self.addEventListener('install', (event) => {
	event.waitUntil(
		caches
			.open(STATIC_CACHE)
			.then((cache) => cache.addAll(ASSETS))
			.then(() => self.skipWaiting())
	);
});

self.addEventListener('activate', (event) => {
	event.waitUntil(
		Promise.all([
			caches.keys().then((keys) =>
				Promise.all(
					keys
						.filter((key) => key.startsWith('adventurelog-') && key !== STATIC_CACHE)
						.filter((key) => !key.startsWith(ACCOUNT_CACHE_PREFIX))
						.map((key) => caches.delete(key))
				)
			),
			self.clients.claim()
		])
	);
});

self.addEventListener('message', (event) => {
	const source = event.source;
	if (!source || !('id' in source)) return;
	const clientId = source.id;
	const data = event.data as {
		type?: string;
		accountKey?: string | null;
		localId?: string;
		operationId?: string;
	} | null;
	if (!data?.type) return;
	event.waitUntil(
		(async () => {
			if (data.type === 'SET_ACCOUNT' && data.accountKey) {
				if (!clientId) return;
				// A page may have signed in before the worker controlled its navigation.
				// Only activate a new account after the server confirms the session.
				if ((await activeAccount()) !== data.accountKey) {
					try {
						const response = await fetch('/api/account/', {
							credentials: 'include',
							cache: 'no-store',
							headers: { [ACCOUNT_HEADER]: data.accountKey }
						});
						if (!response.ok || authenticatedAccountFrom(response) !== data.accountKey) return;
					} catch {
						return;
					}
				}
				await bindClientAccount(clientId, data.accountKey, true);
				await notifyQueue(data.accountKey);
				await flushOutbox(data.accountKey, clientId);
			} else if (data.type === 'CLEAR_ACCOUNT') {
				if (data.accountKey && (await accountForClient(clientId)) !== data.accountKey) return;
				clientAccounts.delete(clientId);
				if (clientId) {
					await withStore(META_STORE, 'readwrite', (store) =>
						store.delete(clientAccountStorageKey(clientId))
					);
				}
				if ((await activeAccount()) === data.accountKey) {
					await withStore(META_STORE, 'readwrite', (store) => store.delete(ACTIVE_ACCOUNT_KEY));
				}
				if (data.accountKey && !(await hasLiveClientForAccount(data.accountKey, clientId))) {
					await caches.delete(accountCacheName(data.accountKey));
				}
			} else if (data.type === 'FLUSH_OUTBOX') {
				if (data.accountKey) await flushOutbox(data.accountKey, clientId);
			} else if (data.type === 'DISCARD_COLLECTION' && data.accountKey && data.localId) {
				if ((await accountForClient(clientId)) !== data.accountKey) return;
				const records =
					(await withStore<MutationRecord[]>(OUTBOX_STORE, 'readonly', (store) =>
						store.getAll()
					)) ?? [];
				for (const record of records) {
					const path = new URL(record.url).pathname;
					if (
						record.accountKey === data.accountKey &&
						(record.localId === data.localId ||
							path === `/api/collections/${data.localId}` ||
							path === `/api/collections/${data.localId}/`)
					) {
						await withStore(OUTBOX_STORE, 'readwrite', (store) => store.delete(record.id));
					}
				}
				await notifyQueue(data.accountKey);
			} else if (data.type === 'RETRY_OUTBOX' && data.accountKey) {
				if (clientId && (await accountForClient(clientId)) !== data.accountKey) return;
				const records =
					(await withStore<MutationRecord[]>(OUTBOX_STORE, 'readonly', (store) =>
						store.getAll()
					)) ?? [];
				for (const record of records.filter((item) => item.accountKey === data.accountKey)) {
					await withStore(OUTBOX_STORE, 'readwrite', (store) =>
						store.put({ ...record, attempts: 0, nextAttemptAt: 0, lastError: undefined })
					);
				}
				await flushOutbox(data.accountKey, clientId);
			} else if (data.type === 'DISCARD_FAILED' && data.accountKey && data.operationId) {
				if ((await accountForClient(clientId)) !== data.accountKey) return;
				const records =
					(await withStore<MutationRecord[]>(OUTBOX_STORE, 'readonly', (store) =>
						store.getAll()
					)) ?? [];
				const record = records.find(
					(item) =>
						item.accountKey === data.accountKey &&
						item.operationId === data.operationId &&
						Boolean(item.lastError) &&
						item.nextAttemptAt === Number.MAX_SAFE_INTEGER
				);
				if (record) {
					await withStore(OUTBOX_STORE, 'readwrite', (store) => store.delete(record.id));
					const overlays =
						(await withStore<any[]>(PENDING_COLLECTIONS_STORE, 'readonly', (store) =>
							store.getAll()
						)) ?? [];
					for (const overlay of overlays) {
						if (overlay.accountKey === data.accountKey && overlay.operationId === data.operationId)
							await withStore(PENDING_COLLECTIONS_STORE, 'readwrite', (store) =>
								store.delete(overlay.key)
							);
					}
					await notifyClients({
						type: 'offline-sync-discarded',
						accountKey: data.accountKey,
						operationId: data.operationId,
						localId: record.localId,
						url: record.url,
						detail: 'The failed offline change was discarded.'
					});
					await notifyQueue(data.accountKey);
					await flushOutbox(data.accountKey, clientId);
				}
			}
		})()
	);
});

self.addEventListener('fetch', (event) => {
	const request = event.request;
	const url = new URL(request.url);
	if (!isSameOrigin(url)) return;
	const clientId = event.clientId || event.resultingClientId;

	if (request.method === 'GET') {
		event.respondWith(respondToGet(request, clientId));
		return;
	}

	const canQueue =
		canQueueMutation(url, request.method, request) &&
		request.headers.has('X-AdventureLog-Offline-Operation');
	if (!canQueue) {
		// Bind even online-only same-origin writes to the page account. This prevents an old
		// tab's direct form action from silently using another tab's newly changed cookie.
		event.respondWith(
			(async () => {
				const mappedAccountKey = await accountForClient(clientId);
				const declaredAccountKey = request.headers.get(ACCOUNT_HEADER);
				if (mappedAccountKey && declaredAccountKey && mappedAccountKey !== declaredAccountKey) {
					return Response.json(
						{
							code: 'account_mismatch',
							detail: 'This tab belongs to a different signed-in account.'
						},
						{ status: 409 }
					);
				}
				const accountKey = mappedAccountKey ?? declaredAccountKey;
				if (!accountKey) return fetch(request);
				const response = await fetch(withAccountHeader(request, accountKey));
				await bindResponseAccount(clientId, response);
				if (response.headers.get(SESSION_STATE_HEADER) === 'anonymous')
					await clearClientAccount(clientId);
				if (response.status === 409) {
					const responseBody = await response
						.clone()
						.json()
						.catch(() => null);
					if (responseBody?.code === 'account_mismatch')
						await notifyAccountMismatch(clientId, accountKey);
				}
				return response;
			})()
		);
		return;
	}

	event.respondWith(
		(async () => {
			const operationId = request.headers.get('X-AdventureLog-Offline-Operation') ?? createUuid();
			const headers = new Headers(request.headers);
			headers.set('X-AdventureLog-Offline-Operation', operationId);
			let requestWithOperation = new Request(request.clone(), { headers });
			let localId = request.headers.get('X-AdventureLog-Local-Id') ?? undefined;
			if (
				request.method === 'POST' &&
				isClientIdCreate(url) &&
				(request.headers.get('content-type') ?? '').includes('application/json')
			) {
				try {
					const payload = (await request.clone().json()) as Record<string, unknown>;
					if (typeof payload.id !== 'string' || !payload.id) payload.id = createUuid();
					localId = String(payload.id);
					headers.set('X-AdventureLog-Local-Id', localId);
					const body = new TextEncoder().encode(JSON.stringify(payload)).buffer;
					headers.set('Content-Type', 'application/json');
					requestWithOperation = new Request(request.url, {
						method: request.method,
						headers,
						body
					});
				} catch {
					// Invalid JSON remains a normal server validation response.
				}
			}

			const mappedAccountKey = await accountForClient(clientId);
			const declaredAccountKey = request.headers.get(ACCOUNT_HEADER);
			if (mappedAccountKey && declaredAccountKey && mappedAccountKey !== declaredAccountKey) {
				return Response.json(
					{
						code: 'account_mismatch',
						detail: 'This tab belongs to a different signed-in account.'
					},
					{ status: 409 }
				);
			}
			const accountKey = mappedAccountKey ?? declaredAccountKey;
			if (accountKey && !mappedAccountKey) await bindClientAccount(clientId, accountKey);
			if (accountKey) headers.set(ACCOUNT_HEADER, accountKey);
			if (accountKey) requestWithOperation = new Request(requestWithOperation, { headers });
			if (accountKey && ['PATCH', 'DELETE'].includes(request.method)) {
				const collectionMatch = url.pathname.match(/^\/api\/collections\/([^/]+)\/?$/);
				if (collectionMatch) {
					const records =
						(await withStore<MutationRecord[]>(OUTBOX_STORE, 'readonly', (store) =>
							store.getAll()
						)) ?? [];
					const hasPendingCreate = records.some(
						(record) =>
							record.accountKey === accountKey &&
							record.method === 'POST' &&
							record.localId === collectionMatch[1]
					);
					if (hasPendingCreate) {
						try {
							const queued = await enqueueMutation(requestWithOperation, accountKey, operationId);
							void flushOutbox(accountKey, clientId);
							return queuedResponse(queued);
						} catch (error) {
							return queueFailureResponse(
								error,
								'Offline storage failed. This change was not saved.'
							);
						}
					}
				}
			}
			try {
				const response = await fetch(requestWithOperation.clone());
				await bindResponseAccount(clientId, response);
				if (response.headers.get(SESSION_STATE_HEADER) === 'anonymous')
					await clearClientAccount(clientId);
				if (response.status === 409) {
					const responseBody = await response
						.clone()
						.json()
						.catch(() => null);
					if (responseBody?.code === 'account_mismatch') {
						await notifyClient(clientId, {
							type: 'offline-account-mismatch',
							accountKey,
							detail: 'This tab belongs to a different signed-in account. Reload it to continue.'
						});
					}
				}
				// A real HTTP response, including validation/5xx responses, belongs to
				// the caller. Queue only when the network itself failed.
				if (!(await isProxyUnavailable(response))) return response;
			} catch {
				// Queue below when the network fails.
			}

			if (!accountKey)
				return unavailableResponse('Sign in while online before making offline changes.');
			try {
				return queuedResponse(await enqueueMutation(requestWithOperation, accountKey, operationId));
			} catch (error) {
				return queueFailureResponse(
					error,
					'Offline storage is unavailable. This change was not saved; reconnect and try again.'
				);
			}
		})()
	);
});
