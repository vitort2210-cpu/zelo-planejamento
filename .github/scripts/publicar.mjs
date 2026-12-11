// Publica a pasta site/ no Firebase Hosting (https://hub-zelo.web.app) pela API REST.
// Sem dependências. Não usa a ferramenta oficial porque ela exige permissões em outros
// serviços do projeto; esta chave (FIREBASE_HOSTING_KEY) só mexe na hospedagem.
// Local: CHAVE_ARQUIVO=D:/chaves/<publicador>.json node .github/scripts/publicar.mjs
import { createSign, createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SITE = 'hub-zelo';
const PASTA = join(dirname(fileURLToPath(import.meta.url)), '../../site');
const API = 'https://firebasehosting.googleapis.com/v1beta1';
const CONFIG = { headers: [
  { glob: '**', headers: { 'Cache-Control': 'no-cache' } },               // página: sempre confere se há versão nova
  { glob: '/vendor/**', headers: { 'Cache-Control': 'public, max-age=604800' } },
] };

function lerChave() {
  const txt = process.env.CHAVE_ARQUIVO ? readFileSync(process.env.CHAVE_ARQUIVO, 'utf8') : process.env.FIREBASE_HOSTING_KEY;
  if (!txt) throw new Error('O segredo FIREBASE_HOSTING_KEY está vazio ou não existe.');
  let k; try { k = JSON.parse(txt.replace(/^\uFEFF/, '').trim()); }
  catch {
    // Diz o que há de errado sem mostrar nada do conteúdo (o registro do robô é público).
    const t = txt.trim(), sim = (x) => (x ? 'sim' : 'não');
    throw new Error(`O segredo FIREBASE_HOSTING_KEY não é o arquivo JSON inteiro: ${t.length} caracteres (o certo é ~2400), `
      + `começa com chave { ${sim(t.startsWith('{'))}, termina com } ${sim(t.endsWith('}'))}, tem "private_key" ${sim(t.includes('private_key'))}, `
      + `parece comando ou caminho ${sim(/Get-ChildItem|chaves/.test(t))}.`);
  }
  if (!k.client_email || !k.private_key) throw new Error('A chave do segredo não é de uma conta de serviço.');
  return k;
}
async function entrar(k) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const agora = Math.floor(Date.now() / 1000);
  const corpo = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: k.client_email, aud: 'https://oauth2.googleapis.com/token',
    scope: 'https://www.googleapis.com/auth/firebase.hosting', iat: agora, exp: agora + 3600 })}`;
  const assertion = `${corpo}.${createSign('RSA-SHA256').update(corpo).sign(k.private_key, 'base64url')}`;
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST',
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }) });
  if (!r.ok) throw new Error(`O Google recusou a chave (${r.status}).`);
  return (await r.json()).access_token;
}

try {
  const token = await entrar(lerChave());
  const chamar = async (metodo, url, dados, tipo = 'application/json') => {
    const r = await fetch(url, { method: metodo, headers: { Authorization: `Bearer ${token}`, 'Content-Type': tipo },
      body: dados === undefined ? undefined : tipo === 'application/json' ? JSON.stringify(dados) : dados });
    if (!r.ok) throw new Error(`${metodo} ${url.split('/').slice(4).join('/')}: ${r.status} ${(await r.text()).slice(0, 400)}`);
    return tipo === 'application/json' ? r.json() : null;
  };

  const arquivos = {}, porHash = {};
  for (const e of readdirSync(PASTA, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const abs = join(e.parentPath, e.name), gz = gzipSync(readFileSync(abs), { level: 9 });
    const hash = createHash('sha256').update(gz).digest('hex');
    arquivos['/' + abs.slice(PASTA.length + 1).replaceAll('\\', '/')] = hash; porHash[hash] = gz;
  }
  if (!arquivos['/index.html'] || !arquivos['/planejador/index.html']) throw new Error('Pasta site/ incompleta: rode montar-site.sh antes.');

  // A versão só vai ao ar no último passo: se algo falhar antes, o site continua como estava.
  const { name } = await chamar('POST', `${API}/sites/${SITE}/versions`, { config: CONFIG });
  const { uploadRequiredHashes = [], uploadUrl } = await chamar('POST', `${API}/${name}:populateFiles`, { files: arquivos });
  for (const h of uploadRequiredHashes) await chamar('POST', `${uploadUrl}/${h}`, porHash[h], 'application/octet-stream');
  await chamar('PATCH', `${API}/${name}?update_mask=status`, { status: 'FINALIZED' });
  await chamar('POST', `${API}/sites/${SITE}/releases?versionName=${name}`, {});
  console.log(`No ar: https://${SITE}.web.app — ${Object.keys(arquivos).length} arquivos, ${uploadRequiredHashes.length} novos.`);
} catch (e) {
  console.log(`::error title=Não publicou::${e.message}`);
  process.exit(1);
}
