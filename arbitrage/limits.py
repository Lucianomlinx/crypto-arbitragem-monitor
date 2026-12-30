from __future__ import annotations

import random
import threading
import time
from collections import deque
from datetime import timezone
from dataclasses import dataclass
from email.utils import parsedate_to_datetime
from typing import Callable, Mapping


@dataclass(frozen=True)
class Budget:
    """Orçamento local de uma janela deslizante."""

    name: str
    capacity: float
    window_seconds: float
    scope: str = "ip"

    def __post_init__(self) -> None:
        if self.capacity <= 0 or self.window_seconds <= 0:
            raise ValueError("Capacidade e janela devem ser positivas")
        if self.scope not in ("ip", "uid", "endpoint_ip", "endpoint_uid"):
            raise ValueError(f"Escopo de limite inválido: {self.scope}")


@dataclass
class _BudgetState:
    budget: Budget
    events: deque[tuple[float, float]]
    blocked_until: float = 0.0
    block_reason: str | None = None


class RateLimitError(Exception):
    def __init__(
        self,
        exchange: str,
        endpoint: str,
        message: str,
        retry_after: float,
    ) -> None:
        super().__init__(message)
        self.exchange = exchange
        self.endpoint = endpoint
        self.retry_after = max(0.001, float(retry_after))

    def to_dict(self) -> dict[str, object]:
        return {
            "type": "rate_limit",
            "exchange": self.exchange,
            "endpoint": self.endpoint,
            "message": str(self),
            "retry_after": round(self.retry_after, 3),
        }


class ExchangeRequestError(Exception):
    def __init__(
        self,
        exchange: str,
        endpoint: str,
        message: str,
        *,
        status: int | None = None,
        code: int | str | None = None,
        retry_after: float | None = None,
        latency_ms: float | None = None,
    ) -> None:
        super().__init__(message)
        self.exchange = exchange
        self.endpoint = endpoint
        self.status = status
        self.code = code
        self.retry_after = retry_after
        self.latency_ms = latency_ms

    def to_dict(self) -> dict[str, object]:
        return {
            "type": "exchange_error",
            "exchange": self.exchange,
            "endpoint": self.endpoint,
            "message": str(self),
            "status": self.status,
            "code": self.code,
            "retry_after": self.retry_after,
            "latency_ms": self.latency_ms,
        }


class PermissionError(ExchangeRequestError):
    """A chave/conta não tem permissão; não deve ser confundido com throttling."""


