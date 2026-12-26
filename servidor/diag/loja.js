// Diagnóstico do painel da loja (só leitura, sem dados de clientes)
const admin = require('../functions/node_modules/firebase-admin');
admin.initializeApp({ projectId: process.env.PROJETO });
const db = admin.firestore();
const hoje = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
const t = (x) => (x && x.toDate ? x.toDate().toISOString().slice(11, 19) : x || '');
(async () => {
  const lojas = await db.collection('lojas').get();
  for (const l of lojas.docs) {
    const L = l.data();
    console.log(`\nLOJA ${l.id.slice(0, 6)} "${L.nome}" qr=${L.qr ? L.qr.dia : '-'}`);
    const mbs = await l.ref.collection('motoboys').where('dia', '==', hoje).get();
    for (const m of mbs.docs) console.log(`  motoboy ${m.id.slice(0, 6)} "${m.data().nome}" ativo=${m.data().ativo} status=${m.data().status} teste=${!!m.data().teste}`);
    const ps = await l.ref.collection('pedidos').where('dia', '==', hoje).get();
    for (const p of ps.docs) {
      const d = p.data();
      let ch = '';
      if (d.motoboy && !String(d.motoboy).startsWith('teste-')) {
        const c = await db.doc(`usuarios/${d.motoboy}/chamados/${p.id}`).get();
        ch = c.exists ? `chamado: visto=${c.data().visto} cancelado=${c.data().cancelado}` : 'chamado: NÃO EXISTE';
      }
      console.log(`  pedido #${d.num} status=${d.status} motoboy=${String(d.motoboy || '-').slice(0, 6)} enviado=${t(d.enviadoEm)} temPonto=${d.lat != null} temTel=${!!d.tel} ${ch}`);
    }
    for (const m of mbs.docs) {
      if (m.data().teste) continue;
      const u = (await db.doc(`usuarios/${m.id}`).get()).data() || {};
      const chs = await db.collection(`usuarios/${m.id}/chamados`).get();
      const env = await db.collection(`usuarios/${m.id}/envios`).where('em', '>=', admin.firestore.Timestamp.fromDate(new Date(hoje + 'T03:00:00Z'))).get();
      console.log(`  envios de localização hoje=${env.size} ${env.docs.map((e) => t(e.data().em) + ':' + (e.data().situacao || '')).join(' ')}`);
      console.log(`  créditos=${u.ilimitado ? '∞' : u.creditos} cadastroOk=${!!u.cadastroOk} loja="${u.loja || ''}"`);
      console.log(`  conta ${m.id.slice(0, 6)} lojaAtual=${u.lojaAtual ? u.lojaAtual.dia : '-'} chamados=${chs.size} naoVistos=${chs.docs.filter((c) => !c.data().visto).length}`);
    }
  }
})().catch((e) => { console.error(e); process.exit(1); });
