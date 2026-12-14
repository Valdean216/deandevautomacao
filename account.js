// Uma CONTA = um WhatsApp com banco de dados, sessão, configurações e painel próprios.
// O server.js cria uma conta para cada item do accounts.json e ligadas todas ao mesmo tempo.
const express = require('express');
const os = require('os');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const qrcode = require('qrcode');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const { parseContactsFromCsv } = require('./csvcontacts');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getTodayKey() {
    return new Date().toISOString().split('T')[0];
}

function checkBusinessHours(startHour, endHour) {
    const now = new Date();
    const currentHour = now.getHours();

    if (currentHour >= startHour && currentHour < endHour) {
        return { inRange: true, msToWait: 0 };
    }

    const nextStart = new Date(now);
    if (currentHour >= endHour) {
        nextStart.setDate(nextStart.getDate() + 1);
    }
    nextStart.setHours(startHour, 0, 0, 0);

    return { inRange: false, msToWait: nextStart.getTime() - now.getTime() };
}

// Erros que acontecem quando a página do WhatsApp recarrega no meio de um envio
const TRANSIENT = /detached Frame|Execution context was destroyed|Target closed|Session closed|Protocol error|Navigating frame was detached/i;

// Procura o Chrome (ou Edge) instalado no computador. Pode forçar com a variável CHROME_PATH.
function findChrome() {
    if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
    const candidates = [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'
    ];
    return candidates.find((p) => p && fs.existsSync(p));
}

