/**
 * tests/digifarma-xml-mirror-entrada.test.js
 *
 * Issue #8 — Regressão espelhamento XML NF-e de entrada:
 * backend/services/digifarma-xml-mirror-entrada.service.js.
 * Testes isolados, 100% offline (sem rede, sem Digifarma real: o diretório
 * de destino é apontado por DIGIFARMA_XML_NFE_ENTRADA_DIR para um
 * diretório temporário limpo ao final de cada teste).
 *
 * Como rodar só esta suíte:
 *   npm run test:regressao
 *   node --experimental-strip-types --test tests/digifarma-xml-mirror-entrada.test.js
 * Ou a suíte completa:
 *   npm test
 *
 * Cobertura:
 *  - validação Modelo 55 vs rejeição Modelo 65, cStat 100/150, XML sem
 *    protocolo, XML simulado e chave inválida;
 *  - escrita atômica (tmp -> rename) sem deixar arquivo temporário;
 *  - anti-duplicidade com CNPJ+Modelo+Série+Número (slice 6,34): dois
 *    fornecedores com mesma série/número no mesmo mês espelham normalmente;
 *    duplicata do mesmo fornecedor é bloqueada;
 *  - sincronizarXmlsNfeEntradaMesComDigifarma: contadores, flags
 *    digifarma_xml_mirrored e gravação de digifarma_xml_mirror_error em falha.
 *
 * Os testes de sincronização precisam do better-sqlite3 do backend; se ele
 * não for resolvido neste ambiente, esses testes são pulados com aviso
 * (mesmo padrão de tests/asymmetric-pricing.test.js).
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
  getDigifarmaXmlNfeEntradaDir,
  getModeloFromKey,
  checkMirrorEntradaAvailability,
  isAuthorizedNfeEntradaXml,
  espelharXmlNfeEntradaNoDigifarma,
  espelharXmlNfeEntrada,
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

// ─── Construtores de chave e XML ─────────────────────────────────────────────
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

describe('getModeloFromKey / getYearMonthFromKey / anti-duplicidade (slice 6,34)', () => {
  it('extrai o modelo das posições 20..21 da chave', () => {
    assert.strictEqual(getModeloFromKey(montarChave({ cnpj: CNPJ_A })), '55');
    assert.strictEqual(getModeloFromKey(montarChave({ cnpj: CNPJ_A, modelo: '65' })), '65');
  });

  it('CNPJ+Modelo+Série+Número tem 28 dígitos e inclui o CNPJ do emitente', () => {
    const chaveA = montarChave({ cnpj: CNPJ_A });
    const chaveB = montarChave({ cnpj: CNPJ_B });
    // Mesma série e número, fornecedores diferentes: identificadores diferentes.
    assert.notStrictEqual(chaveA.slice(6, 34), chaveB.slice(6, 34));
    assert.strictEqual(chaveA.slice(6, 34).length, 28);
    assert.ok(chaveA.slice(6, 34).startsWith(CNPJ_A));
    // Mesmo fornecedor, mesma série/número, cNF diferente: mesmo identificador.
    const chaveA2 = montarChave({ cnpj: CNPJ_A, cNF: '00000099' });
    assert.strictEqual(chaveA.slice(6, 34), chaveA2.slice(6, 34));
    // O identificador antigo (só modelo+série+número) colidiria entre fornecedores.
    assert.strictEqual(chaveA.slice(20, 34), chaveB.slice(20, 34));
  });
});

describe('isAuthorizedNfeEntradaXml — Modelo 55 autorizado, resto rejeitado', () => {
  const chave55 = montarChave({ cnpj: CNPJ_A });
  const chave65 = montarChave({ cnpj: CNPJ_A, modelo: '65' });

  it('aceita Modelo 55 com cStat 100', () => {
    assert.strictEqual(isAuthorizedNfeEntradaXml(xmlAutorizado({ cStat: '100' }), chave55), true);
  });

  it('aceita Modelo 55 com cStat 150 (autorizado fora do prazo)', () => {
    assert.strictEqual(isAuthorizedNfeEntradaXml(xmlAutorizado({ cStat: '150' }), chave55), true);
  });

  it('rejeita Modelo 65 (NFC-e) pela chave', () => {
    assert.strictEqual(isAuthorizedNfeEntradaXml(xmlAutorizado(), chave65), false);
  });

  it('rejeita XML que informa <mod>65</mod> mesmo com chave 55', () => {
    assert.strictEqual(isAuthorizedNfeEntradaXml(xmlAutorizado({ modelo: '65' }), chave55), false);
  });

  it('rejeita cStat diferente de 100/150', () => {
    assert.strictEqual(isAuthorizedNfeEntradaXml(xmlAutorizado({ cStat: '101' }), chave55), false);
    assert.strictEqual(isAuthorizedNfeEntradaXml(xmlAutorizado({ cStat: '110' }), chave55), false);
  });

  it('rejeita XML sem protNFe ou sem nfeProc', () => {
    assert.strictEqual(isAuthorizedNfeEntradaXml('<NFe><infNFe></infNFe></NFe>', chave55), false);
    assert.strictEqual(isAuthorizedNfeEntradaXml('<nfeProc><NFe></NFe></nfeProc>', chave55), false);
  });

  it('rejeita XML em modo simulado', () => {
    assert.strictEqual(isAuthorizedNfeEntradaXml(xmlAutorizado() + 'Modo Simulado', chave55), false);
  });

  it('rejeita chave inválida (não 44 dígitos) e XML vazio', () => {
    assert.strictEqual(isAuthorizedNfeEntradaXml(xmlAutorizado(), '123'), false);
    assert.strictEqual(isAuthorizedNfeEntradaXml(xmlAutorizado(), ''), false);
    assert.strictEqual(isAuthorizedNfeEntradaXml('', chave55), false);
    assert.strictEqual(isAuthorizedNfeEntradaXml(null, chave55), false);
  });
});

describe('getDigifarmaXmlNfeEntradaDir / checkMirrorEntradaAvailability', () => {
  it('a variável de ambiente tem prioridade sobre o fallback', () => {
    comDiretorioDigifarma((tmp) => {
      assert.strictEqual(getDigifarmaXmlNfeEntradaDir(), tmp);
      assert.deepStrictEqual(checkMirrorEntradaAvailability(), { available: true, baseDir: tmp });
    });
  });

  it('diretório inexistente fica indisponível sem lançar exceção', () => {
    const anterior = process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR;
    try {
      process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR = path.join(os.tmpdir(), 'digifarma-inexistente-teste-8');
      const r = checkMirrorEntradaAvailability();
      assert.strictEqual(r.available, false);
      assert.match(r.reason, /não encontrado/);
    } finally {
      if (anterior === undefined) delete process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR;
      else process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR = anterior;
    }
  });
});

describe('espelharXmlNfeEntradaNoDigifarma — cópia, duplicidade e atomicidade', () => {
  it('copia o XML autorizado para a pasta YYYY-MM com o nome <chave>-nfe.xml', () => {
    comDiretorioDigifarma((tmp) => {
      const chave = montarChave({ cnpj: CNPJ_A });
      const xml = xmlAutorizado();
      const r = espelharXmlNfeEntradaNoDigifarma({ accessKey: chave, xmlContent: xml });
      assert.strictEqual(r.status, 'copied');
      assert.strictEqual(r.yearMonth, '2026-12');
      const arquivo = path.join(tmp, '2026-12', `${chave}-nfe.xml`);
      assert.strictEqual(fs.readFileSync(arquivo, 'utf8'), xml);
      // Escrita atômica: nenhum arquivo temporário fica para trás.
      assert.deepStrictEqual(fs.readdirSync(path.join(tmp, '2026-12')), [`${chave}-nfe.xml`]);
    });
  });

  it('segunda chamada com a mesma chave não duplica (already_exists)', () => {
    comDiretorioDigifarma((tmp) => {
      const chave = montarChave({ cnpj: CNPJ_A });
      assert.strictEqual(espelharXmlNfeEntrada({ accessKey: chave, xmlContent: xmlAutorizado() }).status, 'copied');
      const r = espelharXmlNfeEntrada({ accessKey: chave, xmlContent: xmlAutorizado() });
      assert.strictEqual(r.status, 'skipped');
      assert.strictEqual(r.reason, 'already_exists');
      assert.strictEqual(fs.readdirSync(path.join(tmp, '2026-12')).length, 1);
    });
  });

  it('dois fornecedores com mesma série/número no mesmo mês espelham normalmente', () => {
    comDiretorioDigifarma((tmp) => {
      const chaveA = montarChave({ cnpj: CNPJ_A });
      const chaveB = montarChave({ cnpj: CNPJ_B });
      assert.strictEqual(espelharXmlNfeEntrada({ accessKey: chaveA, xmlContent: xmlAutorizado() }).status, 'copied');
      const r = espelharXmlNfeEntrada({ accessKey: chaveB, xmlContent: xmlAutorizado() });
      assert.strictEqual(r.status, 'copied');
      assert.strictEqual(fs.readdirSync(path.join(tmp, '2026-12')).length, 2);
    });
  });

  it('duplicata do mesmo fornecedor (mesma série/número) é bloqueada', () => {
    comDiretorioDigifarma((tmp) => {
      const chaveA = montarChave({ cnpj: CNPJ_A });
      const chaveA2 = montarChave({ cnpj: CNPJ_A, cNF: '00000099' });
      assert.strictEqual(espelharXmlNfeEntrada({ accessKey: chaveA, xmlContent: xmlAutorizado() }).status, 'copied');
      const r = espelharXmlNfeEntrada({ accessKey: chaveA2, xmlContent: xmlAutorizado() });
      assert.strictEqual(r.status, 'skipped');
      assert.strictEqual(r.reason, 'duplicate_nf_number');
      assert.strictEqual(fs.readdirSync(path.join(tmp, '2026-12')).length, 1);
    });
  });

  it('a duplicidade também é detectada via cache prévio (sem varrer o disco)', () => {
    comDiretorioDigifarma((tmp) => {
      const chaveA = montarChave({ cnpj: CNPJ_A });
      const chaveA2 = montarChave({ cnpj: CNPJ_A, cNF: '00000099' });
      const arquivos = new Set();
      const cnpjModSerie = new Set();
      assert.strictEqual(
        espelharXmlNfeEntradaNoDigifarma({ accessKey: chaveA, xmlContent: xmlAutorizado(), existingFilesCache: arquivos, existingCnpjModSerieCache: cnpjModSerie }).status,
        'copied'
      );
      const r = espelharXmlNfeEntradaNoDigifarma({ accessKey: chaveA2, xmlContent: xmlAutorizado(), existingFilesCache: arquivos, existingCnpjModSerieCache: cnpjModSerie });
      assert.strictEqual(r.status, 'skipped');
      assert.strictEqual(r.reason, 'duplicate_nf_number');
      assert.strictEqual(fs.readdirSync(path.join(tmp, '2026-12')).length, 1);
    });
  });

  it('XML não autorizado não grava nada (skipped not_authorized_xml)', () => {
    comDiretorioDigifarma((tmp) => {
      const chave65 = montarChave({ cnpj: CNPJ_A, modelo: '65' });
      const r = espelharXmlNfeEntrada({ accessKey: chave65, xmlContent: xmlAutorizado() });
      assert.strictEqual(r.status, 'skipped');
      assert.strictEqual(r.reason, 'not_authorized_xml');
      assert.ok(!fs.existsSync(path.join(tmp, '2026-12')));
    });
  });

  it('diretório indisponível retorna unavailable sem lançar exceção', () => {
    const anterior = process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR;
    try {
      process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR = path.join(os.tmpdir(), 'digifarma-inexistente-teste-8');
      const r = espelharXmlNfeEntrada({ accessKey: montarChave({ cnpj: CNPJ_A }), xmlContent: xmlAutorizado() });
      assert.strictEqual(r.status, 'unavailable');
    } finally {
      if (anterior === undefined) delete process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR;
      else process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR = anterior;
    }
  });
});

describe('sincronizarXmlsNfeEntradaMesComDigifarma — contadores e erro gravado', () => {
  it('sem better-sqlite3, estes testes são pulados', (t) => {
    if (!Database) t.skip('better-sqlite3 não resolvido neste ambiente (procure em backend/node_modules).');
  });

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

  function inserirNota(db, { id, chave, xml, issueDate = '2026-12-10', status = 'Ativa' }) {
    db.prepare('INSERT INTO invoices (id, invoice_number, access_key, xml_raw, issue_date, status) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, `NF-${id}`, chave, xml, issueDate, status);
  }

  it('copia notas válidas, bloqueia duplicata do mesmo fornecedor e ignora XML inválido', { skip: !Database }, () => {
    comDiretorioDigifarma((tmp) => {
      const db = criarBanco();
      try {
        const chaveA = montarChave({ cnpj: CNPJ_A });
        const chaveA2 = montarChave({ cnpj: CNPJ_A, cNF: '00000099' });
        const chaveB = montarChave({ cnpj: CNPJ_B });
        inserirNota(db, { id: 'n1', chave: chaveA, xml: xmlAutorizado() });
        inserirNota(db, { id: 'n2', chave: chaveB, xml: xmlAutorizado() });
        inserirNota(db, { id: 'n3', chave: chaveA2, xml: xmlAutorizado() });
        inserirNota(db, { id: 'n4', chave: montarChave({ cnpj: CNPJ_A, cNF: '00000055' }), xml: '<NFe></NFe>' });

        const r = sincronizarXmlsNfeEntradaMesComDigifarma(db, '2026-12');
        assert.strictEqual(r.success, true);
        assert.strictEqual(r.totalBelinha, 4);
        assert.strictEqual(r.copied, 2); // fornecedor A e fornecedor B
        assert.strictEqual(r.duplicateBlocked, 1); // duplicata do fornecedor A
        assert.strictEqual(r.skippedInvalid, 1); // XML inválido
        assert.strictEqual(r.errors, 0);
        assert.strictEqual(fs.readdirSync(path.join(tmp, '2026-12')).length, 2);

        const linhas = db.prepare('SELECT id, digifarma_xml_mirrored, digifarma_xml_mirror_error FROM invoices ORDER BY id').all();
        // Copiadas e duplicata bloqueada ficam marcadas como espelhadas.
        assert.strictEqual(linhas.find((l) => l.id === 'n1').digifarma_xml_mirrored, 1);
        assert.strictEqual(linhas.find((l) => l.id === 'n2').digifarma_xml_mirrored, 1);
        assert.strictEqual(linhas.find((l) => l.id === 'n3').digifarma_xml_mirrored, 1);
        // XML inválido não é marcado como espelhado.
        assert.strictEqual(linhas.find((l) => l.id === 'n4').digifarma_xml_mirrored, 0);
        assert.strictEqual(linhas.find((l) => l.id === 'n4').digifarma_xml_mirror_error, null);
      } finally {
        db.close();
      }
    });
  });

  it('segunda sincronização não duplica arquivos (already_exists)', { skip: !Database }, () => {
    comDiretorioDigifarma((tmp) => {
      const db = criarBanco();
      try {
        inserirNota(db, { id: 'n1', chave: montarChave({ cnpj: CNPJ_A }), xml: xmlAutorizado() });
        const primeira = sincronizarXmlsNfeEntradaMesComDigifarma(db, '2026-12');
        assert.strictEqual(primeira.copied, 1);
        const segunda = sincronizarXmlsNfeEntradaMesComDigifarma(db, '2026-12');
        assert.strictEqual(segunda.copied, 0);
        assert.strictEqual(segunda.alreadyExists, 1);
        assert.strictEqual(fs.readdirSync(path.join(tmp, '2026-12')).length, 1);
      } finally {
        db.close();
      }
    });
  });

  it('falha de escrita grava digifarma_xml_mirror_error na nota', { skip: !Database }, () => {
    // Base é um ARQUIVO, não um diretório: a criação da pasta YYYY-MM falha
    // (ENOTDIR) e o espelhamento retorna status error.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'digifarma-nfe-erro-'));
    const baseArquivo = path.join(tmp, 'base');
    fs.writeFileSync(baseArquivo, 'não é um diretório');
    const anterior = process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR;
    const db = criarBanco();
    try {
      process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR = baseArquivo;
      inserirNota(db, { id: 'n1', chave: montarChave({ cnpj: CNPJ_A }), xml: xmlAutorizado() });
      const r = sincronizarXmlsNfeEntradaMesComDigifarma(db, '2026-12');
      assert.strictEqual(r.success, true);
      assert.strictEqual(r.errors, 1);
      assert.strictEqual(r.copied, 0);
      const linha = db.prepare('SELECT digifarma_xml_mirrored, digifarma_xml_mirror_error FROM invoices WHERE id = ?').get('n1');
      assert.strictEqual(linha.digifarma_xml_mirrored, 0);
      assert.ok(linha.digifarma_xml_mirror_error, 'o motivo do erro deve ficar gravado na nota');
    } finally {
      if (anterior === undefined) delete process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR;
      else process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR = anterior;
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('diretório indisponível retorna success false sem tocar nas notas', { skip: !Database }, () => {
    const anterior = process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR;
    const db = criarBanco();
    try {
      process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR = path.join(os.tmpdir(), 'digifarma-inexistente-teste-8');
      inserirNota(db, { id: 'n1', chave: montarChave({ cnpj: CNPJ_A }), xml: xmlAutorizado() });
      const r = sincronizarXmlsNfeEntradaMesComDigifarma(db, '2026-12');
      assert.strictEqual(r.success, false);
      assert.strictEqual(r.available, false);
      assert.strictEqual(r.copied, 0);
      const linha = db.prepare('SELECT digifarma_xml_mirrored FROM invoices WHERE id = ?').get('n1');
      assert.strictEqual(linha.digifarma_xml_mirrored, 0);
    } finally {
      if (anterior === undefined) delete process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR;
      else process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR = anterior;
      db.close();
    }
  });

  it('ignora notas canceladas, sem chave e de outra competência', { skip: !Database }, () => {
    comDiretorioDigifarma((tmp) => {
      const db = criarBanco();
      try {
        inserirNota(db, { id: 'n1', chave: montarChave({ cnpj: CNPJ_A }), xml: xmlAutorizado(), status: 'Cancelada' });
        inserirNota(db, { id: 'n2', chave: null, xml: xmlAutorizado() });
        inserirNota(db, { id: 'n3', chave: montarChave({ cnpj: CNPJ_A }), xml: xmlAutorizado(), issueDate: '2026-11-10' });
        const r = sincronizarXmlsNfeEntradaMesComDigifarma(db, '2026-12');
        assert.strictEqual(r.totalBelinha, 0);
        assert.strictEqual(r.copied, 0);
        assert.ok(!fs.existsSync(path.join(tmp, '2026-12')));
      } finally {
        db.close();
      }
    });
  });
});
