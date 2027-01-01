const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { setGlobalOptions, logger } = require('firebase-functions/v2');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { defineSecret, defineString, defineInt } = require('firebase-functions/params');
const admin = require('firebase-admin');
const W = require('./whatsapp');
const C = require('./cadastro');
const crypto = require('crypto');

admin.initializeApp();
const db = admin.firestore();
const FV = admin.firestore.FieldValue;
const TS = admin.firestore.Timestamp;

const REGIAO = 'southamerica-east1';
setGlobalOptions({ region: REGIAO, maxInstances: 5 });
const L = require('./loja')(db, FV, W, () => String(ADMIN_UIDS.value() || '').split(',').map((x) => x.trim()).filter(Boolean));
Object.assign(exports, L.fns);
const CRM = require('./lojacrm')(db, FV, W, () => String(ADMIN_UIDS.value() || '').split(',').map((x) => x.trim()).filter(Boolean));
Object.assign(exports, CRM.fns);
L.setAoPedido(CRM.crmPedido);

// Segredos (ficam no Secret Manager, nunca no app)
const WA_TOKEN = defineSecret('WA_TOKEN');
const WA_APP_SECRET = defineSecret('WA_APP_SECRET');
const WA_VERIFY_TOKEN = defineSecret('WA_VERIFY_TOKEN');
// Configurações (não secretas)
const WA_PHONE_ID = defineString('WA_PHONE_ID');
const WA_TEMPLATE = defineString('WA_TEMPLATE', { default: 'motool_localizacao' });
const WA_LANG = defineString('WA_LANG', { default: 'pt_BR' });
const WA_CONFIRMAR = defineString('WA_CONFIRMAR', { default: 'Recebido! Já estou indo até você. 🛵' });
const LIMITE_DIA = defineInt('LIMITE_DIA', { default: 150 });
const CREDITOS_TESTE = defineInt('CREDITOS_TESTE', { default: 20 });
const GRAPH = 'https://graph.facebook.com/v21.0';
const IP_HANDLE = defineString('INFINITEPAY_HANDLE', { default: 'losmonteiro' });
const IP_API = 'https://api.checkout.infinitepay.io';
const VALIDADE_CONTATO_MS = 12 * 3600 * 1000;

