import unittest
from decimal import Decimal

from arbitrage.models import Quote
from arbitrage.monitor import ArbitrageMonitor
from arbitrage.strategy import PersistentSpreadTracker


class FakeClock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now


def make_quote(exchange, market, bid, ask, base="BTC"):
    return Quote(
        exchange=exchange, market=market, base=base, quote_currency="USDT",
        symbol="BTC-USDT", bid=Decimal(bid), ask=Decimal(ask),
        bid_quantity=Decimal("10"), ask_quantity=Decimal("10"),
        quantity_unit="base" if market == "spot" else "contracts", latency_ms=50,
    )


class FakeClient:
    def __init__(self, exchange):
        self.exchange = exchange
        self.scan_calls = 0
        self.fail_market = None

    def _quote(self, market, base="BTC"):
        if market == self.fail_market:
            raise RuntimeError("mock failure")
        if self.exchange == "bingx":
            return make_quote("bingx", market, "99", "100", base)
        return make_quote("mexc", market, "106", "107", base)

    def fetch_spot(self, base):
        return self._quote("spot", base)

    def fetch_futures(self, base):
        return self._quote("futures", base)

    def fetch_all(self, market):
        self.scan_calls += 1
        return [
            self._quote(market, "BTC"),
            make_quote(self.exchange, market, "1999", "2000", "ETH"),
        ]

    def rate_limit_snapshot(self):
        return {"exchange": self.exchange, "budgets": {}}


class MonitorTests(unittest.TestCase):
    def setUp(self):
        self.clock = FakeClock()
        self.clients = {"bingx": FakeClient("bingx"), "mexc": FakeClient("mexc")}
        self.monitor = ArbitrageMonitor(
            clients=self.clients,
            tracker=PersistentSpreadTracker(clock=self.clock),
        )

    def tearDown(self):
        self.monitor.close()

    def test_snapshot_has_only_supported_operation_groups(self):
        result = self.monitor.snapshot("BTC")
        self.assertEqual(set(result["operations"]), {"futures_futures", "spot_futures"})
        self.assertNotIn("spot_spot", result["operations"])
        self.assertFalse(result["strategy"]["same_market_only"])
        for operation in ("futures_futures", "spot_futures"):
            routes = result["operations"][operation]["routes"]
            self.assertEqual(len(routes), 2)
            for route in routes:
                self.assertEqual(route["operation"], operation)
                if operation == "spot_futures":
                    self.assertEqual(route["buy_market"], "spot")
                    self.assertEqual(route["sell_market"], "futures")
        self.assertFalse(result["orders_enabled"])

    def test_persistence_is_kept_across_snapshots(self):
        self.monitor.snapshot("BTC")
        self.clock.now = 2.0
        result = self.monitor.snapshot("BTC")
        for operation in ("futures_futures", "spot_futures"):
            # Só a direção com bid de venda maior que o ask de compra fica ativa.
            self.assertEqual(
                sum(bool(item["active"]) for item in result["operations"][operation]["routes"]),
                1,
            )

    def test_failed_leg_invalidates_persistence(self):
        self.monitor.snapshot("BTC")
        self.clock.now = 1.0
        self.clients["mexc"].fail_market = "futures"
        self.monitor.snapshot("BTC")
        self.clients["mexc"].fail_market = None
        self.clock.now = 2.0
        result = self.monitor.snapshot("BTC")
        for operation in ("futures_futures", "spot_futures"):
            self.assertFalse(any(item["active"] for item in result["operations"][operation]["routes"]))

    def test_scan_is_cached_and_not_persistent(self):
        first = self.monitor.scan("futures_futures")
        second = self.monitor.scan("futures_futures")
        self.assertEqual(first["candidates"], second["candidates"])
        self.assertEqual(self.clients["bingx"].scan_calls, 1)
        self.assertEqual(self.clients["mexc"].scan_calls, 1)
        self.assertTrue(all(item["candidate"] and not item["persistent"] for item in first["candidates"]))
        self.assertTrue(all(item["operation"] == "futures_futures" for item in first["candidates"]))

    def test_spot_futures_scan_uses_both_markets(self):
        result = self.monitor.scan("spot_futures", base="BTC")
        self.assertEqual(result["operation"], "spot_futures")
        self.assertTrue(result["candidates"])
        self.assertTrue(all(item["buy_market"] == "spot" for item in result["candidates"]))
        self.assertTrue(all(item["sell_market"] == "futures" for item in result["candidates"]))


if __name__ == "__main__":
    unittest.main()
