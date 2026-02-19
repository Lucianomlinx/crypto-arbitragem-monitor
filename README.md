
## 🚀 MONITOR PRO - Arbitragem Crypto em Tempo Real
O Monitor Pro é um dashboard de alta performance desenvolvido para identificar oportunidades de arbitragem entre as exchanges BingX e MEXC em tempo real. O projeto utiliza uma arquitetura desacoplada com um back-end robusto em Python e um front-end reativo com estética Cyberpunk.

## 🛠️ Stack Tecnológica
**Back-end Python 3.10+:**
Linguagem base para processamento de dados.

**FastAPI:** 
Framework web de alta performance para a criação da API.

**CCXT:** 
Biblioteca padrão da indústria para integração com APIs de criptomoedas.

**Uvicorn:**
Servidor ASGI para execução da aplicação.

**Front-end**

**Tailwind CSS:**
Estilização moderna.

**JavaScript (ES6+):**
Lógica de consumo assíncrono e gerenciamento de estados.

**CSS Custom (Neon Theme):**
Identidade visual exclusiva @MLINX.

## ✨ Funcionalidades Principais
**Monitoramento Dual:** Rastreia spreads em mercados Spot vs Short e Long vs Short (Futuros).

**Atualização em Tempo Real:** Polling inteligente a cada 3 segundos.

**Gestão de Race Conditions:** Lógica implementada para garantir que apenas os dados do ativo selecionado sejam exibidos, evitando conflitos de rede.

**UX Resiliente:** Tratamento de erros detalhado para moedas não encontradas ou falhas de conexão com exchanges.

**Interface Neon:** Dashboard otimizado para visualização de dados financeiros em ambientes de baixa luminosidade.

## ⚙️ Instalação e Configuração

Siga os passos abaixo para rodar o projeto localmente:

1. **Clone o repositório:**
   ```bash
   git clone https://github.com/Lucianomlinx/crypto-arbitragem-monitor.git
2. **Crie o ambiente virtual:**
   ```bash
   python -m venv .venv
   ``` 
3. **Ative o ambiente virtual:**

   **No Windows (PowerShell):**
   ```powershell
   .\.venv\Scripts\activate
   ```
    **No Linux / Mac / Git Bash:**
    ```bash
    source .venv/bin/activate
    ```
4. **Inicie o servidor da API:**
    ```
    Bash
    uvicorn api:app --reload
    ```

5. **Abra o Front-end:**

    Basta abrir o arquivo index.html no seu navegador de preferência.




## 🧠 Lógica de Cálculo (Spread)

O sistema calcula a diferença percentual entre os preços de Ask (compra) e Bid (venda) utilizando a fórmula:$$Spread_{\%} = \left( \frac{Preço_{Venda}}{Preço_{Compra}} - 1 \right) \times 100$$

## 👤 Autor
**Desenvolvido por Luciano Machado @MLINX**.
Estudante de Engenharia de Software e entusiasta em soluções de alta performance para o mercado financeiro.