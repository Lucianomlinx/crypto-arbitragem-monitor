from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from typing import Any

from .operations import (
    SUPPORTED_OPERATIONS,
    operation_for_markets,
    routes_for_operation,
)


EXCHANGES = ("bingx", "mexc")
MARKETS = ("spot", "futures")


def decimal_value(value: Any, field: str) -> Decimal:
    """Converte um valor da API sem passar pelo float."""
    if value is None or value == "":
        raise ValueError(f"{field} está vazio")
    try:
        result = Decimal(str(value).strip())
    except (InvalidOperation, ValueError) as exc:
        raise ValueError(f"{field} não é decimal: {value!r}") from exc
    if not result.is_finite():
        raise ValueError(f"{field} não é finito")
    return result


def optional_decimal(value: Any, field: str) -> Decimal | None:
    if value is None or value == "":
        return None
    return decimal_value(value, field)


def json_decimal(value: Decimal | None) -> str | None:
    if value is None:
        return None
    return format(value, "f")


@dataclass(frozen=True)
class Quote:
    """Melhor bid/ask normalizado de uma exchange e de um único mercado.

    Para Spot, as quantidades são da moeda/base. Para Futuros, o unit é
    ``contracts`` até que o contract size seja validado; isso impede tratar
    contracts como se fossem quantidade base.
    """

    exchange: str
    market: str
    base: str
    quote_currency: str
    symbol: str
    bid: Decimal
    ask: Decimal
    bid_quantity: Decimal | None = None
    ask_quantity: Decimal | None = None
    quantity_unit: str = "base"
    last_price: Decimal | None = None
    funding_rate: Decimal | None = None
    funding_interval_hours: int | None = None
    server_timestamp_ms: int | None = None
    latency_ms: float | None = None
    contract_size: Decimal | None = None
    contract_size_unit: str | None = None

    def __post_init__(self) -> None:
        if self.exchange not in EXCHANGES:
            raise ValueError(f"Exchange inválida: {self.exchange}")
        if self.market not in MARKETS:
            raise ValueError(f"Mercado inválido: {self.market}")
        if self.quote_currency != "USDT":
            raise ValueError("Esta versão inicial suporta somente pares USDT")
        if self.bid <= 0 or self.ask <= 0:
            raise ValueError("Bid e ask devem ser positivos")
        if self.ask < self.bid:
            raise ValueError("Ask não pode ser menor que bid")
        for value, name in (
            (self.bid_quantity, "bid_quantity"),
            (self.ask_quantity, "ask_quantity"),
            (self.contract_size, "contract_size"),
        ):
            if value is not None and value < 0:
                raise ValueError(f"{name} não pode ser negativo")
        if self.contract_size is not None and self.contract_size <= 0:
            raise ValueError("contract_size deve ser positivo")

    def to_dict(self) -> dict[str, Any]:
        return {
            "exchange": self.exchange,
            "market": self.market,
            "symbol": self.symbol,
            "base": self.base,
            "quote": self.quote_currency,
            "bid": json_decimal(self.bid),
            "ask": json_decimal(self.ask),
            "bid_quantity": json_decimal(self.bid_quantity),
            "ask_quantity": json_decimal(self.ask_quantity),
            "quantity_unit": self.quantity_unit,
            "contract_size": json_decimal(self.contract_size),
            "contract_size_unit": self.contract_size_unit,
            "last_price": json_decimal(self.last_price),
            "funding_rate": json_decimal(self.funding_rate),
            "funding_interval_hours": self.funding_interval_hours,
            "server_timestamp_ms": self.server_timestamp_ms,
            "latency_ms": round(self.latency_ms, 3) if self.latency_ms is not None else None,
        }


