"""
The day plan of a trip, under ``/api/collections/{collection_id}/``.

- ``itinerary-items/``: placements of records on days, the trip-wide list, or Ideas.
- ``days/``: the numbered days.
- ``itinerary/``: the whole plan, and changes that touch all of it (reorder, length, shift).

The rules live in ``adventures.services.day_plan``; these views only translate HTTP.
"""

from django.contrib.contenttypes.models import ContentType
from django.db import IntegrityError, models, transaction
from drf_spectacular.utils import OpenApiParameter, OpenApiResponse, extend_schema, extend_schema_view
from rest_framework import mixins, status, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import NotFound, PermissionDenied
from rest_framework.response import Response

from adventures.access.audience import is_member
from adventures.models import (
    Activity,
    Checklist,
    CollectionActivity,
    Collection,
    CollectionItineraryDay,
    CollectionItineraryItem,
    Location,
    Lodging,
    Note,
    Transportation,
    Visit,
)
from adventures.permissions import IsOwnerOrSharedWithFullAccess
from adventures.serializers import (
    CollectionItineraryDaySerializer,
    CollectionItineraryItemSerializer,
    VisitSerializer,
    plan_state,
    serialize_updated_object,
)
from adventures.serializers.day_plan import (
    AutoGenerateResultSerializer,
    DayDeleteQuerySerializer,
    DayDuplicateSerializer,
    DayInsertSerializer,
    DayMoveSerializer,
    DurationSerializer,
    ItemDeleteQuerySerializer,
    ItineraryItemCreateSerializer,
    ItineraryItemResultSerializer,
    ItineraryItemUpdateSerializer,
    LogDayResultSerializer,
    LogItemResultSerializer,
    LogVisitSerializer,
    PlanByDaysSerializer,
    PlanStateSerializer,
    PlanStateWithDaySerializer,
    ReorderResultSerializer,
    ReorderSerializer,
    ShiftSerializer,
)
from adventures.services import day_plan
from adventures.services.activity_log import record_activity
from adventures.services.day_plan.files import location_stops_on_day, serialize_day_files
from adventures.services.day_plan.legacy import auto_generate_itinerary, reorder_itinerary_items
from adventures.views.mixins import COLLECTION_ID_PARAMETER, CollectionScopedMixin
from core.exceptions import APIError
from core.serializers import validated
from core.sync import (
    ConditionalWritesMixin,
    etag_for,
    if_match_allows,
    set_plan_etag,
    touch_plan_revision,
)

CONTENT_MODELS = {
    'location': Location,
    'transportation': Transportation,
    'note': Note,
    'lodging': Lodging,
    'visit': Visit,
    'checklist': Checklist,
}

ORDER_CONFLICT_MESSAGE = 'The itinerary changed while you were editing. Refresh and try again.'
DAY_PATH_PARAMETER = OpenApiParameter('id', str, OpenApiParameter.PATH, description='The day id (UUID).')


def _record_item_move(request, item):
    record_activity(
        item.collection,
        request,
        CollectionActivity.Verb.ITEM_MOVED,
        item=str(item.pk),
        name=getattr(item.item, 'name', None),
        kind=item.content_type.model,
        day_index=item.day.index if item.day_id else None,
        is_global=item.is_global,
    )


def _record_anchor_change(request, collection, before):
    collection.refresh_from_db(fields=['start_date'])
    if collection.start_date != before:
        record_activity(
            collection,
            request,
            CollectionActivity.Verb.ANCHOR_CHANGED,
            from_date=before.isoformat() if before else None,
            to_date=collection.start_date.isoformat() if collection.start_date else None,
        )


