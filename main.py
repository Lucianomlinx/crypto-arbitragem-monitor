from __future__ import annotations

import argparse
import time
from typing import Any

from arbitrage.limits import RateLimitError
from arbitrage.monitor import ArbitrageMonitor
from arbitrage.operations import SUPPORTED_OPERATIONS


def _print_snapshot(snapshot: dict[str, Any]) -> None:
    print("=" * 88)
    print(
        f"🚀 MONITOR OFFICIAL | {snapshot['moeda']}/USDT | "
        f"{snapshot['generated_at']} | MODO DRY-RUN"
    )
    print("=" * 88)
    for operation in SUPPORTED_OPERATIONS:
        group = snapshot["operations"][operation]
        print(f"\n📊 {group['label']}")
        if not group["available"]:
            print("   Aguardando todas as legs necessárias; persistência reiniciada.")
        for route in group["routes"]:
            direction = (
                f"{route['buy_exchange'].upper()} {route['buy_market']}  →  "
                f"{route['sell_exchange'].upper()} {route['sell_market']}"
            )
            status = "PERSISTENTE" if route["active"] else route["status"]
            print(
                f"   {direction}\n"
                f"      spread bruto: {route['gross_spread_pct']:.3f}% | "
                f"persistência: {route['persistent_seconds']:.1f}s/"
                f"{route['required_persistence_seconds']:.1f}s | {status}"
            )
            print(
                f"      latência: {route['latency_ms']} ms | "
                f"líquido modelado: {route['net_spread_pct']} | "
                f"ordem real: BLOQUEADA"
            )
            if route["active"]:
                print("      ⚠ Sinal para revisão, não garantia de lucro nem ordem automática.")
    if snapshot.get("errors"):
        print("\n⚠ Falhas parciais:")
        for error in snapshot["errors"]:
            print(f"   - {error.get('exchange')} {error.get('market')}: {error.get('message')}")
    print("\nCtrl+C para trocar de moeda; nenhuma ordem real é enviada.\n")


def monitorar_arbitragem(moeda_inicial: str | None = None, once: bool = False) -> None:
    monitor = ArbitrageMonitor()
    moeda = moeda_inicial
    try:
        if moeda is None:
            moeda = input("\n🔍 Moeda/base (ex.: BTC) ou 'sair': ").upper().strip()
        while moeda and moeda.upper() != "SAIR":
            try:
                snapshot = monitor.snapshot(moeda)
                _print_snapshot(snapshot)
                if once:
                    break
                time.sleep(2)
            except RateLimitError as exc:
                print(f"\n⏳ Limite atingido. Esperando {exc.retry_after:.1f}s: {exc}")
                if once:
                    break
                time.sleep(exc.retry_after)
            except KeyboardInterrupt:
                print("\nTroca de moeda ou Ctrl+C para sair.")
                if once:
                    break
                moeda = input("🔍 Nova moeda/base (ou 'sair'): ").upper().strip()
                if moeda.upper() == "SAIR":
                    break
                # Reinicia o ciclo sem manter uma janela do par anterior.
                monitor.tracker.invalidate(base=moeda)
            except Exception as exc:
                print(f"\n❌ Falha no monitoramento: {exc}")
                if once:
                    break
                time.sleep(2)
    finally:
        monitor.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Monitor oficial MEXC/BingX (dry-run)")
    parser.add_argument("--moeda", help="Moeda/base, por exemplo BTC")
    parser.add_argument("--once", action="store_true", help="Faz uma única leitura")
    args = parser.parse_args()
    monitorar_arbitragem(args.moeda, args.once)


if __name__ == "__main__":
    main()
