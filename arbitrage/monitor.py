from __future__ import annotations

import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from typing import Any

from .clients import OfficialExchangeClient, create_default_clients, normalize_pair
from .limits import ExchangeRequestError, RateLimitError
from .models import MARKETS, Quote
from .operations import (
    FUTURES_FUTURES,
    SPOT_FUTURES,
    SUPPORTED_OPERATIONS,
    routes_for_operation,
)
from .strategy import PersistentSpreadTracker, gross_spread_pct


class ArbitrageMonitor:
    """Coordena leitura pública, latência, cache e sinais persistentes."""

    def __init__(
        self,
        *,
        clients: dict[str, OfficialExchangeClient] | None = None,
        tracker: PersistentSpreadTracker | None = None,
        max_workers: int = 2,
        scan_cache_ttl_seconds: float = 10.0,
    ) -> None:
        if max_workers < 1:
            raise ValueError("max_workers deve ser positivo")
        self.clients = clients or create_default_clients()
        if set(self.clients) != {"bingx", "mexc"}:
            raise ValueError("A versão inicial requer exatamente BingX e MEXC")
        self.tracker = tracker or PersistentSpreadTracker()
        self._executor = ThreadPoolExecutor(
            max_workers=max_workers,
            thread_name_prefix="arbitrage-public-api",
        )
        self._lock = threading.RLock()
        self._scan_cache: dict[
            tuple[str, str], tuple[float, list[Quote]]
        ] = {}
        self._scan_cache_ttl = float(scan_cache_ttl_seconds)
        self._closed = False

    def close(self) -> None:
        with self._lock:
            if not self._closed:
                self._closed = True
                self._executor.shutdown(wait=True)

    @staticmethod
    def _fetch(client: OfficialExchangeClient, market: str, base: str) -> Quote:
        if market == "spot":
            return client.fetch_spot(base)
        if market == "futures":
            return client.fetch_futures(base)
        raise ValueError(f"Mercado inválido: {market}")

    def _fetch_pair(
        self, base: str
    ) -> tuple[dict[tuple[str, str], Quote], list[dict[str, object]]]:
        jobs: dict[Future[Quote], tuple[str, str]] = {}
        for exchange in ("bingx", "mexc"):
            for market in MARKETS:
                future = self._executor.submit(self._fetch, self.clients[exchange], market, base)
                jobs[future] = (exchange, market)
        quotes: dict[tuple[str, str], Quote] = {}
        errors: list[dict[str, object]] = []
        for future in as_completed(jobs):
            exchange, market = jobs[future]
            try:
                quotes[(exchange, market)] = future.result()
            except RateLimitError as exc:
                error = exc.to_dict()
                error["market"] = market
                errors.append(error)
            except ExchangeRequestError as exc:
                error = exc.to_dict()
                error["market"] = market
                errors.append(error)
            except Exception as exc:  # erro de parse/validação deve ser visível
                errors.append(
                    {
                        "type": "data_error",
                        "exchange": exchange,
                        "market": market,
                        "message": str(exc),
                    }
                )
        return quotes, errors

    @staticmethod
    def _error_market(error: dict[str, object]) -> str | None:
        if error.get("market") in MARKETS:
            return str(error["market"])
        endpoint = str(error.get("endpoint", ""))
        if "contract" in endpoint or "swap" in endpoint or "premium" in endpoint:
            return "futures"
        return None

    def snapshot(self, pair: str) -> dict[str, object]:
        base, quote_currency = normalize_pair(pair)
        with self._lock:
            if self._closed:
                raise RuntimeError("Monitor já foi encerrado")
            quotes, errors = self._fetch_pair(base)
            errors_by_market: dict[str, list[dict[str, object]]] = {
                market: [] for market in MARKETS
            }
            for error in errors:
                market = self._error_market(error)
                if market is not None:
                    errors_by_market[market].append(error)
                else:
                    for candidate in MARKETS:
                        errors_by_market[candidate].append(error)

            operations: dict[str, object] = {}
            for operation in SUPPORTED_OPERATIONS:
                routes = routes_for_operation(operation)
                required = {
                    (route[0], route[2]) for route in routes
                } | {
                    (route[1], route[3]) for route in routes
                }
                available = all(key in quotes for key in required)
                route_signals: list[dict[str, object]] = []
                if available:
                    for buy_exchange, sell_exchange, buy_market, sell_market in routes:
                        buy = quotes[(buy_exchange, buy_market)]
                        sell = quotes[(sell_exchange, sell_market)]
                        signal = self.tracker.evaluate(
                            base=base,
                            operation=operation,
                            buy_exchange=buy_exchange,
                            sell_exchange=sell_exchange,
                            buy=buy,
                            sell=sell,
                        )
                        signal["buy_quote"] = buy.to_dict()
                        signal["sell_quote"] = sell.to_dict()
                        route_signals.append(signal)
                else:
                    # Sem todas as legs necessárias, não há como afirmar
                    # persistência para este tipo de operação.
                    self.tracker.invalidate(base=base, operation=operation)
                operations[operation] = {
                    "label": (
                        "Futuros × Futuros"
                        if operation == FUTURES_FUTURES
                        else "Spot → Futuros"
                    ),
                    "available": available,
                    "routes": route_signals,
                }

            market_results: dict[str, object] = {}
            for market in MARKETS:
                market_quotes = {
                    exchange: quote
                    for (exchange, quote_market), quote in quotes.items()
                    if quote_market == market
                }
                market_results[market] = {
                    "quotes": {
                        exchange: quote.to_dict()
                        for exchange, quote in market_quotes.items()
                    },
                    "errors": errors_by_market[market],
                }

            return {
                "moeda": base,
                "base": base,
                "quote": quote_currency,
                "generated_at": datetime.now(timezone.utc).isoformat(),
                "mode": "dry-run",
                "orders_enabled": False,
                "strategy": {
                    "min_spread_pct": float(self.tracker.min_spread_pct),
                    "persistence_seconds": self.tracker.persistence_seconds,
                    "max_latency_ms": self.tracker.max_latency_ms,
                    "operations": list(SUPPORTED_OPERATIONS),
                    "same_market_only": False,
                    "spot_spot_included": False,
                },
                "execution": {
                    "enabled": False,
                    "reason": "Somente monitoramento e revisão; nenhuma ordem real é enviada.",
                },
                "operations": operations,
                "markets": market_results,
                "errors": errors,
                "latency_ms": {
                    f"{exchange}_{market}": quote.latency_ms
                    for (exchange, market), quote in quotes.items()
                    if quote.latency_ms is not None
                },
                "rate_limits": {
                    exchange: client.rate_limit_snapshot()
                    for exchange, client in self.clients.items()
                },
            }

    def _scan_quotes(
        self, required_markets: set[str]
    ) -> dict[tuple[str, str], list[Quote]]:
        required = {
            (exchange, market)
            for exchange in ("bingx", "mexc")
            for market in required_markets
        }
        now = time.monotonic()
        result: dict[tuple[str, str], list[Quote]] = {}
        jobs: dict[Future[list[Quote]], tuple[str, str]] = {}
        for key in required:
            cached = self._scan_cache.get(key)
            if cached is not None and now - cached[0] <= self._scan_cache_ttl:
                result[key] = cached[1]
                continue
            exchange, market = key
            jobs[self._executor.submit(self.clients[exchange].fetch_all, market)] = key

        errors: list[dict[str, object]] = []
        for future in as_completed(jobs):
            key = jobs[future]
            exchange, market = key
            try:
                quotes = future.result()
                result[key] = quotes
                self._scan_cache[key] = (time.monotonic(), quotes)
            except RateLimitError as exc:
                error = exc.to_dict()
                error["market"] = market
                errors.append(error)
            except ExchangeRequestError as exc:
                error = exc.to_dict()
                error["market"] = market
                errors.append(error)
            except Exception as exc:
                errors.append(
                    {
                        "type": "data_error",
                        "exchange": exchange,
                        "market": market,
                        "message": str(exc),
                    }
                )
        if len(result) != len(required):
            if errors:
                first = errors[0]
                if first.get("type") == "rate_limit":
                    raise RateLimitError(
                        str(first.get("exchange", "exchange")),
                        str(first.get("endpoint", "scan")),
                        str(first.get("message", "Falha na varredura")),
                        float(first.get("retry_after") or 10),
                    )
                raise ExchangeRequestError(
                    str(first.get("exchange", "exchange")),
                    str(first.get("endpoint", "scan")),
                    str(first.get("message", "Falha na varredura")),
                )
            raise ExchangeRequestError("exchange", "scan", "Varredura incompleta")
        return result

    def scan(
        self,
        operation: str,
        *,
        base: str | None = None,
        limit: int = 20,
    ) -> dict[str, object]:
        """Varredura agregada para Futuros/Futuros ou Spot→Futuros."""
        if operation not in SUPPORTED_OPERATIONS:
            raise ValueError("Operação deve ser futures_futures ou spot_futures")
        if base is not None:
            base, _ = normalize_pair(base)
        limit = max(1, min(int(limit), 100))
        required_markets = {
            market
            for route in routes_for_operation(operation)
            for market in (route[2], route[3])
        }
        with self._lock:
            if self._closed:
                raise RuntimeError("Monitor já foi encerrado")
            all_quotes = self._scan_quotes(required_markets)
            by_leg = {
                key: {
                    quote.base: quote
                    for quote in quotes
                    if quote.quote_currency == "USDT"
                    and (base is None or quote.base == base)
                }
                for key, quotes in all_quotes.items()
            }
            candidates: list[dict[str, object]] = []
            for buy_exchange, sell_exchange, buy_market, sell_market in routes_for_operation(operation):
                buy_quotes = by_leg[(buy_exchange, buy_market)]
                sell_quotes = by_leg[(sell_exchange, sell_market)]
                for asset in set(buy_quotes) & set(sell_quotes):
                    buy = buy_quotes[asset]
                    sell = sell_quotes[asset]
                    spread = gross_spread_pct(buy, sell)
                    if spread < self.tracker.min_spread_pct:
                        continue
                    candidates.append(
                        {
                            "base": asset,
                            "operation": operation,
                            "buy_exchange": buy_exchange,
                            "sell_exchange": sell_exchange,
                            "buy_market": buy_market,
                            "sell_market": sell_market,
                            "gross_spread_pct": float(spread),
                            "candidate": True,
                            "persistent": False,
                            "execution_ready": False,
                            "buy_quote": buy.to_dict(),
                            "sell_quote": sell.to_dict(),
                        }
                    )
            candidates.sort(key=lambda item: float(item["gross_spread_pct"]), reverse=True)
            return {
                "operation": operation,
                "base": base,
                "mode": "dry-run",
                "candidate_scan": True,
                "persistence_required": True,
                "candidates": candidates[:limit],
                "quotes_count": {
                    f"{exchange}_{market}": len(quotes)
                    for (exchange, market), quotes in all_quotes.items()
                },
                "errors": [],
                "rate_limits": {
                    exchange: client.rate_limit_snapshot()
                    for exchange, client in self.clients.items()
                },
            }
