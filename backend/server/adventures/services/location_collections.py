"""
Link and unlink a place from a collection.

A place can sit in many collections. These helpers change one membership at a
time, so callers never rewrite the whole list and drop links they can't see.
"""
from django.contrib.contenttypes.models import ContentType
from django.db import transaction

from adventures.models import Collection, CollectionItineraryItem, Location


def _placements_qs(location, collection):
    ct = ContentType.objects.get_for_model(Location)
    return CollectionItineraryItem.objects.filter(
        collection=collection, content_type=ct, object_id=location.pk
    )


def placements_for(location, collection):
    """Plan placements of this place in this collection: [{day_index, is_global}]."""
    rows = _placements_qs(location, collection).select_related('day')
    return [
        {'day_index': row.day.index if row.day_id else None, 'is_global': row.is_global}
        for row in rows
    ]


def link_location(location, collection):
    """Add the membership. Idempotent."""
    with transaction.atomic():
        collection = Collection.objects.select_for_update().get(pk=collection.pk)
        already_linked = location.collections.filter(pk=collection.pk).exists()
        location.collections.add(collection)
        if not already_linked:
            collection.save(update_fields=['updated_at'])


def unlink_location(location, collection):
    """
    Remove the membership and every plan placement of the place in that
    collection, together. Returns how many placements were removed.
    """
    with transaction.atomic():
        # Membership and placements are part of the collection's plan. Lock
        # and advance its revision before removing either, so an old
        # collection ETag cannot subsequently delete a newly changed plan.
        collection = Collection.objects.select_for_update().get(pk=collection.pk)
        placements = _placements_qs(location, collection)
        removed = placements.count()
        was_linked = location.collections.filter(pk=collection.pk).exists()
        placements.delete()
        location.collections.remove(collection)
        if removed or was_linked:
            collection.save(update_fields=['updated_at'])
    return removed
