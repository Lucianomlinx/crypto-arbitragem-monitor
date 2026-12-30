from __future__ import annotations

import asyncio
import math
import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse

from arbitrage.limits import (
    ExchangeRequestError,
    PermissionError as ExchangePermissionError,
    RateLimitError,
)
from arbitrage.monitor import ArbitrageMonitor
from arbitrage.operations import SUPPORTED_OPERATIONS
from arbitrage.clients import normalize_pair


ROOT = Path(__file__).resolve().parent


@asynccontextmanager
async def lifespan(app: FastAPI):
    yield
    monitor = getattr(app.state, "monitor", None)
    if monitor is not None:
        await asyncio.to_thread(monitor.close)


app = FastAPI(title="Monitor de Arbitragem MEXC/BingX", lifespan=lifespan)
_cors_origins = [
    origin.strip()
    for origin in os.getenv("CORS_ORIGINS", "").split(",")
    if origin.strip()
]
if _cors_origins:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=_cors_origins,
        allow_methods=["GET"],
        allow_headers=["Content-Type"],
    )


def get_monitor() -> ArbitrageMonitor:
    if not hasattr(app.state, "monitor"):
        app.state.monitor = ArbitrageMonitor()
    return app.state.monitor


def _retry_header(seconds: float) -> dict[str, str]:
    return {"Retry-After": str(max(1, math.ceil(seconds)))}


def _raise_exchange_error(exc: Exception) -> None:
    if isinstance(exc, RateLimitError):
        raise HTTPException(
            status_code=429,
            detail=exc.to_dict(),
            headers=_retry_header(exc.retry_after),
        ) from exc
    if isinstance(exc, ExchangePermissionError):
        raise HTTPException(status_code=403, detail=exc.to_dict()) from exc
    if isinstance(exc, ExchangeRequestError):
        status = 429 if exc.status == 429 else 502
        headers = _retry_header(exc.retry_after) if exc.retry_after else None
        raise HTTPException(
            status_code=status,
            detail=exc.to_dict(),
            headers=headers,
        ) from exc
    raise HTTPException(status_code=502, detail={"message": str(exc)}) from exc


def _has_quotes(result: dict[str, Any]) -> bool:
    return any(
        market.get("quotes")
        for market in result.get("markets", {}).values()
    )


@app.get("/health")
async def health() -> dict[str, Any]:
    return {
        "status": "ok",
        "mode": "dry-run",
        "exchanges": ["bingx", "mexc"],
        "operations": list(SUPPORTED_OPERATIONS),
        "orders_enabled": False,
    }


@app.get("/arbitragem/{moeda}")
async def get_spreads(moeda: str) -> dict[str, Any]:
    try:
        normalize_pair(moeda)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    try:
        result = await asyncio.to_thread(get_monitor().snapshot, moeda)
    except (RateLimitError, ExchangeRequestError, ExchangePermissionError) as exc:
        _raise_exchange_error(exc)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        _raise_exchange_error(exc)
    if not _has_quotes(result):
        errors = result.get("errors", [])
        retry_values = [
            float(error["retry_after"])
            for error in errors
            if error.get("retry_after") is not None
        ]
        if retry_values:
            raise HTTPException(
                status_code=429,
                detail={"message": "Todas as legs estão temporariamente indisponíveis", "errors": errors},
                headers=_retry_header(max(retry_values)),
            )
        raise HTTPException(
            status_code=502,
            detail={"message": "Não foi possível obter as cotações", "errors": errors},
        )
    result["partial"] = bool(result.get("errors"))
    return result


@app.get("/scan")
async def scan_markets(
    operation: str = Query(
        "futures_futures",
        description="futures_futures ou spot_futures",
    ),
    moeda: str | None = Query(None, description="Filtrar por moeda/base, ex.: BTC"),
    limit: int = Query(20, ge=1, le=100),
) -> dict[str, Any]:
    if operation not in SUPPORTED_OPERATIONS:
        raise HTTPException(
            status_code=400,
            detail="operation deve ser futures_futures ou spot_futures",
        )
    try:
        result = await asyncio.to_thread(
            get_monitor().scan,
            operation,
            base=moeda,
            limit=limit,
        )
    except (RateLimitError, ExchangeRequestError, ExchangePermissionError) as exc:
        _raise_exchange_error(exc)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        _raise_exchange_error(exc)
    return result


@app.get("/", include_in_schema=False)
async def index() -> FileResponse:
    return FileResponse(ROOT / "index.html")


@app.get("/script.js", include_in_schema=False)
async def script() -> FileResponse:
    return FileResponse(ROOT / "script.js")


@app.get("/style.css", include_in_schema=False)
async def style() -> FileResponse:
    return FileResponse(ROOT / "style.css")