module.exports = function createAccount(cfg, ctx) {
    const L = (...a) => console.log(`[${cfg.name}]`, ...a);
    const E = (...a) => console.error(`[${cfg.name}]`, ...a);

    fs.mkdirSync(path.dirname(cfg.dbPath), { recursive: true });
    fs.mkdirSync(cfg.audioDir, { recursive: true });

    // Cada conta tem o próprio "canal" de tempo real e o próprio conjunto de rotas
    const nsp = ctx.io.of('/a' + cfg.id);
    const app = express.Router();
    app.locals = {};
    app.use(express.json());
    const upload = multer({ dest: path.join(os.tmpdir(), 'deandevboot-csv-' + cfg.id) });

    // --- BANCO DE DADOS SQLITE (um arquivo por conta) ---
    const db = new sqlite3.Database(cfg.dbPath, (err) => {
        if (err) E('[DB ERROR]', err.message);
        else L('[DB] Conectado ao banco SQLite com sucesso.');
    });
    const dbGet = (s, p = []) => new Promise((ok, no) => db.get(s, p, (e, r) => (e ? no(e) : ok(r))));
    const dbAll = (s, p = []) => new Promise((ok, no) => db.all(s, p, (e, r) => (e ? no(e) : ok(r))));
db.serialize(() => {
    db.run(`CREATE TABLE IF NOT EXISTS messages_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        contact_name TEXT,
        phone_number TEXT,
        message TEXT,
        status TEXT,
        error_message TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        sent_at DATETIME
    )`);
});

    // --- ESTADO DESTA CONTA ---
    let client;
    let isWhatsAppReady = false;
    let currentQrCodeUrl = null;
    let reconnecting = false;
    let metrics = { enviados: 0, erros: 0, inexistentes: 0, porDia: {} };
    const st = { status: 'starting', statusText: 'Iniciando...', since: null, phone: '', reconnects: 0, lastReconnectAt: null, lastInitError: '' };
    const events = [];
    const pushEvent = (type, text) => { events.push({ t: Date.now(), type, text: String(text).slice(0, 400) }); if (events.length > 80) events.shift(); };

    // Tudo que a conta "avisa" passa por aqui: vai para o canal da conta e alimenta o painel admin
    const io = {
        emit(ev, data) {
            nsp.emit(ev, data);
            if (ev === 'log' && data) pushEvent(data.type || 'info', data.text);
            else if (ev === 'qr') st.status = 'qr';
            else if (ev === 'ready') { st.status = 'connected'; st.since = Date.now(); try { st.phone = client.info.wid.user; } catch (e) { /* sem número */ } }
            else if (ev === 'disconnected') { st.status = 'disconnected'; st.since = null; pushEvent('error', `Desconectado do WhatsApp (${data})`); }
            else if (ev === 'status' && data) {
                st.statusText = data.text;
                if (/QR/i.test(data.text)) st.status = 'qr';
                else if (/Desconectado/.test(data.text)) st.status = 'disconnected';
                else if (/Sem conexão/.test(data.text)) { st.status = 'error'; pushEvent('error', data.text); }
                else if (/sincroniz/i.test(data.text)) st.status = 'syncing';
                else if (data.ready) st.status = 'connected';
            }
        }
    };

// HELPER SEGURO PARA VERIFICAR SE O CHROMIUM ESTÁ LIGADO SEM APLICAÇÃO DE LOCKS
async function checkClientStateSafe() {
    if (isWhatsAppReady) return true;
    if (!client || !client.pupPage) return false;

    try {
        // Promise com timeout para não travar a thread Node.js se o Chromium congelar
        const statePromise = client.getState();
        const timeoutPromise = new Promise((_, reject) =>
            setTimeout(() => reject(new Error('Timeout')), 2500)
        );

        const state = await Promise.race([statePromise, timeoutPromise]);
        if (state === 'CONNECTED') {
            isWhatsAppReady = true;
            return true;
        }
    } catch (err) {
        return false;
    }
    return false;
}

// Reinicia o cliente do WhatsApp (uma vez por vez)
function scheduleReconnect(delay = 10000) {
    if (reconnecting) return;
    reconnecting = true;
    st.reconnects++; st.lastReconnectAt = Date.now();
    setTimeout(async () => {
        try { await client.destroy(); } catch (e) {}
        // garante que o Chrome da tentativa anterior foi fechado (evita Chrome "preso" travando as próximas tentativas)
        try { if (client.pupBrowser) await client.pupBrowser.close(); } catch (e) {}
        reconnecting = false;
        initWhatsApp();
    }, delay);
}

// Conexão real com o WhatsApp agora (sem usar cache)
async function liveState() {
    try { return (await Promise.race([client.getState(), sleep(8000).then(() => 'TIMEOUT')])) === 'CONNECTED'; }
    catch (e) { return false; }
}

// Tenta de novo (até 3 vezes) quando a página do WhatsApp recarregou, esperando ela voltar
async function withRetry(fn, tries = 3) {
    for (let t = 1; ; t++) {
        try { return await fn(); }
        catch (e) {
            const msg = String((e && e.message) || e);
            if (!TRANSIENT.test(msg)) throw e;
            if (t >= tries) { scheduleReconnect(2000); throw e; }
            io.emit('log', { type: 'warning', text: `[RECONEXÃO] A página do WhatsApp recarregou. Tentativa ${t + 1}/${tries} em 30s...` });
            await sleep(30000);
            for (let k = 0; k < 6 && !(await liveState()); k++) await sleep(10000);
        }
    }
}

// Descobre o TELEFONE de quem respondeu. O WhatsApp novo pode mandar um identificador
// interno (@lid, 15 dígitos) no lugar do telefone, então tentamos resolver de várias formas.
async function resolvePhone(msg, contact) {
    const digits = (v) => String(v || '').replace(/\D/g, '');
    if (msg.from.endsWith('@c.us')) return digits(msg.from);
    const lid = digits(msg.from);
    const attempts = [
        async () => { const r = await client.getContactLidAndPhone([msg.from]); const x = r && r[0]; return x && (x.pn || x.phoneNumber); },
        async () => client.pupPage.evaluate((id) => {
            const w = window.Store.WidFactory.createWid(id);
            const p = window.Store.LidUtils.getPhoneNumber(w);
            return p ? p._serialized : null;
        }, msg.from),
        async () => contact && contact.number
    ];
    for (const attempt of attempts) {
        try {
            const v = digits(await attempt());
            if (v && v !== lid && v.length >= 10 && v.length <= 15) return v;
        } catch (e) { /* tenta o próximo método */ }
    }
    return null;
}

// --- WHATSAPP WEB CLIENT INITIALIZATION ---
function initWhatsApp() {
    L('[SYS] A inicializar cliente WhatsApp Web...');
    const chromePath = findChrome();
    L('[SYS] Navegador:', chromePath || 'Chrome do Puppeteer (baixado no npm install)');

    client = new Client({
        authStrategy: new LocalAuth({ clientId: cfg.clientId }),
        authTimeoutMs: 120000,
        takeoverOnConflict: true,
        takeoverTimeoutMs: 0,
        puppeteer: {
            headless: 'new',
            // Chrome do computador (detecção automática); se não achar, usa o Chrome do Puppeteer
            executablePath: chromePath,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--no-first-run',
                '--no-default-browser-check',
                '--disable-blink-features=AutomationControlled',
                // evita o Chrome "adormecer" a página do WhatsApp e atrasar mensagens recebidas
                '--disable-background-timer-throttling',
                '--disable-renderer-backgrounding',
                '--disable-backgrounding-occluded-windows'
            ]
        }
    });

    client.on('qr', (qr) => {
        isWhatsAppReady = false;
        L('[SYS] Novo QR Code gerado.');
        qrcode.toDataURL(qr, (err, url) => {
            if (!err) {
                currentQrCodeUrl = url;
                io.emit('qr', url);
                io.emit('status', { text: 'Aguardando leitura do QR Code', ready: false });
            }
        });
    });

    client.on('authenticated', () => {
        L('[SYS] Autenticação bem-sucedida! A sincronizar com WhatsApp...');
        currentQrCodeUrl = null;
        io.emit('status', { text: 'Autenticado! A sincronizar...', ready: false });
    });

    client.on('ready', async () => {
        isWhatsAppReady = true;
        currentQrCodeUrl = null;
        L('[SYS] WhatsApp 100% Conectado e Pronto!');
        io.emit('ready', true);
        io.emit('status', { text: 'Conectado e Pronto', ready: true });
    });

    client.on('change_state', (state) => {
        L('[SYS] Estado alterado para:', state);
        if (state === 'CONNECTED') {
            isWhatsAppReady = true;
            io.emit('ready', true);
            io.emit('status', { text: 'Conectado e Pronto', ready: true });
        }
    });

    client.on('disconnected', (reason) => {
        isWhatsAppReady = false;
        currentQrCodeUrl = null;
        L('[SYS] Desconectado do WhatsApp:', reason);
        io.emit('disconnected', reason);
        io.emit('status', { text: 'Desconectado', ready: false });

        // Reconexão automática (uma tentativa por vez)
        scheduleReconnect(10000);
    });

    // Aviso de entrega/leitura das mensagens enviadas (usado pelo follow-up)
    client.on('message_ack', (msg, ack) => {
        if (app.locals.onAck && msg && msg.id) app.locals.onAck(msg.id._serialized, ack);
    });

    // --- AUTOMAÇÃO: 2ª MENSAGEM QUANDO O CONTATO RESPONDE ---
    client.on('message', async (msg) => {
        if (msg.fromMe || !/@(c\.us|lid)$/.test(msg.from) || !app.locals.autoReply) return;
        try {
            const contact = await msg.getContact();
            const phone = await resolvePhone(msg, contact);
            L('[BOT] Mensagem recebida de', msg.from, '-> telefone:', phone);
            if (!phone) {
                let v = '?';
                try { v = require('whatsapp-web.js/package.json').version; } catch (e) {}
                io.emit('log', { type: 'warning', text: `[2ª MSG] Não consegui descobrir o telefone de ${msg.from} (whatsapp-web.js ${v}; getContactLidAndPhone: ${typeof client.getContactLidAndPhone}).` });
                return;
            }
            if (app.locals.onReply) await app.locals.onReply(phone);
            if (app.locals.onIncoming) await app.locals.onIncoming({ phone, name: contact.pushname || msg._data.notifyName, text: msg.body });
            const reply = await app.locals.autoReply(phone, contact.pushname || msg._data.notifyName);
            if (!reply) return;

            const safe = async (fn) => { try { await fn(); } catch (e) {} };
            let chat = null;
            await safe(async () => { chat = await msg.getChat(); });
            await safe(() => chat && chat.sendSeen());
            const isAudio = reply.type === 'audio';
            // Mostra "digitando..." (texto) ou "gravando áudio..." (áudio) antes de enviar
            await safe(() => chat && (isAudio ? chat.sendStateRecording() : chat.sendStateTyping()));
            await sleep(isAudio ? Math.min(8000, Math.max(3000, (reply.duration || 4) * 1000)) : Math.floor(Math.random() * 3000) + 2000);

            // Envia pelo telefone (mesmo caminho das campanhas): enviar direto ao @lid pode falhar
            let target = msg.from;
            try { const nid = await client.getNumberId(phone); if (nid && nid._serialized) target = nid._serialized; } catch (e) {}
            try {
                if (isAudio) {
                    // Sai como mensagem de voz (gravada), com o microfone e a onda de áudio
                    const media = new MessageMedia('audio/ogg; codecs=opus', fs.readFileSync(reply.path).toString('base64'), 'audio.ogg');
                    await client.sendMessage(target, media, { sendAudioAsVoice: true });
                } else {
                    await client.sendMessage(target, reply.text);
                }
            }
            catch (e) { if (app.locals.autoReplyUndo) await app.locals.autoReplyUndo(phone); throw e; }
            await safe(() => chat && chat.clearState());

            db.run(
                `INSERT INTO messages_history (contact_name, phone_number, message, status, error_message, sent_at) VALUES (?, ?, ?, 'sent', 'auto-resposta', CURRENT_TIMESTAMP)`,
                [contact.pushname || 'Cliente', phone, isAudio ? `[Áudio] ${reply.name || 'mensagem de voz'}` : reply.text]
            );
            io.emit('db_update');
            io.emit('log', { type: 'success', text: `[AUTOMAÇÃO] 2ª mensagem (${isAudio ? 'áudio' : 'texto'}) enviada para ${phone}` });
            if (app.locals.trackStage2) app.locals.trackStage2({ phone, name: contact.pushname });
        } catch (err) {
            const detail = String((err && (err.stack || err.message)) || err).split('\n').slice(0, 3).join(' | ');
            E('[BOT ERROR]', detail);
            io.emit('log', { type: 'error', text: `[2ª MSG] Falha ao enviar: ${detail}` });
        }
    });

    client.initialize().catch(err => {
        E('[ERR] Falha ao inicializar o Puppeteer/WhatsApp:', err.message);
        st.lastInitError = err.message;
        // Rede mudou ou caiu na hora de abrir o WhatsApp Web: tenta de novo sozinho
        io.emit('status', { text: 'Sem conexão com o WhatsApp. Tentando de novo...', ready: false });
        L('[SYS] Nova tentativa de conexão em 15 segundos...');
        scheduleReconnect(15000);
    });
}

    // As contas sobem uma depois da outra, para não pesar o computador
    setTimeout(initWhatsApp, cfg.startDelay || 0);

