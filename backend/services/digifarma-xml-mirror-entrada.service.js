/**
 * digifarma-xml-mirror-entrada.service.js
 * Espelha XMLs de NF-e de Entrada (Modelo 55) já importados no Belinha para a
 * pasta de XML de NF-e de entrada do Digifarma, seguindo o mesmo padrão seguro
 * de backend/services/digifarma-xml-mirror.service.js (NFC-e de saída):
 * validação do XML, nomeação padronizada pela chave de acesso, escrita
 * atômica (tmp -> rename) e anti-duplicidade por chave e por
 * CNPJ+Modelo+Série+Número.
 *
 * O espelhamento é resiliente por desenho: nenhuma função aqui lança exceção
 * para o chamador — indisponibilidade do compartilhamento, XML inválido ou
 * erro de escrita retornam { status: 'unavailable' | 'skipped' | 'error' }
 * e a importação da NF-e no Belinha nunca é abortada por causa dele.
 * Nunca grava em CAB_NOTAS / ITEM_NOTAS no Firebird do Digifarma.
 */

const fs = require('fs');
const path = require('path');

/**
 * Diretório de destino dos XMLs de NF-e de entrada no Digifarma.
 * Configurável por DIGIFARMA_XML_NFE_ENTRADA_DIR. Sem a variável, usa o
 * compartilhamento padrão do servidor Digifarma (Windows) ou a montagem
 * CIFS padrão (Linux). A variável é o caminho oficial — o fallback existe
 * só para não quebrar instalações antigas sem a variável configurada.
 */
function getDigifarmaXmlNfeEntradaDir() {
  if (process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR) {
    return process.env.DIGIFARMA_XML_NFE_ENTRADA_DIR;
  }
  return process.platform === 'win32'
    ? '\\\\192.168.1.10\\Digifarma\\NFE2\\XMLNFE'
    : '/mnt/digifarma-xml-nfe-entrada';
}

/**
 * Modelo da NF-e a partir da chave de 44 dígitos (posições 20..21 = mod).
 * Layout da chave: cUF(2) AAMM(4) CNPJ(14) mod(2) serie(3) nNF(9)
 * tpEmis(1) cNF(8) cDV(1).
 */
function getModeloFromKey(accessKey) {
  return String(accessKey || '').trim().slice(20, 22);
}

/**
 * Valida se o XML é uma NF-e de Entrada (Modelo 55) oficialmente autorizada
 * pela SEFAZ (nfeProc + protNFe, não simulada, cStat 100 ou 150).
 */
function isAuthorizedNfeEntradaXml(xmlContent, accessKey) {
  if (!xmlContent || typeof xmlContent !== 'string') return false;
  const key = String(accessKey || '').trim();
  if (!/^\d{44}$/.test(key)) return false;
  // Só Modelo 55 (NF-e). NFC-e (65) e outros modelos não entram aqui.
  if (getModeloFromKey(key) !== '55') return false;
  // Se o XML informar o modelo, ele também precisa ser 55.
  const modMatch = xmlContent.match(/<mod>\s*55\s*<\/mod>/i);
  const anyModMatch = xmlContent.match(/<mod>\s*(\d+)\s*<\/mod>/i);
  if (anyModMatch && !modMatch) return false;
  if (/Modo Simulado/i.test(xmlContent)) return false;
  if (!/<protNFe\b/i.test(xmlContent)) return false;
  if (!/<nfeProc\b/i.test(xmlContent)) return false;
  if (!/<cStat>\s*100\s*<\/cStat>/i.test(xmlContent) && !/<cStat>\s*150\s*<\/cStat>/i.test(xmlContent)) {
    return false;
  }
  return true;
}

/**
 * Extrai a pasta YYYY-MM a partir da chave de 44 dígitos (posições 2..6 = AAMM).
 */
function getYearMonthFromKey(accessKey) {
  const key = String(accessKey).trim();
  const yy = key.slice(2, 4);
  const mm = key.slice(4, 6);
  return `20${yy}-${mm}`;
}