async function graph(caminho, corpo) {
  const r = await fetch(`${GRAPH}/${caminho}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${WA_TOKEN.value()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(corpo),
  });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, j };
}

// Cria o perfil vazio da conta (sem créditos) na primeira vez que o app abre logado.
// Os créditos de boas-vindas só saem em liberarBoasVindas, depois do cadastro completo e do e-mail confirmado.
async function garantirPerfil(uid, token) {
  const ref = db.doc(`usuarios/${uid}`);
  await db.runTransaction(async (t) => {
    const d = await t.get(ref);
    if (d.exists) return;
    t.set(ref, { email: (token && token.email) || '', nome: '', loja: '', creditos: 0, criado: FV.serverTimestamp() });
  });
  return ref;
}
exports.criarPerfil = onCall(async (req) => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Faça login.');
  await garantirPerfil(req.auth.uid, req.auth.token);
  return { ok: true };
});

// ---------- Cadastro: CPF, celular, aceite dos termos (LGPD) e antifraude ----------
const TERMOS_VERSAO = '2026-12-24';
// Chaves de criptografia geradas uma vez e guardadas num documento que o app não consegue ler
let chavesCache = null;
async function chaves() {
  if (chavesCache) return chavesCache;
  const ref = db.doc('sistema/chaves');
  chavesCache = await db.runTransaction(async (t) => {
    const d = await t.get(ref);
    if (d.exists) return d.data();
    const k = { hmac: crypto.randomBytes(32).toString('hex'), aes: crypto.randomBytes(32).toString('hex'), criado: new Date() };
    t.set(ref, k);
    return k;
  });
  return chavesCache;
}
// Impressão digital (não dá pra voltar ao valor original): usada para achar CPF, celular, IP e aparelho repetidos
const digital = (k, tipo, v) => crypto.createHmac('sha256', Buffer.from(k.hmac, 'hex')).update(`${tipo}:${v}`).digest('hex');
// Criptografia AES-256-GCM do CPF (só o servidor consegue abrir)
function cifra(k, v) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', Buffer.from(k.aes, 'hex'), iv);
  const e = Buffer.concat([c.update(v, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), e].map((b) => b.toString('base64')).join('.');
}
function ipDe(req) {
  const r = req.rawRequest || {};
  const x = String((r.headers && r.headers['x-forwarded-for']) || '').split(',')[0].trim();
  return x || r.ip || '';
}
function exigeVerificado(req) {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Faça login.');
  if (req.auth.token.email_verified !== true) throw new HttpsError('failed-precondition', 'Confirme seu e-mail para continuar.');
}

exports.registrarCadastro = onCall(async (req) => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Faça login.');
  const d = req.data || {};
  const nome = C.nome(d.nome), cel = C.celular(d.celular), cpf = C.cpf(d.cpf);
  if (!nome) throw new HttpsError('invalid-argument', 'Digite nome e sobrenome.', { campo: 'nome' });
  if (!cel) throw new HttpsError('invalid-argument', 'Celular inválido. Use DDD + número.', { campo: 'cel' });
  if (!cpf) throw new HttpsError('invalid-argument', 'CPF inválido. Confira os números.', { campo: 'cpf' });
  if (d.aceite !== true) throw new HttpsError('invalid-argument', 'É preciso aceitar os termos e a política de privacidade.', { campo: 'aceite' });

  const k = await chaves();
  const uid = req.auth.uid;
  const ip = ipDe(req), ap = String(d.aparelho || '').slice(0, 120);
  const hIp = ip ? digital(k, 'ip', ip) : '', hAp = ap ? digital(k, 'ap', ap) : '';
  const refU = db.doc(`usuarios/${uid}`);
  const refCpf = db.doc(`cpfs/${digital(k, 'cpf', cpf)}`);
  const refCel = db.doc(`celulares/${digital(k, 'cel', cel)}`);
  const refIp = hIp ? db.doc(`ips/${hIp}`) : null;
  const refAp = hAp ? db.doc(`aparelhos/${hAp}`) : null;

  return db.runTransaction(async (t) => {
    const [u, c1, c2, i1, a1] = await Promise.all([
      t.get(refU), t.get(refCpf), t.get(refCel), refIp ? t.get(refIp) : null, refAp ? t.get(refAp) : null,
    ]);
    const ud = u.exists ? u.data() : {};
    if (ud.cadastroOk) return { ok: true, ja: true };
    if (c1.exists && c1.data().uid !== uid) throw new HttpsError('already-exists', 'Este CPF já tem uma conta. Entre com ela ou fale com o suporte.', { campo: 'cpf' });
    if (c2.exists && c2.data().uid !== uid) throw new HttpsError('already-exists', 'Este celular já tem uma conta. Entre com ela ou fale com o suporte.', { campo: 'cel' });
    const outro = (s) => !!(s && s.exists && (s.data().uids || []).some((x) => x !== uid));
    // IP ou aparelho que já tem outra conta: cria a conta, mas sem créditos grátis
    const elegivel = !outro(i1) && !outro(a1);
    const agora = FV.serverTimestamp();
    t.set(refCpf, { uid, em: agora });
    t.set(refCel, { uid, em: agora });
    if (refIp) t.set(refIp, { uids: FV.arrayUnion(uid), ultimo: agora }, { merge: true });
    if (refAp) t.set(refAp, { uids: FV.arrayUnion(uid), ultimo: agora }, { merge: true });
    t.set(refU, {
      nome, celular: cel, cpf: cifra(k, cpf), cpfFinal: cpf.slice(-2),
      email: req.auth.token.email || ud.email || '', loja: ud.loja || '', creditos: ud.creditos || 0,
      cadastroOk: true, cadastroEm: agora, ipCadastro: hIp, aparelho: hAp,
      boasVindasElegivel: elegivel,
      aceite: { versao: TERMOS_VERSAO, em: agora, ip: hIp },
    }, { merge: true });
    return { ok: true, elegivel };
  });
});

// Depois do e-mail confirmado: libera os créditos de boas-vindas (uma vez só)
exports.liberarBoasVindas = onCall(async (req) => {
  exigeVerificado(req);
  const ref = db.doc(`usuarios/${req.auth.uid}`);
  return db.runTransaction(async (t) => {
    const d = (await t.get(ref)).data() || {};
    if (!d.cadastroOk) throw new HttpsError('failed-precondition', 'Complete o cadastro.');
    if (d.boasVindasDadas) return { ok: true, creditos: 0 };
    const n = d.boasVindasElegivel ? CREDITOS_TESTE.value() : 0;
    t.update(ref, { boasVindasDadas: true, emailVerificado: true, creditos: FV.increment(n) });
    return { ok: true, creditos: n };
  });
});

// App pede para avisar clientes: envia o modelo aprovado pela API oficial
exports.enviarAviso = onCall({ secrets: [WA_TOKEN] }, async (req) => {
  exigeVerificado(req);
  const uid = req.auth.uid;
  const refU = await garantirPerfil(uid, req.auth.token);
  const u = (await refU.get()).data();
  if (u.bloqueado === true) throw new HttpsError('permission-denied', 'Conta bloqueada.');
  if (!u.cadastroOk) throw new HttpsError('failed-precondition', 'Complete o cadastro para continuar.');
  const loja = String((req.data && req.data.loja) || u.loja || '').slice(0, 60);
  if (!loja) throw new HttpsError('failed-precondition', 'Informe o nome da loja nos Ajustes.');
  if (req.data && req.data.loja && req.data.loja !== u.loja) await refU.set({ loja }, { merge: true });

  const itens = Array.isArray(req.data && req.data.itens) ? req.data.itens.slice(0, 30) : [];
  if (!itens.length) return { resultados: [], creditos: u.creditos };
  const usaCreditos = u.ilimitado !== true;
  if (usaCreditos && !((u.creditos || 0) > 0)) throw new HttpsError('resource-exhausted', 'Sem créditos para enviar mensagens.');

  const inicioDia = new Date(); inicioDia.setHours(0, 0, 0, 0);
  const hoje = (await db.collection(`usuarios/${uid}/envios`).where('em', '>=', TS.fromDate(inicioDia)).count().get()).data().count;
  const restante = Math.max(0, LIMITE_DIA.value() - hoje);

  // Valida e reserva os créditos primeiro; depois manda todas as mensagens AO MESMO TEMPO
  const resultados = new Array(itens.length);
  const envios = [];
  let aceitos = 0;
  for (let k = 0; k < itens.length; k++) {
    const it = itens[k];
    const id = String(it.id || '').slice(0, 40);
    const para = W.normTel(it.tel);
    if (!id || !para) { resultados[k] = { id, ok: false, erro: 'Número inválido' }; continue; }
    if (aceitos >= restante) { resultados[k] = { id, ok: false, erro: 'Limite diário atingido' }; continue; }
    if (await L.naoQuerMensagem(para)) { resultados[k] = { id, ok: false, erro: 'O cliente pediu para não receber mensagens' }; continue; }
    aceitos++;
    envios.push({ k, it, id, para });
  }
  if (usaCreditos && envios.length) {
    const n = await db.runTransaction(async (t) => {
      const atual = ((await t.get(refU)).data() || {}).creditos || 0;
      const q = Math.min(atual, envios.length);
      if (q > 0) t.update(refU, { creditos: FV.increment(-q) });
      return q;
    });
    for (const e of envios.splice(n)) resultados[e.k] = { id: e.id, ok: false, erro: 'Sem créditos' };
  }
  const t0 = Date.now();
  await Promise.all(envios.map(async ({ k, it, id, para }) => {
    const corpo = W.corpoModelo({ para, modelo: WA_TEMPLATE.value(), idioma: WA_LANG.value(), cliente: it.nome, loja });
    const { ok, j } = await graph(`${WA_PHONE_ID.value()}/messages`, corpo);
    if (!ok) {
      const erro = (j.error && (j.error.error_user_msg || j.error.message)) || 'Falha no envio';
      logger.warn('envio falhou', { uid, erro });
      if (usaCreditos) await refU.update({ creditos: FV.increment(1) });
      resultados[k] = { id, ok: false, erro };
      return;
    }
    const msg = (j.messages && j.messages[0]) || {};
    const wamid = msg.id;
    const situacao = msg.message_status || '';
    logger.info('enviado à Meta', { wamid, situacao, ms: Date.now() - t0 });
    const waId = (j.contacts && j.contacts[0] && j.contacts[0].wa_id) || para;
    const contato = {
      uid, pid: String(it.pid || '').slice(0, 40), paradaId: id,
      rua: String(it.rua || '').slice(0, 120), nome: String(it.nome || '').slice(0, 40),
      wamid: wamid || '', em: FV.serverTimestamp(),
    };
    const lote = db.batch();
    for (const n of new Set([...W.variacoes(para), ...W.variacoes(waId)])) lote.set(db.doc(`contatos/${n}`), contato);
    lote.set(db.collection(`usuarios/${uid}/envios`).doc(), { paradaId: id, para, wamid: wamid || '', situacao, em: FV.serverTimestamp(), enviadoMs: Date.now() });
    lote.set(db.doc(`usuarios/${uid}/status/${id}`), { status: situacao === 'held_for_quality_assessment' ? 'retida pela Meta' : 'enviando', wamid: wamid || '', em: FV.serverTimestamp() });
    if (wamid) lote.set(db.doc(`wamids/${wamid}`), { uid, paradaId: id, enviadoMs: Date.now(), situacao, em: FV.serverTimestamp() });
    await lote.commit();
    L.lembrar(para, { nome: it.nome, end: it.rua }).catch(() => {});
    resultados[k] = { id, ok: true, situacao };
  }));
  const fim = (await refU.get()).data() || {};
  return { resultados, restante: restante - resultados.filter((r) => r.ok).length, creditos: usaCreditos ? (fim.creditos || 0) : null };
});

async function acharContato(tel) {
  for (const n of W.variacoes(tel)) {
    const d = await db.doc(`contatos/${n}`).get();
    if (!d.exists) continue;
    const c = d.data();
    const em = c.em && c.em.toMillis ? c.em.toMillis() : 0;
    if (Date.now() - em <= VALIDADE_CONTATO_MS) return c;
  }
  return null;
}

// Webhook da Meta: recebe localização, respostas e status de entrega
exports.whatsappWebhook = onRequest({ secrets: [WA_APP_SECRET, WA_VERIFY_TOKEN, WA_TOKEN] }, async (req, res) => {
  if (req.method === 'GET') {
    if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === WA_VERIFY_TOKEN.value()) {
      res.status(200).send(String(req.query['hub.challenge'] || ''));
    } else res.sendStatus(403);
    return;
  }
  if (req.method !== 'POST') { res.sendStatus(405); return; }
  if (!W.assinaturaValida(req.rawBody, req.get('x-hub-signature-256'), WA_APP_SECRET.value())) { res.sendStatus(401); return; }

  try {
    for (const ev of W.eventos(req.body)) {
      if (ev.tipo === 'status') {
        const w = ev.wamid ? await db.doc(`wamids/${ev.wamid}`).get() : null;
        if (w && w.exists) {
          const { uid, paradaId, enviadoMs } = w.data();
          logger.info('status da Meta', { wamid: ev.wamid, status: ev.status, metaTs: ev.ts || null, segDesdeEnvio: enviadoMs ? Math.round((Date.now() - enviadoMs) / 1000) : null, erro: ev.erro || '' });
          await db.doc(`wamids/${ev.wamid}`).set({ [`t_${ev.status}`]: Date.now() }, { merge: true });
          await db.doc(`usuarios/${uid}/status/${paradaId}`).set({ status: ev.status, erro: ev.erro || '', em: FV.serverTimestamp() }, { merge: true });
        }
        continue;
      }
      // pedidos do cliente: SAIR, VOLTAR e APAGAR MEUS DADOS (valem mesmo sem entrega em andamento)
      if (ev.tipo === 'texto' && ev.texto) {
        const cmd = String(ev.texto).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
        const responder = (body) => graph(`${WA_PHONE_ID.value()}/messages`, { messaging_product: 'whatsapp', to: ev.de, type: 'text', text: { body } }).catch(() => {});
        if (/^(sair|parar|stop|cancelar mensagens)$/.test(cmd)) {
          await L.marcarOptout(ev.de, true);
          await responder('Pronto, você não vai mais receber mensagens do Motool. Se mudar de ideia, responda VOLTAR. Para apagar seus dados, responda APAGAR MEUS DADOS.');
          continue;
        }
        if (cmd === 'voltar') {
          await L.marcarOptout(ev.de, false);
          await responder('Tudo certo, você voltou a receber os avisos de entrega do Motool.');
          continue;
        }
        if (/apagar (os )?meus dados|excluir (os )?meus dados/.test(cmd)) {
          await L.apagarCliente(ev.de);
          await L.marcarOptout(ev.de, true);
          logger.info('dados do cliente apagados a pedido', { tel: String(ev.de).slice(-4) });
          await responder('Seus dados foram apagados do Motool: telefone, endereços, localizações e mensagens. Você também não vai mais receber mensagens. Se quiser voltar a receber, responda VOLTAR.');
          continue;
        }
      }
      const c = await acharContato(ev.de);
      if (!c) continue;
      // janela de 24h aberta: mensagens de texto para esse cliente saem sem custo
      await db.doc(`janelas/${ev.de}`).set({ em: Date.now(), uid: c.uid }, { merge: true }).catch(() => {});
      if (ev.tipo === 'localizacao') {
        await db.collection(`usuarios/${c.uid}/localizacoes`).doc(ev.id).set({
          paradaId: c.paradaId, pid: c.pid, rua: c.rua, nome: c.nome,
          lat: ev.lat, lon: ev.lon, endereco: ev.endereco, local: ev.nome,
          aplicado: false, em: FV.serverTimestamp(),
        });
        await L.lembrar(ev.de, { end: c.rua, nome: c.nome, lat: ev.lat, lng: ev.lon, fonte: 'whatsapp' }).catch((e) => logger.warn('memória cliente', e.message));
        if (c.nome) await L.lembrarRua({ rua: c.rua, lat: ev.lat, lng: ev.lon, nome: c.nome, locLat: ev.lat, locLng: ev.lon, fonte: 'cliente' }).catch(() => {});
        // Sinal no perfil: o app (que já escuta o perfil) busca as localizações novas na hora
        await db.doc(`usuarios/${c.uid}`).set({ locSinal: FV.serverTimestamp() }, { merge: true });
        const conf = WA_CONFIRMAR.value();
        if (conf) await graph(`${WA_PHONE_ID.value()}/messages`, { messaging_product: 'whatsapp', to: ev.de, type: 'text', text: { body: conf } });
      } else if ((ev.tipo === 'texto' && ev.texto) || ev.tipo === 'outro') {
        const rot = { audio: '🎤 Áudio', image: '📷 Foto', video: '🎬 Vídeo', sticker: '🙂 Figurinha', document: '📄 Arquivo', contacts: '👤 Contato' };
        const texto = ev.tipo === 'texto' ? ev.texto : ((rot[ev.formato] || 'Mensagem') + (ev.legenda ? ': ' + ev.legenda : ''));
        await db.collection(`usuarios/${c.uid}/mensagens`).doc(ev.id).set({
          paradaId: c.paradaId, rua: c.rua, nome: c.nome, texto, formato: ev.tipo === 'texto' ? 'texto' : ev.formato,
          midia: ev.midia || '', mime: ev.mime || '', tel: ev.de, aplicado: false, em: FV.serverTimestamp(),
        });
        await db.doc(`usuarios/${c.uid}`).set({ locSinal: FV.serverTimestamp() }, { merge: true });
      }
    }
  } catch (e) {
    logger.error('webhook', e);
  }
  res.sendStatus(200);
});


// ================= Consumo de créditos por dia (tela de recarga) =================
exports.consumoDias = onCall(async (req) => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Faça login.');
  const dias = 14, desde = Date.now() - dias * 86400e3;
  const q = await db.collection(`usuarios/${req.auth.uid}/envios`).where('enviadoMs', '>=', desde).limit(2000).get();
  const dia = (ms) => new Date(ms - 3 * 3600e3).toISOString().slice(0, 10);
  const cont = {}; q.docs.forEach((d) => { const k = dia(d.data().enviadoMs || 0); cont[k] = (cont[k] || 0) + 1; });
  const out = []; for (let i = dias - 1; i >= 0; i--) { const k = dia(Date.now() - i * 86400e3); out.push({ dia: k, n: cont[k] || 0 }); }
  return { dias: out };
});

// ================= Avisos ao cliente: "a caminho" e "cheguei" (só com a janela de 24h aberta) =================
const AVISOS = {
  caminho: (n) => `Oi${n ? ', ' + n : ''}! Seu pedido é o próximo da rota. Já estou a caminho 🛵`,
  cheguei: () => 'Cheguei! 📍 Estou na frente com o seu pedido.',
};
exports.avisoCliente = onCall(async (req) => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Faça login.');
  const d = req.data || {}; const tipo = String(d.tipo || '');
  if (!AVISOS[tipo]) throw new HttpsError('invalid-argument', 'Tipo inválido.');
  const para = W.normTel(d.tel); if (!para) return { ok: false, motivo: 'numero' };
  let jan = null, chave = null;
  for (const n of W.variacoes(para)) { const j = await db.doc(`janelas/${n}`).get(); if (j.exists) { jan = j.data(); chave = n; break; } }
  if (!jan || jan.uid !== req.auth.uid || Date.now() - (jan.em || 0) > 23.5 * 3600e3) return { ok: false, motivo: 'janela' };
  if (Date.now() - ((jan.avisos || {})[tipo] || 0) < 20 * 60e3) return { ok: false, motivo: 'repetido' };
  const nome = String(d.nome || '').trim().split(/\s+/)[0].slice(0, 20);
  await graph(`${WA_PHONE_ID.value()}/messages`, { messaging_product: 'whatsapp', to: chave, type: 'text', text: { body: AVISOS[tipo](nome) } });
  await db.doc(`janelas/${chave}`).set({ avisos: { [tipo]: Date.now() } }, { merge: true });
  return { ok: true };
});

// ================= Chat com o cliente (texto livre, só com a janela de 24h aberta: sem custo) =================
async function janelaDe(uid, tel) {
  const para = W.normTel(tel); if (!para) return null;
  for (const n of W.variacoes(para)) { const j = await db.doc(`janelas/${n}`).get(); if (j.exists) { const d = j.data(); return { chave: n, d }; } }
  return null;
}
exports.chatEnviar = onCall({ secrets: [WA_TOKEN] }, async (req) => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Faça login.');
  const d = req.data || {}; const texto = String(d.texto || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!texto) throw new HttpsError('invalid-argument', 'Mensagem vazia.');
  if (await L.naoQuerMensagem(d.tel)) return { ok: false, motivo: 'optout' };
  const jan = await janelaDe(req.auth.uid, d.tel);
  if (!jan || jan.d.uid !== req.auth.uid || Date.now() - (jan.d.em || 0) > 23.5 * 3600e3) return { ok: false, motivo: 'janela' };
  if (Date.now() - (jan.d.ultChat || 0) < 3000) return { ok: false, motivo: 'rapido' };
  const { ok, j } = await graph(`${WA_PHONE_ID.value()}/messages`, { messaging_product: 'whatsapp', to: jan.chave, type: 'text', text: { body: texto } });
  if (!ok) { logger.warn('chatEnviar', j && j.error ? j.error.message : ''); return { ok: false, motivo: 'meta' }; }
  await db.doc(`janelas/${jan.chave}`).set({ ultChat: Date.now() }, { merge: true });
  return { ok: true, em: Date.now() };
});
// Áudio ou foto do cliente: o servidor baixa da Meta e devolve para o app tocar (só do próprio motoboy)
exports.chatMidia = onCall({ secrets: [WA_TOKEN] }, async (req) => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Faça login.');
  const mid = String((req.data || {}).midia || '').slice(0, 80);
  if (!mid) throw new HttpsError('invalid-argument', 'Sem mídia.');
  const q = await db.collection(`usuarios/${req.auth.uid}/mensagens`).where('midia', '==', mid).limit(1).get();
  if (q.empty) throw new HttpsError('permission-denied', 'Mídia de outra conversa.');
  const h = { Authorization: `Bearer ${WA_TOKEN.value()}` };
  const info = await (await fetch(`${GRAPH}/${mid}`, { headers: h })).json();
  if (!info.url) throw new HttpsError('not-found', 'A Meta não tem mais esse arquivo.');
  const r = await fetch(info.url, { headers: h });
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > 4e6) throw new HttpsError('out-of-range', 'Arquivo grande demais.');
  return { mime: info.mime_type || q.docs[0].data().mime || 'audio/ogg', base64: buf.toString('base64') };
});

// ================= Recarga de créditos pela InfinitePay =================
const urlFuncao = (nome) => `https://${REGIAO}-${process.env.GCLOUD_PROJECT}.cloudfunctions.net/${nome}`;

async function ipPost(caminho, corpo) {
  const r = await fetch(`${IP_API}/${caminho}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corpo) });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, j };
}

// App pede um link de pagamento para um pacote
exports.criarRecarga = onCall(async (req) => {
  exigeVerificado(req);
  const uc = (await db.doc(`usuarios/${req.auth.uid}`).get()).data() || {};
  if (!uc.cadastroOk) throw new HttpsError('failed-precondition', 'Complete o cadastro para continuar.');
  const pac = W.pacote(req.data && req.data.reais);
  if (!pac) throw new HttpsError('invalid-argument', 'Pacote inválido.');
  const ref = db.collection('recargas').doc();
  const pedido = ref.id;
  await ref.set({ uid: req.auth.uid, ...pac, status: 'pendente', criado: FV.serverTimestamp() });
  const { ok, j } = await ipPost('links', W.corpoLink({
    handle: IP_HANDLE.value(), pedido, centavos: pac.centavos, creditos: pac.creditos,
    webhook: urlFuncao('infinitepayWebhook'), retorno: urlFuncao('infinitepayRetorno'),
    cliente: { email: req.auth.token.email },
  }));
  const url = j.url || j.link || (j.data && j.data.url);
  if (!ok || !url) {
    logger.warn('link InfinitePay falhou', j);
    await ref.update({ status: 'erro' });
    throw new HttpsError('unavailable', 'Não foi possível gerar o pagamento agora.');
  }
  await ref.update({ url });
  return { pedido, url, creditos: pac.creditos, reais: pac.reais };
});

// Confere com a InfinitePay e credita uma única vez
async function confirmar(pedido, transacao, slug) {
  const ref = db.doc(`recargas/${pedido}`);
  const snap = await ref.get();
  if (!snap.exists) return { ok: false, motivo: 'pedido desconhecido' };
  const r = snap.data();
  if (r.status === 'pago') return { ok: true, ja: true, creditos: r.creditos };
  const { j } = await ipPost('payment_check', { handle: IP_HANDLE.value(), order_nsu: pedido, transaction_nsu: transacao, slug });
  if (!W.pagamentoOk(j, r.centavos)) return { ok: false, motivo: 'pagamento não confirmado' };
  const creditou = await db.runTransaction(async (t) => {
    const atual = (await t.get(ref)).data();
    if (atual.status === 'pago') return false;
    t.update(ref, { status: 'pago', pagoEm: FV.serverTimestamp(), transacao: String(transacao || ''), slug: String(slug || ''), metodo: j.capture_method || '' });
    t.set(db.doc(`usuarios/${r.uid}`), { creditos: FV.increment(r.creditos) }, { merge: true });
    return true;
  });
  return { ok: true, ja: !creditou, creditos: r.creditos };
}

// Aviso da InfinitePay (sem assinatura: por isso sempre confirmamos no payment_check)
exports.infinitepayWebhook = onRequest(async (req, res) => {
  if (req.method !== 'POST') { res.sendStatus(405); return; }
  const b = req.body || {};
  try {
    const r = await confirmar(String(b.order_nsu || ''), String(b.transaction_nsu || ''), String(b.invoice_slug || b.slug || ''));
    res.sendStatus(r.ok ? 200 : 400);
  } catch (e) { logger.error('webhook infinitepay', e); res.sendStatus(400); }
});

// Página para onde o cliente volta depois de pagar
exports.infinitepayRetorno = onRequest(async (req, res) => {
  const q = req.query || {};
  let r = { ok: false };
  try { r = await confirmar(String(q.order_nsu || ''), String(q.transaction_nsu || ''), String(q.slug || '')); } catch (e) { logger.error('retorno', e); }
  const msg = r.ok ? `✓ Recarga confirmada: ${r.creditos} créditos.` : 'Recebemos seu retorno. Se o pagamento foi feito, os créditos entram em instantes.';
  res.set('Content-Type', 'text/html; charset=utf-8').send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Motool</title><body style="font:18px system-ui;background:#121417;color:#f3f4f6;display:grid;place-items:center;min-height:90vh;text-align:center;padding:20px"><div><h1 style="color:#ffcc00">Motool</h1><p>${msg}</p><p style="color:#9aa1ab">Pode voltar para o app.</p></div>`);
});

// ======================= PAINEL ADMIN =======================
const ADMIN_UIDS = defineString('ADMIN_UIDS', { default: 'Dp5uoQEoA0hOgnng4ZOkUyUlOwN2' });
const WABA_ID = defineString('WABA_ID', { default: '2397282491105199' });
const { AggregateField } = require('firebase-admin/firestore');

function ehAdmin(auth) {
  if (!auth) return false;
  return ADMIN_UIDS.value().split(',').map((u) => u.trim()).filter(Boolean).includes(auth.uid);
}
function exigeAdmin(req) {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Faça login.');
  if (!ehAdmin(req.auth)) throw new HttpsError('permission-denied', 'Esta conta não é admin.');
}
const CONFIG_PADRAO = { precoMsg: 0.05, taxaPix: 0, taxaCartao: 0 };
async function configAdmin() {
  const d = (await db.doc('sistema/config').get()).data() || {};
  return { ...CONFIG_PADRAO, ...d };
}
async function logAdmin(req, acao, dados) {
  await db.collection('adminLog').add({ por: req.auth ? req.auth.token.email : 'mcp', acao, ...dados, em: FV.serverTimestamp() });
}
const inicioMes = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1); };
const inicioHoje = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };

