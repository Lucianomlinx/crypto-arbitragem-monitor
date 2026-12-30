// ==UserScript==
// @name         Monitor Cripto — Assistente DOM (confirmação manual)
// @namespace    crypto-arbitragem-monitor-dom
// @version      1.0.0
// @description  Detecta par, campos e botões por DOM. Preenche quantidade somente com revisão manual; não envia ordens.
// @author       Luciano Machado
// @match        *://mexc.com/*
// @match        *://*.mexc.com/*
// @match        *://bingx.com/*
// @match        *://*.bingx.com/*
// @match        *://gate.com/*
// @match        *://*.gate.com/*
// @match        *://gate.io/*
// @match        *://*.gate.io/*
// @match        *://bitget.com/*
// @match        *://*.bitget.com/*
// @match        *://kucoin.com/*
// @match        *://*.kucoin.com/*
// @match        *://okx.com/*
// @match        *://*.okx.com/*
// @match        *://xt.com/*
// @match        *://*.xt.com/*
// @match        *://ourbit.com/*
// @match        *://*.ourbit.com/*
// @match        *://lbank.com/*
// @match        *://*.lbank.com/*
// @run-at       document-idle
// @noframes
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    if (window.__cryptoMonitorDomAssistantLoaded) return;
    window.__cryptoMonitorDomAssistantLoaded = true;

    const HOST_ID = 'crypto-monitor-dom-assistant-host';
    const STORAGE_KEY = 'cryptoMonitorDomAssistant.settings.v1';
    const EXCHANGES = [
        { id: 'mexc', name: 'MEXC', domains: ['mexc.com'] },
        { id: 'bingx', name: 'BingX', domains: ['bingx.com'] },
        { id: 'gate', name: 'Gate', domains: ['gate.com', 'gate.io'] },
        { id: 'bitget', name: 'Bitget', domains: ['bitget.com'] },
        { id: 'kucoin', name: 'KuCoin', domains: ['kucoin.com'] },
        { id: 'okx', name: 'OKX', domains: ['okx.com'] },
        { id: 'xt', name: 'XT', domains: ['xt.com'] },
        { id: 'ourbit', name: 'OurBit', domains: ['ourbit.com'] },
        { id: 'lbank', name: 'LBank', domains: ['lbank.com'] }
    ];
    const QUOTES = ['USDT', 'USDC', 'USDS', 'USD1', 'BRL', 'BTC', 'ETH', 'BNB', 'TRY', 'EUR', 'USD'];
    const INVALID_BASES = new Set(['FUTURES', 'CONTRACT', 'SWAP', 'SPOT', 'MEXC', 'GATE', 'BINGX', 'BITGET', 'KUCOIN', 'OKX', 'XT', 'OURBIT', 'LBANK', 'PRICE', 'QUANTITY']);

    function readSettings() {
        try {
            return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {};
        } catch (_) {
            return {};
        }
    }

    const saved = readSettings();
    const state = {
        quantity: Number(saved.quantity) > 0 ? Number(saved.quantity) : 1,
        side: saved.side === 'exit' ? 'exit' : 'entry',
        exchange: null,
        detected: null,
        field: null,
        button: null,
        fieldSelector: '',
        buttonSelector: '',
        message: 'Abra uma página de negociação e clique em Analisar página.',
        modalOpen: false
    };

    let ui = null;
    let observer = null;
    let scanTimer = null;

    function saveSettings() {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify({ quantity: state.quantity, side: state.side }));
        } catch (_) {
            // O assistente continua funcionando sem persistência.
        }
    }

    function num(value) {
        if (value === null || value === undefined || value === '') return null;
        const number = Number(String(value).trim().replace(/%$/, '').replace(',', '.'));
        return Number.isFinite(number) ? number : null;
    }

    function normalizeText(value) {
        return String(value === null || value === undefined ? '' : value)
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase();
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

    function exchangeFromHostname(hostname) {
        const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
        return EXCHANGES.find(exchange => exchange.domains.some(domain => host === domain || host.endsWith(`.${domain}`))) || null;
    }

    function isVisible(element) {
        if (!element || !element.isConnected || element.disabled) return false;
        if (element.closest && element.closest('[hidden], [aria-hidden="true"]')) return false;
        const view = element.ownerDocument && element.ownerDocument.defaultView;
        if (!view) return true;
        const style = view.getComputedStyle(element);
        return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
    }

    function collect(root, selector, result = []) {
        if (!root || !root.querySelectorAll) return result;
        for (const element of root.querySelectorAll(selector)) {
            if (element.id === HOST_ID) continue;
            result.push(element);
        }
        for (const element of root.querySelectorAll('*')) {
            if (element.id === HOST_ID) continue;
            if (element.shadowRoot) collect(element.shadowRoot, selector, result);
        }
        return result;
    }

    function elementDescription(element) {
        const attributes = ['name', 'id', 'placeholder', 'aria-label', 'title', 'data-symbol', 'data-pair', 'data-inst-id', 'data-contract', 'data-currency-pair'];
        const values = [element.textContent || ''];
        for (const attribute of attributes) values.push(element.getAttribute(attribute) || '');
        if (element.labels) {
            for (const label of element.labels) values.push(label.textContent || '');
        }
        return normalizeText(values.join(' '));
    }

    function selectorFor(element) {
        const tag = String(element.tagName || 'element').toLowerCase();
        if (element.id) return `${tag}#${element.id}`;
        const name = element.getAttribute('name');
        if (name) return `${tag}[name="${name}"]`;
        return tag;
    }

    function parseSymbol(raw) {
        const original = String(raw || '').trim();
        if (!original || original.length > 80) return null;
        let value = original.toUpperCase().replace(/\s+/g, '').replace(/\//g, '_');
        value = value.replace(/-SWAP$/, '').replace(/[_-]UMCBL$/, '');
        value = value.replace(/[_-](FUTURES|PERPETUAL|SWAP)$/, '');
        value = value.replace(/USDTM$/, 'USDT').replace(/USDCM$/, 'USDC').replace(/USDM$/, 'USD');

        let base = '';
        let quote = '';
        const separator = Math.max(value.lastIndexOf('_'), value.lastIndexOf('-'));
        if (separator > 0) {
            const possibleQuote = value.slice(separator + 1);
            if (QUOTES.includes(possibleQuote)) {
                base = value.slice(0, separator);
                quote = possibleQuote;
            }
        }
        if (!base) {
            for (const possibleQuote of QUOTES) {
                if (value.endsWith(possibleQuote) && value.length > possibleQuote.length) {
                    base = value.slice(0, -possibleQuote.length);
                    quote = possibleQuote;
                    break;
                }
            }
        }
        if (!base || !quote || base.length > 30 || !/^[A-Z0-9]+$/.test(base) || INVALID_BASES.has(base)) return null;
        return {
            base,
            quote,
            rawSymbol: original.toUpperCase(),
            display: `${base}/${quote}`
        };
    }

    function symbolCandidates(text) {
        const source = String(text || '');
        const candidates = new Set();
        for (const match of source.matchAll(/\[([^\]]{2,60})\]/g)) candidates.add(match[1]);
        for (const match of source.matchAll(/[A-Za-z0-9]+(?:[_/-][A-Za-z0-9]+)+(?:-SWAP)?/g)) candidates.add(match[0]);
        for (const match of source.matchAll(/[A-Za-z0-9]{4,40}/g)) {
            const token = match[0];
            if (/(USDT|USDC|USDS|USD1|BRL|BTC|ETH|BNB|TRY|EUR|USD)/i.test(token)) candidates.add(token);
        }
        for (const part of source.split(/[\s\/?&=]+/)) {
            const cleaned = part.replace(/^[^A-Za-z0-9_.-]+|[^A-Za-z0-9_.-]+$/g, '');
            if (cleaned) candidates.add(cleaned);
        }
        return Array.from(candidates);
    }

    function marketFromText(text) {
        return /futures|future|contract|swap|perpetual|perpetuo|derivatives/.test(normalizeText(text))
            ? 'Futuros'
            : 'Spot';
    }

    function detectPair() {
        const candidates = [];
        const params = new URLSearchParams(window.location.search);
        for (const key of ['symbol', 'pair', 'instId', 'inst-id', 'contract', 'currency_pair', 'currencyPair', 'market', 'instrument']) {
            const value = params.get(key);
            if (value) candidates.push(value);
        }

        const dataSelector = '[data-symbol], [data-pair], [data-inst-id], [data-contract], [data-currency-pair]';
        for (const element of collect(document, dataSelector)) {
            for (const attribute of ['data-symbol', 'data-pair', 'data-inst-id', 'data-contract', 'data-currency-pair']) {
                const value = element.getAttribute(attribute);
                if (value) candidates.push(value);
            }
        }

        candidates.push(...symbolCandidates(`${window.location.pathname} ${window.location.search}`));
        for (const element of collect(document, 'h1, h2, h3, title, [class*="symbol"], [class*="pair"]')) {
            candidates.push(...symbolCandidates(`${element.textContent || ''} ${element.getAttribute('title') || ''}`));
        }
        candidates.push(...symbolCandidates(document.title));

        for (const candidate of candidates) {
            const pair = parseSymbol(candidate);
            if (pair) return { ...pair, market: marketFromText(`${window.location.pathname} ${document.title} ${pair.rawSymbol}`) };
        }
        return null;
    }

    function proximityScore(field, button) {
        if (!field || !button) return 0;
        const form = button.closest && button.closest('form');
        if (form && form.contains(field)) return 5;
        let container = button.parentElement;
        for (let depth = 0; container && depth < 4; depth += 1) {
            if (container.contains(field)) return 3;
            container = container.parentElement;
        }
        return 0;
    }

    function fieldScore(field, button) {
        const type = String(field.getAttribute('type') || field.tagName).toLowerCase();
        if (['hidden', 'button', 'submit', 'checkbox', 'radio', 'file'].includes(type)) return -Infinity;
        const description = elementDescription(field);
        let score = proximityScore(field, button);
        if (type === 'number' || field.getAttribute('inputmode') === 'decimal') score += 2;
        if (/quantidade|quantity|qty|size|amount|volume/.test(description)) score += 6;
        if (/quantidade|quantity|qty/.test(description)) score += 3;
        if (/preco|price|usdt|quote|total|valor|cost/.test(description)) score -= 5;
        return score;
    }

    function findQuantityField(button) {
        const fields = collect(document, 'input, textarea').filter(isVisible);
        let best = null;
        for (const field of fields) {
            const score = fieldScore(field, button);
            if (score < 4) continue;
            if (!best || score > best.score) best = { element: field, score, selector: selectorFor(field) };
        }
        return best;
    }

    function findSideButton(side) {
        const positive = side === 'entry' ? /comprar|buy|long|entrada/ : /vender|sell|short|saida/;
        const negative = side === 'entry' ? /vender|sell|short|saida/ : /comprar|buy|long|entrada/;
        const buttons = collect(document, 'button, a, [role="button"]').filter(isVisible);
        let best = null;
        for (const button of buttons) {
            const description = elementDescription(button);
            if (!positive.test(description) || negative.test(description)) continue;
            let score = 1;
            if (side === 'entry' && /comprar|buy|long/.test(description)) score += 5;
            if (side === 'exit' && /vender|sell|short/.test(description)) score += 5;
            if (!best || score > best.score) best = { element: button, score, selector: selectorFor(button), label: String(button.textContent || '').trim().slice(0, 80) };
        }
        return best;
    }

    function scanPage() {
        state.exchange = exchangeFromHostname(window.location.hostname);
        state.detected = detectPair();
        state.button = findSideButton(state.side);
        state.field = findQuantityField(state.button && state.button.element);
        state.fieldSelector = state.field ? state.field.selector : '';
        state.buttonSelector = state.button ? state.button.selector : '';
        if (!state.exchange) state.message = 'Exchange não reconhecida neste endereço.';
        else if (!state.detected) state.message = 'Não foi possível identificar o par. Confira a página e tente novamente.';
        else if (!state.field) state.message = 'Par identificado, mas o campo de quantidade não foi encontrado.';
        else if (!state.button) state.message = 'Par e campo encontrados; botão de ordem não identificado.';
        else state.message = 'Par, campo e botão identificados. Revise antes de preencher.';
        render();
        return { exchange: state.exchange, pair: state.detected, field: state.field, button: state.button };
    }

    function setText(selector, value) {
        if (!ui) return;
        const element = ui.shadow.querySelector(selector);
        if (element) element.textContent = value;
    }

    function render() {
        if (!ui) return;
        const pair = state.detected;
        setText('#domExchange', state.exchange ? state.exchange.name : 'Exchange não reconhecida');
        setText('#domPair', pair ? `${pair.display} · ${pair.market}` : 'Par não identificado');
        setText('#domField', state.field ? `Campo: ${state.field.selector}` : 'Campo de quantidade: não identificado');
        setText('#domButton', state.button ? `Botão: ${state.button.selector}` : 'Botão da ordem: não identificado');
        setText('#domMessage', state.message);
        if (ui.quantity && ui.shadow.activeElement !== ui.quantity) ui.quantity.value = String(state.quantity);
        if (ui.side) ui.side.value = state.side;
    }

    function renderReview() {
        if (!ui) return;
        const pair = state.detected;
        const sideLabel = state.side === 'entry' ? 'Entrada / compra' : 'Saída / venda';
        ui.modalContent.innerHTML = `
            <div class="reviewHeader"><div><h2>Revisar preenchimento</h2><p>Nenhuma ordem será enviada.</p></div><button type="button" data-dom-close aria-label="Fechar">×</button></div>
            <div class="reviewGrid">
                <div><span>Exchange</span><strong>${escapeHtml(state.exchange ? state.exchange.name : '—')}</strong></div>
                <div><span>Par</span><strong>${escapeHtml(pair ? `${pair.display} · ${pair.market}` : '—')}</strong></div>
                <div><span>Ação</span><strong>${escapeHtml(sideLabel)}</strong></div>
                <div><span>Quantidade</span><strong>${escapeHtml(state.quantity)} ${escapeHtml(pair ? pair.base : '')}</strong></div>
            </div>
            <p class="reviewWarning">O assistente vai somente preencher o campo de quantidade. Revise os valores e clique manualmente no botão da exchange.</p>
            <p class="reviewSelector">Campo: ${escapeHtml(state.fieldSelector || '—')}<br>Botão localizado: ${escapeHtml(state.buttonSelector || '—')}</p>
            <div class="reviewActions"><button type="button" data-dom-fill>Preencher quantidade</button><button type="button" data-dom-close>Cancelar</button></div>
        `;
    }

    function openReview() {
        scanPage();
        if (!state.exchange || !state.detected || !state.field || !state.button) {
            state.message = 'Não é possível preparar o preenchimento: par, campo ou botão não foi identificado.';
            render();
            return;
        }
        state.modalOpen = true;
        renderReview();
        ui.modal.hidden = false;
    }

    function closeReview() {
        state.modalOpen = false;
        if (ui) ui.modal.hidden = true;
        render();
    }

    function setNativeValue(field, value) {
        const view = field.ownerDocument.defaultView;
        const prototype = field.tagName === 'TEXTAREA' ? view.HTMLTextAreaElement.prototype : view.HTMLInputElement.prototype;
        const descriptor = Object.getOwnPropertyDescriptor(prototype, 'value');
        if (descriptor && descriptor.set) descriptor.set.call(field, value);
        else field.value = value;
    }

    function fillQuantity() {
        const quantity = num(state.quantity);
        if (!state.detected || !state.field || !state.button || quantity === null || quantity <= 0) {
            state.message = 'Informe uma quantidade válida e analise a página novamente.';
            render();
            return false;
        }
        if (!state.field.element.isConnected || !state.button.element.isConnected) {
            state.message = 'A página mudou. Analise os elementos novamente antes de preencher.';
            closeReview();
            scanPage();
            return false;
        }
        setNativeValue(state.field.element, String(quantity));
        const view = state.field.element.ownerDocument.defaultView;
        state.field.element.dispatchEvent(new view.Event('input', { bubbles: true }));
        state.field.element.dispatchEvent(new view.Event('change', { bubbles: true }));
        state.message = `Quantidade ${quantity} ${state.detected.base} preenchida. Revise e clique manualmente no botão da exchange. Nenhuma ordem foi enviada.`;
        closeReview();
        return true;
    }

    function setPanelOpen(open) {
        if (!ui) return;
        ui.panel.hidden = !open;
        ui.launcher.hidden = open;
        if (open) scanPage();
    }

    function createUi() {
        const host = document.createElement('div');
        host.id = HOST_ID;
        host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;';
        document.body.appendChild(host);
        const shadow = host.attachShadow({ mode: 'open' });
        shadow.innerHTML = `
            <style>
                :host { font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color-scheme: dark; }
                * { box-sizing: border-box; }
                [hidden] { display: none !important; }
                button, input, select { font: inherit; }
                .launcher { position: fixed; left: 18px; bottom: 18px; pointer-events: auto; border: 1px solid #38bdf8; border-radius: 999px; padding: 10px 15px; color: #ecfeff; background: #082f49; box-shadow: 0 8px 30px #0008; cursor: pointer; font-weight: 700; }
                .panel { position: fixed; left: 18px; bottom: 76px; width: min(410px, calc(100vw - 36px)); max-height: calc(100vh - 110px); overflow: auto; pointer-events: auto; padding: 15px; color: #e5e7eb; background: rgba(8, 15, 28, .98); border: 1px solid #334155; border-radius: 14px; box-shadow: 0 20px 70px #000a; }
                .header { display: flex; justify-content: space-between; gap: 10px; align-items: flex-start; }
                h2 { margin: 0; color: #7dd3fc; font-size: 17px; }
                .subtitle { margin: 4px 0 0; color: #94a3b8; font-size: 11px; }
                .close { border: 0; color: #e5e7eb; background: transparent; font-size: 24px; cursor: pointer; }
                .warning { padding: 9px; border: 1px solid #78350f; border-radius: 8px; color: #fcd34d; background: #292015; font-size: 11px; line-height: 1.4; }
                .details { display: grid; gap: 7px; margin: 12px 0; }
                .detail { padding: 8px; border: 1px solid #273449; border-radius: 8px; background: #111827; }
                .detail span { display: block; color: #94a3b8; font-size: 10px; }
                .detail strong { display: block; margin-top: 3px; color: #e0f2fe; font-size: 12px; overflow-wrap: anywhere; }
                label { display: grid; gap: 5px; margin-top: 10px; color: #94a3b8; font-size: 11px; }
                input, select { width: 100%; border: 1px solid #475569; border-radius: 7px; padding: 8px; color: #e5e7eb; background: #111827; }
                .actions { display: flex; gap: 7px; margin-top: 12px; }
                .actions button, .reviewActions button { border: 1px solid #38bdf8; border-radius: 7px; padding: 8px 10px; color: #ecfeff; background: #082f49; cursor: pointer; }
                .actions button:last-child { border-color: #475569; background: #1e293b; }
                .message { min-height: 32px; margin: 12px 0 0; color: #cbd5e1; font-size: 11px; line-height: 1.4; }
                .modal { position: fixed; inset: 0; pointer-events: auto; display: flex; align-items: center; justify-content: center; padding: 18px; background: rgba(0, 0, 0, .75); }
                .modalCard { width: min(520px, 100%); max-height: 85vh; overflow: auto; padding: 16px; border: 1px solid #475569; border-radius: 14px; color: #e5e7eb; background: #0f172a; box-shadow: 0 20px 70px #000; }
                .reviewHeader { display: flex; justify-content: space-between; gap: 10px; }
                .reviewHeader h2 { color: #7dd3fc; }
                .reviewHeader p { margin: 4px 0 0; color: #94a3b8; font-size: 11px; }
                .reviewHeader button { border: 0; color: #e5e7eb; background: transparent; font-size: 24px; cursor: pointer; }
                .reviewGrid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin: 15px 0; }
                .reviewGrid div { padding: 9px; border: 1px solid #334155; border-radius: 8px; background: #111827; }
                .reviewGrid span { display: block; color: #94a3b8; font-size: 10px; }
                .reviewGrid strong { display: block; margin-top: 4px; font-size: 12px; }
                .reviewWarning { color: #fcd34d; font-size: 11px; line-height: 1.4; }
                .reviewSelector { color: #94a3b8; font-size: 10px; overflow-wrap: anywhere; }
                .reviewActions { display: flex; gap: 8px; margin-top: 14px; }
                .reviewActions button:last-child { border-color: #475569; background: #1e293b; }
                @media (max-width: 560px) { .panel { left: 12px; bottom: 72px; width: calc(100vw - 24px); } .reviewGrid { grid-template-columns: 1fr; } }
            </style>
            <button id="domLauncher" class="launcher" type="button">⚙ Assistente DOM</button>
            <section id="domPanel" class="panel" aria-label="Assistente de identificação e preenchimento" hidden>
                <div class="header"><div><h2>Assistente DOM</h2><p class="subtitle">Detecção por elementos HTML · sem API da corretora</p></div><button id="domClose" class="close" type="button" aria-label="Minimizar">×</button></div>
                <p class="warning"><strong>Sem envio automático:</strong> o assistente preenche somente após sua revisão. Você confere e clica manualmente na exchange.</p>
                <div class="details">
                    <div class="detail"><span>Exchange</span><strong id="domExchange">—</strong></div>
                    <div class="detail"><span>Par detectado</span><strong id="domPair">—</strong></div>
                    <div class="detail"><span>Campo localizado</span><strong id="domField">—</strong></div>
                    <div class="detail"><span>Botão localizado</span><strong id="domButton">—</strong></div>
                </div>
                <label>Quantidade da moeda<input id="domQuantity" type="number" min="0" step="any" value="1"></label>
                <label>Ação<select id="domSide"><option value="entry">Entrada / compra</option><option value="exit">Saída / venda</option></select></label>
                <div class="actions"><button id="domAnalyze" type="button">Analisar página</button><button id="domReview" type="button">Revisar preenchimento</button></div>
                <p id="domMessage" class="message" aria-live="polite"></p>
            </section>
            <div id="domModal" class="modal" hidden><div class="modalCard" id="domModalContent"></div></div>
        `;

        const $ = selector => shadow.querySelector(selector);
        ui = {
            host,
            shadow,
            launcher: $('#domLauncher'),
            panel: $('#domPanel'),
            close: $('#domClose'),
            quantity: $('#domQuantity'),
            side: $('#domSide'),
            analyze: $('#domAnalyze'),
            review: $('#domReview'),
            modal: $('#domModal'),
            modalContent: $('#domModalContent')
        };
        ui.quantity.value = String(state.quantity);
        ui.side.value = state.side;
        setPanelOpen(false);
    }

    function bindEvents() {
        ui.launcher.addEventListener('click', () => setPanelOpen(true));
        ui.close.addEventListener('click', () => setPanelOpen(false));
        ui.analyze.addEventListener('click', scanPage);
        ui.review.addEventListener('click', openReview);
        ui.quantity.addEventListener('input', event => {
            state.quantity = num(event.target.value);
            saveSettings();
        });
        ui.side.addEventListener('change', event => {
            state.side = event.target.value === 'exit' ? 'exit' : 'entry';
            saveSettings();
            state.button = findSideButton(state.side);
            state.field = findQuantityField(state.button && state.button.element);
            state.fieldSelector = state.field ? state.field.selector : '';
            state.buttonSelector = state.button ? state.button.selector : '';
            render();
        });
        ui.modal.addEventListener('click', event => {
            if (event.target === ui.modal || (event.target.closest && event.target.closest('[data-dom-close]'))) {
                closeReview();
                return;
            }
            if (event.target.closest && event.target.closest('[data-dom-fill]')) fillQuantity();
        });
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape' && state.modalOpen) closeReview();
        });
        window.addEventListener('popstate', scanPage);
        window.addEventListener('hashchange', scanPage);
    }

    function boot() {
        if (!document.body) {
            document.addEventListener('DOMContentLoaded', boot, { once: true });
            return;
        }
        if (!exchangeFromHostname(window.location.hostname)) return;
        createUi();
        bindEvents();
        scanPage();
        observer = new MutationObserver(() => {
            if (!ui || ui.panel.hidden) return;
            clearTimeout(scanTimer);
            scanTimer = setTimeout(scanPage, 800);
        });
        observer.observe(document.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['class', 'style', 'data-symbol', 'data-pair', 'data-inst-id', 'data-contract']
        });
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
    else boot();
})();
