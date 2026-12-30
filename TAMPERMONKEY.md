# Monitor Cripto para Tampermonkey

Este repositório contém as versões independentes do userscript. A versão original foi preservada; a simulação e o assistente DOM são versões separadas:

| Arquivo | Finalidade |
| --- | --- |
| `tampermonkey-monitor.user.js` | Versão original: dados públicos, painel, filtros, paginação, links e comparação. |
| `tampermonkey-monitor-simulation.user.js` | Mesmo monitoramento acrescido de **paper trading local**, sinais opcionais e simulação de entrada/saída. |
| `tampermonkey-monitor-dom.user.js` | Assistente de **DOM com confirmação manual**: detecta par, campo de quantidade e botão, mas não envia ordens. |

Nenhuma versão precisa do FastAPI, do CCXT ou de um servidor local. Os dados são obtidos de endpoints públicos de mercado. A versão de simulação **não executa ordens reais**, não usa API keys e não clica nos botões da exchange.

A cobertura de outras exchanges abaixo pertence somente aos userscripts independentes e legados. A integração oficial do backend continua restrita a **MEXC e BingX**, com as rotas Futuros/Futuros e Spot→Futuros.

## Instalação

1. Instale e habilite o **Tampermonkey** no navegador.
2. Abra o arquivo da versão desejada ou crie um script novo e cole o conteúdo dele.
3. Salve, habilite o userscript e recarregue a página.
4. Para a versão de simulação, abra o painel e clique em **Paper** ou no botão **Simular** de uma linha USDT.
5. Para o assistente DOM, abra uma página de negociação suportada e use o botão **Assistente DOM** no canto inferior esquerdo. Clique em **Analisar página**, informe a **quantidade da moeda** e revise o preenchimento antes de agir manualmente na exchange.

Os painéis abrem automaticamente quando aplicável. Para reabri-los depois de minimizados, use **Monitor Cripto** (original), **Simulação Cripto** (simulação) ou **Assistente DOM** (DOM). Recomenda-se instalar apenas uma versão por vez para evitar painéis sobrepostos.

## Recursos da versão original

- **MEXC, BingX, Gate, Bitget, KuCoin, OKX, XT, OurBit e LBank**.
- Busca por moeda/par, filtros por exchange, mercado e moeda de cotação.
- Paginação visual de 25, 50, 100 ou 250 linhas; a varredura não descarta os pares por causa da paginação.
- Botão **Abrir** em cada par, abrindo a exchange somente após o clique do usuário.
- Botão **Comparar** para ver os venues já carregados para o mesmo par.
- Atualização automática configurável de 10 a 120 segundos, com pausa e atualização manual.

## Paper trading da versão de simulação

A segunda versão mantém os dados públicos e adiciona uma simulação local:

- saldo virtual inicial de **1.000 USDT**;
- uma posição simulada por vez;
- quantidade da entrada informada em **moeda/base** e pares com cotação **USDT**;
- entrada simulada pelo **ask** e saída simulada pelo **bid**, com fallback para o último preço quando bid/ask não estão disponíveis;
- cálculo virtual de notional e resultado em USDT, enquanto quantidade de entrada e saída permanece em moeda/base;
- sinais opcionais de entrada/saída com limiar configurável; os sinais **apenas aparecem no painel, e nada é executado automaticamente**;
- configurações de quantidade e limiar são salvas localmente. Saldo, posição e resultado são da sessão e são reiniciados ao recarregar a página.

A simulação não inclui taxas, slippage, funding, liquidez ou risco de execução. Ela não deve ser interpretada como lucro real de arbitragem.

## Assistente DOM sem API da corretora

A terceira versão, **`tampermonkey-monitor-dom.user.js`**, foi criada para a abordagem de identificação pelos elementos HTML, sem usar API keys ou endpoints privados da corretora:

- reconhece MEXC, BingX, Gate, Bitget, KuCoin, OKX, XT, OurBit e LBank pelo hostname;
- tenta identificar o par pela URL, parâmetros como `symbol`/`instId`, atributos `data-*`, títulos e elementos da página;
- localiza campos de **quantidade da moeda** e botões de entrada/compra ou saída/venda por texto, labels e atributos;
- acompanha o DOM com `MutationObserver` para formulários renderizados dinamicamente;
- permite revisar exchange, par, ação, quantidade e seletores antes de preencher;
- preenche somente o campo de quantidade com eventos `input` e `change`;
- **não clica no botão da ordem e não envia nenhuma ordem real**. O usuário revisa e clica manualmente na exchange.

