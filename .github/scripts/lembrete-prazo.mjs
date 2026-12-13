// Lembrete de prazo do HUB da Zelo (P6). Roda no GitHub Actions às 9h, de segunda a sexta.
//
// Calcula o estado uma vez por dia (nunca é disparado por salvamento) e manda UM e-mail por
// pessoa, só com o que PASSOU do prazo. Dia sem atraso = nenhum e-mail.
//   • Gabi   (papel "cliente"):      texto e arte liberados esperando a validação dela.
//   • Bonina (papel "visualizador"): texto aprovado pela Gabi e ainda sem arte.
//   • Vitor  (papel "editor"):       resumo dos dois.
// Prazos em dias úteis (sem feriados), em hubs/"ze lo__prazos" { gabi, bonina } (padrão 3).
// A Gabi conta da liberação (`liberadoEm`); a Bonina, do "gabi_aprovou" no histórico do texto.
// Sem data (peça liberada antes do P4): conta de PRAZO_DESDE. A mesma conta está no painel
// de pendências do HUB (procure PRAZO_DESDE em hub-ze lo/index.html) — mudou lá, muda aqui.
//
// Só lê o Firestore (uma conta de serviço de leitura basta). Os destinatários vêm de
// config/papeis — nenhum e-mail no código. Sem dependências: Firestore pela API REST.
//
// Segredos: FIREBASE_SERVICE_ACCOUNT (JSON da conta) e EMAILJS_PRIVATE_KEY.
// LEMBRETE_SIMULAR=1 monta tudo e mostra, sem mandar e-mail.
// LEMBRETE_HOJE=AAAA-MM-DD finge outro dia (para testar).
import crypto from 'node:crypto';
import fs from 'node:fs';

const CLIENT_ID = 'ze lo';
const PRAZO_DESDE = '2026-12-12';
const HUB_URL = 'https://hub-zelo.web.app/';
const EMAILJS = { service: 'service_3uv68w3', template: 'template_p66vskp', publicKey: 'eBaosKiJh8yqHfEWN',
                  privateKey: process.env.EMAILJS_PRIVATE_KEY || '' };
const SIMULAR = process.env.LEMBRETE_SIMULAR === '1';

const sum = (t) => {
  console.log(t);
  if (process.env.GITHUB_STEP_SUMMARY) { try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, t + '\n'); } catch {} }
};
const falha = (msg) => { sum('❌ ' + msg); process.exit(1); };

