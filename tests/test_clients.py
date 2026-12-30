import json
import unittest
from dataclasses import replace

from arbitrage.clients import (
    HttpResult,
    OfficialExchangeClient,
    _bingx_policies,
    _mexc_policies,
    create_default_clients,
)
from arbitrage.limits import ExchangeRequestError, PermissionError, RateLimitError


class FakeTransport:
    def __init__(self, responses):
        self.responses = responses
        self.urls = []

    def get(self, url, *, timeout):
        self.urls.append(url)
        for fragment, response in self.responses.items():
            if fragment in url:
                if isinstance(response, Exception):
                    raise response
                return response
        raise AssertionError(f"URL não mockada: {url}")


def result(payload, status=200, headers=None):
    body = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
    return HttpResult(status=status, headers=headers or {}, body=body)


def client_for(exchange, transport):
    clients = create_default_clients()
    client = clients[exchange]
    client.transport = transport
    # Os testes não devem dormir pelo pace real; os budgets continuăm ativos.
    client.policies = {
        key: replace(policy, min_interval_seconds=0)
        for key, policy in client.policies.items()
    }
    return client


class ClientTests(unittest.TestCase):
    def test_mexc_spot_parser(self):
        transport = FakeTransport({
            "/api/v3/ticker/24hr": result({
                "symbol": "BTCUSDT", "bidPrice": "99", "askPrice": "101",
                "bidQty": "2", "askQty": "3", "lastPrice": "100", "closeTime": 123,
            })
        })
        quote = client_for("mexc", transport).fetch_spot("BTC")
        self.assertEqual(quote.symbol, "BTCUSDT")
        self.assertEqual(quote.quantity_unit, "base")
        self.assertEqual(str(quote.bid_quantity), "2")
        self.assertIn("symbol=BTCUSDT", transport.urls[0])

    def test_mexc_futures_parser(self):
        transport = FakeTransport({
            "/api/v1/contract/ticker": result({
                "success": True, "code": 0,
                "data": {"symbol": "BTC_USDT", "bid1": "99", "ask1": "101", "fundingRate": "0.0001", "timestamp": 123},
            })
        })
        quote = client_for("mexc", transport).fetch_futures("BTC")
        self.assertEqual(quote.quantity_unit, "contracts")
        self.assertEqual(str(quote.funding_rate), "0.0001")
        self.assertIn("symbol=BTC_USDT", transport.urls[0])

    def test_bingx_spot_list_parser(self):
        transport = FakeTransport({
            "/openApi/spot/v2/quote/ticker": result({
                "code": 0,
                "data": [{"symbol": "BTC-USDT", "bidPrice": "99", "askPrice": "101", "bidQty": "2", "askQty": "3", "closeTime": 123}],
            })
        })
        quote = client_for("bingx", transport).fetch_spot("BTC")
        self.assertEqual(quote.symbol, "BTC-USDT")
        self.assertEqual(quote.quantity_unit, "base")

    def test_bingx_futures_fetches_funding_separately(self):
        transport = FakeTransport({
            "/openApi/swap/v2/quote/ticker": result({
                "code": 0, "data": {"symbol": "BTC-USDT", "bidPrice": "99", "askPrice": "101", "bidQty": "2", "askQty": "3"},
            }),
            "/openApi/swap/v2/quote/premiumIndex": result({
                "code": 0, "data": {"symbol": "BTC-USDT", "lastFundingRate": "0.0002", "fundingIntervalHours": 8},
            }),
        })
        quote = client_for("bingx", transport).fetch_futures("BTC")
        self.assertEqual(quote.quantity_unit, "contracts")
        self.assertEqual(str(quote.funding_rate), "0.0002")
        self.assertEqual(quote.funding_interval_hours, 8)
        self.assertEqual(len(transport.urls), 2)

    def test_aggregate_scan_parser(self):
        transport = FakeTransport({
            "/api/v3/ticker/24hr": result([
                {"symbol": "BTCUSDT", "bidPrice": "99", "askPrice": "101"},
                {"symbol": "ETHUSDT", "bidPrice": "2000", "askPrice": "2002"},
            ])
        })
        quotes = client_for("mexc", transport).fetch_all("spot")
        self.assertEqual({quote.base for quote in quotes}, {"BTC", "ETH"})

    def test_http_429_honors_retry_after_and_blocks(self):
        transport = FakeTransport({
            "/api/v3/ticker/24hr": result({"msg": "limited"}, status=429, headers={"Retry-After": "7"})
        })
        client = client_for("mexc", transport)
        with self.assertRaises(RateLimitError) as caught:
            client.fetch_spot("BTC")
        self.assertEqual(caught.exception.retry_after, 7)
        self.assertGreater(client.limiter.snapshot()["budgets"]["mexc_ip_weight"]["blocked_seconds"], 0)
        self.assertEqual(len(transport.urls), 1)

    def test_bingx_100410_distinguishes_instant_and_block(self):
        instant_transport = FakeTransport({
            "/openApi/spot/v2/quote/ticker": result({"code": 100410, "msg": "Too many requests, please retry later"})
        })
        with self.assertRaises(RateLimitError) as instant:
            client_for("bingx", instant_transport).fetch_spot("BTC")
        self.assertLess(instant.exception.retry_after, 2)

        block_transport = FakeTransport({
            "/openApi/spot/v2/quote/ticker": result({
                "code": 100410,
                "msg": "Rate limit exceeded. Please retry after 1797414560162 (in 94s).",
            }, headers={"Retry-After": "94"})
        })
        blocked_client = client_for("bingx", block_transport)
        with self.assertRaises(RateLimitError) as blocked:
            blocked_client.fetch_spot("BTC")
        self.assertEqual(blocked.exception.retry_after, 94)
        budgets = blocked_client.limiter.snapshot()["budgets"]
        self.assertGreater(budgets["bingx_market_ip"]["blocked_seconds"], 0)
        self.assertGreater(budgets["bingx_spot_ticker"]["blocked_seconds"], 0)

    def test_permission_error_is_not_rate_limit(self):
        transport = FakeTransport({
            "/api/v1/contract/ticker": result({"success": False, "code": 511, "message": "sem permissão"})
        })
        with self.assertRaises(PermissionError):
            client_for("mexc", transport).fetch_futures("BTC")


if __name__ == "__main__":
    unittest.main()
