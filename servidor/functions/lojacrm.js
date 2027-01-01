// Loja: CRM de clientes, importação de planilha, créditos de atendimento, funções liga/desliga
// e as telas do admin (Lojas e Segurança). Tudo começa DESLIGADO: só o admin liga por loja.
const { onCall, HttpsError } = require('firebase-functions/v2/https');

const txt = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const num = (v) => (v === '' || v == null || !isFinite(Number(v)) ? null : Number(v));
const FUNCOES = ['atendimento', 'nps', 'crm', 'campanhas', 'importar', 'respostaNumeroErrado'];
const ATEND = ['saiu', 'chegando', 'entregue', 'nps', 'comentario'];
const SEG_CAMPOS = { novoDias: [1, 60], novoDia: [5, 1000], dia: [10, 3000], minuto: [1, 100], horasSuspeita: [1, 24], maxSuspeitas: [1, 500], taxaMin: [0, 1], minParaTaxa: [1, 500] };

// Lê uma data de planilha: 31/12/2026, 2026-12-31, número de série do Excel
function dataPlan(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number' && v > 20000 && v < 80000) return Math.round((v - 25569) * 86400e3);
  const s = String(v).trim();
  let m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/);
  if (m) { const a = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]); const t = Date.UTC(a, Number(m[2]) - 1, Number(m[1]), 12); return isFinite(t) ? t : null; }
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12);
  return null;
}
// Uma linha da planilha vira um cliente do CRM (ou null se não tiver telefone válido)
function linhaCrm(l, normTel) {
  const tel = normTel(l.tel);
  if (!tel) return null;
  const ultimo = dataPlan(l.ultimo);
  const qtd = Math.max(0, Math.min(100000, Math.round(num(l.qtd) || 0)));
  return { tel, nome: txt(l.nome, 60), end: txt(l.end, 160), bairro: txt(l.bairro, 60), ultimo, qtd, gasto: num(l.gasto) };
}

