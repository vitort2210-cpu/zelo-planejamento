// Robô dos avisos do HUB da Zelo. Roda no GitHub Actions a cada 15 min, seg–sex, 8h–20h.
//
// O HUB não manda e-mail: ele anota cada aviso na coleção `avisos` (só criar; o site não lê).
// Aqui, por destinatário, o robô espera a pessoa parar de mexer e manda UM e-mail com tudo:
//   • manda quando há 30 min sem aviso novo para ela, ou quando a sessão passa de 2 h;
//   • aviso "urgente" (o "Avisar já" do Liberar) sai na próxima passada, sem esperar;
//   • fora do horário (noite e fim de semana) segura; às 8h do dia útil sai um resumo só.
// Depois de enviar, marca cada aviso como entregue (nunca manda duas vezes). E-mail que não
// é de ninguém em config/papeis é ignorado (e marcado), para a fila não virar porta de spam.
//
// Segredos: FIREBASE_SERVICE_ACCOUNT (conta "avisos-hub", Usuário do Cloud Datastore),
// GMAIL_USER e GMAIL_APP_PASSWORD. Opções:
//   AVISOS_SIMULAR=1   monta e mostra tudo, sem mandar e sem marcar.
//   AVISOS_TESTE=1     manda um e-mail de teste para quem é editor em config/papeis.
//   AVISOS_AGORA=ISO   finge outro momento (para testar as esperas).
//   AVISOS_ARQUIVO=x   lê a fila e os papéis de um JSON local em vez do banco (teste).
import crypto from 'node:crypto';
import fs from 'node:fs';
import { enviarEmail, emailHTML, emailTexto, credenciais } from './gmail.mjs';

const SILENCIO_MIN = 30, TETO_MIN = 120, ABRE = 8, FECHA = 20;
const SIMULAR = process.env.AVISOS_SIMULAR === '1', TESTE = process.env.AVISOS_TESTE === '1';
const AGORA = process.env.AVISOS_AGORA ? new Date(process.env.AVISOS_AGORA) : new Date();

const sum = (t) => {
  console.log(t);
  if (process.env.GITHUB_STEP_SUMMARY) { try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, t + '\n'); } catch {} }
};
const falha = (msg) => { sum('❌ ' + msg); process.exit(1); };

// ── Horário de Brasília ──────────────────────────────────────────────────────────────
function relogioBR(d) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', weekday: 'short',
    hour: 'numeric', hourCycle: 'h23' }).formatToParts(d).map((x) => [x.type, x.value]));
  return { dia: p.weekday, hora: +p.hour };
}
const noHorario = (d) => { const r = relogioBR(d); return !['Sat', 'Sun'].includes(r.dia) && r.hora >= ABRE && r.hora < FECHA; };

