import os
import secrets
import time
from hashlib import sha256

from django.core.exceptions import RequestDataTooBig


class OfflineOperationMiddleware:
    """Make replayed mutations safe when their first response is lost.

    The browser sends a stable operation header for queued mutations, including
    custom ``POST`` actions such as itinerary changes.
    A successful operation records a small acknowledgement per authenticated user
    and operation, so a retry does not apply the change twice. Ordinary record
    creates can additionally use ``ClientIdsMixin`` when they need a response
    body after a lost response.
    """

    HEADER = 'X-AdventureLog-Offline-Operation'
    ACCOUNT_HEADER = 'X-AdventureLog-Account-Key'
    METHODS = {'POST', 'PUT', 'PATCH', 'DELETE'}
    CACHE_TIMEOUT = 60 * 60 * 24 * 7

    def __init__(self, get_response):
        self.get_response = get_response

    @staticmethod
    def _authenticated_user(request):
        """Resolve the same principal DRF will use for this request.

        Django's ``AuthenticationMiddleware`` only knows cookie sessions.  DRF
        tries the API key, app session token, then cookie/session authenticators
        in that order.  Do not let an already-authenticated cookie user hide a
        supplied header credential: the API response marker and account check
        must describe the principal DRF will authorize.
        """
        try:
            from users.authentication import APIKeyAuthentication, SessionTokenAuthentication
            from rest_framework.exceptions import AuthenticationFailed

            api_key_auth = APIKeyAuthentication()
            raw_key = api_key_auth._extract_key(request)
            if raw_key is not None:
                try:
                    result = api_key_auth.authenticate(request)
                except AuthenticationFailed:
                    # DRF stops at an invalid first credential; never fall
                    # through to a cookie principal in that case.
                    return None
                if result is not None:
                    return result[0]

            session_auth = SessionTokenAuthentication()
            token = request.META.get(f'HTTP_{session_auth.HEADER.upper().replace("-", "_")}')
            if token:
                try:
                    result = session_auth.authenticate(request)
                except AuthenticationFailed:
                    return None
                if result is not None:
                    return result[0]
        except Exception:
            # Invalid credentials are still handled by DRF.  The middleware
            # should simply skip the receipt when it cannot authenticate safely.
            return None

        user = getattr(request, 'user', None)
        return user if getattr(user, 'is_authenticated', False) else None

    @staticmethod
    def _is_api_request(request):
        return request.path.startswith('/api/')

    @classmethod
    def _with_account_marker(cls, request, user, response):
        if cls._is_api_request(request) and getattr(user, 'is_authenticated', False):
            account_uuid = getattr(user, 'uuid', None)
            if account_uuid is not None:
                response['X-AdventureLog-Authenticated-Account'] = str(account_uuid)
        return response

    @staticmethod
    def _request_fingerprint(request):
        """Return a bounded request fingerprint without consuming uploads.

        Accessing ``request.body`` makes Django buffer the whole request and
        enforces ``DATA_UPLOAD_MAX_MEMORY_SIZE`` (2.5 MiB by default).  That is
        the wrong path for a multipart GPX upload, whose file upload handlers
        are deliberately allowed to stream/spool a larger file.  Multipart
        requests therefore use the route and content metadata, optionally
        strengthened by a client supplied digest, and never force body
        buffering.  Small JSON requests retain the exact payload fingerprint;
        a too-large non-multipart body uses the same bounded metadata fallback.
        """
        content_type = request.headers.get('Content-Type', '')
        content_length = request.headers.get('Content-Length', '')
        supplied_digest = (
            request.headers.get('X-AdventureLog-Request-Digest')
            or request.headers.get('Content-Digest')
            or request.headers.get('Content-MD5')
            or ''
        )[:256]
        content_type = content_type[:512]
        content_length = content_length[:64]
        route = f'{request.method} {request.get_full_path()}'.encode()
        metadata = '\0'.join((content_type, content_length, supplied_digest)).encode()

        if content_type.lower().split(';', 1)[0].strip().startswith('multipart/'):
            return sha256(route + b'\0multipart\0' + metadata).hexdigest()

        try:
            body = request.body
        except RequestDataTooBig:
            # ``RequestDataTooBig`` is raised by Django before an oversized
            # body is exposed.  Keep this defensive and bounded if another
            # upload handler rejects body buffering for the same reason.
            body = None

        if body is None:
            return sha256(route + b'\0body-too-large\0' + metadata).hexdigest()
        return sha256(route + b'\0' + body).hexdigest()

    def __call__(self, request):
        if not self._is_api_request(request):
            return self.get_response(request)
        operation_id = request.headers.get(self.HEADER)
        user = self._authenticated_user(request)
        account_key = request.headers.get(self.ACCOUNT_HEADER)
        from django.http import HttpResponse, JsonResponse

        def finish(response):
            return self._with_account_marker(request, user, response)

        if account_key is not None and getattr(user, 'is_authenticated', False):
            account_key = account_key.strip()
            user_keys = {
                str(value).casefold()
                for value in (getattr(user, 'uuid', None), getattr(user, 'pk', None), getattr(user, 'id', None))
                if value is not None
            }
            if account_key.casefold() not in user_keys:
                return finish(JsonResponse(
                    {
                        'detail': 'The offline operation belongs to a different account.',
                        'code': 'account_mismatch',
                    },
                    status=409,
                ))

        if request.method not in self.METHODS or not operation_id or not getattr(user, 'is_authenticated', False):
            return finish(self.get_response(request))

        # Keep the cache key bounded and safe even if a client sends arbitrary
        # header text. The authenticated user id prevents cross-account reuse.
        if len(operation_id) > 128:
            return finish(self.get_response(request))
        from django.core.cache import cache

        operation_key = sha256(operation_id.encode()).hexdigest()
        cache_key = f'adventurelog:offline:{user.pk}:{operation_key}'
        fingerprint = self._request_fingerprint(request)

        def replay(cached):
            if cached.get('fingerprint') != fingerprint:
                return finish(JsonResponse(
                    {'detail': 'The offline operation id was already used for another request.'},
                    status=409,
                ))
            # The service worker needs only a successful acknowledgement and the
            # new ETag to advance a later queued write. Avoid caching collection
            # bodies, which can include a large private trip and its children.
            response = HttpResponse(status=204)
            if cached.get('etag'):
                response['ETag'] = cached['etag']
            if cached.get('plan_etag'):
                response['X-AdventureLog-Plan-ETag'] = cached['plan_etag']
            return finish(response)

        cached = cache.get(cache_key)
        if cached:
            return replay(cached)

        # The worker and this middleware both guard retries. This cache lock also
        # prevents an update/old worker overlap from applying the same change twice.
        lock_key = f'{cache_key}:lock'
        lock_token = secrets.token_urlsafe(18)
        lock_acquired = cache.add(lock_key, lock_token, timeout=300)
        if not lock_acquired:
            if cache.get(lock_key) is not None:
                for _ in range(20):
                    time.sleep(0.05)
                    cached = cache.get(cache_key)
                    if cached:
                        return replay(cached)
                    if cache.get(lock_key) is None:
                        break
                cached = cache.get(cache_key)
                if cached:
                    return replay(cached)
                if cache.get(lock_key) is not None:
                    return finish(JsonResponse(
                        {'detail': 'The offline operation is still processing; retry shortly.'},
                        status=503,
                    ))

        try:
            cached = cache.get(cache_key)
            if cached:
                return replay(cached)

            response = self.get_response(request)
            if response.status_code < 200 or response.status_code >= 300 or getattr(response, 'streaming', False):
                return finish(response)
            cache.set(
                cache_key,
                {
                    'etag': response.get('ETag'),
                    'plan_etag': response.get('X-AdventureLog-Plan-ETag'),
                    'fingerprint': fingerprint,
                },
                self.CACHE_TIMEOUT,
            )
            return finish(response)
        finally:
            if lock_acquired and cache.get(lock_key) == lock_token:
                cache.delete(lock_key)


class OverrideHostMiddleware:
    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        public_url = os.getenv('PUBLIC_URL', None)
        if public_url:
            # Extract host and scheme
            scheme, host = public_url.split("://")
            request.META['HTTP_HOST'] = host
            request.META['wsgi.url_scheme'] = scheme

            # Set X-Forwarded-Proto for Django
            request.META['HTTP_X_FORWARDED_PROTO'] = scheme

        response = self.get_response(request)
        return response
