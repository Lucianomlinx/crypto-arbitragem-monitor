import unittest
from decimal import Decimal

from arbitrage.models import CostModel, Quote, plan_base_quantity
from arbitrage.strategy import PersistentSpreadTracker, gross_spread_pct


class FakeClock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now


def quote(
    exchange="bingx",
    market="futures",
    bid="105",
    ask="106",
    **kwargs,
):
    return Quote(
        exchange=exchange,
        market=market,
        base="BTC",
        quote_currency="USDT",
        symbol="BTC-USDT",
        bid=Decimal(bid),
        ask=Decimal(ask),
        bid_quantity=Decimal(kwargs.get("bid_quantity", "10")),
        ask_quantity=Decimal(kwargs.get("ask_quantity", "10")),
        quantity_unit=kwargs.get("quantity_unit", "contracts" if market == "futures" else "base"),
        latency_ms=kwargs.get("latency_ms", 100),
        contract_size=kwargs.get("contract_size"),
        contract_size_unit=kwargs.get("contract_size_unit"),
    )


class StrategyTests(unittest.TestCase):
    def test_gross_spread_supports_futures_futures(self):
        buy = quote("bingx", "futures", bid="99", ask="100")
        sell = quote("mexc", "futures", bid="106", ask="107")
        self.assertEqual(gross_spread_pct(buy, sell), Decimal("6"))

    def test_gross_spread_supports_spot_to_futures(self):
        buy = quote("bingx", "spot", bid="99", ask="100")
        sell = quote("mexc", "futures", bid="106", ask="107")
        self.assertEqual(gross_spread_pct(buy, sell), Decimal("6"))

    def test_unsupported_market_pairs_are_rejected(self):
        with self.assertRaises(ValueError):
            gross_spread_pct(quote(market="spot"), quote("mexc", market="spot"))
        with self.assertRaises(ValueError):
            gross_spread_pct(quote(market="futures"), quote("mexc", market="spot"))

    def test_persistence_requires_two_seconds_and_resets_on_drop(self):
        clock = FakeClock()
        tracker = PersistentSpreadTracker(clock=clock)
        buy = quote("bingx", "futures", bid="99", ask="100")
        sell = quote("mexc", "futures", bid="106", ask="107")
        first = tracker.evaluate(base="BTC", buy_exchange="bingx", sell_exchange="mexc", buy=buy, sell=sell)
        self.assertFalse(first["active"])
        self.assertEqual(first["operation"], "futures_futures")
        clock.now = 1.0
        self.assertFalse(tracker.evaluate(base="BTC", buy_exchange="bingx", sell_exchange="mexc", buy=buy, sell=sell)["active"])
        clock.now = 2.0
        self.assertTrue(tracker.evaluate(base="BTC", buy_exchange="bingx", sell_exchange="mexc", buy=buy, sell=sell)["active"])
        clock.now = 3.0
        below = tracker.evaluate(base="BTC", buy_exchange="bingx", sell_exchange="mexc", buy=buy, sell=quote("mexc", "futures", bid="101", ask="102"))
        self.assertFalse(below["active"])
        self.assertEqual(below["status"], "below_threshold")
        clock.now = 4.0
        self.assertFalse(tracker.evaluate(base="BTC", buy_exchange="bingx", sell_exchange="mexc", buy=buy, sell=sell)["active"])

    def test_stale_sample_invalidates_run(self):
        clock = FakeClock()
        tracker = PersistentSpreadTracker(clock=clock)
        buy = quote("bingx", "spot", bid="99", ask="100")
        sell = quote("mexc", "futures", bid="106", ask="107")
        tracker.evaluate(base="BTC", buy_exchange="bingx", sell_exchange="mexc", buy=buy, sell=sell)
        clock.now = 1.0
        stale = tracker.evaluate(base="BTC", buy_exchange="bingx", sell_exchange="mexc", buy=buy, sell=sell, stale=True)
        self.assertEqual(stale["status"], "invalid_stale")
        self.assertEqual(stale["operation"], "spot_futures")
        clock.now = 3.0
        self.assertFalse(tracker.evaluate(base="BTC", buy_exchange="bingx", sell_exchange="mexc", buy=buy, sell=sell)["active"])

    def test_costs_are_not_assumed(self):
        model = CostModel()
        self.assertIsNone(model.net_spread_pct(Decimal("6")))
        confirmed = CostModel(
            buy_fee_pct=Decimal("0.1"),
            sell_fee_pct=Decimal("0.1"),
            slippage_pct=Decimal("0.2"),
            funding_cost_pct=Decimal("0"),
            liquidity_buffer_pct=Decimal("0.1"),
            latency_buffer_pct=Decimal("0.1"),
            confirmed=True,
        )
        self.assertEqual(confirmed.net_spread_pct(Decimal("6")), Decimal("5.4"))

    def test_plan_uses_base_quantity_for_spot_to_futures(self):
        buy = quote("bingx", "spot", bid="99", ask="100", ask_quantity="2")
        sell = quote("mexc", "futures", bid="106", ask="107", bid_quantity="3")
        plan = plan_base_quantity(
            base="BTC", buy_exchange="bingx", sell_exchange="mexc",
            quantity_base=Decimal("2.5"), buy=buy, sell=sell, costs=CostModel(),
        )
        self.assertEqual(plan.quantity_base, Decimal("2.5"))
        self.assertEqual(plan.operation, "spot_futures")
        self.assertFalse(plan.liquidity_checked)
        self.assertFalse(plan.to_dict()["execution_sent"])
        self.assertFalse(plan.to_dict()["execution_ready"])

    def test_futures_plan_converts_only_with_valid_contract_size(self):
        buy = quote(
            "bingx", "futures", bid="99", ask="100",
            contract_size=Decimal("0.001"), contract_size_unit="base",
        )
        sell = quote(
            "mexc", "futures", bid="106", ask="107",
            contract_size=Decimal("0.001"), contract_size_unit="base",
        )
        plan = plan_base_quantity(
            base="BTC", buy_exchange="bingx", sell_exchange="mexc",
            quantity_base=Decimal("0.002"), buy=buy, sell=sell, costs=CostModel(),
        )
        self.assertEqual(plan.operation, "futures_futures")
        self.assertEqual(plan.buy_leg_quantity, Decimal("2"))
        self.assertEqual(plan.sell_leg_quantity, Decimal("2"))
        self.assertTrue(plan.liquidity_checked)

    def test_spot_spot_plan_is_rejected(self):
        with self.assertRaises(ValueError):
            plan_base_quantity(
                base="BTC", buy_exchange="bingx", sell_exchange="mexc",
                quantity_base=1, buy=quote(market="spot"), sell=quote("mexc", market="spot"),
                costs=CostModel(),
            )

    def test_plan_rejects_same_exchange_and_mismatched_base(self):
        with self.assertRaises(ValueError):
            plan_base_quantity(
                base="BTC", buy_exchange="bingx", sell_exchange="bingx",
                quantity_base=1,
                buy=quote("bingx", market="futures"),
                sell=quote("bingx", market="futures"),
                costs=CostModel(),
            )
        tracker = PersistentSpreadTracker(clock=FakeClock())
        with self.assertRaises(ValueError):
            tracker.evaluate(
                base="ETH", buy_exchange="bingx", sell_exchange="mexc",
                buy=quote("bingx", market="futures"),
                sell=quote("mexc", market="futures"),
            )


if __name__ == "__main__":
    unittest.main()