/**
 * Extrai o identificador único CNPJ+Modelo+Série+Número
 * (posições 6..34 = 28 dígitos).
 * Na NF-e de entrada (Modelo 55) cada fornecedor tem seu próprio CNPJ
 * (posições 6..20 da chave), então Modelo+Série+Número sozinho (posições
 * 20..34) NÃO é único entre fornecedores: dois fornecedores com mesma série
 * e número no mesmo mês gerariam falso positivo de duplicidade e a segunda
 * nota seria marcada como espelhada sem gravar o XML. Por isso a
 * anti-duplicidade usa CNPJ+Modelo+Série+Número.
 */
function getCnpjModSerieNumberFromKey(accessKey) {
  return String(accessKey).trim().slice(6, 34);
}

/**
 * Verifica se o diretório base de NF-e de entrada do Digifarma está
 * montado e acessível para escrita. Diferente do espelho de NFC-e, não
 * exige subpastas YYYY-MM pré-existentes: a pasta de entrada pode estar
 * vazia no primeiro uso e as pastas do mês são criadas sob demanda.
 */
function checkMirrorEntradaAvailability() {
  const baseDir = getDigifarmaXmlNfeEntradaDir();
  try {
    if (!fs.existsSync(baseDir)) {
      return { available: false, baseDir, reason: 'Diretório não encontrado ou compartilhamento não montado.' };
    }
    fs.accessSync(baseDir, fs.constants.R_OK | fs.constants.W_OK);
    return { available: true, baseDir };
  } catch (err) {
    return { available: false, baseDir, reason: err.message };
  }
}

/**
 * Espelha um único XML de NF-e de Entrada autorizado para a pasta YYYY-MM
 * do Digifarma sem nunca duplicar. Nunca lança exceção.
 * @param {{ accessKey: string, xmlContent: string, existingFilesCache?: Set<string>, existingCnpjModSerieCache?: Set<string> }} params
 */
