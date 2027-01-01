// Painel da loja: lojas, QR do dia, pedidos, envio ao motoboy e memória de clientes
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const crypto = require('crypto');
const admin = require('firebase-admin');

const hojeBR = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
const txt = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const num = (v) => (v === '' || v == null || !isFinite(Number(v)) ? null : Number(v));
const chaveEnd = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/\b(rua|r|avenida|av|travessa|tv|estrada|estr|praca|pc)\b\.?/g, '').replace(/[^a-z0-9]/g, '').slice(0, 40);
const distKm = (a, b) => {
  const R = 6371, r = Math.PI / 180, dLa = (b.lat - a.lat) * r, dLo = (b.lng - a.lng) * r;
  const x = Math.sin(dLa / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
};
const STATUS_MOTOBOY = ['aceito', 'em_rota', 'entregue'];

module.exports = (db, FV, W, admins = () => []) => {
  const ehAdmin = (uid) => admins().includes(uid);
  let aoPedido = null; // gancho do CRM da loja (lojacrm.js)
  const login = (req) => { if (!req.auth) throw new HttpsError('unauthenticated', 'Entre na sua conta.'); return req.auth.uid; };
  async function membro(uid, lojaId) {
    const ref = db.doc(`lojas/${txt(lojaId, 40) || '-'}`);
    const d = await ref.get();
    if (!d.exists || !((d.data().membros || []).includes(uid) || ehAdmin(uid))) throw new HttpsError('permission-denied', 'Sem acesso a esta loja.');
    return { ref, loja: d.data() };
  }
  const nomeDe = async (uid) => txt(((await db.doc(`usuarios/${uid}`).get()).data() || {}).nome, 40) || 'Motoboy';

  // ---------- push (toca no celular do motoboy com o app fechado) ----------
  async function push(uid, dados) {
    if (!uid || String(uid).startsWith('teste-')) return;
    try {
      const u = (await db.doc(`usuarios/${uid}`).get()).data() || {};
      const toks = (Array.isArray(u.fcm) ? u.fcm : []).slice(-5);
      if (!toks.length) return;
      const data = {};
      for (const [k, v] of Object.entries(dados)) data[k] = String(v == null ? '' : v).slice(0, 200);
      const r = await admin.messaging().sendEachForMulticast({ tokens: toks, data, android: { priority: 'high', ttl: 10 * 60 * 1000 } });
      const ruins = [];
      r.responses.forEach((x, i) => { if (!x.success && /not-registered|invalid-registration|invalid-argument/.test((x.error && x.error.code) || '')) ruins.push(toks[i]); });
      if (ruins.length) await db.doc(`usuarios/${uid}`).update({ fcm: FV.arrayRemove(...ruins) });
    } catch (e) { console.warn('push', e.message); }
  }
  const salvarPush = onCall(async (req) => {
    const uid = login(req);
    const t = txt(req.data && req.data.token, 400);
    if (t.length < 20) throw new HttpsError('invalid-argument', 'Token inválido.');
    const ref = db.doc(`usuarios/${uid}`);
    const atual = ((await ref.get()).data() || {}).fcm || [];
    const lista = [...atual.filter((x) => x !== t), t].slice(-5);
    await ref.set({ fcm: lista }, { merge: true });
    return { ok: true };
  });

  // ---------- memória de clientes (base única do Motool) ----------
  async function lembrar(tel, dados) {
    const n = W.normTel(tel);
    if (!n) return;
    const ref = db.doc(`clientes/${n}`);
    await db.runTransaction(async (t) => {
      const d = (await t.get(ref)).data() || {};
      const ends = Array.isArray(d.enderecos) ? d.enderecos : [];
      const end = txt(dados.end, 140), k = chaveEnd(end);
      const temLoc = dados.lat != null && dados.lng != null;
      let e = k ? ends.find((x) => chaveEnd(x.end) === k) : null;
      const mo = dados.moto && dados.moto.lat != null && dados.moto.lng != null ? dados.moto : null;
      if (!e && temLoc) e = ends.find((x) => x.lat != null && distKm(x, dados) < 0.08);
      if (!e && mo) e = ends.find((x) => (x.lat != null && distKm(x, mo) < 0.08) || (x.mLat != null && distKm({ lat: x.mLat, lng: x.mLng }, mo) < 0.08));
      if (!e && (end || temLoc || mo)) { e = { end, criado: Date.now() }; ends.unshift(e); }
      // onde o motoboy entregou (achou a casa sem a localização do cliente): fica guardado à parte
      if (e && mo) Object.assign(e, { mLat: mo.lat, mLng: mo.lng, mEm: Date.now() });
      // o entregador confirmou que a localização mandada pelo cliente estava errada: vale a dele dali em diante
      if (e && mo && dados.corrigida) { e.preferirMoto = true; if (e.lat != null) e.clienteErrado = { lat: e.lat, lng: e.lng, em: e.locEm || null }; }
      if (e) {
        if (end && !e.end) e.end = end;
        if (temLoc) {
          // cliente mandou de novo e agora bate com onde o entregador entregou: volta a valer a do cliente
          if (e.preferirMoto && e.mLat != null && distKm({ lat: e.mLat, lng: e.mLng }, dados) < 0.1) e.preferirMoto = false;
          Object.assign(e, { lat: dados.lat, lng: dados.lng, locEm: Date.now(), fonte: txt(dados.fonte, 20) || 'whatsapp' });
        }
        e.usadoEm = Date.now();
      }
      const vivos = ends.filter((x) => (x.usadoEm || x.criado || Date.now()) > Date.now() - VALIDADE_LOC);
      const up = { tel: n, enderecos: vivos.sort((a, b) => (b.usadoEm || 0) - (a.usadoEm || 0)).slice(0, 15), atualizado: FV.serverTimestamp() };
      if (dados.nome) up.nome = txt(dados.nome, 60);
      if (dados.compra) {
        // compra concluída: último endereço, data e tags (tipo de lugar onde pediu) por mês
        up.ultimaCompra = Date.now();
        if (e && e.end) up.ultimoEnd = e.end;
        const tag = chaveEnd(dados.tipo).slice(0, 20);
        if (tag) {
          const mes = hojeBR().slice(0, 7);
          const tags = d.tags || {};
          const t = tags[tag] || { nome: txt(dados.tipo, 30), total: 0, meses: {} };
          t.total = (t.total || 0) + 1; t.meses = t.meses || {}; t.meses[mes] = (t.meses[mes] || 0) + 1;
          tags[tag] = t; up.tags = tags;
        }
      }
      t.set(ref, up, { merge: true });
    });
  }
  // ---------- mapa de demanda (registros anônimos por região) ----------
  const SAL = () => process.env.DEMANDA_SAL || 'motool-demanda';
  async function registrarDemanda(tel, lat, lng, tipo) {
    if (lat == null || lng == null || !isFinite(lat) || !isFinite(lng)) return;
    const agora = new Date(Date.now() - 3 * 3600e3);
    const cli = crypto.createHash('sha256').update(SAL() + W.normTel(tel)).digest('hex').slice(0, 16);
    await db.collection('demanda').add({
      lat: Math.round(lat * 1000) / 1000, lng: Math.round(lng * 1000) / 1000, // ~100 m, nunca o ponto exato
      cat: txt(tipo, 30) || 'Outro', mes: agora.toISOString().slice(0, 7), dow: agora.getUTCDay(), hora: agora.getUTCHours(), cli, em: FV.serverTimestamp(),
    });
  }
  const DOW = { semana: [1, 2, 3, 4], fim: [5, 6, 0] };
  const demandaMapa = onCall(async (req) => {
    const uid = login(req);
    if (!ehAdmin(uid)) throw new HttpsError('permission-denied', 'Só o admin vê o mapa de demanda.');
    const d = req.data || {};
    const mes = /^\d{4}-\d{2}$/.test(d.mes || '') ? d.mes : hojeBR().slice(0, 7);
    const ant = new Date(Date.UTC(+mes.slice(0, 4), +mes.slice(5, 7) - 2, 1)).toISOString().slice(0, 7);
    const MIN = Math.max(1, Math.min(50, Number(d.minimo) || 10));
    const [q, qa] = await Promise.all([db.collection('demanda').where('mes', '==', mes).get(), db.collection('demanda').where('mes', '==', ant).get()]);
    const filtra = (x) => (!d.cat || x.cat === d.cat) && (!DOW[d.dias] || DOW[d.dias].includes(x.dow)) && (d.faixa !== 'almoco' || (x.hora >= 10 && x.hora < 15)) && (d.faixa !== 'noite' || x.hora >= 18 || x.hora < 2);
    const regs = q.docs.map((x) => x.data()).filter(filtra);
    // grade hexagonal de ~550 m (coordenadas axiais em graus)
    const S = 0.0032, cel = (lat, lng) => {
      const x = lng / S, y = lat / S, qx = (Math.sqrt(3) / 3 * x - y / 3), rx = 2 / 3 * y;
      let rq = Math.round(qx), rr = Math.round(rx), rs = Math.round(-qx - rx);
      const dq = Math.abs(rq - qx), dr = Math.abs(rr - rx), ds = Math.abs(rs + qx + rx);
      if (dq > dr && dq > ds) rq = -rr - rs; else if (dr > ds) rr = -rq - rs;
      return { q: rq, r: rr };
    };
    const centro = (c) => ({ lng: S * Math.sqrt(3) * (c.q + c.r / 2), lat: S * 1.5 * c.r });
    const cels = {}, cats = {}, horas = Array(24).fill(0), clis = new Set();
    for (const x of regs) {
      const c = cel(x.lat, x.lng), k = c.q + ':' + c.r;
      const o = cels[k] || (cels[k] = { ...centro(c), n: 0, cli: new Set(), cats: {}, horas: Array(24).fill(0), dows: Array(7).fill(0) });
      o.n++; o.cli.add(x.cli); o.cats[x.cat] = (o.cats[x.cat] || 0) + 1; o.horas[x.hora]++; o.dows[x.dow]++;
      cats[x.cat] = (cats[x.cat] || 0) + 1; horas[x.hora]++; clis.add(x.cli);
    }
    const catsAnt = {};
    qa.docs.map((x) => x.data()).filter(filtra).forEach((x) => { catsAnt[x.cat] = (catsAnt[x.cat] || 0) + 1; });
    const visiveis = Object.values(cels).filter((o) => o.cli.size >= MIN).map((o) => ({
      lat: o.lat, lng: o.lng, n: o.n, clientes: o.cli.size, cats: o.cats,
      pico: { hora: o.horas.indexOf(Math.max(...o.horas)), dow: o.dows.indexOf(Math.max(...o.dows)) },
    }));
    return {
      mes, ant, minimo: MIN, tamanhoGraus: S, total: regs.length, totalAnt: qa.size, clientes: clis.size,
      escondidas: Object.keys(cels).length - visiveis.length, celulas: visiveis, cats, catsAnt, horas,
    };
  });

  async function buscar(tel) {
    for (const v of W.variacoes(W.normTel(tel))) {
      const d = await db.doc(`clientes/${v}`).get();
      if (d.exists) return d.data();
    }
    return null;
  }
  const VALIDADE_LOC = 180 * 86400e3;
  const locValida = (e) => e && e.lat != null && e.locEm && Date.now() - e.locEm < VALIDADE_LOC;

  // ---------- segurança das consultas de clientes ----------
  // A localização só sai quando telefone E endereço batem; nada de outros endereços nem histórico.
  // números do endereço (casa, lote, quadra): "Rua X, 190" -> [190]; "Rua X, Lt 15 Qd 28" -> [15, 28]
  const numsEnd = (x) => { const p = String(x || '').split(','); return p.length > 1 ? (p.slice(1).join(',').match(/\d+/g) || []) : []; };
  // Mesma rua basta. Só não vale se os dois têm número e nenhum número bate (outra casa na mesma rua).
  const mesmoEndSrv = (a, b) => {
    const ra = chaveRuaTxt(a), rb = chaveRuaTxt(b);
    if (!(ra.length > 3 && rb.length > 3 && (ra === rb || ra.includes(rb) || rb.includes(ra)))) return false;
    const na = numsEnd(a), nb = numsEnd(b);
    return !na.length || !nb.length || na.some((n) => nb.includes(n));
  };
  // Nome parecido basta: primeiro nome igual pelo som (Thamires = Tamires) ou com 1-2 letras de diferença
  const nomeBate = (a, b) => {
    const fa = fonetico(a).split(' ')[0], fb = fonetico(b).split(' ')[0];
    if (!fa || !fb) return false;
    return fa === fb || (fa.length >= 4 && lev(fa, fb) <= (fa.length >= 7 ? 2 : 1));
  };
  const SEG_PADRAO = { novoDias: 7, novoDia: 50, dia: 150, minuto: 10, horasSuspeita: 3, maxSuspeitas: 20, taxaMin: 0.3, minParaTaxa: 20 };
  let segCache = null, segEm = 0;
  async function segCfg() {
    if (segCache && Date.now() - segEm < 300000) return segCache;
    const d = (await db.doc('config/seguranca').get()).data() || {};
    segCache = { ...SEG_PADRAO, ...d }; segEm = Date.now();
    return segCache;
  }
  async function controleBusca(uid) {
    if (ehAdmin(uid)) return;
    const cfg = await segCfg();
    const refU = db.doc(`usuarios/${uid}`), refL = db.doc(`buscas/${uid}_${hojeBR()}`), agora = Date.now();
    const r = await db.runTransaction(async (t) => {
      const [u, l] = await Promise.all([t.get(refU), t.get(refL)]);
      const ud = u.data() || {}, ld = l.data() || {};
      if (ud.bloqueado === true || ud.buscaTravada) return { travada: true };
      const criado = ud.criado && ud.criado.toMillis ? ud.criado.toMillis() : 0;
      const lim = criado && agora - criado < cfg.novoDias * 86400e3 ? cfg.novoDia : cfg.dia;
      const rec = (ld.recentes || []).filter((x) => agora - x < 60000);
      if ((ld.n || 0) >= lim) return { limite: 'dia' };
      if (rec.length >= cfg.minuto) return { limite: 'minuto' };
      t.set(refL, { uid, dia: hojeBR(), n: (ld.n || 0) + 1, recentes: [...rec, agora].slice(-20), em: FV.serverTimestamp() }, { merge: true });
      return { n: (ld.n || 0) + 1 };
    });
    if (r.travada) throw new HttpsError('permission-denied', 'A busca de clientes está pausada nesta conta. Fale com o suporte do Motool.');
    if (r.limite === 'dia') throw new HttpsError('resource-exhausted', 'Limite de buscas de clientes de hoje atingido.');
    if (r.limite === 'minuto') throw new HttpsError('resource-exhausted', 'Muitas buscas seguidas. Espere um minuto.');
    if (r.n % 10 === 0) verificarSuspeita(uid, cfg).catch((e) => console.warn('suspeita', e.message));
  }
  // Toda consulta deixa rastro: quem, qual telefone, quando e se achou a localização
  async function registrarConsulta(uid, tel, tipo, achou, comLoc) {
    await db.collection('consultas').add({ uid, tel: W.normTel(tel) || txt(tel, 20), tipo, achou: !!achou, comLoc: !!comLoc, fechada: false, em: Date.now() });
  }
  async function fecharConsultas(uid, tel, como) {
    const n = W.normTel(tel); if (!n) return;
    const q = await db.collection('consultas').where('uid', '==', uid).where('tel', '==', n).where('fechada', '==', false).limit(10).get();
    if (q.empty) return;
    const b = db.batch(); q.docs.forEach((x) => b.update(x.ref, { fechada: true, como, fechadaEm: Date.now() })); await b.commit();
  }
  // Consulta sem "Entregue" nem "Não entregue" depois de X horas conta como suspeita. Passou do limite: trava só a busca e avisa o admin.
  async function verificarSuspeita(uid, cfg) {
    const agora = Date.now(), ini = agora - 86400e3, corte = agora - cfg.horasSuspeita * 3600e3;
    const base = db.collection('consultas').where('uid', '==', uid).where('em', '>=', ini).where('em', '<=', corte);
    const [tot, abertas] = await Promise.all([base.count().get(), db.collection('consultas').where('uid', '==', uid).where('fechada', '==', false).where('em', '>=', ini).where('em', '<=', corte).count().get()]);
    const n = tot.data().count, ab = abertas.data().count, taxa = n ? 1 - ab / n : 1;
    if (ab > cfg.maxSuspeitas || (n >= cfg.minParaTaxa && taxa < cfg.taxaMin)) {
      const motivo = ab > cfg.maxSuspeitas ? `${ab} consultas sem entrega em 24h` : `só ${Math.round(taxa * 100)}% das consultas viraram entrega`;
      await db.doc(`usuarios/${uid}`).set({ buscaTravada: { em: agora, motivo, consultas: n, abertas: ab } }, { merge: true });
      await db.collection('alertas').add({ tipo: 'busca', uid, motivo, consultas: n, abertas: ab, em: agora, visto: false });
    }
  }
  const saidaLoc = (e) => {
    if (e.preferirMoto && e.mLat != null) return { end: e.end || '', lat: e.mLat, lng: e.mLng, locEm: e.mEm, fonte: 'motoboy' };
    if (locValida(e)) return { end: e.end || '', lat: e.lat, lng: e.lng, locEm: e.locEm, fonte: 'cliente' };
    if (e.mLat != null && e.mEm && Date.now() - e.mEm < VALIDADE_LOC) return { end: e.end || '', lat: e.mLat, lng: e.mLng, locEm: e.mEm, fonte: 'motoboy' };
    return null;
  };
  const clienteBuscar = onCall(async (req) => {
    const uid = login(req);
    const d = req.data || {};
    if (String(d.tel) === '0') return { achou: false }; // só acorda o servidor
    const end = txt(d.end, 140), nome = txt(d.nome, 60);
    if (!W.normTel(d.tel) || !end || /^pedido #/i.test(end)) return { achou: false };
    await controleBusca(uid);
    const c = await buscar(d.tel);
    // confluência: telefone (chave) + rua + nome. Ficha sem nome salvo: vale telefone + rua.
    const nomeOk = c && (!chaveNome(c.nome) || nomeBate(nome, c.nome));
    const e = c && nomeOk ? (c.enderecos || []).find((x) => x.end && mesmoEndSrv(end, x.end)) : null;
    const loc = e ? saidaLoc(e) : null;
    await registrarConsulta(uid, d.tel, 'telefone', !!c, !!loc).catch(() => {});
    if (!loc) return { achou: false };
    return { achou: true, nome: c.nome || '', enderecos: [loc] };
  });
  // Botão "Não entregue / cancelado": fecha a consulta como legítima
  const consultaFechar = onCall(async (req) => {
    const uid = login(req);
    await fecharConsultas(uid, req.data && req.data.tel, 'nao_entregue');
    return { ok: true };
  });

  // ---------- pedidos do cliente: SAIR e APAGAR MEUS DADOS ----------
  async function apagarCliente(tel) {
    const n = W.normTel(tel); if (!n) return false;
    const vs = [...new Set(W.variacoes(n))];
    const docs = await db.getAll(...vs.map((v) => db.doc(`clientes/${v}`)));
    // moradores de rua ligados ao nome e aos endereços desse cliente
    for (const x of docs) {
      const c = x.data(); if (!c) continue;
      const nk = chaveNome(c.nome);
      for (const e of c.enderecos || []) {
        const la = e.lat != null ? e.lat : e.mLat, lo = e.lat != null ? e.lng : e.mLng;
        const id = chaveRuaReg(e.end, la, lo); if (!id || !nk) continue;
        const ref = db.doc(`ruas/${id}`);
        await db.runTransaction(async (t) => { const v = (await t.get(ref)).data(); if (!v) return; t.set(ref, { moradores: (v.moradores || []).filter((m) => m.chave !== nk) }, { merge: true }); }).catch(() => {});
      }
    }
    const b = db.batch();
    vs.forEach((v) => { b.delete(db.doc(`clientes/${v}`)); b.delete(db.doc(`contatos/${v}`)); b.delete(db.doc(`janelas/${v}`)); });
    await b.commit();
    for (const grupo of [vs.slice(0, 10)]) {
      const ms = await db.collectionGroup('mensagens').where('tel', 'in', grupo).limit(500).get();
      for (let i = 0; i < ms.docs.length; i += 400) { const bb = db.batch(); ms.docs.slice(i, i + 400).forEach((x) => bb.delete(x.ref)); await bb.commit(); }
    }
    return true;
  }
  async function naoQuerMensagem(tel) {
    const vs = W.variacoes(W.normTel(tel) || ''); if (!vs.length) return false;
    const docs = await db.getAll(...vs.map((v) => db.doc(`optout/${v}`)));
    return docs.some((x) => x.exists);
  }
  async function marcarOptout(tel, sim) {
    const n = W.normTel(tel); if (!n) return;
    const ref = db.doc(`optout/${n}`);
    if (sim) await ref.set({ em: Date.now() }); else await ref.delete();
  }

  const clienteLembrar = onCall(async (req) => {
    login(req);
    const d = req.data || {};
    const lat = num(d.lat), lng = num(d.lng);
    const mla = num(d.motoLat), mln = num(d.motoLng);
    await lembrar(d.tel, { nome: d.nome, end: d.end, tipo: d.tipo, compra: !!d.compra, ...(lat != null && lng != null && d.confirmada ? { lat, lng, fonte: 'app' } : {}), ...(mla != null && mln != null ? { moto: { lat: mla, lng: mln } } : {}), corrigida: !!d.corrigida });
    if (d.compra) {
      fecharConsultas(req.auth.uid, d.tel, 'entregue').catch(() => {});
      let pl = d.confirmada ? lat : null, pg = d.confirmada ? lng : null;
      if (pl == null && mla != null) { pl = mla; pg = mln; }
      if (pl == null || pg == null) { const c = await buscar(d.tel); const e = c && (c.enderecos || []).find((x) => x.lat != null && chaveEnd(x.end) === chaveEnd(d.end)); if (e) { pl = e.lat; pg = e.lng; } }
      await registrarDemanda(d.tel, pl, pg, d.tipo).catch(() => {});
    }
    return { ok: true };
  });

  // ---------- lojas ----------
  const novoCodigo = () => crypto.randomBytes(8).toString('hex').toUpperCase().replace(/[01]/g, 'K').slice(0, 8);
  async function qrDoDia(ref, loja) {
    const h = hojeBR();
    if (loja.qr && loja.qr.dia === h) return loja.qr.codigo;
    const c = novoCodigo();
    await db.doc(`qrs/${c}`).set({ lojaId: ref.id, dia: h });
    await ref.update({ qr: { codigo: c, dia: h } });
    return c;
  }

  const lojaCriar = onCall(async (req) => {
    const uid = login(req);
    const d = req.data || {};
    const nome = txt(d.nome, 60);
    if (!nome) throw new HttpsError('invalid-argument', 'Informe o nome da loja.');
    const lat = num(d.lat), lng = num(d.lng);
    if (lat == null || lng == null) throw new HttpsError('invalid-argument', 'Marque o endereço da loja no mapa.');
    const minhas = (await db.collection('lojas').where('dono', '==', uid).count().get()).data().count;
    if (minhas >= 10) throw new HttpsError('resource-exhausted', 'Limite de lojas atingido.');
    const ref = db.collection('lojas').doc();
    await ref.set({
      nome, endereco: txt(d.endereco, 140), local: { lat, lng }, dono: uid, membros: [uid], criado: FV.serverTimestamp(),
      taxas: { raios: [{ km: 3, valor: 7 }, { km: 5, valor: 10 }, { km: 8, valor: 14 }], areas: [], repasse: 100 },
      impressao: { logo: true, numGrande: true, motoboy: true, endereco: true, itens: false, pagamento: true, qr: true, copias: 1, auto: true, papel: 80, rodape: 'Obrigado pela preferência!' },
      seq: 0,
    });
    return { id: ref.id };
  });

  const lojaQr = onCall(async (req) => {
    const uid = login(req);
    const { ref, loja } = await membro(uid, req.data && req.data.lojaId);
    return { codigo: await qrDoDia(ref, loja), dia: hojeBR() };
  });

  // Motoboy lê o QR do dia e entra no quadro da loja
  const lojaEntrar = onCall(async (req) => {
    const uid = login(req);
    const c = txt(req.data && req.data.codigo, 80).toUpperCase().replace(/.*[?&]C=/, '').replace(/[^A-Z0-9]/g, '').slice(0, 8);
    const q = c ? await db.doc(`qrs/${c}`).get() : null;
    if (!q || !q.exists || q.data().dia !== hojeBR()) throw new HttpsError('not-found', 'QR Code inválido ou de outro dia. Leia o QR de hoje no balcão.');
    const lojaId = q.data().lojaId;
    const loja = (await db.doc(`lojas/${lojaId}`).get()).data() || {};
    const nome = await nomeDe(uid);
    await db.doc(`lojas/${lojaId}/motoboys/${uid}`).set({ nome, dia: hojeBR(), entrada: FV.serverTimestamp(), status: 'loja', ativo: true }, { merge: true });
    await db.doc(`usuarios/${uid}`).set({ lojaAtual: { id: lojaId, nome: loja.nome || '', dia: hojeBR() } }, { merge: true });
    return { lojaId, nome: loja.nome || '' };
  });

  const lojaSair = onCall(async (req) => {
    const uid = login(req);
    const u = (await db.doc(`usuarios/${uid}`).get()).data() || {};
    if (u.lojaAtual && u.lojaAtual.id) await db.doc(`lojas/${u.lojaAtual.id}/motoboys/${uid}`).set({ ativo: false, status: 'saiu' }, { merge: true });
    await db.doc(`usuarios/${uid}`).set({ lojaAtual: FV.delete() }, { merge: true });
    return { ok: true };
  });

  // Pedido novo (manual no painel ou vindo de integração)
  const lojaPedido = onCall(async (req) => {
    const uid = login(req);
    const { ref, loja } = await membro(uid, req.data && req.data.lojaId);
    if (loja.bloqueada && !ehAdmin(uid)) throw new HttpsError('permission-denied', 'Loja bloqueada. Fale com o Motool pelo Instagram @motool.app.');
    const p = (req.data && req.data.pedido) || {};
    const tel = W.normTel(p.tel) || '';
    let lat = num(p.lat), lng = num(p.lng), locVerificada = false, locEm = null;
    const end = txt(p.end, 160);
    if (tel) {
      const c = await buscar(tel);
      const k = chaveEnd(end);
      const e = c && (c.enderecos || []).find((x) => locValida(x) && (!k || chaveEnd(x.end) === k));
      if (e) { lat = e.lat; lng = e.lng; locVerificada = true; locEm = e.locEm; }
    }
    const numero = await db.runTransaction(async (t) => {
      const s = ((await t.get(ref)).data().seq || 0) + 1;
      t.update(ref, { seq: s });
      return s;
    });
    const doc = {
      num: txt(p.num, 20) || String(numero), origem: txt(p.origem, 20) || 'manual',
      cliente: txt(p.cliente, 60), tel, end, ref: txt(p.ref, 100), bairro: txt(p.bairro, 60),
      lat, lng, locVerificada, locEm, taxa: num(p.taxa) || 0, area: txt(p.area, 40),
      pagamento: txt(p.pagamento, 30), total: num(p.total), troco: num(p.troco), itens: txt(p.itens, 600), nf: txt(p.nf, 30),
      status: 'aguardando', dia: hojeBR(), criado: FV.serverTimestamp(), por: uid,
    };
    const r = await ref.collection('pedidos').add(doc);
    if (tel) await lembrar(tel, { nome: doc.cliente, end }).catch(() => {});
    if (aoPedido && tel) await aoPedido(ref, { ...doc, tel }).catch((e) => console.warn('crm', e.message));
    return { id: r.id, locVerificada, lat, lng };
  });

  // Envia o pedido para o motoboy: toca no app dele
  const lojaEnviar = onCall(async (req) => {
    const uid = login(req);
    const d = req.data || {};
    const { ref, loja } = await membro(uid, d.lojaId);
    const mb = txt(d.motoboy, 60);
    const mdoc = await ref.collection('motoboys').doc(mb).get();
    if (!mdoc.exists || mdoc.data().ativo !== true || mdoc.data().dia !== hojeBR()) throw new HttpsError('failed-precondition', 'Esse motoboy não está no quadro hoje.');
    const pref = ref.collection('pedidos').doc(txt(d.pedidoId, 40) || '-');
    const p = (await pref.get()).data();
    if (!p) throw new HttpsError('not-found', 'Pedido não encontrado.');
    if (p.status === 'entregue') throw new HttpsError('failed-precondition', 'Esse pedido já foi entregue.');
    const antigo = p.motoboy && p.motoboy !== mb ? p.motoboy : null;
    const lote = db.batch();
    lote.update(pref, { status: 'enviado', motoboy: mb, motoboyNome: mdoc.data().nome || '', enviadoEm: FV.serverTimestamp() });
    if (!mdoc.data().teste) lote.set(db.doc(`usuarios/${mb}/chamados/${pref.id}`), {
      lojaId: ref.id, lojaNome: loja.nome || '', pedidoId: pref.id, num: p.num, cliente: p.cliente || '', tel: p.tel || '',
      end: p.end || '', ref: p.ref || '', lat: p.lat, lng: p.lng, locVerificada: !!p.locVerificada, taxa: p.taxa || 0,
      pagamento: p.pagamento || '', troco: p.troco, visto: false, cancelado: false, em: FV.serverTimestamp(),
    });
    if (antigo && !String(antigo).startsWith('teste-')) lote.set(db.doc(`usuarios/${antigo}/chamados/${pref.id}`), { cancelado: true, visto: false, em: FV.serverTimestamp() }, { merge: true });
    await lote.commit();
    await Promise.all([
      push(mb, { tipo: 'pedido', loja: loja.nome || '', num: p.num, end: p.end || '', pedidoId: pref.id }),
      antigo ? push(antigo, { tipo: 'cancelado', loja: loja.nome || '', num: p.num, pedidoId: pref.id }) : null,
    ]);
    return { ok: true };
  });

  // Loja devolve o pedido para "aguardando" (tira do motoboy)
  const lojaDevolver = onCall(async (req) => {
    const uid = login(req);
    const d = req.data || {};
    const { ref } = await membro(uid, d.lojaId);
    const pref = ref.collection('pedidos').doc(txt(d.pedidoId, 40) || '-');
    const p = (await pref.get()).data();
    if (!p) throw new HttpsError('not-found', 'Pedido não encontrado.');
    const lote = db.batch();
    lote.update(pref, { status: 'aguardando', motoboy: FV.delete(), motoboyNome: FV.delete() });
    if (p.motoboy && !String(p.motoboy).startsWith('teste-')) lote.set(db.doc(`usuarios/${p.motoboy}/chamados/${pref.id}`), { cancelado: true, visto: false, em: FV.serverTimestamp() }, { merge: true });
    await lote.commit();
    if (p.motoboy) await push(p.motoboy, { tipo: 'cancelado', num: p.num, pedidoId: pref.id });
    return { ok: true };
  });

  // Motoboy atualiza o pedido: aceito, em rota, entregue
  const pedidoStatus = onCall(async (req) => {
    const uid = login(req);
    const d = req.data || {};
    const st = txt(d.status, 20);
    if (!STATUS_MOTOBOY.includes(st)) throw new HttpsError('invalid-argument', 'Status inválido.');
    const lojaRef = db.doc(`lojas/${txt(d.lojaId, 40) || '-'}`);
    const pref = lojaRef.collection('pedidos').doc(txt(d.pedidoId, 40) || '-');
    const p = (await pref.get()).data();
    if (!p || p.motoboy !== uid) throw new HttpsError('permission-denied', 'Esse pedido não é seu.');
    const up = { status: st, [`${st}Em`]: FV.serverTimestamp() };
    await pref.update(up);
    const mst = st === 'entregue' ? 'voltando' : 'rota';
    await lojaRef.collection('motoboys').doc(uid).set({ status: mst, ultimo: FV.serverTimestamp() }, { merge: true });
    if (st === 'entregue' && p.lat != null) { const lj = (await lojaRef.get()).data() || {}; await registrarDemanda(p.tel || pref.id, p.lat, p.lng, lj.tipo || 'Restaurante').catch(() => {}); }
    if (st === 'entregue' && p.tel && d.lat != null && d.confirmada) await lembrar(p.tel, { end: p.end, lat: num(d.lat), lng: num(d.lng), fonte: 'entrega' }).catch(() => {});
    else if (st === 'entregue' && p.tel && num(d.motoLat) != null) await lembrar(p.tel, { end: p.end, moto: { lat: num(d.motoLat), lng: num(d.motoLng) } }).catch(() => {});
    return { ok: true };
  });

  // Motoboy voltou para a loja (entra de novo na fila da vez)
  const motoboyNaLoja = onCall(async (req) => {
    const uid = login(req);
    const u = (await db.doc(`usuarios/${uid}`).get()).data() || {};
    if (!u.lojaAtual || u.lojaAtual.dia !== hojeBR()) return { ok: false };
    await db.doc(`lojas/${u.lojaAtual.id}/motoboys/${uid}`).set({ status: 'loja', chegou: FV.serverTimestamp() }, { merge: true });
    return { ok: true };
  });

  // Modo teste (só admin): motoboys simulados e ações por eles
  const lojaTeste = onCall(async (req) => {
    const uid = login(req);
    if (!ehAdmin(uid)) throw new HttpsError('permission-denied', 'Só o admin usa o modo teste.');
    const d = req.data || {};
    const { ref } = await membro(uid, d.lojaId);
    if (d.acao === 'motoboy') {
      const n = (await ref.collection('motoboys').where('dia', '==', hojeBR()).get()).docs.filter((x) => x.data().teste).length + 1;
      const id = 'teste-' + crypto.randomBytes(4).toString('hex');
      await ref.collection('motoboys').doc(id).set({ nome: `Teste ${n}`, teste: true, dia: hojeBR(), entrada: FV.serverTimestamp(), status: 'loja', ativo: true });
      return { id };
    }
    if (d.acao === 'remover') {
      const id = txt(d.motoboy, 60);
      if (!id.startsWith('teste-')) throw new HttpsError('invalid-argument', 'Só dá para remover motoboy de teste.');
      await ref.collection('motoboys').doc(id).set({ ativo: false, status: 'saiu' }, { merge: true });
      return { ok: true };
    }
    if (d.acao === 'status') {
      const st = txt(d.status, 20);
      if (!STATUS_MOTOBOY.includes(st)) throw new HttpsError('invalid-argument', 'Status inválido.');
      const pref = ref.collection('pedidos').doc(txt(d.pedidoId, 40) || '-');
      const p = (await pref.get()).data();
      if (!p || !String(p.motoboy || '').startsWith('teste-')) throw new HttpsError('failed-precondition', 'Esse pedido não está com um motoboy de teste.');
      await pref.update({ status: st, [`${st}Em`]: FV.serverTimestamp() });
      await ref.collection('motoboys').doc(p.motoboy).set({ status: st === 'entregue' ? 'loja' : 'rota', ultimo: FV.serverTimestamp(), ...(st === 'entregue' ? { chegou: FV.serverTimestamp() } : {}) }, { merge: true });
      return { ok: true };
    }
    throw new HttpsError('invalid-argument', 'Ação inválida.');
  });
  // ---------- anúncio premiado (AdMob): assistir vale crédito ----------
  // Regras em config/anuncios: porCredito (anúncios por 1 crédito), limiteDia (créditos por dia), ativo.
  const anuncioAssistido = onCall(async (req) => {
    const uid = login(req);
    const cfg = Object.assign({ porCredito: 1, limiteDia: 3, ativo: false }, (await db.doc('config/anuncios').get()).data() || {});
    if (!cfg.ativo) throw new HttpsError('failed-precondition', 'Anúncios desligados no momento.');
    const ref = db.doc(`usuarios/${uid}`); const dia = hojeBR();
    return db.runTransaction(async (t) => {
      const u = (await t.get(ref)).data() || {};
      let a = u.anuncios && u.anuncios.dia === dia ? u.anuncios : { dia, vistos: 0, creditos: 0, ultimo: 0 };
      if (Date.now() - (a.ultimo || 0) < 20000) throw new HttpsError('resource-exhausted', 'Aguarde um pouco antes do próximo anúncio.');
      if (a.creditos >= cfg.limiteDia) return { ok: false, limite: true, creditosHoje: a.creditos, limiteDia: cfg.limiteDia };
      a = { ...a, vistos: a.vistos + 1, ultimo: Date.now() };
      let ganhou = 0;
      if (a.vistos % cfg.porCredito === 0) { ganhou = 1; a.creditos += 1; }
      t.set(ref, { anuncios: a, ...(ganhou ? { creditos: FV.increment(1) } : {}) }, { merge: true });
      return { ok: true, ganhou, faltam: ganhou ? cfg.porCredito : cfg.porCredito - (a.vistos % cfg.porCredito), creditosHoje: a.creditos, limiteDia: cfg.limiteDia, saldo: (u.creditos || 0) + ganhou };
    });
  });

  // ---------- admin: base de clientes ----------
  const clientesAdmin = onCall({ timeoutSeconds: 120, memory: '512MiB' }, async (req) => {
    const uid = login(req); if (!ehAdmin(uid)) throw new HttpsError('permission-denied', 'Só admin.');
    const mesAt = hojeBR().slice(0, 7);
    const [cs, rs] = await Promise.all([db.collection('clientes').limit(5000).get(), db.collection('ruas').limit(2000).get()]);
    const lista = cs.docs.map((x) => {
      const c = x.data(); const ends = c.enderecos || [];
      const loc = ends.find((e) => e.lat != null && !e.preferirMoto) ? 'cliente' : ends.find((e) => e.mLat != null) ? 'motoboy' : '';
      return { id: x.id, tel: c.tel || x.id, nome: c.nome || '', end: c.ultimoEnd || (ends[0] && ends[0].end) || '', ultima: c.ultimaCompra || 0,
        tags: Object.values(c.tags || {}).map((t) => ({ nome: t.nome, total: t.total || 0, mes: (t.meses || {})[mesAt] || 0 })),
        compras: Object.values(c.tags || {}).reduce((a, t) => a + (t.total || 0), 0), nEnd: ends.length, loc,
        ends: ends.map((e) => ({ end: e.end || '', loc: e.preferirMoto && e.mLat != null ? 'motoboy' : e.lat != null ? 'cliente' : e.mLat != null ? 'motoboy' : '', usado: e.usadoEm || 0 })) };
    });
    rs.docs.forEach((x) => { const r = x.data(); (r.moradores || []).forEach((m) => lista.push({ ruaId: x.id, chave: m.chave, tel: '', nome: m.nome, end: r.rua || '', ultima: m.usado || m.em || 0,
      tags: m.tipo ? [{ nome: m.tipo, total: m.n || 1, mes: 0 }] : [], compras: m.n || 1, nEnd: 1, loc: m.fonte || 'motoboy' })); });
    lista.sort((a, b) => b.ultima - a.ultima);
    return { clientes: juntarClientes(lista) };
  });

  // Junta o mesmo cliente que aparece mais de uma vez: telefone gravado de jeitos diferentes
  // (com 55, sem o 9) e quem foi salvo também pelo nome + rua na mesma entrega.
  const chaveTel = (t) => { let d = String(t || '').replace(/\D/g, ''); if (d.length >= 12 && d.startsWith('55')) d = d.slice(2);
    if (d.length === 11 && d[2] === '9') d = d.slice(0, 2) + d.slice(3); return d; };
  const chaveRuaTxt = (r) => chaveEnd(String(r || '').split(/[,\-–(]/)[0].replace(/\b(da|das|de|do|dos|e)\b/gi, ' ')).replace(/\d+/g, '');
  function juntarClientes(lista) {
    const porTel = new Map(), semTel = [];
    for (const c of lista) {
      if (!c.tel) { semTel.push(c); continue; }
      const k = chaveTel(c.tel); const o = porTel.get(k);
      if (!o) { porTel.set(k, { ...c, ids: [c.id], ends: [...(c.ends || [])], tags: (c.tags || []).map((t) => ({ ...t })) }); continue; }
      o.ids.push(c.id);
      if (String(c.tel).length > String(o.tel).length) o.tel = c.tel;
      if ((c.nome || '').length > (o.nome || '').length) o.nome = c.nome;
      if (c.ultima > o.ultima) { o.ultima = c.ultima; if (c.end) o.end = c.end; }
      o.compras += c.compras || 0; o.loc = o.loc === 'cliente' || c.loc === 'cliente' ? 'cliente' : (o.loc || c.loc);
      for (const e of c.ends || []) if (!o.ends.some((x) => chaveRuaTxt(x.end) === chaveRuaTxt(e.end))) o.ends.push(e);
      for (const t of c.tags || []) { const x = o.tags.find((y) => chaveNome(y.nome) === chaveNome(t.nome)); if (x) { x.total += t.total; x.mes += t.mes; } else o.tags.push({ ...t }); }
    }
    const comTel = [...porTel.values()];
    for (const c of comTel) { c.nEnd = c.ends.length; const d = String(c.tel).replace(/\D/g, ''); c.tel = d.length >= 12 && d.startsWith('55') ? d.slice(2) : d; }
    const vistos = new Map(); const sobra = [];
    for (const m of semTel) {
      const fn = fonetico(m.nome).split(' ')[0], rk = chaveRuaTxt(m.end);
      // já existe com telefone, mesmo nome e mesma rua: é a mesma pessoa
      if (comTel.some((c) => fonetico(c.nome).split(' ')[0] === fn && [c.end, ...c.ends.map((e) => e.end)].some((e) => chaveRuaTxt(e) === rk))) continue;
      const k = fonetico(m.nome) + '|' + rk; const o = vistos.get(k);
      if (o) { o.compras += m.compras || 0; o.ultima = Math.max(o.ultima, m.ultima); continue; }
      const n = { ...m }; vistos.set(k, n); sobra.push(n);
    }
    return comTel.concat(sobra).sort((a, b) => b.ultima - a.ultima);
  }

  // ---------- admin: editar cliente (nome, tags, endereços) ----------
  const clienteEditar = onCall(async (req) => {
    const uid = login(req); if (!ehAdmin(uid)) throw new HttpsError('permission-denied', 'Só admin.');
    const d = req.data || {}; const mes = hojeBR().slice(0, 7);
    if (d.ruaId) {
      const ref = db.doc(`ruas/${String(d.ruaId).replace(/[^a-z0-9_.-]/gi, '')}`);
      await db.runTransaction(async (t) => {
        const v = (await t.get(ref)).data() || {}; let ms = v.moradores || [];
        if (d.apagar) ms = ms.filter((m) => m.chave !== d.chave);
        else ms = ms.map((m) => m.chave !== d.chave ? m : { ...m, ...(d.nome ? { nome: txt(d.nome, 60) } : {}), ...(d.tipo !== undefined ? { tipo: txt(d.tipo, 30) } : {}) });
        t.set(ref, { moradores: ms }, { merge: true });
      });
      return { ok: true };
    }
    const ids = (Array.isArray(d.ids) ? d.ids : [d.tel]).map((x) => String(x || '').replace(/\D/g, '')).filter((x) => x.length >= 10).slice(0, 5);
    if (!ids.length) throw new HttpsError('invalid-argument', 'Telefone inválido.');
    for (const id of ids) {
      const ref = db.doc(`clientes/${id}`);
      if (d.apagar) { await ref.delete(); continue; }
      await db.runTransaction(async (t) => {
        const v = (await t.get(ref)).data(); if (!v) return;
        const up = {}; if (d.nome) up.nome = txt(d.nome, 60);
        if (Array.isArray(d.tags)) {
          const ant = v.tags || {}; const novas = {};
          d.tags.slice(0, 10).forEach((nm) => { const k = chaveEnd(nm).slice(0, 20); if (k) novas[k] = ant[k] || { nome: txt(nm, 30), total: 1, meses: { [mes]: 1 } }; });
          up.tags = novas;
        }
        if (typeof d.rmEnd === 'string') up.enderecos = (v.enderecos || []).filter((e) => (e.end || '') !== d.rmEnd);
        t.update(ref, up);
      });
    }
    return { ok: true };
  });

  // ---------- moradores por rua: sem telefone, o "uid" é rua + nome ----------
  const chaveNome = (n) => String(n || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
  const chaveRuaReg = (rua, lat, lng) => {
    const k = chaveEnd(String(rua || '').split(/[,\-–(]/)[0].replace(/\b(da|das|de|do|dos|e)\b/gi, ' ')).replace(/\d+/g, '');
    if (!k || k.length < 4 || lat == null || lng == null) return null;
    return (k.slice(0, 50) + '_' + (Math.round(lat / 0.05) * 0.05).toFixed(2) + '_' + (Math.round(lng / 0.05) * 0.05).toFixed(2)).replace(/[^a-z0-9_.-]/gi, '');
  };
  // Nome "parecido": Thamires = Tamires, Kauã = Cauã, Luiz = Luis, Rafaella = Rafaela
  const fonetico = (n) => chaveNome(n).replace(/th/g, 't').replace(/ph/g, 'f').replace(/y/g, 'i').replace(/w/g, 'v').replace(/k/g, 'c')
    .replace(/qu/g, 'c').replace(/ç/g, 's').replace(/ss/g, 's').replace(/([aeiou])z/g, '$1s').replace(/z\b/g, 's').replace(/\bh/g, '')
    .replace(/([^lnc])h/g, '$1').replace(/(.)\1+/g, '$1').replace(/ce/g, 'se').replace(/ci/g, 'si').replace(/ge/g, 'je').replace(/gi/g, 'ji');
  function lev(a, b) {
    if (Math.abs(a.length - b.length) > 2) return 9;
    let v = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) { const w = [i]; for (let j = 1; j <= b.length; j++) w[j] = Math.min(v[j] + 1, w[j - 1] + 1, v[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); v = w; }
    return v[b.length];
  }
  function acharMorador(lista, nome) {
    const n = chaveNome(nome); if (!n) return null;
    const unico = (f) => { const r = lista.filter(f); return r.length === 1 ? r[0] : null; };
    const ex = lista.find((m) => m.chave === n); if (ex) return ex;
    const f = fonetico(n), f1 = f.split(' ')[0];
    const fm = (m) => fonetico(m.chave);
    return unico((m) => fm(m) === f)
      || unico((m) => fm(m).split(' ')[0] === f1)
      || unico((m) => { const o = fm(m).split(' ')[0]; return f1.length >= 4 && lev(o, f1) <= (f1.length >= 7 ? 2 : 1); });
  }
  const ruaBuscar = onCall(async (req) => {
    const uid = login(req);
    const d = req.data || {};
    if (!chaveNome(d.nome)) return { achou: false };
    await controleBusca(uid);
    const la0 = num(d.lat), lo0 = num(d.lng);
    const ids = [...new Set([[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]
      .map(([a, b]) => la0 == null ? null : chaveRuaReg(d.rua, la0 + a * 0.05, lo0 + b * 0.05)).filter(Boolean))];
    if (!ids.length) return { achou: false };
    const docs = await db.getAll(...ids.map((i) => db.doc(`ruas/${i}`)));
    const lista = docs.flatMap((x) => (x.data() || {}).moradores || []);
    const m = acharMorador(lista, d.nome);
    const okLoc = !!(m && m.lat != null && Date.now() - (m.em || 0) <= VALIDADE_LOC);
    await db.collection('consultas').add({ uid, tel: '', rua: txt(d.rua, 80), nome: txt(d.nome, 40), tipo: 'rua', achou: !!m, comLoc: okLoc, fechada: true, em: Date.now() }).catch(() => {});
    if (!okLoc) return { achou: false, moradores: lista.length };
    return { achou: true, nome: m.nome, lat: m.lat, lng: m.lng, fonte: m.fonte, em: m.em, moradores: lista.length };
  });
  const ruaLembrar = onCall(async (req) => { login(req); return lembrarRua(req.data || {}); });
  async function lembrarRua(d) {
    const id = chaveRuaReg(d.rua, num(d.lat), num(d.lng)); const n = chaveNome(d.nome);
    const la = num(d.locLat), lo = num(d.locLng);
    if (!id || !n || la == null || lo == null) return { ok: false };
    const ref = db.doc(`ruas/${id}`);
    await db.runTransaction(async (t) => {
      const v = (await t.get(ref)).data() || {};
      const lista = (v.moradores || []).filter((m) => m.chave !== n);
      const ant = (v.moradores || []).find((m) => m.chave === n);
      const fonte = d.fonte === 'cliente' ? 'cliente' : 'motoboy';
      // a localização mandada pelo cliente não é trocada pela do entregador
      const fica = !d.corrigida && ant && ant.fonte === 'cliente' && fonte === 'motoboy' && Date.now() - (ant.em || 0) < VALIDADE_LOC ? ant : null;
      const extra = { n: ((ant && ant.n) || 0) + 1, ...(d.tipo ? { tipo: txt(d.tipo, 30) } : (ant && ant.tipo ? { tipo: ant.tipo } : {})) };
      lista.unshift(fica ? { ...ant, ...extra, usado: Date.now() } : { nome: txt(d.nome, 60), chave: n, lat: la, lng: lo, fonte, em: Date.now(), usado: Date.now(), ...extra });
      t.set(ref, { rua: txt(d.rua, 120), moradores: lista.slice(0, 60), atualizado: FV.serverTimestamp() }, { merge: true });
    });
    return { ok: true };
  }

  // ---------- velocidade por rua (anônimo: só rua, região de ~5 km, distância, tempo e hora) ----------
  const velocidadeRegistrar = onCall(async (req) => {
    login(req);
    const tr = Array.isArray(req.data && req.data.trechos) ? req.data.trechos.slice(0, 20) : [];
    const lote = db.batch(); let n = 0;
    for (const t of tr) {
      const rua = txt(t.rua, 80), m = num(t.m), sg = num(t.s), la = num(t.lat), lo = num(t.lng), h = Math.max(0, Math.min(23, Math.round(num(t.h) || 0)));
      if (!rua || !(m >= 80) || !(sg >= 8) || m / sg > 34 || la == null || lo == null) continue;
      const rla = Math.round(la / 0.05) * 0.05, rlo = Math.round(lo / 0.05) * 0.05;
      const id = (chaveEnd(rua) || 'rua').slice(0, 60) + '_' + rla.toFixed(2) + '_' + rlo.toFixed(2);
      lote.set(db.doc(`velocidade/${id.replace(/[^a-z0-9_.-]/gi, '')}`), {
        rua, lat: rla, lng: rlo, m: FV.increment(m), s: FV.increment(sg), n: FV.increment(1),
        horas: { [h]: { m: FV.increment(m), s: FV.increment(sg) } }, atualizado: FV.serverTimestamp(),
      }, { merge: true });
      n++;
    }
    if (n) await lote.commit();
    return { ok: true, gravados: n };
  });
  const velocidadeRuas = onCall(async (req) => {
    const uid = login(req);
    if (!ehAdmin(uid)) throw new HttpsError('permission-denied', 'Só o admin vê a velocidade por rua.');
    const q = await db.collection('velocidade').orderBy('n', 'desc').limit(300).get();
    return { ruas: q.docs.map((x) => { const v = x.data(); return { rua: v.rua, lat: v.lat, lng: v.lng, km: Math.round(v.m / 100) / 10, kmh: v.s ? Math.round((v.m / v.s) * 3.6 * 10) / 10 : 0, n: v.n || 0,
      horas: Object.fromEntries(Object.entries(v.horas || {}).map(([h, o]) => [h, o.s ? Math.round((o.m / o.s) * 3.6) : 0])) }; }) };
  });
  // ---------- velocidade por trecho (~120 m), anônima: só o traçado, distância, tempo em movimento e hora ----------
  const velocidadeTrechos = onCall(async (req) => {
    login(req);
    const tr = Array.isArray(req.data && req.data.trechos) ? req.data.trechos.slice(0, 30) : [];
    const lote = db.batch(); let n = 0; const vistos = new Set();
    for (const t of tr) {
      const a = Array.isArray(t.a) ? t.a.map(num) : [], b = Array.isArray(t.b) ? t.b.map(num) : [];
      const m = num(t.m), sg = num(t.s), h = Math.max(0, Math.min(23, Math.round(num(t.h) || 0)));
      if (a.length !== 2 || b.length !== 2 || a.concat(b).some((x) => x == null) || !(m >= 60 && m <= 400) || !(sg >= 3) || m / sg > 34) continue;
      const mla = (a[0] + b[0]) / 2, mlo = (a[1] + b[1]) / 2;
      const id = 't' + Math.round(mla / 0.001) + '_' + Math.round(mlo / 0.001);
      if (vistos.has(id)) continue; vistos.add(id);
      lote.set(db.doc(`trechos/${id}`), {
        a, b, rua: txt(t.rua, 80), m: FV.increment(m), s: FV.increment(sg), n: FV.increment(1),
        horas: { [h]: { m: FV.increment(m), s: FV.increment(sg), n: FV.increment(1) } }, atualizado: FV.serverTimestamp(),
      }, { merge: true });
      n++;
    }
    if (n) await lote.commit();
    return { ok: true, gravados: n };
  });
  const velocidadeMapa = onCall(async (req) => {
    const uid = login(req);
    if (!ehAdmin(uid)) throw new HttpsError('permission-denied', 'Só o admin vê a velocidade.');
    const q = await db.collection('trechos').orderBy('n', 'desc').limit(5000).get();
    return { trechos: q.docs.map((x) => { const v = x.data(); const ns = v.n || 1;
      return { a: v.a, b: v.b, rua: v.rua || '', n: v.n || 0, m: Math.round(v.m / ns), seg: Math.round((v.s / ns) * 10) / 10, kmh: v.s ? Math.round((v.m / v.s) * 3.6 * 10) / 10 : 0,
        horas: Object.fromEntries(Object.entries(v.horas || {}).map(([hh, o]) => [hh, o.s ? Math.round((o.m / o.s) * 3.6) : 0])) }; }) };
  });
  const souAdmin = onCall(async (req) => ({ admin: ehAdmin(login(req)) }));

  // ---------- admin: registro de consultas e busca travada ----------
  const adminConsultas = onCall(async (req) => {
    const uid = login(req); if (!ehAdmin(uid)) throw new HttpsError('permission-denied', 'Só admin.');
    const d = req.data || {};
    let q = db.collection('consultas');
    if (d.tel) q = q.where('tel', '==', W.normTel(d.tel) || txt(d.tel, 20));
    else if (d.uid) q = q.where('uid', '==', txt(d.uid, 60));
    const r = await q.orderBy('em', 'desc').limit(200).get();
    const alertas = await db.collection('alertas').where('visto', '==', false).limit(50).get();
    return { consultas: r.docs.map((x) => x.data()), alertas: alertas.docs.map((x) => ({ id: x.id, ...x.data() })) };
  });
  const adminBusca = onCall(async (req) => {
    const uid = login(req); if (!ehAdmin(uid)) throw new HttpsError('permission-denied', 'Só admin.');
    const d = req.data || {}; const alvo = txt(d.uid, 60); if (!alvo) throw new HttpsError('invalid-argument', 'Informe a conta.');
    if (d.acao === 'liberar') await db.doc(`usuarios/${alvo}`).set({ buscaTravada: FV.delete() }, { merge: true });
    else if (d.acao === 'travar') await db.doc(`usuarios/${alvo}`).set({ buscaTravada: { em: Date.now(), motivo: 'admin' } }, { merge: true });
    if (d.alerta) await db.doc(`alertas/${txt(d.alerta, 60)}`).set({ visto: true }, { merge: true });
    return { ok: true };
  });

  // ---------- limpeza automática (prazos da política de privacidade) ----------
  async function apagarLotes(q) {
    let total = 0;
    for (let i = 0; i < 20; i++) {
      const r = await q.limit(400).get(); if (r.empty) break;
      const b = db.batch(); r.docs.forEach((x) => b.delete(x.ref)); await b.commit(); total += r.size;
      if (r.size < 400) break;
    }
    return total;
  }
  async function limpeza() {
    const agora = Date.now(), d90 = admin.firestore.Timestamp.fromMillis(agora - 90 * 86400e3);
    const d180 = admin.firestore.Timestamp.fromMillis(agora - VALIDADE_LOC);
    const out = {};
    out.mensagens = await apagarLotes(db.collectionGroup('mensagens').where('em', '<', d90));
    out.localizacoes = await apagarLotes(db.collectionGroup('localizacoes').where('em', '<', d90));
    out.contatos = await apagarLotes(db.collection('contatos').where('em', '<', d90));
    out.wamids = await apagarLotes(db.collection('wamids').where('em', '<', d90));
    out.consultas = await apagarLotes(db.collection('consultas').where('em', '<', agora - 365 * 86400e3));
    out.buscas = await apagarLotes(db.collection('buscas').where('em', '<', admin.firestore.Timestamp.fromMillis(agora - 7 * 86400e3)));
    out.clientes = await apagarLotes(db.collection('clientes').where('atualizado', '<', d180));
    // moradores de rua sem uso há 180 dias
    const rs = await db.collection('ruas').where('atualizado', '<', d180).limit(500).get();
    for (const x of rs.docs) {
      const ms = (x.data().moradores || []).filter((m) => (m.usado || m.em || 0) > agora - VALIDADE_LOC);
      if (ms.length) await x.ref.set({ moradores: ms }, { merge: true }); else await x.ref.delete();
    }
    out.ruas = rs.size;
    return out;
  }

  return {
    fns: { clienteBuscar, clienteLembrar, consultaFechar, adminConsultas, adminBusca, lojaCriar, lojaQr, lojaEntrar, lojaSair, lojaPedido, lojaEnviar, lojaDevolver, pedidoStatus, motoboyNaLoja, lojaTeste, souAdmin, salvarPush, demandaMapa, velocidadeRegistrar, velocidadeRuas, velocidadeTrechos, velocidadeMapa, ruaBuscar, ruaLembrar, clientesAdmin, anuncioAssistido, clienteEditar },
    setAoPedido: (f) => { aoPedido = f; }, lembrar, lembrarRua, apagarCliente, naoQuerMensagem, marcarOptout, limpeza,
  };
};
module.exports.puras = { hojeBR, chaveEnd, distKm };