// ── Firestore pela API REST, com a conta de serviço ─────────────────────────────────
let sa;
try { sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || ''); } catch { falha('FIREBASE_SERVICE_ACCOUNT ausente ou não é JSON.'); }
if (!sa || !sa.client_email || !sa.private_key) falha('FIREBASE_SERVICE_ACCOUNT sem client_email/private_key.');
const BASE = `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents`;
const b64 = (x) => Buffer.from(x).toString('base64url');
async function token() {
  const agora = Math.floor(Date.now() / 1000);
  const cab = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const corpo = b64(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token', iat: agora, exp: agora + 3600 }));
  const ass = crypto.sign('RSA-SHA256', Buffer.from(cab + '.' + corpo), sa.private_key).toString('base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${cab}.${corpo}.${ass}` }) });
  if (!r.ok) falha('A conta de serviço foi recusada pelo Google (chave revogada?): HTTP ' + r.status);
  return (await r.json()).access_token;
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
let TOKEN;
async function ler(caminho) {
  const url = BASE + '/' + caminho.split('/').map(encodeURIComponent).join('/');
  const r = await fetch(url, { headers: { Authorization: 'Bearer ' + TOKEN } });
  if (r.status === 404) return null;
  if (!r.ok) falha(`Não li ${caminho}: HTTP ${r.status}`);
  const d = await r.json();
  return Object.fromEntries(Object.entries(d.fields || {}).map(([k, x]) => [k, val(x)]));
}

// ── Datas: dias úteis no fuso de Brasília ────────────────────────────────────────────
const diaBR = (iso) => new Date(new Date(iso).toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }).replace(/,.*$/, ''));
const HOJE = process.env.LEMBRETE_HOJE ? new Date(process.env.LEMBRETE_HOJE + 'T00:00:00') : diaBR(Date.now());
function somarDiasUteis(inicio, n) {
  const d = diaBR(inicio);
  while (n > 0) { d.setDate(d.getDate() + 1); if (d.getDay() !== 0 && d.getDay() !== 6) n--; }
  return d;
}
const fmt = (d) => `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;
const espera = (inicio, prazo) => {
  const ate = somarDiasUteis(inicio, prazo);
  return { atrasada: HOJE > ate, dias: Math.round((HOJE - diaBR(inicio)) / 864e5), ate };
};
const prazoNum = (v, d) => { const n = parseInt(v, 10); return n >= 1 && n <= 30 ? n : d; };

const temTexto = (c) => !!(c && (c.legenda || c.reels || c.blog || c.linkedin || (Array.isArray(c.slides) && c.slides.some((s) => s && s.texto))));
const midias = (d) => (d && ((Array.isArray(d.midias) && d.midias.length && d.midias) || (Array.isArray(d.imagens) && d.imagens.length && d.imagens) || (d.video && d.video.url && [d.video]))) || [];
const liberada = (p) => !!(p && p.liberado === true);
const inicioGabi = (p) => (p && p.liberadoEm) || PRAZO_DESDE + 'T12:00:00';
const inicioBonina = (c) => {
  const h = ((c && c.historico) || []).filter((e) => e && e.acao === 'gabi_aprovou').map((e) => e.em).sort();
  return h.length ? h[h.length - 1] : PRAZO_DESDE + 'T12:00:00';
};

async function run() {
  if ([0, 6].includes(HOJE.getDay()) && !process.env.LEMBRETE_HOJE) { sum('Fim de semana: o lembrete não roda.'); return; }
  TOKEN = await token();
  const [hub, papeisDoc, prazosDoc] = await Promise.all([ler(`hubs/${CLIENT_ID}`), ler('config/papeis'), ler(`hubs/${CLIENT_ID}__prazos`)]);
  const prazos = { gabi: prazoNum(prazosDoc && prazosDoc.gabi, 3), bonina: prazoNum(prazosDoc && prazosDoc.bonina, 3) };
  const papeis = (papeisDoc && papeisDoc.emails) || {};
  const emailsDe = (papel) => Object.entries(papeis).filter(([, p]) => p === papel).map(([e]) => e);

  const gabi = [], bonina = [];
  for (const p of (hub && hub.planejamentos) || []) {
    const docId = p.docId; if (!docId) continue;
    const [grade, cp, ds] = await Promise.all([ler(`planejamentos/${docId}`), ler(`copies/${CLIENT_ID}__${docId}`), ler(`design/${CLIENT_ID}__${docId}`)]);
    const copia = (cp && cp.itens) || {}, design = (ds && ds.itens) || {};
    for (const it of (grade && grade.items) || []) {
      const c = copia[it.id] || {}, d = design[it.id] || {};
      if (c.statusGabi === 'cancelado') continue;
      const nome = `${it.data || '--/--'} — ${it.titulo || '(sem título)'} · ${p.periodo || docId}`;
      if (temTexto(c) && liberada(c) && !['aprovado', 'revisao_necessaria'].includes(c.statusGabi)) {
        const e = espera(inicioGabi(c), prazos.gabi); if (e.atrasada) gabi.push({ ...e, linha: `Texto: ${nome}` });
      }
      if (midias(d).length && liberada(d) && !['aprovado', 'ajustes_necessarios'].includes(d.statusDesign)) {
        const e = espera(inicioGabi(d), prazos.gabi); if (e.atrasada) gabi.push({ ...e, linha: `Arte: ${nome}` });
      }
      if (c.statusGabi === 'aprovado' && !midias(d).length) {
        const e = espera(inicioBonina(c), prazos.bonina); if (e.atrasada) bonina.push({ ...e, linha: `Arte a produzir: ${nome}` });
      }
    }
  }
  const texto = (l) => l.sort((a, b) => b.dias - a.dias).map((x) => `• ${x.linha} — parada há ${x.dias} dia(s); o prazo era ${fmt(x.ate)}`).join('\n');
  const envios = [];
  if (gabi.length) emailsDe('cliente').forEach((to) => envios.push({ to, quem: 'Gabi',
    assunto: `⏳ ${gabi.length} validação(ões) fora do prazo`, resumo: `Passaram de ${prazos.gabi} dias úteis esperando a sua validação.`, lista: texto(gabi) }));
  if (bonina.length) emailsDe('visualizador').forEach((to) => envios.push({ to, quem: 'Bonina',
    assunto: `⏳ ${bonina.length} arte(s) fora do prazo`, resumo: `Textos aprovados pela Gabi há mais de ${prazos.bonina} dias úteis e ainda sem arte.`, lista: texto(bonina) }));
  if (gabi.length || bonina.length) emailsDe('editor').forEach((to) => envios.push({ to, quem: 'Vitor',
    assunto: `⏳ Fora do prazo: ${gabi.length} com a Gabi, ${bonina.length} com a Bonina`, resumo: 'Resumo do dia: só o que passou do prazo.',
    lista: [gabi.length && `COM A GABI (validar, prazo de ${prazos.gabi} dias úteis)\n${texto(gabi)}`, bonina.length && `COM A BONINA (produzir, prazo de ${prazos.bonina} dias úteis)\n${texto(bonina)}`].filter(Boolean).join('\n\n') }));

  sum(`### Lembrete de prazo — ${fmt(HOJE)}\nPrazos: Gabi ${prazos.gabi}, Bonina ${prazos.bonina} dias úteis. Fora do prazo: ${gabi.length} com a Gabi, ${bonina.length} com a Bonina.`);
  if (!envios.length) { sum('Nada fora do prazo: nenhum e-mail hoje. ✅'); return; }
  for (const e of envios) sum(`\n**Para ${e.quem}** — ${e.assunto}\n\`\`\`\n${e.lista}\n\`\`\``);
  if (SIMULAR) { sum('\n(simulação: nenhum e-mail enviado)'); return; }
  if (!EMAILJS.privateKey) falha('EMAILJS_PRIVATE_KEY ausente: o resumo foi montado, mas nenhum e-mail saiu.');
  let erros = 0;
  for (const e of envios) {
    const r = await fetch('https://api.emailjs.com/api/v1.0/email/send', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ service_id: EMAILJS.service, template_id: EMAILJS.template, user_id: EMAILJS.publicKey, accessToken: EMAILJS.privateKey,
        template_params: { assunto: e.assunto, area: 'Prazos', titulo: 'Fora do prazo', ciclo: 'Todos os ciclos', resumo: e.resumo,
          lista: e.lista, quem: 'Lembrete diário do HUB', link: HUB_URL, item: e.resumo, destino: e.to } }) });
    if (!r.ok) erros++;
    sum(`📧 ${e.quem}: HTTP ${r.status}${r.ok ? ' ✅' : ' ❌ ' + (await r.text()).slice(0, 200)}`);
  }
  if (erros) process.exit(1);
}
run().catch((e) => { console.error(e); process.exit(1); });
