/**
 * digifarma-xml-mirror.service.js
 * Espelha XMLs autorizados de NFC-e emitidos pelo Belinha PDV para a pasta XMLNFCE do Digifarma,
 * com proteções estritas contra duplicidade (por chave e por Série+Número) e gravação atômica.
 */

const fs = require('fs');
const path = require('path');

function getDigifarmaXmlBaseDir() {
  if (process.env.DIGIFARMA_XML_DIR) {
    return process.env.DIGIFARMA_XML_DIR;
  }
  return process.platform === 'win32'
    ? '\\\\192.168.1.10\\Digifarma\\nfce\\XMLNFCE'
    : '/mnt/digifarma-xmlnfce';
}

/**
 * Valida se o XML é uma NFC-e oficialmente autorizada pela SEFAZ (nfeProc + protNFe, não simulada).
 */
function isAuthorizedSefazXml(xmlContent, accessKey) {
  if (!xmlContent || typeof xmlContent !== 'string') return false;
  if (!accessKey || !/^\d{44}$/.test(String(accessKey).trim())) return false;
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
 * Extrai o identificador único Modelo+Série+Número (posições 20..34 = 14 dígitos: mod(2)+serie(3)+nNF(9)).
 */
function getModSerieNumberFromKey(accessKey) {
  return String(accessKey).trim().slice(20, 34);
}

/**
 * Verifica se o diretório base do Digifarma está montado e acessível para escrita.
 */
function checkMirrorAvailability() {
  const baseDir = getDigifarmaXmlBaseDir();
  try {
    if (!fs.existsSync(baseDir)) {
      return { available: false, baseDir, reason: 'Diretório não encontrado ou compartilhamento não montado.' };
    }
    fs.accessSync(baseDir, fs.constants.R_OK | fs.constants.W_OK);
    // Verifica se parece mesmo a pasta XMLNFCE (ou se está explicitamente configurada)
    const entries = fs.readdirSync(baseDir);
    const hasMonthDirs = entries.some(e => /^20\d{2}-\d{2}$/.test(e));
    if (!hasMonthDirs && process.platform !== 'win32' && !process.env.DIGIFARMA_XML_ALLOW_EMPTY) {
      return {
        available: false,
        baseDir,
        reason: 'Pasta montada está vazia (sem subpastas YYYY-MM). Verifique a montagem CIFS do Digifarma no servidor.',
      };
    }
    return { available: true, baseDir };
  } catch (err) {
    return { available: false, baseDir, reason: err.message };
  }
}

/**
 * Espelha um único XML autorizado para a pasta YYYY-MM do Digifarma sem nunca duplicar.
 * @param {{ accessKey: string, xmlContent: string, existingFilesCache?: Set<string>, existingModSerieCache?: Set<string> }} params
 */
function espelharXmlNoDigifarma({ accessKey, xmlContent, existingFilesCache, existingModSerieCache }) {
  const key = String(accessKey || '').trim();
  if (!isAuthorizedSefazXml(xmlContent, key)) {
    return { status: 'skipped', reason: 'not_authorized_xml', key };
  }

  const avail = checkMirrorAvailability();
  if (!avail.available) {
    return { status: 'unavailable', reason: avail.reason, baseDir: avail.baseDir, key };
  }

  const yearMonth = getYearMonthFromKey(key);
  const targetDir = path.join(avail.baseDir, yearMonth);
  const fileName = `${key}-nfe.xml`;
  const targetFile = path.join(targetDir, fileName);
  const modSerieNum = getModSerieNumberFromKey(key);

  try {
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    // 1. Checagem rápida por chave exata
    if ((existingFilesCache && existingFilesCache.has(fileName)) || fs.existsSync(targetFile)) {
      return { status: 'skipped', reason: 'already_exists', key, fileName };
    }

    // 2. Checagem anti-duplicidade por Modelo + Série + Número da NF (evita dois XMLs para o mesmo número)
    if (existingModSerieCache) {
      if (existingModSerieCache.has(modSerieNum)) {
        return { status: 'skipped', reason: 'duplicate_nf_number', key, modSerieNum };
      }
    } else {
      const files = fs.readdirSync(targetDir);
      const conflict = files.find(f => {
        const m = f.match(/^(\d{44})-nfe\.xml$/i);
        return m && m[1].slice(20, 34) === modSerieNum;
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
    if (existingModSerieCache) existingModSerieCache.add(modSerieNum);

    return { status: 'copied', key, fileName, yearMonth };
  } catch (err) {
    return { status: 'error', reason: err.message, key };
  }
}

/**
 * Varre todas as vendas autorizadas de uma competência (YYYY-MM) no Belinha ERP
 * e espelha os XMLs que ainda faltam na pasta XMLNFCE do Digifarma.
 * @param {object} erpDb - Instância better-sqlite3 do banco Belinha
 * @param {string} [competencia] - Ex: '2026-12' (padrão: mês atual)
 */
function sincronizarXmlsMesComDigifarma(erpDb, competencia = null) {
  const avail = checkMirrorAvailability();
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
    SELECT id, nfe_number, access_key, xml_content
    FROM sales
    WHERE strftime('%Y-%m', sale_date) = ?
      AND (status IS NULL OR status != 'CANCELADA')
      AND fiscal_status = 'AUTORIZADA'
      AND access_key IS NOT NULL
      AND xml_content IS NOT NULL
  `).all(comp);

  // Cache de arquivos existentes por pasta YYYY-MM para máxima velocidade e precisão anti-duplicidade
  const dirCaches = new Map();
  const getCachesForMonth = (ym) => {
    if (dirCaches.has(ym)) return dirCaches.get(ym);
    const dir = path.join(avail.baseDir, ym);
    const fileSet = new Set();
    const modSerieSet = new Set();
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir)) {
        fileSet.add(f);
        const m = f.match(/^(\d{44})-nfe\.xml$/i);
        if (m) modSerieSet.add(m[1].slice(20, 34));
      }
    }
    const cache = { fileSet, modSerieSet };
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
    const { fileSet, modSerieSet } = getCachesForMonth(ym);
    const res = espelharXmlNoDigifarma({
      accessKey: key,
      xmlContent: r.xml_content,
      existingFilesCache: fileSet,
      existingModSerieCache: modSerieSet,
    });
    if (res.status === 'copied') copied++;
    else if (res.reason === 'already_exists') alreadyExists++;
    else if (res.reason === 'duplicate_nf_number') duplicateBlocked++;
    else if (res.status === 'skipped') skippedInvalid++;
    else errors++;
  }

  if (copied > 0 || duplicateBlocked > 0) {
    console.log(`[Digifarma XML Mirror] 📦 ${comp}: ${copied} copiado(s), ${alreadyExists} já existia(m), ${duplicateBlocked} bloqueado(s) por duplicidade.`);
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
  getDigifarmaXmlBaseDir,
  checkMirrorAvailability,
  isAuthorizedSefazXml,
  espelharXmlNoDigifarma,
  sincronizarXmlsMesComDigifarma,
};