class _DayPlanViewMixin(CollectionScopedMixin):
    """Shared by the three day plan viewsets."""

    openapi_tags = ['Day plan']

    def handle_exception(self, exc):
        # Two edits that land on the same order slot hit the unique constraint.
        if isinstance(exc, IntegrityError):
            exc = APIError(ORDER_CONFLICT_MESSAGE, code='order_conflict', status=status.HTTP_409_CONFLICT)
        return super().handle_exception(exc)

    def get_readable_collection(self):
        """The collection, for its members and guest-link holders. Anyone else gets a 404."""
        collection = self.get_collection()
        if not is_member(self.request, collection):
            raise NotFound('Collection not found.')
        return collection

    def _state_response(self, collection, extra=None, status_code=status.HTTP_200_OK, *, refresh=True):
        # Capture the revision before serializing the plan.  A refresh after
        # ``plan_state`` could advertise a newer revision than the body.
        if refresh:
            collection.refresh_from_db(fields=['updated_at'])
        body = plan_state(collection, self.get_serializer_context())
        if extra:
            body.update(extra)
        response = Response(body, status=status_code)
        self._set_plan_etag(response, collection, refresh=False)
        return response

    @staticmethod
    def _set_plan_etag(response, collection, *, refresh=True):
        """Version the complete plan response with the owning collection row."""
        if refresh:
            collection.refresh_from_db(fields=['updated_at'])
        response['ETag'] = etag_for(collection)
        return set_plan_etag(response, collection, refresh=False)

    @staticmethod
    def _touch_plan(collection):
        """Advance the plan revision after a structural edit.

        Several day-plan services intentionally use ``bulk_update`` for
        numbering.  Touching the collection once at the HTTP boundary gives
        those changes one atomic revision for ``If-Match`` without changing the
        timestamps of every row in the plan.
        """
        return touch_plan_revision(collection)

    @staticmethod
    def _client_id_record(model, client_id, collection):
        """Resolve a client-generated id without allowing cross-collection reuse."""
        if client_id is None:
            return None
        existing = model._default_manager.filter(pk=client_id).first()
        if existing is None:
            return None
        if existing.collection_id != collection.pk:
            raise APIError(
                'This id is already used in another collection.',
                code='conflict',
                status=status.HTTP_409_CONFLICT,
            )
        return existing

    def _require_plan_match(self, collection):
        """Reject a structural write made against an old complete-plan revision."""
        header = self.request.headers.get('If-Match')
        if not header:
            return collection

        locked = Collection.objects.select_for_update().filter(pk=collection.pk).first()
        if locked is None:
            raise NotFound('Collection not found.')
        collection.refresh_from_db()
        if not if_match_allows(header, etag_for(collection)):
            raise APIError(
                'This itinerary has changed since you last read it.',
                code='precondition_failed',
                status=status.HTTP_412_PRECONDITION_FAILED,
                current=plan_state(collection, self.get_serializer_context()),
            )
        return collection

    def _lock_plan_for_record(self, instance):
        """Lock an item's owning collection before locking the item itself.

        Bulk day-plan actions already lock the collection first.  Keeping the
        same order for item/day conditional writes prevents an item edit and a
        reorder from waiting on each other in opposite orders.
        """
        collection_id = getattr(instance, 'collection_id', None)
        if collection_id is None:
            return None
        collection = Collection.objects.select_for_update().filter(pk=collection_id).first()
        if collection is None:
            raise NotFound('Collection not found.')
        return collection

    def _before_conditional_lock(self, instance):
        self._lock_plan_for_record(instance)

    def _require_record_match(self, instance):
        """Check a record ETag for custom actions that are not PATCH/DELETE."""
        self._lock_plan_for_record(instance)
        header = self.request.headers.get('If-Match')
        if not header:
            return instance

        locked = type(instance)._default_manager.select_for_update().filter(pk=instance.pk).first()
        if locked is None:
            raise NotFound()
        instance.refresh_from_db()
        if not self._conditional_match_allows_override(instance, header):
            raise APIError(
                'This record has changed since you last read it.',
                code='precondition_failed',
                status=status.HTTP_412_PRECONDITION_FAILED,
                current=self.get_serializer(instance).data,
            )
        return instance

    def _conditional_match_allows_override(self, instance, header):
        """Accept either the row tag or the complete plan revision.

        The planner keeps one collection snapshot and sends its revision for
        all queued edits.  A row-level ETag remains accepted for direct clients;
        the collection revision is also safe because every structural planner
        mutation touches the collection row under the same transaction.
        """
        if if_match_allows(header, etag_for(instance)):
            return True
        collection_id = getattr(instance, 'collection_id', None)
        if collection_id is None:
            return False
        collection = Collection.objects.select_for_update().filter(pk=collection_id).first()
        return bool(collection and if_match_allows(header, etag_for(collection)))


