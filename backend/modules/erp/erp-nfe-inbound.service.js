/**
 * Belinha ERP - NF-e Inbound Service
 * Processa arquivos XML de notas fiscais eletrônicas de compra (Mod. 55),
 * extrai dados fiscais completos para SPED Fiscal e SINTEGRA (Convênio ICMS 57/95),
 * analisa histórico de custos e executa repasse de preços pelo motor de
 * precificação dinâmica assimétrica (Fase 2): alta > 3% repassa na hora, 1ª queda
 * > 8% segura o preço, 2ª queda repassa 50%, banda neutra -8% a +3% mantém o preço.
 * O estado do motor (custo de referência + sequência de quedas) persiste no SQLite
 * local (product_pricing_state); nada é gravado em CAB_NOTAS / ITEM_NOTAS.
 */

const { XMLParser } = require('fast-xml-parser');
const { db, initErpDatabase } = require('./erp-database');
const { obterProdutoPorCodigo, obterProdutoPorCodigoSync, cadastrarProduto } = require('./erp-products.service');
const {
  calcularPrecoAssimetrico,
  carregarEstadoProduto,
  processarNovaCompra,
  TAXAS_VARIAVEIS_PADRAO
} = require('../../services/asymmetric-pricing.service');
const { atualizarPrecoVendaDigifarma } = require('../../services/digifarma.service');
const {
  espelharXmlNfeEntrada,
  validarCompetencia,
  obterResumoXmlMirrorEntradaMes: resumoXmlMirrorEntradaMes,
  sincronizarXmlsNfeEntradaMesComDigifarma
} = require('../../services/digifarma-xml-mirror-entrada.service');

// Garante colunas adicionais para NF-e em invoices e invoice_items
function ensureNfeColumns() {
  initErpDatabase();
}

/**
 * Converte o CFOP de saída do distribuidor para o CFOP de entrada correspondente da farmácia
 * @param {string} cfopOriginal CFOP informado pelo emitente no XML
 * @param {string} fornecedorUf UF do emitente (ex: 'MG', 'SP', 'RJ')
 * @returns {string} CFOP de entrada oficial
 */
function converterCfopEntrada(cfopOriginal, fornecedorUf = 'MG') {
  const cfopLimpo = String(cfopOriginal || '').replace(/\D/g, '');
  const isDentroEstado = String(fornecedorUf || 'MG').toUpperCase().trim() === 'MG';
  const prefixo = isDentroEstado ? '1' : '2';

  if (!cfopLimpo) return `${prefixo}403`;

  const resto = cfopLimpo.slice(1);

  // Vendas com Substituição Tributária (ex: 5401, 5403, 5405, 6401, 6403, 6404) -> Compra com ST
  if (resto.startsWith('40') || resto.startsWith('41') || resto.startsWith('42')) {
    return `${prefixo}403`;
  }

  // Vendas tributadas normalmente (ex: 5101, 5102, 6101, 6102) -> Compra para comercialização
  if (resto.startsWith('10') || resto.startsWith('11') || resto.startsWith('12')) {
    return `${prefixo}102`;
  }

  // Devoluções de vendas (ex: 5202, 6202) -> Devolução de compra
  if (resto.startsWith('20') || resto.startsWith('21')) {
    return `${prefixo}202`;
  }

  // Bonificações, brindes ou doações (ex: 5910, 6910)
  if (resto.startsWith('91')) {
    return `${prefixo}910`;
  }

  // Fallback padrão: substitui o primeiro dígito
  return `${prefixo}${resto}`;
}

/**
 * Calcula o repasse de preço de um item da NF-e pelo motor assimétrico (Fase 2).
 * Somente leitura: o preview não persiste nada — o estado só é atualizado na
 * confirmação da importação (processarNovaCompra). Retorna o resultado do motor
 * com a ação legada correspondente (cost_action) para a tela de conferência.
 *
 * @param {Object} params { productCode, nome, curvaAbc, custoReposicao, precoVendaAtual }
 * @returns {Object} { resultado, costAction, suggestedSalePrice, applyRepricing }
 */
function calcularRepasseAssimetrico({ productCode, nome, curvaAbc, custoReposicao, precoVendaAtual }) {
  const custo = Number(custoReposicao) || 0;
  const precoAtual = Number(precoVendaAtual) || 0;
  if (custo <= 0) {
    return {
      resultado: null,
      costAction: precoAtual > 0 ? 'STABLE' : 'NEW_PRODUCT',
      suggestedSalePrice: precoAtual,
      applyRepricing: false
    };
  }

  const estado = productCode ? carregarEstadoProduto(db, productCode) : null;
  const produtoNovo = !estado;
  const resultado = calcularPrecoAssimetrico({
    custoReposicao: custo,
    custoReferenciaAtual: produtoNovo ? 0 : estado.custo_referencia_atual,
    sequenciaQuedas: produtoNovo ? 0 : estado.sequencia_quedas,
    curvaAbc: curvaAbc || (estado ? estado.curva_abc : 'C'),
    taxasVariaveis: estado ? estado.taxas_variaveis : TAXAS_VARIAVEIS_PADRAO,
    tetoPreco: estado ? estado.teto_preco : 0,
    historicoCompras: estado ? estado.historico_compras : []
  });

  // Decisão do motor -> ação legada da tela de conferência.
  // QUEDA_PRIMEIRA e NEUTRA mantêm o preço de venda atual (não o preço do motor).
  let costAction = 'STABLE';
  let suggestedSalePrice = precoAtual;
  let applyRepricing = false;
  if (resultado.decisao === 'NOVO_PRODUTO') {
    costAction = 'NEW_PRODUCT';
    suggestedSalePrice = resultado.preco_final;
    applyRepricing = precoAtual <= 0 || resultado.preco_final !== precoAtual;
  } else if (resultado.decisao === 'ALTA') {
    costAction = 'INCREASE';
    suggestedSalePrice = resultado.preco_final;
    applyRepricing = true;
  } else if (resultado.decisao === 'QUEDA_REPETIDA') {
    costAction = 'DECREASE_8PCT';
    suggestedSalePrice = resultado.preco_final;
    applyRepricing = true;
  }

  return { resultado, costAction, suggestedSalePrice, applyRepricing };
}

/**
 * DEPRECADO (Fase 2): a regra antiga de repasse por multiplicador de markup
 * (preço/custo) foi substituída pelo motor assimétrico. Mantido por
 * compatibilidade para quem importava esta função: delega ao motor com a
 * curva B e taxas padrão, sem acesso ao estado persistido do produto.
 * @param {Object} params { currentCost, currentSalePrice, finalUnitCost, categoryId }
 * @returns {number} Preço sugerido pelo motor assimétrico.
 */
