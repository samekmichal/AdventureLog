import { offlineJsonRequest, type OfflineMutationOptions } from '#lib/offlineMutations.js';
import { capturePlanEtag } from '#lib/collections/plan.js';

export type CollectionMembership = {
	id: string;
	name: string;
	start_date: string | null;
	end_date: string | null;
	is_shared: boolean;
	owner_name: string;
	role: string | null;
	is_linked: boolean;
	can_link: boolean;
	can_unlink: boolean;
	placements: { day_index: number | null; is_global: boolean }[];
};

export type CollectionMembershipMutation = {
	ok: boolean;
	queued: boolean;
	removedPlacements: number;
	operationId: string;
	localId: string | null;
	etag: string | null;
};

export async function fetchMembership(
	locationId: string,
	query = ''
): Promise<CollectionMembership[]> {
	const params = query ? `?q=${encodeURIComponent(query)}` : '';
	const res = await fetch(`/api/locations/${locationId}/collections/${params}`);
	if (!res.ok) throw new Error('membership fetch failed');
	return res.json();
}

export async function linkLocationToCollection(
	locationId: string,
	collectionId: string,
	options: OfflineMutationOptions = {}
): Promise<CollectionMembershipMutation> {
	const result = await offlineJsonRequest(
		`/api/locations/${locationId}/collections/${collectionId}/`,
		'POST',
		undefined,
		{
			...options,
			collectionId: options.collectionId ?? collectionId,
			entityType: options.entityType ?? 'location-membership',
			mutation: options.mutation ?? 'action',
			clientId: false,
			localId: options.localId ?? `${locationId}:${collectionId}`,
			pendingData: options.pendingData ?? {
				location_id: locationId,
				collection_id: collectionId,
				linked: true
			}
		}
	);
	return {
		ok: result.response.ok,
		queued: result.queued,
		removedPlacements: 0,
		operationId: result.operationId,
		localId: result.localId,
		etag: capturePlanEtag(
			`/api/locations/${locationId}/collections/${collectionId}/`,
			result.response
		)
	};
}

/** Unlink a location and report whether the mutation was accepted or queued. */
export async function unlinkLocationFromCollection(
	locationId: string,
	collectionId: string,
	options: OfflineMutationOptions = {}
): Promise<CollectionMembershipMutation> {
	const result = await offlineJsonRequest<Record<string, any>>(
		`/api/locations/${locationId}/collections/${collectionId}/`,
		'DELETE',
		undefined,
		{
			...options,
			collectionId: options.collectionId ?? collectionId,
			entityType: options.entityType ?? 'location-membership',
			mutation: options.mutation ?? 'delete',
			clientId: false,
			localId: options.localId ?? `${locationId}:${collectionId}`,
			pendingData: options.pendingData ?? {
				location_id: locationId,
				collection_id: collectionId,
				linked: false
			},
			deleted: options.deleted ?? true
		}
	);
	return {
		ok: result.response.ok,
		queued: result.queued,
		removedPlacements: Number(result.data?.removed_placements ?? 0),
		operationId: result.operationId,
		localId: result.localId,
		etag: capturePlanEtag(
			`/api/locations/${locationId}/collections/${collectionId}/`,
			result.response
		)
	};
}

/** "Day 2, Day 4" style summary of where a place sits on a plan. */
export function placementDays(
	placements: CollectionMembership['placements'],
	dayLabel: (n: number) => string,
	tripWide: string,
	ideas: string
): string {
	return placements
		.map((p) => (p.is_global ? tripWide : p.day_index != null ? dayLabel(p.day_index) : ideas))
		.join(', ');
}
