// ==UserScript==
// @name         Monitor Cripto — Simulação (sem ordens reais)
// @namespace    crypto-arbitragem-monitor-simulation
// @version      1.0.0
// @description  Painel com preços públicos, sinais e paper trading. Não executa ordens nem usa API keys.
// @author       Luciano Machado
// @match        *://*/*
// @run-at       document-idle
// @noframes
// @grant        GM_xmlhttpRequest
// @connect      api.mexc.com
// @connect      contract.mexc.com
// @connect      open-api.bingx.com
// @connect      api.gateio.ws
// @connect      api.bitget.com
// @connect      api.kucoin.com
// @connect      api-futures.kucoin.com
// @connect      www.okx.com
// @connect      sapi.xt.com
// @connect      fapi.xt.com
// @connect      futures.ourbit.com
// @connect      openapi.lbank.com
// ==/UserScript==

(function () {
    'use strict';

    if (window.__cryptoMonitorNineSimulationLoaded) return;
    window.__cryptoMonitorNineSimulationLoaded = true;

    const EXCHANGES = {
        mexc: { name: 'MEXC' },
        bingx: { name: 'BingX' },
        gate: { name: 'Gate' },
        bitget: { name: 'Bitget' },
        kucoin: { name: 'KuCoin' },
        okx: { name: 'OKX' },
        xt: { name: 'XT' },
        ourbit: { name: 'OurBit' },
        lbank: { name: 'LBank' }
    };

    const SETTINGS_KEY = 'cryptoMonitorNineSimulation.settings.v1';
    const SIMULATION_SETTINGS_KEY = 'cryptoMonitorNineSimulation.paper.v1';
    const REQUEST_TIMEOUT_MS = 12000;
    const MAX_CONCURRENT_REQUESTS = 2;
    const REQUEST_GAP_MS = 500;
    const FAILURE_BACKOFF_MS = 5 * 60 * 1000;
    const DEFAULT_REFRESH_MS = 15000;
    const MIN_REFRESH_MS = 10000;

    function readSettings() {
        try {
            return JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') || {};
        } catch (_) {
            return {};
        }
    }

    const saved = readSettings();
    const savedSimulation = (() => {
        try {
            return JSON.parse(localStorage.getItem(SIMULATION_SETTINGS_KEY) || '{}') || {};
        } catch (_) {
            return {};
        }
    })();
    const state = {
        search: '',
        exchange: 'all',
        market: 'all',
        quote: 'all',
        sort: 'volume',
        page: 1,
        pageSize: [25, 50, 100, 250].includes(Number(saved.pageSize)) ? Number(saved.pageSize) : 50,
        refreshMs: Number(saved.refreshMs) >= MIN_REFRESH_MS ? Number(saved.refreshMs) : DEFAULT_REFRESH_MS,
        paused: false,
        refreshing: false,
        rows: [],
        rowsBySource: new Map(),
        statuses: new Map(),
        visibleRows: [],
        lastSuccessAt: null,
        simulation: {
            selectedId: null,
            quantity: Number(savedSimulation.quantity) > 0 ? Number(savedSimulation.quantity) : 1,
            thresholdPct: Number(savedSimulation.thresholdPct) >= 0 ? Number(savedSimulation.thresholdPct) : 1,
            auto: false,
            balance: 1000,
            position: null,
            lastResult: null,
            signal: null,
            message: '',
            modalType: null
        }
    };

    let ui = null;
    let refreshTimer = null;

    function saveSettings() {
        try {
            localStorage.setItem(SETTINGS_KEY, JSON.stringify({
                pageSize: state.pageSize,
                refreshMs: state.refreshMs,
                sort: state.sort
            }));
        } catch (_) {
            // O painel continua funcionando sem persistência do navegador.
        }
    }

    function saveSimulationSettings() {
        try {
            localStorage.setItem(SIMULATION_SETTINGS_KEY, JSON.stringify({
                quantity: state.simulation.quantity,
                thresholdPct: state.simulation.thresholdPct
            }));
        } catch (_) {
            // A simulação continua funcionando sem persistência.
        }
    }

    function canSimulate(row) {
        return Boolean(row && row.quote === 'USDT');
    }

    function selectedSimulationRow() {
        const simulation = state.simulation;
        const id = simulation.position ? simulation.position.rowId : simulation.selectedId;
        return state.rows.find(row => row.id === id) || null;
    }

    function simulationPrice(row, side) {
        if (!row) return null;
        const bid = num(row.bid);
        const ask = num(row.ask);
        const last = num(row.last);
        const price = side === 'entry'
            ? (ask !== null && ask > 0 ? ask : last)
            : (bid !== null && bid > 0 ? bid : last);
        return price !== null && price > 0 ? price : null;
    }

    function simulateEntry(row) {
        const simulation = state.simulation;
        if (!canSimulate(row)) {
            simulation.message = 'Selecione um par com cotação USDT.';
            renderSimulation();
            return false;
        }
        if (simulation.position) {
            simulation.message = 'Já existe uma posição simulada aberta. Faça a saída antes de entrar novamente.';
            renderSimulation();
            return false;
        }
        // A entrada é sempre quantidade da moeda/base, nunca um valor USDT.
        const quantity = num(simulation.quantity);
        const price = simulationPrice(row, 'entry');
        if (quantity === null || quantity <= 0 || price === null) {
            simulation.message = 'Informe uma quantidade base válida e aguarde um preço positivo.';
            renderSimulation();
            return false;
        }
        const notional = quantity * price;
        if (!Number.isFinite(notional) || notional <= 0) {
            simulation.message = 'Não foi possível calcular o notional da entrada.';
            renderSimulation();
            return false;
        }
        if (notional > simulation.balance) {
            simulation.message = 'O notional da entrada é maior que o saldo virtual em USDT.';
            renderSimulation();
            return false;
        }
        simulation.balance = Math.max(0, simulation.balance - notional);
        simulation.position = {
            rowId: row.id,
            pair: row.display,
            exchange: row.exchangeName,
            market: row.marketLabel,
            quote: row.quote,
            base: row.base || 'moeda',
            entryPrice: price,
            quantity,
            // amount é somente a contabilidade interna do notional virtual.
            amount: notional,
            entryAt: Date.now()
        };
        simulation.selectedId = row.id;
        simulation.lastResult = null;
        simulation.signal = 'ENTRADA SIMULADA';
        simulation.message = `Entrada simulada de ${formatNumber(quantity)} ${row.base || 'moeda'} a ${formatNumber(price)} ${row.quote}. Nenhuma ordem real foi enviada.`;
        renderSimulation();
        return true;
    }

    function simulateExit(row) {
        const simulation = state.simulation;
        const position = simulation.position;
        if (!position) {
            simulation.message = 'Não há posição simulada aberta.';
            renderSimulation();
            return false;
        }
        const current = state.rows.find(item => item.id === position.rowId) || null;
        const price = simulationPrice(current, 'exit');
        if (!current || price === null) {
            simulation.message = 'Aguarde os dados atualizados do par para simular a saída.';
            renderSimulation();
            return false;
        }
        const proceeds = position.quantity * price;
        const pnl = proceeds - position.amount;
        simulation.balance += proceeds;
        simulation.lastResult = {
            pair: position.pair,
            quote: position.quote,
            base: position.base || 'moeda',
            quantity: position.quantity,
            pnl,
            returnPct: position.amount > 0 ? (pnl / position.amount) * 100 : null
        };
        simulation.position = null;
        simulation.signal = 'SAÍDA SIMULADA';
        simulation.message = `Saída simulada de ${formatNumber(position.quantity)} ${position.base || 'moeda'} a ${formatNumber(price)} ${position.quote}. Resultado virtual: ${formatNumber(pnl)} ${position.quote}.`;
        renderSimulation();
        return true;
    }

    function evaluateSimulationSignals() {
        const simulation = state.simulation;
        if (!simulation.auto || simulation.modalType !== 'simulation') return;
        const row = selectedSimulationRow();
        if (!canSimulate(row)) {
            simulation.signal = 'AGUARDANDO DADOS';
            return;
        }
        const threshold = Math.max(0.1, num(simulation.thresholdPct) || 1);
        const change = num(row.changePct);
        if (simulation.position) {
            const currentPrice = simulationPrice(row, 'exit');
            const target = simulation.position.entryPrice * (1 + threshold / 100);
            const stop = simulation.position.entryPrice * (1 - threshold / 100);
            const targetHit = currentPrice !== null && (currentPrice >= target || currentPrice <= stop);
            const changeHit = change !== null && change <= -threshold;
            simulation.signal = targetHit || changeHit
                ? 'SAÍDA (sinal) — não executa'
                : 'POSIÇÃO ABERTA — aguardando';
        } else if (change !== null && change >= threshold) {
            simulation.signal = 'ENTRADA (sinal) — não executa';
        } else {
            simulation.signal = 'AGUARDANDO SINAL';
        }
    }

    function num(value) {
        if (value === null || value === undefined || value === '') return null;
        if (typeof value === 'string') value = value.trim().replace(/%$/, '');
        const number = Number(value);
        return Number.isFinite(number) ? number : null;
    }

    function percent(value, multiplier) {
        const number = num(value);
        if (number === null) return null;
        if (typeof value === 'string' && value.includes('%')) return number;
        return number * (multiplier === undefined ? 1 : multiplier);
    }

    function changeFromOpen(last, open) {
        const current = num(last);
        const previous = num(open);
        if (current === null || previous === null || previous <= 0) return null;
        return (current / previous - 1) * 100;
    }

    function delay(milliseconds) {
        return new Promise(resolve => setTimeout(resolve, milliseconds));
    }

    function escapeHtml(value) {
        return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, character => ({
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#39;'
        })[character]);
    }

    function formatNumber(value, significantDigits) {
        const number = num(value);
        if (number === null) return '—';
        if (number === 0) return '0';
        const absolute = Math.abs(number);
        if (absolute < 0.000001 || absolute >= 1e12) {
            return number.toExponential(6).replace('.', ',');
        }
        return number.toLocaleString('pt-BR', {
            maximumSignificantDigits: significantDigits || 8
        });
    }

    function formatVolume(value) {
        const number = num(value);
        if (number === null) return '—';
        const absolute = Math.abs(number);
        if (absolute >= 1e9) return `${(number / 1e9).toFixed(2).replace('.', ',')}B`;
        if (absolute >= 1e6) return `${(number / 1e6).toFixed(2).replace('.', ',')}M`;
        if (absolute >= 1e3) return `${(number / 1e3).toFixed(2).replace('.', ',')}K`;
        return formatNumber(number, 6);
    }

    function formatPercent(value) {
        const number = num(value);
        if (number === null) return '—';
        return `${number > 0 ? '+' : ''}${number.toFixed(2).replace('.', ',')}%`;
    }

    function formatTime(value) {
        let timestamp = num(value);
        if (timestamp === null) return '—';
        // Some APIs return seconds instead of milliseconds.
        if (timestamp < 1e12) timestamp *= 1000;
        const date = new Date(timestamp);
        return Number.isNaN(date.getTime()) ? '—' : date.toLocaleTimeString('pt-BR');
    }

    function parsePair(rawSymbol) {
        const original = String(rawSymbol || '').trim();
        let normalized = original.toUpperCase().replace(/\s+/g, '');
        normalized = normalized.replace(/-SWAP$/, '');
        normalized = normalized.replace(/[_-]UMCBL$/, '');
        normalized = normalized.replace(/USDTM$/, 'USDT').replace(/USDCM$/, 'USDC').replace(/USDM$/, 'USD');

        if (normalized.includes('_') || normalized.includes('-')) {
            const pieces = normalized.split(/[_-]/).filter(Boolean);
            if (pieces.length >= 2) {
                const quote = pieces[pieces.length - 1];
                const base = pieces.slice(0, -1).join('-');
                if (base && quote) return makePair(base, quote, original);
            }
        }

        // Longer quotes must be tested before USD, otherwise BTCUSDT becomes BTCUS + T.
        const quotes = ['USDT', 'USDC', 'USDS', 'USD1', 'BRL', 'BTC', 'ETH', 'BNB', 'TRY', 'EUR', 'USD'];
        for (const quote of quotes) {
            if (normalized.endsWith(quote) && normalized.length > quote.length) {
                return makePair(normalized.slice(0, -quote.length), quote, original);
            }
        }
        return makePair('', '', original);
    }

    function makePair(base, quote, original) {
        return {
            base: base || '',
            quote: quote || '',
            display: base && quote ? `${base}/${quote}` : (original || '—'),
            key: `${base || original || ''}|${quote || ''}`.toUpperCase()
        };
    }

    function pathSegment(value) {
        return encodeURIComponent(String(value || '').replace(/\//g, '_'));
    }

    function marketUrl(source, row) {
        const base = row.base || String(row.rawSymbol || '').replace(/[^a-z0-9]/gi, '');
        const quote = row.quote || '';
        const compact = `${base}${quote}`.toUpperCase();
        const underscored = `${base}_${quote}`.toUpperCase();
        const dashed = `${base}-${quote}`.toUpperCase();
        const lowerDashed = dashed.toLowerCase();
        const lowerUnderscored = underscored.toLowerCase();
        const futures = source.market === 'futures';

        switch (source.exchange) {
            case 'mexc':
                if (!futures) return `https://www.mexc.com/exchange/${pathSegment(underscored)}`;
                return quote === 'USD'
                    ? `https://www.mexc.com/futures/coin-m/${pathSegment(underscored)}`
                    : `https://www.mexc.com/futures/${pathSegment(underscored)}`;
            case 'bingx':
                return futures
                    ? `https://bingx.com/en/perpetual/${pathSegment(dashed)}`
                    : `https://bingx.com/spot/${pathSegment(dashed)}`;
            case 'gate':
                return futures
                    ? `https://www.gate.com/futures/${pathSegment((quote || 'USDT').toLowerCase())}/${pathSegment(underscored)}`
                    : `https://www.gate.com/trade/${pathSegment(underscored)}`;
            case 'bitget':
                return futures
                    ? `https://www.bitget.com/futures/${pathSegment((quote || 'USDT').toLowerCase())}/${pathSegment(compact)}`
                    : `https://www.bitget.com/spot/${pathSegment(compact)}`;
            case 'kucoin':
                return futures
                    ? `https://www.kucoin.com/trade/futures/${pathSegment(row.rawSymbol || `${compact}${quote === 'USDT' || quote === 'USDC' || quote === 'USD' ? 'M' : ''}`)}`
                    : `https://www.kucoin.com/trade/${pathSegment(dashed)}`;
            case 'okx':
                return futures
                    ? `https://www.okx.com/trade-swap/${pathSegment(`${lowerDashed}-swap`)}`
                    : `https://www.okx.com/trade-spot/${pathSegment(lowerDashed)}`;
            case 'xt':
                return futures
                    ? `https://www.xt.com/en/futures/trade/${pathSegment(lowerUnderscored)}`
                    : `https://www.xt.com/en/trade/${pathSegment(lowerUnderscored)}`;
            case 'ourbit':
                return futures
                    ? `https://futures.ourbit.com/exchange/${pathSegment(compact)}`
                    : `https://www.ourbit.com/exchange/${pathSegment(compact)}`;
            case 'lbank':
                return futures
                    ? `https://www.lbank.com/perpetual/${pathSegment(compact.toLowerCase())}`
                    : `https://www.lbank.com/spot/${pathSegment(lowerUnderscored)}`;
            default:
                return 'https://www.coingecko.com/';
        }
    }

    function makeRow(source, raw, values) {
        const rawSymbol = String(values.symbol || raw.symbol || raw.instId || raw.currency_pair || raw.contract || raw.s || '');
        const pair = parsePair(rawSymbol);
        const row = {
            ...pair,
            rawSymbol,
            last: num(values.last),
            bid: num(values.bid),
            ask: num(values.ask),
            high: num(values.high),
            low: num(values.low),
            volume: num(values.volume),
            quoteVolume: num(values.quoteVolume),
            changePct: num(values.changePct),
            timestamp: num(values.timestamp),
            fundingRate: num(values.fundingRate),
            indexPrice: num(values.indexPrice),
            markPrice: num(values.markPrice),
            spreadPct: null,
            sourceId: source.id,
            exchange: source.exchange,
            exchangeName: EXCHANGES[source.exchange].name,
            market: source.market,
            marketLabel: source.market === 'spot' ? 'Spot' : 'Futuros'
        };
        row.id = `${source.id}:${rawSymbol.toUpperCase()}`;
        row.url = marketUrl(source, row);
        return row;
    }

    function ensureSuccess(payload) {
        if (!payload || typeof payload !== 'object') throw new Error('Resposta inválida da API.');
        if (payload.success === false) throw new Error(payload.message || payload.msg || 'A API recusou a consulta.');
        if (Array.isArray(payload)) return;
        const code = payload.code !== undefined ? payload.code : (payload.returnCode !== undefined ? payload.returnCode : payload.rc);
        const accepted = new Set([0, '0', 200, '200', '00000', '200000']);
        if (code !== undefined && !accepted.has(code)) {
            const message = payload.msg || payload.message || payload.mc || payload.error;
            throw new Error(typeof message === 'string' ? message : `A API retornou o código ${code}.`);
        }
    }

    function extractRows(payload, path) {
        let value = payload;
        for (const key of path) {
            if (value === null || value === undefined) return null;
            value = value[key];
        }
        return Array.isArray(value) ? value : null;
    }

    function makeParser(path, map, fallbackPath) {
        return function (payload, source) {
            ensureSuccess(payload);
            const rows = extractRows(payload, path) || (fallbackPath ? extractRows(payload, fallbackPath) : null);
            if (!rows) throw new Error('A resposta não contém a lista de tickers esperada.');
            return rows.map(raw => {
                if (!raw || typeof raw !== 'object') return null;
                const values = map(raw, payload);
                if (!values || !values.symbol) return null;
                const row = makeRow(source, raw, values);
                if (![row.last, row.bid, row.ask].some(value => num(value) > 0)) return null;
                return row;
            }).filter(Boolean);
        };
    }

    const SOURCES = [
        {
            id: 'mexc-spot', exchange: 'mexc', market: 'spot', label: 'MEXC · Spot',
            url: 'https://api.mexc.com/api/v3/ticker/24hr',
            parse: makeParser([], raw => ({
                symbol: raw.symbol, last: raw.lastPrice, bid: raw.bidPrice, ask: raw.askPrice,
                high: raw.highPrice, low: raw.lowPrice, volume: raw.volume, quoteVolume: raw.quoteVolume,
                changePct: changeFromOpen(raw.lastPrice, raw.openPrice) ?? percent(raw.priceChangePercent, 100), timestamp: raw.closeTime
            }))
        },
        {
            id: 'mexc-futures', exchange: 'mexc', market: 'futures', label: 'MEXC · Futuros',
            url: 'https://contract.mexc.com/api/v1/contract/ticker',
            parse: makeParser(['data'], raw => ({
                symbol: raw.symbol, last: raw.lastPrice, bid: raw.bid1, ask: raw.ask1,
                high: raw.high24Price, low: raw.lower24Price, volume: raw.volume24, quoteVolume: raw.amount24,
                changePct: percent(raw.riseFallRate, 100), timestamp: raw.timestamp,
                fundingRate: raw.fundingRate, indexPrice: raw.indexPrice, markPrice: raw.fairPrice
            }))
        },
        {
            id: 'bingx-spot', exchange: 'bingx', market: 'spot', label: 'BingX · Spot',
            url: 'https://open-api.bingx.com/openApi/spot/v2/quote/ticker',
            parse: makeParser(['data'], raw => ({
                symbol: raw.symbol, last: raw.lastPrice, bid: raw.bidPrice, ask: raw.askPrice,
                high: raw.highPrice, low: raw.lowPrice, volume: raw.volume, quoteVolume: raw.quoteVolume,
                changePct: changeFromOpen(raw.lastPrice, raw.openPrice) ?? percent(raw.priceChangePercent, 1), timestamp: raw.closeTime
            }))
        },
        {
            id: 'bingx-futures', exchange: 'bingx', market: 'futures', label: 'BingX · Futuros',
            url: 'https://open-api.bingx.com/openApi/swap/v2/quote/ticker',
            parse: makeParser(['data'], raw => ({
                symbol: raw.symbol, last: raw.lastPrice, bid: raw.bidPrice, ask: raw.askPrice,
                high: raw.highPrice, low: raw.lowPrice, volume: raw.volume, quoteVolume: raw.quoteVolume,
                changePct: changeFromOpen(raw.lastPrice, raw.openPrice) ?? percent(raw.priceChangePercent, 1), timestamp: raw.closeTime
            }))
        },
        {
            id: 'gate-spot', exchange: 'gate', market: 'spot', label: 'Gate · Spot',
            url: 'https://api.gateio.ws/api/v4/spot/tickers',
            parse: makeParser([], raw => ({
                symbol: raw.currency_pair, last: raw.last, bid: raw.highest_bid, ask: raw.lowest_ask,
                high: raw.high_24h, low: raw.low_24h, volume: raw.base_volume, quoteVolume: raw.quote_volume,
                changePct: percent(raw.change_percentage, 1)
            }))
        },
        {
            id: 'gate-futures', exchange: 'gate', market: 'futures', label: 'Gate · Futuros USDT',
            url: 'https://api.gateio.ws/api/v4/futures/usdt/tickers',
            parse: makeParser([], raw => ({
                symbol: raw.contract, last: raw.last, bid: raw.highest_bid, ask: raw.lowest_ask,
                high: raw.high_24h, low: raw.low_24h, volume: raw.volume_24h_base, quoteVolume: raw.volume_24h_quote,
                changePct: percent(raw.change_percentage, 1), timestamp: raw.cur_time,
                fundingRate: raw.funding_rate, indexPrice: raw.index_price, markPrice: raw.mark_price
            }))
        },
        {
            id: 'bitget-spot', exchange: 'bitget', market: 'spot', label: 'Bitget · Spot',
            url: 'https://api.bitget.com/api/v2/spot/market/tickers',
            parse: makeParser(['data'], raw => ({
                symbol: raw.symbol, last: raw.lastPr, bid: raw.bidPr, ask: raw.askPr,
                high: raw.high24h, low: raw.low24h, volume: raw.baseVolume, quoteVolume: raw.usdtVolume || raw.quoteVolume,
                changePct: percent(raw.change24h, 100), timestamp: raw.ts
            }))
        },
        {
            id: 'bitget-futures', exchange: 'bitget', market: 'futures', label: 'Bitget · Futuros USDT',
            url: 'https://api.bitget.com/api/v2/mix/market/tickers?productType=USDT-FUTURES',
            parse: makeParser(['data'], raw => ({
                symbol: raw.symbol, last: raw.lastPr, bid: raw.bidPr, ask: raw.askPr,
                high: raw.high24h, low: raw.low24h, volume: raw.baseVolume, quoteVolume: raw.usdtVolume || raw.quoteVolume,
                changePct: percent(raw.change24h, 100), timestamp: raw.ts,
                fundingRate: raw.fundingRate, indexPrice: raw.indexPrice, markPrice: raw.markPrice
            }))
        },
        {
            id: 'kucoin-spot', exchange: 'kucoin', market: 'spot', label: 'KuCoin · Spot',
            url: 'https://api.kucoin.com/api/v1/market/allTickers',
            parse: makeParser(['data', 'ticker'], (raw, payload) => ({
                symbol: raw.symbol, last: raw.last, bid: raw.buy, ask: raw.sell,
                high: raw.high, low: raw.low, volume: raw.vol, quoteVolume: raw.volValue,
                changePct: percent(raw.changeRate, 100), timestamp: payload.data && payload.data.time
            }))
        },
        {
            id: 'kucoin-futures', exchange: 'kucoin', market: 'futures', label: 'KuCoin · Futuros',
            url: 'https://api-futures.kucoin.com/api/v1/allTickers',
            parse: makeParser(['data'], raw => ({
                symbol: raw.symbol, last: raw.price, bid: raw.bestBidPrice, ask: raw.bestAskPrice,
                high: raw.highPrice, low: raw.lowPrice, volume: raw.volumeOf24h, quoteVolume: raw.turnoverOf24h,
                changePct: raw.priceChgPct !== undefined ? percent(raw.priceChgPct, 100) : changeFromOpen(raw.price, raw.open),
                timestamp: num(raw.ts) ? num(raw.ts) / 1e6 : null
            }))
        },
        {
            id: 'okx-spot', exchange: 'okx', market: 'spot', label: 'OKX · Spot',
            url: 'https://www.okx.com/api/v5/market/tickers?instType=SPOT',
            parse: makeParser(['data'], raw => ({
                symbol: raw.instId, last: raw.last, bid: raw.bidPx, ask: raw.askPx,
                high: raw.high24h, low: raw.low24h, volume: raw.vol24h, quoteVolume: raw.volCcy24h,
                changePct: changeFromOpen(raw.last, raw.open24h), timestamp: raw.ts
            }))
        },
        {
            id: 'okx-futures', exchange: 'okx', market: 'futures', label: 'OKX · Swaps',
            url: 'https://www.okx.com/api/v5/market/tickers?instType=SWAP',
            parse: makeParser(['data'], raw => ({
                symbol: raw.instId, last: raw.last, bid: raw.bidPx, ask: raw.askPx,
                high: raw.high24h, low: raw.low24h, volume: raw.vol24h, quoteVolume: raw.volCcy24h,
                changePct: changeFromOpen(raw.last, raw.open24h), timestamp: raw.ts
            }))
        },
        {
            id: 'xt-spot', exchange: 'xt', market: 'spot', label: 'XT · Spot',
            url: 'https://sapi.xt.com/v4/public/ticker',
            parse: makeParser(['result'], raw => ({
                symbol: raw.s, last: raw.c, bid: raw.bp, ask: raw.ap,
                high: raw.h, low: raw.l, volume: raw.q, quoteVolume: raw.v,
                changePct: percent(raw.cr, 100), timestamp: raw.t
            }))
        },
        {
            id: 'xt-futures', exchange: 'xt', market: 'futures', label: 'XT · Futuros linear',
            url: 'https://fapi.xt.com/future/market/v1/public/q/tickers',
            parse: makeParser(['result'], raw => ({
                symbol: raw.s, last: raw.c, high: raw.h, low: raw.l,
                volume: raw.a, quoteVolume: raw.v, changePct: percent(raw.r, 100), timestamp: raw.t
            }))
        },
        {
            id: 'ourbit-futures', exchange: 'ourbit', market: 'futures', label: 'OurBit · Futuros',
            url: 'https://futures.ourbit.com/api/v1/contract/ticker',
            parse: makeParser(['data'], raw => ({
                symbol: raw.symbol, last: raw.lastPrice, bid: raw.bid1, ask: raw.ask1,
                high: raw.high24Price, low: raw.lower24Price, volume: raw.volume24, quoteVolume: raw.amount24,
                changePct: percent(raw.riseFallRate, 100), timestamp: raw.timestamp,
                fundingRate: raw.fundingRate, indexPrice: raw.indexPrice, markPrice: raw.fairPrice
            }))
        },
        {
            id: 'lbank-spot', exchange: 'lbank', market: 'spot', label: 'LBank · Spot (v3)',
            url: 'https://openapi.lbank.com/api/v3/market/tickers-full',
            request: { method: 'POST', body: { category: 'spot' } },
            parse: makeParser(['data', 'list'], raw => ({
                symbol: raw.s, last: raw.c, bid: raw.b, ask: raw.a, high: raw.h, low: raw.l,
                volume: raw.v, quoteVolume: raw.u, changePct: changeFromOpen(raw.c, raw.o) ?? percent(raw.p, 1), timestamp: raw.t
            }), ['data'])
        },
        {
            id: 'lbank-futures', exchange: 'lbank', market: 'futures', label: 'LBank · Futuros linear (v3)',
            url: 'https://openapi.lbank.com/api/v3/market/tickers-full',
            request: { method: 'POST', body: { category: 'linear', type: 'PERPETUAL' } },
            parse: makeParser(['data', 'list'], raw => ({
                symbol: raw.s, last: raw.c, bid: raw.b, ask: raw.a, high: raw.h, low: raw.l,
                volume: raw.v, quoteVolume: raw.u, changePct: changeFromOpen(raw.c, raw.o) ?? percent(raw.p, 1), timestamp: raw.t,
                fundingRate: raw.f, indexPrice: raw.i, markPrice: raw.m
            }), ['data'])
        }
    ];

    function timestampNanoseconds() {
        return (BigInt(Date.now()) * 1000000n).toString();
    }

    function gmRequest() {
        if (typeof GM_xmlhttpRequest === 'function') return GM_xmlhttpRequest;
        if (typeof GM !== 'undefined' && GM && typeof GM.xmlHttpRequest === 'function') {
            return GM.xmlHttpRequest.bind(GM);
        }
        return null;
    }

    function requestJson(source) {
        const request = source.request || {};
        const method = request.method || 'GET';
        const body = request.body ? JSON.stringify(request.body) : undefined;
        const headers = { Accept: 'application/json', ...(request.headers || {}) };
        if (body) headers['Content-Type'] = 'application/json';
        if (source.exchange === 'lbank') headers['ex-timestamp'] = timestampNanoseconds();

        const gm = gmRequest();
        if (gm) {
            return new Promise((resolve, reject) => {
                gm({
                    method,
                    url: source.url,
                    headers,
                    data: body,
                    timeout: REQUEST_TIMEOUT_MS,
                    anonymous: true,
                    onload(response) {
                        if (response.status < 200 || response.status >= 300) {
                            reject(new Error(`HTTP ${response.status}`));
                            return;
                        }
                        try {
                            resolve(JSON.parse(response.responseText));
                        } catch (_) {
                            reject(new Error('A resposta não é JSON válido.'));
                        }
                    },
                    onerror() { reject(new Error('Falha de rede ou permissão de conexão.')); },
                    ontimeout() { reject(new Error('Tempo limite da requisição excedido.')); },
                    onabort() { reject(new Error('Requisição cancelada.')); }
                });
            });
        }

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        return fetch(source.url, {
            method,
            headers,
            body,
            cache: 'no-store',
            credentials: 'omit',
            signal: controller.signal
        }).then(async response => {
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return response.json();
        }).finally(() => clearTimeout(timeout));
    }

    async function mapLimit(items, limit, worker) {
        let nextIndex = 0;
        const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
            while (nextIndex < items.length) {
                const index = nextIndex++;
                await worker(items[index], index);
            }
        });
        await Promise.all(runners);
    }

    function rebuildRows() {
        const unique = new Map();
        for (const rows of state.rowsBySource.values()) {
            for (const row of rows) {
                if (!unique.has(row.id)) unique.set(row.id, row);
            }
        }
        state.rows = Array.from(unique.values());
        calculateSpreads(state.rows);
    }

    function bestCrossVenueSpread(group) {
        const asks = group.filter(row => num(row.ask) > 0).sort((a, b) => a.ask - b.ask);
        const bids = group.filter(row => num(row.bid) > 0).sort((a, b) => b.bid - a.bid);
        let best = null;
        for (const buy of asks) {
            for (const sell of bids) {
                if (buy.exchange === sell.exchange && buy.market === sell.market) continue;
                const spread = (sell.bid / buy.ask - 1) * 100;
                if (!Number.isFinite(spread)) continue;
                if (!best || spread > best.spread) best = { spread, buy, sell };
            }
        }
        return best;
    }

    function calculateSpreads(rows) {
        const groups = new Map();
        for (const row of rows) {
            if (!row.base || !row.quote) continue;
            if (!groups.has(row.key)) groups.set(row.key, []);
            groups.get(row.key).push(row);
        }
        const spreads = new Map();
        for (const group of groups.values()) {
            const best = bestCrossVenueSpread(group);
            if (!best) continue;
            for (const row of group) spreads.set(row.id, best.spread);
        }
        for (const row of rows) row.spreadPct = spreads.has(row.id) ? spreads.get(row.id) : null;
    }

    async function refreshAll() {
        if (state.refreshing) return;
        state.refreshing = true;
        render();
        try {
            await mapLimit(SOURCES, MAX_CONCURRENT_REQUESTS, async source => {
                if (source.retryAfter && Date.now() < source.retryAfter) return;
                const elapsed = Date.now() - (source.lastRequest || 0);
                if (elapsed < REQUEST_GAP_MS) await delay(REQUEST_GAP_MS - elapsed);
                source.lastRequest = Date.now();
                try {
                    const payload = await requestJson(source);
                    const rows = source.parse(payload, source);
                    source.retryAfter = 0;
                    state.rowsBySource.set(source.id, rows);
                    state.statuses.set(source.id, { ok: true, count: rows.length, error: null, at: Date.now() });
                    state.lastSuccessAt = Date.now();
                } catch (error) {
                    source.retryAfter = Date.now() + FAILURE_BACKOFF_MS;
                    state.statuses.set(source.id, {
                        ok: false,
                        count: 0,
                        error: error && error.message ? error.message : String(error),
                        at: Date.now()
                    });
                }
                rebuildRows();
                render();
            });
        } finally {
            state.refreshing = false;
            render();
        }
    }

    function scheduleNext(delayMilliseconds) {
        clearTimeout(refreshTimer);
        const wait = Math.max(MIN_REFRESH_MS, delayMilliseconds || state.refreshMs);
        refreshTimer = setTimeout(async () => {
            if (!state.paused && !document.hidden) await refreshAll();
            if (!state.paused) scheduleNext(state.refreshMs);
        }, wait);
    }

    async function manualRefresh() {
        if (state.refreshing) return;
        await refreshAll();
        if (!state.paused) scheduleNext(state.refreshMs);
    }

    function setPanelOpen(open) {
        if (!ui) return;
        ui.panel.hidden = !open;
        ui.launcher.hidden = open;
        if (open) render();
    }

    function updateStatus() {
        if (!ui) return;
        const online = new Set(SOURCES.filter(source => {
            const status = state.statuses.get(source.id);
            return status && status.ok;
        }).map(source => source.exchange)).size;
        if (state.refreshing) ui.statusText.textContent = 'Atualizando dados públicos…';
        else if (state.paused) ui.statusText.textContent = 'Atualização automática pausada';
        else if (!state.lastSuccessAt) ui.statusText.textContent = 'Conectando às exchanges…';
        else ui.statusText.textContent = `${state.rows.length} pares carregados · ${online}/9 exchanges online`;
        ui.pauseButton.textContent = state.paused ? 'Retomar' : 'Pausar';
    }

    function renderQuoteOptions() {
        if (!ui) return;
        const quotes = Array.from(new Set(state.rows.map(row => row.quote).filter(Boolean))).sort();
        const signature = quotes.join('|');
        if (ui.quoteSelect.dataset.signature === signature) return;
        ui.quoteSelect.dataset.signature = signature;
        const current = state.quote;
        ui.quoteSelect.innerHTML = '<option value="all">Todas as moedas</option>' + quotes.map(quote =>
            `<option value="${escapeHtml(quote)}">${escapeHtml(quote)}</option>`
        ).join('');
        state.quote = quotes.includes(current) ? current : 'all';
        ui.quoteSelect.value = state.quote;
    }

    function filteredRows() {
        const query = state.search.trim().toLowerCase();
        const rows = state.rows.filter(row => {
            if (state.exchange !== 'all' && row.exchange !== state.exchange) return false;
            if (state.market !== 'all' && row.market !== state.market) return false;
            if (state.quote !== 'all' && row.quote !== state.quote) return false;
            if (query && !`${row.display} ${row.rawSymbol} ${row.exchangeName}`.toLowerCase().includes(query)) return false;
            return true;
        });
        rows.sort((a, b) => {
            if (state.sort === 'name') return a.display.localeCompare(b.display, 'pt-BR') || a.exchangeName.localeCompare(b.exchangeName);
            if (state.sort === 'change') return (b.changePct ?? -Infinity) - (a.changePct ?? -Infinity);
            if (state.sort === 'spread') return (b.spreadPct ?? -Infinity) - (a.spreadPct ?? -Infinity);
            if (state.sort === 'updated') return (b.timestamp || 0) - (a.timestamp || 0);
            return (b.quoteVolume ?? b.volume ?? 0) - (a.quoteVolume ?? a.volume ?? 0);
        });
        return rows;
    }

    function renderSummary() {
        const online = new Set(SOURCES.filter(source => {
            const status = state.statuses.get(source.id);
            return status && status.ok;
        }).map(source => source.exchange)).size;
        ui.summary.innerHTML = `
            <div class="stat"><span>Pares carregados</span><strong>${state.rows.length}</strong></div>
            <div class="stat"><span>Exchanges online</span><strong>${online}/9</strong></div>
            <div class="stat"><span>Última atualização</span><strong>${state.lastSuccessAt ? formatTime(state.lastSuccessAt) : '—'}</strong></div>
        `;
    }

    function renderErrors() {
        const failures = SOURCES.filter(source => {
            const status = state.statuses.get(source.id);
            return status && !status.ok;
        });
        ui.errors.hidden = failures.length === 0;
        if (!failures.length) {
            ui.errors.innerHTML = '';
            return;
        }
        ui.errors.innerHTML = `<details><summary>${failures.length} fonte(s) com erro — os demais dados continuam visíveis</summary><ul>${failures.map(source => {
            const status = state.statuses.get(source.id);
            const message = String(status.error || 'Erro desconhecido').slice(0, 180);
            return `<li><strong>${escapeHtml(source.label)}</strong>: ${escapeHtml(message)}</li>`;
        }).join('')}</ul></details>`;
    }

    function renderRows() {
        if (!ui) return;
        const rows = filteredRows();
        const pageCount = Math.max(1, Math.ceil(rows.length / state.pageSize));
        state.page = Math.min(Math.max(1, state.page), pageCount);
        const start = (state.page - 1) * state.pageSize;
        const visible = rows.slice(start, start + state.pageSize);
        state.visibleRows = visible;

        if (!visible.length) {
            ui.tbody.innerHTML = `<tr><td colspan="10" class="empty">${state.rows.length ? 'Nenhum par corresponde aos filtros.' : 'Aguardando os dados públicos das exchanges…'}</td></tr>`;
        } else {
            ui.tbody.innerHTML = visible.map((row, index) => {
                const changeClass = row.changePct > 0 ? 'positive' : (row.changePct < 0 ? 'negative' : '');
                const spreadClass = row.spreadPct > 0 ? 'positive' : (row.spreadPct < 0 ? 'negative' : '');
                return `<tr>
                    <td><strong>${escapeHtml(row.display)}</strong><small>${escapeHtml(row.rawSymbol)}</small></td>
                    <td>${escapeHtml(row.exchangeName)}</td>
                    <td><span class="badge ${row.market}">${escapeHtml(row.marketLabel)}</span></td>
                    <td class="number">${formatNumber(row.last)}</td>
                    <td class="number">${formatNumber(row.bid)}</td>
                    <td class="number">${formatNumber(row.ask)}</td>
                    <td class="number ${changeClass}">${formatPercent(row.changePct)}</td>
                    <td class="number">${formatVolume(row.quoteVolume ?? row.volume)}</td>
                    <td class="number ${spreadClass}" title="Melhor ask para melhor bid do mesmo par; valor bruto">${formatPercent(row.spreadPct)}</td>
                    <td class="actions"><a href="${escapeHtml(row.url)}" target="_blank" rel="noopener noreferrer">Abrir ↗</a><button type="button" data-compare="${index}">Comparar</button>${canSimulate(row) ? '<button type="button" data-simulate="' + index + '">Simular</button>' : ''}</td>
                </tr>`;
            }).join('');
        }
        ui.pageInfo.textContent = rows.length
            ? `Página ${state.page} de ${pageCount} · ${start + 1}–${Math.min(start + state.pageSize, rows.length)} de ${rows.length}`
            : 'Página 1 de 1 · 0 pares';
        ui.previous.disabled = state.page <= 1;
        ui.next.disabled = state.page >= pageCount;
        updateStatus();
    }

    function renderSimulationModal() {
        const simulation = state.simulation;
        const row = selectedSimulationRow();
        const pair = row ? `${row.display} · ${row.exchangeName} · ${row.marketLabel}` : 'Selecione um par';
        ui.modalContent.innerHTML = `
            <div class="modalHeader"><div><h2>Paper trading</h2><p>${escapeHtml(pair)}</p></div><button type="button" data-close-modal aria-label="Fechar">×</button></div>
            <p class="warning"><strong>SIMULAÇÃO:</strong> nenhum valor é real. Não há API keys, cliques na exchange ou envio de ordens.</p>
            <div class="comparisonStats">
                <div><span>Saldo virtual</span><strong id="simBalance">—</strong></div>
                <div><span>Preço atual</span><strong id="simPrice">—</strong></div>
                <div><span>Posição</span><strong id="simPosition">—</strong></div>
            </div>
            <div class="simControls">
                <label>Quantidade da entrada (moeda/base)<input id="simQuantity" type="number" min="0" step="any" value="${escapeHtml(simulation.quantity)}"></label>
                <label>Limiar do sinal (%)<input id="simThreshold" type="number" min="0.1" step="0.1" value="${escapeHtml(simulation.thresholdPct)}"></label>
                <label class="simCheck"><input id="simAuto" type="checkbox" ${simulation.auto ? 'checked' : ''}> Gerar sinal automático (não executa)</label>
            </div>
            <div id="simSignal" class="simSignal">—</div>
            <p id="simMessage" class="warning"></p>
            <div class="simActions"><button type="button" data-sim-entry>Entrada simulada</button><button type="button" data-sim-exit>Saída simulada</button></div>
            <p id="simResult" class="warning"></p>
        `;
    }

    function openSimulation(row) {
        if (!ui) return;
        const simulation = state.simulation;
        simulation.selectedId = row ? row.id : null;
        simulation.auto = false;
        simulation.signal = null;
        simulation.message = row ? '' : 'Aguarde os dados públicos para escolher um par.';
        simulation.modalType = 'simulation';
        renderSimulationModal();
        ui.modal.hidden = false;
        evaluateSimulationSignals();
        renderSimulation();
    }

    function renderSimulation() {
        if (!ui) return;
        const simulation = state.simulation;
        if (ui.simulationButton) {
            ui.simulationButton.textContent = simulation.position ? 'Paper · aberto' : 'Paper';
            ui.simulationButton.title = 'Abrir paper trading — apenas simulação, sem ordens reais';
        }
        if (simulation.modalType !== 'simulation' || !ui.modal || ui.modal.hidden) return;
        const row = selectedSimulationRow();
        const last = row ? num(row.last) : null;
        const displayPrice = last !== null ? last : simulationPrice(row, 'exit');
        const setText = (selector, value) => {
            const element = ui.modalContent.querySelector(selector);
            if (element) element.textContent = value;
        };
        setText('#simBalance', `${formatNumber(simulation.balance)} USDT`);
        setText('#simPrice', row && displayPrice !== null ? `${formatNumber(displayPrice)} ${row.quote}` : '—');
        setText('#simPosition', simulation.position
            ? `${simulation.position.pair} · ${formatNumber(simulation.position.quantity)} ${simulation.position.base || 'moeda'} · entrada ${formatNumber(simulation.position.entryPrice)}`
            : 'Sem posição');
        setText('#simSignal', simulation.signal || 'AGUARDANDO SINAL');
        setText('#simMessage', simulation.message || (canSimulate(row)
            ? 'Entrada e saída são apenas simulações locais.'
            : 'Selecione um par com cotação USDT.'));
        const result = simulation.lastResult;
        setText('#simResult', result
            ? `Último resultado simulado: saída de ${formatNumber(result.quantity)} ${result.base || 'moeda'}; resultado virtual ${formatNumber(result.pnl)} ${result.quote || ''} (${formatPercent(result.returnPct)})`
            : '');
        const signal = ui.modalContent.querySelector('#simSignal');
        if (signal) {
            signal.className = `simSignal ${simulation.signal && simulation.signal.includes('SAÍDA') ? 'negative' : (simulation.signal && simulation.signal.includes('ENTRADA') ? 'positive' : '')}`;
        }
        const auto = ui.modalContent.querySelector('#simAuto');
        if (auto) auto.checked = simulation.auto;
        const entry = ui.modalContent.querySelector('[data-sim-entry]');
        const exit = ui.modalContent.querySelector('[data-sim-exit]');
        if (entry) entry.disabled = !canSimulate(row) || Boolean(simulation.position) || simulationPrice(row, 'entry') === null;
        if (exit) exit.disabled = !simulation.position || simulationPrice(row, 'exit') === null;
    }

    function render() {
        if (!ui) return;
        renderQuoteOptions();
        renderSummary();
        renderErrors();
        renderRows();
        evaluateSimulationSignals();
        renderSimulation();
    }

    function openComparison(row) {
        if (!ui || !row) return;
        state.simulation.modalType = 'comparison';
        state.simulation.auto = false;
        const group = state.rows.filter(other => {
            if (row.base && row.quote) return other.base === row.base && other.quote === row.quote;
            return other.rawSymbol === row.rawSymbol;
        }).sort((a, b) => a.exchangeName.localeCompare(b.exchangeName) || a.marketLabel.localeCompare(b.marketLabel));
        const best = bestCrossVenueSpread(group);
        const buy = best ? best.buy : null;
        const sell = best ? best.sell : null;
        const spread = best ? best.spread : null;
        const spreadClass = spread > 0 ? 'positive' : (spread < 0 ? 'negative' : '');
        const rowsHtml = group.slice(0, 150).map(item => `<tr>
            <td>${escapeHtml(item.exchangeName)}</td>
            <td>${escapeHtml(item.marketLabel)}</td>
            <td class="number">${formatNumber(item.last)}</td>
            <td class="number">${formatNumber(item.bid)}</td>
            <td class="number">${formatNumber(item.ask)}</td>
            <td><a href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer">Abrir ↗</a></td>
        </tr>`).join('');

        ui.modalContent.innerHTML = `
            <div class="modalHeader"><div><h2>${escapeHtml(row.display)}</h2><p>Comparação com os dados já carregados no painel</p></div><button type="button" data-close-modal aria-label="Fechar">×</button></div>
            <div class="comparisonStats">
                <div><span>Melhor compra (ask)</span><strong>${buy ? `${escapeHtml(buy.exchangeName)} · ${formatNumber(buy.ask)}` : '—'}</strong></div>
                <div><span>Melhor venda (bid)</span><strong>${sell ? `${escapeHtml(sell.exchangeName)} · ${formatNumber(sell.bid)}` : '—'}</strong></div>
                <div><span>Spread bruto</span><strong class="${spreadClass}">${formatPercent(spread)}</strong></div>
            </div>
            <p class="warning">Referência de preço apenas: pode misturar Spot e Futuros. Não inclui taxas, slippage, funding, liquidez ou risco de execução.</p>
            <div class="tableWrap modalTable"><table><thead><tr><th>Exchange</th><th>Mercado</th><th>Último</th><th>Bid</th><th>Ask</th><th></th></tr></thead><tbody>${rowsHtml || '<tr><td colspan="6" class="empty">Nenhum par relacionado carregado.</td></tr>'}</tbody></table></div>
            ${group.length > 150 ? '<p class="warning">Mostrando os primeiros 150 registros.</p>' : ''}
        `;
        ui.modal.hidden = false;
    }

    function closeModal() {
        if (!ui) return;
        state.simulation.modalType = null;
        state.simulation.auto = false;
        ui.modal.hidden = true;
        renderSimulation();
    }

    function bindEvents() {
        ui.launcher.addEventListener('click', () => setPanelOpen(true));
        ui.closeButton.addEventListener('click', () => setPanelOpen(false));
        ui.simulationButton.addEventListener('click', () => {
            const row = state.visibleRows.find(canSimulate) || state.rows.find(canSimulate);
            openSimulation(row || null);
        });
        ui.refreshButton.addEventListener('click', manualRefresh);
        ui.pauseButton.addEventListener('click', () => {
            state.paused = !state.paused;
            if (state.paused) clearTimeout(refreshTimer);
            else manualRefresh();
            updateStatus();
        });
        ui.search.addEventListener('input', event => {
            state.search = event.target.value;
            state.page = 1;
            renderRows();
        });
        ui.exchangeSelect.addEventListener('change', event => {
            state.exchange = event.target.value;
            state.page = 1;
            renderRows();
        });
        ui.marketSelect.addEventListener('change', event => {
            state.market = event.target.value;
            state.page = 1;
            renderRows();
        });
        ui.quoteSelect.addEventListener('change', event => {
            state.quote = event.target.value;
            state.page = 1;
            renderRows();
        });
        ui.sortSelect.addEventListener('change', event => {
            state.sort = event.target.value;
            state.page = 1;
            saveSettings();
            renderRows();
        });
        ui.pageSizeSelect.addEventListener('change', event => {
            state.pageSize = Number(event.target.value);
            state.page = 1;
            saveSettings();
            renderRows();
        });
        ui.intervalSelect.addEventListener('change', event => {
            state.refreshMs = Number(event.target.value);
            saveSettings();
            if (!state.paused) scheduleNext(state.refreshMs);
        });
        ui.previous.addEventListener('click', () => {
            state.page -= 1;
            renderRows();
        });
        ui.next.addEventListener('click', () => {
            state.page += 1;
            renderRows();
        });
        ui.tbody.addEventListener('click', event => {
            const simulateButton = event.target.closest && event.target.closest('button[data-simulate]');
            if (simulateButton) {
                openSimulation(state.visibleRows[Number(simulateButton.dataset.simulate)]);
                return;
            }
            const button = event.target.closest && event.target.closest('button[data-compare]');
            if (!button) return;
            openComparison(state.visibleRows[Number(button.dataset.compare)]);
        });
        ui.modal.addEventListener('click', event => {
            if (event.target === ui.modal || (event.target.closest && event.target.closest('[data-close-modal]'))) {
                closeModal();
                return;
            }
            const entry = event.target.closest && event.target.closest('[data-sim-entry]');
            if (entry) {
                simulateEntry(selectedSimulationRow());
                return;
            }
            const exit = event.target.closest && event.target.closest('[data-sim-exit]');
            if (exit) simulateExit(selectedSimulationRow());
        });
        ui.modal.addEventListener('input', event => {
            if (event.target.id === 'simQuantity') {
                state.simulation.quantity = Number(event.target.value);
                saveSimulationSettings();
            }
            if (event.target.id === 'simThreshold') {
                state.simulation.thresholdPct = Number(event.target.value);
                saveSimulationSettings();
                evaluateSimulationSignals();
                renderSimulation();
            }
        });
        ui.modal.addEventListener('change', event => {
            if (event.target.id === 'simAuto') {
                state.simulation.auto = event.target.checked;
                evaluateSimulationSignals();
                renderSimulation();
            }
        });
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape') closeModal();
        });
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden && !state.paused) manualRefresh();
        });
    }

    function createUi() {
        const host = document.createElement('div');
        host.id = 'crypto-monitor-nine-simulation-host';
        host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
        document.body.appendChild(host);
        const shadow = host.attachShadow({ mode: 'open' });
        shadow.innerHTML = `
            <style>
                :host { font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color-scheme: dark; }
                * { box-sizing: border-box; }
                [hidden] { display: none !important; }
                button, input, select { font: inherit; }
                button, a, select, input { -webkit-tap-highlight-color: transparent; }
                .launcher { position: fixed; right: 18px; bottom: 18px; pointer-events: auto; border: 1px solid #34d399; border-radius: 999px; padding: 11px 17px; color: #ecfdf5; background: #102a26; box-shadow: 0 8px 30px #0008; cursor: pointer; font-weight: 700; }
                .panel { position: fixed; right: 18px; bottom: 78px; width: min(1180px, calc(100vw - 36px)); height: min(780px, calc(100vh - 110px)); min-height: 420px; pointer-events: auto; display: flex; flex-direction: column; overflow: hidden; color: #e5e7eb; background: rgba(10, 15, 25, .98); border: 1px solid #334155; border-radius: 16px; box-shadow: 0 20px 70px #000a; }
                .panelHeader { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 16px; background: linear-gradient(135deg, #112b2a, #111827); border-bottom: 1px solid #334155; }
                .title { display: flex; flex-direction: column; gap: 3px; }
                .title strong { color: #6ee7b7; font-size: 17px; letter-spacing: .02em; }
                .title span { color: #9ca3af; font-size: 11px; }
                .headerActions { display: flex; gap: 6px; flex-shrink: 0; }
                .iconButton, .smallButton { border: 1px solid #475569; border-radius: 7px; color: #e5e7eb; background: #1e293b; padding: 6px 9px; cursor: pointer; }
                .iconButton:hover, .smallButton:hover { border-color: #34d399; color: #6ee7b7; }
                .controls { display: grid; grid-template-columns: minmax(180px, 2fr) repeat(6, minmax(105px, 1fr)); gap: 7px; padding: 10px 12px; border-bottom: 1px solid #273449; }
                .controls input, .controls select { min-width: 0; width: 100%; border: 1px solid #475569; border-radius: 7px; padding: 7px 8px; color: #e5e7eb; background: #111827; outline: none; font-size: 11px; }
                .controls input:focus, .controls select:focus { border-color: #34d399; }
                .controls input::placeholder { color: #94a3b8; }
                .summary { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; padding: 9px 12px 0; }
                .stat { display: flex; flex-direction: column; gap: 3px; padding: 8px 10px; border: 1px solid #273449; border-radius: 8px; background: #111827; }
                .stat span { color: #94a3b8; font-size: 10px; }
                .stat strong { color: #d1fae5; font-size: 13px; }
                .errors { margin: 8px 12px 0; color: #fcd34d; font-size: 11px; }
                .errors details { border: 1px solid #78350f; border-radius: 7px; padding: 6px 9px; background: #292015; }
                .errors summary { cursor: pointer; }
                .errors ul { margin: 6px 0 0 18px; padding: 0; max-height: 90px; overflow: auto; }
                .tableWrap { flex: 1; min-height: 0; overflow: auto; margin: 9px 12px 0; border: 1px solid #273449; border-radius: 8px; }
                table { width: 100%; border-collapse: collapse; white-space: nowrap; font-size: 11px; }
                th { position: sticky; top: 0; z-index: 1; padding: 9px 8px; text-align: left; color: #94a3b8; background: #172033; font-weight: 600; }
                td { padding: 8px; border-top: 1px solid #273449; vertical-align: middle; }
                tbody tr:hover { background: #172033; }
                td strong { display: block; color: #f3f4f6; font-size: 12px; }
                td small { display: block; margin-top: 2px; color: #64748b; font-size: 9px; }
                .number { text-align: right; font-variant-numeric: tabular-nums; }
                th:nth-child(n+4):nth-child(-n+9) { text-align: right; }
                .positive { color: #6ee7b7 !important; }
                .negative { color: #fca5a5 !important; }
                .badge { display: inline-block; padding: 3px 6px; border-radius: 999px; font-size: 9px; }
                .badge.spot { color: #93c5fd; background: #172554; }
                .badge.futures { color: #fcd34d; background: #422006; }
                .actions { display: flex; gap: 5px; align-items: center; }
                .actions a, .actions button { display: inline-block; border: 0; padding: 4px 6px; color: #6ee7b7; background: transparent; cursor: pointer; text-decoration: none; font-size: 10px; }
                .actions button { color: #93c5fd; }
                .actions a:hover, .actions button:hover { text-decoration: underline; }
                .empty { padding: 28px; text-align: center; color: #94a3b8; }
                .panelFooter { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 12px; color: #94a3b8; font-size: 10px; }
                .footerButtons { display: flex; gap: 6px; }
                .footerButtons button { border: 1px solid #475569; border-radius: 6px; padding: 5px 9px; color: #e5e7eb; background: #1e293b; cursor: pointer; }
                .footerButtons button:disabled { opacity: .4; cursor: default; }
                .footerNote { max-width: 55%; line-height: 1.35; }
                .modal { position: fixed; inset: 0; pointer-events: auto; display: flex; align-items: center; justify-content: center; padding: 20px; background: rgba(0, 0, 0, .72); }
                .modalCard { width: min(1000px, 100%); max-height: 85vh; overflow: auto; border: 1px solid #475569; border-radius: 14px; padding: 16px; color: #e5e7eb; background: #0f172a; box-shadow: 0 20px 70px #000; }
                .modalHeader { display: flex; justify-content: space-between; gap: 10px; }
                .modalHeader h2 { margin: 0; color: #6ee7b7; }
                .modalHeader p { margin: 4px 0 0; color: #94a3b8; font-size: 11px; }
                .modalHeader button { border: 0; color: #e5e7eb; background: transparent; font-size: 25px; cursor: pointer; }
                .comparisonStats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin: 15px 0 10px; }
                .comparisonStats div { display: flex; flex-direction: column; gap: 5px; padding: 10px; border: 1px solid #334155; border-radius: 8px; background: #111827; }
                .comparisonStats span { color: #94a3b8; font-size: 10px; }
                .comparisonStats strong { font-size: 12px; }
                .warning { color: #fcd34d; font-size: 11px; line-height: 1.4; }
                .modalTable { height: auto; max-height: 42vh; margin: 12px 0 0; }
                .simControls { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin: 14px 0; }
                .simControls label { display: flex; flex-direction: column; gap: 5px; color: #94a3b8; font-size: 11px; }
                .simControls input[type="number"] { width: 100%; border: 1px solid #475569; border-radius: 7px; padding: 7px 8px; color: #e5e7eb; background: #111827; }
                .simCheck { flex-direction: row !important; align-items: center; grid-column: 1 / -1; }
                .simCheck input { width: auto; }
                .simSignal { padding: 10px; border: 1px solid #334155; border-radius: 8px; background: #111827; font-weight: 700; }
                .simActions { display: flex; gap: 8px; margin-top: 12px; }
                .simActions button { border: 1px solid #34d399; border-radius: 7px; padding: 8px 12px; color: #ecfdf5; background: #102a26; cursor: pointer; }
                .simActions button:last-child { border-color: #475569; background: #1e293b; }
                .simActions button:disabled { opacity: .4; cursor: default; }
                @media (max-width: 560px) { .simControls { grid-template-columns: 1fr; } }
                @media (max-width: 900px) {
                    .controls { grid-template-columns: repeat(3, 1fr); }
                    .controls input { grid-column: span 3; }
                    .panel { left: 12px; right: 12px; width: auto; }
                    .footerNote { display: none; }
                }
                @media (max-width: 560px) {
                    .panel { bottom: 72px; height: calc(100vh - 92px); min-height: 350px; }
                    .panelHeader { padding: 10px; }
                    .title strong { font-size: 14px; }
                    .headerActions { gap: 3px; }
                    .iconButton, .smallButton { padding: 5px 6px; font-size: 10px; }
                    .controls { grid-template-columns: repeat(2, 1fr); padding: 8px; }
                    .controls input { grid-column: span 2; }
                    .summary { grid-template-columns: 1fr; padding: 7px 8px 0; }
                    .stat { padding: 5px 8px; }
                    .tableWrap { margin: 7px 8px 0; }
                    .panelFooter { padding: 8px; }
                    .comparisonStats { grid-template-columns: 1fr; }
                    .modal { padding: 8px; }
                }
            </style>
            <button id="launcher" class="launcher" type="button">📊 Simulação Cripto</button>
            <section id="panel" class="panel" aria-label="Monitor de moedas em tempo real">
                <header class="panelHeader">
                    <div class="title"><strong>Monitor Cripto — Simulação</strong><span id="statusText">Conectando às exchanges…</span></div>
                    <div class="headerActions"><button id="simulationButton" class="smallButton" type="button" title="Abrir paper trading — apenas simulação, sem ordens reais">Paper</button><button id="refreshButton" class="iconButton" type="button" title="Atualizar agora">↻</button><button id="pauseButton" class="smallButton" type="button">Pausar</button><button id="closeButton" class="iconButton" type="button" title="Minimizar">×</button></div>
                </header>
                <div class="controls">
                    <input id="search" type="search" placeholder="Buscar moeda ou par (ex.: BTC)" aria-label="Buscar moeda ou par">
                    <select id="exchangeSelect" aria-label="Filtrar exchange"><option value="all">Todas as exchanges</option></select>
                    <select id="marketSelect" aria-label="Filtrar mercado"><option value="all">Spot + Futuros</option><option value="spot">Somente Spot</option><option value="futures">Somente Futuros</option></select>
                    <select id="quoteSelect" aria-label="Filtrar moeda de cotação"><option value="all">Todas as moedas</option></select>
                    <select id="sortSelect" aria-label="Ordenar"><option value="volume">Maior volume</option><option value="spread">Maior spread*</option><option value="change">Maior variação 24h</option><option value="updated">Mais atualizado</option><option value="name">Nome do par</option></select>
                    <select id="pageSizeSelect" aria-label="Itens por página"><option value="25">25 por página</option><option value="50">50 por página</option><option value="100">100 por página</option><option value="250">250 por página</option></select>
                    <select id="intervalSelect" aria-label="Intervalo de atualização"><option value="10000">A cada 10s</option><option value="15000">A cada 15s</option><option value="30000">A cada 30s</option><option value="60000">A cada 60s</option><option value="120000">A cada 120s</option></select>
                </div>
                <div id="summary" class="summary"></div>
                <div id="errors" class="errors" hidden></div>
                <div class="tableWrap"><table><thead><tr><th>Par</th><th>Exchange</th><th>Mercado</th><th>Último</th><th>Bid</th><th>Ask</th><th>24h</th><th>Volume*</th><th>Spread*</th><th>Ações</th></tr></thead><tbody id="rows"></tbody></table></div>
                <footer class="panelFooter"><span id="pageInfo" class="footerNote">Página 1 de 1</span><span class="footerNote">* Volume em moeda de cotação; spread bruto, sem custos.</span><div class="footerButtons"><button id="previous" type="button">← Anterior</button><button id="next" type="button">Próxima →</button></div></footer>
            </section>
            <div id="modal" class="modal" hidden><div class="modalCard" id="modalContent"></div></div>
        `;

        const $ = selector => shadow.querySelector(selector);
        ui = {
            host,
            launcher: $('#launcher'),
            panel: $('#panel'),
            statusText: $('#statusText'),
            refreshButton: $('#refreshButton'),
            pauseButton: $('#pauseButton'),
            closeButton: $('#closeButton'),
            simulationButton: $('#simulationButton'),
            search: $('#search'),
            exchangeSelect: $('#exchangeSelect'),
            marketSelect: $('#marketSelect'),
            quoteSelect: $('#quoteSelect'),
            sortSelect: $('#sortSelect'),
            pageSizeSelect: $('#pageSizeSelect'),
            intervalSelect: $('#intervalSelect'),
            summary: $('#summary'),
            errors: $('#errors'),
            tbody: $('#rows'),
            pageInfo: $('#pageInfo'),
            previous: $('#previous'),
            next: $('#next'),
            modal: $('#modal'),
            modalContent: $('#modalContent')
        };

        ui.exchangeSelect.innerHTML = '<option value="all">Todas as exchanges</option>' + Object.entries(EXCHANGES).map(([id, exchange]) =>
            `<option value="${id}">${escapeHtml(exchange.name)}</option>`
        ).join('');
        ui.sortSelect.value = state.sort;
        ui.pageSizeSelect.value = String(state.pageSize);
        ui.intervalSelect.value = String(state.refreshMs);
        if (!Array.from(ui.intervalSelect.options).some(option => option.value === String(state.refreshMs))) {
            const option = document.createElement('option');
            option.value = String(state.refreshMs);
            option.textContent = `A cada ${Math.round(state.refreshMs / 1000)}s`;
            ui.intervalSelect.appendChild(option);
            ui.intervalSelect.value = option.value;
        }
        setPanelOpen(true);
    }

    function boot() {
        if (!document.body) {
            document.addEventListener('DOMContentLoaded', boot, { once: true });
            return;
        }
        createUi();
        bindEvents();
        render();
        refreshAll().finally(() => scheduleNext(state.refreshMs));
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
    else boot();
})();
