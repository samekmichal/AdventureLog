import { describe, expect, it } from 'vitest';

import {
	etagForUpdatedAt,
	mergePendingCollections,
	type PendingCollection
} from './offlineCollections.js';

const pending = (
	localId: string,
	collection: Record<string, unknown>,
	options: Partial<PendingCollection> = {}
): PendingCollection => ({
	key: `account:${localId}`,
	accountKey: 'account',
	localId,
	operationId: `operation-${localId}`,
	collection,
	createdAt: 1,
	...options
});

describe('mergePendingCollections', () => {
	it('overlays an offline edit and appends an offline create', () => {
		const result = mergePendingCollections(
			[{ id: 1, name: 'old' }],
			[
				pending('1', { id: 1, name: 'edited' }),
				pending('offline-operation-2', { id: 'offline-operation-2', name: 'new' })
			]
		);

		expect(result).toEqual([
			{ id: 1, name: 'edited', offline_pending: true },
			{ id: 'offline-operation-2', name: 'new', offline_pending: true }
		]);
	});

	it('removes an offline tombstone from the server list', () => {
		expect(
			mergePendingCollections(
				[
					{ id: 1, name: 'removed' },
					{ id: 2, name: 'kept' }
				],
				[pending('1', { id: 1 }, { deleted: true })]
			)
		).toEqual([{ id: 2, name: 'kept' }]);
	});

	it('shows a rejected deletion until the user resolves its sync error', () => {
		const result = mergePendingCollections(
			[{ id: 1, name: 'keep visible' }],
			[
				pending(
					'1',
					{ id: 1, name: 'keep visible' },
					{
						deleted: true,
						error: 'Server rejected the queued request (403).'
					}
				)
			]
		);

		expect(result).toEqual([
			{
				id: 1,
				name: 'keep visible',
				offline_pending: true,
				offline_sync_error: 'Server rejected the queued request (403).'
			}
		]);
	});
});

describe('etagForUpdatedAt', () => {
	it('preserves Django microsecond precision', () => {
		expect(etagForUpdatedAt('1970-01-01T00:00:01.123456Z')).toBe('"1123456"');
	});

	it('handles timezone offsets and timestamps without fractional seconds', () => {
		expect(etagForUpdatedAt('1970-01-01T01:00:00.000001+01:00')).toBe('"1"');
		expect(etagForUpdatedAt('1970-01-01T00:00:01Z')).toBe('"1000000"');
	});
});