@extend_schema(parameters=[COLLECTION_ID_PARAMETER])
@extend_schema_view(
    list=extend_schema(summary="List a trip's itinerary items", description='Every placement in the plan.'),
    retrieve=extend_schema(summary='Get an itinerary item'),
    destroy=extend_schema(
        summary='Remove an itinerary item',
        description='Removes the placement, not the record. Visits it logged stay unless `confirm_delete_visits`.',
        parameters=[ItemDeleteQuerySerializer],
    ),
)
class ItineraryItemViewSet(ConditionalWritesMixin, _DayPlanViewMixin, viewsets.ModelViewSet):
    """
    Itinerary items place a location, lodging, transportation, note or checklist in a trip's
    plan: on a day (`day_index`), across the trip (`is_global`), or in Ideas (neither).
    Members read the plan; the owner and editors change it.
    """

    serializer_class = CollectionItineraryItemSerializer
    permission_classes = [IsOwnerOrSharedWithFullAccess]
    queryset = CollectionItineraryItem.objects.all()
    pagination_class = None
    http_method_names = ['get', 'post', 'patch', 'delete', 'head', 'options']

    def get_queryset(self):
        if getattr(self, 'swagger_fake_view', False):
            return CollectionItineraryItem.objects.none()
        collection = self.get_readable_collection()
        return (
            CollectionItineraryItem.objects.filter(collection=collection)
            .select_related('collection', 'collection__user', 'day', 'content_type')
            .prefetch_related('item')
            .order_by('date', 'order')
        )

    def _resolve_content(self, request, content_type_name, object_id):
        model_class = CONTENT_MODELS[content_type_name]
        content_object = model_class.objects.filter(id=object_id).first()
        if content_object is None:
            raise NotFound(f'{content_type_name} not found.')
        if not IsOwnerOrSharedWithFullAccess().has_object_permission(request, self, content_object):
            raise PermissionDenied('You do not have permission to use this record.')
        return content_object

    @extend_schema(
        request=ItineraryItemCreateSerializer,
        responses={
            201: ItineraryItemResultSerializer,
            200: OpenApiResponse(ItineraryItemResultSerializer, description='The record was already placed there.'),
        },
    )
    @transaction.atomic
    def create(self, request, *args, **kwargs):
        """
        Place a record in the plan

        Day-based trips place it on `day_index` (or the day with `date`), across the trip with
        `is_global`, or in Ideas. Placing a lodging or transportation sets its dates from the
        day; placing a location never creates a visit.
        """
        params = validated(ItineraryItemCreateSerializer, request.data)
        collection = self.get_editable_collection()
        existing = self._client_id_record(CollectionItineraryItem, params.get('id'), collection)
        if existing is not None:
            return self._idempotent_item_response(collection, existing)
        self._require_plan_match(collection)
        content_type_name = params['content_type']
        content_object = self._resolve_content(request, content_type_name, params['object_id'])

        if day_plan.is_day_based(collection):
            response = self._create_day_placement(collection, params, content_object, content_type_name)
        else:
            response = self._create_dated_row(collection, params, content_object)
        self._touch_plan(collection)
        set_plan_etag(response, collection, refresh=False)
        return response

    def _idempotent_item_response(self, collection, item):
        """Return an existing client-id placement without moving or touching the plan."""
        item = CollectionItineraryItem.objects.select_related('day', 'content_type').get(pk=item.pk)
        response_data = dict(self.get_serializer(item).data)
        content_object = item.item
        if content_object is not None:
            updated = serialize_updated_object(content_object, self.get_serializer_context())
            if updated is not None:
                response_data['updated_object'] = updated
        response = Response(response_data, status=status.HTTP_200_OK)
        return set_plan_etag(response, collection)

    @transaction.atomic
    def _create_day_placement(self, collection, params, content_object, content_type_name):
        if content_type_name == 'visit':
            content_object = content_object.location
        content_type = ContentType.objects.get_for_model(type(content_object))

        day = None
        is_global = params.get('is_global', False)
        if params.get('day_index') is None and params.get('date') and not is_global:
            day = CollectionItineraryDay.objects.filter(
                collection=collection, index__isnull=False, date=params['date']
            ).first()
            if day is None:
                raise APIError('That date is not a day of this trip.', code='invalid')
        elif params.get('day_index') is not None:
            day = day_plan.get_day_by_index(collection, params['day_index'])

        item, created = day_plan.place_object(
            collection,
            content_type,
            content_object.id,
            day=day,
            is_global=is_global,
            order=params.get('order'),
            span_end_index=params.get('span_end_index') or None,
            is_optional=params.get('is_optional', False),
            start_time=params.get('start_time'),
            end_time=params.get('end_time'),
            timezone_name=params.get('timezone') or None,
            item_id=params.get('id'),
        )
        item = CollectionItineraryItem.objects.select_related('day', 'content_type').get(pk=item.pk)
        response_data = dict(self.get_serializer(item).data)
        content_object.refresh_from_db()
        updated = serialize_updated_object(content_object, self.get_serializer_context())
        if updated is not None:
            response_data['updated_object'] = updated
        return Response(response_data, status=status.HTTP_201_CREATED if created else status.HTTP_200_OK)

    def _create_dated_row(self, collection, params, content_object):
        """Trips keyed by date (not yet converted to a day plan) place items on a calendar date."""
        is_global = params.get('is_global', False)
        item_date = params.get('date')
        if is_global and item_date:
            raise APIError('A trip-wide item must not have a date.', code='invalid')
        if not is_global and not item_date:
            raise APIError('An item on a day needs a date.', code='invalid')
        if item_date and not is_global:
            if collection.start_date and item_date < collection.start_date:
                raise APIError('That date is before the trip starts.', code='invalid')
            if collection.end_date and item_date > collection.end_date:
                raise APIError('That date is after the trip ends.', code='invalid')

        order = params.get('order') or 0
        bucket = (
            CollectionItineraryItem.objects.filter(collection=collection, is_global=True)
            if is_global else
            CollectionItineraryItem.objects.filter(collection=collection, date=item_date, is_global=False, day__isnull=True)
        )
        existing_max = bucket.aggregate(max_order=models.Max('order'))['max_order']
        if existing_max is not None and order <= existing_max:
            order = existing_max + 1

        serializer = self.get_serializer(data={
            'collection': str(collection.id),
            'content_type': ContentType.objects.get_for_model(type(content_object)).pk,
            'object_id': str(content_object.id),
            'date': item_date,
            'is_global': is_global,
            'order': order,
        })
        serializer.is_valid(raise_exception=True)
        with transaction.atomic():
            serializer.save(**({'id': params['id']} if params.get('id') is not None else {}))
        return Response(serializer.data, status=status.HTTP_201_CREATED)

    PLACEMENT_FIELDS = ('is_optional', 'start_time', 'end_time', 'timezone')
    MOVE_FIELDS = ('day_index', 'is_global', 'order', 'span_end_index')

    @extend_schema(request=ItineraryItemUpdateSerializer, responses=ItineraryItemResultSerializer)
    @transaction.atomic
    def partial_update(self, request, *args, **kwargs):
        """
        Move or change an itinerary item

        Sending `day_index`, `is_global`, `order` or `span_end_index` moves it (the other items
        close up). `is_optional`, `start_time`, `end_time` and `timezone` change it in place;
        times on a lodging or transportation also change its dates.
        """
        instance = self.get_object()
        self._lock_plan_for_record(instance)
        params = validated(ItineraryItemUpdateSerializer, request.data, partial=True)
        if not day_plan.is_day_based(instance.collection):
            serializer = self.get_serializer(instance, data=request.data, partial=True)
            serializer.is_valid(raise_exception=True)
            serializer.save()
            self._touch_plan(instance.collection)
            response = Response(serializer.data)
            return set_plan_etag(response, instance.collection, refresh=False)

        if any(key in params for key in self.MOVE_FIELDS):
            is_global = params.get('is_global', False) if 'is_global' in params else instance.is_global
            if 'day_index' in params:
                day = day_plan.get_day_by_index(instance.collection, params['day_index']) \
                    if params['day_index'] is not None else None
            else:
                day = instance.day if not is_global else None
            if is_global:
                day = None
            day_plan.move_placement(
                instance.collection,
                instance,
                day=day,
                is_global=is_global,
                order=params.get('order'),
                span_end_index=params.get('span_end_index'),
                span_given='span_end_index' in params,
            )
            instance.refresh_from_db()
            _record_item_move(request, instance)

        changes = {key: params[key] for key in self.PLACEMENT_FIELDS if key in params}
        if 'timezone' in changes:
            changes['timezone'] = changes['timezone'] or None
        if changes:
            serializer = self.get_serializer(instance, data=changes, partial=True)
            serializer.is_valid(raise_exception=True)
            serializer.save()
            instance.refresh_from_db()
            if instance.day_id and ('start_time' in changes or 'end_time' in changes):
                day_plan.write_object_dates(instance, instance.collection.start_date)

        instance = CollectionItineraryItem.objects.select_related('day', 'content_type').get(pk=instance.pk)
        response_data = dict(self.get_serializer(instance).data)
        if instance.item is not None:
            updated = serialize_updated_object(
                type(instance.item).objects.get(pk=instance.object_id), self.get_serializer_context()
            )
            if updated is not None:
                response_data['updated_object'] = updated
        self._touch_plan(instance.collection)
        response = Response(response_data)
        return set_plan_etag(response, instance.collection, refresh=False)

    @transaction.atomic
    def destroy(self, request, *args, **kwargs):
        instance = self.get_object()
        self._lock_plan_for_record(instance)
        if validated(ItemDeleteQuerySerializer, request.query_params)['confirm_delete_visits'] and instance.logged_visit_id:
            visit = instance.logged_visit
            if IsOwnerOrSharedWithFullAccess().has_object_permission(request, self, visit):
                visit.delete()
        collection = instance.collection
        bucket = (instance.day_id, instance.is_global)
        instance.delete()
        if day_plan.is_day_based(collection):
            day_plan.compact_bucket(collection, *bucket)
        self._touch_plan(collection)
        response = Response(status=status.HTTP_204_NO_CONTENT)
        return set_plan_etag(response, collection, refresh=False)

    @extend_schema(
        request=LogVisitSerializer,
        responses={
            201: OpenApiResponse(LogItemResultSerializer, description='A visit was created.'),
            200: OpenApiResponse(LogItemResultSerializer, description='The stop had already logged its visit.'),
            400: OpenApiResponse(description='`date_required` when the trip has no dates, or invalid input.'),
        },
    )
    @action(detail=True, methods=['post'], url_path='log-visit')
    @transaction.atomic
    def log_visit(self, request, *args, **kwargs):
        """
        Log a stop as visited

        Creates one visit to the location for this stop's day, or returns the one it already
        logged.
        """
        item = self.get_object()
        self.get_editable_collection()
        self._require_record_match(item)
        visit, created = day_plan.log_visited(item, validated(LogVisitSerializer, request.data).get('date'))
        item.refresh_from_db()
        self._touch_plan(item.collection)
        response = Response({
            'item': self.get_serializer(item).data,
            'visit': VisitSerializer(visit, context=self.get_serializer_context()).data,
            'created': created,
        }, status=status.HTTP_201_CREATED if created else status.HTTP_200_OK)
        response['ETag'] = etag_for(item)
        return set_plan_etag(response, item.collection, refresh=False)


