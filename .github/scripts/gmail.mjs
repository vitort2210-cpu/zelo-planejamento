// Envio de e-mail pela conta Gmail do HUB (senha de app), sem dependências: SMTP direto
// em smtp.gmail.com:465 (TLS). Usado pelo robô dos avisos e pelo lembrete de prazo.
//
// Segredos (GitHub Actions): GMAIL_USER (o endereço) e GMAIL_APP_PASSWORD (16 letras).
// Teste local: SMTP_HOST/SMTP_PORT apontam para um servidor falso; SMTP_TESTE=1 aceita
// certificado próprio. Nunca imprimir a senha.
import tls from 'node:tls';
import crypto from 'node:crypto';

const HOST = process.env.SMTP_HOST || 'smtp.gmail.com';
const PORT = +(process.env.SMTP_PORT || 465);
export const HUB_URL = 'https://hub-zelo.web.app/';

export function credenciais() {
  const user = (process.env.GMAIL_USER || '').trim();
  const pass = (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
  return user && pass ? { user, pass } : null;
}

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const quebra = (s) => s.replace(/.{1,76}/g, '$&\r\n');
const cabecalho = (s) => /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`;

function montarMensagem({ de, para, assunto, texto, html }) {
  const fronteira = 'hub-' + crypto.randomBytes(12).toString('hex');
  const dominio = de.split('@')[1] || 'hub';
  return [
    `From: ${cabecalho('HUB Zelo')} <${de}>`,
    `To: <${para}>`,
    `Subject: ${cabecalho(assunto)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${dominio}>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${fronteira}"`,
    '',
    `--${fronteira}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    quebra(b64(texto)),
    `--${fronteira}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    quebra(b64(html)),
    `--${fronteira}--`,
    '',
  ].join('\r\n');
}

// Conversa SMTP: cada comando espera a resposta completa ("250-..." continua, "250 " fecha).
function conversa(sock) {
  let buf = '', espera = null;
  const tenta = () => {
    if (!espera) return;
    const linhas = buf.split('\r\n');
    for (let i = 0; i < linhas.length - 1; i++) {
      if (/^\d{3} /.test(linhas[i])) {
        const fim = linhas.slice(0, i + 1).join('\n'); buf = linhas.slice(i + 1).join('\r\n');
        const e = espera; espera = null; e(fim); return;
      }
    }
  };
  sock.on('data', (d) => { buf += d.toString('utf8'); tenta(); });
  return (cmd, codigo) => new Promise((ok, erro) => {
    espera = (resp) => (resp.split('\n').pop().startsWith(String(codigo)) ? ok(resp)
      : erro(new Error(`SMTP: esperava ${codigo}, veio "${resp.split('\n').pop().slice(0, 160)}"`)));
    if (cmd != null) sock.write(cmd + '\r\n');
    tenta();
  });
}

export async function enviarEmail({ para, assunto, texto, html }) {
  const c = credenciais();
  if (!c) throw new Error('GMAIL_USER ou GMAIL_APP_PASSWORD ausente.');
  const sock = tls.connect({ host: HOST, port: PORT, servername: HOST, rejectUnauthorized: process.env.SMTP_TESTE !== '1' });
  sock.setTimeout(30000, () => sock.destroy(new Error('SMTP: tempo esgotado')));
  const falhou = new Promise((_, erro) => sock.once('error', erro));
  const fala = conversa(sock);
  const passo = (cmd, cod) => Promise.race([fala(cmd, cod), falhou]);
  try {
    await passo(null, 220);
    await passo('EHLO hub-zelo', 250);
    await passo('AUTH PLAIN ' + b64(`\0${c.user}\0${c.pass}`), 235);
    await passo(`MAIL FROM:<${c.user}>`, 250);
    await passo(`RCPT TO:<${para}>`, 250);
    await passo('DATA', 354);
    const corpo = montarMensagem({ de: c.user, para, assunto, texto, html }).replace(/\r\n\./g, '\r\n..');
    await passo(corpo + '\r\n.', 250);
    await passo('QUIT', 221).catch(() => {});
  } finally { sock.end(); }
}

// ── O visual do e-mail (o mesmo do modelo antigo do EmailJS) ─────────────────────────
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));

// secoes: [{ titulo, resumo, ciclo, linhas: [texto] }]
export function emailHTML({ etiqueta, titulo, secoes, rodape }) {
  const bloco = (s) => `
        <tr><td style="padding:18px 24px 4px;">
          ${s.titulo !== titulo ? `<h2 style="margin:0 0 4px;font-size:16px;line-height:1.3;color:#1a1a1a;font-weight:800;">${esc(s.titulo)}</h2>` : ''}
          ${s.ciclo ? `<p style="margin:0 0 4px;font-size:12px;color:#8a8378;">Ciclo: <strong style="color:#11808C;">${esc(s.ciclo)}</strong></p>` : ''}
          ${s.resumo ? `<p style="margin:0 0 8px;font-size:14px;line-height:1.5;color:#3a3a3a;">${esc(s.resumo)}</p>` : ''}
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#faf7f1;border:1px solid #efe6d6;border-radius:12px;">
            <tr><td style="padding:12px 16px;font-size:13px;line-height:1.7;color:#4a4a4a;">${s.linhas.map((l) => esc(l)).join('<br>')}</td></tr>
          </table>
        </td></tr>`;
  return `<div style="margin:0;padding:24px 12px;background:#f4f1ea;font-family:-apple-system,Segoe UI,Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:540px;margin:0 auto;"><tr><td>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border:1px solid #e7e0d4;border-radius:16px;overflow:hidden;">
      <tr><td style="background:#11808C;padding:18px 24px;">
        <span style="color:#ffffff;font-size:17px;font-weight:800;letter-spacing:.2px;">Zelo</span>
        <span style="color:#bfe3e7;font-size:13px;font-weight:600;">&nbsp;&middot; Hub de conteúdo</span>
      </td></tr>
      <tr><td style="padding:22px 24px 0;">
        <span style="display:inline-block;background:#e6f1f2;color:#0e6c77;font-size:11px;font-weight:800;padding:5px 12px;border-radius:30px;text-transform:uppercase;letter-spacing:.6px;">${esc(etiqueta)}</span>
        <h1 style="margin:12px 0 0;font-size:20px;line-height:1.25;color:#1a1a1a;font-weight:800;">${esc(titulo)}</h1>
      </td></tr>${secoes.map(bloco).join('')}
      <tr><td style="padding:22px 24px 26px;">
        <a href="${HUB_URL}" style="display:inline-block;background:#D9814E;color:#ffffff;text-decoration:none;font-size:14px;font-weight:800;padding:12px 26px;border-radius:10px;">Abrir no HUB &rarr;</a>
      </td></tr>
      <tr><td style="padding:14px 24px 18px;border-top:1px solid #f1ece2;">
        <p style="margin:0;font-size:11px;color:#a8a196;line-height:1.5;">${esc(rodape)}</p>
      </td></tr>
    </table>
  </td></tr></table>
</div>`;
}
export function emailTexto({ titulo, secoes, rodape }) {
  return [titulo, '', ...secoes.flatMap((s) => [s.titulo + (s.ciclo ? ` (${s.ciclo})` : ''), ...(s.resumo ? [s.resumo] : []), ...s.linhas, '']),
    'Abrir no HUB: ' + HUB_URL, '', rodape].join('\n');
}
