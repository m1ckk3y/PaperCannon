"""Abstract exchange connector and shared HTTP plumbing.

Every exchange is wrapped in an :class:`ExchangeConnector` exposing the same
async surface to the rest of the code base:

- ``get_ticker`` / ``get_orderbook`` / ``get_balances`` (REST)
- ``watch_ticks`` (WebSocket where supported, otherwise an asyncio polling loop)

Connectors must be resilient: transient HTTP errors are retried with
exponential backoff, and when data cannot be refreshed it is marked *stale*
rather than raising and killing the event loop.
"""

from __future__ import annotations

import asyncio
import logging
import time
from abc import ABC, abstractmethod
from decimal import Decimal
from typing import Awaitable, Callable, Hashable

import httpx

from ..config import ExchangeConfig
from ..schemas import OrderBook, Tick

logger = logging.getLogger(__name__)

#: Callback type used by ``watch_ticks``.
TickCallback = Callable[[Tick], Awaitable[None] | None]


class ExchangeConnector(ABC):
    """Abstract base for an exchange connector.

    Subclasses set ``name`` and implement the three REST methods, plus
    ``_subscribe_ticks`` for streaming. Prices/volumes are ``Decimal``.
    """

    name: str = ""

    def __init__(self, config: ExchangeConfig | None = None) -> None:
        self.config = config or ExchangeConfig(name=self.name)
        self.name = self.config.name
        #: Snapshot of the last-seen tick per (symbol), used for staleness.
        self._ticks: dict[str, Tick] = {}
        self._http = httpx.AsyncClient(
            timeout=httpx.Timeout(self.config.timeout),
            follow_redirects=True,
        )
        self._closed = False
        #: (exchange, symbol, error, message) tuples already logged at WARNING,
        #: so a permanently-unlisted market warns once instead of every second.
        self._logged_failures: set[tuple[str, str, str, str]] = set()

    # ------------------------------------------------------------------ #
    # Public surface
    # ------------------------------------------------------------------ #
    @property
    def fees(self) -> tuple[Decimal, Decimal]:
        """Return ``(maker_fee, taker_fee)`` as fractions."""
        return (self.config.maker_fee, self.config.taker_fee)

    @property
    def maker_fee(self) -> Decimal:
        return self.config.maker_fee

    @property
    def taker_fee(self) -> Decimal:
        return self.config.taker_fee

    @abstractmethod
    async def get_ticker(self, symbol: str) -> Tick:
        """Fetch the latest ticker for a canonical *symbol*."""

    @abstractmethod
    async def get_orderbook(self, symbol: str, depth: int = 5) -> OrderBook:
        """Fetch a depth-limited orderbook for a canonical *symbol*."""

    async def get_balances(self) -> dict[str, Decimal]:
        """Return available balances keyed by asset.

        Public-only connectors cannot fetch balances and return an empty dict.
        """
        return {}

    async def watch_ticks(
        self,
        symbols: list[str] | Callable[[], list[str]],
        callback: TickCallback,
        *,
        poll_interval: float | None = None,
    ) -> None:
        """Stream tick updates for *symbols* to *callback*.

        ``symbols`` may be a static list or a zero-arg callable returning the
        current list; the callable form lets the watch list change at runtime
        (each polling round re-reads it).

        Defaults to a polling loop; subclasses that support WebSocket should
        override :meth:`_subscribe_ticks`. This coroutine blocks until the
        connector is closed, so callers should schedule it as a task.
        """
        interval = poll_interval or 1.0
        while not self._closed:
            current = symbols() if callable(symbols) else symbols
            for symbol in current:
                try:
                    tick = await self.get_ticker(symbol)
                    self._ticks[symbol] = tick
                    if callback is not None:
                        result = callback(tick)
                        if asyncio.iscoroutine(result):
                            await result
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # noqa: BLE001 — isolate one symbol's failure
                    # "market not listed" is a permanent condition, not an
                    # incident: warning every second produced 1,271 identical
                    # lines in 20 minutes and buried real errors. Log it once
                    # per (exchange, symbol, reason) at WARNING, then drop to
                    # debug — poll failures that persist stay visible at a
                    # glance without flooding the file.
                    key = (self.name, symbol, type(exc).__name__, str(exc))
                    # Cap the set: the key embeds the exception text, so a
                    # flapping endpoint could grow it without bound in a
                    # long-lived daemon.
                    if len(self._logged_failures) >= 1000:
                        self._logged_failures.clear()
                    if key not in self._logged_failures:
                        self._logged_failures.add(key)
                        logger.warning(
                            "polling ticker %s on %s failed: %s",
                            symbol, self.name, exc,
                        )
                    else:
                        logger.debug(
                            "polling ticker %s on %s still failing: %s",
                            symbol, self.name, exc,
                        )
            await asyncio.sleep(interval)

    def is_stale(self, symbol: str) -> bool:
        """Return True if the cached tick for *symbol* is older than allowed."""
        tick = self._ticks.get(symbol)
        if tick is None:
            return True
        from ..config import get_settings

        age = (time.time() - tick.ts.timestamp())
        return age > get_settings().stale_after

    # ------------------------------------------------------------------ #
    # HTTP helpers with retry / backoff
    # ------------------------------------------------------------------ #
    async def _request(
        self,
        method: str,
        url: str,
        *,
        params: dict | None = None,
        json: dict | None = None,
        headers: dict | None = None,
    ) -> httpx.Response:
        """Perform an HTTP request with exponential-backoff retries.

        Raises ``httpx.HTTPError`` after exhausting retries; transient statuses
        (429, 5xx) and network errors are retried. A permanent 4xx (400/403/404)
        is raised immediately — retrying a wrong symbol or a delisted market
        only burns the rate-limit budget and adds ~3.5 s of latency per poll.
        """
        last_exc: Exception | None = None
        for attempt in range(self.config.max_retries + 1):
            try:
                resp = await self._http.request(
                    method, url, params=params, json=json, headers=headers
                )
                if resp.status_code in (429, 500, 502, 503, 504):
                    raise httpx.HTTPStatusError(
                        "transient status", request=resp.request, response=resp
                    )
                resp.raise_for_status()
                return resp
            except httpx.HTTPStatusError as exc:
                # Only transient statuses are worth retrying.
                if exc.response.status_code not in (429, 500, 502, 503, 504):
                    raise
                last_exc = exc
            except httpx.HTTPError as exc:
                last_exc = exc
            if attempt >= self.config.max_retries:
                break
            delay = self.config.retry_base_delay * (2 ** attempt)
            logger.debug(
                "%s request failed (attempt %d/%d): %s; retrying in %.2fs",
                self.name, attempt + 1, self.config.max_retries + 1,
                last_exc, delay,
            )
            await asyncio.sleep(delay)
        raise last_exc  # type: ignore[misc]

    async def _get_json(
        self, url: str, *, params: dict | None = None, headers: dict | None = None
    ) -> dict | list:
        """GET and parse the JSON body (returns dict or list)."""
        resp = await self._request("GET", url, params=params, headers=headers)
        return resp.json()

    async def close(self) -> None:
        """Shut down the connector and its HTTP client."""
        self._closed = True
        await self._http.aclose()