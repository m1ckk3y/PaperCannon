"""Canonical symbol handling and exchange-specific symbol mapping.

A *canonical* symbol uses the base/quote form with a slash, e.g. ``BTC/USDT``.
Each exchange addresses the same market with its own convention:

- Kraken: slash form with common asset names, e.g. ``BTC/USDT`` (USDT pairs
  are listed natively; Bitcoin's historical ``XBT`` altname is accepted only
  without a slash, e.g. ``XBTUSD``).
- Gate.io: underscore form, e.g. ``BTC_USDT``.
- SafeTrade: lowercase run-on form, e.g. ``pearlusdt`` (Peatio-style).

This module provides a bidirectional mapping so the rest of the code base
works with canonical symbols and each connector translates at the boundary.
"""

from __future__ import annotations

from dataclasses import dataclass

#: Mapping from a canonical base asset to a specific exchange's spelling.
#: ``None`` means the asset is not supported on that exchange (yet).
BASE_OVERLAY: dict[str, dict[str, str]] = {
    # canonical base -> {exchange name -> exchange symbol}
    # Note: Kraken's REST API accepts "BTC/USDT"-style slash pairs natively;
    # its historical "XBT" altname is honored only WITHOUT a slash.
    "BTC": {"kraken": "BTC", "gate": "BTC", "lbank": "BTC", "bigone": "BTC"},
    "ETH": {"kraken": "ETH", "gate": "ETH", "lbank": "ETH", "bigone": "ETH"},
    "SOL": {"kraken": "SOL", "gate": "SOL", "lbank": "SOL", "bigone": "SOL"},
}

#: Exchange-specific quote spellings.
#: Empty on purpose: Kraken, Gate and SafeTrade all list native USDT markets,
#: so the canonical ``USDT`` quote maps to itself on every exchange. (A legacy
#: USDT->USD translation for Kraken was removed — it silently pointed pairs at
#: USD-quoted markets, and breaks tokens like PEARL that only have USD there.)
QUOTE_OVERLAY: dict[str, dict[str, str]] = {}

#: Separator each exchange uses to join base and quote (``""`` = run-on).
EXCHANGE_SEPARATOR: dict[str, str] = {
    "kraken": "/",
    "gate": "_",
    "safetrade": "",
    "lbank": "_",
    "bigone": "-",
    # Bybit joins base+quote with nothing: BTCUSDT.
    "bybit": "",
}

#: Exchanges whose pair tokens are rendered lowercase.
EXCHANGE_LOWERCASE: set[str] = {"safetrade", "lbank"}


@dataclass(frozen=True)
class CanonicalSymbol:
    """A parsed canonical symbol."""

    base: str
    quote: str

    @property
    def canonical(self) -> str:
        return f"{self.base}/{self.quote}"


KNOWN_QUOTES: tuple[str, ...] = ("USDT", "USDC", "USD", "BTC", "ETH")


def parse(symbol: str) -> CanonicalSymbol:
    """Parse a canonical ``BASE/QUOTE`` symbol.

    Raises ``ValueError`` if the symbol has no slash or empty parts.
    """
    if "/" not in symbol:
        raise ValueError(f"canonical symbol must contain '/': {symbol!r}")
    base, quote = symbol.split("/", 1)
    base, quote = base.strip().upper(), quote.strip().upper()
    if not base or not quote:
        raise ValueError(f"invalid canonical symbol: {symbol!r}")
    # Tokens end up in POST/GET URLs (SafeTrade, BigONE), so anything outside
    # alphanumerics is a path-injection vector: 'X/../../Y' must not survive.
    if not (base.isalnum() and quote.isalnum()):
        raise ValueError(f"invalid symbol tokens: {symbol!r}")
    return CanonicalSymbol(base=base, quote=quote)


