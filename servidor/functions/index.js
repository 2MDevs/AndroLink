const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { setGlobalOptions, logger } = require('firebase-functions/v2');
const { defineSecret, defineString, defineInt } = require('firebase-functions/params');
const functionsV1 = require('firebase-functions/v1');
const admin = require('firebase-admin');
const W = require('./whatsapp');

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
const WA_TEMPLATE = defineString('WA_TEMPLATE', { default: 'percurso_localizacao' });
const WA_LANG = defineString('WA_LANG', { default: 'pt_BR' });
const WA_CONFIRMAR = defineString('WA_CONFIRMAR', { default: 'Recebido! Já estou indo até você. 🛵' });
const LIMITE_DIA = defineInt('LIMITE_DIA', { default: 150 });
const CREDITOS_TESTE = defineInt('CREDITOS_TESTE', { default: 20 });
const GRAPH = 'https://graph.facebook.com/v21.0';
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

// Conta nova ganha créditos de teste
exports.novoUsuario = functionsV1.region(REGIAO).auth.user().onCreate(async (user) => {
  await db.doc(`usuarios/${user.uid}`).set({
    email: user.email || '', nome: user.displayName || '', loja: '',
    creditos: CREDITOS_TESTE.value(), criado: FV.serverTimestamp(),
  }, { merge: true });
});

// App pede para avisar clientes: envia o modelo aprovado pela API oficial
exports.enviarAviso = onCall({ secrets: [WA_TOKEN] }, async (req) => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Faça login para enviar.');
  const uid = req.auth.uid;
  const refU = db.doc(`usuarios/${uid}`);
  const u = (await refU.get()).data();
  if (!u) throw new HttpsError('failed-precondition', 'Conta ainda sendo criada, tente de novo em alguns segundos.');
  if (u.bloqueado === true) throw new HttpsError('permission-denied', 'Conta bloqueada.');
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
