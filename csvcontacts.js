// Leitura flexível de planilhas CSV de contatos.
// - Descobre sozinho as colunas de nome e telefone (ex.: "Nome do Salão", "Telefone / WhatsApp")
// - Aceita separador vírgula ou ponto e vírgula, e arquivos do Excel (com BOM)
// - Mantém só CELULARES (telefone fixo não tem WhatsApp) e remove duplicados
const fs = require('fs');
const csv = require('csv-parser');

const norm = (h) => String(h).replace(/^\uFEFF/, '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();

// Devolve { tipo, numero }: tipo = 'celular' | 'fixo' | 'vazio' | 'invalido'
function classifyPhone(raw) {
  const parts = String(raw || '').split(/[\/;|]|\s+ou\s+|\s+e\s+/i);
  let sawFixo = false, sawDigits = false;
  for (const part of parts) {
    let d = part.replace(/\D/g, '');
    if (!d) continue;
    sawDigits = true;
    if (d.startsWith('55') && d.length >= 12) d = d.slice(2);
    if (d.length === 11 && d[2] === '9') return { tipo: 'celular', numero: '55' + d };
    if (d.length === 10 && '6789'.includes(d[2])) return { tipo: 'celular', numero: '55' + d };
    if (d.length === 10 && '2345'.includes(d[2])) sawFixo = true;
  }
  if (!sawDigits) return { tipo: 'vazio' };
  return { tipo: sawFixo ? 'fixo' : 'invalido' };
}

function parseContactsFromCsv(filePath) {
  return new Promise((resolve, reject) => {
    let sep = ',';
    try {
      const first = fs.readFileSync(filePath, 'utf8').split(/\r?\n/)[0] || '';
      if ((first.match(/;/g) || []).length > (first.match(/,/g) || []).length) sep = ';';
    } catch (e) { return reject(e); }

    let headers = [];
    const rows = [];
    fs.createReadStream(filePath)
      .pipe(csv({ separator: sep, mapHeaders: ({ header }) => norm(header) }))
      .on('headers', (h) => { headers = h; })
      .on('data', (row) => rows.push(row))
      .on('error', reject)
      .on('end', () => {
        const phoneCol = headers.find((h) => /telefone|whatsapp|celular|phone|fone|numero/.test(h));
        const nameCol = headers.find((h) => /^(nome|name)\b|nome|name|cliente|contato|empresa|salao/.test(h));
        if (!phoneCol) return reject(new Error('Não achei a coluna de telefone. Colunas encontradas: ' + headers.join(', ')));

        const skipped = { fixo: 0, vazio: 0, invalido: 0, duplicado: 0 };
        const seen = new Set();
        const contacts = [];
        for (const row of rows) {
          const r = classifyPhone(row[phoneCol]);
          if (r.tipo !== 'celular') { skipped[r.tipo]++; continue; }
          if (seen.has(r.numero)) { skipped.duplicado++; continue; }
          seen.add(r.numero);
          contacts.push({ nome: String((nameCol && row[nameCol]) || 'Cliente').trim() || 'Cliente', numero: r.numero });
        }
        resolve({ contacts, skipped, total: rows.length, colunas: { nome: nameCol || null, telefone: phoneCol } });
      });
  });
}

module.exports = { parseContactsFromCsv, classifyPhone };
