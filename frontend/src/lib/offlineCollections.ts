import { browser } from '$app/env';

const DB_NAME = 'adventurelog-offline';
const DB_VERSION = 2;
const STORE = 'pendingCollections';

export type PendingCollection = {
	key: string;
	accountKey: string;
	localId: string;
	operationId: string;
	collection: Record<string, any>;
	/** The root collection outbox predates the generic entity overlay. */
	entityType?: 'collection';
	mutation?: 'create' | 'update' | 'delete';
	deleted?: boolean;
	error?: string;
	createdAt: number;
};

/**
 * A local representation of any JSON mutation that was accepted by the service worker.
 *
 * It deliberately lives in the existing `pendingCollections` object store.  The service worker
 * owns the database migration, so adding another object store here would create a version race.
 * The `entityType` discriminator keeps these records out of the collection-list overlay.
 */
export type PendingOfflineEntity = {
	key: string;
	accountKey: string;
	localId: string;
	operationId: string;
	collectionId?: string;
	entityType: string;
	mutation: 'create' | 'update' | 'delete' | 'action';
	entity: Record<string, any>;
	deleted?: boolean;
	error?: string;
	createdAt: number;
};

function openDb(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(DB_NAME, DB_VERSION);
		request.onupgradeneeded = () => {
			if (!request.result.objectStoreNames.contains('mutations')) {
				request.result.createObjectStore('mutations', { keyPath: 'id', autoIncrement: true });
			}
			if (!request.result.objectStoreNames.contains('meta'))
				request.result.createObjectStore('meta');
			if (!request.result.objectStoreNames.contains(STORE)) {
				request.result.createObjectStore(STORE, { keyPath: 'key' });
			}
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

async function withStore<T>(
	mode: IDBTransactionMode,
	operation: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
	const db = await openDb();
	return new Promise((resolve, reject) => {
		let result: T;
		let settled = false;
		const fail = (error: unknown) => {
			if (settled) return;
			settled = true;
			db.close();
			reject(error);
		};
		let transaction: IDBTransaction;
		try {
			transaction = db.transaction(STORE, mode);
			const request = operation(transaction.objectStore(STORE));
			request.onsuccess = () => {
				result = request.result;
			};
			request.onerror = () => fail(request.error);
			transaction.onabort = () => fail(transaction.error);
			transaction.onerror = () => fail(transaction.error);
			transaction.oncomplete = () => {
				if (settled) return;
				settled = true;
				db.close();
				resolve(result);
			};
		} catch (error) {
			fail(error);
		}
	});
}

function key(accountKey: string, localId: string): string {
	return `${accountKey}:${localId}`;
}

function jsonSnapshot<T>(value: T): T {
	const serialized = JSON.stringify(value);
	if (serialized === undefined) throw new TypeError('Offline records must be JSON serializable.');
	return JSON.parse(serialized) as T;
}

export async function savePendingCollection(
	accountKey: string,
	operationId: string,
	collection: Record<string, any>,
	deleted = false,
	mutation: PendingCollection['mutation'] = deleted ? 'delete' : 'update'
): Promise<void> {
	if (!browser) return;
	const localId = String(collection.id);
	const snapshot = jsonSnapshot(collection);
	await withStore('readwrite', (store) =>
		store.put({
			key: key(accountKey, localId),
			accountKey,
			localId,
			operationId,
			collection: snapshot,
			entityType: 'collection',
			mutation,
			deleted,
			createdAt: Date.now()
		} satisfies PendingCollection)
	);
}

export async function listPendingCollections(accountKey: string): Promise<PendingCollection[]> {
	if (!browser) return [];
	const records =
		(await withStore<PendingCollection[]>('readonly', (store) => store.getAll())) ?? [];
	return records.filter(
		(record) =>
			record.accountKey === accountKey && (!record.entityType || record.entityType === 'collection')
	);
}

export async function removePendingCollection(accountKey: string, localId: string): Promise<void> {
	if (!browser) return;
	await withStore('readwrite', (store) => store.delete(key(accountKey, localId)));
}

function entityKey(
	accountKey: string,
	entityType: string,
	collectionId: string | undefined,
	localId: string
) {
	return `entity:${accountKey}:${collectionId ?? '-'}:${entityType}:${localId}`;
}

export async function savePendingOfflineEntity(
	accountKey: string,
	operationId: string,
	entityType: string,
	entity: Record<string, any>,
	options: {
		collectionId?: string | null;
		localId?: string | null;
		mutation?: PendingOfflineEntity['mutation'];
		deleted?: boolean;
	} = {}
): Promise<PendingOfflineEntity> {
	const localId = String(options.localId ?? entity.id ?? operationId);
	const collectionId = options.collectionId ? String(options.collectionId) : undefined;
	const snapshot = jsonSnapshot(entity);
	const record: PendingOfflineEntity = {
		key: entityKey(accountKey, entityType, collectionId, localId),
		accountKey,
		localId,
		operationId,
		collectionId,
		entityType,
		mutation: options.mutation ?? 'update',
		entity: snapshot,
		deleted: options.deleted ?? false,
		createdAt: Date.now()
	};
	if (!browser) return record;
	await withStore('readwrite', (store) => store.put(record));
	return record;
}

export async function listPendingOfflineEntities(
	accountKey: string,
	collectionId?: string | null
): Promise<PendingOfflineEntity[]> {
	if (!browser) return [];
	const records = (await withStore<any[]>('readonly', (store) => store.getAll())) ?? [];
	return records.filter(
		(record): record is PendingOfflineEntity =>
			record.accountKey === accountKey &&
			typeof record.entityType === 'string' &&
			record.entityType !== 'collection' &&
			(collectionId == null || String(record.collectionId) === String(collectionId))
	);
}

export async function removePendingOfflineEntity(record: PendingOfflineEntity): Promise<void> {
	if (!browser) return;
	await withStore('readwrite', (store) => store.delete(record.key));
}

export function etagForUpdatedAt(updatedAt?: string | null): string | null {
	if (!updatedAt) return null;
	const match = updatedAt.match(/^(.*?)(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/);
	if (!match) return null;
	const [, dateAndTime, rawFraction = '', zone] = match;
	const fraction = rawFraction.padEnd(6, '0').slice(0, 6);
	const milliseconds = Date.parse(`${dateAndTime}.${fraction.slice(0, 3)}${zone}`);
	if (!Number.isFinite(milliseconds)) return null;
	const millisecondPart = Number(fraction.slice(0, 3));
	const epochMicros = BigInt(milliseconds - millisecondPart) * 1000n + BigInt(fraction);
	return `"${epochMicros}"`;
}

export async function discardPendingCollection(accountKey: string, localId: string): Promise<void> {
	if (!browser) return;
	await removePendingCollection(accountKey, localId);
	const message = { type: 'DISCARD_COLLECTION', accountKey, localId };
	if (navigator.serviceWorker?.controller) navigator.serviceWorker.controller.postMessage(message);
	else {
		const registration = await navigator.serviceWorker?.ready;
		registration?.active?.postMessage(message);
	}
	window.dispatchEvent(
		new CustomEvent('adventurelog:offline-collection-sync', {
			detail: { type: 'offline-sync-discarded', accountKey, localId }
		})
	);
}

async function findByOperation(
	accountKey: string,
	operationId: string
): Promise<Array<PendingCollection | PendingOfflineEntity>> {
	const records = await listPendingCollections(accountKey);
	const entities = await listPendingOfflineEntities(accountKey);
	return [...records, ...entities].filter((record) => record.operationId === operationId);
}

export async function handleOfflineCollectionMessage(message: {
	type?: string;
	accountKey?: string;
	operationId?: string;
	localId?: string;
	detail?: string;
}) {
	if (!browser || !message.accountKey || !message.operationId) return;
	const records = await findByOperation(message.accountKey, message.operationId);

	if (records.length && message.type === 'offline-sync-error') {
		for (const record of records) {
			await withStore('readwrite', (store) =>
				store.put({ ...record, error: message.detail ?? 'Synchronization failed.' })
			);
		}
	} else if (
		records.length &&
		(message.type === 'offline-sync-complete' || message.type === 'offline-sync-discarded')
	) {
		await withStore('readwrite', (store) => {
			const [first, ...rest] = records;
			for (const record of rest) store.delete(record.key);
			return store.delete(first.key);
		});
	}
	window.dispatchEvent(
		new CustomEvent('adventurelog:offline-collection-sync', { detail: message })
	);
}

/** Merge pending local creates, edits and deletes over the server list. */
export function mergePendingCollections<T extends Record<string, any>>(
	serverCollections: T[],
	pending: PendingCollection[]
): T[] {
	const merged = new Map(
		serverCollections.map((collection) => [String(collection.id), collection])
	);
	for (const record of pending) {
		if (record.deleted && !record.error) merged.delete(record.localId);
		else
			merged.set(record.localId, {
				...record.collection,
				offline_pending: true,
				...(record.error ? { offline_sync_error: record.error } : {})
			} as unknown as T);
	}
	return [...merged.values()];
}