// Gasto na Meta no mês: tenta ler da Meta; se não der, estima por mensagem enviada
async function gastoMeta(envios, precoMsg) {
  try {
    const ini = Math.floor(inicioMes().getTime() / 1000), fim = Math.floor(Date.now() / 1000);
    const url = `${GRAPH}/${WABA_ID.value()}?fields=pricing_analytics.start(${ini}).end(${fim}).granularity(MONTHLY).metric_types(["COST"])`;
    const r = await fetch(url, { headers: { Authorization: `Bearer ${WA_TOKEN.value()}` } });
    const j = await r.json();
    const pts = (((j.pricing_analytics || {}).data || [])[0] || {}).data_points || [];
    if (r.ok && j.pricing_analytics) {
      const usd = pts.reduce((s, p) => s + Number(p.cost || 0), 0);
      return { valor: usd, moeda: 'USD', fonte: 'meta' };
    }
  } catch (e) { /* cai na estimativa */ }
  return { valor: envios * precoMsg, moeda: 'BRL', fonte: 'estimativa' };
}

async function resumo() {
  const cfg = await configAdmin();
  const U = db.collection('usuarios');
  const [nU, nVer, nHoje, somaCred, pagos, enviosMes, enviosHoje] = await Promise.all([
    U.count().get(), U.where('emailVerificado', '==', true).count().get(),
    U.where('criado', '>=', TS.fromDate(inicioHoje())).count().get(),
    U.aggregate({ s: AggregateField.sum('creditos') }).get(),
    db.collection('recargas').where('status', '==', 'pago').get(),
    db.collectionGroup('envios').where('em', '>=', TS.fromDate(inicioMes())).count().get(),
    db.collectionGroup('envios').where('em', '>=', TS.fromDate(inicioHoje())).count().get(),
  ]);
  let recebido = 0, taxas = 0;
  pagos.forEach((d) => {
    const r = d.data(), v = (r.centavos || 0) / 100;
    recebido += v;
    taxas += v * ((/pix/i.test(r.metodo || '') ? cfg.taxaPix : cfg.taxaCartao) / 100);
  });
  const mes = enviosMes.data().count;
  const meta = await gastoMeta(mes, cfg.precoMsg);
  const creditos = somaCred.data().s || 0;
  const reserva = creditos * cfg.precoMsg;
  const gastoBRL = meta.moeda === 'BRL' ? meta.valor : meta.valor * (cfg.dolar || 5.5);
  const r2 = (x) => Math.round(x * 100) / 100;
  return {
    usuarios: nU.data().count, verificados: nVer.data().count, novosHoje: nHoje.data().count,
    creditosAbertos: creditos, recargasPagas: pagos.size, recebido: r2(recebido), taxas: r2(taxas),
    gastoMeta: r2(gastoBRL), gastoMetaFonte: meta.fonte, mensagensMes: mes, localizacoesHoje: enviosHoje.data().count,
    limiteDia: 250, reserva: r2(reserva), podeRetirar: r2(recebido - taxas - gastoBRL - reserva), config: cfg,
  };
}
exports.adminResumo = onCall({ secrets: [WA_TOKEN] }, async (req) => { exigeAdmin(req); return resumo(); });

