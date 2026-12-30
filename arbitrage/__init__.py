"""Integração oficial de monitoramento MEXC/BingX.

Esta pacote é propositalmente somente de leitura e revisão. Não possui cliente
privado nem uma rota que envie ordens.
"""

from .models import CostModel, OrderPlan, Quote
from .strategy import PersistentSpreadTracker, gross_spread_pct

__all__ = [
    "CostModel",
    "OrderPlan",
    "PersistentSpreadTracker",
    "Quote",
    "gross_spread_pct",
]