Os seletores podem mudar quando uma exchange altera seu layout. Por isso, a versão precisa ser testada em cada página real antes de ser usada. Ela não substitui uma integração oficial para execução automática confiável. A sessão do navegador continua sendo necessária se você quiser negociar manualmente.

## Cobertura dos endpoints

A cobertura é a dos endpoints públicos usados pelos arquivos, não uma promessa de que todas as exchanges ofereçam spot e futuros:

| Exchange | Dados incluídos |
| --- | --- |
| MEXC | Spot e contratos/futuros retornados pelo endpoint de tickers |
| BingX | Spot e swap/perpetual |
| Gate | Spot e futuros USDT |
| Bitget | Spot e futures USDT |
| KuCoin | Spot e futuros retornados por `allTickers` |
| OKX | Spot e swaps |
| XT | Spot e futuros lineares |
| OurBit | Futuros; spot não incluído porque o endpoint público testado não funcionou e exige `symbol` por par |
| LBank | Spot e futuros lineares pela **API v3** |

**Limitações observadas em 30/12/2026:**

- O endpoint público de spot da OurBit retornou **HTTP 500** durante a validação neste ambiente e a documentação exige `symbol` por par. Para não gerar uma requisição inválida nem uma varredura por moeda, o adaptador de spot foi removido. Os futuros da OurBit continuam no painel.
- A API v3 da LBank está documentada como pública para `POST /api/v3/market/tickers-full`, com `category=spot` ou `category=linear` e cabeçalho `ex-timestamp`. O script implementa esse formato; o POST real precisa ser conferido no navegador/Tampermonkey porque o ambiente de validação não permite executá-lo diretamente.
- Gate e Bitget futuros são limitados aos contratos USDT retornados pelos endpoints configurados. XT futuros são lineares. Outros contratos só aparecem se forem retornados pelo endpoint correspondente.
- No KuCoin Futuros, o payload de `allTickers` traz o último trade e o melhor bid/ask; ele não fornece todas as estatísticas de 24h usadas nas outras fontes.
- A versão de simulação corrige o caminho de futuros da KuCoin para `/trade/futures/<símbolo>`. A versão original é preservada como a entrega anterior.

## Limite de requisições

Para não sobrecarregar as APIs:

- no máximo **2 requisições simultâneas**;
- intervalo mínimo de **500 ms** entre inícios de requisição;
- timeout de **12 segundos** por requisição;
- atualização padrão de **15 segundos**, com mínimo de **10 segundos**;
- uma fonte que falhar entra em **backoff de 5 minutos**;
- o carregamento inicial usa endpoints agregados de tickers, não uma requisição por moeda.

O painel pausa a varredura automática quando a página fica oculta.

## Spread e links

O spread exibido é uma referência bruta calculada entre venues diferentes para o mesmo base/quote:

```text
(melhor bid / menor ask - 1) × 100
```

Ele **pode misturar Spot e Futuros** e não inclui taxas, slippage, funding, liquidez, profundidade ou risco de execução. Não representa lucro garantido de arbitragem.

Os links são gerados para as páginas de negociação das exchanges e abrem em uma nova aba somente quando o usuário clica. O userscript não executa ordens, não usa API keys e não chama endpoints privados.

## CORS e permissões

O script prefere `GM_xmlhttpRequest`, declarado com `@grant` e com os hosts em `@connect`, para contornar as restrições de CORS do navegador. Se essa permissão não estiver disponível, ele tenta `fetch`; nesse caso, a política de CORS de cada exchange pode bloquear a leitura.

## Validação realizada

- `node --check` nos userscripts original, de simulação e de DOM.
- Testes dos adaptadores da versão original com respostas representativas, formatos de símbolo, cálculo de variação e filtro de preços zerados.
- Teste de DOM simulado da versão de simulação: 17 fontes/requisições/linhas, 9 exchanges no mock, dois POSTs LBank simulados, links, busca/paginação, comparação e ciclo de entrada/saída do paper trading em quantidade base.
- Teste de DOM simulado do assistente: detecção de par/campo/botão na MEXC e na Gate, formulário dinâmico, revisão e preenchimento de quantidade, sem cliques automáticos nos botões de ordem.
- Consultas públicas de ticker foram verificadas para MEXC, BingX, Gate, Bitget, KuCoin, OKX, XT e OurBit futuros.

O teste final dentro do Tampermonkey em um navegador real ainda é necessário, especialmente para o POST público da LBank v3, para confirmar as permissões de cada host, para validar os links das exchanges e para ajustar os seletores do assistente DOM em cada layout real.