async function listaUsuarios(lim = 300) {
  const snap = await db.collection('usuarios').orderBy('criado', 'desc').limit(lim).get();
  const docs = snap.docs.map((d) => ({ uid: d.id, ...d.data() }));
  const auth = {};
  for (let i = 0; i < docs.length; i += 100) {
    const r = await admin.auth().getUsers(docs.slice(i, i + 100).map((d) => ({ uid: d.uid })));
    r.users.forEach((u) => { auth[u.uid] = u; });
  }
  return docs.map((d) => {
    const a = auth[d.uid] || {};
    return {
      uid: d.uid, nome: d.nome || '', email: d.email || a.email || '', celular: d.celular || '', cpfFinal: d.cpfFinal || '',
      creditos: d.creditos || 0, ilimitado: d.ilimitado === true, bloqueado: d.bloqueado === true || a.disabled === true,
      emailVerificado: a.emailVerified === true, cadastroOk: d.cadastroOk === true,
      criado: d.criado && d.criado.toDate ? d.criado.toDate().toISOString() : null, loja: d.loja || '',
    };
  });
}
exports.adminUsuarios = onCall(async (req) => { exigeAdmin(req); return { usuarios: await listaUsuarios() }; });

exports.adminCreditos = onCall(async (req) => {
  exigeAdmin(req);
  const uid = String((req.data && req.data.uid) || '');
  const qtd = Math.floor(Number(req.data && req.data.qtd));
  const motivo = String((req.data && req.data.motivo) || '').slice(0, 120);
  if (!uid || !(qtd >= 1 && qtd <= 10000)) throw new HttpsError('invalid-argument', 'Quantidade inválida (1 a 10.000).');
  const ref = db.doc(`usuarios/${uid}`);
  const novo = await db.runTransaction(async (t) => {
    const d = await t.get(ref);
    if (!d.exists) throw new HttpsError('not-found', 'Usuário não encontrado.');
    const saldo = (d.data().creditos || 0) + qtd;
    t.update(ref, { creditos: FV.increment(qtd) });
    t.set(ref.collection('presentes').doc(), { creditos: qtd, motivo, saldo, visto: false, em: FV.serverTimestamp() });
    return saldo;
  });
  await logAdmin(req, 'creditos', { uid, qtd, motivo });
  return { ok: true, saldo: novo };
});

