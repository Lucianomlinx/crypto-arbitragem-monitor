let interval = null;
let moedaAtiva = "";
let requestInFlight = false;
let monitorVersion = 0;
let sessionActive = false;
let isPaused = false;
let lastEnterAt = 0;

const loadingContainer = document.getElementById('loading-container');
const dashboardContainer = document.getElementById('dashboard');
const errorContainer = document.getElementById('error-container');
const errorMessage = document.getElementById('error-message');
const activeBadge = document.getElementById('active-coin-container');
const activeName = document.getElementById('active-coin-name');
const partialErrors = document.getElementById('partial-errors');
const pauseButton = document.getElementById('pauseButton');
const refreshButton = document.getElementById('refreshButton');
const monitorStatus = document.getElementById('monitor-status');
const lastUpdate = document.getElementById('last-update');
const coinInput = document.getElementById('coinInput');

const MARKET_LABELS = { spot: 'Spot', futures: 'Futuros' };
const STATUS_LABELS = {
    persistent: 'Persistente',
    collecting: 'Coletando',
    below_threshold: 'Abaixo do limite',
    invalid_stale: 'Amostra antiga'
};

function numeric(value) {
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

function formatNumber(value, digits = 2) {
    const number = numeric(value);
    return number === null ? '—' : number.toFixed(digits);
}

function formatPercent(value, digits = 2) {
    const number = numeric(value);
    return number === null ? '—' : `${number.toFixed(digits)}%`;
}

function formatTime(date = new Date()) {
    return date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function setText(id, value) {
    const node = document.getElementById(id);
    if (node) node.textContent = value;
}

function setMonitorStatus(text, tone = 'neutral') {
    if (!monitorStatus) return;
    monitorStatus.textContent = text;
    monitorStatus.dataset.tone = tone;
}

function updateControls() {
    if (pauseButton) {
        pauseButton.disabled = !sessionActive;
        pauseButton.textContent = isPaused ? 'Retomar' : 'Pausar';
    }
    if (refreshButton) refreshButton.disabled = !moedaAtiva || requestInFlight;
    document.body.classList.toggle('is-paused', isPaused);
}

function errorText(body) {
    const detail = body && body.detail;
    if (typeof detail === 'string') return detail;
    if (Array.isArray(detail)) {
        return detail.map(item => item.msg || item.message || 'Dados inválidos').join(' · ');
    }
    if (detail && Array.isArray(detail.errors)) {
        const errors = detail.errors.map(error => {
            const exchange = error.exchange ? `${error.exchange}: ` : '';
            return `${exchange}${error.message || error.type || 'erro'}`;
        });
        return [detail.message, ...errors].filter(Boolean).join(' · ');
    }
    if (detail && typeof detail.message === 'string') return detail.message;
    return 'Não foi possível obter as cotações.';
}

function showInputError(message) {
    // Encerra qualquer sessão anterior antes de mostrar um erro de entrada;
    // assim o painel não continua atualizando uma moeda que não está mais no campo.
    monitorVersion += 1;
    if (interval) clearInterval(interval);
    interval = null;
    sessionActive = false;
    isPaused = false;
    requestInFlight = false;
    moedaAtiva = "";
    dashboardContainer.classList.add('hidden');
    activeBadge.classList.add('hidden');
    partialErrors.classList.add('hidden');
    loadingContainer.classList.add('hidden');
    errorMessage.textContent = message;
    errorContainer.classList.remove('hidden');
    setMonitorStatus('Entrada inválida', 'error');
    updateControls();
    coinInput.focus();
}

async function startMonitor() {
    const moeda = coinInput.value.trim().toUpperCase();
    if (!moeda) {
        showInputError('Informe uma moeda/base, por exemplo BTC.');
        return false;
    }
    if (!/^[A-Z0-9]{1,20}$/.test(moeda) || moeda === 'USDT') {
        showInputError('Use somente a moeda/base, por exemplo BTC ou ETH.');
        coinInput.focus();
        return false;
    }

    const version = ++monitorVersion;
    moedaAtiva = moeda;
    sessionActive = true;
    isPaused = false;
    if (interval) clearInterval(interval);
    interval = null;
    // Respostas de uma versão anterior são ignoradas; não deixa a requisição
    // antiga limpar o indicador da nova requisição.
    requestInFlight = false;
    dashboardContainer.classList.add('hidden');
    activeBadge.classList.add('hidden');
    errorContainer.classList.add('hidden');
    partialErrors.classList.add('hidden');
    loadingContainer.classList.remove('hidden');
    setMonitorStatus('Coletando cotações', 'neutral');
    updateControls();

    const started = await fetchData(version);
    // Não reinicia a atualização automática depois de uma falha: o usuário vê o erro e pode
    // corrigir a moeda ou tentar novamente manualmente.
    if (started && version === monitorVersion && moeda === moedaAtiva && !interval) {
        interval = setInterval(() => fetchData(version), 1000);
        setMonitorStatus('Monitorando', 'success');
    }
    updateControls();
    return started;
}

async function fetchData(version = monitorVersion) {
    const moeda = moedaAtiva;
    if (
        !moeda ||
        requestInFlight ||
        version !== monitorVersion ||
        moeda !== coinInput.value.trim().toUpperCase()
    ) return false;

    requestInFlight = true;
    updateControls();
    try {
        // URL relativa: o FastAPI serve o painel e a API na mesma origem.
        const res = await fetch(`/arbitragem/${encodeURIComponent(moeda)}`);
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(errorText(body));
        if (version !== monitorVersion || moeda !== moedaAtiva) return false;

        renderCards(body);
        sessionActive = true;
        loadingContainer.classList.add('hidden');
        errorContainer.classList.add('hidden');
        dashboardContainer.classList.remove('hidden');
        activeBadge.classList.remove('hidden');
        setMonitorStatus(isPaused ? 'Pausado · atualização manual' : 'Monitorando', isPaused ? 'warning' : 'success');
        return true;
    } catch (error) {
        if (version === monitorVersion && moeda === moedaAtiva) {
            pararMonitoramento(error.message || 'Não foi possível obter as cotações.');
        }
        return false;
    } finally {
        if (version === monitorVersion) {
            requestInFlight = false;
            updateControls();
        }
    }
}

function toggleMonitoramento() {
    if (!sessionActive || !moedaAtiva) return;
    if (!isPaused) {
        if (interval) clearInterval(interval);
        interval = null;
        isPaused = true;
        setMonitorStatus('Pausado', 'warning');
    } else {
        isPaused = false;
        setMonitorStatus('Monitorando', 'success');
        if (!interval) interval = setInterval(() => fetchData(monitorVersion), 1000);
        fetchData(monitorVersion);
    }
    updateControls();
}

async function refreshNow() {
    if (!moedaAtiva || requestInFlight) return false;
    return fetchData(monitorVersion);
}

function pararMonitoramento(message) {
    if (interval) clearInterval(interval);
    interval = null;
    sessionActive = false;
    isPaused = false;
    loadingContainer.classList.add('hidden');
    dashboardContainer.classList.add('hidden');
    activeBadge.classList.add('hidden');
    errorMessage.textContent = message;
    errorContainer.classList.remove('hidden');
    setMonitorStatus('Falha na leitura', 'error');
    updateControls();
}

function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function metric(label, value, warning = false) {
    const node = element('div', 'metric');
    node.appendChild(element('span', '', label));
    node.appendChild(element('strong', warning ? 'warning' : '', value));
    return node;
}

function routeCard(route) {
    const card = element('div', `route-card${route.active ? ' is-active' : ''}`);
    const header = element('div', 'route-card-header');
    const direction = element('div', 'route-direction');
    direction.appendChild(element('span', 'exchange-chip', String(route.buy_exchange).toUpperCase()));
    direction.appendChild(element('span', 'market-chip', MARKET_LABELS[route.buy_market] || route.buy_market));
    direction.appendChild(element('span', 'route-arrow', '→'));
    direction.appendChild(element('span', 'exchange-chip', String(route.sell_exchange).toUpperCase()));
    direction.appendChild(element('span', 'market-chip', MARKET_LABELS[route.sell_market] || route.sell_market));

    const statusLabel = STATUS_LABELS[route.status] || route.status || 'Aguardando';
    const statusTone = route.active ? 'status-success' : route.status === 'below_threshold' ? 'status-warning' : '';
    header.appendChild(direction);
    header.appendChild(element('span', `status-pill ${statusTone}`.trim(), statusLabel));
    card.appendChild(header);

    const spreadBlock = element('div', 'spread-block');
    const spreadLabel = element('div');
    spreadLabel.appendChild(element('span', 'metric-label', 'Spread bruto'));
    spreadLabel.appendChild(element('strong', `spread-value${route.active ? ' positive' : ''}`, formatPercent(route.gross_spread_pct, 3)));
    spreadBlock.appendChild(spreadLabel);
    spreadBlock.appendChild(element('span', 'metric-label', 'antes de custos'));
    card.appendChild(spreadBlock);

    const required = numeric(route.required_persistence_seconds) || 2;
    const elapsed = numeric(route.persistent_seconds) || 0;
    const progress = Math.max(0, Math.min(100, (elapsed / required) * 100));
    const persistence = element('div', 'persistence');
    const persistenceHeader = element('div', 'persistence-header');
    persistenceHeader.appendChild(element('span', '', 'Persistência'));
    persistenceHeader.appendChild(element('span', '', `${formatNumber(elapsed, 1)}s / ${formatNumber(required, 1)}s`));
    const track = element('div', 'progress-track');
    const fill = element('div', 'progress-fill');
    fill.style.width = `${progress}%`;
    track.appendChild(fill);
    persistence.appendChild(persistenceHeader);
    persistence.appendChild(track);
    card.appendChild(persistence);

    const metrics = element('div', 'route-metrics');
    const latency = numeric(route.latency_ms);
    metrics.appendChild(metric('Latência', latency === null ? '—' : `${Math.round(latency)} ms`, route.latency_ok === false));
    metrics.appendChild(metric('Spread líquido', route.costs_modelled ? formatPercent(route.net_spread_pct, 3) : 'Custos pendentes', !route.costs_modelled));
    metrics.appendChild(metric('Leitura', route.active ? 'Persistente' : 'Em acompanhamento', false));
    card.appendChild(metrics);

    const prices = element('div', 'price-pair');
    const buyQuote = route.buy_quote || {};
    const sellQuote = route.sell_quote || {};
    prices.appendChild(element('span', '', `Compra ask: ${formatNumber(buyQuote.ask, 4)} ${buyQuote.quote || 'USDT'}`));
    prices.appendChild(element('span', '', `Venda bid: ${formatNumber(sellQuote.bid, 4)} ${sellQuote.quote || 'USDT'}`));
    card.appendChild(prices);

    const footer = element('div', 'route-footer');
    footer.appendChild(element('span', '', route.signal_ready_for_review ? 'Pronto para revisão manual' : 'Revisão e custos pendentes'));
    footer.appendChild(element('span', 'execution-label', 'Ordens bloqueadas'));
    card.appendChild(footer);
    return card;
}

function emptyMessage(text) {
    return element('p', 'empty-state', text);
}

function updateSummary(routes) {
    const spreads = routes.map(route => numeric(route.gross_spread_pct)).filter(value => value !== null);
    const latencies = routes.map(route => numeric(route.latency_ms)).filter(value => value !== null);
    const active = routes.filter(route => route.active).length;
    setText('summarySpread', spreads.length ? formatPercent(Math.max(...spreads), 2) : '—');
    setText('summarySignals', `${active} / ${routes.length}`);
    setText('summaryLatency', latencies.length ? `${Math.round(Math.max(...latencies))} ms` : '—');
    setText('summaryUpdated', formatTime());
}

function renderCards(data) {
    activeName.textContent = `${data.moeda} / USDT · DRY-RUN`;
    lastUpdate.textContent = `Atualizado ${formatTime()}`;
    const futuresBingx = document.getElementById('futuresBingxContent');
    const futuresMexc = document.getElementById('futuresMexcContent');
    const spotFutures = document.getElementById('spotFuturesContent');
    futuresBingx.replaceChildren();
    futuresMexc.replaceChildren();
    spotFutures.replaceChildren();

    const futuresRoutes = (data.operations && data.operations.futures_futures && data.operations.futures_futures.routes) || [];
    const spotRoutes = (data.operations && data.operations.spot_futures && data.operations.spot_futures.routes) || [];
    if (!futuresRoutes.length) {
        futuresBingx.appendChild(emptyMessage('Aguardando as legs de Futuros.'));
        futuresMexc.appendChild(emptyMessage('Aguardando as legs de Futuros.'));
    }
    futuresRoutes.forEach(route => {
        const target = route.buy_exchange === 'bingx' ? futuresBingx : futuresMexc;
        target.appendChild(routeCard(route));
    });
    if (!spotRoutes.length) {
        spotFutures.appendChild(emptyMessage('Aguardando as legs de Spot e Futuros.'));
    } else {
        spotRoutes.forEach(route => spotFutures.appendChild(routeCard(route)));
    }

    updateSummary([...futuresRoutes, ...spotRoutes]);
    if (data.errors && data.errors.length) {
        partialErrors.textContent = `Falhas parciais: ${data.errors.map(error => `${error.exchange || ''} ${error.message || ''}`).join(' · ')}`;
        partialErrors.classList.remove('hidden');
    } else {
        partialErrors.classList.add('hidden');
    }
}

function handleEnter(event) {
    if (event.key !== 'Enter' || event.repeat) return;
    const now = Date.now();
    if (now - lastEnterAt < 250) return;
    lastEnterAt = now;
    event.preventDefault();
    startMonitor();
}

coinInput.addEventListener('keydown', handleEnter);
coinInput.addEventListener('keypress', handleEnter);
updateControls();
