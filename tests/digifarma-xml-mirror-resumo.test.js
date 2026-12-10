/**
 * tests/digifarma-xml-mirror-resumo.test.js
 *
 * Issue #13 (Fase 1b) — Resumo mensal e sincronização em lote de XMLs de
 * NF-e de entrada no Digifarma:
 * backend/services/digifarma-xml-mirror-entrada.service.js
 * (obterResumoXmlMirrorEntradaMes + sincronizarXmlsNfeEntradaMesComDigifarma).
 * Testes isolados, 100% offline (sem rede, sem Digifarma real: o diretório
 * de destino é apontado por DIGIFARMA_XML_NFE_ENTRADA_DIR para um
 * diretório temporário limpo ao final de cada teste; o banco é SQLite
 * :memory:).
 *
 * Como rodar só esta suíte:
 *   node --experimental-strip-types --test tests/digifarma-xml-mirror-resumo.test.js
 * Ou a suíte completa:
 *   npm test
 *
 * Cobertura:
 *  - resumo mensal: total, espelhadas, pendentes, com_falha, sem_xml e
 *    mirror_disponivel; as quatro categorias formam uma partição exata do
 *    total (sem sobreposição nem falta);
 *  - notas canceladas e de outra competência ficam fora do resumo;
 *  - competência inválida lança erro; sem argumento, usa o mês atual;
 *  - mirror indisponível: mirror_disponivel false com motivo, sem quebrar
 *    as contagens;
 *  - integração resumo + sync em lote: depois da sincronização, as notas
 *    válidas saem de pendentes e entram em espelhadas.
 *
 * Os testes precisam do better-sqlite3 do backend; se ele não for
 * resolvido neste ambiente, são pulados com aviso (mesmo padrão de
 * tests/asymmetric-pricing.test.js e
 * tests/digifarma-xml-mirror-entrada.test.js).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const mirror = require('../backend/services/digifarma-xml-mirror-entrada.service.js');

const {
  checkMirrorEntradaAvailability,
  obterResumoXmlMirrorEntradaMes,
  sincronizarXmlsNfeEntradaMesComDigifarma
} = mirror;

let Database = null;
try {
  Database = require('../backend/node_modules/better-sqlite3');
} catch (errBackend) {
  try {
    Database = require('better-sqlite3');
  } catch (errRoot) {
    Database = null;
  }
}

// ─── Construtores de chave e XML (mesmo padrão de digifarma-xml-mirror-entrada.test.js) ───
// Layout da chave de 44 dígitos: cUF(2) AAMM(4) CNPJ(14) mod(2) serie(3)
// nNF(9) tpEmis(1) cNF(8) cDV(1).
function montarChave({ cnpj, modelo = '55', serie = '001', numero = '000012345', aamm = '2612', cNF = '00000001' }) {
  const chave = `35${aamm}${cnpj}${modelo}${serie}${numero}1${cNF}1`;
  assert.strictEqual(chave.length, 44, `chave montada deve ter 44 dígitos, tem ${chave.length}`);
  return chave;
}

const CNPJ_A = '11111111000111';
const CNPJ_B = '22222222000122';

function xmlAutorizado({ cStat = '100', modelo = '55' } = {}) {
  return `<nfeProc><NFe><infNFe><ide><mod>${modelo}</mod></ide></infNFe></NFe>` +
    `<protNFe><infProt><cStat>${cStat}</cStat></infProt></protNFe></nfeProc>`;
}

/** Aponta o diretório do Digifarma para um temporário durante o teste. */
function comDiretorioDigifarma(fn) {
  const anterior = process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'digifarma-nfe-entrada-'));
  try {
    process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR = tmp;
    return fn(tmp);
  } finally {
    if (anterior === undefined) delete process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR;
    else process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR = anterior;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function criarBanco() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE invoices (
      id TEXT PRIMARY KEY, invoice_number TEXT, access_key TEXT, xml_raw TEXT,
      issue_date TEXT, status TEXT,
      digifarma_xml_mirrored INTEGER DEFAULT 0, digifarma_xml_mirror_error TEXT
    );
  `);
  return db;
}

function inserirNota(db, { id, chave = null, xml = null, issueDate = '2026-12-10', status = 'Ativa', espelhada = 0, erro = null }) {
  db.prepare('INSERT INTO invoices (id, invoice_number, access_key, xml_raw, issue_date, status, digifarma_xml_mirrored, digifarma_xml_mirror_error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, `NF-${id}`, chave, xml, issueDate, status, espelhada, erro);
}

describe('obterResumoXmlMirrorEntradaMes — contagens por categoria', () => {
  it('sem better-sqlite3, estes testes são pulados', (t) => {
    if (!Database) t.skip('better-sqlite3 não resolvido neste ambiente (procure em backend/node_modules).');
  });

  it('mês vazio retorna tudo zero e mirror_disponivel true', { skip: !Database }, () => {
    comDiretorioDigifarma(() => {
      const db = criarBanco();
      try {
        const r = obterResumoXmlMirrorEntradaMes(db, '2026-12');
        assert.strictEqual(r.success, true);
        assert.strictEqual(r.competencia, '2026-12');
        assert.strictEqual(r.total, 0);
        assert.strictEqual(r.espelhadas, 0);
        assert.strictEqual(r.pendentes, 0);
        assert.strictEqual(r.com_falha, 0);
        assert.strictEqual(r.sem_xml, 0);
        assert.strictEqual(r.mirror_disponivel, true);
        assert.strictEqual(r.mirror_motivo_indisponivel, null);
      } finally {
        db.close();
      }
    });
  });

  it('classifica espelhadas, pendentes, com_falha e sem_xml sem sobreposição', { skip: !Database }, () => {
    comDiretorioDigifarma(() => {
      const db = criarBanco();
      try {
        // 2 espelhadas (com chave + XML, flag 1)
        inserirNota(db, { id: 'e1', chave: montarChave({ cnpj: CNPJ_A }), xml: xmlAutorizado(), espelhada: 1 });
        inserirNota(db, { id: 'e2', chave: montarChave({ cnpj: CNPJ_B }), xml: xmlAutorizado(), espelhada: 1 });
        // 1 pendente (com chave + XML, sem flag e sem erro)
        inserirNota(db, { id: 'p1', chave: montarChave({ cnpj: CNPJ_A, cNF: '00000002' }), xml: xmlAutorizado() });
        // 1 com falha (sem flag, com erro gravado)
        inserirNota(db, { id: 'f1', chave: montarChave({ cnpj: CNPJ_B, cNF: '00000002' }), xml: xmlAutorizado(), erro: 'ENOTDIR: pasta indisponível' });
        // 2 sem XML (uma sem chave, outra sem XML)
        inserirNota(db, { id: 's1', chave: null, xml: xmlAutorizado() });
        inserirNota(db, { id: 's2', chave: montarChave({ cnpj: CNPJ_A, cNF: '00000003' }), xml: null });
        // Fora do resumo: cancelada do mesmo mês e ativa de outro mês
        inserirNota(db, { id: 'x1', chave: montarChave({ cnpj: CNPJ_A, cNF: '00000004' }), xml: xmlAutorizado(), status: 'Cancelada' });
        inserirNota(db, { id: 'x2', chave: montarChave({ cnpj: CNPJ_A, cNF: '00000005' }), xml: xmlAutorizado(), issueDate: '2026-11-10' });

        const r = obterResumoXmlMirrorEntradaMes(db, '2026-12');
        assert.strictEqual(r.total, 6);
        assert.strictEqual(r.espelhadas, 2);
        assert.strictEqual(r.pendentes, 1);
        assert.strictEqual(r.com_falha, 1);
        assert.strictEqual(r.sem_xml, 2);
        // Partição exata: a soma das categorias é o total.
        assert.strictEqual(r.espelhadas + r.pendentes + r.com_falha + r.sem_xml, r.total);
        assert.strictEqual(r.mirror_disponivel, true);
      } finally {
        db.close();
      }
    });
  });

  it('nota sem XML mas com erro gravado conta como falha, não como sem_xml', { skip: !Database }, () => {
    comDiretorioDigifarma(() => {
      const db = criarBanco();
      try {
        inserirNota(db, { id: 'f1', chave: null, xml: null, erro: 'sem_xml_ou_chave' });
        const r = obterResumoXmlMirrorEntradaMes(db, '2026-12');
        assert.strictEqual(r.total, 1);
        assert.strictEqual(r.com_falha, 1);
        assert.strictEqual(r.sem_xml, 0);
        assert.strictEqual(r.pendentes, 0);
      } finally {
        db.close();
      }
    });
  });

  it('sem argumento usa o mês atual', { skip: !Database }, () => {
    comDiretorioDigifarma(() => {
      const db = criarBanco();
      try {
        const agora = new Date();
        const comp = `${agora.getFullYear()}-${String(agora.getMonth() + 1).padStart(2, '0')}`;
        const issueDate = `${comp}-10`;
        inserirNota(db, { id: 'n1', chave: montarChave({ cnpj: CNPJ_A, aamm: comp.slice(2, 4) + comp.slice(5, 7) }), xml: xmlAutorizado(), issueDate });
        const r = obterResumoXmlMirrorEntradaMes(db);
        assert.strictEqual(r.competencia, comp);
        assert.strictEqual(r.total, 1);
        assert.strictEqual(r.pendentes, 1);
      } finally {
        db.close();
      }
    });
  });

  it('competência inválida lança erro', { skip: !Database }, () => {
    comDiretorioDigifarma(() => {
      const db = criarBanco();
      try {
        assert.throws(() => obterResumoXmlMirrorEntradaMes(db, '2026-13'), /Competência inválida/);
        assert.throws(() => obterResumoXmlMirrorEntradaMes(db, 'dez/2026'), /Competência inválida/);
        assert.throws(() => obterResumoXmlMirrorEntradaMes(db, '2026-1'), /Competência inválida/);
        // String vazia equivale a não informar: usa o mês atual, sem erro.
        const agora = new Date();
        const compAtual = `${agora.getFullYear()}-${String(agora.getMonth() + 1).padStart(2, '0')}`;
        assert.strictEqual(obterResumoXmlMirrorEntradaMes(db, '').competencia, compAtual);
      } finally {
        db.close();
      }
    });
  });

  it('mirror indisponível retorna mirror_disponivel false com motivo e mantém as contagens', { skip: !Database }, () => {
    const anterior = process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR;
    const db = criarBanco();
    try {
      process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR = path.join(os.tmpdir(), 'digifarma-inexistente-teste-13');
      inserirNota(db, { id: 'p1', chave: montarChave({ cnpj: CNPJ_A }), xml: xmlAutorizado() });
      inserirNota(db, { id: 's1', chave: null, xml: xmlAutorizado() });
      const r = obterResumoXmlMirrorEntradaMes(db, '2026-12');
      assert.strictEqual(r.mirror_disponivel, false);
      assert.ok(r.mirror_motivo_indisponivel, 'o motivo da indisponibilidade deve vir no resumo');
      assert.strictEqual(checkMirrorEntradaAvailability().available, false);
      assert.strictEqual(r.total, 2);
      assert.strictEqual(r.pendentes, 1);
      assert.strictEqual(r.sem_xml, 1);
    } finally {
      if (anterior === undefined) delete process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR;
      else process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR = anterior;
      db.close();
    }
  });
});

describe('resumo + sync em lote — o resumo reflete a sincronização', () => {
  it('sem better-sqlite3, estes testes são pulados', (t) => {
    if (!Database) t.skip('better-sqlite3 não resolvido neste ambiente (procure em backend/node_modules).');
  });

  it('após o sync, pendentes viram espelhadas e sem_xml continua fora do sync', { skip: !Database }, () => {
    comDiretorioDigifarma(() => {
      const db = criarBanco();
      try {
        const chaveA = montarChave({ cnpj: CNPJ_A });
        const chaveB = montarChave({ cnpj: CNPJ_B });
        inserirNota(db, { id: 'n1', chave: chaveA, xml: xmlAutorizado() });
        inserirNota(db, { id: 'n2', chave: chaveB, xml: xmlAutorizado() });
        inserirNota(db, { id: 'n3', chave: null, xml: xmlAutorizado() });

        const antes = obterResumoXmlMirrorEntradaMes(db, '2026-12');
        assert.strictEqual(antes.total, 3);
        assert.strictEqual(antes.pendentes, 2);
        assert.strictEqual(antes.sem_xml, 1);
        assert.strictEqual(antes.espelhadas, 0);

        const sync = sincronizarXmlsNfeEntradaMesComDigifarma(db, '2026-12');
        assert.strictEqual(sync.success, true);
        assert.strictEqual(sync.copied, 2);
        assert.strictEqual(sync.totalBelinha, 2); // a nota sem chave não entra no sync
        assert.strictEqual(sync.errors, 0);

        const depois = obterResumoXmlMirrorEntradaMes(db, '2026-12');
        assert.strictEqual(depois.total, 3);
        assert.strictEqual(depois.espelhadas, 2);
        assert.strictEqual(depois.pendentes, 0);
        assert.strictEqual(depois.sem_xml, 1);
        assert.strictEqual(depois.com_falha, 0);
        assert.strictEqual(depois.espelhadas + depois.pendentes + depois.com_falha + depois.sem_xml, depois.total);
      } finally {
        db.close();
      }
    });
  });

  it('segundo sync não muda o resumo (already_exists continua espelhado)', { skip: !Database }, () => {
    comDiretorioDigifarma(() => {
      const db = criarBanco();
      try {
        inserirNota(db, { id: 'n1', chave: montarChave({ cnpj: CNPJ_A }), xml: xmlAutorizado() });
        const primeira = sincronizarXmlsNfeEntradaMesComDigifarma(db, '2026-12');
        assert.strictEqual(primeira.copied, 1);
        const resumo1 = obterResumoXmlMirrorEntradaMes(db, '2026-12');
        assert.strictEqual(resumo1.espelhadas, 1);
        assert.strictEqual(resumo1.pendentes, 0);

        const segunda = sincronizarXmlsNfeEntradaMesComDigifarma(db, '2026-12');
        assert.strictEqual(segunda.copied, 0);
        assert.strictEqual(segunda.alreadyExists, 1);
        const resumo2 = obterResumoXmlMirrorEntradaMes(db, '2026-12');
        assert.deepStrictEqual(resumo2, resumo1);
      } finally {
        db.close();
      }
    });
  });
});
