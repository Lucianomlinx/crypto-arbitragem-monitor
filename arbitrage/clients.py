from __future__ import annotations

import json
import re
import time
from dataclasses import dataclass, replace
from decimal import Decimal
from typing import Any, Callable, Mapping
from urllib import error as urllib_error
from urllib import parse as urllib_parse
from urllib import request as urllib_request

from .limits import (
    Budget,
    ExchangeRequestError,
    PermissionError,
    RateLimiter,
    RateLimitError,
    backoff_with_jitter,
    retry_after_seconds,
)
from .models import Quote, decimal_value, optional_decimal


class TransportError(Exception):
    pass


@dataclass(frozen=True)
class HttpResult:
    status: int
    headers: Mapping[str, str]
    body: bytes


class UrllibTransport:
    """Transporte HTTP pequeno e injectable para testes com mocks."""

    def get(self, url: str, *, timeout: float) -> HttpResult:
        req = urllib_request.Request(
            url,
            headers={"Accept": "application/json", "User-Agent": "crypto-arbitragem-monitor/2.0"},
            method="GET",
        )
        try:
            with urllib_request.urlopen(req, timeout=timeout) as response:
                return HttpResult(
                    status=response.status,
                    headers=dict(response.headers.items()),
                    body=response.read(),
                )
        except urllib_error.HTTPError as exc:
            return HttpResult(
                status=exc.code,
                headers=dict(exc.headers.items()) if exc.headers else {},
                body=exc.read(),
            )
        except (urllib_error.URLError, TimeoutError, OSError) as exc:
            raise TransportError(str(exc)) from exc


@dataclass(frozen=True)
class EndpointPolicy:
    key: str
    path: str
    costs: Mapping[str, float]
    block_budget: str
    min_interval_seconds: float = 1.0
    documented_limit: str = ""
    weight_basis: str = "official"


def normalize_pair(value: str) -> tuple[str, str]:
    """Aceita BTC, BTC/USDT, BTC-USDT, BTC_USDT e BTC/USDT:USDT."""
    raw = value.strip().upper()
    if not raw or len(raw) > 50 or not re.fullmatch(r"[A-Z0-9/_:-]+", raw):
        raise ValueError("Informe uma moeda/base válida, por exemplo BTC")
    quote = "USDT"
    if "/" in raw:
        base, right = raw.split("/", 1)
        quote = right.split(":", 1)[0]
    elif "-" in raw:
        base, quote = raw.split("-", 1)
    elif "_" in raw:
        base, quote = raw.split("_", 1)
    elif raw.endswith("USDT") and len(raw) > 4:
        base = raw[:-4]
    else:
        base = raw
    if quote != "USDT":
        raise ValueError("Esta versão inicial suporta somente cotação USDT")
    if not re.fullmatch(r"[A-Z0-9]{1,20}", base) or base == "USDT":
        raise ValueError("Moeda/base inválida")
    return base, quote


def symbol_for(exchange: str, market: str, base: str, quote_currency: str = "USDT") -> str:
    base, quote_currency = normalize_pair(f"{base}/{quote_currency}")
    if exchange == "mexc":
        return f"{base}{quote_currency}" if market == "spot" else f"{base}_{quote_currency}"
    if exchange == "bingx":
        return f"{base}-{quote_currency}"
    raise ValueError(f"Exchange não suportada: {exchange}")


def split_symbol(symbol: str) -> tuple[str, str]:
    raw = symbol.strip().upper().split(":", 1)[0]
    for separator in ("/", "-", "_"):
        if separator in raw:
            parts = raw.split(separator)
            if len(parts) >= 2 and all(parts):
                return parts[0], parts[-1]
    for quote in ("USDT", "USDC", "USDS", "USD1", "BRL", "BTC", "ETH", "BNB", "USD"):
        if raw.endswith(quote) and len(raw) > len(quote):
            return raw[: -len(quote)], quote
    raise ValueError(f"Não foi possível interpretar o símbolo {symbol!r}")


def _header(result: HttpResult, name: str) -> str | None:
    for key, value in result.headers.items():
        if key.lower() == name.lower():
            return value
    return None