exports.adminBloquear = onCall(async (req) => {
  exigeAdmin(req);
  const uid = String((req.data && req.data.uid) || ''), bloquear = !!(req.data && req.data.bloquear);
  if (!uid) throw new HttpsError('invalid-argument', 'Usuário inválido.');
  if (uid === req.auth.uid) throw new HttpsError('failed-precondition', 'Você não pode bloquear a própria conta.');
  await admin.auth().updateUser(uid, { disabled: bloquear });
  if (bloquear) await admin.auth().revokeRefreshTokens(uid);
  await db.doc(`usuarios/${uid}`).set({ bloqueado: bloquear }, { merge: true });
  await logAdmin(req, bloquear ? 'bloquear' : 'desbloquear', { uid });
  return { ok: true };
});

exports.adminSenha = onCall(async (req) => {
  exigeAdmin(req);
  const uid = String((req.data && req.data.uid) || '');
  const u = await admin.auth().getUser(uid);
  await logAdmin(req, 'senha', { uid });
  return { email: u.email };
});

exports.adminConfig = onCall(async (req) => {
  exigeAdmin(req);
  const d = req.data || {}, up = {};
  for (const k of ['precoMsg', 'taxaPix', 'taxaCartao', 'dolar']) if (d[k] != null && isFinite(Number(d[k]))) up[k] = Math.max(0, Number(d[k]));
  if (d.maps) {
    const chave = String(d.maps.chave || '').trim();
    if (chave && !/^AIza[0-9A-Za-z_-]{30,}$/.test(chave)) throw new HttpsError('invalid-argument', 'Chave do Google Maps inválida.');
    const ref = db.doc('publico/mapa');
    const atual = (await ref.get()).data() || {};
    const k = chave || atual.chave || '';
    if (d.maps.ativo && !k) throw new HttpsError('failed-precondition', 'Coloque a chave do Google Maps antes de ligar.');
    await ref.set({ google: !!d.maps.ativo && !!k, ...(chave ? { chave } : {}) }, { merge: true });
    up.maps = { ativo: !!d.maps.ativo && !!k };
  }
  await db.doc('sistema/config').set(up, { merge: true });
  await logAdmin(req, 'config', { campos: Object.keys(up) });
  return { ok: true };
});