function calcularNovoPrecoVendaPreservandoMargem({ currentCost, currentSalePrice, finalUnitCost, categoryId = 0 }) {
  const custo = Number(finalUnitCost) || 0;
  if (custo <= 0) return 0;
  const resultado = calcularPrecoAssimetrico({
    custoReposicao: custo,
    custoReferenciaAtual: Number(currentCost) || 0,
    sequenciaQuedas: 0,
    curvaAbc: 'B',
    taxasVariaveis: TAXAS_VARIAVEIS_PADRAO
  });
  return resultado.preco_final;
}

/**
 * Lê e estrutura um arquivo XML de NF-e da SEFAZ para conferência prévia (Preview)
 * @param {string|Buffer} xmlContent Conteúdo em texto ou buffer do arquivo .xml
 * @returns {Object} Dados estruturados da nota e lista de produtos com conferência de estoque
 */
async function processarPreviewNfe(xmlContent) {
  ensureNfeColumns();
  initErpDatabase();

  const xmlString = typeof xmlContent === 'string' ? xmlContent : xmlContent.toString('utf-8');

  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    textNodeName: '#text',
    trimValues: true,
    isArray: (name) => ['det', 'dup'].includes(name)
  });

  const parsed = parser.parse(xmlString);

  // Localiza nó raiz <infNFe> (pode estar dentro de nfeProc ou diretamente NFe)
  const nfe = parsed.nfeProc ? parsed.nfeProc.NFe : (parsed.NFe || parsed);
  if (!nfe || !nfe.infNFe) {
    throw new Error('Arquivo XML inválido ou não reconhecido como NF-e da SEFAZ (tag <infNFe> ausente).');
  }

  const infNFe = nfe.infNFe;
  const ide = infNFe.ide || {};
  const emit = infNFe.emit || {};
  const enderEmit = emit.enderEmit || {};
  const total = infNFe.total?.ICMSTot || {};
  const cobr = infNFe.cobr || {};

  // 1. Dados do Cabeçalho e Emitente
  const accessKey = infNFe['@_Id'] ? String(infNFe['@_Id']).replace(/^NFe/i, '') : '';
  const invoiceNumber = String(ide.nNF || 'S/N');
  const series = String(ide.serie || '1');
  const issueDateRaw = ide.dhEmi || ide.dEmi || new Date().toISOString();
  const issueDate = String(issueDateRaw).split('T')[0];

  const supplierCnpj = String(emit.CNPJ || emit.CPF || '');
  const supplierName = String(emit.xNome || emit.xFant || 'FORNECEDOR DESCONHECIDO').trim().toUpperCase();
  const supplierIe = String(emit.IE || '').replace(/\D/g, '');
  const supplierUf = String(enderEmit.UF || 'MG').toUpperCase().trim();
  const supplierIbgeCode = String(enderEmit.cMun || '3136702').trim();
  const supplierAddress = `${enderEmit.xLgr || ''}, ${enderEmit.nro || 'S/N'}${enderEmit.xBairro ? ' - ' + enderEmit.xBairro : ''}`.trim();

  const totalProductsValue = parseFloat(total.vProd || 0);
  const totalST = parseFloat(total.vST || 0);
  const totalIcms = parseFloat(total.vICMS || 0);
  const totalIpi = parseFloat(total.vIPI || 0);
  const totalDiscount = parseFloat(total.vDesc || 0);
  const totalInvoiceValue = parseFloat(total.vNF || (totalProductsValue + totalST - totalDiscount));

  // Duplicatas / Vencimentos
  const duplicatas = [];
  if (cobr.dup) {
    const rawDups = Array.isArray(cobr.dup) ? cobr.dup : [cobr.dup];
    for (const d of rawDups) {
      if (d) {
        duplicatas.push({
          number: String(d.nDup || ''),
          dueDate: String(d.dVenc || ''),
          value: parseFloat(d.vDup || 0)
        });
      }
    }
  }

  // 2. Processar Itens da Nota
  const rawItems = infNFe.det ? (Array.isArray(infNFe.det) ? infNFe.det : [infNFe.det]) : [];
  const processedItems = [];

  for (let i = 0; i < rawItems.length; i++) {
    const det = rawItems[i];
    const prod = det.prod || {};
    const imposto = det.imposto || {};

    const cProd = String(prod.cProd || '').trim();
    let cEAN = String(prod.cEAN || '').trim();
    if (cEAN.toUpperCase() === 'SEM GTIN' || cEAN.toUpperCase() === 'SEM_GTIN') {
      cEAN = '';
    }
    if (!cEAN) {
      let cEANTrib = String(prod.cEANTrib || '').trim();
      if (cEANTrib.toUpperCase() !== 'SEM GTIN' && cEANTrib.toUpperCase() !== 'SEM_GTIN') {
        cEAN = cEANTrib;
      }
    }
    const xProd = String(prod.xProd || '').trim().toUpperCase();
    const ncm = String(prod.NCM || '').trim();
    const cest = String(prod.CEST || '').trim();
    const uCom = String(prod.uCom || 'UN').trim().toUpperCase();
    const qCom = parseFloat(prod.qCom || 0);
    const vUnCom = parseFloat(prod.vUnCom || 0);
    const vProd = parseFloat(prod.vProd || 0);

    // Dados Fiscais de Entrada e Tributos do Item
    const cfopOriginal = String(prod.CFOP || '5405').trim();
    const cfopEntrada = converterCfopEntrada(cfopOriginal, supplierUf);

    // ICMS
    const icmsObj = imposto.ICMS ? Object.values(imposto.ICMS)[0] : {};
    const cstCsosn = String(icmsObj.CST || icmsObj.CSOSN || '500').trim();
    const baseIcms = parseFloat(icmsObj.vBC || 0);
    const aliquotaIcms = parseFloat(icmsObj.pICMS || 0);
    const valorIcms = parseFloat(icmsObj.vICMS || 0);
    const baseSt = parseFloat(icmsObj.vBCST || 0);
    const aliquotaSt = parseFloat(icmsObj.pICMSST || 0);
    const valorSt = parseFloat(icmsObj.vICMSST || 0);

    // IPI
    const ipiObj = imposto.IPI?.IPITrib || {};
    const valorIpi = parseFloat(ipiObj.vIPI || 0);

    // PIS / COFINS
    const pisObj = imposto.PIS ? Object.values(imposto.PIS)[0] : {};
    const cstPis = String(pisObj.CST || '04').trim();
    const cofinsObj = imposto.COFINS ? Object.values(imposto.COFINS)[0] : {};
    const cstCofins = String(cofinsObj.CST || '04').trim();

    // Rastreabilidade (Lote / Validade)
    let lotNumber = '';
    let expirationDate = '';
    if (prod.rastro) {
      const rastro = Array.isArray(prod.rastro) ? prod.rastro[0] : prod.rastro;
      if (rastro) {
        lotNumber = String(rastro.nLote || '').trim();
        expirationDate = String(rastro.dVal || '').trim();
      }
    }

    // Match no catálogo nativo do Belinha (por EAN ou Código quando não houver EAN)
    let matchedProduct = null;
    if (cEAN) {
      matchedProduct = await obterProdutoPorCodigo(cEAN);
    }
    if (!matchedProduct && !cEAN && cProd) {
      matchedProduct = await obterProdutoPorCodigo(cProd);
    }

    // Dados de Estoque e Preço Vigentes
    const currentCost = matchedProduct ? Number(matchedProduct.cost_price || 0) : 0;
    const currentStock = matchedProduct ? Number(matchedProduct.stock_qty || 0) : 0;
    const currentSalePrice = matchedProduct ? Number(matchedProduct.sale_price || 0) : 0;
    const categoryId = matchedProduct ? Number(matchedProduct.category_id || 0) : 0;

    // Repasse de preços pelo motor assimétrico (Fase 2). O preview só lê o estado
    // (product_pricing_state); nada é persistido aqui — a confirmação persiste.
    const baseReferenceCost = matchedProduct
      ? (carregarEstadoProduto(db, matchedProduct.code)?.custo_referencia_atual || currentCost)
      : 0;
    const referenceCostToUse = baseReferenceCost > 0 ? baseReferenceCost : currentCost;

    let costVariationPct = 0;
    let costDifferenceVal = 0;
    let costAction = 'STABLE'; // 'INCREASE' | 'DECREASE_8PCT' | 'STABLE' | 'NEW_PRODUCT'
    let suggestedSalePrice = currentSalePrice;
    let applyRepricing = false;
    let sequenciaQuedas = 0;
    let novoCustoRef = referenceCostToUse;
    let motivoRepasse = '';
    let alertasRepasse = [];

    if (referenceCostToUse > 0 && vUnCom > 0) {
      costDifferenceVal = Math.round((vUnCom - referenceCostToUse) * 100) / 100;
      costVariationPct = Math.round(((vUnCom - referenceCostToUse) / referenceCostToUse) * 1000) / 10;

      const repasse = calcularRepasseAssimetrico({
        productCode: matchedProduct ? matchedProduct.code : null,
        nome: xProd,
        curvaAbc: matchedProduct ? (matchedProduct.curve || 'C') : 'C',
        custoReposicao: vUnCom,
        precoVendaAtual: currentSalePrice
      });
      costAction = repasse.costAction;
      suggestedSalePrice = repasse.suggestedSalePrice;
      applyRepricing = repasse.applyRepricing;
      if (repasse.resultado) {
        sequenciaQuedas = repasse.resultado.sequencia_quedas;
        novoCustoRef = repasse.resultado.novo_custo_ref;
        motivoRepasse = repasse.resultado.motivo_decisao;
        alertasRepasse = repasse.resultado.alertas;
      }
    } else if (vUnCom > 0) {
      // Produto novo ou sem preço cadastrado
      const repasse = calcularRepasseAssimetrico({
        productCode: matchedProduct ? matchedProduct.code : null,
        nome: xProd,
        curvaAbc: matchedProduct ? (matchedProduct.curve || 'C') : 'C',
        custoReposicao: vUnCom,
        precoVendaAtual: currentSalePrice
      });
      costAction = repasse.costAction;
      suggestedSalePrice = repasse.suggestedSalePrice;
      applyRepricing = repasse.applyRepricing;
      if (repasse.resultado) {
        sequenciaQuedas = repasse.resultado.sequencia_quedas;
        novoCustoRef = repasse.resultado.novo_custo_ref;
        motivoRepasse = repasse.resultado.motivo_decisao;
        alertasRepasse = repasse.resultado.alertas;
      }
    }

    processedItems.push({
      item_index: i + 1,
      supplier_code: cProd,
      barcode: cEAN,
      description: xProd,
      ncm,
      cest,
      unit_measure: uCom,
      quantity_bought: qCom,
      unit_cost: vUnCom,
      total_cost: vProd,
      lot_number: lotNumber,
      expiration_date: expirationDate,

      // Tributos detalhados
      cfop_original: cfopOriginal,
      cfop_entrada: cfopEntrada,
      cst_csosn: cstCsosn,
      base_icms: baseIcms,
      aliquota_icms: aliquotaIcms,
      valor_icms: valorIcms,
      base_st: baseSt,
      aliquota_st: aliquotaSt,
      valor_st: valorSt,
      valor_ipi: valorIpi,
      cst_pis: cstPis,
      cst_cofins: cstCofins,

      // Dados do match e estoque
      is_matched: Boolean(matchedProduct),
      product_code: matchedProduct ? matchedProduct.code : null,
      current_stock: currentStock,
      current_cost: currentCost,
      last_cost: referenceCostToUse,
      current_sale_price: currentSalePrice,

      // Motor de Repasse de Preços (assimétrico, Fase 2)
      cost_difference_val: costDifferenceVal,
      cost_difference_pct: costVariationPct,
      cost_variation_pct: costVariationPct,
      cost_action: costAction,
      suggested_sale_price: suggestedSalePrice,
      apply_repricing: applyRepricing,
      sequencia_quedas: sequenciaQuedas,
      novo_custo_ref: novoCustoRef,
      motivo_repasse: motivoRepasse,
      alertas_repasse: alertasRepasse,

      // Conversão padrão (1x1)
      conversion_factor: 1,
      quantity_to_add: qCom,
      final_unit_cost: vUnCom
    });
  }

  return {
    success: true,
    access_key: accessKey,
    invoice_number: invoiceNumber,
    series,
    issue_date: issueDate,
    supplier_cnpj: supplierCnpj,
    supplier_name: supplierName,
    supplier_ie: supplierIe,
    supplier_uf: supplierUf,
    supplier_ibge_code: supplierIbgeCode,
    supplier_address: supplierAddress,
    total_products: totalProductsValue,
    total_st: totalST,
    total_icms: totalIcms,
    total_ipi: totalIpi,
    total_discount: totalDiscount,
    total_invoice: totalInvoiceValue,
    duplicatas,
    items_count: processedItems.length,
    items: processedItems,
    xml_raw: xmlString
  };
}