@extend_schema(parameters=[COLLECTION_ID_PARAMETER])
class CollectionDayViewSet(ConditionalWritesMixin, _DayPlanViewMixin, mixins.ListModelMixin, viewsets.GenericViewSet):
    """
    The numbered days of a day-based trip. Changes that add, remove or reorder days answer
    with the whole plan, so the planner can redraw without another request.
    """

    serializer_class = CollectionItineraryDaySerializer
    queryset = CollectionItineraryDay.objects.all()
    pagination_class = None

    def get_queryset(self):
        if getattr(self, 'swagger_fake_view', False):
            return CollectionItineraryDay.objects.none()
        return CollectionItineraryDay.objects.filter(collection=self.get_readable_collection()).order_by('index', 'date')

    def list(self, request, *args, **kwargs):
        """List a trip's days"""
        return super().list(request, *args, **kwargs)

    @extend_schema(request=DayInsertSerializer, responses={201: PlanStateWithDaySerializer})
    @transaction.atomic
    def create(self, request, collection_id=None):
        """
        Add a day

        Inserts a day at `position` (later days move up by one), or at the end. Answers with
        the plan and the new day's id.
        """
        params = validated(DayInsertSerializer, request.data)
        collection = self.get_editable_collection()
        existing = self._client_id_record(CollectionItineraryDay, params.get('id'), collection)
        if existing is not None:
            return self._state_response(collection, {'day': str(existing.pk)}, status.HTTP_200_OK)
        self._require_plan_match(collection)
        day = day_plan.insert_day(
            collection,
            params.get('position'),
            params.get('name'),
            params.get('description'),
            day_id=params.get('id'),
        )
        self._touch_plan(collection)
        return self._state_response(collection, {'day': str(day.pk)}, status.HTTP_201_CREATED)

    @extend_schema(parameters=[DAY_PATH_PARAMETER], request=CollectionItineraryDaySerializer,
                   responses=CollectionItineraryDaySerializer)
    @transaction.atomic
    def partial_update(self, request, collection_id=None, pk=None):
        """
        Rename a day

        Changes `name` and `description`. Use the other actions to move a day.
        """
        collection = self.get_editable_collection()
        day = day_plan.get_day(collection, pk)
        day = self._require_record_match(day)
        changes = {key: request.data[key] for key in ('name', 'description') if key in request.data}
        serializer = self.get_serializer(day, data=changes, partial=True)
        serializer.is_valid(raise_exception=True)
        serializer.save()
        self._touch_plan(collection)
        response = Response(serializer.data)
        return set_plan_etag(response, collection, refresh=False)

    @extend_schema(
        parameters=[DAY_PATH_PARAMETER, DayDeleteQuerySerializer],
        responses={200: PlanStateSerializer, 400: OpenApiResponse(
            description='`destination_required` (with `item_count`) when the day has stops and no `destination`.'
        )},
    )
    @transaction.atomic
    def destroy(self, request, collection_id=None, pk=None):
        """
        Delete a day

        Later days move down by one. The day's stops go to `destination`. Answers with the
        plan (not 204), like the other day changes.
        """
        params = validated(DayDeleteQuerySerializer, request.query_params)
        collection = self.get_editable_collection()
        self._require_plan_match(collection)
        day_plan.delete_day(
            collection, pk, destination=params.get('destination'),
            target_day_id=str(params['target_day']) if params.get('target_day') else None,
        )
        self._touch_plan(collection)
        return self._state_response(collection)

    @extend_schema(
        parameters=[DAY_PATH_PARAMETER], request=DayDuplicateSerializer,
        responses={201: PlanStateWithDaySerializer},
    )
    @action(detail=True, methods=['post'])
    @transaction.atomic
    def duplicate(self, request, collection_id=None, pk=None):
        """
        Duplicate a day

        Adds a copy of the day and its stops right after it.
        """
        params = validated(DayDuplicateSerializer, request.data)
        collection = self.get_editable_collection()
        existing = self._client_id_record(CollectionItineraryDay, params.get('id'), collection)
        if existing is not None:
            return self._state_response(collection, {'day': str(existing.pk)}, status.HTTP_200_OK)
        self._require_plan_match(collection)
        day = day_plan.duplicate_day(
            collection,
            pk,
            new_day_id=params.get('id'),
            item_ids=params.get('items'),
        )
        self._touch_plan(collection)
        return self._state_response(collection, {'day': str(day.pk)}, status.HTTP_201_CREATED)

    @extend_schema(parameters=[DAY_PATH_PARAMETER], request=DayMoveSerializer, responses=PlanStateSerializer)
    @action(detail=True, methods=['post'])
    @transaction.atomic
    def move(self, request, collection_id=None, pk=None):
        """
        Move a day

        Makes the day number `position`; the days between shift by one.
        """
        position = validated(DayMoveSerializer, request.data)['position']
        collection = self.get_editable_collection()
        self._require_plan_match(collection)
        day = day_plan.get_day(collection, pk)
        from_index = day.index
        day_plan.move_day(collection, day.pk, position)
        day.refresh_from_db()
        if day.index != from_index:
            record_activity(
                collection, request, CollectionActivity.Verb.DAY_MOVED,
                day=str(day.pk), name=day.name, from_index=from_index, to_index=day.index,
            )
        self._touch_plan(collection)
        return self._state_response(collection)

    @extend_schema(parameters=[DAY_PATH_PARAMETER], request=LogVisitSerializer, responses=LogDayResultSerializer)
    @action(detail=True, methods=['post'], url_path='log-visit')
    @transaction.atomic
    def log_visit(self, request, collection_id=None, pk=None):
        """
        Log a day as visited

        Logs every non-optional location stop on the day that has no visit yet.
        """
        collection = self.get_editable_collection()
        self._require_plan_match(collection)
        day = day_plan.get_day(collection, pk)
        logged = day_plan.log_day(collection, day, validated(LogVisitSerializer, request.data).get('date'))
        refreshed = CollectionItineraryItem.objects.filter(pk__in=[i.pk for i in logged]) \
            .select_related('day', 'content_type', 'logged_visit').prefetch_related('item')
        needs_stop = []
        if len(location_stops_on_day(day)) > 1:
            needs_stop = [str(a.pk) for a in Activity.objects.filter(day=day, promoted_activity__isnull=True)]
        context = self.get_serializer_context()
        body = {
            'items': CollectionItineraryItemSerializer(refreshed, many=True, context=context).data,
            'visits': VisitSerializer([i.logged_visit for i in refreshed], many=True, context=context).data,
            'activities_need_stop': needs_stop,
        }
        body.update(serialize_day_files(collection, context))
        self._touch_plan(collection)
        response = Response(body)
        return self._set_plan_etag(response, collection)


