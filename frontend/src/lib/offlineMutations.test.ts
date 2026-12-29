import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	isQueuedResponse,
	offlineJsonRequest,
	offlineMultipartRequest
} from './offlineMutations.js';

afterEach(() => vi.restoreAllMocks());

describe('offline mutation protocol', () => {
	it('recognizes the service-worker 202 envelope', () => {
		expect(isQueuedResponse({ queued: true }, { status: 202 })).toBe(true);
		expect(isQueuedResponse({ queued: false }, { status: 200 })).toBe(false);
	});

	it('adds a stable client id and operation header to JSON creates', async () => {
		const fetchMock = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ offline: true, queued: true, operation_id: 'op-1' }), {
				status: 202,
				headers: { 'Content-Type': 'application/json' }
			})
		);
		vi.stubGlobal('fetch', fetchMock);

		const result = await offlineJsonRequest(
			'/api/notes/',
			'POST',
			{ name: 'Roadbook' },
			{
				accountKey: 'user-1',
				collectionId: 'trip-1',
				entityType: 'note',
				operationId: 'op-1'
			}
		);

		expect(result.queued).toBe(true);
		expect(result.localId).toMatch(/^[0-9a-f-]{36}$/);
		const request = fetchMock.mock.calls[0][1] as RequestInit;
		expect((request.headers as Headers).get('X-AdventureLog-Offline-Operation')).toBe('op-1');
		expect((request.headers as Headers).get('X-AdventureLog-Account-Key')).toBe('user-1');
		expect((request.headers as Headers).get('X-AdventureLog-Local-Id')).toBe(result.localId);
		const body = JSON.parse(String(request.body));
		expect(body).toMatchObject({ name: 'Roadbook', id: result.localId });
	});

	it('keeps multipart files and adds the local-id header', async () => {
		const fetchMock = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ queued: true }), {
				status: 202,
				headers: { 'Content-Type': 'application/json' }
			})
		);
		vi.stubGlobal('fetch', fetchMock);
		const form = new FormData();
		form.append('name', 'Offline hike');
		form.append('gpx_file', new File(['<gpx />'], 'track.gpx', { type: 'application/gpx+xml' }));

		const result = await offlineMultipartRequest('/api/activities/', 'POST', form, {
			accountKey: 'user-1',
			collectionId: 'trip-1',
			entityType: 'activity',
			operationId: 'op-2'
		});

		expect(result.queued).toBe(true);
		expect(form.get('id')).toBe(result.localId);
		const request = fetchMock.mock.calls[0][1] as RequestInit;
		expect((request.headers as Headers).get('X-AdventureLog-Offline-Operation')).toBe('op-2');
		expect((request.headers as Headers).get('X-AdventureLog-Account-Key')).toBe('user-1');
		expect((request.headers as Headers).get('X-AdventureLog-Local-Id')).toBe(result.localId);
		expect(request.body).toBe(form);
	});
});
