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
console.log('OK: todos os testes passaram');