@dataclass(frozen=True)
class CostModel:
    """Custos em pontos porcentuais para o horizonte da operação.

    Nenhum valor é presumido como taxa oficial. ``confirmed`` só pode ser
    verdadeiro depois que o usuário revisou taxas, slippage, funding,
    liquidez e latência para o par e o horizonte escolhido.
    """

    buy_fee_pct: Decimal | None = None
    sell_fee_pct: Decimal | None = None
    slippage_pct: Decimal | None = None
    funding_cost_pct: Decimal | None = None
    liquidity_buffer_pct: Decimal | None = None
    latency_buffer_pct: Decimal | None = None
    confirmed: bool = False

    def net_spread_pct(self, gross_spread_pct: Decimal) -> Decimal | None:
        values = (
            self.buy_fee_pct,
            self.sell_fee_pct,
            self.slippage_pct,
            self.funding_cost_pct,
            self.liquidity_buffer_pct,
            self.latency_buffer_pct,
        )
        if not self.confirmed or any(value is None for value in values):
            return None
        if any(value < 0 for value in values if value is not None):
            raise ValueError("Custos e buffers não podem ser negativos")
        return gross_spread_pct - sum(values, Decimal("0"))

    def to_dict(self, gross_spread_pct: Decimal | None = None) -> dict[str, Any]:
        net = (
            self.net_spread_pct(gross_spread_pct)
            if gross_spread_pct is not None
            else None
        )
        return {
            "confirmed": self.confirmed,
            "buy_fee_pct": json_decimal(self.buy_fee_pct),
            "sell_fee_pct": json_decimal(self.sell_fee_pct),
            "slippage_pct": json_decimal(self.slippage_pct),
            "funding_cost_pct": json_decimal(self.funding_cost_pct),
            "liquidity_buffer_pct": json_decimal(self.liquidity_buffer_pct),
            "latency_buffer_pct": json_decimal(self.latency_buffer_pct),
            "net_spread_pct": float(net) if net is not None else None,
        }


@dataclass(frozen=True)
class OrderPlan:
    """Plano para revisão manual; nunca é enviado por este pacote."""

    base: str
    operation: str
    buy_exchange: str
    sell_exchange: str
    buy_market: str
    sell_market: str
    quantity_base: Decimal
    buy_price: Decimal
    sell_price: Decimal
    gross_spread_pct: Decimal
    liquidity_checked: bool
    costs: CostModel
    buy_leg_quantity: Decimal | None = None
    sell_leg_quantity: Decimal | None = None
    buy_leg_unit: str | None = None
    sell_leg_unit: str | None = None
    confirmed: bool = False

    @property
    def market(self) -> str:
        """Compatibilidade de leitura: o tipo da operação, não um mercado único."""
        return self.operation

    def __post_init__(self) -> None:
        if self.quantity_base <= 0:
            raise ValueError("quantity_base deve ser positivo")
        if self.buy_price <= 0 or self.sell_price <= 0:
            raise ValueError("Preços do plano devem ser positivos")
        if self.operation not in SUPPORTED_OPERATIONS:
            raise ValueError("Operação do plano não suportada")
        if operation_for_markets(self.buy_market, self.sell_market) != self.operation:
            raise ValueError("Mercados não correspondem à operação do plano")
        route = (
            self.buy_exchange,
            self.sell_exchange,
            self.buy_market,
            self.sell_market,
        )
        if route not in routes_for_operation(self.operation):
            raise ValueError("Rota não suportada entre as exchanges do plano")

    def to_dict(self) -> dict[str, Any]:
        net = self.costs.net_spread_pct(self.gross_spread_pct)
        return {
            "base": self.base,
            "operation": self.operation,
            "market": self.operation,
            "buy_exchange": self.buy_exchange,
            "sell_exchange": self.sell_exchange,
            "buy_market": self.buy_market,
            "sell_market": self.sell_market,
            "quantity_base": json_decimal(self.quantity_base),
            "quantity_unit": self.base,
            "buy_leg_quantity": json_decimal(self.buy_leg_quantity),
            "sell_leg_quantity": json_decimal(self.sell_leg_quantity),
            "buy_leg_unit": self.buy_leg_unit,
            "sell_leg_unit": self.sell_leg_unit,
            "buy_price": json_decimal(self.buy_price),
            "sell_price": json_decimal(self.sell_price),
            "gross_spread_pct": float(self.gross_spread_pct),
            "net_spread_pct": float(net) if net is not None else None,
            "liquidity_checked": self.liquidity_checked,
            "costs": self.costs.to_dict(self.gross_spread_pct),
            "confirmed": self.confirmed,
            "review_ready": bool(
                self.confirmed
                and self.liquidity_checked
                and net is not None
                and net > 0
            ),
            "execution_sent": False,
            # Não há transportador de ordens neste pacote. Mesmo um plano
            # revisado não é autorização para enviar uma ordem real.
            "execution_ready": False,
        }


