const express = require('express');
const fetchPadrao = require('node-fetch');
const digifarmaPadrao = require('./services/digifarma.service');

/**
 * Módulo de Inventário Rotativo — correções da auditoria de 15/12/2026.
 *
 * Decisões de auditoria (registradas também na PR):
 * - A compensação de vendas usa o PRIMEIRO bip do item (data_hora_bip nunca é
 *   sobrescrito em rebipagens/edições; o último bip vai em data_hora_ultimo_bip).
 * - Os horários do Firebird (VENDA_DATA_HORA) são "relógio de parede" local da
 *   farmácia. A conversão do bip (ISO/UTC) para esse relógio é explícita em
 *   America/Sao_Paulo, independente do fuso do container/servidor.
 * - A finalização só fecha a sessão se TODOS os itens sincronizarem e forem
 *   conferidos por leitura de volta no Digifarma. Falha total ou parcial mantém
 *   a sessão aberta para nova tentativa (a fórmula saldo = contado - vendido
 *   desde o primeiro bip é absoluta, portanto repetir é idempotente).
 * - Produto com COD_BARRAS duplicado no Digifarma NÃO é atualizado: vira erro
 *   explícito no relatório para correção cadastral, em vez de gravar nos dois.
 * - Todas as rotas exigem admin (requireAdmin injetado pelo server.js). Sem o
 *   middleware, as rotas negam acesso (fail-closed).
 * - A coluna de compensação da tela vem das vendas reais do Digifarma
 *   (consulta em /status), não mais do webhook que ninguém chamava. O webhook
 *   é mantido por compatibilidade, também restrito a admin, e a tabela local
 *   só é usada como fallback quando o Digifarma está inacessível.
 */

const FUSO_FARMACIA = 'America/Sao_Paulo';
const TIMEOUT_LOOKUP_MS = 5000;

// Converte um instante (Date) para o relógio de parede da farmácia,
// no formato aceito pelo Firebird: 'YYYY-MM-DD HH:mm:ss'.
function formatarDataFirebird(date) {
  const partes = new Intl.DateTimeFormat('en-CA', {
    timeZone: FUSO_FARMACIA,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date);
  const p = {};
  for (const parte of partes) p[parte.type] = parte.value;
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

// Normaliza um timestamp vindo do Firebird para 'YYYY-MM-DD HH:mm:ss'
// (relógio de parede), para comparação lexicográfica com o bip convertido.
function normalizarTimestampFirebird(valor) {
  if (!valor) return '';
  if (valor instanceof Date) return formatarDataFirebird(valor);
  return String(valor).replace('T', ' ').slice(0, 19);
}

// Parser de moeda brasileira: aceita 1234.56 (número), "1.234,56", "1234,56",
// "R$ 1.234,56" e "1234.56". Retorna NaN para entradas inválidas.
function parseMoedaBR(valor) {
  if (typeof valor === 'number') return valor;
  if (typeof valor !== 'string') return NaN;
  let texto = valor.trim().replace(/^R\$\s*/i, '').replace(/\s+/g, '');
  if (!texto) return NaN;
  if (texto.includes(',')) {
    // Vírgula é o separador decimal; pontos são separadores de milhar.
    texto = texto.replace(/\./g, '').replace(',', '.');
  }
  if (!/^-?\d+(\.\d+)?$/.test(texto)) return NaN;
  return parseFloat(texto);
}

// Gera variações normalizadas de código de barras (remove espaços, trata zeros
// à esquerda entre EAN-13/GTIN-14 e UPC-A) para localizar o mesmo produto no
// Digifarma mesmo quando cadastrado com formato diferente ou em COD_BARRAS_HOSPITALAR.
function buildBarcodeCandidates(codigoOuEan) {
  const raw = String(codigoOuEan || '')
    .replace(/[\r\n\t\x00-\x1F\x7F]/g, '')
    .trim()
    .replace(/\.0+$/, '');
  const cleanNoSpaces = raw.replace(/\s+/g, '');
  if (!raw && !cleanNoSpaces) {
    return { raw: '', cleanNoSpaces: '', candidates: [] };
  }
  const set = new Set();
  if (raw) set.add(raw);
  if (cleanNoSpaces) set.add(cleanNoSpaces);
  if (/^\d+$/.test(cleanNoSpaces)) {
    const semZeros = cleanNoSpaces.replace(/^0+/, '');
    if (semZeros) {
      set.add(semZeros);
      if (semZeros.length >= 6 && semZeros.length <= 13) {
        set.add(semZeros.padStart(13, '0'));
      }
      if (semZeros.length >= 6 && semZeros.length <= 14) {
        set.add(semZeros.padStart(14, '0'));
      }
    }
    if (cleanNoSpaces.length === 14 && cleanNoSpaces.startsWith('0')) {
      set.add(cleanNoSpaces.slice(1));
    }
  }
  return { raw, cleanNoSpaces, candidates: Array.from(set).slice(0, 6) };
}

function montarCondicaoCodigoDigifarma(parsed, incluirProdutoId = false) {
  const partes = [];
  const params = [];
  for (const bc of parsed.candidates) {
    partes.push('COD_BARRAS = ?');
    params.push(bc);
    partes.push('COD_BARRAS_HOSPITALAR = ?');
    params.push(bc);
  }
  if (incluirProdutoId && /^\d+$/.test(parsed.cleanNoSpaces)) {
    const numVal = Number(parsed.cleanNoSpaces);
    if (Number.isFinite(numVal) && numVal > 0 && numVal <= 2147483647) {
      partes.push('PRODUTO_ID = ?');
      params.push(numVal);
    }
  }
  return { where: `(${partes.join(' OR ')})`, params };
}

// Quantidade de bip: padrão 1 quando omitida; rejeita zero, negativa e lixo.
function validarQuantidadeBip(quantidade) {
  if (quantidade === undefined || quantidade === null || quantidade === '') {
    return { ok: true, valor: 1 };
  }
  const valor = Number(quantidade);
  if (!Number.isFinite(valor) || valor <= 0) {
    return { ok: false, erro: 'Quantidade do bip deve ser um número maior que zero.' };
  }
  return { ok: true, valor };
}

function colunaExiste(db, tabela, coluna) {
  const colunas = db.prepare(`PRAGMA table_info(${tabela})`).all();
  return colunas.some(c => c.name === coluna);
}

function tabelaExiste(db, tabela) {
  const row = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tabela);
  return Boolean(row);
}

// Normaliza sale_date + sale_time (ou created_at) do BelinhaPDV para 'YYYY-MM-DD HH:mm:ss'
// (relógio local da farmácia, mesmo formato de formatarDataFirebird).
function normalizarTimestampVendaLocal(saleDate, saleTime, createdAt) {
  const data = String(saleDate || '').trim();
  const hora = String(saleTime || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(data)) {
    const horaNorm = /^\d{2}:\d{2}(:\d{2})?$/.test(hora)
      ? (hora.length === 5 ? `${hora}:00` : hora)
      : '00:00:00';
    return `${data} ${horaNorm}`;
  }
  const criado = String(createdAt || '').trim().replace('T', ' ');
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(criado)) {
    return criado.slice(0, 19);
  }
  return '';
}

// Motivos oficiais do registro H005 do SPED Fiscal (Guia Prático EFD ICMS/IPI)
const MOTIVOS_INVENTARIO_SPED = {
  '01': 'No final no período',
  '02': 'Na mudança de forma de tributação da mercadoria (ICMS)',
  '03': 'Na solicitação da baixa cadastral, paralisação temporária e outras situações',
  '04': 'Na alteração de regime de pagamento - condição do contribuinte',
  '05': 'Por determinação dos fiscos',
  '06': 'Para controle das mercadorias sujeitas ao regime de substituição tributária - restituição/ressarcimento/complementação'
};

function round2(valor) {
  const n = Number(valor);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function round3(valor) {
  const n = Number(valor);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 1000) / 1000;
}

function somenteDigitos(valor) {
  return String(valor || '').replace(/\D/g, '');
}

