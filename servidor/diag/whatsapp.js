// Diagnóstico do WhatsApp (só leitura): modelo, número e o destino das mensagens de hoje
const admin = require('../functions/node_modules/firebase-admin');
admin.initializeApp({ projectId: process.env.PROJETO });
const db = admin.firestore();
const G = 'https://graph.facebook.com/v21.0', T = process.env.WA_TOKEN, PH = process.env.PHONE, WABA = process.env.WABA;
const get = async (p) => (await fetch(`${G}/${p}`, { headers: { Authorization: `Bearer ${T}` } })).json();
const hora = (ms) => (ms ? new Date(ms - 3 * 3600e3).toISOString().slice(11, 19) : '-');
(async () => {
  console.log('NÚMERO', JSON.stringify(await get(`${PH}?fields=verified_name,name_status,quality_rating,messaging_limit_tier,status,throughput,code_verification_status,platform_type,health_status`)));
  const tp = await get(`${WABA}/message_templates?fields=name,status,category,language,quality_score,rejected_reason&limit=20`);
  for (const t of tp.data || []) console.log('MODELO', t.name, t.language, t.status, t.category, JSON.stringify(t.quality_score || {}), t.rejected_reason || '');
  if (tp.error) console.log('MODELO erro', JSON.stringify(tp.error));
  console.log('CONTA', JSON.stringify(await get(`${WABA}?fields=name,account_review_status,business_verification_status,health_status`)));
  const desde = Date.now() - 36 * 3600e3;
  const ws = await db.collection('wamids').where('enviadoMs', '>=', desde).get();
  console.log(`\nMENSAGENS últimas 36h: ${ws.size}`);
  const cont = {};
  for (const w of ws.docs.sort((a, b) => a.data().enviadoMs - b.data().enviadoMs)) {
    const d = w.data();
    const st = ['t_read', 't_delivered', 't_sent', 't_failed'].filter((k) => d[k]).map((k) => `${k.slice(2)}@${hora(d[k])}`).join(' ');
    const s = await db.doc(`usuarios/${d.uid}/status/${d.paradaId}`).get();
    const erro = s.exists ? s.data().erro || '' : '';
    const fim = d.t_read ? 'lida' : d.t_delivered ? 'entregue' : d.t_failed ? 'FALHOU' : d.t_sent ? 'enviada' : 'SEM RETORNO';
    cont[fim] = (cont[fim] || 0) + 1;
    console.log(`  ${hora(d.enviadoMs)} resp=${d.situacao || '?'} -> ${fim} ${st} ${erro}`);
  }
  console.log('RESUMO', JSON.stringify(cont));
})().catch((e) => { console.error(e); process.exit(1); });