// Mantém a página do WhatsApp ativa para receber as respostas em tempo real
setInterval(async () => {
    if (!client || !client.pupPage) return;
    try { await Promise.race([client.getState(), sleep(8000)]); } catch (e) {}
}, 5000);

// --- SOCKET.IO CONNECTION MANAGEMENT ---
nsp.on('connection', async (socket) => {
    L('[SOCKET] Cliente conectado ao Dashboard');

    const connected = await checkClientStateSafe();

    if (connected) {
        socket.emit('ready', true);
        socket.emit('status', { text: 'Conectado e Pronto', ready: true });
    } else if (currentQrCodeUrl) {
        socket.emit('qr', currentQrCodeUrl);
        socket.emit('status', { text: 'Aguardando leitura do QR Code', ready: false });
    } else {
        socket.emit('status', { text: 'A sincronizar com o WhatsApp...', ready: false });
    }

    socket.emit('metrics', metrics);
});

// --- API ENDPOINTS ---

// Rota REST para verificação síncrona de status pelo frontend no onload
app.get('/api/status', async (req, res) => {
    const connected = await checkClientStateSafe();
    res.json({ success: true, connected: connected, qrUrl: currentQrCodeUrl });
});

app.post('/api/upload-csv', upload.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ success: false, error: 'Nenhum ficheiro enviado' });
    try {
        const out = await parseContactsFromCsv(req.file.path);
        res.json({ success: true, ...out });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    } finally {
        fs.unlink(req.file.path, () => {});
    }
});

