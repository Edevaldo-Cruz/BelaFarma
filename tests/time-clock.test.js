/**
 * tests/time-clock.test.js — Issue #66
 * Motor de cálculo do Registro de Ponto / Banco de Horas + endpoints
 * (SQLite em memória, usuários fictícios; nenhum dado real).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const backendRequire = createRequire(new URL('../backend/package.json', import.meta.url));
const calc = require('../backend/time-clock-calc.js');

const CFG = { ...calc.DEFAULT_CONFIG }; // 08-12 / 14-18, seg-sex, tolerância 0
const SEG = '2026-12-28'; // segunda-feira
const SAB = '2027-01-02'; // sábado
const HOJE = '2026-12-31'; // quinta-feira

function dia(records, opts = {}) {
  return calc.computeDay({ config: CFG, data: SEG, records, hoje: HOJE, ...opts });
}
const completo = (e, si, ri, s) => ([
  { tipo: 'entrada', hora: e },
  { tipo: 'saida_intervalo', hora: si },
  { tipo: 'retorno_intervalo', hora: ri },
  { tipo: 'saida', hora: s }
]);

describe('motor de cálculo — banco de horas (tolerância 0)', () => {
  it('dia completo no horário: 8h trabalhadas, saldo 0', () => {
    const d = dia(completo('08:00', '12:00', '14:00', '18:00'));
    assert.equal(d.trabalhadoMin, 480);
    assert.equal(d.esperadoMin, 480);
    assert.equal(d.saldoDiaMin, 0);
    assert.equal(d.status, 'completo');
  });

  it('atraso na entrada gera minutos negativos exatos', () => {
    const d = dia(completo('08:30', '12:00', '14:00', '18:00'));
    assert.equal(d.saldoDiaMin, -30);
    assert.equal(d.atrasoMin, 30);
    assert.equal(d.faltosaMin, 30);
  });

  it('atraso no retorno do intervalo gera débito exato', () => {
    const d = dia(completo('08:00', '12:00', '14:15', '18:00'));
    assert.equal(d.saldoDiaMin, -15);
    assert.equal(d.atrasoMin, 15);
  });

  it('saída antecipada gera débito exato', () => {
    const d = dia(completo('08:00', '12:00', '14:00', '17:00'));
    assert.equal(d.saldoDiaMin, -60);
    assert.equal(d.faltosaMin, 60);
  });

  it('hora extra na saída gera minutos positivos exatos', () => {
    const d = dia(completo('08:00', '12:00', '14:00', '19:00'));
    assert.equal(d.saldoDiaMin, 60);
    assert.equal(d.extraMin, 60);
  });

  it('intervalo menor que 2h vira hora extra (soma dos blocos)', () => {
    const d = dia(completo('08:00', '12:00', '13:00', '18:00'));
    assert.equal(d.trabalhadoMin, 540);
    assert.equal(d.saldoDiaMin, 60);
  });

  it('entrada adiantada conta como extra com tolerância 0', () => {
    const d = dia(completo('07:50', '12:00', '14:00', '18:00'));
    assert.equal(d.saldoDiaMin, 10);
  });

  it('um minuto de atraso já entra no banco (sem tolerância)', () => {
    const d = dia(completo('08:01', '12:00', '14:00', '18:00'));
    assert.equal(d.saldoDiaMin, -1);
  });

  it('dia abonado/atestado não gera débito', () => {
    const d = dia([], { abonado: true });
    assert.equal(d.saldoDiaMin, 0);
    assert.equal(d.status, 'abonado');
  });

  it('dia inativo na semana não gera falta nem débito', () => {
    const d = calc.computeDay({ config: CFG, data: SAB, records: [], hoje: HOJE });
    assert.equal(d.diaAtivo, false);
    assert.equal(d.saldoDiaMin, 0);
    assert.equal(d.status, 'inativo');
  });

  it('sábado ativo na configuração passa a gerar débito se faltar', () => {
    const cfgSab = { ...CFG, dias_ativos: [1, 2, 3, 4, 5, 6] };
    const d = calc.computeDay({ config: cfgSab, data: SAB, records: [], hoje: '2027-01-04' });
    assert.equal(d.diaAtivo, true);
    assert.equal(d.saldoDiaMin, -480);
    assert.equal(d.status, 'falta');
  });

  it('dia passado sem batidas: falta integral de 8h', () => {
    const d = dia([]);
    assert.equal(d.saldoDiaMin, -480);
    assert.equal(d.faltosaMin, 480);
  });

  it('dia passado incompleto: débito do que não foi trabalhado', () => {
    const d = dia([
      { tipo: 'entrada', hora: '08:00' },
      { tipo: 'saida_intervalo', hora: '12:00' }
    ]);
    assert.equal(d.trabalhadoMin, 240);
    assert.equal(d.saldoDiaMin, -240);
    assert.equal(d.status, 'incompleto');
  });

  it('hoje provisório: atraso da entrada já aparece no saldo do dia', () => {
    const d = calc.computeDay({
      config: CFG, data: HOJE, hoje: HOJE,
      records: [{ tipo: 'entrada', hora: '08:20' }]
    });
    assert.equal(d.provisorio, true);
    assert.equal(d.saldoDiaMin, -20);
    assert.equal(d.proximaBatida, 'saida_intervalo');
  });

  it('tolerância configurada zera desvio dentro do limite', () => {
    const d = calc.computeDay({
      config: { ...CFG, tolerancia_min: 10 }, data: SEG, hoje: HOJE,
      records: completo('08:05', '12:00', '14:00', '18:00')
    });
    assert.equal(d.saldoDiaMin, 0);
  });

  it('sumBalance soma inteiros sem NaN', () => {
    assert.equal(calc.sumBalance([{ saldoDiaMin: 30 }, { saldoDiaMin: -45 }, {}]), -15);
  });

  it('isVitoriaUser reconhece Vitoria/Vitória e ignora outros nomes', () => {
    assert.equal(calc.isVitoriaUser('Vitoria'), true);
    assert.equal(calc.isVitoriaUser('Vitória Silva'), true);
    assert.equal(calc.isVitoriaUser('vitoria'), true);
    assert.equal(calc.isVitoriaUser('Maria Vitoria'), false);
    assert.equal(calc.isVitoriaUser('Edevaldo'), false);
  });

  it('brtNowParts devolve data/hora BRT sem virar o dia após 21h', () => {
    // 2027-01-01T02:30Z = 2026-12-31 23:30 em São Paulo.
    const p = calc.brtNowParts(new Date('2027-01-01T02:30:00Z'));
    assert.equal(p.data, '2026-12-31');
    assert.equal(p.horaMin, '23:30');
  });
});

describe('endpoints /api/time-clock (SQLite em memória)', () => {
  let server;
  let base;
  let db;

  before(async () => {
    const Database = backendRequire('better-sqlite3');
    const express = backendRequire('express');
    db = new Database(':memory:');
    db.exec(`CREATE TABLE users (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL,
      jobRole TEXT, phone TEXT, accessKey TEXT, accessKeyHash TEXT
    )`);
    const ins = db.prepare('INSERT INTO users (id, name, role, accessKey) VALUES (?, ?, ?, ?)');
    ins.run('u-vitoria', 'Vitória Souza', 'Operador', 'x1');
    ins.run('u-outro', 'Carlos Balconista', 'Operador', 'x2');
    ins.run('u-admin', 'Edevaldo', 'Administrador', 'x3');

    const app = express();
    app.use(express.json());
    // Simula o apiAuthMiddleware global: req.user vem do token.
    app.use((req, res, next) => {
      const id = req.headers['x-test-user'];
      const u = db.prepare('SELECT id, name, role, jobRole FROM users WHERE id = ?').get(id);
      if (u) req.user = u;
      next();
    });
    app.use('/api/time-clock', require('../backend/time-clock-endpoints.js')(db));
    await new Promise((resolve) => { server = app.listen(0, resolve); });
    base = `http://127.0.0.1:${server.address().port}/api/time-clock`;
  });

  after(() => { if (server) server.close(); if (db) db.close(); });

  async function call(path, { user, method = 'GET', body } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', 'x-test-user': user || '' },
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: res.status, json: await res.json() };
  }

  it('seed ativa automaticamente a usuária Vitoria, e só ela', async () => {
    const v = await call('/me', { user: 'u-vitoria' });
    assert.equal(v.status, 200);
    assert.equal(v.json.ativo, true);
    assert.equal(v.json.config.entrada, '08:00');
    assert.equal(v.json.config.tolerancia_min, 0);
    const o = await call('/me', { user: 'u-outro' });
    assert.equal(o.json.ativo, false);
  });

  it('funcionário inativo não consegue bater ponto', async () => {
    const r = await call('/punch', { user: 'u-outro', method: 'POST', body: {} });
    assert.equal(r.status, 403);
  });

  it('admin ativa outro usuário; não-admin é barrado nas rotas admin', async () => {
    const negado = await call('/admin/overview', { user: 'u-vitoria' });
    assert.equal(negado.status, 403);
    const ok = await call('/admin/users/u-outro', {
      user: 'u-admin', method: 'PUT', body: { ativo: true }
    });
    assert.equal(ok.status, 200);
    const me = await call('/me', { user: 'u-outro' });
    assert.equal(me.json.ativo, true);
  });

  it('ajuste manual exige motivo e grava auditoria; abono zera o débito do dia', async () => {
    const semMotivo = await call('/admin/records', {
      user: 'u-admin', method: 'POST',
      body: { userId: 'u-vitoria', data: SEG, tipo: 'entrada', hora: '08:30' }
    });
    assert.equal(semMotivo.status, 400);

    for (const [tipo, hora] of [['entrada', '08:30'], ['saida_intervalo', '12:00'],
      ['retorno_intervalo', '14:00'], ['saida', '18:00']]) {
      const r = await call('/admin/records', {
        user: 'u-admin', method: 'POST',
        body: { userId: 'u-vitoria', data: SEG, tipo, hora, motivo: 'Esqueceu de bater' }
      });
      assert.equal(r.status, 200);
    }
    const abono = await call('/admin/abonos', {
      user: 'u-admin', method: 'POST',
      body: { userId: 'u-vitoria', data: '2026-12-29', motivo: 'Atestado médico' }
    });
    assert.equal(abono.status, 200);

    const ov = await call(`/admin/overview?inicio=${SEG}&fim=2026-12-29`, { user: 'u-admin' });
    assert.equal(ov.status, 200);
    const vit = ov.json.funcionarios.find((f) => f.id === 'u-vitoria');
    const segunda = vit.dias.find((d) => d.data === SEG);
    const terca = vit.dias.find((d) => d.data === '2026-12-29');
    assert.equal(segunda.saldoDiaMin, -30);
    assert.equal(terca.saldoDiaMin, 0);
    assert.equal(terca.status, 'abonado');
    assert.ok(ov.json.auditoria.some((a) => a.acao === 'inserir_batida' && a.motivo === 'Esqueceu de bater'));
    assert.ok(ov.json.abonos.some((a) => a.motivo === 'Atestado médico'));
  });

  it('ciência "Estou ciente" é gravada e visível para o admin', async () => {
    const r = await call('/acknowledge', {
      user: 'u-vitoria', method: 'POST',
      body: { minutos: 30, justificativa: 'Ônibus atrasou' }
    });
    assert.equal(r.status, 200);
    const hoje = r.json.hoje.data;
    const ov = await call(`/admin/overview?inicio=${hoje}&fim=${hoje}`, { user: 'u-admin' });
    assert.ok(ov.json.ciencias.some(
      (c) => c.user_id === 'u-vitoria' && c.justificativa === 'Ônibus atrasou' && c.minutos === 30
    ));
  });

  it('configuração do admin valida ordem dos horários e dias ativos', async () => {
    const ruim = await call('/admin/config', {
      user: 'u-admin', method: 'PUT',
      body: {
        entrada: '18:00', saida_intervalo: '12:00', retorno_intervalo: '14:00',
        saida: '08:00', dias_ativos: [1, 2, 3, 4, 5], tolerancia_min: 0
      }
    });
    assert.equal(ruim.status, 400);
    const boa = await call('/admin/config', {
      user: 'u-admin', method: 'PUT',
      body: {
        entrada: '08:00', saida_intervalo: '12:00', retorno_intervalo: '14:00',
        saida: '18:00', dias_ativos: [1, 2, 3, 4, 5, 6], tolerancia_min: 0
      }
    });
    assert.equal(boa.status, 200);
    assert.deepEqual(boa.json.config.dias_ativos, [1, 2, 3, 4, 5, 6]);
  });

  it('não gera faltas retroativas para usuário sem batidas nem para dias anteriores à primeira batida', async () => {
    const ov = await call('/admin/overview?inicio=2026-12-01&fim=2026-12-30', { user: 'u-admin' });
    assert.equal(ov.status, 200);
    const outro = ov.json.funcionarios.find((f) => f.id === 'u-outro');
    assert.ok(outro);
    assert.equal(outro.saldoPeriodoMin, 0);
    assert.equal(outro.saldoAcumuladoMin, 0);
    assert.ok(outro.dias.every((d) => d.status === 'inativo' && d.saldoDiaMin === 0));

    // Vitoria tem primeira batida em 2026-12-28 -> dias de 01 a 27 devem ser inativos (0 débito)
    const vit = ov.json.funcionarios.find((f) => f.id === 'u-vitoria');
    const antes = vit.dias.filter((d) => d.data < '2026-12-28');
    assert.ok(antes.length > 0);
    assert.ok(antes.every((d) => d.status === 'inativo' && d.saldoDiaMin === 0));
  });
});