exports.adminIntegracoes = onCall({ secrets: [WA_TOKEN] }, async (req) => {
  exigeAdmin(req);
  const cfg = await configAdmin();
  const out = { maps: { ativo: !!(cfg.maps && cfg.maps.ativo), temChave: false }, config: cfg };
  const pm = (await db.doc('publico/mapa').get()).data() || {};
  out.maps.temChave = !!pm.chave; out.maps.final = pm.chave ? pm.chave.slice(-4) : '';
  delete out.config.maps;
  const mcp = (await db.doc('sistema/mcp').get()).data();
  out.mcp = mcp && mcp.hash ? { ativo: true, final: mcp.final, criado: mcp.criado && mcp.criado.toDate ? mcp.criado.toDate().toISOString() : null } : { ativo: false };
  out.mcpUrl = urlFuncao('motoolMcp');
  const tasks = [
    fetch('https://api.github.com/repos/2MDevs/AndroLink/releases/latest', { headers: { 'User-Agent': 'motool' } }).then((r) => r.json())
      .then((j) => { out.app = { versao: j.tag_name || '', em: j.published_at || '' }; }).catch(() => { out.app = null; }),
    fetch(`${GRAPH}/${WABA_ID.value()}/message_templates?name=${encodeURIComponent(WA_TEMPLATE.value())}&fields=name,status`, { headers: { Authorization: `Bearer ${WA_TOKEN.value()}` } })
      .then((r) => r.json()).then((j) => { out.modelo = ((j.data || [])[0] || {}).status || (j.error ? 'erro' : 'não encontrado'); }).catch(() => { out.modelo = 'erro'; }),
    fetch(`${GRAPH}/${WA_PHONE_ID.value()}?fields=display_phone_number,quality_rating,whatsapp_business_manager_messaging_limit`, { headers: { Authorization: `Bearer ${WA_TOKEN.value()}` } })
      .then((r) => r.json()).then((j) => { out.numero = { telefone: j.display_phone_number || '', qualidade: j.quality_rating || '', limite: j.whatsapp_business_manager_messaging_limit || '' }; }).catch(() => { out.numero = null; }),
    db.collection('recargas').where('status', '==', 'pago').orderBy('pagoEm', 'desc').limit(1).get()
      .then((q) => { const r = q.docs[0] && q.docs[0].data(); out.ultimaRecarga = r ? { reais: r.reais, em: r.pagoEm && r.pagoEm.toDate ? r.pagoEm.toDate().toISOString() : null } : null; })
      .catch(() => { out.ultimaRecarga = null; }),
  ];
  await Promise.all(tasks);
  return out;
});

