let interval;
let moedaAtiva = ""; // Variável global para controlar qual moeda deve estar na tela

// Elementos da Interface
const loadingContainer = document.getElementById('loading-container');
const dashboardContainer = document.getElementById('dashboard');
const errorContainer = document.getElementById('error-container');
const errorMessage = document.getElementById('error-message');
const activeBadge = document.getElementById('active-coin-container');
const activeName = document.getElementById('active-coin-name');

async function startMonitor() {
    const moeda = document.getElementById('coinInput').value.trim().toUpperCase();
    if (!moeda) return;

    // 1. Define a nova moeda ativa e mata qualquer cronômetro anterior imediatamente
    moedaAtiva = moeda; 
    if (interval) {
        clearInterval(interval);
        interval = null;
    }

    // 2. Reset de Interface
    dashboardContainer.classList.add('hidden'); 
    activeBadge.classList.add('hidden');
    errorContainer.classList.add('hidden');     
    loadingContainer.classList.remove('hidden'); 
    
    const fetchData = async () => {
        // SEGURANÇA: Se o usuário já mudou de moeda, ignora esta busca antiga
        if (moeda !== moedaAtiva) return;

        try {
            const res = await fetch(`http://127.0.0.1:8000/arbitragem/${moeda}`);
            
            if (!res.ok) {
                const errorBody = await res.json();
                throw new Error(errorBody.detail || "Erro de conexão.");
            }

            const data = await res.json();
            
            // SEGURANÇA: Verifica novamente antes de renderizar na tela
            if (moeda === moedaAtiva) {
                renderCards(data);
                loadingContainer.classList.add('hidden');
                dashboardContainer.classList.remove('hidden');
                activeBadge.classList.remove('hidden');
            }

        } catch (e) { 
            // Só exibe erro se for a moeda que o usuário quer ver agora
            if (moeda === moedaAtiva) {
                pararMonitoramento(e.message);
            }
        }
    };
    
    // Inicia a primeira busca
    await fetchData();

    // 3. Só cria o novo cronômetro se esta ainda for a moeda ativa
    if (moeda === moedaAtiva && !interval) {
        interval = setInterval(fetchData, 3000);
    }
}

function pararMonitoramento(msg) {
    if (interval) clearInterval(interval);
    interval = null;
    loadingContainer.classList.add('hidden');
    dashboardContainer.classList.add('hidden');
    activeBadge.classList.add('hidden');
    errorMessage.innerText = msg;
    errorContainer.classList.remove('hidden');
}

function renderCards(data) {
    activeName.innerText = `${data.moeda} / USDT`;

    const createRow = (label, ent, sai) => `
        <div class="bg-black p-5 rounded-2xl border border-gray-800 shadow-lg mb-4">
            <p class="text-sm text-gray-500 mb-3 uppercase font-bold tracking-widest">${label}</p>
            <div class="flex justify-between items-center">
                <span class="text-green-400 font-mono text-xl font-bold">🟢 Entrada: ${ent.toFixed(3)}%</span>
                <span class="text-red-400 font-mono text-xl font-bold">🔴 Saída: ${sai.toFixed(3)}%</span>
            </div>
        </div>`;

    document.getElementById('spotShortContent').innerHTML = 
        createRow("Spot BingX / Short Mexc", data.spot_short.op_a.ent, data.spot_short.op_a.sai) +
        createRow("Spot Mexc / Short BingX", data.spot_short.op_b.ent, data.spot_short.op_b.sai);

    document.getElementById('futContent').innerHTML = 
        createRow("Long BingX Fut / Short Mexc Fut", data.long_short_fut.op_a.ent, data.long_short_fut.op_a.sai) +
        createRow("Long Mexc Fut / Short BingX Fut", data.long_short_fut.op_b.ent, data.long_short_fut.op_b.sai);
}

document.getElementById('coinInput').addEventListener('keypress', (e) => {
    if (e.key === 'Enter') startMonitor();
});