class RateLimiter:
    """Fila local para orçamentos Shared/IP/UID e pace por endpoint.

    O limiter não é uma garantia do servidor: ele apenas reduz a chance de
    estourar as cotas. Responses 418/429 e bloqueios temporários ainda são
    tratados pelo cliente HTTP.
    """

    def __init__(
        self,
        budgets: list[Budget],
        *,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
        jitter: Callable[[float], float] = lambda value: value * random.uniform(0.85, 1.15),
    ) -> None:
        if not budgets:
            raise ValueError("Ao menos um budget é obrigatório")
        self._states = {
            budget.name: _BudgetState(budget, deque()) for budget in budgets
        }
        if len(self._states) != len(budgets):
            raise ValueError("Nomes de budget devem ser únicos")
        self._clock = clock
        self._sleep = sleep
        self._jitter = jitter
        self._last_request_by_key: dict[str, float] = {}
        self._lock = threading.RLock()

    @staticmethod
    def _prune(state: _BudgetState, now: float) -> None:
        cutoff = now - state.budget.window_seconds
        while state.events and state.events[0][0] <= cutoff:
            state.events.popleft()
        if state.blocked_until and state.blocked_until <= now:
            state.blocked_until = 0.0
            state.block_reason = None

    def _capacity_wait(self, state: _BudgetState, cost: float, now: float) -> float:
        budget = state.budget
        used = sum(weight for _, weight in state.events)
        if used + cost <= budget.capacity:
            return 0.0
        if cost > budget.capacity:
            raise ValueError(
                f"Custo {cost} excede a capacidade do budget {budget.name}"
            )
        needed = used + cost - budget.capacity
        accumulated = 0.0
        wait = budget.window_seconds
        for timestamp, weight in state.events:
            accumulated += weight
            if accumulated >= needed:
                wait = max(0.0, timestamp + budget.window_seconds - now)
                break
        return wait

    def acquire(
        self,
        costs: Mapping[str, float],
        *,
        key: str,
        min_interval_seconds: float = 0.0,
    ) -> None:
        if not costs:
            raise ValueError("Informe ao menos um budget")
        unknown = set(costs) - set(self._states)
        if unknown:
            raise ValueError(f"Budgets desconhecidos: {sorted(unknown)}")
        if any(cost <= 0 for cost in costs.values()):
            raise ValueError("Os custos devem ser positivos")
        if min_interval_seconds < 0:
            raise ValueError("min_interval_seconds não pode ser negativo")

        while True:
            with self._lock:
                now = self._clock()
                for state in self._states.values():
                    self._prune(state, now)

                wait = 0.0
                for name in costs:
                    state = self._states[name]
                    if state.blocked_until > now:
                        wait = max(wait, state.blocked_until - now)
                if wait <= 0:
                    last = self._last_request_by_key.get(key)
                    if last is not None and min_interval_seconds:
                        wait = max(0.0, last + min_interval_seconds - now)
                if wait <= 0:
                    for name, cost in costs.items():
                        wait = max(
                            wait,
                            self._capacity_wait(self._states[name], cost, now),
                        )
                if wait <= 0:
                    for name, cost in costs.items():
                        self._states[name].events.append((now, cost))
                    self._last_request_by_key[key] = now
                    return
            # Não segura o lock durante a espera: um endpoint bloqueado não
            # deve impedir outras endpoints de uma exchange serem usadas.
            # Never reduce a server-directed wait with jitter. Jitter belongs
            # only to the client's exponential backoff calculation.
            self._sleep(wait + 0.001)

    def block(self, budget_name: str, seconds: float, reason: str) -> None:
        if budget_name not in self._states:
            raise ValueError(f"Budget desconhecido: {budget_name}")
        seconds = max(0.001, float(seconds))
        with self._lock:
            state = self._states[budget_name]
            state.blocked_until = max(state.blocked_until, self._clock() + seconds)
            state.block_reason = reason

    def snapshot(self) -> dict[str, object]:
        with self._lock:
            now = self._clock()
            result: dict[str, object] = {}
            for name, state in self._states.items():
                self._prune(state, now)
                used = sum(weight for _, weight in state.events)
                result[name] = {
                    "scope": state.budget.scope,
                    "used": round(used, 4),
                    "capacity": state.budget.capacity,
                    "window_seconds": state.budget.window_seconds,
                    "remaining": round(max(0.0, state.budget.capacity - used), 4),
                    "blocked_seconds": round(max(0.0, state.blocked_until - now), 3),
                    "block_reason": state.block_reason,
                }
            return {"budgets": result}


def retry_after_seconds(value: str | None, *, now: float | None = None) -> float | None:
    """Lê Retry-After em segundos ou HTTP-date."""
    if not value:
        return None
    value = value.strip()
    try:
        seconds = float(value)
        return max(0.001, seconds) if seconds >= 0 else None
    except ValueError:
        pass
    try:
        date = parsedate_to_datetime(value)
        if date.tzinfo is None:
            date = date.replace(tzinfo=timezone.utc)
        current = time.time() if now is None else now
        return max(0.001, date.timestamp() - current)
    except (TypeError, ValueError, OverflowError):
        return None


def backoff_with_jitter(attempt: int, *, cap: float = 30.0) -> float:
    """Backoff exponencial para throttling instantâneo, com jitter."""
    attempt = max(1, attempt)
    base = min(cap, 0.5 * (2 ** min(attempt - 1, 6)))
    return base * random.uniform(0.75, 1.25)