// ── Firestore pela API REST ───────────────────────────────────────────────────────────
let sa = null, BASE = '', TOKEN = '';
const b64u = (x) => Buffer.from(x).toString('base64url');
async function entrar() {
  try { sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || ''); } catch { falha('FIREBASE_SERVICE_ACCOUNT ausente ou não é JSON.'); }
  if (!sa || !sa.client_email || !sa.private_key) falha('FIREBASE_SERVICE_ACCOUNT sem client_email/private_key.');
  BASE = `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents`;
  const agora = Math.floor(Date.now() / 1000);
  const cab = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const corpo = b64u(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token', iat: agora, exp: agora + 3600 }));
  const ass = crypto.sign('RSA-SHA256', Buffer.from(cab + '.' + corpo), sa.private_key).toString('base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${cab}.${corpo}.${ass}` }) });
  if (!r.ok) falha('A conta de serviço foi recusada pelo Google (chave revogada?): HTTP ' + r.status);
  TOKEN = (await r.json()).access_token;
}
const val = (v) => {
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(val);
  if ('mapValue' in v) return Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, x]) => [k, val(x)]));
  return null;
};
const campos = (d) => Object.fromEntries(Object.entries(d.fields || {}).map(([k, x]) => [k, val(x)]));
async function lerPapeis() {
  const r = await fetch(BASE + '/config/papeis', { headers: { Authorization: 'Bearer ' + TOKEN } });
  if (!r.ok) falha('Não li config/papeis: HTTP ' + r.status);
  return campos(await r.json()).emails || {};
}
async function lerFila() {
  const r = await fetch(BASE + ':runQuery', { method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ structuredQuery: { from: [{ collectionId: 'avisos' }],
      where: { fieldFilter: { field: { fieldPath: 'entregue' }, op: 'EQUAL', value: { booleanValue: false } } }, limit: 1000 } }) });
  if (!r.ok) falha('Não li a fila de avisos: HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200));
  return (await r.json()).filter((x) => x.document).map((x) => ({ nome: x.document.name, ...campos(x.document) }));
}
async function marcarEntregue(nome, motivo) {
  if (process.env.AVISOS_ARQUIVO) { console.log(`(teste) marcaria ${nome.split('/').pop()} como ${motivo}`); return; }
  const url = `https://firestore.googleapis.com/v1/${nome}?updateMask.fieldPaths=entregue&updateMask.fieldPaths=entregueEm`
    + '&updateMask.fieldPaths=entregueComo&currentDocument.exists=true';
  const r = await fetch(url, { method: 'PATCH', headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: { entregue: { booleanValue: true }, entregueEm: { timestampValue: new Date().toISOString() },
      entregueComo: { stringValue: motivo } } }) });
  if (!r.ok) throw new Error(`não marquei ${nome.split('/').pop()}: HTTP ${r.status}`);
}

// ── Montar o resumo de uma pessoa ─────────────────────────────────────────────────────
// Seções pelo título do aviso ("A Gabi mexeu no HUB", "Liberado para você"…), na ordem em
// que apareceram; dentro, uma linha por conteúdo (chave), juntando o que foi feito nele.
function montarResumo(avisos) {
  const secoes = new Map();
  for (const a of avisos.sort((x, y) => String(x.criadoEm).localeCompare(String(y.criadoEm)))) {
    const t = String(a.titulo || 'Novidades no HUB');
    if (!secoes.has(t)) secoes.set(t, { titulo: t, ciclos: new Set(), itens: new Map() });
    const s = secoes.get(t); if (a.ciclo) s.ciclos.add(String(a.ciclo));
    for (const it of Array.isArray(a.itens) ? a.itens : []) {
      const rot = String((it && it.rotulo) || '').trim(); if (!rot) continue;
      const k = String((it && it.chave) || rot);
      if (!s.itens.has(k)) s.itens.set(k, { rotulo: rot, oque: [] });
      const reg = s.itens.get(k);
      for (const o of Array.isArray(it.oque) ? it.oque : []) { const x = String(o || '').trim(); if (x && !reg.oque.includes(x)) reg.oque.push(x); }
    }
  }
  const lista = [...secoes.values()].filter((s) => s.itens.size).map((s) => ({
    titulo: s.titulo, ciclo: s.ciclos.size === 1 ? [...s.ciclos][0] : '',
    resumo: `${s.itens.size} conteúdo${s.itens.size > 1 ? 's' : ''}.`,
    linhas: [...s.itens.values()].map((r) => '• ' + r.rotulo + (r.oque.length ? ' — ' + r.oque.join('; ') : '')),
  }));
  const n = lista.reduce((t, s) => t + s.linhas.length, 0);
  const titulo = lista.length === 1 ? lista[0].titulo : `${n} novidades no HUB`;
  return { lista, titulo, assunto: `🔔 ${titulo}`, etiqueta: lista.length === 1 ? 'Aviso do HUB' : 'Resumo do HUB' };
}
const RODAPE = 'Resumo automático do HUB da Zelo: junta o que aconteceu e manda depois de 30 min sem novidade.';

