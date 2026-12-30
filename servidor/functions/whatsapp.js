// Funções puras (testáveis sem Firebase)
const crypto = require('crypto');

/** Normaliza telefone brasileiro para o formato da Meta (55 + DDD + número). */
function normTel(t) {
  let d = String(t || '').replace(/\D/g, '').replace(/^0+/, '');
  if (d.length === 10 || d.length === 11) d = '55' + d;
  return d.length >= 12 && d.length <= 13 ? d : '';
}

/** Variações do mesmo número com e sem o 9 (o WhatsApp às vezes devolve sem). */
function variacoes(tel) {
  const d = String(tel || '').replace(/\D/g, '');
  const out = new Set([d]);
  if (d.startsWith('55') && d.length === 13 && d[4] === '9') out.add(d.slice(0, 4) + d.slice(5));
  if (d.startsWith('55') && d.length === 12) out.add(d.slice(0, 4) + '9' + d.slice(4));
  return [...out];
}

function assinaturaAtiva(u, agora = Date.now()) {
  if (!u) return false;
  if (u.admin === true) return true;
  const ate = u.ativoAte && (typeof u.ativoAte.toMillis === 'function' ? u.ativoAte.toMillis() : +new Date(u.ativoAte));
  return !!ate && ate > agora;
}

function assinaturaValida(rawBody, header, segredo) {
  if (!header || !segredo || !rawBody) return false;
  const esperado = 'sha256=' + crypto.createHmac('sha256', segredo).update(rawBody).digest('hex');
  const a = Buffer.from(String(header)), b = Buffer.from(esperado);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const limpa = (s, n) => String(s == null ? '' : s).replace(/[\n\t]+/g, ' ').replace(/\s{4,}/g, '   ').trim().slice(0, n);

/** Corpo da mensagem de modelo: {{1}} = nome do cliente, {{2}} = nome da loja. */
function corpoModelo({ para, modelo, idioma, cliente, loja }) {
  return {
    messaging_product: 'whatsapp',
    to: para,
    type: 'template',
    template: {
      name: modelo,
      language: { code: idioma },
      components: [{
        type: 'body',
        parameters: [
          { type: 'text', text: limpa(cliente, 40) || 'tudo bem' },
          { type: 'text', text: limpa(loja, 60) || 'sua loja' },
        ],
      }],
    },
  };
}

/** Extrai eventos úteis do corpo do webhook da Meta. */
function eventos(body) {
  const out = [];
  for (const entry of (body && body.entry) || []) {
    for (const ch of entry.changes || []) {
      const v = ch.value || {};
      for (const m of v.messages || []) {
        if (m.type === 'location' && m.location) {
          out.push({ tipo: 'localizacao', de: m.from, id: m.id, lat: +m.location.latitude, lon: +m.location.longitude, nome: m.location.name || '', endereco: m.location.address || '' });
        } else if (m.type === 'text' && m.text) {
          out.push({ tipo: 'texto', de: m.from, id: m.id, texto: limpa(m.text.body, 500) });
        } else if (m.type === 'button' && m.button) {
          out.push({ tipo: 'texto', de: m.from, id: m.id, texto: limpa(m.button.text, 200) });
        } else if (m.type === 'interactive' && m.interactive) {
          const r = m.interactive.button_reply || m.interactive.list_reply || {};
          out.push({ tipo: 'texto', de: m.from, id: m.id, texto: limpa(r.title, 200) });
        } else {
          const md = m[m.type] || {};
          out.push({ tipo: 'outro', de: m.from, id: m.id, formato: m.type, midia: md.id || '', mime: md.mime_type || '', legenda: limpa(md.caption || '', 200) });
        }
      }
      for (const s of v.statuses || []) {
        out.push({ tipo: 'status', para: s.recipient_id, wamid: s.id, status: s.status, ts: s.timestamp ? Number(s.timestamp) : null, erro: s.errors && s.errors[0] ? limpa(s.errors[0].title || s.errors[0].message, 200) : '' });
      }
    }
  }
  return out;
}

module.exports = { normTel, variacoes, assinaturaAtiva, assinaturaValida, corpoModelo, eventos };

// ---------- Recarga (InfinitePay) ----------
const PACOTES = { 5: 50, 10: 100, 20: 200, 50: 500 }; // reais -> créditos (R$ 0,10 por crédito)

function pacote(valor) {
  const v = Number(valor);
  return PACOTES[v] ? { reais: v, centavos: Math.round(v * 100), creditos: PACOTES[v] } : null;
}

/** Corpo do POST https://api.checkout.infinitepay.io/links */
function corpoLink({ handle, pedido, centavos, creditos, webhook, retorno, cliente }) {
  const corpo = {
    handle,
    order_nsu: pedido,
    items: [{ quantity: 1, price: centavos, description: `Motool: ${creditos} créditos de localização` }],
    webhook_url: webhook,
    redirect_url: retorno,
  };
  if (cliente && (cliente.email || cliente.name)) corpo.customer = { name: cliente.name || undefined, email: cliente.email || undefined };
  return corpo;
}

/** O pagamento só vale se a InfinitePay confirmar pago e no valor certo. */
function pagamentoOk(check, centavosEsperados) {
  return !!(check && check.success === true && check.paid === true && Number(check.amount) === Number(centavosEsperados));
}

module.exports.PACOTES = PACOTES;
module.exports.pacote = pacote;
module.exports.corpoLink = corpoLink;
module.exports.pagamentoOk = pagamentoOk;
