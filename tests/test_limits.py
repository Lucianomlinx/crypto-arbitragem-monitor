import unittest
from datetime import datetime, timezone

from arbitrage.limits import Budget, RateLimiter, retry_after_seconds


class FakeClock:
    def __init__(self):
        self.now = 0.0
        self.sleeps = []

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now += seconds


class LimitTests(unittest.TestCase):
    def test_weight_window_waits_instead_of_exceeding_budget(self):
        clock = FakeClock()
        limiter = RateLimiter([Budget("ip", 2, 10)], clock=clock, sleep=clock.sleep, jitter=lambda x: x)
        limiter.acquire({"ip": 1}, key="one")
        limiter.acquire({"ip": 1}, key="two")
        limiter.acquire({"ip": 1}, key="three")
        self.assertEqual(len(clock.sleeps), 1)
        self.assertGreaterEqual(clock.sleeps[0], 10)
        self.assertEqual(limiter.snapshot()["budgets"]["ip"]["used"], 1)

    def test_block_is_honored(self):
        clock = FakeClock()
        limiter = RateLimiter([Budget("ip", 10, 10)], clock=clock, sleep=clock.sleep, jitter=lambda x: x)
        limiter.block("ip", 5, "test block")
        limiter.acquire({"ip": 1}, key="one")
        self.assertGreaterEqual(clock.sleeps[0], 5)
        self.assertEqual(limiter.snapshot()["budgets"]["ip"]["blocked_seconds"], 0)

    def test_retry_after_numeric_and_http_date(self):
        self.assertEqual(retry_after_seconds("7"), 7)
        date = datetime(2026, 1, 1, tzinfo=timezone.utc).timestamp()
        http_date = datetime.fromtimestamp(date, tz=timezone.utc).strftime("%a, %d %b %Y %H:%M:%S GMT")
        self.assertAlmostEqual(retry_after_seconds(http_date, now=date - 3), 3)
        naive_date = datetime(2026, 1, 1, 0, 0, 0)
        naive_http_date = naive_date.strftime("%a, %d %b %Y %H:%M:%S")
        naive_timestamp = naive_date.replace(tzinfo=timezone.utc).timestamp()
        self.assertAlmostEqual(
            retry_after_seconds(naive_http_date, now=naive_timestamp - 3), 3
        )
        self.assertIsNone(retry_after_seconds("not-a-date"))


if __name__ == "__main__":
    unittest.main()