def _payload_rows(payload: Any) -> list[dict[str, Any]]:
    data = payload.get("data", payload) if isinstance(payload, dict) else payload
    if isinstance(data, dict) and "symbols" in data:
        data = data["symbols"]
    if isinstance(data, dict):
        # Alguns respostas traz outro envelope; envelopes desconhecidos são
        # recusados para evitar ler campos de uma resposta errada.
        if "symbol" not in data and "data" in data:
            return _payload_rows(data)
        return [data]
    if isinstance(data, list):
        return [row for row in data if isinstance(row, dict)]
    raise ValueError("Resposta da exchange não contém tickers")


def _timestamp(row: Mapping[str, Any], payload: Mapping[str, Any] | None = None) -> int | None:
    value = row.get("closeTime") or row.get("time") or row.get("updateTime")
    if value is None and payload is not None:
        value = payload.get("timestamp")
    if value is None:
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


class OfficialExchangeClient:
    """Cliente REST público oficial, sem credenciais e sem ordens."""

    def __init__(
        self,
        *,
        exchange: str,
        base_url: str,
        limiter: RateLimiter,
        policies: Mapping[tuple[str, str], EndpointPolicy],
        transport: Any = None,
        timeout: float = 5.0,
        include_funding: bool = True,
    ) -> None:
        self.exchange = exchange
        self.base_url = base_url.rstrip("/")
        self.limiter = limiter
        self.policies = dict(policies)
        self.transport = transport or UrllibTransport()
        self.timeout = timeout
        self.include_funding = include_funding
        self._rate_limit_failures: dict[str, int] = {}

    def _next_rate_limit(
        self,
        policy: EndpointPolicy,
        *,
        explicit_retry: float | None,
        message: str,
        instant_throttling: bool = False,
    ) -> float:
        if explicit_retry is not None:
            self._rate_limit_failures[policy.key] = 0
            return explicit_retry
        if instant_throttling:
            attempt = self._rate_limit_failures.get(policy.key, 0) + 1
            self._rate_limit_failures[policy.key] = attempt
            return backoff_with_jitter(attempt)
        # MEXC orienta parar após 429; sem header usa a janela documentada,
        # em vez de fazer uma nova tentativa imediata.
        self._rate_limit_failures[policy.key] = 0
        return 10.0

    def _rate_limit_error(
        self,
        policy: EndpointPolicy,
        message: str,
        *,
        explicit_retry: float | None = None,
        instant_throttling: bool = False,
    ) -> RateLimitError:
        retry = self._next_rate_limit(
            policy,
            explicit_retry=explicit_retry,
            message=message,
            instant_throttling=instant_throttling,
        )
        if (
            self.exchange == "bingx"
            and explicit_retry is None
            and not instant_throttling
            and retry <= 10.0
        ):
            # Sem header e sem indicação de throttling instantâneo, não é
            # seguro assumir uma espera curta: usa o teto documentado de 300s.
            retry = 300.0
        # O limite pode indicar esgotamento do pool compartilhado/IP também.
        # Bloqueia todos os orçamentos usados pelo endpoint, não só o local.
        budget_names = set(policy.costs) | {policy.block_budget}
        for budget_name in budget_names:
            self.limiter.block(budget_name, retry, message)
        return RateLimitError(self.exchange, policy.path, message, retry)

    def _business_error(
        self,
        policy: EndpointPolicy,
        payload: Mapping[str, Any],
        *,
        latency_ms: float,
        retry_header: float | None = None,
    ) -> None:
        if not isinstance(payload, dict):
            return
        code = payload.get("code")
        success = payload.get("success")
        is_error = success is False or (
            code is not None and str(code) not in ("0", "200")
        )
        if not is_error:
            return
        message = str(
            payload.get("message")
            or payload.get("msg")
            or payload.get("error")
            or "Erro de negócio da exchange"
        )
        numeric_code: int | str | None = code
        try:
            numeric_code = int(code) if code is not None else None
        except (TypeError, ValueError):
            pass
        retry_match = re.search(r"\(in\s+([0-9]+(?:\.[0-9]+)?)\s*s\)", message, re.I)
        retry = retry_header or (float(retry_match.group(1)) if retry_match else None)
        rate_code = numeric_code in (100410, 510)
        if rate_code:
            instant = "too many requests" in message.lower() and retry is None
            raise self._rate_limit_error(
                policy,
                message,
                explicit_retry=retry,
                instant_throttling=instant,
            )
        if numeric_code in (511,):
            raise PermissionError(
                self.exchange,
                policy.path,
                message,
                code=numeric_code,
                latency_ms=latency_ms,
            )
        raise ExchangeRequestError(
            self.exchange,
            policy.path,
            message,
            code=numeric_code,
            retry_after=retry,
            latency_ms=latency_ms,
        )

    def _get_json(
        self,
        policy: EndpointPolicy,
        params: Mapping[str, str] | None = None,
    ) -> tuple[Any, float]:
        self.limiter.acquire(
            policy.costs,
            key=policy.key,
            min_interval_seconds=policy.min_interval_seconds,
        )
        url = self.base_url + policy.path
        if params:
            url += "?" + urllib_parse.urlencode(params)
        started = time.perf_counter()
        try:
            result = self.transport.get(url, timeout=self.timeout)
        except TransportError as exc:
            latency = (time.perf_counter() - started) * 1000
            raise ExchangeRequestError(
                self.exchange,
                policy.path,
                f"Falha de transporte: {exc}",
                latency_ms=latency,
            ) from exc
        latency_ms = (time.perf_counter() - started) * 1000
        retry_header = retry_after_seconds(_header(result, "Retry-After"))
        if result.status in (418, 429):
            message = f"HTTP {result.status}: limite de requisições da exchange"
            raise self._rate_limit_error(
                policy,
                message,
                explicit_retry=retry_header,
            )
        if result.status == 403 and retry_header is not None:
            raise self._rate_limit_error(
                policy,
                "HTTP 403: bloqueio/WAF com Retry-After",
                explicit_retry=retry_header,
            )
        if result.status >= 400:
            raise ExchangeRequestError(
                self.exchange,
                policy.path,
                f"HTTP {result.status}: {result.body[:300]!r}",
                status=result.status,
                retry_after=retry_header,
                latency_ms=latency_ms,
            )
        try:
            payload = json.loads(result.body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ExchangeRequestError(
                self.exchange,
                policy.path,
                "Resposta JSON inválida",
                status=result.status,
                latency_ms=latency_ms,
            ) from exc
        self._business_error(
            policy,
            payload,
            latency_ms=latency_ms,
            retry_header=retry_header,
        )
        self._rate_limit_failures[policy.key] = 0
        return payload, latency_ms

    def _parse_row(
        self,
        row: Mapping[str, Any],
        *,
        market: str,
        base: str,
        quote_currency: str,
        latency_ms: float,
        payload: Mapping[str, Any] | None = None,
    ) -> Quote:
        if self.exchange == "mexc" and market == "spot":
            bid = decimal_value(row.get("bidPrice"), "bidPrice")
            ask = decimal_value(row.get("askPrice"), "askPrice")
            bid_qty = optional_decimal(row.get("bidQty"), "bidQty")
            ask_qty = optional_decimal(row.get("askQty"), "askQty")
            last = optional_decimal(row.get("lastPrice"), "lastPrice")
            funding = None
            funding_interval = None
            quantity_unit = "base"
        elif self.exchange == "mexc" and market == "futures":
            bid = decimal_value(row.get("bid1"), "bid1")
            ask = decimal_value(row.get("ask1"), "ask1")
            bid_qty = None
            ask_qty = None
            last = optional_decimal(row.get("lastPrice"), "lastPrice")
            funding = optional_decimal(row.get("fundingRate"), "fundingRate")
            funding_interval = row.get("fundingIntervalHours")
            quantity_unit = "contracts"
        elif self.exchange == "bingx":
            bid = decimal_value(row.get("bidPrice"), "bidPrice")
            ask = decimal_value(row.get("askPrice"), "askPrice")
            bid_qty = optional_decimal(row.get("bidQty"), "bidQty")
            ask_qty = optional_decimal(row.get("askQty"), "askQty")
            last = optional_decimal(row.get("lastPrice"), "lastPrice")
            funding = None
            funding_interval = None
            quantity_unit = "base" if market == "spot" else "contracts"
        else:
            raise ValueError(f"Combinação inválida: {self.exchange}/{market}")
        try:
            interval = int(funding_interval) if funding_interval is not None else None
        except (TypeError, ValueError):
            interval = None
        symbol = str(row.get("symbol") or symbol_for(self.exchange, market, base, quote_currency))
        return Quote(
            exchange=self.exchange,
            market=market,
            base=base,
            quote_currency=quote_currency,
            symbol=symbol,
            bid=bid,
            ask=ask,
            bid_quantity=bid_qty,
            ask_quantity=ask_qty,
            quantity_unit=quantity_unit,
            last_price=last,
            funding_rate=funding,
            funding_interval_hours=interval,
            server_timestamp_ms=_timestamp(row, payload),
            latency_ms=latency_ms,
        )

    def fetch_spot(self, base: str, quote_currency: str = "USDT") -> Quote:
        return self._fetch_single("spot", base, quote_currency)

    def fetch_futures(self, base: str, quote_currency: str = "USDT") -> Quote:
        return self._fetch_single("futures", base, quote_currency)

    def _fetch_single(self, market: str, base: str, quote_currency: str) -> Quote:
        base, quote_currency = normalize_pair(f"{base}/{quote_currency}")
        policy = self.policies[(market, "single")]
        symbol = symbol_for(self.exchange, market, base, quote_currency)
        payload, latency = self._get_json(policy, {"symbol": symbol})
        rows = _payload_rows(payload)
        row = next(
            (
                item
                for item in rows
                if str(item.get("symbol", "")).upper() == symbol.upper()
            ),
            rows[0] if len(rows) == 1 else None,
        )
        if row is None:
            raise ExchangeRequestError(
                self.exchange,
                policy.path,
                f"Par {symbol} não retornado",
                code="not_found",
                latency_ms=latency,
            )
        quote = self._parse_row(
            row,
            market=market,
            base=base,
            quote_currency=quote_currency,
            latency_ms=latency,
            payload=payload if isinstance(payload, dict) else None,
        )
        if (
            self.exchange == "bingx"
            and market == "futures"
            and self.include_funding
        ):
            funding_policy = self.policies[(market, "premium")]
            funding_payload, funding_latency = self._get_json(
                funding_policy, {"symbol": symbol}
            )
            funding_rows = _payload_rows(funding_payload)
            funding_row = next(
                (
                    item
                    for item in funding_rows
                    if str(item.get("symbol", "")).upper() == symbol.upper()
                ),
                funding_rows[0] if len(funding_rows) == 1 else None,
            )
            if funding_row is not None:
                funding = optional_decimal(
                    funding_row.get("lastFundingRate")
                    or funding_row.get("fundingRate"),
                    "lastFundingRate",
                )
                interval = funding_row.get("fundingIntervalHours")
                try:
                    interval = int(interval) if interval is not None else None
                except (TypeError, ValueError):
                    interval = None
                quote = replace(
                    quote,
                    funding_rate=funding,
                    funding_interval_hours=interval,
                    latency_ms=max(latency, funding_latency),
                )
        return quote

    def fetch_all(self, market: str) -> list[Quote]:
        """Varredura inicial agregada; não alimenta persistência por si só."""
        policy = self.policies[(market, "all")]
        payload, latency = self._get_json(policy)
        quotes: list[Quote] = []
        for row in _payload_rows(payload):
            try:
                base, quote_currency = split_symbol(str(row.get("symbol", "")))
                if quote_currency != "USDT":
                    continue
                quotes.append(
                    self._parse_row(
                        row,
                        market=market,
                        base=base,
                        quote_currency=quote_currency,
                        latency_ms=latency,
                        payload=payload if isinstance(payload, dict) else None,
                    )
                )
            except (ValueError, TypeError):
                # Um par malformado não deve invalidar toda a varredura.
                continue
        if not quotes:
            raise ExchangeRequestError(
                self.exchange,
                policy.path,
                "Nenhum ticker USDT válido na resposta",
                latency_ms=latency,
            )
        return quotes

    def rate_limit_snapshot(self) -> dict[str, object]:
        return {
            "exchange": self.exchange,
            **self.limiter.snapshot(),
            "endpoints": [
                {
                    "key": policy.key,
                    "path": policy.path,
                    "documented_limit": policy.documented_limit,
                    "weight_basis": policy.weight_basis,
                    "min_interval_seconds": policy.min_interval_seconds,
                }
                for policy in self.policies.values()
            ],
        }


def _mexc_policies() -> dict[tuple[str, str], EndpointPolicy]:
    return {
        ("spot", "single"): EndpointPolicy(
            "mexc_spot_ticker",
            "/api/v3/ticker/24hr",
            {"mexc_ip_weight": 25},
            "mexc_ip_weight",
            1.0,
            "Weight(IP)=25; pool IP=300/10s",
        ),
        # A página atual declara 25 também para lista; 100 é uma margem
        # conservadora local para não subestimar uma varredura agregada.
        ("spot", "all"): EndpointPolicy(
            "mexc_spot_ticker_all",
            "/api/v3/ticker/24hr",
            {"mexc_ip_weight": 100},
            "mexc_ip_weight",
            5.0,
            "Peso local conservador para varredura agregada; pool IP=300/10s",
            "conservative-local",
        ),
        ("futures", "single"): EndpointPolicy(
            "mexc_futures_ticker",
            "/api/v1/contract/ticker",
            # A página do ticker não expôs peso. Usamos 25 apenas como
            # orçamento local conservador, não como peso oficial afirmado.
            {"mexc_ip_weight": 25},
            "mexc_ip_weight",
            1.0,
            "Peso/limite não exposto na página consultada; budget local conservador",
            "conservative-local",
        ),
        ("futures", "all"): EndpointPolicy(
            "mexc_futures_ticker_all",
            "/api/v1/contract/ticker",
            {"mexc_ip_weight": 25},
            "mexc_ip_weight",
            5.0,
            "Peso local conservador; limite do endpoint não confirmado",
            "conservative-local",
        ),
    }


def _bingx_policies() -> dict[tuple[str, str], EndpointPolicy]:
    spot_costs = {"bingx_market_ip": 1, "bingx_spot_ticker": 1}
    futures_costs = {"bingx_market_ip": 1, "bingx_futures_ticker": 1}
    premium_costs = {"bingx_market_ip": 1, "bingx_futures_premium": 1}
    return {
        ("spot", "single"): EndpointPolicy(
            "bingx_spot_ticker",
            "/openApi/spot/v2/quote/ticker",
            spot_costs,
            "bingx_spot_ticker",
            1.0,
            "OpenAPI x-rate-limit=300/10s por IP/endpoint",
        ),
        ("spot", "all"): EndpointPolicy(
            "bingx_spot_ticker_all",
            "/openApi/spot/v2/quote/ticker",
            spot_costs,
            "bingx_spot_ticker",
            5.0,
            "OpenAPI x-rate-limit=300/10s por IP/endpoint",
        ),
        ("futures", "single"): EndpointPolicy(
            "bingx_futures_ticker",
            "/openApi/swap/v2/quote/ticker",
            futures_costs,
            "bingx_futures_ticker",
            1.0,
            "OpenAPI x-rate-limit=300/10s por IP/endpoint",
        ),
        ("futures", "all"): EndpointPolicy(
            "bingx_futures_ticker_all",
            "/openApi/swap/v2/quote/ticker",
            futures_costs,
            "bingx_futures_ticker",
            5.0,
            "OpenAPI x-rate-limit=300/10s por IP/endpoint",
        ),
        ("futures", "premium"): EndpointPolicy(
            "bingx_futures_premium",
            "/openApi/swap/v2/quote/premiumIndex",
            premium_costs,
            "bingx_futures_premium",
            1.0,
            "OpenAPI x-rate-limit=300/10s por IP/endpoint",
        ),
    }


def create_default_clients() -> dict[str, OfficialExchangeClient]:
    """Cria clientes públicos com orçamentos conservadores separados."""
    mexc_limiter = RateLimiter([Budget("mexc_ip_weight", 300, 10, "ip")])
    bingx_limiter = RateLimiter(
        [
            # O anúncio antigo falava em pool compartilhado de 500/10s e o
            # OpenAPI atual declara 300/10s por endpoint. Usamos 300 no pool
            # local compartilhado como margem conservadora, não como taxa universal.
            Budget("bingx_market_ip", 300, 10, "ip"),
            Budget("bingx_spot_ticker", 300, 10, "endpoint_ip"),
            Budget("bingx_futures_ticker", 300, 10, "endpoint_ip"),
            Budget("bingx_futures_premium", 300, 10, "endpoint_ip"),
        ]
    )
    return {
        "mexc": OfficialExchangeClient(
            exchange="mexc",
            base_url="https://api.mexc.com",
            limiter=mexc_limiter,
            policies=_mexc_policies(),
        ),
        "bingx": OfficialExchangeClient(
            exchange="bingx",
            base_url="https://open-api.bingx.com",
            limiter=bingx_limiter,
            policies=_bingx_policies(),
        ),
    }
