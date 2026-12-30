from __future__ import annotations

import threading
import time
from dataclasses import dataclass
from decimal import Decimal
from typing import Callable

from .models import CostModel, Quote
from .operations import (
    SUPPORTED_OPERATIONS,
    operation_for_markets,
    routes_for_operation,
)


ZERO = Decimal("0")
HUNDRED = Decimal("100")


def gross_spread_pct(buy: Quote, sell: Quote) -> Decimal:
    """Spread bruto: compra no ask de buy e venda no bid de sell.

    O par base/quote precisa ser o mesmo, mas os mercados podem ser
    Futuros/Futuros ou Spot→Futuros. Spot/Spot e Futuros/Spot não são aceitos
    pela matriz atual.
    """
    operation_for_markets(buy.market, sell.market)
    if buy.base != sell.base or buy.quote_currency != sell.quote_currency:
        raise ValueError("Spread só é calculado entre o mesmo par")
    if buy.exchange == sell.exchange:
        raise ValueError("As legs precisam ser de exchanges diferentes")
    return (sell.bid / buy.ask - Decimal("1")) * HUNDRED


@dataclass
class _PersistenceRun:
    since: float
    last_sample: float
    samples: int


class PersistentSpreadTracker:
    """Mantém spread ≥5% por no mínimo 2 segundos por tipo de operação.

    A contagem usa monotonic clock. Uma amostra ausente/antiga, um erro de
    fetch ou uma queda do limiar invalida a janela. O resultado é um sinal de
    monitoramento, não uma garantia de lucro nem autorização de ordem.
    """

    def __init__(
        self,
        *,
        min_spread_pct: Decimal | str = Decimal("5"),
        persistence_seconds: float = 2.0,
        max_sample_gap_seconds: float = 5.0,
        max_latency_ms: float = 2000.0,
        clock: Callable[[], float] = time.monotonic,
        cost_model: CostModel | None = None,
    ) -> None:
        self.min_spread_pct = Decimal(str(min_spread_pct))
        if self.min_spread_pct < 0:
            raise ValueError("min_spread_pct não pode ser negativo")
        if persistence_seconds < 0 or max_sample_gap_seconds <= 0:
            raise ValueError("Janelas de persistência inválidas")
        if max_sample_gap_seconds < persistence_seconds:
            raise ValueError("max_sample_gap_seconds deve cobrir a persistência")
        self.persistence_seconds = float(persistence_seconds)
        self.max_sample_gap_seconds = float(max_sample_gap_seconds)
        self.max_latency_ms = float(max_latency_ms)
        self._clock = clock
        self._cost_model = cost_model
        self._runs: dict[tuple[str, str, str, str], _PersistenceRun] = {}
        self._lock = threading.RLock()

    @staticmethod
    def _key(base: str, operation: str, buy_exchange: str, sell_exchange: str) -> tuple[str, str, str, str]:
        return (base.upper(), operation, buy_exchange, sell_exchange)

    def invalidate(
        self,
        *,
        base: str | None = None,
        operation: str | None = None,
        market: str | None = None,
    ) -> None:
        operations = {operation} if operation is not None else set(SUPPORTED_OPERATIONS)
        if operation is None and market is not None:
            if market not in ("spot", "futures"):
                raise ValueError(f"Mercado inválido: {market}")
            operations = {
                item
                for item in SUPPORTED_OPERATIONS
                if any(
                    market in (route[2], route[3])
                    for route in routes_for_operation(item)
                )
            }
        with self._lock:
            for key in list(self._runs):
                if base is not None and key[0] != base.upper():
                    continue
                if key[1] not in operations:
                    continue
                del self._runs[key]

    def evaluate(
        self,
        *,
        base: str,
        buy_exchange: str,
        sell_exchange: str,
        buy: Quote,
        sell: Quote,
        stale: bool = False,
        operation: str | None = None,
        market: str | None = None,
    ) -> dict[str, object]:
        derived_operation = operation_for_markets(buy.market, sell.market)
        if buy.base.upper() != base.upper() or sell.base.upper() != base.upper():
            raise ValueError("A base informada não corresponde às cotações")
        if buy.exchange != buy_exchange or sell.exchange != sell_exchange:
            raise ValueError("As exchanges informadas não correspondem às cotações")
        requested_operation = operation or market
        if requested_operation in ("spot", "futures"):
            if requested_operation != buy.market:
                raise ValueError("market não corresponde à leg de compra")
            requested_operation = derived_operation
        if requested_operation is not None and requested_operation != derived_operation:
            raise ValueError("Operação não corresponde aos mercados das legs")
        operation = derived_operation
        key = self._key(base, operation, buy_exchange, sell_exchange)
        now = self._clock()
        latency_values = [
            value for value in (buy.latency_ms, sell.latency_ms) if value is not None
        ]
        latency_ms = max(latency_values) if latency_values else None
        latency_ok = latency_ms is not None and latency_ms <= self.max_latency_ms

        with self._lock:
            spread = gross_spread_pct(buy, sell)
            run = self._runs.get(key)
            if stale:
                self._runs.pop(key, None)
                status = "invalid_stale"
            elif spread < self.min_spread_pct:
                self._runs.pop(key, None)
                status = "below_threshold"
            else:
                if run is not None and (
                    now < run.last_sample
                    or now - run.last_sample > self.max_sample_gap_seconds
                ):
                    run = None
                    self._runs.pop(key, None)
                if run is None:
                    run = _PersistenceRun(since=now, last_sample=now, samples=1)
                    self._runs[key] = run
                else:
                    run.last_sample = now
                    run.samples += 1
                elapsed = max(0.0, now - run.since)
                active = elapsed >= self.persistence_seconds and run.samples >= 2
                status = "persistent" if active else "collecting"

            if stale or spread < self.min_spread_pct:
                elapsed = 0.0
                samples = 0
                active = False
            else:
                assert run is not None
                elapsed = max(0.0, now - run.since)
                samples = run.samples

            net = (
                self._cost_model.net_spread_pct(spread)
                if self._cost_model is not None and not stale
                else None
            )
            signal_ready = bool(
                active
                and net is not None
                and net > ZERO
                and latency_ok
            )
            return {
                "base": base.upper(),
                "operation": operation,
                # market é mantido como alias para o frontend; não representa
                # uma comparação obrigatória entre o mesmo mercado.
                "market": operation,
                "buy_market": buy.market,
                "sell_market": sell.market,
                "buy_exchange": buy_exchange,
                "sell_exchange": sell_exchange,
                "gross_spread_pct": float(spread),
                "persistent_seconds": round(elapsed, 3),
                "required_persistence_seconds": self.persistence_seconds,
                "samples": samples,
                "active": active,
                "status": status,
                "latency_ms": round(latency_ms, 3) if latency_ms is not None else None,
                "latency_ok": latency_ok,
                "net_spread_pct": float(net) if net is not None else None,
                "costs_modelled": net is not None,
                "signal_ready_for_review": signal_ready,
                # Nenhuma ordem é enviada por esta camada.
                "execution_ready": False,
                "execution_blocked_reason": (
                    "Monitoramento/dry-run: revisar custos, liquidez, permissões "
                    "e confirmar explicitamente antes de qualquer ordem real."
                ),
            }

    def reset(self) -> None:
        with self._lock:
            self._runs.clear()