module.exports = (db, FV, W, admins = () => []) => {
  const ehAdmin = (uid) => admins().includes(uid);
  const login = (req) => { if (!req.auth) throw new HttpsError('unauthenticated', 'Entre na sua conta.'); return req.auth.uid; };
  const soAdmin = (req) => { const uid = login(req); if (!ehAdmin(uid)) throw new HttpsError('permission-denied', 'Só admin.'); return uid; };
  async function membro(uid, lojaId) {
    const ref = db.doc(`lojas/${txt(lojaId, 40) || '-'}`);
    const d = await ref.get();
    if (!d.exists || !((d.data().membros || []).includes(uid) || ehAdmin(uid))) throw new HttpsError('permission-denied', 'Sem acesso a esta loja.');
    return { ref, loja: d.data() };
  }
  const ligada = (loja, f) => !!((loja.funcoes || {})[f]);

  // Cada pedido lançado alimenta o CRM da loja (cliente, último pedido, quantas vezes pediu)
  async function crmPedido(lojaRef, p) {
    const tel = W.normTel(p.tel); if (!tel) return;
    const ref = lojaRef.collection('crm').doc(tel);
    await db.runTransaction(async (t) => {
      const sn = await t.get(ref); const c = sn.data() || {};
      const ends = (c.enderecos || []).filter((e) => e && e !== p.end);
      if (p.end) ends.unshift(txt(p.end, 160));
      t.set(ref, {
        tel, nome: txt(p.cliente, 60) || c.nome || '', enderecos: ends.slice(0, 5), ultimo: Date.now(),
        qtd: (c.qtd || 0) + 1, gasto: (c.gasto || 0) + (num(p.total) || 0), origem: c.origem || 'pedido', atualizado: FV.serverTimestamp(),
      }, { merge: true });
      if (!sn.exists) t.set(lojaRef, { crmTotal: FV.increment(1) }, { merge: true });
    });
  }

  // ---------- painel da loja ----------
  const lojaImportar = onCall({ timeoutSeconds: 120 }, async (req) => {
    const uid = login(req);
    const d = req.data || {};
    const { ref, loja } = await membro(uid, d.lojaId);
    if (!ligada(loja, 'importar')) throw new HttpsError('failed-precondition', 'A importação ainda não foi liberada para esta loja.');
    if (!d.aceite) throw new HttpsError('failed-precondition', 'Aceite os termos da importação.');
    const linhas = Array.isArray(d.linhas) ? d.linhas.slice(0, 2000) : [];
    let ok = 0, ruins = 0;
    for (let i = 0; i < linhas.length; i += 400) {
      const b = db.batch();
      for (const l of linhas.slice(i, i + 400)) {
        const c = linhaCrm(l || {}, W.normTel);
        if (!c) { ruins++; continue; }
        b.set(ref.collection('crm').doc(c.tel), {
          tel: c.tel, nome: c.nome, ...(c.end ? { enderecos: FV.arrayUnion(c.end) } : {}), bairro: c.bairro,
          ...(c.ultimo ? { ultimo: c.ultimo } : {}), ...(c.qtd ? { qtd: c.qtd } : {}), ...(c.gasto != null ? { gasto: c.gasto } : {}),
          origem: 'planilha', importadoEm: Date.now(), atualizado: FV.serverTimestamp(),
        }, { merge: true });
        ok++;
      }
      await b.commit();
    }
    await ref.collection('importacoes').add({ por: uid, em: Date.now(), linhas: linhas.length, ok, ruins, arquivo: txt(d.arquivo, 80), aceite: true });
    const total = (await ref.collection('crm').count().get()).data().count;
    await ref.set({ crmTotal: total }, { merge: true });
    return { ok, ruins, total };
  });

  const lojaAtendimento = onCall(async (req) => {
    const uid = login(req);
    const d = req.data || {};
    const { ref } = await membro(uid, d.lojaId);
    const cfg = {};
    for (const k of ATEND) cfg[k] = !!(d.cfg || {})[k];
    await ref.set({ atendimento: cfg }, { merge: true });
    return { ok: true, atendimento: cfg };
  });

  // ---------- admin: lojas ----------
  const adminLojas = onCall({ timeoutSeconds: 60 }, async (req) => {
    soAdmin(req);
    const hoje = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
    const q = await db.collection('lojas').limit(300).get();
    const lojas = await Promise.all(q.docs.map(async (x) => {
      const l = x.data();
      let pedHoje = 0, mbHoje = 0;
      try { pedHoje = (await x.ref.collection('pedidos').where('dia', '==', hoje).count().get()).data().count; } catch (e) { /* sem índice */ }
      try { mbHoje = (await x.ref.collection('motoboys').where('dia', '==', hoje).count().get()).data().count; } catch (e) { /* sem índice */ }
      return {
        id: x.id, nome: l.nome || '', endereco: l.endereco || '', dono: l.dono || '', membros: (l.membros || []).length,
        creditos: l.creditos || 0, funcoes: l.funcoes || {}, bloqueada: !!l.bloqueada, crmTotal: l.crmTotal || 0,
        criado: l.criado && l.criado.toMillis ? l.criado.toMillis() : null, pedHoje, mbHoje, ultPix: l.ultPix || null,
      };
    }));
    return { lojas: lojas.sort((a, b) => b.pedHoje - a.pedHoje || (b.criado || 0) - (a.criado || 0)) };
  });

  const adminLoja = onCall(async (req) => {
    const uid = soAdmin(req);
    const d = req.data || {};
    const ref = db.doc(`lojas/${txt(d.lojaId, 40) || '-'}`);
    const s = await ref.get(); if (!s.exists) throw new HttpsError('not-found', 'Loja não encontrada.');
    if (d.acao === 'funcao') {
      if (!FUNCOES.includes(d.funcao)) throw new HttpsError('invalid-argument', 'Função desconhecida.');
      await ref.set({ funcoes: { [d.funcao]: !!d.valor } }, { merge: true });
    } else if (d.acao === 'creditos') {
      const q = Math.round(num(d.qtd) || 0);
      if (!q || Math.abs(q) > 100000) throw new HttpsError('invalid-argument', 'Quantidade inválida.');
      await db.runTransaction(async (t) => {
        const atual = (await t.get(ref)).data().creditos || 0;
        if (atual + q < 0) throw new HttpsError('failed-precondition', 'O saldo ficaria negativo.');
        t.set(ref, { creditos: atual + q, ...(q > 0 ? { ultPix: Date.now() } : {}) }, { merge: true });
        t.set(ref.collection('creditos').doc(), { qtd: q, saldo: atual + q, motivo: txt(d.motivo, 80) || (q > 0 ? 'Recarga' : 'Ajuste'), por: uid, em: Date.now() });
      });
    } else if (d.acao === 'bloquear' || d.acao === 'desbloquear') {
      await ref.set({ bloqueada: d.acao === 'bloquear' }, { merge: true });
    } else if (d.acao === 'extrato') {
      const r = await ref.collection('creditos').orderBy('em', 'desc').limit(50).get();
      return { extrato: r.docs.map((x) => x.data()) };
    } else throw new HttpsError('invalid-argument', 'Ação desconhecida.');
    const l = (await ref.get()).data();
    return { ok: true, creditos: l.creditos || 0, funcoes: l.funcoes || {}, bloqueada: !!l.bloqueada };
  });

  // ---------- admin: segurança (limites de busca) ----------
  const adminSeguranca = onCall(async (req) => {
    soAdmin(req);
    const d = req.data || {};
    const ref = db.doc('config/seguranca');
    if (d.salvar) {
      const out = {};
      for (const [k, [mi, ma]] of Object.entries(SEG_CAMPOS)) {
        const v = num(d.salvar[k]);
        if (v != null) out[k] = Math.min(ma, Math.max(mi, v));
      }
      await ref.set(out, { merge: true });
    }
    const hoje = new Date(Date.now() - 3 * 3600e3); hoje.setUTCHours(3, 0, 0, 0);
    let consultasHoje = 0, fechadasHoje = 0;
    try {
      consultasHoje = (await db.collection('consultas').where('em', '>=', hoje.getTime()).count().get()).data().count;
      fechadasHoje = (await db.collection('consultas').where('em', '>=', hoje.getTime()).where('fechada', '==', true).count().get()).data().count;
    } catch (e) { /* índice ainda criando */ }
    return { config: (await ref.get()).data() || {}, consultasHoje, fechadasHoje };
  });

  return { fns: { lojaImportar, lojaAtendimento, adminLojas, adminLoja, adminSeguranca }, crmPedido, ligada };
};
module.exports.puras = { dataPlan, linhaCrm, FUNCOES };