/**
 * Confirma a importação definitiva da NF-e, incrementa o estoque,
 * grava dados fiscais completos para SPED/SINTEGRA e aplica os repasses de preço
 * aprovados no Belinha e no Digifarma.
 *
 * @param {Object} payload Dados confirmados da nota e itens conferidos
 * @returns {Object} Resultado da importação
 */
async function confirmarImportacaoNfe(payload) {
  ensureNfeColumns();
  initErpDatabase();

  const {
    access_key,
    invoice_number,
    series = '1',
    issue_date,
    supplier_name,
    supplier_cnpj,
    supplier_ie = '',
    supplier_uf = 'MG',
    supplier_ibge_code = '3136702',
    supplier_address = '',
    total_products = 0,
    total_st = 0,
    total_icms = 0,
    total_ipi = 0,
    total_invoice,
    items = [],
    duplicatas = [],
    created_by = 'Almoxarifado',
    xml_raw = ''
  } = payload;

  if (!invoice_number) {
    throw new Error('Número da Nota Fiscal é obrigatório.');
  }

  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('A nota deve conter pelo menos 1 item.');
  }

  // Verifica se a nota já foi importada anteriormente pela chave de acesso ou número
  if (access_key) {
    const existing = db.prepare('SELECT id, invoice_number, supplier_name FROM invoices WHERE access_key = ?').get(access_key);
    if (existing) {
      throw new Error(`Esta NF-e (Chave ${access_key}) já foi importada anteriormente como Nota #${existing.invoice_number}.`);
    }
  }

  const existingByNumber = db.prepare('SELECT id, invoice_number, supplier_name FROM invoices WHERE invoice_number = ?').get(invoice_number);
  if (existingByNumber) {
    throw new Error(`A Nota Fiscal #${invoice_number} já foi importada anteriormente (${existingByNumber.supplier_name}).`);
  }

  const invoiceId = `NF-${invoice_number.replace(/\D/g, '') || Date.now()}-${Date.now().toString().slice(-4)}`;
  const now = new Date().toISOString();

  let totalItensAdicionados = 0;
  let totalProdutosNovos = 0;
  let totalPrecosAtualizados = 0;
  const repricingEvents = [];

  // Resolve/cadastra todos os produtos de forma assíncrona antes da transação síncrona do SQLite
  const resolvedItems = [];
  const createdByKey = new Map();

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const convFactor = Math.max(1, parseFloat(it.conversion_factor) || 1);
    const qtdConvertida = (parseFloat(it.quantity_bought) || 0) * convFactor;
    const custoFinalUnitario = (parseFloat(it.unit_cost) || 0) / convFactor;
    const totalCostItem = Math.round((qtdConvertida * custoFinalUnitario) * 100) / 100;

    let cleanBarcode = String(it.barcode || '').trim();
    if (cleanBarcode.toUpperCase() === 'SEM GTIN' || cleanBarcode.toUpperCase() === 'SEM_GTIN') {
      cleanBarcode = '';
    }
    const cleanSupplierCode = String(it.supplier_code || '').trim();
    const cleanDesc = String(it.description || '').trim().toUpperCase();
    const batchKey = cleanBarcode ? `ean:${cleanBarcode}` : `sup:${cleanSupplierCode}:${cleanDesc}`;

    let targetProductCode = null;

    if (it.product_code) {
      const existente = obterProdutoPorCodigoSync(it.product_code);
      if (existente && existente.code) {
        targetProductCode = existente.code;
      }
    }

    if (!targetProductCode && createdByKey.has(batchKey)) {
      targetProductCode = createdByKey.get(batchKey);
    }

    if (!targetProductCode && cleanBarcode) {
      const porEan = await obterProdutoPorCodigo(cleanBarcode);
      if (porEan && porEan.code) {
        targetProductCode = porEan.code;
      }
    }

    if (!targetProductCode && !cleanBarcode && cleanSupplierCode) {
      const porCodForn = await obterProdutoPorCodigo(cleanSupplierCode);
      if (porCodForn && porCodForn.code) {
        targetProductCode = porCodForn.code;
      }
    }

    // Se o produto não existe no catálogo nativo, cadastra-o automaticamente
    if (!targetProductCode) {
      const novoBarcode = cleanBarcode || cleanSupplierCode || String(Date.now() + i);
      const precoSugerido = parseFloat(it.suggested_sale_price) || parseFloat(it.sale_price) || Math.round((custoFinalUnitario * 1.45) * 100) / 100;

      const novoProduto = await cadastrarProduto({
        barcode: novoBarcode,
        name: it.description,
        sale_price: precoSugerido,
        cost_price: custoFinalUnitario,
        stock_qty: 0,
        ncm: it.ncm || null,
        cest: it.cest || null
      });

      if (!novoProduto || !novoProduto.code) {
        throw new Error(`Falha ao cadastrar automaticamente o produto "${it.description || novoBarcode}".`);
      }

      targetProductCode = novoProduto.code;
      createdByKey.set(batchKey, targetProductCode);
      totalProdutosNovos++;
    }

    resolvedItems.push({
      it: { ...it, barcode: cleanBarcode || it.barcode },
      targetProductCode,
      qtdConvertida,
      custoFinalUnitario,
      totalCostItem
    });
  }

  // Execução Transacional Atômica
  const executeImportTransaction = db.transaction(() => {
    // 1. Gravar cabeçalho da Nota em `invoices` com metadados fiscais completos
    db.prepare(`
      INSERT INTO invoices (
        id, invoice_number, supplier_name, issue_date, total_value,
        status, created_at, created_by, notes, access_key, cnpj_supplier, series,
        supplier_ie, supplier_ibge_code, supplier_address, supplier_uf,
        total_icms, total_icms_st, total_ipi, xml_raw
      ) VALUES (
        ?, ?, ?, ?, ?,
        'Ativa', datetime('now', 'localtime'), ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?
      )
    `).run(
      invoiceId,
      invoice_number,
      supplier_name,
      issue_date || now.split('T')[0],
      parseFloat(total_invoice) || 0,
      created_by,
      `Importada via XML NF-e em ${new Date().toLocaleString('pt-BR')}`,
      access_key || null,
      supplier_cnpj || null,
      series || '1',
      supplier_ie || null,
      supplier_ibge_code || null,
      supplier_address || null,
      supplier_uf || 'MG',
      parseFloat(total_icms) || 0,
      parseFloat(total_st) || 0,
      parseFloat(total_ipi) || 0,
      xml_raw || null
    );

    // Prepared statements para itens
    const insertInvoiceItemStmt = db.prepare(`
      INSERT INTO invoice_items (
        id, invoice_id, product_code, product_name, quantity,
        unit_cost, total_cost, quantity_sold, quantity_remaining,
        barcode, lot_number, expiration_date,
        cfop_original, cfop_entrada, cst_csosn, base_icms, aliquota_icms, valor_icms,
        base_st, aliquota_st, valor_st, valor_ipi, cst_pis, cst_cofins
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, 0, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?
      )
    `);

    const updateProductStockStmt = db.prepare(`
      UPDATE products 
      SET stock_qty = stock_qty + ?,
          cost_price = ?,
          updated_at = datetime('now', 'localtime')
      WHERE code = ?
    `);

    const updateProductPriceStmt = db.prepare(`
      UPDATE products 
      SET sale_price = ?,
          updated_at = datetime('now', 'localtime')
      WHERE code = ?
    `);

    const insertPriceHistoryStmt = db.prepare(`
      INSERT INTO product_price_cost_history (
        id, product_code, barcode, product_name,
        cost_price_before, cost_price_new, cost_variation_pct,
        sale_price_before, sale_price_new, trigger_type,
        invoice_id, applied_to_digifarma, created_at
      ) VALUES (
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, datetime('now', 'localtime')
      )
    `);

    for (let i = 0; i < resolvedItems.length; i++) {
      const { it, targetProductCode, qtdConvertida, custoFinalUnitario, totalCostItem } = resolvedItems[i];
      const invoiceItemId = `${invoiceId}-ITEM-${i + 1}`;

      // Grava o item da nota com dados fiscais completos
      insertInvoiceItemStmt.run(
        invoiceItemId,
        invoiceId,
        targetProductCode,
        it.description,
        qtdConvertida,
        custoFinalUnitario,
        totalCostItem,
        qtdConvertida,
        it.barcode || null,
        it.lot_number || null,
        it.expiration_date || null,
        it.cfop_original || '5405',
        it.cfop_entrada || converterCfopEntrada(it.cfop_original, supplier_uf),
        it.cst_csosn || '500',
        parseFloat(it.base_icms) || 0,
        parseFloat(it.aliquota_icms) || 0,
        parseFloat(it.valor_icms) || 0,
        parseFloat(it.base_st) || 0,
        parseFloat(it.aliquota_st) || 0,
        parseFloat(it.valor_st) || 0,
        parseFloat(it.valor_ipi) || 0,
        it.cst_pis || '04',
        it.cst_cofins || '04'
      );

      // Incrementa o estoque físico e atualiza preço de custo
      updateProductStockStmt.run(
        qtdConvertida,
        custoFinalUnitario,
        targetProductCode
      );

      // 3. Motor assimétrico (Fase 2): registra a compra no histórico do produto,
      //    atualiza o custo de referência / sequência de quedas em
      //    product_pricing_state e decide o preço. A compra é registrada mesmo
      //    quando o preço é mantido (1ª queda / banda neutra), porque a sequência
      //    de quedas precisa avançar. O preço só é aplicado se o preview aprovou
      //    o repasse (it.apply_repricing) e o preço do motor diferir do atual.
      const precoVendaAnterior = Number(it.current_sale_price || 0);
      const custoAnterior = Number(it.last_cost || it.current_cost || 0);
      const varPct = Number(it.cost_difference_pct || it.cost_variation_pct || 0);
      let curvaProduto = 'C';
      try {
        const rowCurva = db.prepare('SELECT curve FROM products WHERE code = ?').get(targetProductCode);
        if (rowCurva && rowCurva.curve) curvaProduto = String(rowCurva.curve).toUpperCase();
      } catch (errCurva) { /* mantém 'C' */ }

      let resultadoMotor = null;
      try {
        resultadoMotor = processarNovaCompra(db, {
          produtoId: targetProductCode,
          nome: it.description,
          curvaAbc: curvaProduto,
          quantidade: qtdConvertida,
          custoUnitarioLiquido: custoFinalUnitario,
          data: String(issue_date || '').slice(0, 10) || new Date().toISOString().slice(0, 10)
        });
      } catch (errMotor) {
        console.warn(`[NF-e Inbound] Motor assimétrico indisponível p/ ${targetProductCode}: ${errMotor.message}. Preço mantido.`);
      }

      const novoPrecoVenda = resultadoMotor ? Number(resultadoMotor.preco_final) : Number(it.suggested_sale_price);
      const shouldApplyRepricing = Boolean(it.apply_repricing)
        && Number(novoPrecoVenda) > 0
        && Number(novoPrecoVenda) !== precoVendaAnterior;
      if (shouldApplyRepricing) {
        let triggerType = 'MANUAL';
        if (it.cost_action === 'INCREASE') triggerType = 'AUMENTO_CMV';
        else if (it.cost_action === 'DECREASE_8PCT') triggerType = 'QUEDA_8PCT_REPASSE_50';
        else if (it.cost_action === 'DECREASE_15PCT') triggerType = 'QUEDA_15PCT'; // previews antigos
        else if (it.cost_action === 'NEW_PRODUCT') triggerType = 'NOVO_PRODUTO';

        // Atualiza preço de venda no SQLite
        updateProductPriceStmt.run(novoPrecoVenda, targetProductCode);

        // Registra histórico
        const histId = `PRC-${invoiceId}-${i + 1}-${Date.now().toString().slice(-4)}`;
        insertPriceHistoryStmt.run(
          histId,
          targetProductCode,
          it.barcode || null,
          it.description,
          custoAnterior,
          custoFinalUnitario,
          varPct,
          precoVendaAnterior,
          novoPrecoVenda,
          triggerType,
          invoiceId,
          1
        );

        repricingEvents.push({
          productCode: targetProductCode,
          barcode: it.barcode,
          name: it.description,
          novoPreco: novoPrecoVenda,
          precoAnterior: precoVendaAnterior
        });

        totalPrecosAtualizados++;
      }

      totalItensAdicionados += qtdConvertida;
    }

    // 4. Gravar duplicatas/vencimentos em `accounts_payable` se houver
    if (Array.isArray(duplicatas) && duplicatas.length > 0) {
      try {
        const insertApStmt = db.prepare(`
          INSERT INTO accounts_payable (
            id, type, reference_id, supplier_name, description,
            due_date, original_value, amortized_value, remaining_value,
            status, created_at
          ) VALUES (
            ?, 'invoice', ?, ?, ?,
            ?, ?, 0, ?,
            'Pendente', datetime('now', 'localtime')
          )
        `);

        for (let dIdx = 0; dIdx < duplicatas.length; dIdx++) {
          const dup = duplicatas[dIdx];
          const apId = `AP-${invoiceId}-${dIdx + 1}`;
          const dupNum = dup.number ? ` (Parc. ${dup.number})` : '';
          const valor = parseFloat(dup.value) || 0;
          insertApStmt.run(
            apId,
            invoiceId,
            supplier_name,
            `NF #${invoice_number}${dupNum} - ${supplier_name}`,
            dup.dueDate || now.split('T')[0],
            valor,
            valor
          );
        }
      } catch (apErr) {
        console.warn('[NF-e Inbound] Aviso ao agendar contas a pagar:', apErr.message);
      }
    }
  });

  executeImportTransaction();

  // 4b. Espelhamento do XML original da NF-e de Entrada para o Digifarma.
  // Resiliente por desenho: se o compartilhamento estiver indisponível ou o
  // espelhamento falhar, a importação NÃO é abortada — o status/erro fica
  // registrado na nota (digifarma_xml_mirrored / digifarma_xml_mirror_error)
  // e o XML pode ser reenviado depois pela tela de Entrada de Notas Fiscais.
  let digifarmaXmlMirror = { status: 'skipped', reason: 'sem_xml_ou_chave' };
  try {
    if (access_key && xml_raw) {
      digifarmaXmlMirror = espelharXmlNfeEntrada({ accessKey: access_key, xmlContent: xml_raw });
      const espelhado = digifarmaXmlMirror.status === 'copied'
        || digifarmaXmlMirror.reason === 'already_exists'
        || digifarmaXmlMirror.reason === 'duplicate_nf_number';
      try {
        db.prepare(`UPDATE invoices SET digifarma_xml_mirrored = ?, digifarma_xml_mirror_error = ? WHERE id = ?`).run(
          espelhado ? 1 : 0,
          espelhado ? null : String(digifarmaXmlMirror.reason || digifarmaXmlMirror.status || 'erro_espelhamento').slice(0, 500),
          invoiceId
        );
      } catch (updErr) {
        console.warn('[NF-e Inbound] Aviso ao registrar status do espelhamento do XML:', updErr.message);
      }
    }
  } catch (mirrorErr) {
    digifarmaXmlMirror = { status: 'error', reason: mirrorErr.message };
    try {
      db.prepare(`UPDATE invoices SET digifarma_xml_mirrored = 0, digifarma_xml_mirror_error = ? WHERE id = ?`).run(
        String(mirrorErr.message || 'erro_espelhamento').slice(0, 500),
        invoiceId
      );
    } catch (_) {}
    console.warn('[NF-e Inbound] Aviso: falha ao espelhar XML da NF-e para o Digifarma:', mirrorErr.message);
  }

  // 5. Envia as atualizações de preço ao ERP Digifarma (Firebird) de forma assíncrona
  if (repricingEvents.length > 0) {
    Promise.allSettled(
      repricingEvents.map(async (ev) => {
        try {
          await atualizarPrecoVendaDigifarma(ev.productCode, ev.novoPreco, ev.precoAnterior);
        } catch (e) {
          console.warn(`[NF-e Repricing] Falha ao enviar preço do prod ${ev.productCode} ao Digifarma:`, e.message);
        }
      })
    ).then((results) => {
      const okCount = results.filter(r => r.status === 'fulfilled').length;
      console.log(`[NF-e Repricing] 🚀 ${okCount}/${repricingEvents.length} preços replicados ao Digifarma com sucesso.`);
    });
  }

  console.log(`[NF-e Inbound] ✅ NF-e #${invoice_number} de ${supplier_name} importada com sucesso! (${items.length} produtos, +${totalItensAdicionados} un no estoque, ${totalPrecosAtualizados} preços repassados).`);

  return {
    success: true,
    invoice_id: invoiceId,
    invoice_number,
    supplier_name,
    items_imported: items.length,
    total_quantity_added: totalItensAdicionados,
    new_products_created: totalProdutosNovos,
    prices_updated: totalPrecosAtualizados,
    digifarma_xml_mirrored: digifarmaXmlMirror.status === 'copied'
      || digifarmaXmlMirror.reason === 'already_exists'
      || digifarmaXmlMirror.reason === 'duplicate_nf_number' ? 1 : 0,
    digifarma_xml_mirror_status: digifarmaXmlMirror.status,
    digifarma_xml_mirror_error: digifarmaXmlMirror.status === 'copied'
      || digifarmaXmlMirror.reason === 'already_exists'
      || digifarmaXmlMirror.reason === 'duplicate_nf_number' ? null : (digifarmaXmlMirror.reason || null)
  };
}

