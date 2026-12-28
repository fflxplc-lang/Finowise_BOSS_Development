"""Base fetcher class with common functionality."""

import asyncio
import logging
from abc import ABC, abstractmethod
from datetime import datetime
from typing import Any, Optional
from cachetools import TTLCache
from tenacity import retry, stop_after_attempt, wait_exponential, retry_if_exception
import httpx

from ..config import get_settings

logger = logging.getLogger(__name__)
settings = get_settings()


def _is_retryable_error(exc: BaseException) -> bool:
    """Retry only transient network/timeout errors, 429, and 5xx HTTP errors."""
    if isinstance(exc, (httpx.TimeoutException, httpx.NetworkError)):
        return True
    if isinstance(exc, httpx.HTTPStatusError):
        status = exc.response.status_code
        return status == 429 or status >= 500
    return False


class BaseFetcher(ABC):
    """Base class for all data fetchers with caching, retries, and rate limiting."""

    def __init__(self, cache_ttl: Optional[int] = None):
        self.cache = TTLCache(maxsize=1000, ttl=cache_ttl or settings.cache_ttl_seconds)
        self.client = httpx.AsyncClient(
            timeout=httpx.Timeout(settings.request_timeout_seconds),
            limits=httpx.Limits(max_connections=10, max_keepalive_connections=5),
        )
        self._rate_limit_semaphore: Optional[asyncio.Semaphore] = None

    @property
    @abstractmethod
    def rate_limit(self) -> int:
        """Requests per minute limit."""
        pass

    @property
    @abstractmethod
    def source_name(self) -> str:
        """Human-readable source name."""
        pass

    async def __aenter__(self):
        self._rate_limit_semaphore = asyncio.Semaphore(self.rate_limit)
        return self

    async def __aexit__(self, exc_type, exc_val, exc_tb):
        await self.client.aclose()

    async def _rate_limited_request(self, method: str, url: str, **kwargs) -> httpx.Response:
        """Make a rate-limited HTTP request with retries."""
        if not self._rate_limit_semaphore:
            self._rate_limit_semaphore = asyncio.Semaphore(self.rate_limit)

        async with self._rate_limit_semaphore:
            return await self._request_with_retry(method, url, **kwargs)

    @retry(
        wait=wait_exponential(multiplier=1, min=1, max=10),
        stop=stop_after_attempt(3),
        retry=retry_if_exception(_is_retryable_error),
        reraise=True,
    )
    async def _request_with_retry(self, method: str, url: str, **kwargs) -> httpx.Response:
        """Execute request with retry logic."""
        logger.debug(f"[{self.source_name}] {method} {url}")
        response = await self.client.request(method, url, **kwargs)
        response.raise_for_status()
        return response

    def _get_cache_key(self, method: str, *args, **kwargs) -> str:
        """Generate cache key from method and arguments."""
        import hashlib
        key_data = f"{method}:{args}:{sorted(kwargs.items())}"
        return hashlib.md5(key_data.encode()).hexdigest()

    async def get_cached_or_fetch(self, cache_key: str, fetch_func, *args, **kwargs) -> Any:
        """
        Get from cache or fetch and cache.

        For Quote/IndexQuote objects, adds is_cached flag, cache_age_seconds, and updates data_status to DELAYED.
        Returns a copy of cached Quote/IndexQuote to avoid mutating the cached object.
        """
        from ..models import Quote, IndexQuote, DataStatus
        import copy

        if cache_key in self.cache:
            logger.debug(f"[{self.source_name}] Cache hit: {cache_key}")
            cached_result = self.cache[cache_key]
            if isinstance(cached_result, (Quote, IndexQuote)):
                # Return a deep copy to avoid mutating cached objects
                cached_result = copy.deepcopy(cached_result)
                age = (datetime.now() - cached_result.retrieved_at).total_seconds()
                cached_result.is_cached = True
                cached_result.cache_age_seconds = age
                # Update data_status to DELAYED for cached data
                cached_result.data_status = DataStatus.DELAYED
                # Update timestamp to now (current cache retrieval time)
                cached_result.timestamp = datetime.now()
            return cached_result

        logger.debug(f"[{self.source_name}] Cache miss: {cache_key}")
        result = await fetch_func(*args, **kwargs)
        self.cache[cache_key] = result
        return result

    def clear_cache(self):
        """Clear the cache."""
        self.cache.clear()
        logger.info(f"[{self.source_name}] Cache cleared")