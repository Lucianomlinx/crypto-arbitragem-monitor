# Monitor de Arbitragem MEXC × BingX

Versão oficial de **monitoramento público** das exchanges **MEXC e BingX**. O backend usa os endpoints REST oficiais, mede a latência de cada chamada e aplica orçamentos locais de requisição. A versão atual é **dry-run**: não usa API keys, não envia ordens e não executa operações automaticamente.

## Operações suportadas

A matriz é deliberadamente limitada a dois tipos de operação:

| Tipo | Rotas calculadas entre BingX e MEXC |
| --- | --- |
| **Futuros × Futuros** | compra Futuros BingX/venda Futuros MEXC; compra Futuros MEXC/venda Futuros BingX |
| **Spot → Futuros** | compra Spot BingX/venda Futuros MEXC; compra Spot MEXC/venda Futuros BingX |

**Não estão incluídos Spot/Spot nem Futuros/Spot.** Em Spot → Futuros a direção é fixa: comprar no Spot e vender no Futuros. As duas alocações de exchanges são rotas do mesmo tipo de operação.

## Regra de spread e persistência

Para cada rota, o spread bruto é:

```text
(sell.bid / buy.ask - 1) × 100
```

Um sinal persistente exige:

- spread bruto **≥ 5%**;
- spread mantido em amostras válidas por **pelo menos 2 segundos**;
- pelo menos duas amostras válidas na janela;
- reinício da contagem se o spread cair, se houver erro, se a leg faltar ou se a amostra estiver antiga.

O spread bruto **não é lucro garantido**. Taxas, slippage, funding, liquidez, contract size e latência ainda precisam ser revisados antes de qualquer entrada ou ordem real.

## Arquivos principais

- `api.py`: FastAPI, health check, acompanhamento do par e varredura agregada;
- `main.py`: terminal interativo ou leitura única;
- `arbitrage/clients.py`: clientes REST públicos e parsers MEXC/BingX;
- `arbitrage/limits.py`: filas thread-safe por peso, janela, IP/endpoint e backoff;
- `arbitrage/strategy.py`: spread e persistência de 5%/2s;
- `arbitrage/operations.py`: matriz de operações permitida;
- `arbitrage/models.py`: cotações, custos e planner em quantidade base;
- `arbitrage/monitor.py`: concorrência limitada, cache da varredura e agrupamento dos sinais;
- `index.html` + `script.js` + `style.css`: painel responsivo, com tema local e pela mesma origem da API;
- `tests/`: testes com mocks, sem rede e sem credenciais.

A varredura inicial agregada é separada do acompanhamento do par selecionado. A varredura produz **candidatos**, não sinais persistentes; o acompanhamento mantém o estado de persistência por par, tipo de operação e direção.

## Endpoints e limites

Os limites não são uma taxa universal por exchange. O cliente separa orçamentos por endpoint, peso, IP e escopo; endpoints privados por UID/conta não são usados nesta versão.

| Exchange/mercado | Endpoint público | Regra consultada e tratamento local |
| --- | --- | --- |
| MEXC Spot | `GET /api/v3/ticker/24hr` | página declara `Weight(IP)=25`; pool IP de 300 peso/10s |
| MEXC Futuros | `GET /api/v1/contract/ticker` | a página consultada não expôs peso/limite; o cliente usa orçamento local conservador e sinaliza isso nos metadados |
| BingX Spot | `GET /openApi/spot/v2/quote/ticker` | OpenAPI atual declara `300/10s` por IP/endpoint |
| BingX Swap | `GET /openApi/swap/v2/quote/ticker` | OpenAPI atual declara `300/10s` por IP/endpoint |
| BingX funding | `GET /openApi/swap/v2/quote/premiumIndex` | OpenAPI atual declara `300/10s`; consultado somente para Futuros individual |

Há uma margem local adicional: a varredura agregada da MEXC Spot usa peso conservador de 100, e o pool local compartilhado da BingX usa 300/10s porque há anúncios anteriores com valores diferentes. **Esses valores locais não são garantia de cota do servidor.** Antes de produção, confirme a página atual de cada endpoint e ajuste a configuração se necessário.