def _leg_quantity(quote: Quote, quantity_base: Decimal) -> tuple[Decimal | None, str | None]:
    """Converte quantidade base para a unidade da leg, se possível."""
    if quote.quantity_unit == "base":
        return quantity_base, "base"
    if quote.quantity_unit != "contracts":
        return None, quote.quantity_unit
    if quote.contract_size is None or quote.contract_size_unit != "base":
        # Contract size em outra unidade ou ausente não deve ser presumido.
        return None, "contracts"
    return quantity_base / quote.contract_size, "contracts"


def plan_base_quantity(
    *,
    base: str,
    buy_exchange: str,
    sell_exchange: str,
    quantity_base: Decimal | str,
    buy: Quote,
    sell: Quote,
    costs: CostModel,
    confirmed: bool = False,
    market: str | None = None,
    operation: str | None = None,
) -> OrderPlan:
    """Cria somente um plano revisável, sempre com entrada em quantidade base.

    Suporta Futuros/Futuros nos dois sentidos e Spot→Futuros. Para legs de
    Futuros, a converte para contracts somente quando contract size está
    explicitamente registrado em unidade base; caso contrário, a liquidez
    permanece como não validada.
    """
    quantity = decimal_value(quantity_base, "quantity_base")
    if buy.exchange == sell.exchange:
        raise ValueError("As legs precisam ser de exchanges diferentes")
    derived_operation = operation_for_markets(buy.market, sell.market)
    route = (buy.exchange, sell.exchange, buy.market, sell.market)
    if route not in routes_for_operation(derived_operation):
        raise ValueError("Rota não suportada entre as exchanges informadas")
    if buy.exchange != buy_exchange or sell.exchange != sell_exchange:
        raise ValueError("Exchanges do plano não correspondem às cotações")
    requested_operation = operation or market
    if requested_operation in MARKETS:
        # Aceita o argumento antigo market=spot/futures apenas quando ele
        # descreve a leg de compra; a operação ainda é derivada das legs.
        if requested_operation != buy.market:
            raise ValueError("market não corresponde à leg de compra")
        requested_operation = derived_operation
    if requested_operation is not None and requested_operation != derived_operation:
        raise ValueError("Operação não corresponde aos mercados das legs")
    if buy.base != base or sell.base != base:
        raise ValueError("As legs devem ser do mesmo par base")

    buy_leg_quantity, buy_leg_unit = _leg_quantity(buy, quantity)
    sell_leg_quantity, sell_leg_unit = _leg_quantity(sell, quantity)
    liquidity_checked = (
        buy_leg_quantity is not None
        and sell_leg_quantity is not None
        and buy.ask_quantity is not None
        and sell.bid_quantity is not None
        and buy_leg_quantity <= buy.ask_quantity
        and sell_leg_quantity <= sell.bid_quantity
    )
    gross = (sell.bid / buy.ask - Decimal("1")) * Decimal("100")
    return OrderPlan(
        base=base,
        operation=derived_operation,
        buy_exchange=buy_exchange,
        sell_exchange=sell_exchange,
        buy_market=buy.market,
        sell_market=sell.market,
        quantity_base=quantity,
        buy_price=buy.ask,
        sell_price=sell.bid,
        gross_spread_pct=gross,
        liquidity_checked=liquidity_checked,
        costs=costs,
        buy_leg_quantity=buy_leg_quantity,
        sell_leg_quantity=sell_leg_quantity,
        buy_leg_unit=buy_leg_unit,
        sell_leg_unit=sell_leg_unit,
        confirmed=confirmed,
    )