function espelharXmlNfeEntradaNoDigifarma({ accessKey, xmlContent, existingFilesCache, existingCnpjModSerieCache }) {
  const key = String(accessKey || '').trim();
  if (!isAuthorizedNfeEntradaXml(xmlContent, key)) {
    return { status: 'skipped', reason: 'not_authorized_xml', key };
  }

  const avail = checkMirrorEntradaAvailability();
  if (!avail.available) {
    return { status: 'unavailable', reason: avail.reason, baseDir: avail.baseDir, key };
  }

  const yearMonth = getYearMonthFromKey(key);
  const targetDir = path.join(avail.baseDir, yearMonth);
  const fileName = `${key}-nfe.xml`;
  const targetFile = path.join(targetDir, fileName);
  const cnpjModSerieNum = getCnpjModSerieNumberFromKey(key);

  try {
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    // 1. Checagem rápida por chave exata
    if ((existingFilesCache && existingFilesCache.has(fileName)) || fs.existsSync(targetFile)) {
      return { status: 'skipped', reason: 'already_exists', key, fileName };
    }

    // 2. Checagem anti-duplicidade por CNPJ + Modelo + Série + Número da NF
    if (existingCnpjModSerieCache) {
      if (existingCnpjModSerieCache.has(cnpjModSerieNum)) {
        return { status: 'skipped', reason: 'duplicate_nf_number', key, cnpjModSerieNum };
      }
    } else {
      const files = fs.readdirSync(targetDir);
      const conflict = files.find(f => {
        const m = f.match(/^(\d{44})-nfe\.xml$/i);
        return m && m[1].slice(6, 34) === cnpjModSerieNum;
      });
      if (conflict) {
        return { status: 'skipped', reason: 'duplicate_nf_number', key, conflict };
      }
    }

    // 3. Escrita atômica (tmp -> rename) para nunca gerar arquivo parcial/corrompido
    const tmpFile = path.join(targetDir, `.${key}.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(tmpFile, xmlContent, 'utf8');
    if (fs.existsSync(targetFile)) {
      try { fs.unlinkSync(tmpFile); } catch (_) {}
      return { status: 'skipped', reason: 'already_exists', key, fileName };
    }
    fs.renameSync(tmpFile, targetFile);

    if (existingFilesCache) existingFilesCache.add(fileName);
    if (existingCnpjModSerieCache) existingCnpjModSerieCache.add(cnpjModSerieNum);

    return { status: 'copied', key, fileName, yearMonth };
  } catch (err) {
    return { status: 'error', reason: err.message, key };
  }
}

/**
 * Atalho para espelhar um único XML sem cache prévio. Nunca lança exceção.
 */
function espelharXmlNfeEntrada({ accessKey, xmlContent }) {
  try {
    return espelharXmlNfeEntradaNoDigifarma({ accessKey, xmlContent });
  } catch (err) {
    return { status: 'error', reason: err.message, key: String(accessKey || '').trim() };
  }
}

/**
 * Valida o formato de competência YYYY-MM (mês 01..12).
 * @param {string} competencia - Ex: '2026-12'
 * @returns {string} a competência normalizada (sem espaços)
 * @throws {Error} se o formato for inválido
 */
function validarCompetencia(competencia) {
  const comp = String(competencia || '').trim();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(comp)) {
    throw new Error('Competência inválida. Use o formato YYYY-MM (ex.: 2026-12).');
  }
  return comp;
}

/**
 * Resumo mensal do espelhamento de XMLs de NF-e de entrada de uma
 * competência (YYYY-MM) no Belinha ERP. Somente leitura: nunca copia
 * arquivos nem grava no Firebird.
 *
 * Categorias (partição exaustiva e sem sobreposição das notas não
 * canceladas do mês):
 *  - espelhadas: digifarma_xml_mirrored = 1;
 *  - com_falha: não espelhada e com digifarma_xml_mirror_error gravado;
 *  - sem_xml: não espelhada, sem erro gravado e sem chave de acesso ou
 *    sem XML original;
 *  - pendentes: não espelhada, sem erro gravado e com chave + XML (pronta
 *    para espelhar).
 * @param {object} erpDb - Instância better-sqlite3 do banco Belinha
 * @param {string} [competencia] - Ex: '2026-12' (padrão: mês atual)
 */
function obterResumoXmlMirrorEntradaMes(erpDb, competencia = null) {
  const now = new Date();
  const comp = competencia
    ? validarCompetencia(competencia)
    : `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

  const linha = erpDb.prepare(`
    SELECT
      COUNT(*) AS total,
      COALESCE(SUM(CASE WHEN digifarma_xml_mirrored = 1 THEN 1 ELSE 0 END), 0) AS espelhadas,
      COALESCE(SUM(CASE WHEN (digifarma_xml_mirrored IS NULL OR digifarma_xml_mirrored = 0) AND digifarma_xml_mirror_error IS NOT NULL THEN 1 ELSE 0 END), 0) AS com_falha,
      COALESCE(SUM(CASE WHEN (digifarma_xml_mirrored IS NULL OR digifarma_xml_mirrored = 0) AND digifarma_xml_mirror_error IS NULL AND (access_key IS NULL OR xml_raw IS NULL) THEN 1 ELSE 0 END), 0) AS sem_xml,
      COALESCE(SUM(CASE WHEN (digifarma_xml_mirrored IS NULL OR digifarma_xml_mirrored = 0) AND digifarma_xml_mirror_error IS NULL AND access_key IS NOT NULL AND xml_raw IS NOT NULL THEN 1 ELSE 0 END), 0) AS pendentes
    FROM invoices
    WHERE strftime('%Y-%m', issue_date) = ?
      AND (status IS NULL OR status != 'Cancelada')
  `).get(comp);

  const avail = checkMirrorEntradaAvailability();

  return {
    success: true,
    competencia: comp,
    total: linha.total,
    espelhadas: linha.espelhadas,
    pendentes: linha.pendentes,
    com_falha: linha.com_falha,
    sem_xml: linha.sem_xml,
    mirror_disponivel: avail.available,
    mirror_base_dir: avail.baseDir,
    mirror_motivo_indisponivel: avail.available ? null : (avail.reason || null),
  };
}

/**
 * Varre todas as NF-e de entrada importadas de uma competência (YYYY-MM)
 * no Belinha ERP e espelha os XMLs que ainda faltam na pasta do Digifarma.
 * @param {object} erpDb - Instância better-sqlite3 do banco Belinha
 * @param {string} [competencia] - Ex: '2026-12' (padrão: mês atual)
 */
function sincronizarXmlsNfeEntradaMesComDigifarma(erpDb, competencia = null) {
  const avail = checkMirrorEntradaAvailability();
  if (!avail.available) {
    return {
      success: false,
      available: false,
      baseDir: avail.baseDir,
      reason: avail.reason,
      copied: 0,
      alreadyExists: 0,
      duplicateBlocked: 0,
      errors: 0,
    };
  }

  const now = new Date();
  const comp = competencia || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

  const rows = erpDb.prepare(`
    SELECT id, invoice_number, access_key, xml_raw
    FROM invoices
    WHERE strftime('%Y-%m', issue_date) = ?
      AND (status IS NULL OR status != 'Cancelada')
      AND access_key IS NOT NULL
      AND xml_raw IS NOT NULL
  `).all(comp);

  const dirCaches = new Map();
  const getCachesForMonth = (ym) => {
    if (dirCaches.has(ym)) return dirCaches.get(ym);
    const dir = path.join(avail.baseDir, ym);
    const fileSet = new Set();
    const cnpjModSerieSet = new Set();
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir)) {
        fileSet.add(f);
        const m = f.match(/^(\d{44})-nfe\.xml$/i);
        if (m) cnpjModSerieSet.add(m[1].slice(6, 34));
      }
    }
    const cache = { fileSet, cnpjModSerieSet };
    dirCaches.set(ym, cache);
    return cache;
  };

  let copied = 0;
  let alreadyExists = 0;
  let duplicateBlocked = 0;
  let skippedInvalid = 0;
  let errors = 0;

  for (const r of rows) {
    const key = String(r.access_key || '').trim();
    if (!/^\d{44}$/.test(key)) {
      skippedInvalid++;
      continue;
    }
    const ym = getYearMonthFromKey(key);
    const { fileSet, cnpjModSerieSet } = getCachesForMonth(ym);
    const res = espelharXmlNfeEntradaNoDigifarma({
      accessKey: key,
      xmlContent: r.xml_raw,
      existingFilesCache: fileSet,
      existingCnpjModSerieCache: cnpjModSerieSet,
    });
    if (res.status === 'copied') {
      copied++;
      try {
        erpDb.prepare(`UPDATE invoices SET digifarma_xml_mirrored = 1, digifarma_xml_mirror_error = NULL WHERE id = ?`).run(r.id);
      } catch (_) {}
    } else if (res.reason === 'already_exists' || res.reason === 'duplicate_nf_number') {
      if (res.reason === 'already_exists') alreadyExists++;
      else duplicateBlocked++;
      try {
        erpDb.prepare(`UPDATE invoices SET digifarma_xml_mirrored = 1, digifarma_xml_mirror_error = NULL WHERE id = ?`).run(r.id);
      } catch (_) {}
    } else if (res.status === 'skipped') skippedInvalid++;
    else {
      errors++;
      // Registra o motivo do erro na nota, como já fazem
      // confirmarImportacaoNfe e reenviarXmlNfeEntradaAoDigifarma, para o
      // erro aparecer na tela de entrada de NF-e em vez de só no contador.
      if (res.status === 'error') {
        try {
          erpDb.prepare(`UPDATE invoices SET digifarma_xml_mirrored = 0, digifarma_xml_mirror_error = ? WHERE id = ?`).run(res.reason || 'Erro ao espelhar XML no Digifarma', r.id);
        } catch (_) {}
      }
    }
  }

  if (copied > 0 || duplicateBlocked > 0) {
    console.log(`[Digifarma XML Mirror Entrada] ${comp}: ${copied} copiado(s), ${alreadyExists} já existia(m), ${duplicateBlocked} bloqueado(s) por duplicidade.`);
  }

  return {
    success: true,
    available: true,
    competencia: comp,
    baseDir: avail.baseDir,
    totalBelinha: rows.length,
    copied,
    alreadyExists,
    duplicateBlocked,
    skippedInvalid,
    errors,
  };
}

module.exports = {
  getDigifarmaXmlNfeEntradaDir,
  getModeloFromKey,
  checkMirrorEntradaAvailability,
  isAuthorizedNfeEntradaXml,
  validarCompetencia,
  obterResumoXmlMirrorEntradaMes,
  espelharXmlNfeEntradaNoDigifarma,
  espelharXmlNfeEntrada,
  sincronizarXmlsNfeEntradaMesComDigifarma,
};
