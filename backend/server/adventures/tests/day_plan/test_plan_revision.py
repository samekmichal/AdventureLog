from adventures.models import CollectionItineraryItem, Location
from adventures.services.day_plan import convert_collection
from adventures.tests.day_plan.base import DayPlanTestBase, ct


class PlanRevisionTests(DayPlanTestBase):
    def test_structural_writes_reject_an_old_plan_revision(self):
        trip = self.make_trip()
        convert_collection(trip)
        url = f'/api/collections/{trip.id}'

        read = self.client.get(f'{url}/itinerary/')
        self.assertEqual(read.status_code, 200, read.content)
        stale_etag = read['ETag']
        self.assertEqual(read['X-AdventureLog-Plan-ETag'], stale_etag)

        changed = self.client.post(
            f'{url}/days/', {'name': 'Added'}, format='json', HTTP_IF_MATCH=stale_etag
        )
        self.assertEqual(changed.status_code, 201, changed.content)
        self.assertNotEqual(changed['ETag'], stale_etag)
        self.assertEqual(changed['X-AdventureLog-Plan-ETag'], changed['ETag'])
        day_count = trip.itinerary_days.filter(index__isnull=False).count()

        refused = self.client.post(
            f'{url}/days/', {'name': 'Stale'}, format='json', HTTP_IF_MATCH=stale_etag
        )
        self.assertEqual(refused.status_code, 412, refused.content)
        self.assertEqual(refused.json()['code'], 'precondition_failed')
        self.assertEqual(trip.itinerary_days.filter(index__isnull=False).count(), day_count)

    def test_record_edits_accept_the_current_complete_plan_revision(self):
        trip = self.make_trip()
        convert_collection(trip)
        day = self.day(trip, 1)
        location = self.location('Museum', trip)
        item = CollectionItineraryItem.objects.create(
            collection=trip,
            content_type=ct(Location),
            object_id=location.id,
            day=day,
            date=day.date,
            order=0,
        )

        plan = self.client.get(f'/api/collections/{trip.id}/itinerary/')
        self.assertEqual(plan.status_code, 200, plan.content)
        renamed_day = self.client.patch(
            f'/api/collections/{trip.id}/days/{day.id}/',
            {'name': 'Arrival'},
            format='json',
            HTTP_IF_MATCH=plan['ETag'],
        )
        self.assertEqual(renamed_day.status_code, 200, renamed_day.content)
        self.assertIn('X-AdventureLog-Plan-ETag', renamed_day)

        plan = self.client.get(f'/api/collections/{trip.id}/itinerary/')
        patched_item = self.client.patch(
            f'/api/collections/{trip.id}/itinerary-items/{item.id}/',
            {'is_optional': True},
            format='json',
            HTTP_IF_MATCH=plan['ETag'],
        )
        self.assertEqual(patched_item.status_code, 200, patched_item.content)
        self.assertIn('X-AdventureLog-Plan-ETag', patched_item)
        item.refresh_from_db()
        self.assertTrue(item.is_optional)
