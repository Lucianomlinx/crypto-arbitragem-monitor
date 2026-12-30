"""Matriz de operações suportada pela versão inicial.

Não há Spot/Spot nem Futuros/Spot. Spot/Futuros tem direção fixa: compra no
Spot e venda no Futuros. As exchanges podem ser invertidas entre as legs.
"""

from __future__ import annotations


FUTURES_FUTURES = "futures_futures"
SPOT_FUTURES = "spot_futures"
SUPPORTED_OPERATIONS = (FUTURES_FUTURES, SPOT_FUTURES)


def operation_for_markets(buy_market: str, sell_market: str) -> str:
    pair = (buy_market, sell_market)
    if pair == ("futures", "futures"):
        return FUTURES_FUTURES
    if pair == ("spot", "futures"):
        return SPOT_FUTURES
    raise ValueError(
        "Operação não suportada; use Futuros/Futuros ou Spot→Futuros"
    )


def routes_for_operation(operation: str) -> tuple[tuple[str, str, str, str], ...]:
    """Retorna (buy_exchange, sell_exchange, buy_market, sell_market)."""
    if operation == FUTURES_FUTURES:
        return (
            ("bingx", "mexc", "futures", "futures"),
            ("mexc", "bingx", "futures", "futures"),
        )
    if operation == SPOT_FUTURES:
        return (
            ("bingx", "mexc", "spot", "futures"),
            ("mexc", "bingx", "spot", "futures"),
        )
    raise ValueError(f"Operação desconhecida: {operation}")
