import { browser } from '$app/env';
import { createUuid } from '#lib/uuid.js';
import {
	savePendingOfflineEntity,
	etagForUpdatedAt,
	type PendingOfflineEntity
} from '#lib/offlineCollections.js';

export type OfflineMutationOptions = {
	/** UUID of the signed-in account used to scope the local overlay. */
	accountKey?: string | null;
	collectionId?: string | null;
	entityType?: string;
	mutation?: PendingOfflineEntity['mutation'];
	localId?: string | null;
	/** Set false for action endpoints where an `id` is not a model field. */
	clientId?: boolean;
	/** The object to show immediately while the request is in the outbox. */
	pendingData?: Record<string, any>;
	deleted?: boolean;
	ifMatch?: string | null;
	/** Marks If-Match as a complete-plan revision rather than a row ETag. */
	planWrite?: boolean;
	operationId?: string;
};

export type OfflineMutationResult<T = any> = {
	response: Response;
	data: T | null;
	queued: boolean;
	operationId: string;
	localId: string | null;
	body: unknown;
};

export function isQueuedResponse(data: unknown, response?: Pick<Response, 'status'>): boolean {
	return (
		response?.status === 202 ||
		Boolean(data && typeof data === 'object' && (data as Record<string, unknown>).queued === true)
	);
}

/**
 * Send a JSON mutation with the protocol understood by the service worker.
 *
 * A queued 202 is intentionally not treated as a failed HTTP request.  Callers can use `queued`
 * and the supplied `body`/`localId` to update their local state immediately, while the same
 * operation id makes the eventual retry idempotent.
 */
export async function offlineJsonRequest<T = any>(
	url: string,
	method: 'POST' | 'PATCH' | 'PUT' | 'DELETE',
	body?: unknown,
	options: OfflineMutationOptions = {}
): Promise<OfflineMutationResult<T>> {
	const operationId = options.operationId ?? createUuid();
	const canAttachId =
		method === 'POST' &&
		options.clientId !== false &&
		body &&
		typeof body === 'object' &&
		!Array.isArray(body);
	const localId =
		options.localId ??
		(canAttachId ? String((body as Record<string, unknown>).id ?? createUuid()) : null);
	const requestBody =
		canAttachId && localId && !(body as Record<string, unknown>).id
			? { ...(body as Record<string, unknown>), id: localId }
			: body;
	const headers = new Headers();
	if (requestBody !== undefined) headers.set('Content-Type', 'application/json');
	headers.set('X-AdventureLog-Offline-Operation', operationId);
	if (options.accountKey) headers.set('X-AdventureLog-Account-Key', String(options.accountKey));
	if (options.collectionId)
		headers.set('X-AdventureLog-Plan-Collection', String(options.collectionId));
	if (options.planWrite) headers.set('X-AdventureLog-Plan-Write', '1');
	if (localId) headers.set('X-AdventureLog-Local-Id', localId);
	const ifMatch = options.ifMatch ?? etagForUpdatedAt(options.pendingData?.updated_at);
	if (ifMatch) headers.set('If-Match', ifMatch);

	const response = await fetch(url, {
		method,
		headers,
		body: requestBody === undefined ? undefined : JSON.stringify(requestBody)
	});
	let data: T | null = null;
	if (response.status !== 204) data = (await response.json().catch(() => null)) as T | null;
	const queued = isQueuedResponse(data, response);
	if (queued && options.accountKey && options.entityType) {
		const pendingData =
			options.pendingData ??
			(requestBody && typeof requestBody === 'object' && !Array.isArray(requestBody)
				? (requestBody as Record<string, any>)
				: {});
		await savePendingOfflineEntity(
			options.accountKey,
			operationId,
			options.entityType,
			pendingData,
			{
				collectionId: options.collectionId,
				localId,
				mutation:
					options.mutation ??
					(method === 'POST' ? 'create' : method === 'DELETE' ? 'delete' : 'update'),
				deleted: options.deleted ?? method === 'DELETE'
			}
		);
	}
	return { response, data, queued, operationId, localId, body: requestBody };
}

/** Multipart counterpart used for small activity/track files. The worker stores the request body,
 * while the local overlay stores only the text metadata (never a duplicate Blob). */
export async function offlineMultipartRequest<T = any>(
	url: string,
	method: 'POST' | 'PATCH',
	form: FormData,
	options: OfflineMutationOptions = {}
): Promise<OfflineMutationResult<T>> {
	const operationId = options.operationId ?? createUuid();
	const existingId = form.get('id');
	const localId =
		options.localId ?? (existingId ? String(existingId) : method === 'POST' ? createUuid() : null);
	if (method === 'POST' && localId && !existingId) form.append('id', localId);
	const headers = new Headers({
		'X-AdventureLog-Offline-Operation': operationId,
		...(options.collectionId
			? { 'X-AdventureLog-Plan-Collection': String(options.collectionId) }
			: {}),
		...(options.planWrite ? { 'X-AdventureLog-Plan-Write': '1' } : {}),
		...(options.accountKey ? { 'X-AdventureLog-Account-Key': String(options.accountKey) } : {})
	});
	if (localId) headers.set('X-AdventureLog-Local-Id', localId);
	const ifMatch = options.ifMatch ?? etagForUpdatedAt(options.pendingData?.updated_at);
	if (ifMatch) headers.set('If-Match', ifMatch);
	const response = await fetch(url, { method, headers, body: form });
	let data: T | null = null;
	if (response.status !== 204) data = (await response.json().catch(() => null)) as T | null;
	const queued = isQueuedResponse(data, response);
	if (queued && options.accountKey && options.entityType) {
		const textFields: Record<string, string> = {};
		for (const [key, value] of form.entries()) {
			if (typeof value === 'string') textFields[key] = value;
		}
		await savePendingOfflineEntity(
			options.accountKey,
			operationId,
			options.entityType,
			options.pendingData ?? textFields,
			{
				collectionId: options.collectionId,
				localId,
				mutation: options.mutation ?? (method === 'POST' ? 'create' : 'update'),
				deleted: options.deleted ?? false
			}
		);
	}
	return { response, data, queued, operationId, localId, body: form };
}

export function localIdFromMutation(result: OfflineMutationResult, fallback?: string): string {
	return result.localId ?? fallback ?? result.operationId;
}

/** Dispatch a small event for components that want to refresh their local overlay immediately. */
export function announceOfflineMutation(
	result: OfflineMutationResult,
	detail: Record<string, unknown> = {}
) {
	if (!browser || !result.queued) return;
	window.dispatchEvent(
		new CustomEvent('adventurelog:offline-mutation-queued', {
			detail: {
				type: 'offline-mutation-queued',
				operationId: result.operationId,
				localId: result.localId,
				...detail
			}
		})
	);
}