// ---------- MCP: outra IA lê os dados do Motool (somente leitura) ----------
const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
exports.adminMcp = onCall(async (req) => {
  exigeAdmin(req);
  const ref = db.doc('sistema/mcp');
  if (req.data && req.data.acao === 'revogar') { await ref.delete(); await logAdmin(req, 'mcp-revogar', {}); return { ok: true }; }
  const token = 'mt_' + crypto.randomBytes(24).toString('hex');
  await ref.set({ hash: hashToken(token), final: token.slice(-4), criado: FV.serverTimestamp() });
  await logAdmin(req, 'mcp-gerar', {});
  return { token, url: urlFuncao('motoolMcp') };
});

const MCP_FERRAMENTAS = [
  { name: 'resumo_financeiro', description: 'Resumo do Motool: usuários, créditos em aberto, recargas, gasto na Meta, reserva e quanto pode retirar.', inputSchema: { type: 'object', properties: {} } },
  { name: 'listar_usuarios', description: 'Lista os usuários (nome, e-mail, celular, créditos, situação). Não inclui CPF.', inputSchema: { type: 'object', properties: { limite: { type: 'number', description: 'Máximo de usuários (padrão 100)' } } } },
  { name: 'recargas_recentes', description: 'Últimas recargas pagas (valor, créditos, data, método).', inputSchema: { type: 'object', properties: { limite: { type: 'number' } } } },
  { name: 'localizacoes_por_dia', description: 'Quantidade de pedidos de localização enviados por dia nos últimos N dias.', inputSchema: { type: 'object', properties: { dias: { type: 'number', description: 'Padrão 14' } } } },
];
async function mcpChamar(nome, args) {
  args = args || {};
  if (nome === 'resumo_financeiro') return resumo();
  if (nome === 'listar_usuarios') return (await listaUsuarios(Math.min(300, Number(args.limite) || 100))).map(({ uid, ...u }) => u);
  if (nome === 'recargas_recentes') {
    const q = await db.collection('recargas').where('status', '==', 'pago').orderBy('pagoEm', 'desc').limit(Math.min(200, Number(args.limite) || 50)).get();
    return q.docs.map((d) => { const r = d.data(); return { reais: r.reais, creditos: r.creditos, metodo: r.metodo || '', em: r.pagoEm && r.pagoEm.toDate ? r.pagoEm.toDate().toISOString() : null }; });
  }
  if (nome === 'localizacoes_por_dia') {
    const dias = Math.min(60, Number(args.dias) || 14), ini = inicioHoje(); ini.setDate(ini.getDate() - dias + 1);
    const q = await db.collectionGroup('envios').where('em', '>=', TS.fromDate(ini)).select('em').get();
    const cont = {};
    q.forEach((d) => { const e = d.get('em'); if (e && e.toDate) { const k = e.toDate().toISOString().slice(0, 10); cont[k] = (cont[k] || 0) + 1; } });
    return cont;
  }
  throw new Error('Ferramenta desconhecida');
}
exports.motoolMcp = onRequest({ secrets: [WA_TOKEN] }, async (req, res) => {
  if (req.method === 'GET') { res.status(405).send('Use POST (MCP Streamable HTTP).'); return; }
  if (req.method !== 'POST') { res.sendStatus(405); return; }
  const tok = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const mcp = (await db.doc('sistema/mcp').get()).data();
  const ok = mcp && mcp.hash && tok && crypto.timingSafeEqual(Buffer.from(hashToken(tok)), Buffer.from(mcp.hash));
  if (!ok) { res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Token inválido ou revogado.' }, id: null }); return; }
  const um = async (m) => {
    const { id, method, params } = m || {};
    if (id === undefined || id === null) return null; // notificação
    try {
      if (method === 'initialize') return { jsonrpc: '2.0', id, result: { protocolVersion: (params && params.protocolVersion) || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'motool', version: '1.0.0' } } };
      if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
      if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_FERRAMENTAS } };
      if (method === 'tools/call') {
        const dados = await mcpChamar(params && params.name, params && params.arguments);
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(dados, null, 2) }] } };
      }
      return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Método não suportado' } };
    } catch (e) { return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: String(e.message || e) }] } }; }
  };
  const corpo = req.body;
  if (Array.isArray(corpo)) { const r = (await Promise.all(corpo.map(um))).filter(Boolean); if (!r.length) { res.sendStatus(202); return; } res.json(r); return; }
  const r = await um(corpo);
  if (!r) { res.sendStatus(202); return; }
  res.json(r);
});

