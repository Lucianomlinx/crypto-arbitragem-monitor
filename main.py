import ccxt
import time
import os

def limpar_tela():
    # Limpa o terminal dependendo do sistema operacional
    os.system('cls' if os.name == 'nt' else 'clear')

def monitorar_arbitragem():
    # Configurações de rede para estabilidade do software
    configuracao = {'enableRateLimit': True, 'timeout': 2000}
    corretora_bingx = ccxt.bingx(configuracao)
    corretora_mexc = ccxt.mexc(configuracao)

    while True:
        # Interface de entrada amigável
        moeda = input("\n🔍 Qual moeda deseja monitorar? (ou 'sair'): ").upper().strip()
        if moeda == 'SAIR': break
        
        par_a_vista = f"{moeda}/USDT"      # Mercado Spot
        par_futuros = f"{moeda}/USDT:USDT" # Mercado de Futuros
        
        sucesso_conexao = False
        # Resiliência: 3 tentativas automáticas antes de reportar falha
        for tentativa in range(1, 4):
            try:
                print(f"📡 Tentativa {tentativa}/3: Sincronizando mercados para {moeda}...")
                corretora_bingx.fetch_ticker(par_a_vista)
                corretora_mexc.fetch_ticker(par_a_vista)
                sucesso_conexao = True
                break 
            except Exception:
                if tentativa < 3:
                    print(f"🔄 Falha na sincronização. Tentando novamente em 2s...")
                    time.sleep(2)
                else:
                    print(f"\n❌ MOEDA NÃO LOCALIZADA!")
                    print(f"O par {moeda} não foi encontrado simultaneamente na BINGX e MEXC.")
        
        if not sucesso_conexao: continue

        try:
            while True:
                # Coleta de preços em tempo real (Livro de Ordens)
                # ask = preço para COMPRAR | bid = preço para VENDER
                dados_bingx_spot = corretora_bingx.fetch_ticker(par_a_vista)
                dados_bingx_fut  = corretora_bingx.fetch_ticker(par_futuros)
                dados_mexc_spot  = corretora_mexc.fetch_ticker(par_a_vista)
                dados_mexc_fut   = corretora_mexc.fetch_ticker(par_futuros)

                # Função interna para calcular a diferença percentual (Spread)
                def calcular_spread(preco_compra, preco_venda): 
                    return ((preco_venda / preco_compra) - 1) * 100

                limpar_tela()
                print("="*75)
                print(f" 🚀 MONITOR PRO | {moeda} | {time.strftime('%H:%M:%S')} | @MLINX")
                print("="*75)

                # --- ESTRATÉGIA 1: COMPRA À VISTA (SPOT) vs VENDA EM FUTUROS (SHORT) ---
                print(f"\n💎 [ ESTRATÉGIA: SPOT vs SHORT ]")
                
                # Opção A: Compra Spot na BingX e Vende Futuros na MEXC
                entrada_1A = calcular_spread(dados_bingx_spot['ask'], dados_mexc_fut['bid'])
                saida_est_1A = calcular_spread(dados_mexc_fut['ask'], dados_bingx_spot['bid']) 
                print(f" 🟢 Ent: Spot(BN)/Fut(MX): {entrada_1A:>7.3f}% | 🔴 Saída Est: {saida_est_1A:>7.3f}%")

                # Opção B: Compra Spot na MEXC e Vende Futuros na BingX
                entrada_1B = calcular_spread(dados_mexc_spot['ask'], dados_bingx_fut['bid'])
                saida_est_1B = calcular_spread(dados_bingx_fut['ask'], dados_mexc_spot['bid'])
                print(f" 🟢 Ent: Spot(MX)/Fut(BN): {entrada_1B:>7.3f}% | 🔴 Saída Est: {saida_est_1B:>7.3f}%")

                # --- ESTRATÉGIA 2: LONG EM FUTUROS vs SHORT EM FUTUROS (ARBITRAGEM DE TAXAS) ---
                print(f"\n📉 [ ESTRATÉGIA: LONG (FUT) vs SHORT (FUT) ]")
                
                # Opção A: Compra Futuros BingX e Vende Futuros MEXC
                entrada_2A = calcular_spread(dados_bingx_fut['ask'], dados_mexc_fut['bid'])
                saida_est_2A = calcular_spread(dados_mexc_fut['ask'], dados_bingx_fut['bid'])
                print(f" 🟢 Ent: Fut(BN) / Fut(MX): {entrada_2A:>7.3f}% | 🔴 Saída Est: {saida_est_2A:>7.3f}%")

                # Opção B: Compra Futuros MEXC e Vende Futuros BingX
                entrada_2B = calcular_spread(dados_mexc_fut['ask'], dados_bingx_fut['bid'])
                saida_est_2B = calcular_spread(dados_bingx_fut['ask'], dados_mexc_fut['bid'])
                print(f" 🟢 Ent: Fut(MX) / Fut(BN): {entrada_2B:>7.3f}% | 🔴 Saída Est: {saida_est_2B:>7.3f}%")

                print(f"\n" + "-"*75)
                # Max() encontra o maior valor entre todas as entradas calculadas
                maior_entrada = max(entrada_1A, entrada_1B, entrada_2A, entrada_2B)
                print(f"🏆 MAIOR SPREAD DE ENTRADA: {maior_entrada:.3f}%")

                if maior_entrada > 0.15:
                    print("🔥 OPORTUNIDADE IDENTIFICADA: Analise a liquidez para execução.")

                print("\n(Ctrl+C para monitorar outra moeda)")
                time.sleep(1)
                
        except KeyboardInterrupt:
            # Captura o Ctrl+C para permitir que o usuário troque de moeda sem fechar o programa
            print(f"\nSaindo do monitoramento de {moeda}...")
            continue

if __name__ == "__main__":
    monitorar_arbitragem()