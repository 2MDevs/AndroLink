// node teste.js — testa as funções puras
const assert = require('assert');
const crypto = require('crypto');
const W = require('./whatsapp');
assert.equal(W.normTel('(19) 99876-5432'), '5519998765432');
assert.equal(W.normTel('19 3232-1010'), '551932321010');
assert.equal(W.normTel('+55 19 99876-5432'), '5519998765432');
assert.equal(W.normTel('123'), '');
assert.deepEqual(W.variacoes('5519998765432').sort(), ['551998765432', '5519998765432'].sort());
assert.deepEqual(W.variacoes('551998765432').sort(), ['551998765432', '5519998765432'].sort());
assert.equal(W.assinaturaAtiva({ ativoAte: new Date(Date.now() + 1000) }), true);
assert.equal(W.assinaturaAtiva({ ativoAte: new Date(Date.now() - 1000) }), false);
assert.equal(W.assinaturaAtiva({ admin: true }), true);
assert.equal(W.assinaturaAtiva(null), false);
const raw = Buffer.from('{"a":1}');
const sig = 'sha256=' + crypto.createHmac('sha256', 's3gr3d0').update(raw).digest('hex');
assert.equal(W.assinaturaValida(raw, sig, 's3gr3d0'), true);
assert.equal(W.assinaturaValida(raw, sig, 'outro'), false);
assert.equal(W.assinaturaValida(raw, undefined, 's3gr3d0'), false);
const c = W.corpoModelo({ para: '5519998765432', modelo: 'percurso_localizacao', idioma: 'pt_BR', cliente: '', loja: 'Pizzaria X' });
assert.equal(c.template.components[0].parameters[0].text, 'tudo bem');
assert.equal(c.template.components[0].parameters[1].text, 'Pizzaria X');
const ev = W.eventos({ entry: [{ changes: [{ value: {
  messages: [
    { from: '5519998765432', id: 'wamid.L', type: 'location', location: { latitude: -23.5, longitude: -46.6, name: 'Casa', address: 'Rua X, 1' } },
    { from: '5519998765432', id: 'wamid.T', type: 'text', text: { body: 'Portão azul' } },
    { from: '5519998765432', id: 'wamid.I', type: 'image', image: {} },
  ],
  statuses: [{ id: 'wamid.S', recipient_id: '5519998765432', status: 'read' }],
} }] }] });
assert.equal(ev.length, 4);
assert.deepEqual([ev[0].tipo, ev[0].lat, ev[0].lon], ['localizacao', -23.5, -46.6]);
assert.equal(ev[1].texto, 'Portão azul');
assert.equal(ev[2].tipo, 'outro');
assert.equal(ev[3].status, 'read');
console.log("OK: whatsapp");
// recarga
assert.deepEqual(W.pacote(5), { reais: 5, centavos: 500, creditos: 50 });
assert.equal(W.pacote(7), null);
const cl = W.corpoLink({ handle: 'losmonteiro', pedido: 'abc', centavos: 500, creditos: 50, webhook: 'https://w', retorno: 'https://r', cliente: { email: 'a@b.c' } });
assert.equal(cl.items[0].price, 500); assert.equal(cl.order_nsu, 'abc'); assert.equal(cl.customer.email, 'a@b.c');
assert.equal(W.pagamentoOk({ success: true, paid: true, amount: 500, paid_amount: 500 }, 500), true);
assert.equal(W.pagamentoOk({ success: true, paid: false, amount: 500 }, 500), false);
assert.equal(W.pagamentoOk({ success: true, paid: true, amount: 100 }, 500), false);
console.log('OK: recarga');

// Cadastro
const C = require('./cadastro');
assert.equal(C.cpf('529.982.247-25'), '52998224725');
assert.equal(C.cpf('52998224724'), '');
assert.equal(C.cpf('111.111.111-11'), '');
assert.equal(C.cpf('123'), '');
assert.equal(C.celular('(21) 93624-0333'), '21936240333');
assert.equal(C.celular('+55 21 93624-0333'), '21936240333');
assert.equal(C.celular('(21) 3624-0333'), '');
assert.equal(C.celular('(20) 93624-0333'), '');
assert.equal(C.nome('Marcos Monteiro'), 'Marcos Monteiro');
assert.equal(C.nome('Marcos'), '');
assert.equal(C.nome('Ze 123'), '');
assert.equal(C.nome('  Ana   da Silva '), 'Ana da Silva');
console.log('cadastro ok');
const LP = require('./loja').puras;
assert.equal(LP.chaveEnd('Rua das Flores, 120'), LP.chaveEnd('R. das Flores 120'));
assert.equal(LP.chaveEnd('Av. Brasil, 4410'), LP.chaveEnd('avenida brasil 4410'));
assert.ok(Math.abs(LP.distKm({ lat: -22.9, lng: -43.4 }, { lat: -22.9, lng: -43.39 }) - 1.02) < 0.05);
assert.match(LP.hojeBR(), /^\d{4}-\d{2}-\d{2}$/);
console.log('loja ok');
// CRM da loja: planilha
{
  const C = require('./lojacrm').puras;
  assert.equal(C.dataPlan('31/12/2026'), Date.UTC(2026, 11, 31, 12));
  assert.equal(C.dataPlan('2026-12-31'), Date.UTC(2026, 11, 31, 12));
  assert.equal(C.dataPlan('5/1/26'), Date.UTC(2026, 0, 5, 12));
  assert.ok(Math.abs(C.dataPlan(46022) - Date.UTC(2025, 11, 31)) < 86400e3);
  assert.equal(C.dataPlan('ontem'), null);
  const l = C.linhaCrm({ tel: '(21) 99888-7766', nome: ' Ana ', end: 'Rua A, 1', qtd: '7', ultimo: '01/12/2026', gasto: '123.5' }, W.normTel);
  assert.equal(l.tel, '5521998887766'); assert.equal(l.nome, 'Ana'); assert.equal(l.qtd, 7); assert.equal(l.gasto, 123.5);
  assert.equal(C.linhaCrm({ tel: '123' }, W.normTel), null);
  console.log('crm ok');
}
