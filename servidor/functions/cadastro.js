// Validação dos dados do cadastro (funções puras, testadas em teste.js)
const so = (v) => String(v == null ? '' : v).replace(/\D/g, '');

// CPF: 11 dígitos, não pode ser tudo igual, e os 2 dígitos verificadores precisam bater
function cpf(v) {
  const d = so(v);
  if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return '';
  for (const n of [9, 10]) {
    let s = 0;
    for (let i = 0; i < n; i++) s += Number(d[i]) * (n + 1 - i);
    const dv = ((s * 10) % 11) % 10;
    if (dv !== Number(d[n])) return '';
  }
  return d;
}

// DDDs válidos no Brasil
const DDD = new Set([11,12,13,14,15,16,17,18,19,21,22,24,27,28,31,32,33,34,35,37,38,41,42,43,44,45,46,47,48,49,51,53,54,55,61,62,63,64,65,66,67,68,69,71,73,74,75,77,79,81,82,83,84,85,86,87,88,89,91,92,93,94,95,96,97,98,99]);

// Celular: DDD + 9 + 8 dígitos (aceita +55 na frente). Devolve só os 11 dígitos.
function celular(v) {
  let d = so(v);
  if (d.length === 13 && d.startsWith('55')) d = d.slice(2);
  if (d.length !== 11 || !DDD.has(Number(d.slice(0, 2))) || d[2] !== '9') return '';
  return d;
}

// Nome: pelo menos nome e sobrenome, só letras
function nome(v) {
  const n = String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, 80);
  const partes = n.split(' ').filter((p) => p.replace(/[^A-Za-zÀ-ÿ]/g, '').length >= 2);
  if (partes.length < 2 || /\d/.test(n)) return '';
  return n;
}

module.exports = { cpf, celular, nome };