Responses `418`/`429`, bloqueios WAF e `Retry-After` são tratados. Na BingX, o código `100410` distingue throttling instantâneo (backoff exponencial com jitter) de bloqueio temporário com `Retry-After`/timestamp; o polling para durante o bloqueio. Não se assume que todo `100410` exija 300 segundos.

## Latência, custos e quantidade base

- cada chamada REST mede o tempo de ida e volta em milissegundos;
- o painel mostra a latência das legs e um aviso quando ela supera o limite de revisão configurado;
- `CostModel` não presume taxas oficiais: sem confirmação explícita dos custos, `net_spread_pct` fica `null`;
- o planner recebe **quantidade da moeda/base**, nunca valor em USDT como entrada;
- Futuros usa quantidades em contracts na API; a conversão para base exige `contract_size` validado em unidade base. Sem esse dado, liquidez não é marcada como validada;
- não há transportador de ordens no projeto nesta etapa.

## Instalação e execução

Requer Python 3.10+.

```bash
python3 -m venv .venv
source .venv/bin/activate          # Windows PowerShell: .venv\Scripts\Activate
pip install -r requirements.txt
uvicorn api:app --host 0.0.0.0 --port 8000
```

Abra a URL/preview fornecida pelo ambiente. O FastAPI também serve `index.html`, `script.js` e `style.css`; o navegador usa URLs relativas, sem chamar `localhost` para outro serviço.

No painel, informe a moeda/base e clique em **Monitorar** ou pressione **Enter**. Os controles **Pausar/Retomar** e **Atualizar** permitem revisar o monitoramento sem enviar ordens. Os cards apresentam spread bruto, persistência, latência, preços de referência e pendências de custos; a execução permanece bloqueada.

Terminal:

```bash
python main.py --moeda BTC --once
python main.py --moeda BTC
```

API:

```text
GET /health
GET /arbitragem/BTC
GET /scan?operation=futures_futures&moeda=BTC
GET /scan?operation=spot_futures&moeda=BTC
```

`CORS_ORIGINS` pode receber uma lista separada por vírgulas se o painel for hospedado em outra origem. Por padrão, não há CORS aberto.

## Testes

```bash
python3 -m unittest discover -s tests -v
node --check tampermonkey-monitor.user.js
node --check tampermonkey-monitor-simulation.user.js
node --check tampermonkey-monitor-dom.user.js
```

Os testes Python cobrem parsers oficiais com mocks, pesos/janelas, `Retry-After`, `100410`, persistência, cache, rotas permitidas e planner em quantidade base. Os mocks de userscript cobrem entrada/saída de paper trading e assistente DOM sem cliques automáticos. Eles não validam os layouts reais das exchanges nem permissões de API.

## Antes de ordens reais

A execução real permanece desligada até:

1. testes de execução com mocks e ambiente de homologação disponível;
2. confirmação dos endpoints, permissões, IP whitelist e limites por UID/conta;
3. revisão de taxas, slippage, funding, liquidez, contract size e latência;
4. uso de chaves com permissões mínimas, sem withdrawal;
5. confirmação explícita do usuário para cada execução.

Nenhum desses passos substitui a revisão de um spread bruto alto.

## Userscripts Tampermonkey

As duas versões anteriores foram preservadas, e há um assistente DOM separado:

- **`tampermonkey-monitor.user.js`**: versão original do painel de preços públicos em tempo real para nove exchanges, com links por par, filtros, paginação e comparação entre venues.
- **`tampermonkey-monitor-simulation.user.js`**: versão com **paper trading local**, sinais opcionais e simulação de entrada/saída. Ela não usa API keys, não clica na exchange e não envia ordens reais. A entrada e a saída da posição usam **quantidade da moeda/base**, com contabilidade virtual em USDT separada.
- **`tampermonkey-monitor-dom.user.js`**: assistente gratuito sem API da corretora que identifica par, campo de **quantidade da moeda** e botão por elementos HTML. Ele somente pré-preenche após revisão; não clica na ordem nem envia ordens reais.

Consulte o [guia de instalação, uso e limitações](TAMPERMONKEY.md) antes de instalar qualquer uma das versões. A cobertura de outras exchanges desses scripts independentes não altera a matriz oficial do backend, que é restrita a MEXC e BingX.

## Autor e aviso

Desenvolvido por Luciano Machado @MLINX. Este é um projeto de monitoramento e estudo; não é recomendação financeira nem garantia de resultado.
