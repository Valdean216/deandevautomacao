// Extensão do backend: contatos salvos, campanhas e relatórios.
// Ligar no server.js, logo antes de server.listen:
//   require('./extras')(app, db, io, () => client, checkClientStateSafe, sleep);
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const multer = require('multer');

module.exports = function (app, db, io, getClient, isReady, sleep, opts = {}) {
  const run = (s, p = []) => new Promise((ok, no) => db.run(s, p, function (e) { e ? no(e) : ok(this); }));
  const get = (s, p = []) => new Promise((ok, no) => db.get(s, p, (e, r) => (e ? no(e) : ok(r))));
  const all = (s, p = []) => new Promise((ok, no) => db.all(s, p, (e, r) => (e ? no(e) : ok(r))));
  const fail = (res, e, c = 500) => res.status(c).json({ success: false, error: e.message || String(e) });
  const digits = (v) => String(v || '').replace(/\D/g, '');
  const utc = (iso) => (iso ? new Date(iso).toISOString().slice(0, 19).replace('T', ' ') : null);
  const api = (method, path, fn) => app[method](path, async (req, res) => {
    try { res.json({ success: true, ...(await fn(req)) }); } catch (e) { fail(res, e, e.status || 500); }
  });
  const bad = (m) => Object.assign(new Error(m), { status: 400 });

  (async () => {
    await run(`CREATE TABLE IF NOT EXISTS contacts(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, phone TEXT UNIQUE, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
    await run(`CREATE TABLE IF NOT EXISTS campaigns(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, message TEXT, status TEXT DEFAULT 'draft', total INTEGER DEFAULT 0, sent INTEGER DEFAULT 0, failed INTEGER DEFAULT 0, config TEXT, scheduled_at DATETIME, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, started_at DATETIME, finished_at DATETIME)`);
    await run(`CREATE TABLE IF NOT EXISTS campaign_targets(id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id INTEGER, name TEXT, phone TEXT, status TEXT DEFAULT 'pending')`);
    try { await run('ALTER TABLE messages_history ADD COLUMN campaign_id INTEGER'); } catch (e) { /* já existe */ }
    try { await run('ALTER TABLE campaigns ADD COLUMN message_b TEXT'); } catch (e) { /* já existe */ }
    try { await run('ALTER TABLE campaigns ADD COLUMN resume INTEGER DEFAULT 0'); } catch (e) { /* já existe */ }
    await run('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT)');
    await run('CREATE INDEX IF NOT EXISTS idx_mh_phone8 ON messages_history(substr(phone_number,-8))');
    await run(`CREATE TABLE IF NOT EXISTS followups(id INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT, phone TEXT, phone8 TEXT, name TEXT, cfg TEXT, sent_at DATETIME DEFAULT CURRENT_TIMESTAMP, read_at DATETIME, replied_at DATETIME, followup_at DATETIME, followup_status TEXT)`);
    await run('CREATE INDEX IF NOT EXISTS idx_fu_msg ON followups(message_id)');
    await run('CREATE INDEX IF NOT EXISTS idx_fu_phone8 ON followups(phone8)');
    try { await run('ALTER TABLE followups ADD COLUMN stage INTEGER DEFAULT 1'); } catch (e) { /* já existe */ }
    await run(`CREATE TABLE IF NOT EXISTS lead_status(phone8 TEXT PRIMARY KEY, phone TEXT, name TEXT, auto_status TEXT, manual_status TEXT, optout INTEGER DEFAULT 0, last_text TEXT, last_at DATETIME, replies INTEGER DEFAULT 0)`);
    await run('CREATE TABLE IF NOT EXISTS auto_replies(id INTEGER PRIMARY KEY AUTOINCREMENT, phone8 TEXT, replied_at DATETIME DEFAULT CURRENT_TIMESTAMP)');
    try { await run('ALTER TABLE campaign_targets ADD COLUMN variant INTEGER DEFAULT 0'); } catch (e) { /* já existe */ }
    await run("UPDATE campaigns SET status='paused' WHERE status='running'");
  })().catch((e) => console.error('[EXTRAS]', e.message));

  // ---------- CONTATOS ----------
  const upsert = (n, p) => run('INSERT INTO contacts(name,phone) VALUES(?,?) ON CONFLICT(phone) DO UPDATE SET name=excluded.name', [n || 'Cliente', p]);

  // Status de envio de cada contato, pelos últimos 8 dígitos do telefone:
  //   sent = já recebeu mensagem | nowa = número sem WhatsApp | failed = falhou por erro | pending = ainda não enviado
  const WITH_STATUS = `SELECT *, CASE WHEN last_sent IS NOT NULL THEN 'sent' WHEN nowa>0 THEN 'nowa' WHEN fails>0 THEN 'failed' ELSE 'pending' END AS send_status FROM (
    SELECT c.id, c.name, c.phone, c.created_at,
      (SELECT MAX(COALESCE(m.sent_at, m.created_at)) FROM messages_history m WHERE substr(m.phone_number,-8)=substr(c.phone,-8) AND m.status='sent' AND COALESCE(m.error_message,'')<>'auto-resposta') AS last_sent,
      (SELECT COUNT(*) FROM messages_history m WHERE substr(m.phone_number,-8)=substr(c.phone,-8) AND m.status='failed' AND m.error_message='Número sem WhatsApp') AS nowa,
      (SELECT COUNT(*) FROM messages_history m WHERE substr(m.phone_number,-8)=substr(c.phone,-8) AND m.status='failed' AND COALESCE(m.error_message,'')<>'Número sem WhatsApp') AS fails
    FROM contacts c)`;
  const SEND_FILTER = { sent: "send_status='sent'", unsent: "send_status IN ('pending','failed')", pending: "send_status='pending'", failed: "send_status='failed'", nowa: "send_status='nowa'" };

  api('get', '/api/contacts/summary', async () => {
    const rows = await all(`SELECT send_status s, COUNT(*) n FROM (${WITH_STATUS}) GROUP BY send_status`);
    const o = { sent: 0, pending: 0, failed: 0, nowa: 0 };
    rows.forEach((r) => { o[r.s] = r.n; });
    return { ...o, total: o.sent + o.pending + o.failed + o.nowa };
  });
  api('get', '/api/contacts', async (req) => {
    const filter = SEND_FILTER[req.query.send] ? ` AND ${SEND_FILTER[req.query.send]}` : '';
    if (req.query.all) return { data: await all(`SELECT * FROM (${WITH_STATUS}) WHERE 1=1${filter} ORDER BY id`) };
    const lim = Math.min(100, parseInt(req.query.limit) || 15), off = ((parseInt(req.query.page) || 1) - 1) * lim;
    const q = `%${req.query.search || ''}%`;
    const total = (await get(`SELECT COUNT(*) n FROM (${WITH_STATUS}) WHERE (name LIKE ? OR phone LIKE ?)${filter}`, [q, q])).n;
    return { total, data: await all(`SELECT * FROM (${WITH_STATUS}) WHERE (name LIKE ? OR phone LIKE ?)${filter} ORDER BY id DESC LIMIT ? OFFSET ?`, [q, q, lim, off]) };
  });
  api('post', '/api/contacts', async (req) => {
    const p = digits(req.body.phone);
    if (p.length < 8) throw bad('Número inválido');
    await upsert(String(req.body.name || '').trim(), p); return {};
  });
  api('post', '/api/contacts/bulk', async (req) => {
    const list = Array.isArray(req.body.contacts) ? req.body.contacts : [];
    let n = 0;
    for (const c of list) { const p = digits(c.numero); if (p.length >= 8) { await upsert(c.nome, p); n++; } }
    return { imported: n };
  });
  api('put', '/api/contacts/:id', async (req) => {
    const p = digits(req.body.phone);
    if (p.length < 8) throw bad('Número inválido');
    await run('UPDATE contacts SET name=?, phone=? WHERE id=?', [String(req.body.name || 'Cliente').trim(), p, req.params.id]); return {};
  });
  api('delete', '/api/contacts/:id', async (req) => { await run('DELETE FROM contacts WHERE id=?', [req.params.id]); return {}; });
  api('delete', '/api/contacts', async (req) => {
    if (!req.query.all) throw bad('Use ?all=1 para apagar toda a base');
    await run('DELETE FROM contacts'); return {};
  });

  // ---------- RELATÓRIOS (dados persistidos no banco) ----------
  api('get', '/api/reports', async (req) => {
    const n = Math.min(365, Math.max(1, parseInt(req.query.days) || 7));
    const byDay = await all(`SELECT date(COALESCE(sent_at,created_at),'localtime') day, SUM(status='sent') sent, SUM(status='failed') failed FROM messages_history WHERE created_at >= datetime('now', ?) GROUP BY day ORDER BY day`, [`-${n} days`]);
    const totals = await get(`SELECT COALESCE(SUM(status='sent'),0) sent,
      COALESCE(SUM(status='failed' AND error_message='Número sem WhatsApp'),0) noWhatsapp,
      COALESCE(SUM(status='failed' AND COALESCE(error_message,'')<>'Número sem WhatsApp'),0) errors,
      COALESCE(SUM(status='sent' AND date(sent_at,'localtime')=date('now','localtime')),0) today FROM messages_history`);
    return { byDay, totals };
  });

  // ---------- CAMPANHAS ----------
  api('get', '/api/campaigns', async () => ({ data: await all('SELECT * FROM campaigns ORDER BY id DESC') }));
  api('post', '/api/campaigns', async (req) => {
    const { name, message, messageB, scheduledAt, config } = req.body;
    if (!name || !message) throw bad('Informe nome e mensagem');
    // Por padrão pula quem já recebeu mensagem (ou não tem WhatsApp). Desligue em Configurações para reenviar.
    const skip = !(config && config.skipSent === false);
    const only = ` WHERE substr(phone,-8) NOT IN (SELECT phone8 FROM lead_status WHERE optout=1)${skip ? " AND send_status IN ('pending','failed')" : ''}`;
    const total = (await get(`SELECT COUNT(*) n FROM (${WITH_STATUS})${only}`)).n;
    if (!total) throw bad(skip ? 'Todos os contatos já receberam mensagem (ou não têm WhatsApp). Cadastre novos contatos.' : 'Cadastre contatos antes de criar a campanha');
    const r = await run('INSERT INTO campaigns(name,message,message_b,status,total,config,scheduled_at) VALUES(?,?,?,?,?,?,?)',
      [String(name).trim(), message, (messageB || '').trim() || null, scheduledAt ? 'scheduled' : 'draft', total, JSON.stringify(config || {}), utc(scheduledAt)]);
    await run(`INSERT INTO campaign_targets(campaign_id,name,phone) SELECT ?,name,phone FROM (${WITH_STATUS})${only} ORDER BY id`, [r.lastID]);
    // alterna A/B: 0,1,0,1... na ordem dos contatos
    await run('UPDATE campaign_targets SET variant=(id-(SELECT MIN(id) FROM campaign_targets WHERE campaign_id=?))%2 WHERE campaign_id=?', [r.lastID, r.lastID]);
    return { id: r.lastID };
  });
  api('put', '/api/campaigns/:id', async (req) => {
    const c = await get('SELECT status FROM campaigns WHERE id=?', [req.params.id]);
    if (!c || ['running', 'done'].includes(c.status)) throw bad('Esta campanha não pode ser editada');
    await run('UPDATE campaigns SET name=?, message=?, message_b=? WHERE id=?', [req.body.name, req.body.message, (req.body.messageB || '').trim() || null, req.params.id]); return {};
  });
  api('delete', '/api/campaigns/:id', async (req) => {
    const c = await get('SELECT status FROM campaigns WHERE id=?', [req.params.id]);
    if (c && c.status === 'running') throw bad('Pause a campanha antes de excluir');
    await run('DELETE FROM campaign_targets WHERE campaign_id=?', [req.params.id]);
    await run('DELETE FROM campaigns WHERE id=?', [req.params.id]); return {};
  });
  api('post', '/api/campaigns/:id/start', async (req) => {
    const c = await get('SELECT status FROM campaigns WHERE id=?', [req.params.id]);
    if (!c || !['draft', 'scheduled', 'paused'].includes(c.status)) throw bad('Campanha não pode ser iniciada');
    if (!(await liveReady())) throw bad('Sem internet ou WhatsApp desconectado agora. Tente de novo quando voltar.');
    runCampaign(Number(req.params.id)); return {};
  });
  api('post', '/api/campaigns/:id/pause', async (req) => {
    await run("UPDATE campaigns SET status='paused', resume=0 WHERE id=? AND status='running'", [req.params.id]); return {};
  });

  // ---------- 2ª MENSAGEM (resposta automática quando o contato responde) ----------
  // ---------- CONFIGURAÇÕES DA 2ª MENSAGEM E DO FOLLOW-UP (texto/áudio) ----------
  const AUDIO_DIR = opts.audioDir || path.join(__dirname, 'uploads', 'audio'); // cada conta tem a própria pasta de áudios
  fs.mkdirSync(AUDIO_DIR, { recursive: true });
  const SLOTS = {
    second: { file: path.join(AUDIO_DIR, 'segunda-mensagem.ogg'), name: 'auto_reply_audio_name', dur: 'auto_reply_audio_duration' },
    followup: { file: path.join(AUDIO_DIR, 'followup.ogg'), name: 'followup_audio_name', dur: 'followup_audio_duration' },
    f2: { file: path.join(AUDIO_DIR, 'followup2.ogg'), name: 'followup2_audio_name', dur: 'followup2_audio_duration' }
  };
  const AUDIO_FILE = SLOTS.second.file;
  const slotOf = (req) => SLOTS[req.query.slot] || SLOTS.second;
  const setting = async (k) => ((await get('SELECT value FROM settings WHERE key=?', [k])) || {}).value || '';
  const setSetting = (k, v) => run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [k, String(v)]);
  const audioInfo = async (slot) => {
    const name = await setting(slot.name);
    return { has: !!name && fs.existsSync(slot.file), name, duration: Number(await setting(slot.dur)) || 0 };
  };

  api('get', '/api/settings', async () => ({
    autoReply: await setting('auto_reply'),
    autoReplyType: (await setting('auto_reply_type')) || 'text',
    audio: await audioInfo(SLOTS.second),
    followup: await fuConf(1),
    followup2: await fuConf(2)
  }));
  api('put', '/api/settings', async (req) => {
    const b = req.body;
    if (typeof b.autoReply === 'string') await setSetting('auto_reply', b.autoReply.trim());
    if (['text', 'audio'].includes(b.autoReplyType)) await setSetting('auto_reply_type', b.autoReplyType);
    for (const base of ['followup', 'followup2']) {
      if (typeof b[base + 'Enabled'] === 'boolean') await setSetting(base + '_enabled', b[base + 'Enabled'] ? '1' : '0');
      if (b[base + 'Unit'] !== undefined) await setSetting(base + '_unit', b[base + 'Unit'] === 'h' ? 'h' : 'min');
      if (b[base + 'Value'] !== undefined) await setSetting(base + '_value', Math.max(1, parseInt(b[base + 'Value']) || 1));
      if (['text', 'audio'].includes(b[base + 'Type'])) await setSetting(base + '_type', b[base + 'Type']);
      if (typeof b[base + 'Text'] === 'string') await setSetting(base + '_text', b[base + 'Text'].trim());
    }
    return {};
  });

  // Converte qualquer áudio para OGG/Opus mono (formato da mensagem de voz do WhatsApp). Devolve a duração em segundos.
  function toOpus(input, output) {
    return new Promise((resolve, reject) => {
      let ff = null;
      try { ff = require('ffmpeg-static'); } catch (e) { /* não instalado */ }
      if (!ff) return reject(new Error('O conversor de áudio (ffmpeg) não está instalado. Rode no terminal: npm install'));
      const p = spawn(ff, ['-y', '-i', input, '-vn', '-map_metadata', '-1', '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '32k', '-application', 'voip', output]);
      let err = '';
      const timer = setTimeout(() => p.kill(), 90000);
      p.stderr.on('data', (d) => { err += d; });
      p.on('error', (e) => { clearTimeout(timer); reject(new Error('Falha ao iniciar o conversor: ' + e.message)); });
      p.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) return reject(new Error('Não consegui converter este áudio. Tente um arquivo mp3, m4a, wav ou ogg.'));
        const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(err);
        resolve(m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + parseFloat(m[3]) : 0);
      });
    });
  }

  const audioUpload = multer({ dest: path.join(os.tmpdir(), 'deandevboot-audio'), limits: { fileSize: 16 * 1024 * 1024 } });
  app.post('/api/audio', (req, res, next) => audioUpload.single('audio')(req, res, (e) => (e ? res.status(400).json({ success: false, error: 'Arquivo inválido ou maior que 16 MB.' }) : next())), async (req, res) => {
    if (!req.file) return res.status(400).json({ success: false, error: 'Nenhum áudio enviado.' });
    const slot = slotOf(req);
    const tmpOut = req.file.path + '.ogg';
    try {
      const duration = await toOpus(req.file.path, tmpOut);
      fs.copyFileSync(tmpOut, slot.file);
      await setSetting(slot.name, req.file.originalname || 'audio');
      await setSetting(slot.dur, duration);
      if (slot === SLOTS.second) await setSetting('auto_reply_type', 'audio');
      res.json({ success: true, name: req.file.originalname, duration });
    } catch (e) {
      res.status(400).json({ success: false, error: e.message });
    } finally {
      fs.unlink(req.file.path, () => {}); fs.unlink(tmpOut, () => {});
    }
  });
  app.get('/api/audio/file', (req, res) => {
    const slot = slotOf(req);
    if (!fs.existsSync(slot.file)) return res.status(404).end();
    res.type('audio/ogg').sendFile(slot.file);
  });
  api('delete', '/api/audio', async (req) => {
    const slot = slotOf(req);
    fs.rmSync(slot.file, { force: true });
    await setSetting(slot.name, '');
    await setSetting(slot.dur, 0);
    if (slot === SLOTS.second && (await setting('auto_reply_type')) === 'audio') await setSetting('auto_reply_type', 'text');
    return {};
  });

  // Usada pelo server.js: devolve o texto a enviar, ou null se não deve responder (e explica o motivo no console do painel).
  // Regra: responde 1 vez a cada mensagem nossa enviada (nos últimos 3 dias), assim cada nova campanha libera uma nova resposta.
  app.locals.autoReply = async (phone, fallbackName) => {
    const why = (t) => { console.log('[2ª MSG]', t); io.emit('log', { type: 'warning', text: '[2ª MSG] ' + t }); return null; };
    const r = await get("SELECT value FROM settings WHERE key='auto_reply'");
    const text = ((r && r.value) || '').trim();
    const type = (await setting('auto_reply_type')) || 'text';
    const k = String(phone || '').replace(/\D/g, '').slice(-8);
    if (await app.locals.isOptOut(phone)) return why('Ignorado: este contato pediu para não receber mais mensagens.');
    if (type === 'audio' && !fs.existsSync(AUDIO_FILE)) return why('Ignorado: a 2ª mensagem está como ÁUDIO, mas nenhum áudio foi enviado.');
    if (type !== 'audio' && !text) return why('Ignorado: a 2ª mensagem não está salva. Escreva na aba Mensagens e clique fora do campo.');
    if (k.length < 8) return why(`Ignorado: número inválido recebido (${phone}).`);
    const last = await get("SELECT MAX(sent_at) t FROM messages_history WHERE substr(phone_number,-8)=? AND status='sent' AND COALESCE(error_message,'')<>'auto-resposta' AND sent_at >= datetime('now','-3 days')", [k]);
    if (!last || !last.t) return why(`Ignorado: não achei envio nosso para o final ${k} nos últimos 3 dias (número recebido: ${phone}).`);
    const auto = await get('SELECT MAX(replied_at) t FROM auto_replies WHERE phone8=?', [k]);
    if (auto && auto.t && auto.t >= last.t) return why(`Ignorado: a 2ª mensagem já foi enviada para o final ${k} depois do último envio nosso.`);
    await run('INSERT INTO auto_replies(phone8) VALUES(?)', [k]);
    if (type === 'audio') return { type: 'audio', path: AUDIO_FILE, name: await setting('auto_reply_audio_name'), duration: Number(await setting('auto_reply_audio_duration')) || 0 };
    const c = await get('SELECT name FROM contacts WHERE substr(phone,-8)=?', [k]);
    return { type: 'text', text: text.replace(/{nome}/g, (c && c.name) || fallbackName || '') };
  };

  // Se o envio da 2ª mensagem falhar, libera uma nova tentativa na próxima resposta do contato
  app.locals.autoReplyUndo = async (phone) => {
    const k = String(phone || '').replace(/\D/g, '').slice(-8);
    await run('DELETE FROM auto_replies WHERE id=(SELECT MAX(id) FROM auto_replies WHERE phone8=?)', [k]);
  };

  const dns = require('dns').promises;
  const running = new Set();
  const attempts = new Map();
  const timeout = (ms, m) => new Promise((_, no) => setTimeout(() => no(new Error(m)), ms));
  const status = async (id) => (await get('SELECT status FROM campaigns WHERE id=?', [id]) || {}).status;
  const log = (type, text) => io.emit('log', { type, text });
  const hm = (m) => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
  const toMin = (t, h, def) => {
    if (typeof t === 'string' && /^\d{1,2}:\d{2}$/.test(t)) { const [a, b] = t.split(':'); return +a * 60 + +b; }
    return (Number.isFinite(h) ? h : def) * 60;
  };

  // Conexão REAL: internet (DNS do WhatsApp) + estado do WhatsApp, sem usar cache
  async function liveReady() {
    try {
      await Promise.race([dns.lookup('web.whatsapp.com'), timeout(5000, 'dns')]);
      return (await Promise.race([getClient().getState(), timeout(8000, 'estado')])) === 'CONNECTED';
    } catch (e) { return false; }
  }
  async function wait(id, ms) { // espera em partes para a pausa responder rápido
    const end = Date.now() + ms;
    while (Date.now() < end) { await sleep(Math.min(5000, end - Date.now())); if ((await status(id)) !== 'running') return; }
  }

  async function runCampaign(id) {
    if (running.has(id)) return;
    running.add(id);
    let note = '';
    const say = (key, type, text) => { if (note !== key) { note = key; log(type, text); } }; // não repete o mesmo aviso
    try {
      const c = await get('SELECT * FROM campaigns WHERE id=?', [id]);
      const cfg = JSON.parse(c.config || '{}');
      const skipSent = cfg.skipSent !== false;
      await app.locals.saveDispatchCfg(cfg);
      const interval = cfg.msgIntervalSec || 60, size = cfg.batchSize || 20, pause = cfg.batchPauseMin || 10;
      const from = toMin(cfg.startTime, cfg.startHour, 8), to = toMin(cfg.endTime, cfg.endHour, 18);
      await run("UPDATE campaigns SET status='running', resume=1, started_at=COALESCE(started_at,CURRENT_TIMESTAMP) WHERE id=?", [id]);
      log('info', `[CAMPANHA] "${c.name}" em execução.`); io.emit('db_update');
      let inBatch = 0;
      while ((await status(id)) === 'running') {
        const t = await get("SELECT * FROM campaign_targets WHERE campaign_id=? AND status='pending' ORDER BY id LIMIT 1", [id]);
        if (!t) { await run("UPDATE campaigns SET status='done', resume=0, finished_at=CURRENT_TIMESTAMP WHERE id=?", [id]); log('success', `[CAMPANHA] "${c.name}" concluída.`); break; }

        if (await app.locals.isOptOut(t.phone)) { // quem pediu para parar não recebe mais
          await run("UPDATE campaign_targets SET status='skipped' WHERE id=?", [t.id]);
          await run('UPDATE campaigns SET total=total-1 WHERE id=?', [id]);
          log('info', `[CAMPANHA] Pulado ${t.name}: pediu para não receber mensagens.`); io.emit('db_update');
          continue;
        }
        if (skipSent) { // evita repetir se o contato já recebeu (outra campanha, disparo rápido ou reinício)
          const dup = await get("SELECT 1 x FROM messages_history WHERE substr(phone_number,-8)=? AND status='sent' AND COALESCE(error_message,'')<>'auto-resposta' LIMIT 1", [String(t.phone).replace(/\D/g, '').slice(-8)]);
          if (dup) {
            await run("UPDATE campaign_targets SET status='skipped' WHERE id=?", [t.id]);
            await run('UPDATE campaigns SET total=total-1 WHERE id=?', [id]);
            log('info', `[CAMPANHA] Pulado ${t.name}: já recebeu mensagem antes.`); io.emit('db_update');
            continue;
          }
        }
        if (cfg.useBusinessHours) {
          const now = new Date(), m = now.getHours() * 60 + now.getMinutes();
          if (m < from || m >= to) { say('hours', 'warning', `[CAMPANHA] Fora do horário (${hm(from)} às ${hm(to)}). Retoma sozinha no próximo horário.`); await wait(id, 60000); continue; }
        }
        if (!(await liveReady())) { say('offline', 'warning', '[CAMPANHA] Sem internet ou WhatsApp desconectado. Aguardando voltar, nenhum contato será perdido.'); await wait(id, 30000); continue; }
        if (note) { log('success', '[CAMPANHA] Conexão e horário OK, retomando os envios.'); note = ''; }

        let num = String(t.phone).replace(/\D/g, ''); if (!num.startsWith('55')) num = '55' + num;
        const cur = await get('SELECT sent FROM campaigns WHERE id=?', [id]);
        const base = c.message_b && cur.sent % 2 === 1 ? c.message_b : c.message;
        let trackId = null;
        let st = 'sent', err = null, msg = base.replace(/{nome}/g, t.name);
        try {
          const n = await getClient().getNumberId(num);
          if (!n || !n._serialized) { st = 'failed'; err = 'Número sem WhatsApp'; }
          else { const sentMsg = await getClient().sendMessage(n._serialized, msg); inBatch++; trackId = sentMsg && sentMsg.id && sentMsg.id._serialized; }
        } catch (e) {
          if (!(await liveReady())) { say('offline', 'warning', '[CAMPANHA] Conexão caiu durante o envio. Vou tentar este contato de novo quando voltar.'); await wait(id, 30000); continue; }
          const tries = (attempts.get(t.id) || 0) + 1; attempts.set(t.id, tries);
          if (tries < 3) { log('warning', `[CAMPANHA] Falha para ${num} (tentativa ${tries}/3): ${e.message}`); await wait(id, 60000); continue; }
          st = 'failed'; err = e.message;
        }
        attempts.delete(t.id);
        if (st === 'sent') await app.locals.trackFollowup({ messageId: trackId, phone: num, name: t.name, cfg });
        await run('UPDATE campaign_targets SET status=? WHERE id=?', [st, t.id]);
        await run(`UPDATE campaigns SET ${st === 'sent' ? 'sent=sent+1' : 'failed=failed+1'} WHERE id=?`, [id]);
        await run('INSERT INTO messages_history(contact_name,phone_number,message,status,error_message,sent_at,campaign_id) VALUES(?,?,?,?,?,?,?)',
          [t.name, num, msg, st, err, st === 'sent' ? utc(new Date().toISOString()) : null, id]);
        io.emit('db_update');
        log(st === 'sent' ? 'success' : 'error', st === 'sent' ? `[CAMPANHA] Enviado para ${t.name} (${num})` : `[CAMPANHA] ${err}: ${num}`);

        if (inBatch >= size) { inBatch = 0; log('warning', `[PAUSA ANTI-BAN] Descanso de ${pause} min...`); await wait(id, pause * 60000); continue; }
        await wait(id, Math.max(5000, interval * 1000 + Math.floor(Math.random() * 6000) - 3000));
      }
    } catch (e) { console.error('[CAMPANHA]', e.message); log('error', `[CAMPANHA] ${e.message}`); }
    finally { running.delete(id); io.emit('db_update'); }
  }

  // Agendador: inicia campanhas agendadas e retoma sozinha as que estavam rodando antes de o servidor reiniciar
  setInterval(async () => {
    try {
      const due = await all("SELECT id FROM campaigns WHERE (status='scheduled' AND scheduled_at<=datetime('now')) OR (status='paused' AND resume=1)");
      for (const c of due) if (!running.has(c.id) && (await liveReady())) runCampaign(c.id);
    } catch (e) { console.error('[AGENDADOR]', e.message); }
  }, 30000);

  // ---------- FOLLOW-UP em 2 etapas ----------
  // Etapa 1: o contato LEU a saudação e não respondeu.  Etapa 2: o contato não respondeu à 2ª mensagem.
  // Cada etapa tem: tempo (1 a 30 minutos OU 1 a 5 horas), tipo (texto ou áudio) e conteúdo.
  const STAGES = { 1: { base: 'followup', slot: 'followup', label: 'Follow-up 1' }, 2: { base: 'followup2', slot: 'f2', label: 'Follow-up 2' } };
  async function fuConf(st) {
    const { base, slot } = STAGES[st];
    let unit = (await setting(base + '_unit')) === 'h' ? 'h' : 'min';
    let value = parseInt(await setting(base + '_value'));
    if (!value) {
      const legacy = parseInt(await setting('followup_minutes'));
      value = st === 1 ? (legacy || 25) : 20;
      if (st === 1 && value > 30) { unit = 'h'; value = Math.round(value / 60); }
    }
    value = unit === 'h' ? Math.min(5, Math.max(1, value)) : Math.min(30, Math.max(1, value));
    return {
      enabled: (await setting(base + '_enabled')) === '1', value, unit, minutes: unit === 'h' ? value * 60 : value,
      type: (await setting(base + '_type')) || (st === 1 ? 'audio' : 'text'),
      text: await setting(base + '_text'), audio: await audioInfo(SLOTS[slot])
    };
  }
  const digitsOf = (v) => String(v || '').replace(/\D/g, '');

  // Guarda a última configuração de horário usada nos envios (o follow-up 2 usa esse horário)
  app.locals.saveDispatchCfg = (cfg) => setSetting('last_dispatch_cfg', JSON.stringify({ useBusinessHours: !!(cfg && cfg.useBusinessHours), startTime: cfg && cfg.startTime, endTime: cfg && cfg.endTime, startHour: cfg && cfg.startHour, endHour: cfg && cfg.endHour }));

  // Etapa 1: guarda cada saudação enviada para acompanhar a leitura
  app.locals.trackFollowup = async ({ messageId, phone, name, cfg }) => {
    try {
      if (!messageId || !(await fuConf(1)).enabled) return;
      const d = digitsOf(phone);
      await run('INSERT INTO followups(message_id,phone,phone8,name,cfg,stage) VALUES(?,?,?,?,?,1)', [messageId, d, d.slice(-8), name || 'Cliente', JSON.stringify(cfg || {})]);
    } catch (e) { console.error('[FOLLOWUP]', e.message); }
  };
  // Etapa 2: chamado depois que a 2ª mensagem foi enviada
  app.locals.trackStage2 = async ({ phone, name }) => {
    try {
      if (!(await fuConf(2)).enabled) return;
      const d = digitsOf(phone);
      await run('INSERT INTO followups(message_id,phone,phone8,name,cfg,stage) VALUES(NULL,?,?,?,?,2)', [d, d.slice(-8), name || 'Cliente', (await setting('last_dispatch_cfg')) || '{}']);
    } catch (e) { console.error('[FOLLOWUP]', e.message); }
  };
  // WhatsApp avisou que a mensagem foi entregue (2) ou lida (3+)
  app.locals.onAck = async (messageId, ack) => {
    if (!messageId || ack < 3) return;
    try {
      const r = await run('UPDATE followups SET read_at=COALESCE(read_at, CURRENT_TIMESTAMP) WHERE message_id=? AND replied_at IS NULL AND read_at IS NULL', [messageId]);
      if (r.changes) io.emit('followup_update');
    } catch (e) { /* ignora */ }
  };
  // O contato respondeu: cancela os follow-ups pendentes dele
  app.locals.onReply = async (phone) => {
    const k = digitsOf(phone).slice(-8);
    if (k.length < 8) return;
    try {
      const r = await run('UPDATE followups SET replied_at=COALESCE(replied_at, CURRENT_TIMESTAMP) WHERE phone8=? AND replied_at IS NULL AND followup_at IS NULL', [k]);
      if (r.changes) io.emit('followup_update');
    } catch (e) { /* ignora */ }
  };

  api('get', '/api/followups/summary', async () => {
    const one = await get(`SELECT COALESCE(SUM(read_at IS NULL AND replied_at IS NULL AND followup_at IS NULL),0) AS waiting,
      COALESCE(SUM(read_at IS NOT NULL AND replied_at IS NULL AND followup_at IS NULL),0) AS read_pending,
      COALESCE(SUM(replied_at IS NOT NULL AND followup_at IS NULL),0) AS replied,
      COALESCE(SUM(followup_status='sent'),0) AS sent FROM followups WHERE stage=1 AND sent_at >= datetime('now','-2 days')`);
    const two = await get(`SELECT COALESCE(SUM(replied_at IS NULL AND followup_at IS NULL),0) AS waiting,
      COALESCE(SUM(replied_at IS NOT NULL AND followup_at IS NULL),0) AS replied,
      COALESCE(SUM(followup_status='sent'),0) AS sent FROM followups WHERE stage=2 AND sent_at >= datetime('now','-2 days')`);
    return { s1: one, s2: two };
  });

  async function sendFollowup(f, c, st) {
    const { MessageMedia } = require('whatsapp-web.js');
    const slot = SLOTS[STAGES[st].slot];
    const audioName = await setting(slot.name);
    const dur = Number(await setting(slot.dur)) || 0;
    // marca antes de enviar para nunca mandar duas vezes se algo travar
    await run("UPDATE followups SET followup_at=CURRENT_TIMESTAMP, followup_status='sending' WHERE id=?", [f.id]);
    try {
      const num = f.phone.startsWith('55') ? f.phone : '55' + f.phone;
      const n = await getClient().getNumberId(num);
      if (!n || !n._serialized) throw new Error('Número sem WhatsApp');
      const isAudio = c.type === 'audio';
      let chat = null;
      try { chat = await getClient().getChatById(n._serialized); await (isAudio ? chat.sendStateRecording() : chat.sendStateTyping()); } catch (e) { /* opcional */ }
      await sleep(isAudio ? Math.min(8000, Math.max(3000, (dur || 4) * 1000)) : 2000 + Math.floor(Math.random() * 3000));
      let shown;
      if (isAudio) {
        const media = new MessageMedia('audio/ogg; codecs=opus', fs.readFileSync(slot.file).toString('base64'), 'audio.ogg');
        await getClient().sendMessage(n._serialized, media, { sendAudioAsVoice: true });
        shown = `[Áudio] ${audioName || 'mensagem de voz'}`;
      } else {
        shown = c.text.replace(/{nome}/g, f.name);
        await getClient().sendMessage(n._serialized, shown);
      }
      try { if (chat) await chat.clearState(); } catch (e) { /* opcional */ }
      await run("UPDATE followups SET followup_status='sent' WHERE id=?", [f.id]);
      await run("INSERT INTO messages_history(contact_name,phone_number,message,status,error_message,sent_at) VALUES(?,?,?,'sent','auto-resposta',?)",
        [f.name, num, `[${STAGES[st].label}] ${shown}`, utc(new Date().toISOString())]);
      log('success', `[${STAGES[st].label.toUpperCase()}] ${isAudio ? 'Áudio' : 'Texto'} enviado para ${f.name} (${num}).`);
    } catch (e) {
      if (!(await liveReady())) { await run('UPDATE followups SET followup_at=NULL, followup_status=NULL WHERE id=?', [f.id]); }
      else { await run("UPDATE followups SET followup_status='failed' WHERE id=?", [f.id]); log('error', `[${STAGES[st].label.toUpperCase()}] Falha ao enviar para ${f.name}: ${e.message}`); }
    }
    io.emit('db_update'); io.emit('followup_update');
  }

  // Envia no máximo 1 follow-up por vez, com pausa de 1 a 3 minutos entre eles (evita rajadas)
  let lastFollowAt = 0, followGap = 0;
  async function processFollowups(opts = {}) {
    if (!opts.ignoreGap && Date.now() - lastFollowAt < followGap) return;
    for (const st of [1, 2]) {
      const c = await fuConf(st);
      if (!c.enabled) continue;
      const hasContent = c.type === 'audio' ? fs.existsSync(SLOTS[STAGES[st].slot].file) : !!c.text.trim();
      if (!hasContent) continue; // sem texto/áudio configurado: nada a enviar
      const due = st === 1 ? "read_at IS NOT NULL AND read_at <= datetime('now', ?)" : "sent_at <= datetime('now', ?)";
      const rows = await all(`SELECT * FROM followups WHERE stage=? AND replied_at IS NULL AND followup_at IS NULL AND ${due} AND sent_at >= datetime('now','-2 days') ORDER BY ${st === 1 ? 'read_at' : 'sent_at'} LIMIT 10`, [st, `-${c.minutes} minutes`]);
      for (const f of rows) {
        let fcfg = {}; try { fcfg = JSON.parse(f.cfg || '{}'); } catch (e) { /* usa padrão */ }
        if (fcfg.useBusinessHours) {
          const now = new Date(), m = now.getHours() * 60 + now.getMinutes();
          if (m < toMin(fcfg.startTime, fcfg.startHour, 8) || m >= toMin(fcfg.endTime, fcfg.endHour, 18)) continue; // fora do horário: espera
        }
        if (!(await liveReady())) return;
        await sendFollowup(f, c, st);
        lastFollowAt = Date.now(); followGap = 60000 + Math.floor(Math.random() * 120000);
        return;
      }
    }
  }
  app.locals.runFollowups = processFollowups;

  // Plano B: se o aviso de leitura não chegar, consulta o estado das mensagens pendentes (etapa 1)
  async function pollAcks() {
    if (!(await fuConf(1)).enabled || !(await liveReady())) return;
    const rows = await all("SELECT message_id FROM followups WHERE stage=1 AND message_id IS NOT NULL AND read_at IS NULL AND replied_at IS NULL AND followup_at IS NULL AND sent_at >= datetime('now','-2 days') ORDER BY id DESC LIMIT 20");
    for (const r of rows) {
      try {
        const m = await Promise.race([getClient().getMessageById(r.message_id), timeout(8000, 'tempo')]);
        if (m && m.ack >= 3) await app.locals.onAck(r.message_id, m.ack);
      } catch (e) { /* mensagem antiga demais ou indisponível */ }
    }
  }
  setInterval(() => processFollowups().catch((e) => console.error('[FOLLOWUP]', e.message)), 30000);
  setInterval(() => pollAcks().catch((e) => console.error('[FOLLOWUP]', e.message)), 120000);

  // ---------- CRM: pessoas interessadas / não interessadas ----------
  // Classificação por palavras da resposta (regras simples, NÃO é inteligência artificial). Dá para corrigir à mão no painel.
  const clean = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
  const RE_OPTOUT = /(^|\W)(pare|parar|sair|remover|remova|descadastr\w*|spam|denunci\w*|bloque\w*)(\W|$)|nao (me )?(envie|mande|chame|ligue|escreva)|nao quero (mais )?receber|para de (me )?(enviar|mandar)/;
  const RE_NEG = /nao tenho interesse|sem interesse|nao me interessa|nao quero|nao preciso|nao obrigad|nao, obrigad|ja tenho|agora nao|nao e (o )?momento|numero errado|engano|nao e comigo|^\s*(nao|n)\s*[.!]*\s*$/;
  const RE_POS = /tenho interesse|tenho sim|me interessa|interessad[oa]|quero (saber|conhecer|ver|contratar|fechar|um|uma|sim)|quanto (custa|e|fica|sai)|qual (e )?(o )?(valor|preco|investimento)|valores?|precos?|orcamento|pode (me )?(mandar|enviar|explicar|ligar|chamar|falar)|como funciona|gostaria|claro|com certeza|manda (ai|sim|ae)|me (conta|fala|manda|envia|explica)|fechado|pode ser|^\s*(sim|s|ok|topo|bora|vamos)\s*[.!]*\s*$/;
  function classifyReply(text) {
    const t = clean(text);
    if (!t) return { sentiment: 'neutral', optout: false };
    if (RE_OPTOUT.test(t)) return { sentiment: 'not_interested', optout: true };
    if (RE_NEG.test(t)) return { sentiment: 'not_interested', optout: false };
    if (RE_POS.test(t)) return { sentiment: 'interested', optout: false };
    return { sentiment: 'neutral', optout: false };
  }
  app.locals.classifyReply = classifyReply;

  // Chamado a cada mensagem recebida de alguém que a gente contatou
  app.locals.onIncoming = async ({ phone, name, text }) => {
    try {
      const k = digitsOf(phone).slice(-8);
      if (k.length < 8) return;
      const row = await get('SELECT * FROM lead_status WHERE phone8=?', [k]);
      const contacted = await get("SELECT 1 x FROM messages_history WHERE substr(phone_number,-8)=? AND status='sent' AND COALESCE(error_message,'')<>'auto-resposta' LIMIT 1", [k]);
      if (!row && !contacted) return; // conversa que não veio de um envio nosso
      const { sentiment, optout } = classifyReply(text);
      const auto = sentiment !== 'neutral' ? sentiment : ((row && row.auto_status) || 'replied');
      const c = await get('SELECT name FROM contacts WHERE substr(phone,-8)=?', [k]);
      await run(`INSERT INTO lead_status(phone8,phone,name,auto_status,optout,last_text,last_at,replies) VALUES(?,?,?,?,?,?,CURRENT_TIMESTAMP,1)
        ON CONFLICT(phone8) DO UPDATE SET auto_status=excluded.auto_status, last_text=excluded.last_text, last_at=CURRENT_TIMESTAMP, replies=replies+1, optout=MAX(optout, excluded.optout)`,
        [k, digitsOf(phone), (c && c.name) || name || 'Cliente', auto, optout ? 1 : 0, String(text || '').slice(0, 300)]);
      if (optout) log('warning', `[CRM] ${((c && c.name) || name || phone)} pediu para não receber mais mensagens. Não será contatado de novo.`);
      io.emit('crm_update');
    } catch (e) { console.error('[CRM]', e.message); }
  };
  app.locals.isOptOut = async (phone) => {
    const k = digitsOf(phone).slice(-8);
    return k.length >= 8 && !!(await get('SELECT 1 x FROM lead_status WHERE phone8=? AND optout=1', [k]));
  };

  const EFFECTIVE = "COALESCE(NULLIF(manual_status,''), auto_status)";
  api('get', '/api/crm/summary', async () => {
    const contacted = (await get("SELECT COUNT(DISTINCT substr(phone_number,-8)) n FROM messages_history WHERE status='sent' AND COALESCE(error_message,'')<>'auto-resposta'")).n;
    const rows = await all(`SELECT ${EFFECTIVE} s, COUNT(*) n FROM lead_status GROUP BY s`);
    const o = { interested: 0, not_interested: 0, replied: 0 };
    rows.forEach((r) => { if (o[r.s] !== undefined) o[r.s] = r.n; });
    const responded = o.interested + o.not_interested + o.replied;
    const optout = (await get('SELECT COUNT(*) n FROM lead_status WHERE optout=1')).n;
    return { contacted, ...o, responded, waiting: Math.max(0, contacted - responded), optout, rate: contacted ? Math.round((responded / contacted) * 1000) / 10 : 0 };
  });
  api('get', '/api/crm/leads', async (req) => {
    const st = ['interested', 'not_interested', 'replied'].includes(req.query.status) ? req.query.status : null;
    const q = `%${req.query.search || ''}%`;
    const where = `(name LIKE ? OR phone LIKE ?)${st ? ` AND ${EFFECTIVE}='${st}'` : ''}`;
    const data = await all(`SELECT phone8, phone, name, ${EFFECTIVE} AS status, (manual_status IS NOT NULL AND manual_status<>'') AS manual, optout, last_text, last_at, replies FROM lead_status WHERE ${where} ORDER BY last_at DESC LIMIT 200`, [q, q]);
    return { data };
  });
  api('post', '/api/crm/leads/:phone8/status', async (req) => {
    const k = String(req.params.phone8).replace(/\D/g, '');
    const status = ['interested', 'not_interested', 'replied', ''].includes(req.body.status) ? req.body.status : null;
    if (k.length !== 8 || status === null) throw bad('Dados inválidos');
    const c = await get('SELECT name, phone FROM contacts WHERE substr(phone,-8)=?', [k]);
    await run(`INSERT INTO lead_status(phone8,phone,name,manual_status,last_at) VALUES(?,?,?,?,CURRENT_TIMESTAMP)
      ON CONFLICT(phone8) DO UPDATE SET manual_status=excluded.manual_status`, [k, (c && c.phone) || '', (c && c.name) || 'Cliente', status]);
    io.emit('crm_update'); return {};
  });
  api('post', '/api/crm/leads/:phone8/optout', async (req) => {
    const k = String(req.params.phone8).replace(/\D/g, '');
    if (k.length !== 8) throw bad('Dados inválidos');
    await run('UPDATE lead_status SET optout=? WHERE phone8=?', [req.body.optout ? 1 : 0, k]);
    io.emit('crm_update'); return {};
  });
};
