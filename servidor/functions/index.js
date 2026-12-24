const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { setGlobalOptions, logger } = require('firebase-functions/v2');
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

  const resultados = [];
  for (const it of itens) {
    const id = String(it.id || '').slice(0, 40);
    const para = W.normTel(it.tel);
    if (!id || !para) { resultados.push({ id, ok: false, erro: 'Número inválido' }); continue; }
    if (resultados.filter((r) => r.ok).length >= restante) { resultados.push({ id, ok: false, erro: 'Limite diário atingido' }); continue; }
    if (usaCreditos) {
      // reserva 1 crédito antes de enviar (devolvido se a Meta recusar)
      const reservou = await db.runTransaction(async (t) => {
        const atual = ((await t.get(refU)).data() || {}).creditos || 0;
        if (atual < 1) return false;
        t.update(refU, { creditos: FV.increment(-1) });
        return true;
      });
      if (!reservou) { resultados.push({ id, ok: false, erro: 'Sem créditos' }); continue; }
    }
    const corpo = W.corpoModelo({ para, modelo: WA_TEMPLATE.value(), idioma: WA_LANG.value(), cliente: it.nome, loja });
    const { ok, j } = await graph(`${WA_PHONE_ID.value()}/messages`, corpo);
    if (!ok) {
      const erro = (j.error && (j.error.error_user_msg || j.error.message)) || 'Falha no envio';
      logger.warn('envio falhou', { uid, erro });
      if (usaCreditos) await refU.update({ creditos: FV.increment(1) });
      resultados.push({ id, ok: false, erro });
      continue;
    }
    const wamid = j.messages && j.messages[0] && j.messages[0].id;
    const waId = (j.contacts && j.contacts[0] && j.contacts[0].wa_id) || para;
    const contato = {
      uid, pid: String(it.pid || '').slice(0, 40), paradaId: id,
      rua: String(it.rua || '').slice(0, 120), nome: String(it.nome || '').slice(0, 40),
      wamid: wamid || '', em: FV.serverTimestamp(),
    };
    const lote = db.batch();
    for (const n of new Set([...W.variacoes(para), ...W.variacoes(waId)])) lote.set(db.doc(`contatos/${n}`), contato);
    lote.set(db.collection(`usuarios/${uid}/envios`).doc(), { paradaId: id, para, wamid: wamid || '', em: FV.serverTimestamp() });
    lote.set(db.doc(`usuarios/${uid}/status/${id}`), { status: 'enviando', wamid: wamid || '', em: FV.serverTimestamp() });
    if (wamid) lote.set(db.doc(`wamids/${wamid}`), { uid, paradaId: id, em: FV.serverTimestamp() });
    await lote.commit();
    resultados.push({ id, ok: true });
  }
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
          const { uid, paradaId } = w.data();
          await db.doc(`usuarios/${uid}/status/${paradaId}`).set({ status: ev.status, erro: ev.erro || '', em: FV.serverTimestamp() }, { merge: true });
        }
        continue;
      }
      const c = await acharContato(ev.de);
      if (!c) continue;
      if (ev.tipo === 'localizacao') {
        await db.collection(`usuarios/${c.uid}/localizacoes`).doc(ev.id).set({
          paradaId: c.paradaId, pid: c.pid, rua: c.rua, nome: c.nome,
          lat: ev.lat, lon: ev.lon, endereco: ev.endereco, local: ev.nome,
          aplicado: false, em: FV.serverTimestamp(),
        });
        const conf = WA_CONFIRMAR.value();
        if (conf) await graph(`${WA_PHONE_ID.value()}/messages`, { messaging_product: 'whatsapp', to: ev.de, type: 'text', text: { body: conf } });
      } else if (ev.tipo === 'texto' && ev.texto) {
        await db.collection(`usuarios/${c.uid}/mensagens`).doc(ev.id).set({
          paradaId: c.paradaId, rua: c.rua, nome: c.nome, texto: ev.texto, aplicado: false, em: FV.serverTimestamp(),
        });
      }
    }
  } catch (e) {
    logger.error('webhook', e);
  }
  res.sendStatus(200);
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