def to_exchange(symbol: str, exchange: str) -> str:
    """Translate a canonical symbol to the given exchange's format.

    Example::

        to_exchange("BTC/USDT", "kraken")    -> "BTC/USDT"
        to_exchange("BTC/USDT", "gate")      -> "BTC_USDT"
        to_exchange("PEARL/USDT", "safetrade") -> "pearlusdt"
    """
    canon = parse(symbol)
    separator = EXCHANGE_SEPARATOR.get(exchange, "_")

    base = BASE_OVERLAY.get(canon.base, {}).get(exchange, canon.base)
    quote = QUOTE_OVERLAY.get(canon.quote, {}).get(exchange, canon.quote)

    pair = f"{base}{separator}{quote}"
    if exchange in EXCHANGE_LOWERCASE:
        pair = pair.lower()
    return pair


def from_exchange(symbol: str, exchange: str) -> str:
    """Translate an exchange-specific symbol back to the canonical form."""
    separator = EXCHANGE_SEPARATOR.get(exchange, "_")
    if not separator:
        # Run-on venues (SafeTrade, Bybit) cannot be split without a quote
        # table; splitting on '' raises "empty separator".
        raise ValueError(
            f"cannot parse run-on exchange symbol {symbol!r} for {exchange!r}"
        )
    if separator in symbol:
        base, quote = symbol.split(separator, 1)
    else:
        raise ValueError(f"cannot parse exchange symbol {symbol!r} for {exchange!r}")

    base, quote = base.strip().upper(), quote.strip().upper()

    # Reverse lookups.
    canonical_base = base
    for canon, overlay in BASE_OVERLAY.items():
        if overlay.get(exchange) == base:
            canonical_base = canon
            break
    canonical_quote = quote
    for canon, overlay in QUOTE_OVERLAY.items():
        if overlay.get(exchange) == quote:
            canonical_quote = canon
            break

    return f"{canonical_base}/{canonical_quote}"


#: Canonical pairs enabled out of the box (BTC, ETH, SOL against USDT).
DEFAULT_SYMBOLS: list[str] = ["BTC/USDT", "ETH/USDT", "SOL/USDT"]


def exchange_symbols(symbols: list[str], exchange: str) -> list[str]:
    """Translate a list of canonical symbols to one exchange's format."""
    return [to_exchange(s, exchange) for s in symbols]


def normalize(symbol: str) -> str:
    """Canonicalize a user-supplied symbol string.

    Accepts ``BTC/USDT``, ``btc/usdt``, ``BTC-USDT``, ``BTC_USDT`` and plain
    ``BTCUSDT`` (split after 2-4 leading letters) and returns the canonical
    ``BASE/QUOTE`` form. Raises ``ValueError`` when the input can't be parsed.
    """
    raw = symbol.strip().upper()
    if not raw:
        raise ValueError("empty symbol")

    # Slash / dash / underscore separators.
    for sep in ("/", "-", "_"):
        if sep in raw:
            base, quote = raw.split(sep, 1)
            break
    else:
        # Split a run-on like "BTCUSDT" on a KNOWN quote suffix. A greedy
        # "first 3 letters" split mangled bases longer than 3 characters:
        # normalize('PEARLUSDT') returned 'PEA/RLUSDT'.
        base = quote = ""
        for q in sorted(KNOWN_QUOTES, key=len, reverse=True):
            if raw.endswith(q) and len(raw) > len(q):
                base, quote = raw[: -len(q)], q
                break
        if not base or not quote:
            raise ValueError(f"cannot parse symbol {symbol!r}")

    base, quote = base.strip(), quote.strip()
    if not base or not quote:
        raise ValueError(f"cannot parse symbol {symbol!r}")
    # Tokens must be alphanumeric (assets may contain digits, e.g. 1INCH,
    # 1000SATS); anything else is rejected.
    if not (base.isalnum() and quote.isalnum()):
        raise ValueError(
            f"invalid symbol {symbol!r}: only letters and digits are allowed"
        )
    # Pass through the canonical parser for a final validation.
    return parse(f"{base}/{quote}").canonical