/**
 * Reenvia o XML original de uma NF-e de entrada já importada para a pasta
 * de NF-e de entrada do Digifarma. Usado pelo botão "Reenviar XML ao
 * Digifarma" da tela de Entrada de Notas Fiscais. Nunca grava em
 * CAB_NOTAS / ITEM_NOTAS no Firebird — só copia o arquivo XML.
 * @param {string} invoiceId - id da nota em `invoices`
 */
async function reenviarXmlNfeEntradaAoDigifarma(invoiceId) {
  ensureNfeColumns();

  const invoice = db.prepare('SELECT id, invoice_number, access_key, xml_raw FROM invoices WHERE id = ?').get(invoiceId);
  if (!invoice) {
    throw new Error('Nota fiscal não encontrada.');
  }
  if (!invoice.access_key || !invoice.xml_raw) {
    return {
      success: false,
      invoice_id: invoiceId,
      invoice_number: invoice.invoice_number,
      status: 'skipped',
      reason: 'sem_xml_ou_chave',
      error: 'Esta nota não possui XML original ou chave de acesso para espelhar ao Digifarma.'
    };
  }

  const resultado = espelharXmlNfeEntrada({ accessKey: invoice.access_key, xmlContent: invoice.xml_raw });
  const espelhado = resultado.status === 'copied'
    || resultado.reason === 'already_exists'
    || resultado.reason === 'duplicate_nf_number';
  try {
    db.prepare(`UPDATE invoices SET digifarma_xml_mirrored = ?, digifarma_xml_mirror_error = ? WHERE id = ?`).run(
      espelhado ? 1 : 0,
      espelhado ? null : String(resultado.reason || resultado.status || 'erro_espelhamento').slice(0, 500),
      invoiceId
    );
  } catch (updErr) {
    console.warn('[NF-e Inbound] Aviso ao registrar status do reenvio do XML:', updErr.message);
  }

  return {
    success: espelhado,
    invoice_id: invoiceId,
    invoice_number: invoice.invoice_number,
    status: resultado.status,
    reason: resultado.reason || null,
    file_name: resultado.fileName || null,
    error: espelhado ? null : (resultado.reason || 'Falha ao espelhar o XML ao Digifarma.')
  };
}