// ---------- Versão mais nova do APK (o app confere e pede para atualizar) ----------
let versaoCache = { v: '', em: 0 };
exports.versaoApp = onRequest(async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Cache-Control', 'public, max-age=120');
  if (req.method === 'OPTIONS') { res.set('Access-Control-Allow-Methods', 'GET'); res.status(204).send(''); return; }
  if (Date.now() - versaoCache.em > 5 * 60000 || !versaoCache.v) {
    try {
      const r = await fetch('https://api.github.com/repos/2MDevs/AndroLink/releases/latest', { headers: { 'User-Agent': 'motool', Accept: 'application/vnd.github+json' } });
      const j = await r.json();
      const v = String(j.tag_name || '').replace(/^v/, '');
      if (/^\d+\.\d+\.\d+$/.test(v)) versaoCache = { v, em: Date.now() };
    } catch (e) { /* mantém o cache */ }
  }
  res.json({ versao: versaoCache.v, url: 'https://appmotool.web.app' });
});

// Limpeza diária dos dados antigos, nos prazos da política de privacidade
exports.limpezaDiaria = onSchedule({ schedule: '30 4 * * *', timeZone: 'America/Sao_Paulo', timeoutSeconds: 540 }, async () => {
  const r = await L.limpeza();
  logger.info('limpeza diária', r);
});