async function run() {
  const fonte = process.env.AVISOS_ARQUIVO ? JSON.parse(fs.readFileSync(process.env.AVISOS_ARQUIVO, 'utf8')) : null;
  if (!fonte) await entrar();
  const papeis = fonte ? fonte.papeis : await lerPapeis();
  const emailsDe = (p) => Object.entries(papeis).filter(([, x]) => x === p).map(([e]) => e);

  if (TESTE) {
    const secoes = [{ titulo: 'Teste do robô dos avisos', resumo: 'Se este e-mail chegou, o Gmail do HUB está funcionando.', linhas: ['• Nada a fazer.'] }];
    for (const para of emailsDe('editor')) {
      sum(`🧪 teste para ${para.replace(/(.).*@/, '$1…@')}`);
      if (!SIMULAR) await enviarEmail({ para, assunto: '🔔 Teste do robô dos avisos', texto: emailTexto({ titulo: 'Teste', secoes, rodape: RODAPE }),
        html: emailHTML({ etiqueta: 'Teste', titulo: 'Tudo certo com os avisos', secoes, rodape: RODAPE }) });
    }
    sum(SIMULAR ? '(simulação: nada enviado)' : 'Teste enviado. ✅');
    return;
  }

  const r = relogioBR(AGORA);
  sum(`### Avisos — ${AGORA.toISOString()} (Brasília: ${r.dia} ${r.hora}h)`);
  if (!noHorario(AGORA)) { sum('Fora do horário (seg–sex, 8h–20h): a fila espera.'); return; }
  const fila = fonte ? fonte.fila : await lerFila();
  if (!fila.length) { sum('Fila vazia. ✅'); return; }
  if (!SIMULAR && !credenciais()) falha('GMAIL_USER ou GMAIL_APP_PASSWORD ausente: a fila ficou como estava.');

  const conhecidos = new Set(Object.keys(papeis).map((e) => e.toLowerCase()));
  const porPessoa = new Map();
  for (const a of fila) { const p = String(a.para || '').toLowerCase(); if (!porPessoa.has(p)) porPessoa.set(p, []); porPessoa.get(p).push(a); }
  let erros = 0;
  for (const [para, avisos] of porPessoa) {
    const quem = para.replace(/(.).*@/, '$1…@');
    if (!conhecidos.has(para)) {
      sum(`🚫 ${quem}: não está em config/papeis — ${avisos.length} aviso(s) descartado(s).`);
      if (!SIMULAR) for (const a of avisos) await marcarEntregue(a.nome, 'descartado').catch((e) => { erros++; sum('❌ ' + e.message); });
      continue;
    }
    const tempos = avisos.map((a) => new Date(a.criadoEm || 0).getTime());
    const ultimo = (AGORA - Math.max(...tempos)) / 60000, primeiro = (AGORA - Math.min(...tempos)) / 60000;
    const urgente = avisos.some((a) => a.urgente === true);
    const pronto = urgente || ultimo >= SILENCIO_MIN || primeiro >= TETO_MIN;
    if (!pronto) { sum(`⏳ ${quem}: ${avisos.length} aviso(s); a última mexida foi há ${Math.round(ultimo)} min — espera.`); continue; }
    const res = montarResumo(avisos);
    sum(`\n**Para ${quem}** — ${res.assunto} (${avisos.length} aviso(s)${urgente ? ', com urgente' : ''})\n\`\`\`\n${
      res.lista.map((s) => s.titulo + (s.ciclo ? ` · ${s.ciclo}` : '') + '\n' + s.linhas.join('\n')).join('\n\n')}\n\`\`\``);
    if (SIMULAR) continue;
    try {
      if (res.lista.length) await enviarEmail({ para, assunto: res.assunto, texto: emailTexto({ titulo: res.titulo, secoes: res.lista, rodape: RODAPE }),
        html: emailHTML({ etiqueta: res.etiqueta, titulo: res.titulo, secoes: res.lista, rodape: RODAPE }) });
      sum(`📧 enviado para ${quem} ✅`);
    } catch (e) { erros++; sum(`❌ ${quem}: ${e.message} — fica na fila para a próxima passada.`); continue; }
    for (const a of avisos) await marcarEntregue(a.nome, 'email').catch((e) => { erros++; sum('❌ ' + e.message); });
  }
  if (SIMULAR) sum('\n(simulação: nada enviado, nada marcado)');
  if (erros) process.exit(1);
}
run().catch((e) => { console.error(e); process.exit(1); });