/**
 * Resumo mensal do espelhamento de XMLs de NF-e de entrada de uma
 * competência (YYYY-MM) no Digifarma. Somente leitura: nunca copia
 * arquivos nem grava no Firebird. Usado pelo GET
 * /api/erp/invoices/xml-mirror-resumo da tela de Entrada de Notas Fiscais.
 * @param {string} [competencia] - Ex: '2026-12' (padrão: mês atual)
 */
function obterResumoXmlMirrorEntradaMes(competencia) {
  ensureNfeColumns();
  return resumoXmlMirrorEntradaMes(db, competencia || null);
}

/**
 * Sincroniza em lote os XMLs de NF-e de entrada de uma competência
 * (YYYY-MM) com a pasta de NF-e de entrada do Digifarma. Usado pelo POST
 * /api/erp/invoices/sincronizar-xml-digifarma da tela de Entrada de Notas
 * Fiscais. Nunca grava em CAB_NOTAS / ITEM_NOTAS no Firebird — só copia
 * os arquivos XML que ainda faltam.
 * @param {string} [competencia] - Ex: '2026-12' (padrão: mês atual)
 */
function sincronizarXmlsNfeEntradaMes(competencia) {
  ensureNfeColumns();
  if (competencia) validarCompetencia(competencia);
  return sincronizarXmlsNfeEntradaMesComDigifarma(db, competencia || null);
}

