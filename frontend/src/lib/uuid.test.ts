import { afterEach, describe, expect, it, vi } from 'vitest';
import { createUuid } from './uuid.js';

afterEach(() => vi.unstubAllGlobals());

describe('createUuid', () => {
	it('uses the platform UUID generator when available', () => {
		vi.stubGlobal('crypto', { randomUUID: () => 'platform-uuid' });
		expect(createUuid()).toBe('platform-uuid');
	});

	it('generates a valid version 4 UUID without randomUUID', () => {
		vi.stubGlobal('crypto', { getRandomValues: (bytes: Uint8Array) => bytes.fill(255) });
		expect(createUuid()).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
	});

	it('keeps the UUID format when Web Crypto is unavailable', () => {
		vi.stubGlobal('crypto', undefined);
		expect(createUuid()).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
		);
	});
});
