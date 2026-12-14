// Servidor principal: liga todas as contas de WhatsApp ao mesmo tempo e oferece o painel admin.
const express = require('express');
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { Server } = require('socket.io');
const createAccount = require('./account');

// Erros soltos da biblioteca/Chrome não derrubam o servidor
process.on('unhandledRejection', (e) => console.error('[UNHANDLED]', e && e.message));

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Contas: lidas do accounts.json (opcional). Sem o arquivo, ligam a Conta 1 e a Conta 2.
// A Conta 1 mantém os dados e a sessão que você já tinha (deandevboot.db e .wwebjs_auth).
function loadAccountConfigs() {
    let list = [{ id: '1', name: 'Conta 1' }, { id: '2', name: 'Conta 2' }];
    try {
        const f = path.join(__dirname, 'accounts.json');
        if (fs.existsSync(f)) list = JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch (e) { console.error('[CONFIG] accounts.json inválido, usando as contas padrão:', e.message); }
    const seen = new Set();
    return list.filter((a) => a && a.enabled !== false).map((a, i) => {
        const id = String(a.id || i + 1).replace(/[^a-zA-Z0-9_-]/g, '') || String(i + 1);
        return { id, name: a.name || `Conta ${id}` };
    }).filter((a) => !seen.has(a.id) && seen.add(a.id)).map((a, i) => {
        const legacy = a.id === '1';
        return {
            id: a.id, name: a.name, startDelay: i * (process.env.START_DELAY_MS !== undefined ? Number(process.env.START_DELAY_MS) : 20000),
            dbPath: legacy ? path.join(__dirname, 'deandevboot.db') : path.join(__dirname, 'data', `conta${a.id}`, 'deandevboot.db'),
            clientId: legacy ? 'deandevboot-session' : `deandevboot-conta${a.id}`,
            audioDir: legacy ? path.join(__dirname, 'uploads', 'audio') : path.join(__dirname, 'data', `conta${a.id}`, 'audio')
        };
    });
}

const configs = loadAccountConfigs();
if (!configs.length) { console.error('[CONFIG] Nenhuma conta ativa. Confira o accounts.json.'); process.exit(1); }
const accounts = configs.map((cfg) => createAccount(cfg, { io }));
console.log('[SYS] Contas ativas:', accounts.map((a) => `${a.id} (${a.name})`).join(', '));

// --- Admin: visão geral de todas as contas, em tempo real ---
async function overview() {
    return {
        server: {
            rssMB: Math.round(process.memoryUsage().rss / 1048576), uptimeSec: Math.round(process.uptime()), node: process.version,
            totalMemGB: Math.round((os.totalmem() / 1073741824) * 10) / 10, freeMemGB: Math.round((os.freemem() / 1073741824) * 10) / 10
        },
        accounts: await Promise.all(accounts.map((a) => a.snapshot()))
    };
}
app.get('/api/accounts', (req, res) => res.json({ success: true, accounts: accounts.map((a) => a.info()) }));
app.get('/api/admin/overview', async (req, res) => res.json({ success: true, ...(await overview()) }));
const adminNsp = io.of('/admin');
adminNsp.on('connection', async (socket) => socket.emit('overview', await overview()));
setInterval(async () => {
    if (adminNsp.sockets.size) adminNsp.emit('overview', await overview());
}, 3000);

// Cada conta fica em /a/<id>/... ; o endereço antigo (/api/...) continua apontando para a Conta 1
accounts.forEach((a) => app.use('/a/' + a.id, a.router));
app.use(accounts[0].router);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`[SYS] deandevboot a correr na porta ${PORT}`);
    console.log(`[SYS] Painel: http://localhost:${PORT}   |   Admin: http://localhost:${PORT}/admin.html`);
});