// Sanitiza texto para campo do arquivo SPED (pipe-delimited): remove '|',
// quebras de linha e acentos básicos para máxima compatibilidade com o PVA.
function sanitizarCampoSped(valor, maxLen = 120) {
  const limpo = String(valor || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[|\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return maxLen > 0 ? limpo.slice(0, maxLen) : limpo;
}

function formatarDecimalSped(valor, casas = 2) {
  const n = Number(valor);
  if (!Number.isFinite(n)) return (0).toFixed(casas).replace('.', ',');
  return n.toFixed(casas).replace('.', ',');
}

// Converte 'YYYY-MM-DD' (ou ISO) para 'DDMMAAAA'.
function formatarDataSped(dataStr) {
  const m = String(dataStr || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return '3112' + String(new Date().getFullYear());
  return `${m[3]}${m[2]}${m[1]}`;
}

function normalizarDataRef(dataStr) {
  const m = String(dataStr || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return `${new Date().getFullYear()}-12-31`;
}

function montarDadosInventarioFiscal({
  empresa = {},
  dataReferencia,
  motivo = '01',
  escopo = 'estoque_completo',
  sessaoId = null,
  itens = [],
  somenteValidos = false
}) {
  const dataRefNorm = normalizarDataRef(dataReferencia);
  const motivoNorm = MOTIVOS_INVENTARIO_SPED[motivo] ? motivo : '01';

  const itensNormalizados = [];
  const itensExcluidos = [];
  let valorTotalCusto = 0;
  let valorTotalVenda = 0;
  let totalUnidades = 0;
  let totalUnidadesExcluidas = 0;
  let valorVendaExcluidos = 0;
  let semNcm = 0;
  let ncmInvalido = 0;
  let semCusto = 0;
  let semEan = 0;

  for (const bruto of itens) {
    const quantidade = round3(bruto.quantidade);
    if (quantidade <= 0) continue;

    const custoUnitario = round2(bruto.custo_unitario);
    const precoVenda = round2(bruto.preco_venda);
    const valorItemCusto = round2(quantidade * custoUnitario);
    const valorItemVenda = round2(quantidade * precoVenda);
    const ncm = somenteDigitos(bruto.ncm);
    const cest = somenteDigitos(bruto.cest);
    const ean = somenteDigitos(bruto.codigo_barras);
    const descricao = String(bruto.descricao || '').trim();
    const unidade = sanitizarCampoSped(bruto.unidade || 'UND', 6).toUpperCase() || 'UND';
    const codItem = sanitizarCampoSped(bruto.codigo_item || ean || descricao, 60);

    const alertas = [];
    if (!ncm) {
      semNcm++;
      alertas.push('SEM_NCM');
    } else if (ncm.length !== 8) {
      ncmInvalido++;
      alertas.push('NCM_INVALIDO');
    }
    if (custoUnitario <= 0) {
      semCusto++;
      alertas.push('SEM_CUSTO');
    }
    if (!ean) {
      semEan++;
      alertas.push('SEM_EAN');
    }
    if (!descricao) {
      alertas.push('SEM_DESCRICAO');
    }
    if (!codItem) {
      alertas.push('SEM_CODIGO');
    }

    // Erros bloqueantes no SPED Fiscal / Receita (SEM_EAN não bloqueia no Bloco H).
    const errosBloqueantes = alertas.filter(a => a !== 'SEM_EAN');
    const registro = {
      codigo_item: codItem,
      codigo_barras: ean,
      descricao,
      unidade,
      ncm,
      cest,
      quantidade,
      custo_unitario: custoUnitario,
      valor_total_custo: valorItemCusto,
      preco_venda: precoVenda,
      valor_total_venda: valorItemVenda,
      origem_custo: bruto.origem_custo || (custoUnitario > 0 ? 'PROD_CMV' : 'SEM_CUSTO'),
      origem_saldo: bruto.origem_saldo || (escopo === 'sessao' ? 'INVENTARIO_SESSAO' : 'DIGIFARMA'),
      alertas
    };

    if (somenteValidos && errosBloqueantes.length > 0) {
      totalUnidadesExcluidas = round3(totalUnidadesExcluidas + quantidade);
      valorVendaExcluidos = round2(valorVendaExcluidos + valorItemVenda);
      itensExcluidos.push(registro);
      continue;
    }

    valorTotalCusto = round2(valorTotalCusto + valorItemCusto);
    valorTotalVenda = round2(valorTotalVenda + valorItemVenda);
    totalUnidades = round3(totalUnidades + quantidade);
    itensNormalizados.push(registro);
  }

  itensNormalizados.sort((a, b) => a.descricao.localeCompare(b.descricao, 'pt-BR'));
  itensExcluidos.sort((a, b) => a.descricao.localeCompare(b.descricao, 'pt-BR'));

  return {
    empresa: {
      cnpj: somenteDigitos(empresa.cnpj || ''),
      razao_social: String(empresa.razao_social || 'BELA FARMA SUL LTDA').trim(),
      nome_fantasia: String(empresa.nome_fantasia || '').trim(),
      inscricao_estadual: somenteDigitos(empresa.inscricao_estadual || ''),
      logradouro: String(empresa.logradouro || '').trim(),
      numero: String(empresa.numero || '').trim(),
      bairro: String(empresa.bairro || '').trim(),
      municipio: String(empresa.municipio || '').trim(),
      cod_municipio_ibge: somenteDigitos(empresa.cod_municipio_ibge || ''),
      uf: String(empresa.uf || 'MG').trim().toUpperCase(),
      cep: somenteDigitos(empresa.cep || ''),
      regime_tributario: Number(empresa.regime_tributario) || 1,
      contador_nome: String(empresa.contador_nome || '').trim(),
      contador_crc: String(empresa.contador_crc || '').trim(),
      contador_cnpj: somenteDigitos(empresa.contador_cnpj || '')
    },
    data_referencia: dataRefNorm,
    motivo: motivoNorm,
    motivo_descricao: MOTIVOS_INVENTARIO_SPED[motivoNorm],
    escopo,
    sessao_id: sessaoId,
    somente_validos: somenteValidos,
    gerado_em: new Date().toISOString(),
    resumo: {
      total_itens: itensNormalizados.length,
      total_unidades: totalUnidades,
      valor_total_custo: valorTotalCusto,
      valor_total_venda: valorTotalVenda,
      total_excluidos: itensExcluidos.length,
      total_unidades_excluidas: totalUnidadesExcluidas,
      valor_venda_excluidos: valorVendaExcluidos,
      alertas: {
        sem_ncm: semNcm,
        ncm_invalido: ncmInvalido,
        sem_custo: semCusto,
        sem_ean: semEan
      }
    },
    itens: itensNormalizados,
    itens_excluidos: itensExcluidos
  };
}

// Gera arquivo TXT no layout oficial do SPED Fiscal (EFD ICMS/IPI) contendo:
// - Bloco 0 (0000, 0001, 0005, 0190, 0200, 0990)
// - Bloco H (H001, H005, H010, H990)
// - Bloco 9 (9001, 9900, 9990, 9999)
// Obs.: como o Bloco H normalmente é mesclado ao SPED mensal pelo escritório
// contábil, todos os totalizadores são fechados e consistentes para importação/conferência.
function gerarArquivoSpedBlocoH(dados) {
  const emp = dados.empresa || {};
  const dataSped = formatarDataSped(dados.data_referencia);
  const anoRef = dados.data_referencia.slice(0, 4);
  const dtIni = `0101${anoRef}`;
  const dtFin = dataSped;
  const indMovH = dados.itens.length > 0 ? '0' : '1';
  const codPerfil = 'A';
  const indAtiv = '1'; // 1 = Outros (comércio varejista)
  const codVer = '019'; // Leiaute EFD ICMS/IPI vigente

  const bloco0 = [
    `|0000|${codVer}|0|${dtIni}|${dtFin}|${sanitizarCampoSped(emp.razao_social, 100)}|${emp.cnpj}|${''}|${sanitizarCampoSped(emp.uf, 2)}|${emp.inscricao_estadual}|${emp.cod_municipio_ibge}|${''}|${''}|${codPerfil}|${indAtiv}|`,
    '|0001|0|',
    `|0005|${sanitizarCampoSped(emp.nome_fantasia || emp.razao_social, 60)}|${emp.cep}|${sanitizarCampoSped(emp.logradouro, 60)}|${sanitizarCampoSped(emp.numero, 10)}||${sanitizarCampoSped(emp.bairro, 60)}||||`
  ];

  const unidades = new Set();
  for (const item of dados.itens) {
    unidades.add(item.unidade || 'UND');
  }
  if (unidades.size === 0) unidades.add('UND');
  for (const und of [...unidades].sort()) {
    const descUnd = und === 'CX' ? 'Caixa' : (und === 'FR' ? 'Frasco' : (und === 'KG' ? 'Quilograma' : 'Unidade'));
    bloco0.push(`|0190|${und}|${descUnd}|`);
  }

  for (const item of dados.itens) {
    // 0200: Tabela de Identificação do Item
    const ncmCampo = item.ncm.length === 8 ? item.ncm : '';
    const cestCampo = item.cest.length === 7 ? item.cest : '';
    bloco0.push(
      `|0200|${item.codigo_item}|${sanitizarCampoSped(item.descricao, 120)}|${item.codigo_barras}||${item.unidade}|00|${ncmCampo}|||${cestCampo}||||`
    );
  }
  bloco0.push(`|0990|${bloco0.length + 1}|`);

  const blocoH = [
    `|H001|${indMovH}|`
  ];
  if (dados.itens.length > 0) {
    blocoH.push(`|H005|${dataSped}|${formatarDecimalSped(dados.resumo.valor_total_custo, 2)}|${dados.motivo}|`);
    for (const item of dados.itens) {
      // H010: Inventário (IND_PROP = 0: item de propriedade do informante e em seu poder)
      blocoH.push(
        `|H010|${item.codigo_item}|${item.unidade}|${formatarDecimalSped(item.quantidade, 3)}|${formatarDecimalSped(item.custo_unitario, 2)}|${formatarDecimalSped(item.valor_total_custo, 2)}|0||||${formatarDecimalSped(item.valor_total_custo, 2)}|`
      );
    }
  }
  blocoH.push(`|H990|${blocoH.length + 1}|`);

  const contagemPorRegistro = new Map();
  for (const linha of [...bloco0, ...blocoH]) {
    const reg = linha.split('|')[1];
    contagemPorRegistro.set(reg, (contagemPorRegistro.get(reg) || 0) + 1);
  }

  // O bloco 9 conta todos os registros anteriores + os próprios 9001, 9900, 9990 e 9999.
  const qtdRegistros9900 = contagemPorRegistro.size + 4; // 9001, 9900, 9990, 9999
  const bloco9 = ['|9001|0|'];
  for (const [reg, qtd] of contagemPorRegistro.entries()) {
    bloco9.push(`|9900|${reg}|${qtd}|`);
  }
  bloco9.push('|9900|9001|1|');
  bloco9.push(`|9900|9900|${qtdRegistros9900}|`);
  bloco9.push('|9900|9990|1|');
  bloco9.push('|9900|9999|1|');
  bloco9.push(`|9990|${bloco9.length + 2}|`);

  const totalLinhas = bloco0.length + blocoH.length + bloco9.length + 1;
  bloco9.push(`|9999|${totalLinhas}|`);

  return [...bloco0, ...blocoH, ...bloco9].join('\r\n') + '\r\n';
}

function escaparCsv(valor) {
  const s = String(valor === undefined || valor === null ? '' : valor).replace(/"/g, '""');
  return `"${s}"`;
}

// Gera planilha CSV fiscal (UTF-8 BOM, separador ';', vírgula decimal) para o contador.
function gerarCsvInventarioFiscal(dados) {
  const linhas = [
    '\uFEFFData Referencia;Motivo;Codigo Interno;EAN;Descricao;Unidade;NCM;CEST;Quantidade;Custo Unitario (R$);Valor Total Custo (R$);Preco Venda Unit (R$);Valor Total Venda (R$);Origem Custo;Origem Saldo;Alertas'
  ];

  const fmtNum = (n, casas) => Number(n || 0).toFixed(casas).replace('.', ',');

  for (const item of dados.itens) {
    linhas.push([
      escaparCsv(dados.data_referencia),
      escaparCsv(`${dados.motivo} - ${dados.motivo_descricao}`),
      escaparCsv(item.codigo_item),
      escaparCsv(item.codigo_barras),
      escaparCsv(item.descricao),
      escaparCsv(item.unidade),
      escaparCsv(item.ncm),
      escaparCsv(item.cest),
      escaparCsv(fmtNum(item.quantidade, 3)),
      escaparCsv(fmtNum(item.custo_unitario, 2)),
      escaparCsv(fmtNum(item.valor_total_custo, 2)),
      escaparCsv(fmtNum(item.preco_venda, 2)),
      escaparCsv(fmtNum(item.valor_total_venda, 2)),
      escaparCsv(item.origem_custo),
      escaparCsv(item.origem_saldo),
      escaparCsv(item.alertas.join(', '))
    ].join(';'));
  }

  linhas.push([
    escaparCsv('TOTAL GERAL'),
    escaparCsv(`${dados.resumo.total_itens} itens`),
    escaparCsv(''),
    escaparCsv(''),
    escaparCsv(''),
    escaparCsv(''),
    escaparCsv(''),
    escaparCsv(''),
    escaparCsv(fmtNum(dados.resumo.total_unidades, 3)),
    escaparCsv(''),
    escaparCsv(fmtNum(dados.resumo.valor_total_custo, 2)),
    escaparCsv(''),
    escaparCsv(fmtNum(dados.resumo.valor_total_venda, 2)),
    escaparCsv(''),
    escaparCsv(''),
    escaparCsv('')
  ].join(';'));

  return linhas.join('\r\n') + '\r\n';
}

function columnSafeAdd(db, tabela, coluna, tipo) {
  if (!colunaExiste(db, tabela, coluna)) {
    db.exec(`ALTER TABLE ${tabela} ADD COLUMN ${coluna} ${tipo}`);
  }
}

/**
 * Garante o schema do inventário (idempotente):
 * - cria tabelas se não existirem;
 * - adiciona colunas novas (ultimo bip, saldo anterior, estado de sincronização);
 * - deduplica itens repetidos da mesma sessão+código somando as contagens
 *   (mantém o primeiro bip) ANTES de criar o índice único;
 * - cria o índice único (sessao_id, codigo_barras).
 */
function ensureInventarioSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessoes_inventario (
      id TEXT PRIMARY KEY,
      data_inicio TEXT NOT NULL,
      data_fim TEXT,
      status TEXT NOT NULL,
      modo_teste INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS itens_inventariados (
      id TEXT PRIMARY KEY,
      sessao_id TEXT NOT NULL,
      codigo_barras TEXT NOT NULL,
      descricao TEXT NOT NULL,
      quantidade_contada INTEGER DEFAULT 1,
      data_hora_bip TEXT NOT NULL,
      FOREIGN KEY(sessao_id) REFERENCES sessoes_inventario(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS vendas_durante_inventario (
      id TEXT PRIMARY KEY,
      sessao_id TEXT NOT NULL,
      codigo_barras TEXT NOT NULL,
      quantidade_vendida REAL NOT NULL,
      data_hora_venda TEXT NOT NULL,
      FOREIGN KEY(sessao_id) REFERENCES sessoes_inventario(id) ON DELETE CASCADE
    );
  `);

  if (!colunaExiste(db, 'sessoes_inventario', 'modo_teste')) {
    db.exec('ALTER TABLE sessoes_inventario ADD COLUMN modo_teste INTEGER DEFAULT 0');
  }
  if (!colunaExiste(db, 'sessoes_inventario', 'data_fim')) {
    db.exec('ALTER TABLE sessoes_inventario ADD COLUMN data_fim TEXT');
  }
  const colunasItem = [
    ['data_hora_ultimo_bip', 'TEXT'],
    ['saldo_anterior', 'REAL'],
    ['vendas_periodo', 'REAL'],
    ['estoque_corrigido', 'REAL'],
    ['sincronizado', 'INTEGER DEFAULT 0'],
    ['erro_sinc', 'TEXT']
  ];
  for (const [coluna, tipo] of colunasItem) {
    columnSafeAdd(db, 'itens_inventariados', coluna, tipo);
  }
  db.exec('UPDATE itens_inventariados SET data_hora_ultimo_bip = data_hora_bip WHERE data_hora_ultimo_bip IS NULL');

  // Deduplicação segura: soma contagens repetidas na linha do primeiro bip.
  const duplicados = db.prepare(`
    SELECT sessao_id, codigo_barras, COUNT(*) AS total
    FROM itens_inventariados
    GROUP BY sessao_id, codigo_barras
    HAVING total > 1
  `).all();

  if (duplicados.length > 0) {
    const deduplicar = db.transaction(() => {
      for (const dup of duplicados) {
        const linhas = db.prepare(`
          SELECT * FROM itens_inventariados
          WHERE sessao_id = ? AND codigo_barras = ?
          ORDER BY datetime(data_hora_bip) ASC, id ASC
        `).all(dup.sessao_id, dup.codigo_barras);
        const [principal, ...extras] = linhas;
        const quantidadeTotal = linhas.reduce((soma, l) => soma + (Number(l.quantidade_contada) || 0), 0);
        const ultimoBip = linhas
          .map(l => l.data_hora_ultimo_bip || l.data_hora_bip)
          .sort()
          .pop();
        const descricaoBoa = linhas.find(l => l.descricao && l.descricao !== 'Produto Desconhecido');
        db.prepare(`
          UPDATE itens_inventariados
          SET quantidade_contada = ?, data_hora_ultimo_bip = ?, descricao = ?
          WHERE id = ?
        `).run(
          quantidadeTotal,
          ultimoBip,
          descricaoBoa ? descricaoBoa.descricao : principal.descricao,
          principal.id
        );
        for (const extra of extras) {
          db.prepare('DELETE FROM itens_inventariados WHERE id = ?').run(extra.id);
        }
      }
    });
    deduplicar();
  }

  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_itens_inv_sessao_codigo ON itens_inventariados(sessao_id, codigo_barras)');

  // Issue #59: cache local por computador/terminal + envios idempotentes
  db.exec(`
    CREATE TABLE IF NOT EXISTS inventario_caches_terminais (
      id TEXT PRIMARY KEY,
      sessao_id TEXT NOT NULL,
      terminal_id TEXT NOT NULL,
      terminal_nome TEXT NOT NULL,
      usuario_nome TEXT,
      status TEXT NOT NULL DEFAULT 'aberto',
      itens_estimados INTEGER DEFAULT 0,
      unidades_estimadas REAL DEFAULT 0,
      envio_idempotency_key TEXT,
      iniciado_em TEXT NOT NULL,
      atualizado_em TEXT NOT NULL,
      enviado_em TEXT,
      descartado_em TEXT,
      descartado_por TEXT,
      motivo_descarte TEXT,
      UNIQUE(sessao_id, terminal_id),
      FOREIGN KEY(sessao_id) REFERENCES sessoes_inventario(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS inventario_cache_envios (
      id TEXT PRIMARY KEY,
      sessao_id TEXT NOT NULL,
      terminal_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      itens_json TEXT NOT NULL,
      qtd_itens INTEGER DEFAULT 0,
      qtd_unidades REAL DEFAULT 0,
      enviado_em TEXT NOT NULL,
      UNIQUE(sessao_id, terminal_id, idempotency_key),
      FOREIGN KEY(sessao_id) REFERENCES sessoes_inventario(id) ON DELETE CASCADE
    );
  `);
}

module.exports = function (db, deps = {}) {
  const queryDigifarma = deps.queryDigifarma || digifarmaPadrao.queryDigifarma;
  const getDigifarmaConnection = deps.getDigifarmaConnection || digifarmaPadrao.getDigifarmaConnection;
  const fetchFn = deps.fetch || fetchPadrao;
  const lookupTimeoutMs = deps.lookupTimeoutMs || TIMEOUT_LOOKUP_MS;
  const requireAdmin = deps.requireAdmin || ((req, res) => res.status(403).json({
    error: 'Acesso restrito a administradores.',
    code: 'FORBIDDEN_ADMIN_ONLY'
  }));

  ensureInventarioSchema(db);

  const router = express.Router();
  const finalizacoesEmAndamento = new Set();

  // Busca a sessão e garante que está aberta (e não em finalização); responde o erro e retorna null.
  function sessaoAbertaOuErro(res, sessaoId, opcoes = {}) {
    const session = db.prepare('SELECT * FROM sessoes_inventario WHERE id = ?').get(sessaoId);
    if (!session) {
      res.status(404).json({ error: 'Sessão de inventário não encontrada.' });
      return null;
    }
    if (session.status !== 'aberto') {
      res.status(409).json({ error: 'Sessão de inventário já finalizada; contagens não podem ser alteradas.' });
      return null;
    }
    if (!opcoes.ignorarEmAndamento && finalizacoesEmAndamento.has(sessaoId)) {
      res.status(409).json({
        error: 'Finalização em andamento nesta sessão. Aguarde concluir antes de bipar ou alterar contagens.',
        code: 'FINALIZACAO_EM_ANDAMENTO'
      });
      return null;
    }
    return session;
  }

  function listarCachesSessao(sessaoId) {
    const caches = db.prepare(`
      SELECT *
      FROM inventario_caches_terminais
      WHERE sessao_id = ?
      ORDER BY datetime(iniciado_em) ASC, id ASC
    `).all(sessaoId);
    const pendentesCount = caches.filter(c => c.status === 'aberto').length;
    return { caches, pendentesCount };
  }

  function resolverDescricaoCacheLocal(codigoBarras) {
    try {
      const barcodeParsed = buildBarcodeCandidates(codigoBarras);
      if (barcodeParsed.candidates.length === 0 || !tabelaExiste(db, 'digifarma_products_cache')) return '';
      const colsCache = new Set(db.prepare('PRAGMA table_info(digifarma_products_cache)').all().map(c => c.name));
      const temHosp = colsCache.has('codigo_barras_hospitalar');
      const ph = barcodeParsed.candidates.map(() => '?').join(', ');
      const sqlCache = temHosp
        ? `SELECT descricao FROM digifarma_products_cache WHERE codigo_barras IN (${ph}) OR codigo_barras_hospitalar IN (${ph}) OR produto_id IN (${ph}) LIMIT 1`
        : `SELECT descricao FROM digifarma_products_cache WHERE codigo_barras IN (${ph}) OR produto_id IN (${ph}) LIMIT 1`;
      const paramsCache = temHosp
        ? [...barcodeParsed.candidates, ...barcodeParsed.candidates, ...barcodeParsed.candidates]
        : [...barcodeParsed.candidates, ...barcodeParsed.candidates];
      const row = db.prepare(sqlCache).get(...paramsCache);
      return row && row.descricao ? String(row.descricao).trim() : '';
    } catch (_) {
      return '';
    }
  }

  // Consulta vendas locais do BelinhaPDV (sales/sale_items) após o primeiro bip
  // de cada item, com blindagem contra duplicidade com o Digifarma:
  // - Quando incluirSincronizadas === false (padrão com Digifarma online),
  //   retorna APENAS vendas ainda não sincronizadas (PENDENTE/ERRO/FALHA e sem
  //   digifarma_venda_id válido / ausente do conjunto retornado pelo Firebird).
  // - Quando incluirSincronizadas === true (fallback offline em /status),
  //   inclui todas as vendas locais não canceladas.
  function vendasBelinhaLocais(items, opcoes = {}) {
    const incluirSincronizadas = Boolean(opcoes.incluirSincronizadas);
    const vendaNotaIdsNoDigifarma = opcoes.vendaNotaIdsNoDigifarma || new Set();
    const produtoIdPorCodigo = opcoes.produtoIdPorCodigo || new Map();

    const porCodigo = new Map(items.map(i => [i.codigo_barras, 0]));
    const vendasPendentes = [];

    if (items.length === 0 || !tabelaExiste(db, 'sales') || !tabelaExiste(db, 'sale_items')) {
      return { porCodigo, vendasPendentes };
    }

    const bipPorCodigo = new Map(items.map(i => [
      i.codigo_barras,
      formatarDataFirebird(new Date(i.data_hora_bip))
    ]));
    const bipMaisAntigo = [...bipPorCodigo.values()].sort()[0];
    const dataMaisAntiga = bipMaisAntigo.slice(0, 10);

    // Mapeia product_id -> codigo_barras (via cache local e mapa opcional)
    // para casar vendas do BelinhaPDV mesmo quando barcode estiver vazio.
    const codigosPorProductId = new Map();
    const registrarVinculoProdutoId = (prodId, codigoBarras) => {
      const pid = String(prodId || '').trim();
      const cb = String(codigoBarras || '').trim();
      if (!pid || !cb || !porCodigo.has(cb)) return;
      if (!codigosPorProductId.has(pid)) codigosPorProductId.set(pid, new Set());
      codigosPorProductId.get(pid).add(cb);
    };

    for (const [cb, pid] of produtoIdPorCodigo.entries()) {
      registrarVinculoProdutoId(pid, cb);
    }

    if (tabelaExiste(db, 'digifarma_products_cache')) {
      const codigos = [...porCodigo.keys()];
      for (let inicio = 0; inicio < codigos.length; inicio += 200) {
        const lote = codigos.slice(inicio, inicio + 200);
        const placeholders = lote.map(() => '?').join(', ');
        const rows = db.prepare(`
          SELECT codigo_barras, produto_id
          FROM digifarma_products_cache
          WHERE codigo_barras IN (${placeholders})
        `).all(...lote);
        for (const r of rows) {
          registrarVinculoProdutoId(r.produto_id, r.codigo_barras);
        }
      }
    }

    const sCols = new Set(db.prepare('PRAGMA table_info(sales)').all().map(c => c.name));
    const siCols = new Set(db.prepare('PRAGMA table_info(sale_items)').all().map(c => c.name));
    const exprSyncStatus = sCols.has('digifarma_sync_status') ? 's.digifarma_sync_status' : "'PENDENTE'";
    const exprVendaId = sCols.has('digifarma_venda_id') ? 's.digifarma_venda_id' : 'NULL';
    const exprCreatedAt = sCols.has('created_at') ? 's.created_at' : 'NULL';
    const exprIsCancelled = siCols.has('is_cancelled') ? 'COALESCE(si.is_cancelled, 0)' : '0';

    const linhas = db.prepare(`
      SELECT
        si.id AS sale_item_id,
        s.id AS sale_id,
        s.sale_date,
        s.sale_time,
        ${exprCreatedAt} AS created_at,
        ${exprSyncStatus} AS digifarma_sync_status,
        ${exprVendaId} AS digifarma_venda_id,
        si.barcode,
        si.product_code,
        si.quantity
      FROM sale_items si
      JOIN sales s ON si.sale_id = s.id
      WHERE UPPER(COALESCE(s.status, 'CONCLUIDA')) NOT IN ('CANCELADA', 'CANCELADO')
        AND ${exprIsCancelled} = 0
        AND (
          s.sale_date >= ?
          OR (s.sale_date IS NULL AND ${exprCreatedAt} >= ?)
        )
    `).all(dataMaisAntiga, bipMaisAntigo);

    const itensContabilizados = new Set();

    for (const linha of linhas) {
      if (itensContabilizados.has(linha.sale_item_id)) continue;

      const syncStatus = String(linha.digifarma_sync_status || 'PENDENTE').trim().toUpperCase();
      const digifarmaVendaId = Number(linha.digifarma_venda_id);
      const temVendaIdValido = Number.isFinite(digifarmaVendaId) && digifarmaVendaId > 0;
      const jaSincronizada = syncStatus === 'SINCRONIZADO' || temVendaIdValido ||
        (temVendaIdValido && vendaNotaIdsNoDigifarma.has(digifarmaVendaId));

      if (!incluirSincronizadas && jaSincronizada) {
        continue;
      }

      const quando = normalizarTimestampVendaLocal(linha.sale_date, linha.sale_time, linha.created_at);
      if (!quando) continue;

      const barcode = String(linha.barcode || '').trim();
      const productCode = String(linha.product_code || '').trim();

      let codigoAlvo = null;
      if (barcode && porCodigo.has(barcode)) {
        codigoAlvo = barcode;
      } else if (productCode && porCodigo.has(productCode)) {
        codigoAlvo = productCode;
      } else if (productCode && codigosPorProductId.has(productCode)) {
        const candidatos = [...codigosPorProductId.get(productCode)];
        if (candidatos.length === 1) {
          codigoAlvo = candidatos[0];
        }
      }

      if (!codigoAlvo) continue;
      if (quando < bipPorCodigo.get(codigoAlvo)) continue;

      const qtd = Number(linha.quantity) || 0;
      if (qtd <= 0) continue;

      itensContabilizados.add(linha.sale_item_id);
      porCodigo.set(codigoAlvo, porCodigo.get(codigoAlvo) + qtd);

      if (!jaSincronizada) {
        vendasPendentes.push({
          sale_id: linha.sale_id,
          codigo_barras: codigoAlvo,
          quantidade: qtd,
          status_sync: syncStatus,
          data_hora: quando
        });
      }
    }

    return { porCodigo, vendasPendentes };
  }

  // Soma das vendas reais no Digifarma após o primeiro bip de cada item,
  // complementada pelas vendas do BelinhaPDV ainda não sincronizadas (sem duplicar).
  // Retorna { porCodigo, porCodigoDigifarma, porCodigoBelinhaPendentes, vendasPendentes, fonte }.
  async function vendasDesdePrimeiroBip(session, items) {
    const porCodigo = new Map(items.map(i => [i.codigo_barras, 0]));
    const porCodigoDigifarma = new Map(items.map(i => [i.codigo_barras, 0]));
    const porCodigoBelinhaPendentes = new Map(items.map(i => [i.codigo_barras, 0]));
    if (items.length === 0) {
      return {
        porCodigo,
        porCodigoDigifarma,
        porCodigoBelinhaPendentes,
        vendasPendentes: [],
        fonte: 'digifarma'
      };
    }

    try {
      const bipPorCodigo = new Map(items.map(i => [
        i.codigo_barras,
        formatarDataFirebird(new Date(i.data_hora_bip))
      ]));
      const bipMaisAntigo = [...bipPorCodigo.values()].sort()[0];
      const codigos = [...porCodigo.keys()];
      const vendaNotaIdsNoDigifarma = new Set();

      // Consulta em lotes para não estourar o limite de parâmetros.
      for (let inicio = 0; inicio < codigos.length; inicio += 200) {
        const lote = codigos.slice(inicio, inicio + 200);
        const placeholders = lote.map(() => '?').join(', ');
        const linhas = await queryDigifarma(`
          SELECT v.VENDA_NOTA_ID AS VENDA_NOTA_ID,
                 p.COD_BARRAS AS COD_BARRAS,
                 v.VENDA_DATA_HORA AS VENDA_DATA_HORA,
                 COALESCE(SUM(iv.ITEMVEND_QUANT), 0) AS QTD
          FROM ITEM_VENDAS iv
          JOIN CAB_VENDAS v ON iv.VENDA_NOTA_ID = v.VENDA_NOTA_ID
          JOIN PRODUTOS p ON iv.PRODUTO_ID = p.PRODUTO_ID
          WHERE v.CANCELADO <> 'S'
            AND v.CAIXA_ID > 0
            AND v.VENDA_DATA_HORA >= ?
            AND p.COD_BARRAS IN (${placeholders})
          GROUP BY v.VENDA_NOTA_ID, p.COD_BARRAS, v.VENDA_DATA_HORA
        `, [bipMaisAntigo, ...lote]);

        for (const linha of linhas || []) {
          if (linha.VENDA_NOTA_ID !== undefined && linha.VENDA_NOTA_ID !== null) {
            vendaNotaIdsNoDigifarma.add(Number(linha.VENDA_NOTA_ID));
          }
          const codigo = String(linha.COD_BARRAS || '').trim();
          if (!porCodigo.has(codigo)) continue;
          const quando = normalizarTimestampFirebird(linha.VENDA_DATA_HORA);
          if (quando >= bipPorCodigo.get(codigo)) {
            const qtd = Number(linha.QTD) || 0;
            porCodigoDigifarma.set(codigo, porCodigoDigifarma.get(codigo) + qtd);
            porCodigo.set(codigo, porCodigo.get(codigo) + qtd);
          }
        }
      }

      // Complementa com vendas locais do BelinhaPDV ainda não sincronizadas no Digifarma.
      const belinha = vendasBelinhaLocais(items, {
        incluirSincronizadas: false,
        vendaNotaIdsNoDigifarma
      });
      for (const [codigo, qtd] of belinha.porCodigo.entries()) {
        if (qtd > 0) {
          porCodigoBelinhaPendentes.set(codigo, qtd);
          porCodigo.set(codigo, (porCodigo.get(codigo) || 0) + qtd);
        }
      }

      return {
        porCodigo,
        porCodigoDigifarma,
        porCodigoBelinhaPendentes,
        vendasPendentes: belinha.vendasPendentes,
        fonte: 'digifarma'
      };
    } catch (e) {
      console.warn('[Inventário API] Vendas reais indisponíveis, usando fallback local:', e.message);
      for (const item of items) {
        const row = db.prepare(`
          SELECT COALESCE(SUM(quantidade_vendida), 0) AS total
          FROM vendas_durante_inventario
          WHERE sessao_id = ? AND codigo_barras = ?
        `).get(session.id, item.codigo_barras);
        const total = row ? Number(row.total) || 0 : 0;
        porCodigo.set(item.codigo_barras, total);
      }
      const belinha = vendasBelinhaLocais(items, { incluirSincronizadas: true });
      for (const [codigo, qtd] of belinha.porCodigo.entries()) {
        if (qtd > 0) {
          porCodigoBelinhaPendentes.set(codigo, qtd);
          porCodigo.set(codigo, (porCodigo.get(codigo) || 0) + qtd);
        }
      }
      return {
        porCodigo,
        porCodigoDigifarma,
        porCodigoBelinhaPendentes,
        vendasPendentes: belinha.vendasPendentes,
        fonte: 'local-fallback'
      };
    }
  }

  // 1. Status da sessão atual (compensação a partir das vendas reais)
  router.get('/status', requireAdmin, async (req, res) => {
    try {
      const activeSession = db.prepare("SELECT * FROM sessoes_inventario WHERE status = 'aberto' ORDER BY data_inicio DESC").get();
      if (!activeSession) {
        return res.json({ active: false });
      }

      const items = db.prepare(`
        SELECT codigo_barras, descricao, quantidade_contada, data_hora_bip, data_hora_ultimo_bip,
               sincronizado, erro_sinc
        FROM itens_inventariados
        WHERE sessao_id = ?
        ORDER BY datetime(COALESCE(data_hora_ultimo_bip, data_hora_bip)) DESC
      `).all(activeSession.id);

      const {
        porCodigo,
        porCodigoDigifarma,
        porCodigoBelinhaPendentes,
        vendasPendentes,
        fonte
      } = await vendasDesdePrimeiroBip(activeSession, items);
      const itemsWithSales = items.map(item => ({
        ...item,
        quantidade_vendida: porCodigo.get(item.codigo_barras) || 0,
        vendas_digifarma: porCodigoDigifarma.get(item.codigo_barras) || 0,
        vendas_belinha_pendentes: porCodigoBelinhaPendentes.get(item.codigo_barras) || 0
      }));
      const pendenciasBelinhaTotal = vendasPendentes.reduce((soma, v) => soma + (Number(v.quantidade) || 0), 0);
      const { caches, pendentesCount } = listarCachesSessao(activeSession.id);

      res.json({
        active: true,
        session: activeSession,
        items: itemsWithSales,
        vendas_fonte: fonte,
        pendencias_belinha_total: pendenciasBelinhaTotal,
        caches_terminais: caches,
        caches_pendentes_count: pendentesCount
      });
    } catch (err) {
      console.error('[Inventário API] Erro em /status:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // 2. Iniciar nova sessão de contagem
  router.post('/iniciar', requireAdmin, (req, res) => {
    try {
      const activeSession = db.prepare("SELECT * FROM sessoes_inventario WHERE status = 'aberto'").get();
      if (activeSession) {
        return res.status(400).json({ error: 'Já existe uma sessão de inventário aberta.' });
      }

      const sessaoId = 'inv_' + Date.now();
      const dataInicio = new Date().toISOString();
      const modoTeste = req.body.modo_teste ? 1 : 0;

      db.prepare("INSERT INTO sessoes_inventario (id, data_inicio, status, modo_teste) VALUES (?, ?, 'aberto', ?)")
        .run(sessaoId, dataInicio, modoTeste);

      res.json({
        success: true,
        session: { id: sessaoId, data_inicio: dataInicio, status: 'aberto', modo_teste: modoTeste }
      });
    } catch (err) {
      console.error('[Inventário API] Erro em /iniciar:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // 3. Registrar bip de código de barras (upsert atômico; primeiro bip preservado)
  router.post('/bip', requireAdmin, async (req, res) => {
    try {
      const { codigo_barras, sessao_id, descricao, quantidade } = req.body;
      if (!codigo_barras || !sessao_id) {
        return res.status(400).json({ error: 'codigo_barras e sessao_id são obrigatórios.' });
      }

      const session = sessaoAbertaOuErro(res, sessao_id);
      if (!session) return;

      const validacao = validarQuantidadeBip(quantidade);
      if (!validacao.ok) {
        return res.status(400).json({ error: validacao.erro });
      }
      const qtyToAdd = validacao.valor;
      const barcodeParsed = buildBarcodeCandidates(codigo_barras);
      const barcodeKey = barcodeParsed.cleanNoSpaces || String(codigo_barras).trim();
      if (!barcodeKey || barcodeKey.length > 14 || /[^0-9A-Za-z._-]/.test(barcodeKey)) {
        return res.status(400).json({
          error: `Código de barras inválido ("${barcodeKey}"). Use apenas código de até 14 caracteres (sem "*" ou símbolos).`
        });
      }
      let resolvedDesc = '';

      try {
        if (barcodeParsed.candidates.length > 0 && tabelaExiste(db, 'digifarma_products_cache')) {
          const colsCache = new Set(db.prepare('PRAGMA table_info(digifarma_products_cache)').all().map(c => c.name));
          const temHosp = colsCache.has('codigo_barras_hospitalar');
          const ph = barcodeParsed.candidates.map(() => '?').join(', ');
          const sqlCache = temHosp
            ? `SELECT descricao FROM digifarma_products_cache WHERE codigo_barras IN (${ph}) OR codigo_barras_hospitalar IN (${ph}) OR produto_id IN (${ph}) LIMIT 1`
            : `SELECT descricao FROM digifarma_products_cache WHERE codigo_barras IN (${ph}) OR produto_id IN (${ph}) LIMIT 1`;
          const paramsCache = temHosp
            ? [...barcodeParsed.candidates, ...barcodeParsed.candidates, ...barcodeParsed.candidates]
            : [...barcodeParsed.candidates, ...barcodeParsed.candidates];
          const cachedProd = db.prepare(sqlCache).get(...paramsCache);
          if (cachedProd) resolvedDesc = cachedProd.descricao;
        }
      } catch (e) {
        console.warn(`[Inventário API] Falha ao consultar produto no cache local para EAN ${barcodeKey}:`, e.message);
      }

      if (!resolvedDesc) {
        try {
          let prodResult = [];
          const cond = montarCondicaoCodigoDigifarma(barcodeParsed, true);
          try {
            prodResult = await queryDigifarma(
              `SELECT PRODUTO FROM PRODUTOS WHERE ${cond.where}`,
              cond.params
            );
          } catch (hospErr) {
            // Fallback caso o ambiente/mock não suporte COD_BARRAS_HOSPITALAR.
            const ph = barcodeParsed.candidates.map(() => '?').join(', ');
            const isNumeric = /^\d+$/.test(barcodeKey);
            const val = isNumeric ? parseInt(barcodeKey, 10) : NaN;
            if (isNumeric && val <= 2147483647) {
              prodResult = await queryDigifarma(
                `SELECT PRODUTO FROM PRODUTOS WHERE COD_BARRAS IN (${ph}) OR PRODUTO_ID = ?`,
                [...barcodeParsed.candidates, val]
              );
            } else {
              prodResult = await queryDigifarma(
                `SELECT PRODUTO FROM PRODUTOS WHERE COD_BARRAS IN (${ph})`,
                barcodeParsed.candidates
              );
            }
          }
          if (prodResult && prodResult.length > 0) {
            resolvedDesc = prodResult[0].PRODUTO;
          }
        } catch (e) {
          console.warn(`[Inventário API] Falha ao consultar produto no Digifarma para EAN ${barcodeKey}:`, e.message);
        }
      }

      const finalDesc = resolvedDesc || descricao || 'Produto Desconhecido';
      const timestamp = new Date().toISOString();
      const itemId = 'item_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6);

      // Upsert atômico pelo índice único (sessao_id, codigo_barras):
      // rebipagem soma a quantidade e atualiza só o último bip — o primeiro
      // bip (base da compensação de vendas) nunca é sobrescrito.
      db.prepare(`
        INSERT INTO itens_inventariados
          (id, sessao_id, codigo_barras, descricao, quantidade_contada, data_hora_bip, data_hora_ultimo_bip)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(sessao_id, codigo_barras) DO UPDATE SET
          quantidade_contada = itens_inventariados.quantidade_contada + excluded.quantidade_contada,
          data_hora_ultimo_bip = excluded.data_hora_ultimo_bip,
          descricao = CASE
            WHEN itens_inventariados.descricao = 'Produto Desconhecido'
             AND excluded.descricao <> 'Produto Desconhecido'
            THEN excluded.descricao
            ELSE itens_inventariados.descricao
          END
      `).run(itemId, sessao_id, codigo_barras, finalDesc, qtyToAdd, timestamp, timestamp);

      const item = db.prepare('SELECT * FROM itens_inventariados WHERE sessao_id = ? AND codigo_barras = ?')
        .get(sessao_id, codigo_barras);

      res.json({
        success: true,
        item: {
          codigo_barras,
          descricao: item.descricao,
          quantidade_contada: item.quantidade_contada,
          data_hora_bip: item.data_hora_bip,
          data_hora_ultimo_bip: item.data_hora_ultimo_bip,
          isNew: item.id === itemId,
          isUnknown: !resolvedDesc && !descricao && item.descricao === 'Produto Desconhecido'
        }
      });
    } catch (err) {
      console.error('[Inventário API] Erro em /bip:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // 4. Atualizar descrição de item desconhecido (somente sessão aberta)
  router.put('/item/descricao', requireAdmin, (req, res) => {
    try {
      const { sessao_id, codigo_barras, descricao } = req.body;
      if (!sessao_id || !codigo_barras || !descricao) {
        return res.status(400).json({ error: 'sessao_id, codigo_barras e descricao são obrigatórios.' });
      }
      if (!sessaoAbertaOuErro(res, sessao_id)) return;

      const result = db.prepare('UPDATE itens_inventariados SET descricao = ? WHERE sessao_id = ? AND codigo_barras = ?')
        .run(descricao, sessao_id, codigo_barras);

      if (result.changes === 0) {
        return res.status(404).json({ error: 'Item não encontrado nesta sessão.' });
      }
      res.json({ success: true });
    } catch (err) {
      console.error('[Inventário API] Erro ao editar descrição:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // 5. Webhook de vendas do PDV (compatibilidade; a tela usa as vendas reais
  //    do Digifarma via /status). Comparação pelo primeiro bip.
  router.post('/webhook-venda', requireAdmin, (req, res) => {
    try {
      const { items } = req.body;
      if (!Array.isArray(items)) {
        return res.status(400).json({ error: 'Parâmetro items deve ser um array.' });
      }

      const activeSession = db.prepare("SELECT * FROM sessoes_inventario WHERE status = 'aberto'").get();
      if (!activeSession) {
        return res.json({ success: true, message: 'Nenhuma sessão de inventário ativa. Venda ignorada para compensação.' });
      }

      let countCompensated = 0;
      for (const saleItem of items) {
        const { codigo_barras, quantidade_vendida, data_hora_venda } = saleItem;
        if (!codigo_barras || !quantidade_vendida) continue;

        const bipRecord = db.prepare('SELECT * FROM itens_inventariados WHERE sessao_id = ? AND codigo_barras = ?')
          .get(activeSession.id, codigo_barras);

        if (bipRecord) {
          const timestampVenda = new Date(data_hora_venda || new Date());
          const timestampPrimeiroBip = new Date(bipRecord.data_hora_bip);

          if (timestampVenda > timestampPrimeiroBip) {
            const saleId = 'sale_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6);
            db.prepare(`
              INSERT INTO vendas_durante_inventario (id, sessao_id, codigo_barras, quantidade_vendida, data_hora_venda)
              VALUES (?, ?, ?, ?, ?)
            `).run(saleId, activeSession.id, codigo_barras, parseFloat(quantidade_vendida), timestampVenda.toISOString());
            countCompensated++;
          }
        }
      }

      res.json({ success: true, compensatedCount: countCompensated });
    } catch (err) {
      console.error('[Inventário API] Erro em /webhook-venda:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // 6. Finalizar e compensar estoque no Digifarma.
  //    A sessão só fecha se todos os itens sincronizarem e a leitura de volta
  //    confirmar o saldo. Em falha, a sessão permanece aberta para retry.
  router.post('/finalizar', requireAdmin, async (req, res) => {
    const { sessao_id } = req.body || {};
    if (!sessao_id) {
      return res.status(400).json({ error: 'sessao_id é obrigatório.' });
    }
    if (finalizacoesEmAndamento.has(sessao_id)) {
      return res.status(409).json({ error: 'Finalização já em andamento para esta sessão. Aguarde concluir.' });
    }

    let dbFirebird = null;
    finalizacoesEmAndamento.add(sessao_id);
    try {
      const session = sessaoAbertaOuErro(res, sessao_id, { ignorarEmAndamento: true });
      if (!session) return;

      // Issue #59: bloqueia finalização se houver cache local de computador ainda aberto (não enviado nem descartado).
      const cachesAbertos = db.prepare(`
        SELECT *
        FROM inventario_caches_terminais
        WHERE sessao_id = ? AND status = 'aberto'
        ORDER BY datetime(iniciado_em) ASC, id ASC
      `).all(sessao_id);
      if (cachesAbertos.length > 0) {
        const nomesPendentes = cachesAbertos.map(c => c.terminal_nome || c.terminal_id).join(', ');
        return res.status(409).json({
          success: false,
          code: 'CACHES_PENDENTES',
          sessao_id,
          error: `Não é possível finalizar: há computador(es) com contagem local ainda não enviada (${nomesPendentes}). Envie a contagem ou descarte explicitamente o cache pendente antes de finalizar.`,
          caches_pendentes: cachesAbertos
        });
      }

      const items = db.prepare('SELECT * FROM itens_inventariados WHERE sessao_id = ? ORDER BY descricao').all(sessao_id);
      const modoTeste = session.modo_teste === 1;

      const data30DiasAtras = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      const data30AtrasStr = formatarDataFirebird(data30DiasAtras);

      if (!modoTeste) {
        try {
          dbFirebird = await getDigifarmaConnection();
        } catch (connErr) {
          const relatorio = items.map(item => ({
            codigo_barras: item.codigo_barras,
            descricao: item.descricao,
            quantidade_contada: item.quantidade_contada,
            vendas_periodo: 0,
            saldo_anterior: item.saldo_anterior,
            estoque_corrigido: null,
            divergencia: null,
            giro_30d: 0,
            media_diaria: 0,
            dias_cobertura: 999,
            status_estoque: 'Normal',
            sincronizado: false,
            erro_sinc: 'Digifarma inacessível na finalização.'
          }));
          return res.status(503).json({
            success: false,
            sessao_id,
            error: 'Digifarma inacessível: nenhum estoque foi alterado e a sessão continua aberta. Verifique a conexão e tente finalizar novamente.',
            falhas: relatorio.map(r => ({ codigo_barras: r.codigo_barras, descricao: r.descricao, erro: r.erro_sinc })),
            relatorio
          });
        }
      }

      const reports = [];
      const falhas = [];

      // No modo real, impede finalizar se houver vendas do BelinhaPDV ainda não
      // sincronizadas no Digifarma para algum item contado: o sync posterior de
      // vendas executa `PROD_SALDO = PROD_SALDO - qtd`, o que causaria baixa dupla.
      if (!modoTeste) {
        const belinhaCheck = vendasBelinhaLocais(items, { incluirSincronizadas: false });
        if (belinhaCheck.vendasPendentes.length > 0) {
          const qtdVendas = new Set(belinhaCheck.vendasPendentes.map(v => v.sale_id)).size;
          return res.status(409).json({
            success: false,
            code: 'BELINHA_SYNC_PENDENTE',
            sessao_id,
            error: `Existem ${qtdVendas} venda(s) do BelinhaPDV pendente(s) de sincronização com o Digifarma para itens desta contagem. Sincronize o BelinhaPDV antes de finalizar para evitar baixa dupla no estoque.`,
            vendas_pendentes: belinhaCheck.vendasPendentes
          });
        }
      }

      for (const item of items) {
        let totalVendido = 0;
        let vendasDigifarmaItem = 0;
        let vendasBelinhaPendItem = 0;
        let estoqueCorrigido = null;
        let saldoAnterior = item.saldo_anterior;
        let syncSuccess = false;
        let dbErr = null;
        let totalVendido30Dias = 0;

        try {
          if (modoTeste) {
            // Simulação: compensa com vendas reais do Digifarma + pendentes do
            // BelinhaPDV (sem duplicar as já sincronizadas). Nada é gravado.
            try {
              const resVendas = await vendasDesdePrimeiroBip(session, [item]);
              totalVendido = resVendas.porCodigo.get(item.codigo_barras) || 0;
              vendasDigifarmaItem = resVendas.porCodigoDigifarma.get(item.codigo_barras) || 0;
              vendasBelinhaPendItem = resVendas.porCodigoBelinhaPendentes.get(item.codigo_barras) || 0;
            } catch (e) {
              totalVendido = 0;
              vendasDigifarmaItem = 0;
              vendasBelinhaPendItem = 0;
            }
            if (saldoAnterior === null || saldoAnterior === undefined) {
              try {
                const cache = db.prepare('SELECT estoque_atual FROM digifarma_products_cache WHERE codigo_barras = ?').get(item.codigo_barras);
                saldoAnterior = cache ? Number(cache.estoque_atual) : null;
              } catch (e) { saldoAnterior = null; }
            }
            estoqueCorrigido = Math.max(0, item.quantidade_contada - totalVendido);
            syncSuccess = true;
            dbErr = 'Simulado (Modo de Teste)';
          } else {
            // 1. Localiza o produto por COD_BARRAS, COD_BARRAS_HOSPITALAR ou variações
            //    de zeros à esquerda: prioriza ativo + match exato em COD_BARRAS para
            //    evitar falso erro de duplicidade quando outro cadastro só tem o código
            //    no campo hospitalar, com zeros à esquerda diferentes ou está inativo.
            const itemBarcodeStr = String(item.codigo_barras || '').trim();
            if (!itemBarcodeStr || itemBarcodeStr.length > 14 || /[^0-9A-Za-z._-]/.test(itemBarcodeStr)) {
              throw new Error(`Código de barras inválido ("${itemBarcodeStr}"). Remova este item da contagem e bipe apenas o código correto.`);
            }
            const itemBarcodeParsed = buildBarcodeCandidates(itemBarcodeStr);
            const condItem = montarCondicaoCodigoDigifarma(itemBarcodeParsed, false);
            let produtos = [];
            try {
              produtos = await dbFirebird.query(
                `SELECT PRODUTO_ID, COD_BARRAS, PROD_ATIVO, PROD_SALDO FROM PRODUTOS WHERE ${condItem.where}`,
                condItem.params
              );
            } catch (hospErr) {
              produtos = await dbFirebird.query(
                'SELECT PRODUTO_ID, PROD_SALDO FROM PRODUTOS WHERE COD_BARRAS = ?',
                [itemBarcodeStr]
              );
            }
            // Deduplica por PRODUTO_ID caso o mesmo produto case por dois campos.
            const porId = new Map();
            for (const p of produtos || []) {
              porId.set(String(p.PRODUTO_ID), p);
            }
            produtos = [...porId.values()];

            // Se houver mais de 1 candidato, filtra apenas ativos (PROD_ATIVO = 'S') se existir algum.
            if (produtos.length > 1) {
              const ativos = produtos.filter(p => String(p.PROD_ATIVO || 'S').trim().toUpperCase() === 'S');
              if (ativos.length > 0) {
                produtos = ativos;
              }
            }
            // Se ainda houver mais de 1 ativo, prioriza match exato em COD_BARRAS.
            if (produtos.length > 1) {
              const exatos = produtos.filter(p => String(p.COD_BARRAS || '').trim() === itemBarcodeStr);
              if (exatos.length === 1) {
                produtos = exatos;
              }
            }
            if (produtos.length === 0) {
              throw new Error('Produto não encontrado no Digifarma (código de barras sem cadastro).');
            }
            if (produtos.length > 1) {
              const ids = produtos.map(p => p.PRODUTO_ID).join(', ');
              throw new Error(`Código de barras duplicado no Digifarma (${produtos.length} produtos ativos: IDs ${ids}). Corrija o cadastro antes de finalizar; nenhum dos saldos foi alterado.`);
            }
            const produtoId = produtos[0].PRODUTO_ID;
            if (saldoAnterior === null || saldoAnterior === undefined) {
              saldoAnterior = Number(produtos[0].PROD_SALDO) || 0;
              // Persiste já na primeira tentativa: num retry após sucesso
              // parcial, o saldo anterior continua sendo o original.
              db.prepare('UPDATE itens_inventariados SET saldo_anterior = ? WHERE id = ? AND saldo_anterior IS NULL')
                .run(saldoAnterior, item.id);
            }

            // Revalida vendas pendentes também por produtoId (caso barcode estivesse vazio na venda local).
            const belinhaItemCheck = vendasBelinhaLocais([item], {
              incluirSincronizadas: false,
              produtoIdPorCodigo: new Map([[item.codigo_barras, produtoId]])
            });
            if (belinhaItemCheck.vendasPendentes.length > 0) {
              const ids = [...new Set(belinhaItemCheck.vendasPendentes.map(v => v.sale_id))].join(', ');
              throw new Error(`Venda(s) do BelinhaPDV pendente(s) de sincronização para este produto (${ids}). Sincronize antes de finalizar para evitar baixa dupla.`);
            }

            // 2. Vendas desde o PRIMEIRO bip (fuso explícito, caixa válido).
            const dataBipStr = formatarDataFirebird(new Date(item.data_hora_bip));
            const salesRealtime = await dbFirebird.query(`
              SELECT COALESCE(SUM(iv.ITEMVEND_QUANT), 0) AS TOTAL_VENDIDO_POS_BIP
              FROM ITEM_VENDAS iv
              JOIN CAB_VENDAS v ON iv.VENDA_NOTA_ID = v.VENDA_NOTA_ID
              WHERE v.CANCELADO <> 'S'
                AND v.CAIXA_ID > 0
                AND v.VENDA_DATA_HORA >= ?
                AND iv.PRODUTO_ID = ?
            `, [dataBipStr, produtoId]);
            totalVendido = salesRealtime && salesRealtime.length > 0
              ? Number(salesRealtime[0].TOTAL_VENDIDO_POS_BIP) || 0
              : 0;
            vendasDigifarmaItem = totalVendido;
            vendasBelinhaPendItem = 0;

            estoqueCorrigido = Math.max(0, item.quantidade_contada - totalVendido);

            // 3. Grava pelo PRODUTO_ID (único) e confere por leitura de volta.
            await dbFirebird.query(
              'UPDATE PRODUTOS SET PROD_SALDO = ? WHERE PRODUTO_ID = ?',
              [estoqueCorrigido, produtoId]
            );
            const conferencia = await dbFirebird.query(
              'SELECT PROD_SALDO FROM PRODUTOS WHERE PRODUTO_ID = ?',
              [produtoId]
            );
            const saldoGravado = conferencia && conferencia.length > 0
              ? Number(conferencia[0].PROD_SALDO)
              : NaN;
            if (!Number.isFinite(saldoGravado) || Math.abs(saldoGravado - estoqueCorrigido) > 0.0001) {
              throw new Error(`Leitura de volta não confirmou o saldo (esperado ${estoqueCorrigido}, encontrado ${conferencia && conferencia.length ? conferencia[0].PROD_SALDO : 'sem registro'}).`);
            }
            syncSuccess = true;

            // 4. Giro de 30 dias (apenas relatório; falha aqui não invalida a sincronização).
            try {
              const salesHistory = await dbFirebird.query(`
                SELECT COALESCE(SUM(iv.ITEMVEND_QUANT), 0) AS TOTAL_SAIDAS
                FROM ITEM_VENDAS iv
                JOIN CAB_VENDAS v ON iv.VENDA_NOTA_ID = v.VENDA_NOTA_ID
                WHERE v.CANCELADO <> 'S'
                  AND v.CAIXA_ID > 0
                  AND v.VENDA_DATA_HORA >= ?
                  AND iv.PRODUTO_ID = ?
              `, [data30AtrasStr, produtoId]);
              totalVendido30Dias = salesHistory && salesHistory.length > 0
                ? Number(salesHistory[0].TOTAL_SAIDAS) || 0
                : 0;
            } catch (e) {
              console.warn(`[Inventário API] Erro ao buscar giro para item ${item.codigo_barras}:`, e.message);
            }
          }
        } catch (e) {
          dbErr = e.message;
          syncSuccess = false;
          console.error(`[Inventário API] Erro ao sincronizar item ${item.codigo_barras}:`, dbErr);
        }

        db.prepare(`
          UPDATE itens_inventariados
          SET sincronizado = ?, erro_sinc = ?, vendas_periodo = ?, estoque_corrigido = ?
          WHERE id = ?
        `).run(syncSuccess ? 1 : 0, syncSuccess ? null : dbErr, totalVendido, estoqueCorrigido, item.id);

        if (!syncSuccess) {
          falhas.push({ codigo_barras: item.codigo_barras, descricao: item.descricao, erro: dbErr });
        }

        const mediaDiaria = totalVendido30Dias / 30.0;
        let diasCobertura = 999;
        if (mediaDiaria > 0 && estoqueCorrigido !== null) {
          diasCobertura = Math.round(estoqueCorrigido / mediaDiaria);
        }
        let statusEstoque = 'Normal';
        if (estoqueCorrigido === 0 || (mediaDiaria > 0 && diasCobertura < 7)) {
          statusEstoque = 'Crítico';
        } else if (mediaDiaria === 0 && estoqueCorrigido > 0) {
          statusEstoque = 'Sobrando';
        } else if (mediaDiaria > 0 && diasCobertura > 45) {
          statusEstoque = 'Sobrando';
        }

        reports.push({
          codigo_barras: item.codigo_barras,
          descricao: item.descricao,
          quantidade_contada: item.quantidade_contada,
          vendas_periodo: totalVendido,
          vendas_digifarma: vendasDigifarmaItem,
          vendas_belinha_pendentes: vendasBelinhaPendItem,
          saldo_anterior: saldoAnterior,
          estoque_corrigido: estoqueCorrigido,
          divergencia: (saldoAnterior === null || saldoAnterior === undefined || estoqueCorrigido === null)
            ? null
            : estoqueCorrigido - saldoAnterior,
          giro_30d: totalVendido30Dias,
          media_diaria: mediaDiaria,
          dias_cobertura: diasCobertura,
          status_estoque: statusEstoque,
          sincronizado: syncSuccess,
          erro_sinc: dbErr
        });
      }

      if (falhas.length > 0) {
        return res.status(502).json({
          success: false,
          sessao_id,
          error: `${falhas.length} item(ns) não sincronizaram. A sessão continua aberta: corrija os itens abaixo e tente finalizar novamente (itens já sincronizados serão recalculados sem duplicar o ajuste).`,
          falhas,
          relatorio: reports
        });
      }

      const dataFim = new Date().toISOString();
      const fechamento = db.prepare("UPDATE sessoes_inventario SET status = 'finalizado', data_fim = ? WHERE id = ? AND status = 'aberto'")
        .run(dataFim, sessao_id);
      if (fechamento.changes === 0) {
        return res.status(409).json({ success: false, error: 'Sessão já foi finalizada por outra operação.', relatorio: reports });
      }

      res.json({
        success: true,
        sessao_id,
        data_fim: dataFim,
        relatorio: reports
      });
    } catch (err) {
      console.error('[Inventário API] Erro ao finalizar inventário:', err);
      res.status(500).json({ success: false, error: err.message });
    } finally {
      if (dbFirebird) {
        try { dbFirebird.detach(); } catch (e) { /* conexão já encerrada */ }
      }
      finalizacoesEmAndamento.delete(sessao_id);
    }
  });

  // 7. Editar quantidade de um item contado (somente sessão aberta;
  //    o horário do primeiro bip é preservado)
  router.put('/item/quantidade', requireAdmin, (req, res) => {
    try {
      const { sessao_id, codigo_barras, quantidade } = req.body;
      if (!sessao_id || !codigo_barras || quantidade === undefined) {
        return res.status(400).json({ error: 'sessao_id, codigo_barras e quantidade são obrigatórios.' });
      }
      const qty = Number(quantidade);
      if (!Number.isFinite(qty) || qty < 0) {
        return res.status(400).json({ error: 'Quantidade inválida.' });
      }
      if (!sessaoAbertaOuErro(res, sessao_id)) return;

      const result = db.prepare('UPDATE itens_inventariados SET quantidade_contada = ? WHERE sessao_id = ? AND codigo_barras = ?')
        .run(qty, sessao_id, codigo_barras);

      if (result.changes === 0) {
        return res.status(404).json({ error: 'Item não encontrado nesta sessão.' });
      }
      res.json({ success: true });
    } catch (err) {
      console.error('[Inventário API] Erro ao editar quantidade:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // 8. Excluir item contado (somente sessão aberta)
  router.delete('/item', requireAdmin, (req, res) => {
    try {
      const { sessao_id, codigo_barras } = req.body;
      if (!sessao_id || !codigo_barras) {
        return res.status(400).json({ error: 'sessao_id e codigo_barras são obrigatórios.' });
      }
      if (!sessaoAbertaOuErro(res, sessao_id)) return;

      const result = db.prepare('DELETE FROM itens_inventariados WHERE sessao_id = ? AND codigo_barras = ?')
        .run(sessao_id, codigo_barras);
      db.prepare('DELETE FROM vendas_durante_inventario WHERE sessao_id = ? AND codigo_barras = ?')
        .run(sessao_id, codigo_barras);

      if (result.changes === 0) {
        return res.status(404).json({ error: 'Item não encontrado nesta sessão.' });
      }
      res.json({ success: true });
    } catch (err) {
      console.error('[Inventário API] Erro ao excluir item:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // 9. Resetar contagens da sessão (somente sessão aberta)
  router.post('/resetar', requireAdmin, (req, res) => {
    try {
      const { sessao_id } = req.body;
      if (!sessao_id) {
        return res.status(400).json({ error: 'sessao_id é obrigatório.' });
      }
      if (!sessaoAbertaOuErro(res, sessao_id)) return;

      db.prepare('DELETE FROM itens_inventariados WHERE sessao_id = ?').run(sessao_id);
      db.prepare('DELETE FROM vendas_durante_inventario WHERE sessao_id = ?').run(sessao_id);
      db.prepare('DELETE FROM inventario_caches_terminais WHERE sessao_id = ?').run(sessao_id);
      db.prepare('DELETE FROM inventario_cache_envios WHERE sessao_id = ?').run(sessao_id);

      res.json({ success: true });
    } catch (err) {
      console.error('[Inventário API] Erro ao resetar contagem:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // 10. Sincronizar catálogo do Digifarma com o cache local (upsert que
  //     PRESERVA as colunas fiscais/promoção populadas pelo sync do ERP;
  //     nunca apaga o cache inteiro).
  router.post('/sincronizar-cache', requireAdmin, async (req, res) => {
    try {
      const products = await queryDigifarma(`
        SELECT COD_BARRAS, PRODUTO_ID, PRODUTO, PROD_SALDO, PROD_PRVENDA
        FROM PRODUTOS
        WHERE PROD_ATIVO = 'S'
      `);

      if (!products || products.length === 0) {
        return res.status(502).json({ error: 'Digifarma retornou catálogo vazio; cache local foi mantido sem alterações.' });
      }

      const upsertStmt = db.prepare(`
        INSERT INTO digifarma_products_cache
          (codigo_barras, produto_id, descricao, estoque_atual, preco_venda, atualizado_em)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(codigo_barras) DO UPDATE SET
          produto_id = excluded.produto_id,
          descricao = excluded.descricao,
          estoque_atual = excluded.estoque_atual,
          preco_venda = excluded.preco_venda,
          atualizado_em = excluded.atualizado_em
      `);

      const timestamp = new Date().toISOString();
      const codigosProcessados = new Set();
      const runTransaction = db.transaction((prods) => {
        for (const p of prods) {
          const barcode = String(p.COD_BARRAS || '').trim() || String(p.PRODUTO_ID);
          if (!barcode || barcode === 'undefined' || barcode === 'null') continue;
          upsertStmt.run(
            barcode,
            String(p.PRODUTO_ID),
            String(p.PRODUTO || '').trim(),
            parseFloat(p.PROD_SALDO || 0),
            parseFloat(p.PROD_PRVENDA || 0),
            timestamp
          );
          codigosProcessados.add(barcode);
        }
      });
      runTransaction(products);

      res.json({ success: true, count: codigosProcessados.size });
    } catch (err) {
      console.error('[Inventário API] Erro ao sincronizar cache local:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // 11. Produtos não bipados na sessão
  router.get('/nao-bipados', requireAdmin, (req, res) => {
    try {
      const { sessao_id } = req.query;
      if (!sessao_id) {
        return res.status(400).json({ error: 'sessao_id é obrigatório.' });
      }

      const items = db.prepare(`
        SELECT c.codigo_barras, c.descricao, c.estoque_atual, c.preco_venda
        FROM digifarma_products_cache c
        LEFT JOIN itens_inventariados i ON c.codigo_barras = i.codigo_barras AND i.sessao_id = ?
        WHERE i.id IS NULL
        ORDER BY c.descricao ASC
      `).all(sessao_id);

      res.json({ items });
    } catch (err) {
      console.error('[Inventário API] Erro ao obter não bipados:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // Fetch com timeout por fonte (não deixa a tela travada esperando a internet).
  function fetchComTimeout(url, options = {}, timeoutMs = lookupTimeoutMs) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timeout de ${timeoutMs}ms na busca externa.`)), timeoutMs);
    });
    return Promise.race([fetchFn(url, options), timeout]).finally(() => clearTimeout(timer));
  }

  // 12. Consultar produto por EAN na internet (com timeout por fonte)
  router.get('/lookup', requireAdmin, async (req, res) => {
    const { ean } = req.query;
    if (!ean) {
      return res.status(400).json({ error: 'EAN é obrigatório.' });
    }

    try {
      try {
        const targetUrl = `https://consultaremedios.com.br/busca?termo=${encodeURIComponent(ean)}`;
        const response = await fetchComTimeout(targetUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36'
          }
        });
        if (response.ok) {
          const html = await response.text();
          const h2Match = html.match(/<h2[^>]*class="[^"]*(?:font-medium|product|title)[^"]*"[^>]*>([\s\S]*?)<\/h2>/i)
                       || html.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
          if (h2Match) {
            const productName = h2Match[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 50).trim();
            return res.json({ success: true, name: productName });
          }
        }
      } catch (crErr) {
        console.error('[Inventário API] Erro ao buscar no Consulta Remédios:', crErr.message);
      }

      for (const fonte of [
        { nome: 'Open Food Facts', url: `https://world.openfoodfacts.org/api/v0/product/${ean}.json` },
        { nome: 'Open Beauty Facts', url: `https://world.openbeautyfacts.org/api/v0/product/${ean}.json` }
      ]) {
        try {
          const fonteRes = await fetchComTimeout(fonte.url, {
            headers: { 'User-Agent': 'BelaFarmaInventoryApp/1.0 (contact@belafarma.com.br)' }
          });
          if (fonteRes.ok) {
            const data = await fonteRes.json();
            if (data.status === 1 && data.product && data.product.product_name) {
              let productName = data.product.product_name;
              if (data.product.brands) {
                productName = `${productName} (${data.product.brands})`;
              }
              return res.json({ success: true, name: String(productName).replace(/\s+/g, ' ').trim().slice(0, 50).trim() });
            }
          }
        } catch (fonteErr) {
          console.error(`[Inventário API] Erro ao buscar no ${fonte.nome}:`, fonteErr.message);
        }
      }

      res.json({ success: false, error: 'Produto não encontrado na internet.' });
    } catch (err) {
      console.error('[Inventário API] Erro geral no lookup:', err);
      res.json({ success: false, error: err.message });
    }
  });

  // 13. Cadastrar produto desconhecido.
  //     - Em modo de teste: simula localmente na sessão, sem gravar no
  //       Digifarma nem no cache compartilhado.
  //     - Real: cadastra no Digifarma, atualiza o cache preservando colunas
  //       fiscais e ATUALIZA a linha já bipada (nunca insere uma segunda).
  router.post('/produtos/cadastrar', requireAdmin, async (req, res) => {
    try {
      const { codigo_barras, descricao, preco, estoque, sessao_id } = req.body;
      if (!codigo_barras || !descricao || preco === undefined) {
        return res.status(400).json({ error: 'codigo_barras, descricao e preco são obrigatórios.' });
      }

      const barcodeTrim = String(codigo_barras).trim();
      // Coluna PRODUTO no Firebird (Digifarma) é VARCHAR(50); evita erro SQL -303 (string right truncation).
      const descUpper = String(descricao).replace(/\s+/g, ' ').trim().toUpperCase().slice(0, 50).trim();
      const valPrice = parseMoedaBR(preco);
      const valStock = estoque === undefined ? 0 : Number(estoque);

      if (!Number.isFinite(valPrice) || valPrice < 0) {
        return res.status(400).json({ error: 'Preço inválido.' });
      }
      if (!Number.isFinite(valStock) || valStock < 0) {
        return res.status(400).json({ error: 'Estoque inválido.' });
      }

      let session = null;
      if (sessao_id) {
        session = sessaoAbertaOuErro(res, sessao_id);
        if (!session) return;
      }

      const timestamp = new Date().toISOString();

      // Atualiza (ou cria) a linha da contagem sem duplicar e preservando o
      // primeiro bip. Quantidade informada > 0 substitui a contada (é o total
      // conferido no modal); zero mantém a contagem já bipada.
      const registrarNaSessao = () => {
        if (!sessao_id) return;
        const itemId = 'item_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6);
        db.prepare(`
          INSERT INTO itens_inventariados
            (id, sessao_id, codigo_barras, descricao, quantidade_contada, data_hora_bip, data_hora_ultimo_bip)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(sessao_id, codigo_barras) DO UPDATE SET
            descricao = excluded.descricao,
            quantidade_contada = CASE
              WHEN excluded.quantidade_contada > 0 THEN excluded.quantidade_contada
              ELSE itens_inventariados.quantidade_contada
            END,
            data_hora_ultimo_bip = excluded.data_hora_ultimo_bip
        `).run(itemId, sessao_id, barcodeTrim, descUpper, valStock, timestamp, timestamp);
      };

      if (session && session.modo_teste === 1) {
        registrarNaSessao();
        return res.json({
          success: true,
          simulated: true,
          product: {
            id: null,
            name: descUpper,
            barcode: barcodeTrim,
            price: valPrice,
            stock: valStock
          }
        });
      }

      const parsedCadastro = buildBarcodeCandidates(barcodeTrim);
      const condCadastro = montarCondicaoCodigoDigifarma(parsedCadastro, false);
      let checkExist = [];
      try {
        checkExist = await queryDigifarma(
          `SELECT PRODUTO_ID FROM PRODUTOS WHERE ${condCadastro.where} OR PRODUTO = ?`,
          [...condCadastro.params, descUpper]
        );
      } catch (hospErr) {
        checkExist = await queryDigifarma(
          'SELECT PRODUTO_ID FROM PRODUTOS WHERE COD_BARRAS = ? OR PRODUTO = ?',
          [barcodeTrim, descUpper]
        );
      }
      if (checkExist && checkExist.length > 0) {
        return res.status(400).json({ error: 'Produto com este código de barras ou nome já existe no Digifarma.' });
      }

      const resGen = await queryDigifarma('SELECT GEN_ID(GEN_PRODUTOS, 1) as NEW_ID FROM RDB$DATABASE');
      if (!resGen || resGen.length === 0 || !resGen[0].NEW_ID) {
        throw new Error('Não foi possível obter o ID gerador do Digifarma.');
      }
      const newId = resGen[0].NEW_ID;

      await queryDigifarma(`
        INSERT INTO PRODUTOS (
          PRODUTO_ID, PRODUTO, COD_BARRAS, PROD_PRVENDA, PROD_SALDO,
          PROD_ATIVO, CATEGORIA_ID, FORNECEDOR_ID, TRIBUTACAO_ID, PADRAO_COMISSAO_ID,
          PROD_UNIDADE, TIPO_PRECO,
          PROD_PRCOMPRA, VALOR_ULT_COMPRA, PROD_CMV, PROD_ESTMINIMO,
          MARGEM_LUCRO, DESCONTO_MAXIMO,
          PSICOTROPICO, ANTIMICROBIANO, USO_CONTINUO,
          TRIBUTACAO_MONOFASICA, CST_PIS, CST_COFINS,
          PROMOCAO_VISTA, PROMOCAO_CONVENIO, ATUALIZAR_PRECO,
          IAT, IPPT, SIGN
        ) VALUES (
          ?, ?, ?, ?, ?,
          'S', 5, 232, 1, 2,
          'UND', 'M',
          0, 0, 0, 0,
          0, 0,
          'N', 'N', 'N',
          'N', '01', '01',
          'N', 'N', 'S',
          'A', 'T', 'DIGIFARMA '
        )
      `, [newId, descUpper, barcodeTrim, valPrice, valStock]);

      // Cache: upsert preservando colunas fiscais/promoção já existentes.
      db.prepare(`
        INSERT INTO digifarma_products_cache
          (codigo_barras, produto_id, descricao, estoque_atual, preco_venda, atualizado_em)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(codigo_barras) DO UPDATE SET
          produto_id = excluded.produto_id,
          descricao = excluded.descricao,
          estoque_atual = excluded.estoque_atual,
          preco_venda = excluded.preco_venda,
          atualizado_em = excluded.atualizado_em
      `).run(barcodeTrim, String(newId), descUpper, valStock, valPrice, timestamp);

      registrarNaSessao();

      res.json({
        success: true,
        simulated: false,
        product: {
          id: newId,
          name: descUpper,
          barcode: barcodeTrim,
          price: valPrice,
          stock: valStock
        }
      });
    } catch (err) {
      console.error('[Inventário API] Erro ao cadastrar produto:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // 14. Buscar produto por nome ou código para a barra do inventário (igual ao PDV).
  //     Consulta primeiro o cache local (instantâneo, aceita múltiplas palavras)
  //     e complementa com o Digifarma quando necessário.
  router.get('/buscar-produto', requireAdmin, async (req, res) => {
    try {
      const q = String(req.query.q || '').trim();
      const limit = Math.min(30, Math.max(1, parseInt(req.query.limit, 10) || 12));
      if (q.length < 2) {
        return res.json({ success: true, items: [] });
      }

      const termos = q.toUpperCase().split(/\s+/).filter(Boolean).slice(0, 6);
      const encontrados = [];
      const vistos = new Set();

      const adicionar = (item) => {
        const chave = String(item.codigo_barras || item.produto_id || '').trim();
        if (!chave || vistos.has(chave)) return;
        vistos.add(chave);
        encontrados.push({
          codigo_barras: chave,
          produto_id: String(item.produto_id || '').trim(),
          descricao: String(item.descricao || '').trim(),
          estoque_atual: Number(item.estoque_atual) || 0,
          preco_venda: Number(item.preco_venda) || 0
        });
      };

      if (tabelaExiste(db, 'digifarma_products_cache')) {
        const colsCache = new Set(db.prepare('PRAGMA table_info(digifarma_products_cache)').all().map(c => c.name));
        const temHosp = colsCache.has('codigo_barras_hospitalar');
        const condicoes = [];
        const params = [];
        for (const termo of termos) {
          if (temHosp) {
            condicoes.push('(UPPER(descricao) LIKE ? OR codigo_barras LIKE ? OR produto_id LIKE ? OR codigo_barras_hospitalar LIKE ?)');
            params.push(`%${termo}%`, `%${termo}%`, `%${termo}%`, `%${termo}%`);
          } else {
            condicoes.push('(UPPER(descricao) LIKE ? OR codigo_barras LIKE ? OR produto_id LIKE ?)');
            params.push(`%${termo}%`, `%${termo}%`, `%${termo}%`);
          }
        }
        const rows = db.prepare(`
          SELECT codigo_barras, produto_id, descricao, estoque_atual, preco_venda
          FROM digifarma_products_cache
          WHERE ${condicoes.join(' AND ')}
          ORDER BY (CASE WHEN estoque_atual > 0 THEN 0 ELSE 1 END), descricao ASC
          LIMIT ?
        `).all(...params, limit);
        for (const r of rows) adicionar(r);
      }

      if (encontrados.length < limit) {
        try {
          const faltam = limit - encontrados.length;
          const condDg = termos.map(() => '(UPPER(PRODUTO) LIKE ? OR COD_BARRAS LIKE ?)').join(' AND ');
          const paramsDg = [];
          for (const t of termos) {
            paramsDg.push(`%${t}%`, `%${t}%`);
          }
          const rowsDg = await queryDigifarma(`
            SELECT FIRST ${faltam} PRODUTO_ID, COD_BARRAS, PRODUTO, PROD_SALDO, PROD_PRVENDA
            FROM PRODUTOS
            WHERE PROD_ATIVO = 'S' AND ${condDg}
            ORDER BY PRODUTO ASC
          `, paramsDg);
          for (const p of rowsDg || []) {
            adicionar({
              codigo_barras: String(p.COD_BARRAS || '').trim() || String(p.PRODUTO_ID || '').trim(),
              produto_id: p.PRODUTO_ID,
              descricao: p.PRODUTO,
              estoque_atual: p.PROD_SALDO,
              preco_venda: p.PROD_PRVENDA
            });
          }
        } catch (dgErr) {
          // Cache local já atendeu o usuário mesmo se o Digifarma estiver ocupado/offline.
        }
      }

      res.json({ success: true, items: encontrados.slice(0, limit) });
    } catch (err) {
      console.error('[Inventário API] Erro em /buscar-produto:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // ========================================================================
  // Issue #59: Cache local por computador, junção idempotente e trava
  // ========================================================================

  // Catálogo compacto para lookup offline instantâneo no navegador
  router.get('/catalogo-local', requireAdmin, (req, res) => {
    try {
      if (!tabelaExiste(db, 'digifarma_products_cache')) {
        return res.json({ success: true, items: [] });
      }
      const rows = db.prepare(`
        SELECT codigo_barras AS c, descricao AS d
        FROM digifarma_products_cache
        WHERE codigo_barras IS NOT NULL AND codigo_barras <> ''
          AND descricao IS NOT NULL AND descricao <> ''
      `).all();
      return res.json({ success: true, items: rows });
    } catch (err) {
      console.error('[Inventário API] Erro em /catalogo-local:', err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // Registrar/atualizar heartbeat de um cache local aberto neste computador
  router.post('/cache/registrar', requireAdmin, (req, res) => {
    try {
      const {
        sessao_id,
        terminal_id,
        terminal_nome,
        usuario_nome,
        itens_estimados,
        unidades_estimadas
      } = req.body || {};

      if (!sessao_id || !terminal_id) {
        return res.status(400).json({ error: 'sessao_id e terminal_id são obrigatórios.' });
      }
      const termId = String(terminal_id).trim().slice(0, 80);
      if (termId.length < 3) {
        return res.status(400).json({ error: 'terminal_id deve ter ao menos 3 caracteres.' });
      }
      if (!sessaoAbertaOuErro(res, sessao_id)) return;

      const termNome = String(terminal_nome || termId).trim().slice(0, 80) || termId;
      const userNome = String(usuario_nome || (req.user && req.user.name) || '').trim().slice(0, 80) || null;
      const itensEst = Math.max(0, parseInt(itens_estimados, 10) || 0);
      const unEst = Math.max(0, Number(unidades_estimadas) || 0);
      const agora = new Date().toISOString();

      const existente = db.prepare(`
        SELECT * FROM inventario_caches_terminais
        WHERE sessao_id = ? AND terminal_id = ?
      `).get(sessao_id, termId);

      if (!existente) {
        const id = `cache_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        db.prepare(`
          INSERT INTO inventario_caches_terminais (
            id, sessao_id, terminal_id, terminal_nome, usuario_nome,
            status, itens_estimados, unidades_estimadas,
            iniciado_em, atualizado_em
          ) VALUES (?, ?, ?, ?, ?, 'aberto', ?, ?, ?, ?)
        `).run(id, sessao_id, termId, termNome, userNome, itensEst, unEst, agora, agora);
      } else if (existente.status === 'aberto' || itensEst > 0) {
        // Se o terminal recomeçou a bipar itens novos, volta a ficar 'aberto' (bloqueia finalizar).
        db.prepare(`
          UPDATE inventario_caches_terminais
          SET terminal_nome = ?,
              usuario_nome = COALESCE(?, usuario_nome),
              status = 'aberto',
              itens_estimados = ?,
              unidades_estimadas = ?,
              envio_idempotency_key = NULL,
              enviado_em = NULL,
              descartado_em = NULL,
              descartado_por = NULL,
              motivo_descarte = NULL,
              atualizado_em = ?
          WHERE id = ?
        `).run(termNome, userNome, itensEst, unEst, agora, existente.id);
      } else {
        // Heartbeat vazio de um terminal já enviado/descartado não rebloqueia a sessão.
        db.prepare(`
          UPDATE inventario_caches_terminais
          SET terminal_nome = ?,
              usuario_nome = COALESCE(?, usuario_nome),
              atualizado_em = ?
          WHERE id = ?
        `).run(termNome, userNome, agora, existente.id);
      }

      const cache = db.prepare(`
        SELECT * FROM inventario_caches_terminais
        WHERE sessao_id = ? AND terminal_id = ?
      `).get(sessao_id, termId);
      const { pendentesCount } = listarCachesSessao(sessao_id);

      return res.json({ success: true, cache, caches_pendentes_count: pendentesCount });
    } catch (err) {
      console.error('[Inventário API] Erro em /cache/registrar:', err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // Listar caches de terminais registrados numa sessão
  router.get('/caches', requireAdmin, (req, res) => {
    try {
      const sessaoId = String(req.query.sessao_id || '').trim();
      if (!sessaoId) {
        return res.status(400).json({ error: 'sessao_id é obrigatório.' });
      }
      const { caches, pendentesCount } = listarCachesSessao(sessaoId);
      return res.json({ success: true, caches, pendentes_count: pendentesCount });
    } catch (err) {
      console.error('[Inventário API] Erro em /caches:', err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // Enviar e mesclar lote de contagem local de um computador (idempotente por idempotency_key)
  router.post('/cache/enviar', requireAdmin, (req, res) => {
    try {
      const {
        sessao_id,
        terminal_id,
        terminal_nome,
        usuario_nome,
        idempotency_key,
        itens
      } = req.body || {};

      if (!sessao_id || !terminal_id || !idempotency_key) {
        return res.status(400).json({
          error: 'sessao_id, terminal_id e idempotency_key são obrigatórios.'
        });
      }
      const termId = String(terminal_id).trim().slice(0, 80);
      const idemKey = String(idempotency_key).trim().slice(0, 120);
      if (termId.length < 3 || idemKey.length < 6) {
        return res.status(400).json({
          error: 'terminal_id (mín. 3 chars) ou idempotency_key (mín. 6 chars) inválido.'
        });
      }
      if (!Array.isArray(itens)) {
        return res.status(400).json({ error: 'Campo itens deve ser um array.' });
      }
      if (!sessaoAbertaOuErro(res, sessao_id)) return;

      // Idempotência: reenvio do mesmo lote não soma novamente
      const envioPrevio = db.prepare(`
        SELECT * FROM inventario_cache_envios
        WHERE sessao_id = ? AND terminal_id = ? AND idempotency_key = ?
      `).get(sessao_id, termId, idemKey);
      if (envioPrevio) {
        const { caches, pendentesCount } = listarCachesSessao(sessao_id);
        return res.status(200).json({
          success: true,
          duplicado: true,
          itens_mesclados: Number(envioPrevio.qtd_itens) || 0,
          unidades_mescladas: Number(envioPrevio.qtd_unidades) || 0,
          caches_terminais: caches,
          caches_pendentes_count: pendentesCount
        });
      }

      // Consolida itens do próprio lote por código de barras e valida
      const consolidados = new Map();
      const agora = new Date().toISOString();

      for (const bruto of itens) {
        if (!bruto || typeof bruto !== 'object') continue;
        const parsed = buildBarcodeCandidates(bruto.codigo_barras);
        const codigo = parsed.cleanNoSpaces || String(bruto.codigo_barras || '').trim();
        if (!codigo || codigo.length > 14 || /[^0-9A-Za-z._-]/.test(codigo)) {
          return res.status(400).json({
            error: `Código de barras inválido no lote ("${codigo}"). Corrija ou remova antes de enviar.`
          });
        }
        const rawQty = bruto.quantidade ?? bruto.quantidade_contada;
        const valid = validarQuantidadeBip(rawQty);
        if (!valid.ok) {
          return res.status(400).json({ error: `Item ${codigo}: ${valid.erro}` });
        }
        const bipIni = bruto.data_hora_bip && !Number.isNaN(new Date(bruto.data_hora_bip).getTime())
          ? new Date(bruto.data_hora_bip).toISOString()
          : agora;
        const bipFim = bruto.data_hora_ultimo_bip && !Number.isNaN(new Date(bruto.data_hora_ultimo_bip).getTime())
          ? new Date(bruto.data_hora_ultimo_bip).toISOString()
          : bipIni;

        let desc = String(bruto.descricao || '').trim();
        if (!desc || desc === 'Produto Desconhecido') {
          const fromCache = resolverDescricaoCacheLocal(codigo);
          desc = fromCache || 'Produto Desconhecido';
        }

        const atual = consolidados.get(codigo);
        if (!atual) {
          consolidados.set(codigo, {
            codigo_barras: codigo,
            descricao: desc,
            quantidade: valid.valor,
            data_hora_bip: bipIni,
            data_hora_ultimo_bip: bipFim
          });
        } else {
          atual.quantidade += valid.valor;
          if (new Date(bipIni) < new Date(atual.data_hora_bip)) atual.data_hora_bip = bipIni;
          if (new Date(bipFim) > new Date(atual.data_hora_ultimo_bip)) atual.data_hora_ultimo_bip = bipFim;
          if (atual.descricao === 'Produto Desconhecido' && desc !== 'Produto Desconhecido') {
            atual.descricao = desc;
          }
        }
      }

      const listaFinal = [...consolidados.values()];
      const totalUnidades = listaFinal.reduce((soma, it) => soma + (Number(it.quantidade) || 0), 0);
      const termNome = String(terminal_nome || termId).trim().slice(0, 80) || termId;
      const userNome = String(usuario_nome || (req.user && req.user.name) || '').trim().slice(0, 80) || null;

      const tx = db.transaction(() => {
        const upsertItem = db.prepare(`
          INSERT INTO itens_inventariados
            (id, sessao_id, codigo_barras, descricao, quantidade_contada, data_hora_bip, data_hora_ultimo_bip)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(sessao_id, codigo_barras) DO UPDATE SET
            quantidade_contada = itens_inventariados.quantidade_contada + excluded.quantidade_contada,
            data_hora_bip = CASE
              WHEN datetime(excluded.data_hora_bip) < datetime(itens_inventariados.data_hora_bip)
              THEN excluded.data_hora_bip
              ELSE itens_inventariados.data_hora_bip
            END,
            data_hora_ultimo_bip = CASE
              WHEN datetime(excluded.data_hora_ultimo_bip) > datetime(COALESCE(itens_inventariados.data_hora_ultimo_bip, itens_inventariados.data_hora_bip))
              THEN excluded.data_hora_ultimo_bip
              ELSE COALESCE(itens_inventariados.data_hora_ultimo_bip, itens_inventariados.data_hora_bip)
            END,
            descricao = CASE
              WHEN itens_inventariados.descricao = 'Produto Desconhecido'
               AND excluded.descricao <> 'Produto Desconhecido'
              THEN excluded.descricao
              ELSE itens_inventariados.descricao
            END
        `);

        for (const it of listaFinal) {
          const itemId = 'item_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
          upsertItem.run(
            itemId,
            sessao_id,
            it.codigo_barras,
            it.descricao,
            it.quantidade,
            it.data_hora_bip,
            it.data_hora_ultimo_bip
          );
        }

        const envioId = 'env_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
        db.prepare(`
          INSERT INTO inventario_cache_envios
            (id, sessao_id, terminal_id, idempotency_key, itens_json, qtd_itens, qtd_unidades, enviado_em)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(envioId, sessao_id, termId, idemKey, JSON.stringify(listaFinal), listaFinal.length, totalUnidades, agora);

        const existingCache = db.prepare(`
          SELECT id FROM inventario_caches_terminais
          WHERE sessao_id = ? AND terminal_id = ?
        `).get(sessao_id, termId);
        if (!existingCache) {
          const cacheId = `cache_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          db.prepare(`
            INSERT INTO inventario_caches_terminais (
              id, sessao_id, terminal_id, terminal_nome, usuario_nome,
              status, itens_estimados, unidades_estimadas, envio_idempotency_key,
              iniciado_em, atualizado_em, enviado_em
            ) VALUES (?, ?, ?, ?, ?, 'enviado', ?, ?, ?, ?, ?, ?)
          `).run(cacheId, sessao_id, termId, termNome, userNome, listaFinal.length, totalUnidades, idemKey, agora, agora, agora);
        } else {
          db.prepare(`
            UPDATE inventario_caches_terminais
            SET terminal_nome = ?,
                usuario_nome = COALESCE(?, usuario_nome),
                status = 'enviado',
                itens_estimados = ?,
                unidades_estimadas = ?,
                envio_idempotency_key = ?,
                enviado_em = ?,
                atualizado_em = ?
            WHERE id = ?
          `).run(termNome, userNome, listaFinal.length, totalUnidades, idemKey, agora, agora, existingCache.id);
        }
      });

      tx();

      const { caches, pendentesCount } = listarCachesSessao(sessao_id);
      return res.json({
        success: true,
        duplicado: false,
        itens_mesclados: listaFinal.length,
        unidades_mescladas: totalUnidades,
        caches_terminais: caches,
        caches_pendentes_count: pendentesCount
      });
    } catch (err) {
      console.error('[Inventário API] Erro em /cache/enviar:', err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // Descartar explicitamente um cache aberto (ex.: computador desligado/erro), com motivo e confirmação
  router.post('/cache/descartar', requireAdmin, (req, res) => {
    try {
      const { sessao_id, terminal_id, motivo, confirmado } = req.body || {};
      if (!sessao_id || !terminal_id) {
        return res.status(400).json({ error: 'sessao_id e terminal_id são obrigatórios.' });
      }
      if (confirmado !== true) {
        return res.status(400).json({ error: 'Confirmação explícita (confirmado: true) é obrigatória para descartar um cache.' });
      }
      const motivoLimpo = String(motivo || '').trim().slice(0, 300);
      if (motivoLimpo.length < 3) {
        return res.status(400).json({ error: 'Informe o motivo do descarte (mínimo 3 caracteres).' });
      }
      if (!sessaoAbertaOuErro(res, sessao_id)) return;

      const existente = db.prepare(`
        SELECT * FROM inventario_caches_terminais
        WHERE sessao_id = ? AND terminal_id = ?
      `).get(sessao_id, String(terminal_id).trim());
      if (!existente) {
        return res.status(404).json({ error: 'Cache do computador não encontrado nesta sessão.' });
      }

      const agora = new Date().toISOString();
      const operador = String((req.user && req.user.name) || req.body.usuario_nome || 'Admin').trim().slice(0, 80);

      db.prepare(`
        UPDATE inventario_caches_terminais
        SET status = 'descartado',
            descartado_em = ?,
            descartado_por = ?,
            motivo_descarte = ?,
            atualizado_em = ?
        WHERE id = ?
      `).run(agora, operador, motivoLimpo, agora, existente.id);

      const cache = db.prepare('SELECT * FROM inventario_caches_terminais WHERE id = ?').get(existente.id);
      const { caches, pendentesCount } = listarCachesSessao(sessao_id);
      return res.json({
        success: true,
        cache,
        caches_terminais: caches,
        caches_pendentes_count: pendentesCount
      });
    } catch (err) {
      console.error('[Inventário API] Erro em /cache/descartar:', err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // 15. Listar sessões de inventário (para exportar arquivos fiscais de sessões anteriores)
  router.get('/sessoes', requireAdmin, (req, res) => {
    try {
      const sessoes = db.prepare(`
        SELECT s.id, s.data_inicio, s.data_fim, s.status, s.modo_teste,
               COUNT(i.id) AS total_itens
        FROM sessoes_inventario s
        LEFT JOIN itens_inventariados i ON i.sessao_id = s.id
        GROUP BY s.id
        ORDER BY datetime(s.data_inicio) DESC
        LIMIT 30
      `).all();
      res.json({ success: true, sessoes });
    } catch (err) {
      console.error('[Inventário API] Erro ao listar sessões:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // Helper para coletar os dados fiscais da empresa e dos itens do inventário anual.
  async function carregarDadosFiscais({ escopo = 'estoque_completo', sessaoId = null, dataReferencia, motivo = '01', somenteValidos = false }) {
    let empresa = {};
    if (tabelaExiste(db, 'fiscal_settings')) {
      try {
        empresa = db.prepare("SELECT * FROM fiscal_settings WHERE id = 'primary'").get()
          || db.prepare('SELECT * FROM fiscal_settings LIMIT 1').get()
          || {};
      } catch (e) {
        empresa = {};
      }
    }

    // Carrega mapa do cache local para complementar NCM/CEST/custo quando disponível.
    const cachePorBarcode = new Map();
    const cachePorProdId = new Map();
    if (tabelaExiste(db, 'digifarma_products_cache')) {
      const colsCache = new Set(db.prepare('PRAGMA table_info(digifarma_products_cache)').all().map(c => c.name));
      const selCols = [
        'codigo_barras', 'produto_id', 'descricao', 'estoque_atual', 'preco_venda',
        colsCache.has('preco_custo') ? 'preco_custo' : '0 AS preco_custo',
        colsCache.has('ncm') ? 'ncm' : "'' AS ncm",
        colsCache.has('cest') ? 'cest' : "'' AS cest"
      ].join(', ');
      const rowsCache = db.prepare(`SELECT ${selCols} FROM digifarma_products_cache`).all();
      for (const r of rowsCache) {
        if (r.codigo_barras) cachePorBarcode.set(String(r.codigo_barras).trim(), r);
        if (r.produto_id) cachePorProdId.set(String(r.produto_id).trim(), r);
      }
    }

    let itensBrutos = [];

    if (escopo === 'sessao') {
      if (!sessaoId) {
        const err = new Error('sessao_id é obrigatório para o escopo de sessão.');
        err.statusCode = 400;
        throw err;
      }
      const session = db.prepare('SELECT * FROM sessoes_inventario WHERE id = ?').get(sessaoId);
      if (!session) {
        const err = new Error('Sessão de inventário não encontrada.');
        err.statusCode = 404;
        throw err;
      }
      const rowsSessao = db.prepare('SELECT * FROM itens_inventariados WHERE sessao_id = ? ORDER BY descricao ASC').all(sessaoId);

      // Tenta enriquecer com dados fiscais do Digifarma (NCM/CEST/unidade/custo real).
      const digiPorBarcode = new Map();
      const codigos = rowsSessao.map(r => String(r.codigo_barras || '').trim()).filter(Boolean);
      try {
        for (let inicio = 0; inicio < codigos.length; inicio += 200) {
          const lote = codigos.slice(inicio, inicio + 200);
          const placeholders = lote.map(() => '?').join(', ');
          const linhas = await queryDigifarma(`
            SELECT PRODUTO_ID, COD_BARRAS, PRODUTO, PROD_UNIDADE, PROD_SALDO,
                   PROD_PRVENDA, PROD_PRCOMPRA, VALOR_ULT_COMPRA, PROD_CMV, NCM, CEST
            FROM PRODUTOS
            WHERE COD_BARRAS IN (${placeholders})
          `, lote);
          for (const p of linhas || []) {
            digiPorBarcode.set(String(p.COD_BARRAS || '').trim(), p);
          }
        }
      } catch (e) {
        console.warn('[Inventário Fiscal] Digifarma indisponível para enriquecimento de sessão; usando cache local:', e.message);
      }

      itensBrutos = rowsSessao.map(r => {
        const cb = String(r.codigo_barras || '').trim();
        const dg = digiPorBarcode.get(cb);
        const ca = cachePorBarcode.get(cb) || (dg ? cachePorProdId.get(String(dg.PRODUTO_ID)) : null);
        const cmv = dg ? Number(dg.PROD_CMV) || 0 : 0;
        const ultCompra = dg ? Number(dg.VALOR_ULT_COMPRA) || 0 : 0;
        const prCompra = dg ? Number(dg.PROD_PRCOMPRA) || 0 : 0;
        const custoCache = ca ? Number(ca.preco_custo) || 0 : 0;

        let custoUnit = 0;
        let origemCusto = 'SEM_CUSTO';
        if (cmv > 0) { custoUnit = cmv; origemCusto = 'PROD_CMV'; }
        else if (ultCompra > 0) { custoUnit = ultCompra; origemCusto = 'VALOR_ULT_COMPRA'; }
        else if (prCompra > 0) { custoUnit = prCompra; origemCusto = 'PROD_PRCOMPRA'; }
        else if (custoCache > 0) { custoUnit = custoCache; origemCusto = 'CACHE_CUSTO'; }

        const qtd = r.estoque_corrigido !== null && r.estoque_corrigido !== undefined
          ? Number(r.estoque_corrigido)
          : Number(r.quantidade_contada) || 0;

        return {
          codigo_item: dg ? String(dg.PRODUTO_ID) : (ca && ca.produto_id ? String(ca.produto_id) : cb),
          codigo_barras: cb,
          descricao: (dg && dg.PRODUTO) || r.descricao || (ca && ca.descricao) || '',
          unidade: (dg && dg.PROD_UNIDADE) || 'UND',
          ncm: (dg && dg.NCM) || (ca && ca.ncm) || '',
          cest: (dg && dg.CEST) || (ca && ca.cest) || '',
          quantidade: qtd,
          custo_unitario: custoUnit,
          preco_venda: (dg && Number(dg.PROD_PRVENDA)) || (ca && Number(ca.preco_venda)) || 0,
          origem_custo: origemCusto,
          origem_saldo: r.estoque_corrigido !== null && r.estoque_corrigido !== undefined ? 'INVENTARIO_FINALIZADO' : 'CONTAGEM_SESSAO'
        };
      });
    } else {
      // Escopo completo (padrão para entrega anual à Receita Federal / SEFAZ):
      // busca todos os produtos ativos com PROD_SALDO > 0 no Digifarma.
      try {
        const produtos = await queryDigifarma(`
          SELECT PRODUTO_ID, COD_BARRAS, PRODUTO, PROD_UNIDADE, PROD_SALDO,
                 PROD_PRVENDA, PROD_PRCOMPRA, VALOR_ULT_COMPRA, PROD_CMV, NCM, CEST
          FROM PRODUTOS
          WHERE PROD_ATIVO = 'S' AND PROD_SALDO > 0
        `);
        itensBrutos = (produtos || []).map(p => {
          const cb = String(p.COD_BARRAS || '').trim();
          const ca = cachePorBarcode.get(cb) || cachePorProdId.get(String(p.PRODUTO_ID || '').trim());
          const cmv = Number(p.PROD_CMV) || 0;
          const ultCompra = Number(p.VALOR_ULT_COMPRA) || 0;
          const prCompra = Number(p.PROD_PRCOMPRA) || 0;
          const custoCache = ca ? Number(ca.preco_custo) || 0 : 0;

          let custoUnit = 0;
          let origemCusto = 'SEM_CUSTO';
          if (cmv > 0) { custoUnit = cmv; origemCusto = 'PROD_CMV'; }
          else if (ultCompra > 0) { custoUnit = ultCompra; origemCusto = 'VALOR_ULT_COMPRA'; }
          else if (prCompra > 0) { custoUnit = prCompra; origemCusto = 'PROD_PRCOMPRA'; }
          else if (custoCache > 0) { custoUnit = custoCache; origemCusto = 'CACHE_CUSTO'; }

          return {
            codigo_item: String(p.PRODUTO_ID || cb),
            codigo_barras: cb,
            descricao: String(p.PRODUTO || '').trim(),
            unidade: String(p.PROD_UNIDADE || 'UND').trim(),
            ncm: p.NCM || (ca && ca.ncm) || '',
            cest: p.CEST || (ca && ca.cest) || '',
            quantidade: Number(p.PROD_SALDO) || 0,
            custo_unitario: custoUnit,
            preco_venda: Number(p.PROD_PRVENDA) || (ca && Number(ca.preco_venda)) || 0,
            origem_custo: origemCusto,
            origem_saldo: 'DIGIFARMA_SALDO_ATUAL'
          };
        });
      } catch (dgErr) {
        // Fallback gracioso usando digifarma_products_cache se o Firebird estiver offline.
        console.warn('[Inventário Fiscal] Digifarma indisponível para escopo completo; usando cache local:', dgErr.message);
        itensBrutos = [...cachePorBarcode.values()]
          .filter(ca => Number(ca.estoque_atual) > 0)
          .map(ca => {
            const custo = Number(ca.preco_custo) || 0;
            return {
              codigo_item: String(ca.produto_id || ca.codigo_barras),
              codigo_barras: String(ca.codigo_barras || ''),
              descricao: String(ca.descricao || ''),
              unidade: 'UND',
              ncm: ca.ncm || '',
              cest: ca.cest || '',
              quantidade: Number(ca.estoque_atual) || 0,
              custo_unitario: custo,
              preco_venda: Number(ca.preco_venda) || 0,
              origem_custo: custo > 0 ? 'CACHE_CUSTO' : 'SEM_CUSTO',
              origem_saldo: 'CACHE_LOCAL_FALLBACK'
            };
          });
      }
    }

    // Enriquece automaticamente NCM, CEST e custo unitário faltantes usando
    // fontes REAIS do próprio banco (products, compras_estoque_cache e invoice_items),
    // sem inventar valores. Assim salvamos o máximo de itens válidos no arquivo fiscal.
    const extraPorChave = new Map();
    const registrarExtra = (chave, patch) => {
      const k = String(chave || '').trim();
      if (!k) return;
      const atual = extraPorChave.get(k) || {};
      if (!atual.ncm && somenteDigitos(patch.ncm).length === 8) atual.ncm = somenteDigitos(patch.ncm);
      if (!atual.cest && somenteDigitos(patch.cest).length === 7) atual.cest = somenteDigitos(patch.cest);
      if (!(atual.custo > 0) && Number(patch.custo) > 0) {
        atual.custo = Number(patch.custo);
        atual.origem_custo = patch.origem_custo;
      }
      extraPorChave.set(k, atual);
    };

    if (tabelaExiste(db, 'products')) {
      try {
        const cols = new Set(db.prepare('PRAGMA table_info(products)').all().map(c => c.name));
        const rows = db.prepare(`
          SELECT
            ${cols.has('barcode') ? 'barcode' : "'' AS barcode"},
            ${cols.has('code') ? 'code' : "'' AS code"},
            ${cols.has('ncm') ? 'ncm' : "'' AS ncm"},
            ${cols.has('cest') ? 'cest' : "'' AS cest"},
            ${cols.has('cost_price') ? 'cost_price' : '0 AS cost_price'}
          FROM products
        `).all();
        for (const r of rows) {
          const patch = { ncm: r.ncm, cest: r.cest, custo: r.cost_price, origem_custo: 'PRODUCTS_COST' };
          registrarExtra(r.barcode, patch);
          registrarExtra(r.code, patch);
        }
      } catch (e) { /* ignora se schema diferente */ }
    }

    if (tabelaExiste(db, 'compras_estoque_cache')) {
      try {
        const cols = new Set(db.prepare('PRAGMA table_info(compras_estoque_cache)').all().map(c => c.name));
        const rows = db.prepare(`
          SELECT
            ${cols.has('codigo_barras') ? 'codigo_barras' : "'' AS codigo_barras"},
            ${cols.has('produto_id') ? 'produto_id' : "'' AS produto_id"},
            ${cols.has('custo_unitario') ? 'custo_unitario' : '0 AS custo_unitario'},
            ${cols.has('preco_unitario_ult_compra') ? 'preco_unitario_ult_compra' : '0 AS preco_unitario_ult_compra'}
          FROM compras_estoque_cache
        `).all();
        for (const r of rows) {
          const custo = Number(r.custo_unitario) > 0 ? Number(r.custo_unitario) : Number(r.preco_unitario_ult_compra) || 0;
          const origem = Number(r.custo_unitario) > 0 ? 'COMPRAS_CUSTO' : 'COMPRAS_ULT_COMPRA';
          const patch = { custo, origem_custo: origem };
          registrarExtra(r.codigo_barras, patch);
          registrarExtra(r.produto_id, patch);
        }
      } catch (e) { /* ignora se schema diferente */ }
    }

    if (tabelaExiste(db, 'invoice_items')) {
      try {
        const cols = new Set(db.prepare('PRAGMA table_info(invoice_items)').all().map(c => c.name));
        const colCusto = cols.has('unit_cost') ? 'unit_cost' : (cols.has('unit_price') ? 'unit_price' : '0');
        const rows = db.prepare(`
          SELECT
            ${cols.has('barcode') ? 'barcode' : "'' AS barcode"},
            ${cols.has('product_code') ? 'product_code' : "'' AS product_code"},
            ${cols.has('ncm') ? 'ncm' : "'' AS ncm"},
            ${colCusto} AS custo
          FROM invoice_items
          ORDER BY rowid DESC
        `).all();
        for (const r of rows) {
          const patch = { ncm: r.ncm, custo: r.custo, origem_custo: 'ULTIMA_NF_ENTRADA' };
          registrarExtra(r.barcode, patch);
          registrarExtra(r.product_code, patch);
        }
      } catch (e) { /* ignora se schema diferente */ }
    }

    let enriquecidosAuto = 0;
    itensBrutos = itensBrutos.map(it => {
      const cb = String(it.codigo_barras || '').trim();
      const cid = String(it.codigo_item || '').trim();
      const ex1 = extraPorChave.get(cb);
      const ex2 = extraPorChave.get(cid);
      const ncmAtual = somenteDigitos(it.ncm);
      const cestAtual = somenteDigitos(it.cest);
      let ncm = it.ncm;
      let cest = it.cest;
      let custo = Number(it.custo_unitario) || 0;
      let origemCusto = it.origem_custo;
      let mudou = false;

      if (ncmAtual.length !== 8) {
        const ncmExtra = (ex1 && ex1.ncm) || (ex2 && ex2.ncm) || '';
        if (ncmExtra) {
          ncm = ncmExtra;
          mudou = true;
        }
      }
      if (cestAtual.length !== 7) {
        const cestExtra = (ex1 && ex1.cest) || (ex2 && ex2.cest) || '';
        if (cestExtra) {
          cest = cestExtra;
        }
      }
      if (custo <= 0) {
        if (ex1 && ex1.custo > 0) {
          custo = ex1.custo;
          origemCusto = ex1.origem_custo;
          mudou = true;
        } else if (ex2 && ex2.custo > 0) {
          custo = ex2.custo;
          origemCusto = ex2.origem_custo;
          mudou = true;
        }
      }
      if (mudou) enriquecidosAuto++;
      return { ...it, ncm, cest, custo_unitario: custo, origem_custo: origemCusto };
    });

    const dadosFinal = montarDadosInventarioFiscal({
      empresa,
      dataReferencia,
      motivo,
      escopo,
      sessaoId,
      itens: itensBrutos,
      somenteValidos
    });
    dadosFinal.resumo.enriquecidos_auto = enriquecidosAuto;
    return dadosFinal;
  }

  function parseSomenteValidos(valor, padrao = true) {
    if (valor === undefined || valor === null || valor === '') return padrao;
    const s = String(valor).toLowerCase().trim();
    if (['0', 'false', 'nao', 'no'].includes(s)) return false;
    return true;
  }

  // 15. Resumo/prévia fiscal antes de baixar (mostra totais e alertas de NCM/custo)
  router.get('/fiscal/resumo', requireAdmin, async (req, res) => {
    try {
      const escopo = req.query.escopo === 'sessao' ? 'sessao' : 'estoque_completo';
      const sessaoId = req.query.sessao_id ? String(req.query.sessao_id) : null;
      const dataReferencia = req.query.data_referencia ? String(req.query.data_referencia) : `${new Date().getFullYear()}-12-31`;
      const motivo = req.query.motivo ? String(req.query.motivo) : '01';
      const somenteValidos = parseSomenteValidos(req.query.somente_validos, true);

      const dados = await carregarDadosFiscais({ escopo, sessaoId, dataReferencia, motivo, somenteValidos });
      res.json({
        success: true,
        empresa: dados.empresa,
        data_referencia: dados.data_referencia,
        motivo: dados.motivo,
        motivo_descricao: dados.motivo_descricao,
        escopo: dados.escopo,
        sessao_id: dados.sessao_id,
        somente_validos: dados.somente_validos,
        resumo: dados.resumo,
        amostra_alertas: (somenteValidos ? dados.itens_excluidos : dados.itens.filter(i => i.alertas.length > 0)).slice(0, 10)
      });
    } catch (err) {
      const code = err.statusCode || 500;
      console.error('[Inventário Fiscal] Erro em /fiscal/resumo:', err);
      res.status(code).json({ success: false, error: err.message });
    }
  });

  // 16. Exportar arquivos fiscais para Receita Federal / Contador (SPED Bloco H .txt, CSV, JSON p/ Livro PDF)
  router.get('/fiscal/exportar', requireAdmin, async (req, res) => {
    try {
      const formato = String(req.query.formato || 'sped').toLowerCase();
      const escopo = req.query.escopo === 'sessao' ? 'sessao' : 'estoque_completo';
      const sessaoId = req.query.sessao_id ? String(req.query.sessao_id) : null;
      const dataReferencia = req.query.data_referencia ? String(req.query.data_referencia) : `${new Date().getFullYear()}-12-31`;
      const motivo = req.query.motivo ? String(req.query.motivo) : '01';
      const somenteValidos = parseSomenteValidos(req.query.somente_validos, true);

      if (!['sped', 'csv', 'csv_excluidos', 'json'].includes(formato)) {
        return res.status(400).json({ success: false, error: 'Formato inválido. Use sped, csv, csv_excluidos ou json.' });
      }

      const dados = await carregarDadosFiscais({ escopo, sessaoId, dataReferencia, motivo, somenteValidos });
      const sufixo = escopo === 'sessao' && sessaoId ? `${dados.data_referencia}_${sessaoId}` : `${dados.data_referencia}_completo`;

      if (formato === 'sped') {
        const conteudo = gerarArquivoSpedBlocoH(dados);
        res.setHeader('Content-Type', 'text/plain; charset=iso-8859-1');
        res.setHeader('Content-Disposition', `attachment; filename="SPED_BlocoH_Inventario_${sufixo}.txt"`);
        return res.send(conteudo);
      }

      if (formato === 'csv_excluidos') {
        const dadosExcluidos = {
          ...dados,
          itens: dados.itens_excluidos,
          resumo: {
            ...dados.resumo,
            total_itens: dados.itens_excluidos.length,
            total_unidades: dados.resumo.total_unidades_excluidas,
            valor_total_custo: 0,
            valor_total_venda: dados.resumo.valor_venda_excluidos
          }
        };
        const conteudo = gerarCsvInventarioFiscal(dadosExcluidos);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="Inventario_Itens_Removidos_Para_Correcao_${sufixo}.csv"`);
        return res.send(conteudo);
      }

      if (formato === 'csv') {
        const conteudo = gerarCsvInventarioFiscal(dados);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="Inventario_Fiscal_${sufixo}.csv"`);
        return res.send(conteudo);
      }

      return res.json({ success: true, ...dados });
    } catch (err) {
      const code = err.statusCode || 500;
      console.error('[Inventário Fiscal] Erro em /fiscal/exportar:', err);
      res.status(code).json({ success: false, error: err.message });
    }
  });

  return router;
};

module.exports.ensureInventarioSchema = ensureInventarioSchema;
module.exports.formatarDataFirebird = formatarDataFirebird;
module.exports.normalizarTimestampFirebird = normalizarTimestampFirebird;
module.exports.normalizarTimestampVendaLocal = normalizarTimestampVendaLocal;
module.exports.parseMoedaBR = parseMoedaBR;
module.exports.validarQuantidadeBip = validarQuantidadeBip;
module.exports.sanitizarCampoSped = sanitizarCampoSped;
module.exports.formatarDecimalSped = formatarDecimalSped;
module.exports.formatarDataSped = formatarDataSped;
module.exports.montarDadosInventarioFiscal = montarDadosInventarioFiscal;
module.exports.gerarArquivoSpedBlocoH = gerarArquivoSpedBlocoH;
module.exports.gerarCsvInventarioFiscal = gerarCsvInventarioFiscal;
module.exports.MOTIVOS_INVENTARIO_SPED = MOTIVOS_INVENTARIO_SPED;
module.exports.buildBarcodeCandidates = buildBarcodeCandidates;