/**
 * Lista histórico de notas fiscais de entrada
 */
function listarNotasEntrada({ limit = 50, offset = 0, search = '' } = {}) {
  ensureNfeColumns();
  let where = "status != 'Cancelada'";
  const params = [];

  const clean = (search || '').trim();
  if (clean) {
    where += " AND (invoice_number LIKE ? OR supplier_name LIKE ? OR access_key LIKE ?)";
    const p = `%${clean}%`;
    params.push(p, p, p);
  }

  const sql = `
    SELECT 
      i.*,
      (SELECT COUNT(*) FROM invoice_items WHERE invoice_id = i.id) as total_items,
      (SELECT COALESCE(SUM(quantity), 0) FROM invoice_items WHERE invoice_id = i.id) as total_units
    FROM invoices i
    WHERE ${where}
    ORDER BY i.issue_date DESC, i.created_at DESC
    LIMIT ? OFFSET ?
  `;

  params.push(limit, offset);
  return db.prepare(sql).all(...params);
}

/**
 * Retorna os detalhes de uma nota fiscal de entrada e todos os seus itens
 */
function obterNotaDetalhada(invoiceId) {
  ensureNfeColumns();
  const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
  if (!invoice) return null;

  const items = db.prepare(`
    SELECT ii.*, p.stock_qty as current_stock, p.sale_price as current_sale_price
    FROM invoice_items ii
    LEFT JOIN products p ON ii.product_code = p.code
    WHERE ii.invoice_id = ?
    ORDER BY ii.product_name ASC
  `).all(invoiceId);

  return {
    ...invoice,
    items
  };
}

