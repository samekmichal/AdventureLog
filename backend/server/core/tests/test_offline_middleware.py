import json
from types import SimpleNamespace
from unittest.mock import patch

from django.core.cache import cache
from django.core.files.uploadedfile import SimpleUploadedFile
from django.http import JsonResponse
from django.test import RequestFactory, SimpleTestCase

from core.middleware import OfflineOperationMiddleware


class OfflineOperationMiddlewareTests(SimpleTestCase):
    def test_replay_returns_an_acknowledgement_and_etag_once(self):
        cache.clear()
        calls = 0

        def view(request):
            nonlocal calls
            calls += 1
            response = JsonResponse({'id': 42})
            response['ETag'] = '"123"'
            return response

        middleware = OfflineOperationMiddleware(view)
        factory = RequestFactory()
        responses = []
        for _ in range(2):
            request = factory.patch('/api/collections/42/', data='{"name":"trip"}', content_type='application/json')
            request.META['HTTP_X_ADVENTURELOG_OFFLINE_OPERATION'] = 'operation-1'
            request.user = SimpleNamespace(pk=7, uuid='user-uuid', is_authenticated=True)
            responses.append(middleware(request))

        self.assertEqual(responses[0].status_code, 200)
        self.assertEqual(responses[1].status_code, 204)
        self.assertEqual(responses[1]['ETag'], '"123"')
        self.assertEqual(responses[0]['X-AdventureLog-Authenticated-Account'], 'user-uuid')
        self.assertEqual(responses[1]['X-AdventureLog-Authenticated-Account'], 'user-uuid')
        self.assertEqual(calls, 1)

    def test_post_replay_returns_a_tiny_acknowledgement(self):
        cache.clear()
        calls = 0

        def view(request):
            nonlocal calls
            calls += 1
            response = JsonResponse({'plan': {'many': 'bytes'}}, status=201)
            response['ETag'] = '"456"'
            return response

        middleware = OfflineOperationMiddleware(view)
        factory = RequestFactory()
        responses = []
        for _ in range(2):
            request = factory.post('/api/collections/42/itinerary/reorder/', data='{"items":[]}', content_type='application/json')
            request.META['HTTP_X_ADVENTURELOG_OFFLINE_OPERATION'] = 'operation-post-1'
            request.user = SimpleNamespace(pk=7, is_authenticated=True)
            responses.append(middleware(request))

        self.assertEqual(responses[0].status_code, 201)
        self.assertEqual(responses[1].status_code, 204)
        self.assertEqual(responses[1]['ETag'], '"456"')
        self.assertEqual(responses[1].content, b'')
        self.assertEqual(calls, 1)

    def test_reusing_an_operation_id_for_another_payload_is_rejected(self):
        cache.clear()

        def view(request):
            from django.http import JsonResponse

            return JsonResponse({'id': 42})

        middleware = OfflineOperationMiddleware(view)
        factory = RequestFactory()
        first = factory.patch('/api/collections/42/', data='{"name":"one"}', content_type='application/json')
        first.META['HTTP_X_ADVENTURELOG_OFFLINE_OPERATION'] = 'operation-2'
        first.user = SimpleNamespace(pk=7, is_authenticated=True)
        middleware(first)

        second = factory.patch('/api/collections/42/', data='{"name":"two"}', content_type='application/json')
        second.META['HTTP_X_ADVENTURELOG_OFFLINE_OPERATION'] = 'operation-2'
        second.user = SimpleNamespace(pk=7, is_authenticated=True)
        self.assertEqual(middleware(second).status_code, 409)

    def test_multipart_replay_does_not_buffer_a_large_upload(self):
        cache.clear()
        calls = 0
        buffered = []
        parsed_sizes = []

        def view(request):
            nonlocal calls
            calls += 1
            buffered.append('_body' in request.__dict__)
            parsed_sizes.append(request.FILES['gpx_file'].size)
            return JsonResponse({'accepted': True}, status=201)

        middleware = OfflineOperationMiddleware(view)
        factory = RequestFactory()
        responses = []
        for _ in range(2):
            request = factory.post(
                '/api/activities/42/',
                data={
                    'gpx_file': SimpleUploadedFile(
                        'track.gpx', b'x' * (3 * 1024 * 1024), content_type='application/gpx+xml'
                    )
                },
            )
            request.META['HTTP_X_ADVENTURELOG_OFFLINE_OPERATION'] = 'large-upload-1'
            request.user = SimpleNamespace(pk=7, is_authenticated=True)
            responses.append(middleware(request))

        self.assertEqual([response.status_code for response in responses], [201, 204])
        self.assertEqual(calls, 1)
        self.assertEqual(buffered, [False])
        self.assertEqual(parsed_sizes, [3 * 1024 * 1024])

    def test_oversized_non_multipart_body_uses_a_bounded_fingerprint(self):
        cache.clear()
        calls = 0

        def view(request):
            nonlocal calls
            calls += 1
            return JsonResponse({'accepted': True})

        middleware = OfflineOperationMiddleware(view)
        factory = RequestFactory()
        responses = []
        payload = '{"notes":"' + ('x' * (3 * 1024 * 1024)) + '"}'
        for _ in range(2):
            request = factory.patch('/api/activities/42/', data=payload, content_type='application/json')
            request.META['HTTP_X_ADVENTURELOG_OFFLINE_OPERATION'] = 'large-json-1'
            request.user = SimpleNamespace(pk=7, is_authenticated=True)
            responses.append(middleware(request))

        self.assertEqual([response.status_code for response in responses], [200, 204])
        self.assertEqual(calls, 1)

    def test_account_key_mismatch_is_rejected_before_the_view(self):
        calls = 0

        def view(request):
            nonlocal calls
            calls += 1
            return JsonResponse({'accepted': True})

        middleware = OfflineOperationMiddleware(view)
        request = RequestFactory().get('/api/collections/')
        request.META['HTTP_X_ADVENTURELOG_ACCOUNT_KEY'] = 'account-b'
        request.user = SimpleNamespace(pk=7, id=7, uuid='account-a', is_authenticated=True)

        response = middleware(request)

        self.assertEqual(response.status_code, 409)
        self.assertEqual(json.loads(response.content)['code'], 'account_mismatch')
        self.assertEqual(response['X-AdventureLog-Authenticated-Account'], 'account-a')
        self.assertEqual(calls, 0)

    def test_header_principal_wins_over_an_authenticated_cookie(self):
        api_user = SimpleNamespace(pk=11, uuid='api-user', is_authenticated=True)
        cookie_user = SimpleNamespace(pk=22, uuid='cookie-user', is_authenticated=True)

        def view(request):
            return JsonResponse({'accepted': True})

        request = RequestFactory().get('/api/account/', HTTP_X_API_KEY='valid-key')
        request.user = cookie_user
        middleware = OfflineOperationMiddleware(view)

        with patch('users.authentication.APIKeyAuthentication.authenticate', return_value=(api_user, object())):
            response = middleware(request)

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response['X-AdventureLog-Authenticated-Account'], 'api-user')