@extend_schema(parameters=[COLLECTION_ID_PARAMETER])
class ItineraryViewSet(_DayPlanViewMixin, viewsets.GenericViewSet):
    """The whole plan of a trip, and changes that touch all of it. Routed as a singleton."""

    serializer_class = PlanStateSerializer

    @extend_schema(responses=PlanStateSerializer)
    @transaction.atomic
    def retrieve(self, request, collection_id=None):
        """
        Get the plan

        Items, days, lodging, transportation, and the files on days, as the planner draws them.
        """
        collection = self.get_readable_collection()
        # Serialize against a locked collection revision.  All plan writers
        # advance this row, so the body and its plan ETag describe one stable
        # snapshot rather than a revision read after serialization.
        collection = Collection.objects.select_for_update().get(pk=collection.pk)
        return self._state_response(collection, refresh=False)

    @extend_schema(
        request=ReorderSerializer,
        responses={200: ReorderResultSerializer, 409: OpenApiResponse(
            description='Someone else changed the plan at the same time (`order_conflict`). Reload and retry.'
        )},
    )
    @action(detail=False, methods=['post'])
    @transaction.atomic
    def reorder(self, request, collection_id=None):
        """
        Reorder items

        Moves many items at once, e.g. after a drag and drop. Lodging and transportation dates
        move with their placements.
        """
        validated(ReorderSerializer, request.data)
        collection = self.get_editable_collection()
        self._require_plan_match(collection)
        items_data = request.data.get('items') or []
        if not items_data:
            return self._set_plan_etag(Response({'items': [], 'updated_objects': []}), collection)
        ids = [entry.get('id') for entry in items_data]
        if CollectionItineraryItem.objects.filter(id__in=ids).exclude(collection=collection).exists():
            raise NotFound('One or more items are not in this collection.')

        context = self.get_serializer_context()
        if not day_plan.is_day_based(collection):
            updated = reorder_itinerary_items(request, items_data)
            self._touch_plan(collection)
            return self._set_plan_etag(Response({
                'items': CollectionItineraryItemSerializer(updated, many=True, context=context).data,
                'updated_objects': [],
            }), collection)

        items, updated_objects = day_plan.reorder_day_plan(collection, items_data)
        record_activity(collection, request, CollectionActivity.Verb.ITEM_MOVED, count=len(items))
        refreshed = CollectionItineraryItem.objects.filter(pk__in=[i.pk for i in items]) \
            .select_related('day', 'content_type').prefetch_related('item')
        by_pk = {item.pk: item for item in refreshed}
        self._touch_plan(collection)
        return self._set_plan_etag(Response({
            'items': CollectionItineraryItemSerializer([by_pk[i.pk] for i in items], many=True, context=context).data,
            'updated_objects': [serialize_updated_object(obj, context) for obj in updated_objects],
        }), collection)

    @extend_schema(request=None, responses={201: AutoGenerateResultSerializer})
    @action(detail=False, methods=['post'], url_path='auto-generate')
    @transaction.atomic
    def auto_generate(self, request, collection_id=None):
        """
        Fill the plan from dates

        For trips still keyed by date: places every dated record of the collection on its
        date. Day-based trips answer `400 day_based`.
        """
        collection = self.get_editable_collection()
        self._require_plan_match(collection)
        if day_plan.is_day_based(collection):
            raise APIError('This trip is planned by days. Place items on days instead.', code='day_based')
        created = auto_generate_itinerary(collection)
        self._touch_plan(collection)
        return self._set_plan_etag(Response(
            {'items': CollectionItineraryItemSerializer(created, many=True, context=self.get_serializer_context()).data},
            status=status.HTTP_201_CREATED,
        ), collection)

    @extend_schema(request=PlanByDaysSerializer, responses=PlanStateSerializer)
    @action(detail=False, methods=['post'], url_path='plan-by-days')
    @transaction.atomic
    def plan_by_days(self, request, collection_id=None):
        """
        Convert to a day plan

        Turns a trip keyed by date into numbered days, keeping every placement.
        """
        params = validated(PlanByDaysSerializer, request.data)
        collection = self.get_editable_collection()
        self._require_plan_match(collection)
        with transaction.atomic():
            day_plan.plan_by_days(collection, params.get('day_count'))
        self._touch_plan(collection)
        return self._state_response(collection)

    @extend_schema(
        request=DurationSerializer,
        responses={200: PlanStateSerializer, 400: OpenApiResponse(
            description='`destination_required` (with `day_indexes`) when removed days have stops.'
        )},
    )
    @action(detail=False, methods=['post'])
    @transaction.atomic
    def duration(self, request, collection_id=None):
        """
        Change the trip's length

        Sets the number of days and, optionally, the start date (null makes the trip undated).
        Stops on days that are removed go to `destination`. The end date follows.
        """
        params = validated(DurationSerializer, request.data)
        collection = self.get_editable_collection()
        self._require_plan_match(collection)
        anchor = params['start_date'] if 'start_date' in params else ...
        if 'end_date' in params:
            effective_anchor = anchor if anchor is not ... else collection.start_date
            expected = day_plan.projected_date(effective_anchor, params['day_count']) if effective_anchor else None
            if params['end_date'] != expected:
                raise APIError(
                    'end_date follows from the start date and the day count. Send day_count instead.', code='invalid'
                )
        before = collection.start_date
        day_plan.set_duration(
            collection,
            params['day_count'],
            anchor=anchor,
            destination=params.get('destination'),
            target_day_id=str(params['target_day']) if params.get('target_day') else None,
            timezone_name=params.get('timezone') or None,
        )
        _record_anchor_change(request, collection, before)
        self._touch_plan(collection)
        return self._state_response(collection)

    @extend_schema(request=ShiftSerializer, responses=PlanStateSerializer)
    @action(detail=False, methods=['post'])
    @transaction.atomic
    def shift(self, request, collection_id=None):
        """
        Move the trip's dates

        Shifts a dated trip by `days`, or to a new `start_date`. Days, order and times stay;
        visits already logged do not move.
        """
        params = validated(ShiftSerializer, request.data)
        collection = self.get_editable_collection()
        self._require_plan_match(collection)
        before = collection.start_date
        day_plan.shift_anchor(collection, days=params.get('days'), start_date=params.get('start_date'))
        _record_anchor_change(request, collection, before)
        self._touch_plan(collection)
        return self._state_response(collection)