app.get('/api/messages-history', (req, res) => {
    const { status, search, startDate, endDate } = req.query;
    let sql = `SELECT * FROM messages_history WHERE 1=1`;
    let params = [];

    if (status && status !== 'all') {
        sql += ` AND status = ?`;
        params.push(status);
    }

    if (search) {
        sql += ` AND (contact_name LIKE ? OR phone_number LIKE ? OR message LIKE ?)`;
        params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }

    if (startDate) {
        sql += ` AND created_at >= ?`;
        params.push(`${startDate} 00:00:00`);
    }

    if (endDate) {
        sql += ` AND created_at <= ?`;
        params.push(`${endDate} 23:59:59`);
    }

    sql += ` ORDER BY id DESC LIMIT 100`;

    db.all(sql, params, (err, rows) => {
        if (err) return res.status(500).json({ success: false, error: err.message });
        res.json({ success: true, data: rows });
    });
});

app.post('/api/send-batch', async (req, res) => {
    const isReady = await checkClientStateSafe();
    if (!isReady) {
        return res.status(400).json({ success: false, message: 'O WhatsApp não está ligado.' });
    }

    const {
        contacts, message, messageB, msgIntervalSec = 30, batchPauseMin = 10, batchSize = 20,
        useBusinessHours = false, startHour = 8, endHour = 18, skipSent = true
    } = req.body;

    res.json({ success: true, message: 'Disparos iniciados' });

    const today = getTodayKey();
    if (!metrics.porDia[today]) metrics.porDia[today] = 0;

    if (app.locals.saveDispatchCfg) app.locals.saveDispatchCfg({ useBusinessHours, startHour, endHour });
    let processedInCurrentBatch = 0;
    let skippedCount = 0;
    let sentCount = 0; // alterna A/B só pelos envios que deram certo

    for (let i = 0; i < contacts.length; i++) {
        const item = contacts[i];

        if (useBusinessHours) {
            let hourCheck = checkBusinessHours(startHour, endHour);
            while (!hourCheck.inRange) {
                io.emit('log', { type: 'warning', text: `[HORÁRIO] Fora do horário comercial. A aguardar ${startHour}:00...` });
                io.emit('status', { text: 'Pausado (Fora do Horário)', ready: true });
                await sleep(15 * 60 * 1000);
                hourCheck = checkBusinessHours(startHour, endHour);
            }
            io.emit('status', { text: 'Conectado e Disparando', ready: true });
        }

        let cleanNumber = String(item.numero).replace(/\D/g, '');
        if (!cleanNumber.startsWith('55')) cleanNumber = '55' + cleanNumber;

        // Quem pediu para não receber mais mensagens fica de fora
        if (app.locals.isOptOut && await app.locals.isOptOut(cleanNumber)) {
            skippedCount++;
            io.emit('log', { type: 'info', text: `[PULADO] ${item.nome} (${cleanNumber}) pediu para não receber mensagens.` });
            continue;
        }

        // Pula quem já recebeu mensagem (evita repetir quando o disparo é reiniciado)
        if (skipSent) {
            const already = await new Promise((ok) => db.get(
                `SELECT 1 x FROM messages_history WHERE substr(phone_number,-8)=? AND status='sent' AND COALESCE(error_message,'')<>'auto-resposta' LIMIT 1`,
                [cleanNumber.slice(-8)], (e, r) => ok(!!r)));
            if (already) {
                skippedCount++;
                io.emit('log', { type: 'info', text: `[PULADO] ${item.nome} (${cleanNumber}) já recebeu mensagem antes.` });
                continue;
            }
        }

        try {
            const numberDetails = await withRetry(() => client.getNumberId(cleanNumber));

            if (!numberDetails || !numberDetails._serialized) {
                metrics.inexistentes++;
                db.run(`INSERT INTO messages_history (contact_name, phone_number, message, status, error_message) VALUES (?, ?, ?, 'failed', 'Número sem WhatsApp')`, [item.nome, cleanNumber, message]);
                io.emit('metrics', metrics);
                io.emit('db_update');
                io.emit('log', { type: 'error', text: `Número sem WhatsApp: ${cleanNumber}` });
            } else {
                const targetChatId = numberDetails._serialized;
                const baseMsg = (messageB && sentCount % 2 === 1) ? messageB : message;
                const formattedMsg = baseMsg.replace(/{nome}/g, item.nome);

                const sentMsg = await withRetry(() => client.sendMessage(targetChatId, formattedMsg));

                sentCount++;
                if (app.locals.trackFollowup) app.locals.trackFollowup({ messageId: sentMsg && sentMsg.id && sentMsg.id._serialized, phone: cleanNumber, name: item.nome, cfg: { useBusinessHours, startHour, endHour } });
                metrics.enviados++;
                metrics.porDia[today]++;
                processedInCurrentBatch++;

                db.run(`INSERT INTO messages_history (contact_name, phone_number, message, status, sent_at) VALUES (?, ?, ?, 'sent', CURRENT_TIMESTAMP)`, [item.nome, cleanNumber, formattedMsg]);

                io.emit('metrics', metrics);
                io.emit('db_update');
                io.emit('log', { type: 'success', text: `[${i + 1}/${contacts.length}] Enviado para ${item.nome} (${cleanNumber})` });
            }
        } catch (error) {
            metrics.erros++;
            db.run(`INSERT INTO messages_history (contact_name, phone_number, message, status, error_message) VALUES (?, ?, ?, 'failed', ?)`, [item.nome, cleanNumber, message, error.message]);
            io.emit('metrics', metrics);
            io.emit('db_update');
            io.emit('log', { type: 'error', text: `Erro em ${cleanNumber}: ${error.message}` });
        }

        if (i === contacts.length - 1) break;

        if (processedInCurrentBatch >= batchSize) {
            processedInCurrentBatch = 0;
            io.emit('log', { type: 'warning', text: `[PAUSA ANTI-BAN] Lote de ${batchSize} atingido. Pausa de ${batchPauseMin} min...` });
            io.emit('status', { text: `Em descanso de lote (${batchPauseMin} min)`, ready: true });
            await sleep(batchPauseMin * 60 * 1000);
            io.emit('status', { text: 'Conectado e Disparando', ready: true });
            continue;
        }

        const jitter = Math.floor(Math.random() * 6000) - 3000;
        const totalDelayMs = Math.max(5000, (msgIntervalSec * 1000) + jitter);
        io.emit('log', { type: 'info', text: `Próximo envio em ${(totalDelayMs / 1000).toFixed(1)}s...` });
        await sleep(totalDelayMs);
    }

    io.emit('log', { type: 'success', text: `🚀 Disparos do lote finalizados!${skippedCount ? ` (${skippedCount} contatos pulados por já terem recebido)` : ''}` });
    io.emit('status', { text: 'Conectado e Pronto', ready: true });
});

    // Campanhas, contatos salvos, relatórios, 2ª mensagem, follow-up e CRM desta conta
    require('./extras')(app, db, io, () => client, checkClientStateSafe, sleep, { audioDir: cfg.audioDir });

    // ---------- Dados para o painel admin ----------
    const info = () => ({ id: cfg.id, name: cfg.name, status: st.status, statusText: st.statusText, phone: st.phone });
    function restart() {
        pushEvent('warning', 'Reinício da conexão pedido pelo painel admin.');
        st.status = 'starting'; st.statusText = 'Reiniciando...';
        scheduleReconnect(500);
    }
    async function snapshot() {
        const safe = async (fn, def) => { try { return await fn(); } catch (e) { return def; } };
        const today = "date(COALESCE(sent_at,created_at),'localtime')=date('now','localtime')";
        const notAuto = "COALESCE(error_message,'')<>'auto-resposta'";
        const msgs = await safe(() => dbGet(`SELECT
            COALESCE(SUM(status='sent' AND ${notAuto} AND ${today}),0) AS sentToday,
            COALESCE(SUM(status='failed' AND ${today} AND COALESCE(error_message,'')='Número sem WhatsApp'),0) AS noWaToday,
            COALESCE(SUM(status='failed' AND ${today} AND COALESCE(error_message,'')<>'Número sem WhatsApp'),0) AS errorsToday,
            COALESCE(SUM(status='sent' AND error_message='auto-resposta' AND ${today}),0) AS autoToday,
            COALESCE(SUM(status='sent' AND ${notAuto}),0) AS sentTotal,
            COALESCE(SUM(status='failed'),0) AS failedTotal FROM messages_history`), {});
        const week = await safe(() => dbAll(`SELECT date(COALESCE(sent_at,created_at),'localtime') AS day,
            COALESCE(SUM(status='sent' AND ${notAuto}),0) AS sent, COALESCE(SUM(status='failed'),0) AS failed
            FROM messages_history WHERE created_at >= datetime('now','-7 days') GROUP BY day ORDER BY day`), []);
        const campRows = await safe(() => dbAll('SELECT status, COUNT(*) AS n FROM campaigns GROUP BY status'), []);
        const campaigns = { running: 0, scheduled: 0, paused: 0, done: 0, draft: 0 };
        campRows.forEach((r) => { if (campaigns[r.status] !== undefined) campaigns[r.status] = r.n; });
        const fu = await safe(() => dbGet(`SELECT
            COALESCE(SUM(stage=1 AND read_at IS NOT NULL AND replied_at IS NULL AND followup_at IS NULL),0) AS s1Pending,
            COALESCE(SUM(stage=2 AND replied_at IS NULL AND followup_at IS NULL),0) AS s2Pending,
            COALESCE(SUM(followup_status='sent' AND date(followup_at,'localtime')=date('now','localtime')),0) AS sentToday
            FROM followups WHERE sent_at >= datetime('now','-2 days')`), {});
        const crmRows = await safe(() => dbAll("SELECT COALESCE(NULLIF(manual_status,''),auto_status) AS s, COUNT(*) AS n FROM lead_status GROUP BY s"), []);
        const crm = { interested: 0, notInterested: 0, replied: 0 };
        crmRows.forEach((r) => { if (r.s === 'interested') crm.interested = r.n; else if (r.s === 'not_interested') crm.notInterested = r.n; else if (r.s === 'replied') crm.replied = r.n; });
        crm.optout = (await safe(() => dbGet('SELECT COUNT(*) AS n FROM lead_status WHERE optout=1'), { n: 0 })).n;
        const contacts = (await safe(() => dbGet('SELECT COUNT(*) AS n FROM contacts'), { n: 0 })).n;
        const recentErrors = events.filter((e) => e.type === 'error' && e.t > Date.now() - 10 * 60 * 1000).length;
        return {
            ...info(), since: st.since, reconnects: st.reconnects, lastReconnectAt: st.lastReconnectAt, lastInitError: st.lastInitError,
            today: { sent: msgs.sentToday || 0, noWhatsapp: msgs.noWaToday || 0, errors: msgs.errorsToday || 0, auto: msgs.autoToday || 0 },
            totals: { sent: msgs.sentTotal || 0, failed: msgs.failedTotal || 0 },
            week, campaigns, followups: { s1Pending: fu.s1Pending || 0, s2Pending: fu.s2Pending || 0, sentToday: fu.sentToday || 0 },
            crm, contacts, recentErrors, events: events.slice(-40)
        };
    }
    app.get('/api/account', (req, res) => res.json({ success: true, ...info() }));
    app.post('/api/restart', (req, res) => { restart(); res.json({ success: true }); });

    return { id: cfg.id, name: cfg.name, router: app, info, snapshot, restart };
};