/**
 * Sincroniza e consolida as notas fiscais de compra/entrada lançadas no Digifarma
 * para a base de dados do BelaFarma (invoices e invoice_items)
 * @param {Object} options { competencia: 'YYYY-MM', dias: 35 }
 * @returns {Promise<Object>}
 */
async function sincronizarComprasDigifarma({ competencia, dias = 35 } = {}) {
  ensureNfeColumns();
  const { queryDigifarma } = require('../../services/digifarma.service');

  let where = "c.ENTRADA_SAIDA = 'E' AND (c.CANCELAMENTO = 'N' OR c.CANCELAMENTO IS NULL)";
  const params = [];

  if (competencia) {
    const [ano, mes] = competencia.split('-');
    const dtIni = `${ano}-${mes}-01 00:00:00`;
    const ultimoDia = new Date(parseInt(ano, 10), parseInt(mes, 10), 0).getDate();
    const dtFin = `${ano}-${mes}-${String(ultimoDia).padStart(2, '0')} 23:59:59`;
    where += " AND c.DATA_EMISSAO >= ? AND c.DATA_EMISSAO <= ?";
    params.push(dtIni, dtFin);
  } else {
    const dataLimite = new Date();
    dataLimite.setDate(dataLimite.getDate() - parseInt(dias, 10));
    const dtIni = dataLimite.toISOString().split('T')[0] + ' 00:00:00';
    where += " AND c.DATA_EMISSAO >= ?";
    params.push(dtIni);
  }

  const sqlCab = `
    SELECT 
      c.CAB_NOTA_ID,
      c.NOTA_FISCAL,
      c.DATA_EMISSAO,
      c.FORNECEDOR_ID,
      f.FORNECEDOR,
      COALESCE(c.VALOR_TOTAL, c.VALOR_TOTAL_DEC, 0) as TOTAL_NOTA
    FROM CAB_NOTAS c
    LEFT JOIN FORNECEDORES f ON c.FORNECEDOR_ID = f.FORNECEDOR_ID
    WHERE ${where}
    ORDER BY c.DATA_EMISSAO DESC
  `;

  console.log(`[Digifarma Inbound Sync] 🔍 Buscando notas de entrada no Firebird (${competencia || `${dias} dias`})...`);
  let notasCab = [];
  try {
    notasCab = await queryDigifarma(sqlCab, params, 15000);
  } catch (err) {
    console.warn('[Digifarma Inbound Sync] ⚠️ Falha ao consultar CAB_NOTAS no Digifarma:', err.message);
    return {
      success: false,
      error: `Não foi possível consultar as notas no Digifarma: ${err.message}`
    };
  }

  if (!notasCab || notasCab.length === 0) {
    return {
      success: true,
      total_encontradas: 0,
      total_importadas: 0,
      total_ja_existentes: 0,
      message: 'Nenhuma nota de compra encontrada no período no Digifarma.'
    };
  }

  let importadas = 0;
  let jaExistentes = 0;
  let totalItensImportados = 0;

  for (const cab of notasCab) {
    const numNf = String(cab.NOTA_FISCAL || '').trim();
    if (!numNf) continue;

    const fornNome = String(cab.FORNECEDOR || 'DISTRIBUIDORA DIVERSA').trim();
    const fornId = cab.FORNECEDOR_ID;

    // Localizar CNPJ/Dados do Fornecedor na tabela local suppliers se existir
    let cnpjForn = '00000000000100';
    let ieForn = 'ISENTO';
    let ufForn = 'MG';

    const supRow = db.prepare('SELECT cnpj, inscricao_estadual, uf FROM suppliers WHERE digifarma_id = ? OR razao_social = ? LIMIT 1').get(fornId, fornNome);
    if (supRow && supRow.cnpj) {
      cnpjForn = supRow.cnpj.replace(/\D/g, '');
      ieForn = supRow.inscricao_estadual || 'ISENTO';
      ufForn = supRow.uf || 'MG';
    }

    // Deduplicação por chave de acesso quando o Digifarma a devolver (o
    // SELECT de CAB_NOTAS hoje não expõe a chave; nesse caso o fallback
    // número+fornecedor abaixo continua valendo, e a importação via XML
    // bloqueia a mesma NF pelo número em confirmarImportacaoNfe).
    const chaveAcessoDigifarma = cab.CHAVE_ACESSO || cab.CHAVE || cab.ACCESS_KEY || null;
    if (chaveAcessoDigifarma) {
      const porChave = db.prepare('SELECT id FROM invoices WHERE access_key = ?').get(String(chaveAcessoDigifarma).trim());
      if (porChave) {
        jaExistentes++;
        continue;
      }
    }

    // Checar se a nota já foi lançada no SQLite
    const notaExistente = db.prepare(`
      SELECT id FROM invoices 
      WHERE invoice_number = ? AND (supplier_name = ? OR cnpj_supplier = ?)
    `).get(numNf, fornNome, cnpjForn);

    if (notaExistente) {
      jaExistentes++;
      continue;
    }

    // Consultar itens da nota no Firebird
    const sqlItens = `
      SELECT 
        i.ITEM_NOTA_ID,
        i.PRODUTO_ID,
        p.PRODUTO,
        p.APRESENTACAO,
        p.COD_BARRAS,
        p.NCM,
        i.ITEM_NOTAS_QUANT,
        i.ITEM_NOTAS_PRCOMPRA
      FROM ITEM_NOTAS i
      JOIN PRODUTOS p ON i.PRODUTO_ID = p.PRODUTO_ID
      WHERE i.CAB_NOTA_ID = ?
    `;

    let itensRows = [];
    try {
      itensRows = await queryDigifarma(sqlItens, [cab.CAB_NOTA_ID], 10000);
    } catch (itErr) {
      console.warn(`[Digifarma Inbound Sync] ⚠️ Falha ao carregar itens da nota #${numNf}:`, itErr.message);
      continue;
    }

    const dataEmissao = cab.DATA_EMISSAO ? new Date(cab.DATA_EMISSAO).toISOString().split('T')[0] : new Date().toISOString().split('T')[0];
    const invoiceId = `INV-DG-${cab.CAB_NOTA_ID}-${numNf}`;
    const totalNotaVal = parseFloat(cab.TOTAL_NOTA) || 0;

    const tx = db.transaction(() => {
      db.prepare(`
        INSERT INTO invoices (
          id, invoice_number, supplier_name, cnpj_supplier, supplier_ie, supplier_uf,
          issue_date, total_value, status, created_at, created_by, notes
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, 'Confirmada', datetime('now', 'localtime'), 'Digifarma',
          'Sincronizada do Digifarma via CAB_NOTAS/ITEM_NOTAS'
        )
      `).run(
        invoiceId,
        numNf,
        fornNome,
        cnpjForn,
        ieForn,
        ufForn,
        dataEmissao,
        totalNotaVal
      );

      const insertItemStmt = db.prepare(`
        INSERT INTO invoice_items (
          id, invoice_id, product_code, barcode, product_name,
          quantity, unit_cost, total_cost, quantity_sold, quantity_remaining,
          cfop_original, cfop_entrada, cst_csosn
        ) VALUES (
          ?, ?, ?, ?, ?,
          ?, ?, ?, 0, ?,
          ?, ?, ?
        )
      `);

      for (let i = 0; i < itensRows.length; i++) {
        const item = itensRows[i];
        const qtd = parseFloat(item.ITEM_NOTAS_QUANT) || 1;
        const prCompra = parseFloat(item.ITEM_NOTAS_PRCOMPRA) || 0;
        const totalItem = Math.round((qtd * prCompra) * 100) / 100;
        const ncmStr = String(item.NCM || '').replace(/\D/g, '');
        const isMedicamentoST = ncmStr.startsWith('3003') || ncmStr.startsWith('3004');
        const cfopEntrada = isMedicamentoST ? '1403' : '1102';
        const cstEntrada = isMedicamentoST ? '500' : '102';

        insertItemStmt.run(
          `${invoiceId}-${i + 1}`,
          invoiceId,
          String(item.PRODUTO_ID),
          item.COD_BARRAS || '',
          String(item.PRODUTO || 'PRODUTO').trim(),
          qtd,
          prCompra,
          totalItem,
          qtd,
          isMedicamentoST ? '5405' : '5102',
          cfopEntrada,
          cstEntrada
        );

        totalItensImportados++;
      }
    });

    tx();
    importadas++;
  }

  console.log(`[Digifarma Inbound Sync] ✅ Sincronização concluída: ${importadas} novas notas importadas, ${jaExistentes} já existentes.`);
  return {
    success: true,
    total_encontradas: notasCab.length,
    total_importadas: importadas,
    total_ja_existentes: jaExistentes,
    total_itens_importados: totalItensImportados
  };
}

module.exports = {
  processarPreviewNfe,
  confirmarImportacaoNfe,
  reenviarXmlNfeEntradaAoDigifarma,
  obterResumoXmlMirrorEntradaMes,
  sincronizarXmlsNfeEntradaMes,
  listarNotasEntrada,
  obterNotaDetalhada,
  converterCfopEntrada,
  calcularNovoPrecoVendaPreservandoMargem,
  sincronizarComprasDigifarma
};
