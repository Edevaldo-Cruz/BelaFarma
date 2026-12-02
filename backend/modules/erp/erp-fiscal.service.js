/**
 * Belinha ERP - Fiscal Service (Emissão de Cupom Fiscal NFC-e Modelo 65)
 * Gerencia configurações fiscais, geração de chaves canônicas de 44 dígitos com DV módulo 11,
 * QR Code SEFAZ com hash SHA-1 do CSC, estruturação de XML NFC-e v4.00,
 * tributos farmacêuticos (CFOP 5405/5102, IBPT) e dados do DANFE térmico.
 */

const crypto = require('crypto');
const QRCode = require('qrcode');
const { db, initErpDatabase } = require('./erp-database');
const { extrairDadosCertificadoA1, assinarXmlNfe } = require('./erp-sefaz-signer');
const { consultarStatusServicoSefaz, transmitirNfceSefaz, transmitirCancelamentoSefaz } = require('./erp-sefaz-client');
const { queryDigifarma } = require('../../services/digifarma.service');
const { espelharXmlNoDigifarma } = require('../../services/digifarma-xml-mirror.service');

// Tabela de códigos IBGE por UF
const CODIGOS_UF = {
  'RO': '11', 'AC': '12', 'AM': '13', 'RR': '14', 'PA': '15', 'AP': '16', 'TO': '17',
  'MA': '21', 'PI': '22', 'CE': '23', 'RN': '24', 'PB': '25', 'PE': '26', 'AL': '27',
  'SE': '28', 'BA': '29', 'MG': '31', 'ES': '32', 'RJ': '33', 'SP': '35', 'PR': '41',
  'SC': '42', 'RS': '43', 'MS': '50', 'MT': '51', 'GO': '52', 'DF': '53'
};

// URL padrão oficial de consulta de QR Code da SEFAZ por UF (Portal SPED MG)
const QRCODE_URLS_SEFAZ = {
  'MG': {
    homologacao: 'https://portalsped.fazenda.mg.gov.br/portalnfce/sistema/qrcode.xhtml',
    producao: 'https://portalsped.fazenda.mg.gov.br/portalnfce/sistema/qrcode.xhtml'
  },
  'DEFAULT': {
    homologacao: 'https://portalsped.fazenda.mg.gov.br/portalnfce/sistema/qrcode.xhtml',
    producao: 'https://portalsped.fazenda.mg.gov.br/portalnfce/sistema/qrcode.xhtml'
  }
};

/**
 * Obtém os parâmetros fiscais da empresa
 */
function obterConfiguracoesFiscais() {
  initErpDatabase();
  const row = db.prepare('SELECT * FROM fiscal_settings WHERE id = ?').get('primary');
  if (!row) return null;

  return {
    ...row,
    has_certificate: Boolean(row.certificate_pfx_base64),
    certificate_pfx_base64: undefined, // Oculta o arquivo bruto
    certificate_password: row.certificate_password ? '******' : ''
  };
}

/**
 * Salva ou atualiza parâmetros fiscais da empresa
 */
function salvarConfiguracoesFiscais(dados) {
  initErpDatabase();
  const {
    cnpj,
    razao_social,
    nome_fantasia,
    inscricao_estadual,
    logradouro,
    numero,
    bairro,
    municipio,
    cod_municipio_ibge,
    uf,
    cep,
    regime_tributario,
    ambiente,
    nfe_series,
    next_nfe_number,
    csc,
    id_csc,
    certificate_pfx_base64,
    certificate_password
  } = dados;

  const current = db.prepare('SELECT * FROM fiscal_settings WHERE id = ?').get('primary') || {};

  const cleanCnpj = (cnpj || current.cnpj || '47378578000140').replace(/\D/g, '');
  const cleanUf = (uf || current.uf || 'MG').toUpperCase();
  const cleanAmbiente = (ambiente || current.ambiente || 'homologacao').toLowerCase();

  const finalPfx = certificate_pfx_base64 !== undefined ? certificate_pfx_base64 : current.certificate_pfx_base64;
  const finalPassword = certificate_password !== undefined && certificate_password !== '******' 
    ? certificate_password 
    : current.certificate_password;

  db.prepare(`
    UPDATE fiscal_settings
    SET cnpj = ?,
        razao_social = ?,
        nome_fantasia = ?,
        inscricao_estadual = ?,
        logradouro = ?,
        numero = ?,
        bairro = ?,
        municipio = ?,
        cod_municipio_ibge = ?,
        uf = ?,
        cep = ?,
        regime_tributario = ?,
        ambiente = ?,
        nfe_series = ?,
        next_nfe_number = ?,
        csc = ?,
        id_csc = ?,
        certificate_pfx_base64 = ?,
        certificate_password = ?,
        updated_at = datetime('now', 'localtime')
    WHERE id = 'primary'
  `).run(
    cleanCnpj,
    razao_social || current.razao_social,
    nome_fantasia || current.nome_fantasia,
    inscricao_estadual || current.inscricao_estadual,
    logradouro || current.logradouro,
    numero || current.numero,
    bairro || current.bairro,
    municipio || current.municipio,
    cod_municipio_ibge || current.cod_municipio_ibge,
    cleanUf,
    cep || current.cep,
    parseInt(regime_tributario) || 1,
    cleanAmbiente,
    parseInt(nfe_series) || 1,
    parseInt(next_nfe_number) || 1,
    csc || current.csc,
    id_csc || current.id_csc,
    finalPfx || null,
    finalPassword || null
  );

  return obterConfiguracoesFiscais();
}

/**
 * Calcula o Dígito Verificador Módulo 11 oficial da SEFAZ para chaves de 43 dígitos
 * @param {string} chave43 43 primeiros dígitos da chave de acesso
 * @returns {number} Dígito verificador de 0 a 9
 */
function calcularDvModulo11(chave43) {
  if (!chave43 || chave43.length !== 43) {
    throw new Error('Chave de acesso incompleta para cálculo de DV (esperado 43 dígitos).');
  }

  const multiplicadores = [2, 3, 4, 5, 6, 7, 8, 9];
  let soma = 0;
  let multIndex = 0;

  for (let i = chave43.length - 1; i >= 0; i--) {
    const digito = parseInt(chave43.charAt(i), 10);
    soma += digito * multiplicadores[multIndex];
    multIndex = (multIndex + 1) % multiplicadores.length;
  }

  const resto = soma % 11;
  const dv = 11 - resto;
  return (dv === 10 || dv === 11) ? 0 : dv;
}

/**
 * Gera a Chave de Acesso Canônica de 44 dígitos da NFC-e
 */
function gerarChaveAcessoNfce({
  uf = 'MG',
  dataEmissao = new Date(),
  cnpj = '47378578000140',
  mod = '65',
  serie = 1,
  nNF = 1,
  tpEmis = '1',
  cNF = null
}) {
  const cUF = CODIGOS_UF[uf.toUpperCase()] || '31'; // 31 = MG
  const d = new Date(dataEmissao);
  const aamm = `${String(d.getFullYear()).slice(-2)}${String(d.getMonth() + 1).padStart(2, '0')}`;
  const cleanCnpj = cnpj.replace(/\D/g, '').padStart(14, '0');
  const modFormat = String(mod).padStart(2, '0');
  const serieFormat = String(serie).padStart(3, '0');
  const nNFFormat = String(nNF).padStart(9, '0');
  const tpEmisFormat = String(tpEmis).padStart(1, '0');

  // Código Numérico Aleatório de 8 dígitos (cNF)
  const codigoNumerico = cNF 
    ? String(cNF).padStart(8, '0') 
    : String(Math.floor(10000000 + Math.random() * 90000000));

  const chave43 = `${cUF}${aamm}${cleanCnpj}${modFormat}${serieFormat}${nNFFormat}${tpEmisFormat}${codigoNumerico}`;
  const dv = calcularDvModulo11(chave43);

  return `${chave43}${dv}`;
}

/**
 * Formata data/hora no padrão estrito da SEFAZ (AAAA-MM-DDThh:mm:ss-03:00)
 */
function formatarDataHoraSefaz(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const d = new Date(date);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}-03:00`;
}

/**
 * Gera a URL do QR Code da NFC-e conforme Manual de Padrões Técnicos do DANFE NFC-e
 * Suporta emissão Online Normal (tpEmis=1) e Contingência Offline (tpEmis=9)
 */
function gerarQrCodeUrl({
  chaveAcesso,
  versao = '2',
  tpAmb = '1', // 1=Produção, 2=Homologação
  cDest = '', // CPF ou CNPJ do consumidor se houver
  dhEmi = new Date().toISOString(),
  vNF = 0,
  vICMS = 0,
  digVal = '',
  idCsc = '1',
  csc = '',
  uf = 'MG',
  tpEmis = '1'
}) {
  const urlBase = (QRCODE_URLS_SEFAZ[uf.toUpperCase()] || QRCODE_URLS_SEFAZ['DEFAULT'])[
    tpAmb === '1' ? 'producao' : 'homologacao'
  ];

  // Padrão NFC-e v2.0 (NT 2018.005 / SEFAZ MG):
  // IdCSC deve ser número sem zeros à esquerda (ex: 1 e não 000001)
  const idCscLimpo = String(idCsc || '1').replace(/^0+/, '') || '1';
  const cleanCsc = String(csc || '').trim().toLowerCase();

  if (String(tpEmis) === '9') {
    // Padrão NFC-e v2.0 Contingência Offline:
    // p = chNFe|2|tpAmb|dia|vNF|digValHex|idCSC|cHashQRCode
    const d = new Date(dhEmi);
    const dia = String(d.getDate()).padStart(2, '0');
    const vNFFormatted = Number(vNF).toFixed(2);
    const digValHex = digVal ? Buffer.from(digVal, 'utf-8').toString('hex').toUpperCase() : '';
    const paramsParaHash = `${chaveAcesso}|${versao}|${tpAmb}|${dia}|${vNFFormatted}|${digValHex}|${idCscLimpo}`;
    if (cleanCsc) {
      const hashSha1 = crypto.createHash('sha1').update(`${paramsParaHash}${cleanCsc}`).digest('hex').toUpperCase();
      return `${urlBase}?p=${paramsParaHash}|${hashSha1}`;
    }
    return `${urlBase}?p=${paramsParaHash}`;
  }

  // Emissão Normal Online v2: p = chNFe|2|tpAmb|idCSC|cHashQRCode
  const paramsParaHash = `${chaveAcesso}|${versao}|${tpAmb}|${idCscLimpo}`;
  if (cleanCsc) {
    const hashSha1 = crypto.createHash('sha1').update(`${paramsParaHash}${cleanCsc}`).digest('hex').toUpperCase();
    return `${urlBase}?p=${paramsParaHash}|${hashSha1}`;
  }

  return `${urlBase}?p=${paramsParaHash}`;
}

/**
 * Construtor do XML oficial da NFC-e Modelo 65 v4.00
 */
function construirXmlNfce({
  chaveAcesso,
  serie,
  nNF,
  dhEmi,
  tpEmis,
  tpAmb,
  config,
  destTag = '',
  itensFiscais = [],
  totalFiscalItens = 0,
  descontoFiscal = 0,
  totalFiscalFinal = 0,
  totalTributosAprox = 0,
  payments = [],
  saleId = '',
  contingencyReason = '',
  qrCodeUrl = ''
}) {
  const cleanJust = (contingencyReason || 'ESTABELECIMENTO SEM COMUNICACAO COM SEFAZ NO MOMENTO').slice(0, 256);
  const justificada = cleanJust.length >= 15 ? cleanJust : 'ESTABELECIMENTO SEM COMUNICACAO COM SEFAZ NO MOMENTO';

  // Montagem do grupo de pagamentos (<pag>)
  // Regra SEFAZ Rejeição 391: Para tPag = 03 (Crédito) ou 04 (Débito),
  // é obrigatório incluir o grupo <card> com <tpIntegra> (1=Integrado, 2=Não Integrado/POS) e <tBand>.
  let pagamentosXml = '';
  if (payments && payments.length > 0) {
    let somaPag = 0;
    pagamentosXml = payments.map((p, idx) => {
      const tPag = mapearTipoPagamentoNfce(p.payment_method);
      let vPag = parseFloat(p.amount) || 0;
      if (payments.length === 1) {
        vPag = totalFiscalFinal;
      } else if (idx === payments.length - 1) {
        const restante = Math.max(0, Math.round((totalFiscalFinal - somaPag) * 100) / 100);
        if (restante > 0) vPag = restante;
      }
      somaPag += vPag;

      let cardXml = '';
      if (tPag === '03' || tPag === '04') {
        const tBand = mapearBandeiraCartaoNfce(p.card_brand);
        cardXml = `<card><tpIntegra>2</tpIntegra><tBand>${tBand}</tBand></card>`;
      }

      return `<detPag><indPag>0</indPag><tPag>${tPag}</tPag><vPag>${vPag.toFixed(2)}</vPag>${cardXml}</detPag>`;
    }).join('');
  } else {
    pagamentosXml = `<detPag><indPag>0</indPag><tPag>01</tPag><vPag>${totalFiscalFinal.toFixed(2)}</vPag></detPag>`;
  }

  return `<NFe xmlns="http://www.portalfiscal.inf.br/nfe"><infNFe Id="NFe${chaveAcesso}" versao="4.00"><ide><cUF>${CODIGOS_UF[config.uf] || '31'}</cUF><cNF>${chaveAcesso.slice(35, 43)}</cNF><natOp>VENDA</natOp><mod>65</mod><serie>${serie}</serie><nNF>${nNF}</nNF><dhEmi>${dhEmi}</dhEmi><tpNF>1</tpNF><idDest>1</idDest><cMunFG>${config.cod_municipio_ibge}</cMunFG><tpImp>4</tpImp><tpEmis>${tpEmis}</tpEmis><cDV>${chaveAcesso.slice(-1)}</cDV><tpAmb>${tpAmb}</tpAmb><finNFe>1</finNFe><indFinal>1</indFinal><indPres>1</indPres><indIntermed>0</indIntermed><procEmi>0</procEmi><verProc>Belinha_1.0</verProc>${tpEmis === '9' ? `<dhCont>${dhEmi}</dhCont><xJust>${justificada}</xJust>` : ''}</ide><emit><CNPJ>${config.cnpj}</CNPJ><xNome>${config.razao_social}</xNome><xFant>${config.nome_fantasia}</xFant><enderEmit><xLgr>${config.logradouro}</xLgr><nro>${config.numero}</nro><xBairro>${config.bairro}</xBairro><cMun>${config.cod_municipio_ibge}</cMun><xMun>${config.municipio}</xMun><UF>${config.uf}</UF><CEP>${config.cep}</CEP><cPais>1058</cPais><xPais>BRASIL</xPais><fone>3232165691</fone></enderEmit><IE>${config.inscricao_estadual}</IE><CRT>${config.regime_tributario}</CRT></emit>${destTag}${itensFiscais.map(it => `
<det nItem="${it.nItem}">
  <prod>
    <cProd>${String(it.code).replace(/\.0$/, '')}</cProd>
    <cEAN>${it.barcode}</cEAN>
    <xProd>${it.name.slice(0, 120)}</xProd>
    <NCM>${it.ncm}</NCM>
    <CFOP>${it.cfop}</CFOP>
    <uCom>${it.uCom}</uCom>
    <qCom>${Number(it.qCom).toFixed(4)}</qCom>
    <vUnCom>${Number(it.vUnCom).toFixed(10)}</vUnCom>
    <vProd>${Number(it.vProd).toFixed(2)}</vProd>
    <cEANTrib>${it.barcode}</cEANTrib>
    <uTrib>${it.uCom}</uTrib>
    <qTrib>${Number(it.qCom).toFixed(4)}</qTrib>
    <vUnTrib>${Number(it.vUnCom).toFixed(10)}</vUnTrib>
    <indTot>1</indTot>
  </prod>
  <imposto>
    <vTotTrib>${Number(it.tributo_aprox).toFixed(2)}</vTotTrib>
    <ICMS>
      ${it.cfop === '5405'
        ? `<ICMSSN500><orig>0</orig><CSOSN>500</CSOSN></ICMSSN500>`
        : `<ICMSSN102><orig>0</orig><CSOSN>102</CSOSN></ICMSSN102>`
      }
    </ICMS>
    <PIS><PISNT><CST>07</CST></PISNT></PIS>
    <COFINS><COFINSNT><CST>07</CST></COFINSNT></COFINS>
  </imposto>
</det>`).join('')}<total><ICMSTot><vBC>0.00</vBC><vICMS>0.00</vICMS><vICMSDeson>0.00</vICMSDeson><vFCP>0.00</vFCP><vBCST>0.00</vBCST><vST>0.00</vST><vFCPST>0.00</vFCPST><vFCPSTRet>0.00</vFCPSTRet><vProd>${totalFiscalItens.toFixed(2)}</vProd><vFrete>0.00</vFrete><vSeg>0.00</vSeg><vDesc>${descontoFiscal.toFixed(2)}</vDesc><vII>0.00</vII><vIPI>0.00</vIPI><vIPIDevol>0.00</vIPIDevol><vPIS>0.00</vPIS><vCOFINS>0.00</vCOFINS><vOutro>0.00</vOutro><vNF>${totalFiscalFinal.toFixed(2)}</vNF><vTotTrib>${totalTributosAprox.toFixed(2)}</vTotTrib></ICMSTot></total><transp><modFrete>9</modFrete></transp><pag>${pagamentosXml}</pag><infAdic><infCpl>Trib aprox R$ ${totalTributosAprox.toFixed(2)} Fonte: IBPT. Venda PDV Belinha #${saleId}.</infCpl></infAdic></infNFe>${qrCodeUrl ? `<infNFeSupl><qrCode>${qrCodeUrl}</qrCode><urlChave>https://portalsped.fazenda.mg.gov.br/portalnfce</urlChave></infNFeSupl>` : ''}</NFe>`;
}

/**
 * Emite o Cupom Fiscal (NFC-e Modelo 65) para uma venda do PDV
 * @param {string} saleId ID da venda
 * @param {Object} options Opções de emissão (ex.: customer_cpf, contingency)
 */
async function emitirCupomFiscal(saleId, options = {}) {
  initErpDatabase();

  const { customer_cpf = null, customer_name = null, contingency = false, contingency_reason = '', force_retransmit = false } = options;

  // 1. Busca a venda e seus itens
  const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(saleId);
  if (!sale) {
    throw new Error(`Venda ${saleId} não encontrada no banco de dados.`);
  }

  if (sale.status === 'CANCELADA') {
    throw new Error('Não é possível emitir cupom fiscal para uma venda cancelada.');
  }

  if (sale.fiscal_status === 'EMITIDO' && !force_retransmit) {
    return obterDanfeNfce(saleId);
  }

  const items = db.prepare('SELECT * FROM sale_items WHERE sale_id = ?').all(saleId);
  if (!items || items.length === 0) {
    throw new Error('A venda não possui itens para compor o cupom fiscal.');
  }

  const payments = db.prepare('SELECT * FROM sale_payments WHERE sale_id = ?').all(saleId);

  // 2. Carrega configurações fiscais da empresa
  const config = db.prepare('SELECT * FROM fiscal_settings WHERE id = ?').get('primary');
  if (!config) {
    throw new Error('Configurações fiscais da farmácia não cadastradas.');
  }

  const tpAmb = config.ambiente === 'producao' ? '1' : '2';
  let serie = 1;
  let nNF = config.next_nfe_number || 1;

  // Consulta dinâmica no Digifarma: obtém o último número registrado (SERIE_NF e NFCE) e soma + 1
  try {
    const digiRows = await queryDigifarma(`
      SELECT 
        COALESCE((SELECT FIRST 1 SERIE_ID FROM SERIE_NF WHERE TIPO_NF = 'NFCE'), 1) AS SERIE_OFICIAL,
        COALESCE((SELECT MAX(NF_ID) FROM SERIE_NF WHERE TIPO_NF = 'NFCE'), 0) AS MAX_SERIE_NF,
        COALESCE((SELECT MAX(NF_ID) FROM NFCE WHERE SERIE_ID = 1), 0) AS MAX_NFCE
      FROM RDB$DATABASE
    `, [], 4000);

    if (digiRows && digiRows.length > 0) {
      const row = digiRows[0];
      serie = parseInt(row.SERIE_OFICIAL, 10) || 1;
      const maxSerieNf = parseInt(row.MAX_SERIE_NF, 10) || 0;
      const maxNfce = parseInt(row.MAX_NFCE, 10) || 0;
      const ultimoRegistrado = Math.max(maxSerieNf, maxNfce);

      if (ultimoRegistrado > 0) {
        nNF = ultimoRegistrado + 1;
        console.log(`[ERP Fiscal] 🔄 Sincronizando numeração com Digifarma (Série ${serie}): Último registrado = #${ultimoRegistrado} -> Novo = #${nNF}`);

        // Reserva imediatamente na tabela SERIE_NF do Digifarma para manter o caixa físico sincronizado
        await queryDigifarma(`
          UPDATE SERIE_NF 
          SET NF_ID = ?, DATA_ULT_VENDA = CURRENT_TIMESTAMP 
          WHERE TIPO_NF = 'NFCE' AND SERIE_ID = ?
        `, [nNF, serie], 3000);
      }
    }
  } catch (digiErr) {
    console.warn(`[ERP Fiscal] ℹ️ Servidor Digifarma não respondeu ao consultar último número NFC-e (usando contador local #${nNF}):`, digiErr.message);
  }

  let tpEmis = contingency ? '9' : '1'; // 1=Normal, 9=Contingência Offline
  const now = new Date();
  const dhEmi = formatarDataHoraSefaz(now);

  // 3. Identifica itens com cadastro fiscal válido (exclui itens não cadastrados e avulsos)
  const itensFiscaisValidos = items.filter(it => 
    !it.is_unregistered && 
    !String(it.product_code).startsWith('AVULSO') && 
    !String(it.barcode || '').startsWith('*')
  );

  // Se a venda tiver ZERO itens fiscais válidos (apenas produtos avulsos / sem cadastro)
  if (itensFiscaisValidos.length === 0) {
    db.prepare(`
      UPDATE sales 
      SET fiscal_status = 'NAO_FISCAL',
          contingency_reason = 'Venda gerencial sem itens fiscais cadastrados'
      WHERE id = ?
    `).run(saleId);

    return {
      success: true,
      non_fiscal: true,
      message: 'Venda registrada como Cupom Não Fiscal (itens sem cadastro fiscal).'
    };
  }

  // Mapeia itens fiscais e calcula somatórios para a SEFAZ
  let totalTributosAprox = 0;
  let totalFiscalItens = 0;
  const itensFiscais = itensFiscaisValidos.map((it, idx) => {
    const itemSubtotal = Number(it.total_price);
    totalFiscalItens += itemSubtotal;

    // Alíquota média de tributos aprox. (Lei 12.741/2012 IBPT): ~31.4%
    const tributoItem = Math.round((itemSubtotal * 0.314) * 100) / 100;
    totalTributosAprox += tributoItem;

    // CFOP de Farmácia: 5405 para itens de ST / monofásicos; 5102 para tributados
    const cfop = (it.tributacao_monofasica === 'S' || it.aliquota_st > 0) ? '5405' : '5102';
    const ncm = it.ncm || '30049099'; // Medicamentos padrão se não informado

    // Validação estrita de GTIN conforme regra da Nota Técnica 2021.003 da SEFAZ
    // Produtos provisórios, importados ou sem código de barras válido recebem o literal oficial 'SEM GTIN'
    const isProvisorioOuSemGtin = it.sem_gtin || it.is_provisional || String(it.product_code || '').startsWith('EXP');
    const isGtinValido = !isProvisorioOuSemGtin && it.barcode && /^\d{8}$|^\d{12,14}$/.test(String(it.barcode).trim());
    const gtin = isGtinValido ? String(it.barcode).trim() : 'SEM GTIN';

    // Em ambiente de Homologação, a SEFAZ exige que a descrição do 1º item seja essa frase literal
    const itemName = (tpAmb === '2' && idx === 0) 
      ? 'NOTA FISCAL EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL' 
      : it.product_name;

    return {
      nItem: idx + 1,
      code: it.product_code,
      barcode: gtin,
      name: itemName,
      cfop,
      ncm,
      uCom: 'UN',
      qCom: it.quantity,
      vUnCom: it.unit_price,
      vProd: itemSubtotal,
      tributo_aprox: tributoItem
    };
  });

  totalFiscalItens = Math.round(totalFiscalItens * 100) / 100;
  const proporcaoFiscal = sale.total_items_value > 0 ? (totalFiscalItens / sale.total_items_value) : 1;
  const descontoFiscal = Math.min(totalFiscalItens, Math.round((sale.discount_value * proporcaoFiscal) * 100) / 100);
  const totalFiscalFinal = Math.max(0, Math.round((totalFiscalItens - descontoFiscal) * 100) / 100);

  // Documento e dados do consumidor
  const rawDoc = String(customer_cpf || sale.customer_cpf || '').replace(/\D/g, '');
  const docTag = rawDoc.length === 14 ? `<CNPJ>${rawDoc}</CNPJ>` : rawDoc.length === 11 ? `<CPF>${rawDoc}</CPF>` : '';
  const nomeConsumidor = String(customer_name || sale.customer_name || '').trim();
  const destTag = (docTag || nomeConsumidor) 
    ? `<dest>${docTag}${nomeConsumidor ? `<xNome>${nomeConsumidor.slice(0, 60)}</xNome>` : ''}<indIEDest>9</indIEDest></dest>` 
    : '';

  let chaveAcesso = '';
  let qrCodeUrl = '';
  let finalStatus = contingency ? 'CONTINGENCIA' : 'EMITIDO';
  let finalProtocolNumber = null;
  let finalContingencyReason = contingency ? (contingency_reason || 'Contingência solicitada pelo operador') : null;
  let xmlParaSalvar = null;

  const temCertificado = Boolean(config.certificate_pfx_base64);

  if (temCertificado) {
    const certData = extrairDadosCertificadoA1(config.certificate_pfx_base64, config.certificate_password);

    if (contingency) {
      // -------------------------------------------------------------
      // EMISSÃO DIRETA EM CONTINGÊNCIA OFFLINE (tpEmis = 9)
      // -------------------------------------------------------------
      tpEmis = '9';
      chaveAcesso = gerarChaveAcessoNfce({
        uf: config.uf || 'MG',
        dataEmissao: now,
        cnpj: config.cnpj,
        mod: '65',
        serie,
        nNF,
        tpEmis: '9'
      });

      const xmlCru = construirXmlNfce({
        chaveAcesso,
        serie,
        nNF,
        dhEmi,
        tpEmis: '9',
        tpAmb,
        config,
        destTag,
        itensFiscais,
        totalFiscalItens,
        descontoFiscal,
        totalFiscalFinal,
        totalTributosAprox,
        payments,
        saleId,
        contingencyReason: finalContingencyReason || 'ESTABELECIMENTO SEM COMUNICACAO COM SEFAZ NO MOMENTO'
      });

      const xmlAssinado = assinarXmlNfe(xmlCru, chaveAcesso, certData.privateKeyPem, certData.certificateClean);
      const matchDig = xmlAssinado.match(/<DigestValue>(.*?)<\/DigestValue>/);
      const digestVal = matchDig ? matchDig[1] : '';

      qrCodeUrl = gerarQrCodeUrl({
        chaveAcesso,
        versao: '2',
        tpAmb,
        cDest: rawDoc,
        dhEmi,
        vNF: totalFiscalFinal,
        digVal: digestVal,
        idCsc: config.id_csc || '1',
        csc: config.csc || '',
        uf: config.uf || 'MG',
        tpEmis: '9'
      });

      const urlChave = config.ambiente === 'producao' 
        ? 'https://portalsped.fazenda.mg.gov.br/portalnfce' 
        : 'https://hportalsped.fazenda.mg.gov.br/portalnfce';

      xmlParaSalvar = xmlAssinado.replace(
        '<Signature',
        `<infNFeSupl><qrCode><![CDATA[${qrCodeUrl}]]></qrCode><urlChave>${urlChave}</urlChave></infNFeSupl><Signature`
      );

      finalStatus = 'CONTINGENCIA';
      finalProtocolNumber = null;
      console.log(`[Belinha Fiscal] ⚡ NFC-e #${nNF} gerada em Contingência Offline (tpEmis=9). Chave: ${chaveAcesso}`);
    } else {
      // -------------------------------------------------------------
      // TENTATIVA DE EMISSÃO NORMAL ONLINE (tpEmis = 1)
      // -------------------------------------------------------------
      tpEmis = '1';
      chaveAcesso = gerarChaveAcessoNfce({
        uf: config.uf || 'MG',
        dataEmissao: now,
        cnpj: config.cnpj,
        mod: '65',
        serie,
        nNF,
        tpEmis: '1'
      });

      qrCodeUrl = gerarQrCodeUrl({
        chaveAcesso,
        versao: '2',
        tpAmb,
        cDest: rawDoc,
        dhEmi,
        vNF: totalFiscalFinal,
        idCsc: config.id_csc || '1',
        csc: config.csc || '',
        uf: config.uf || 'MG',
        tpEmis: '1'
      });

      const xmlCru = construirXmlNfce({
        chaveAcesso,
        serie,
        nNF,
        dhEmi,
        tpEmis: '1',
        tpAmb,
        config,
        destTag,
        itensFiscais,
        totalFiscalItens,
        descontoFiscal,
        totalFiscalFinal,
        totalTributosAprox,
        payments,
        saleId,
        qrCodeUrl
      });

      const xmlAssinado = assinarXmlNfe(xmlCru, chaveAcesso, certData.privateKeyPem, certData.certificateClean);
      xmlParaSalvar = xmlAssinado;

      try {
        const retornoSefaz = await transmitirNfceSefaz(
          xmlAssinado,
          certData.pfxBuffer,
          config.certificate_password,
          config.ambiente || 'homologacao'
        );

        if (retornoSefaz.success) {
          finalStatus = 'EMITIDO';
          finalProtocolNumber = retornoSefaz.nProt;
          xmlParaSalvar = retornoSefaz.xmlDistribuicao || xmlAssinado;
          console.log(`[Belinha Fiscal] ✅ NFC-e #${nNF} autorizada pela SEFAZ-MG! Protocolo: ${finalProtocolNumber}`);
        } else {
          throw new Error(`Rejeição SEFAZ [${retornoSefaz.cStat}]: ${retornoSefaz.xMotivo}`);
        }
      } catch (commsErr) {
        // Se for erro de validação/rejeição específica da SEFAZ (ex.: Rejeição cadastral)
        if (commsErr.message && commsErr.message.startsWith('Rejeição SEFAZ')) {
          throw commsErr;
        }

        // Se for timeout, conexão recusada, queda de rede ou instabilidade SEFAZ:
        // FALLBACK AUTOMÁTICO PARA CONTINGÊNCIA OFFLINE (tpEmis = 9)
        console.warn(`[Belinha Fiscal] ⚠️ SEFAZ Indisponível (${commsErr.message}). Fallback imediato para Contingência Offline (tpEmis=9)...`);

        tpEmis = '9';
        finalContingencyReason = `Falha de conexão com SEFAZ: ${commsErr.message}`;
        chaveAcesso = gerarChaveAcessoNfce({
          uf: config.uf || 'MG',
          dataEmissao: now,
          cnpj: config.cnpj,
          mod: '65',
          serie,
          nNF,
          tpEmis: '9'
        });

        const xmlCruCont = construirXmlNfce({
          chaveAcesso,
          serie,
          nNF,
          dhEmi,
          tpEmis: '9',
          tpAmb,
          config,
          destTag,
          itensFiscais,
          totalFiscalItens,
          descontoFiscal,
          totalFiscalFinal,
          totalTributosAprox,
          payments,
          saleId,
          contingencyReason: finalContingencyReason
        });

        const xmlAssinadoCont = assinarXmlNfe(xmlCruCont, chaveAcesso, certData.privateKeyPem, certData.certificateClean);
        const matchDigCont = xmlAssinadoCont.match(/<DigestValue>(.*?)<\/DigestValue>/);
        const digestValCont = matchDigCont ? matchDigCont[1] : '';

        qrCodeUrl = gerarQrCodeUrl({
          chaveAcesso,
          versao: '2',
          tpAmb,
          cDest: rawDoc,
          dhEmi,
          vNF: totalFiscalFinal,
          digVal: digestValCont,
          idCsc: config.id_csc || '1',
          csc: config.csc || '',
          uf: config.uf || 'MG',
          tpEmis: '9'
        });

        const urlChave = config.ambiente === 'producao' 
          ? 'https://portalsped.fazenda.mg.gov.br/portalnfce' 
          : 'https://hportalsped.fazenda.mg.gov.br/portalnfce';

        xmlParaSalvar = xmlAssinadoCont.replace(
          '<Signature',
          `<infNFeSupl><qrCode><![CDATA[${qrCodeUrl}]]></qrCode><urlChave>${urlChave}</urlChave></infNFeSupl><Signature`
        );

        finalStatus = 'CONTINGENCIA';
        finalProtocolNumber = null;
      }
    }
  } else {
    // Modo Simulado (sem certificado A1 cadastrado)
    chaveAcesso = gerarChaveAcessoNfce({
      uf: config.uf || 'MG',
      dataEmissao: now,
      cnpj: config.cnpj || '47378578000140',
      mod: '65',
      serie,
      nNF,
      tpEmis: '1'
    });
    qrCodeUrl = gerarQrCodeUrl({
      chaveAcesso,
      versao: '2',
      tpAmb,
      cDest: rawDoc,
      dhEmi,
      vNF: totalFiscalFinal,
      idCsc: config.id_csc || '1',
      csc: config.csc || '',
      uf: config.uf || 'MG',
      tpEmis: '1'
    });
    finalProtocolNumber = `${tpAmb === '1' ? '131' : '231'}${now.getFullYear()}${String(Date.now()).slice(-9)}`;
    xmlParaSalvar = `<?xml version="1.0" encoding="UTF-8"?><NFe xmlns="http://www.portalfiscal.inf.br/nfe"><infNFe Id="NFe${chaveAcesso}" versao="4.00"><ide><cUF>${CODIGOS_UF[config.uf] || '31'}</cUF><nNF>${nNF}</nNF><serie>${serie}</serie></ide></infNFe><protNFe versao="4.00"><infProt><chNFe>${chaveAcesso}</chNFe><nProt>${finalProtocolNumber}</nProt><cStat>100</cStat><xMotivo>Autorizado o uso da NF-e (Modo Simulado)</xMotivo></infProt></protNFe></NFe>`;
  }

  // Gera o QR Code visual em base64 para impressão térmica instantânea
  const qrCodeBase64 = await QRCode.toDataURL(qrCodeUrl, {
    width: 180,
    margin: 1,
    color: { dark: '#000000', light: '#ffffff' }
  });

  // 8. Atualização Atômica no Banco de Dados
  const transaction = db.transaction(() => {
    // Incrementa próximo número fiscal local mantendo paridade com o nNF e série emitidos
    db.prepare('UPDATE fiscal_settings SET nfe_series = ?, next_nfe_number = MAX(next_nfe_number + 1, ? + 1) WHERE id = ?').run(serie, nNF, 'primary');

    // Atualiza a venda com os dados fiscais autorizados
    db.prepare(`
      UPDATE sales
      SET fiscal_status = ?,
          nfe_number = ?,
          nfe_series = ?,
          access_key = ?,
          protocol_number = ?,
          qr_code_url = ?,
          customer_cpf = ?,
          customer_name = COALESCE(?, customer_name),
          issued_at = datetime('now', 'localtime'),
          xml_content = ?,
          contingency_reason = ?
      WHERE id = ?
    `).run(
      finalStatus,
      nNF,
      serie,
      chaveAcesso,
      finalProtocolNumber,
      qrCodeUrl,
      customer_cpf || sale.customer_cpf || null,
      customer_name || null,
      xmlParaSalvar,
      finalContingencyReason,
      saleId
    );
  });

  transaction();

  // 8.1. Espelhamento automático e anti-duplicidade do XML autorizado na pasta XMLNFCE do Digifarma
  if (finalStatus === 'AUTORIZADA' && chaveAcesso && xmlParaSalvar) {
    try {
      const mirrorRes = espelharXmlNoDigifarma({ accessKey: chaveAcesso, xmlContent: xmlParaSalvar });
      if (mirrorRes.status === 'copied') {
        console.log(`[Belinha Fiscal] 📂 XML espelhado automaticamente no Digifarma: ${mirrorRes.yearMonth}/${mirrorRes.fileName}`);
      } else if (mirrorRes.status === 'skipped' && mirrorRes.reason === 'duplicate_nf_number') {
        console.warn(`[Belinha Fiscal] ⚠️ Espelhamento bloqueado por duplicidade de número (${mirrorRes.modSerieNum}) na pasta do Digifarma.`);
      }
    } catch (mirrorErr) {
      console.warn('[Belinha Fiscal] ⚠️ Não foi possível espelhar XML no Digifarma agora (rotina Belinha tentará depois):', mirrorErr.message);
    }
  }

  console.log(`[Belinha Fiscal] ✅ NFC-e #${nNF} (Série ${serie}) gravada com sucesso para a venda ${saleId}! Status: ${finalStatus}, Chave: ${chaveAcesso}`);

  return obterDanfeNfce(saleId, qrCodeBase64);
}

/**
 * Obtém os dados completos do DANFE NFC-e pronto para impressão térmica de 80mm/58mm
 */
async function obterDanfeNfce(saleId, cachedQrCodeBase64 = null) {
  initErpDatabase();

  const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(saleId);
  if (!sale || !sale.access_key) {
    throw new Error('Venda não encontrada ou cupom fiscal ainda não emitido.');
  }

  const items = db.prepare('SELECT * FROM sale_items WHERE sale_id = ?').all(saleId);
  const payments = db.prepare('SELECT * FROM sale_payments WHERE sale_id = ?').all(saleId);
  const config = db.prepare('SELECT * FROM fiscal_settings WHERE id = ?').get('primary') || {};

  let qrCodeBase64 = cachedQrCodeBase64;
  if (!qrCodeBase64 && sale.qr_code_url) {
    qrCodeBase64 = await QRCode.toDataURL(sale.qr_code_url, {
      width: 180,
      margin: 1,
      color: { dark: '#000000', light: '#ffffff' }
    });
  }

  // Formata chave em blocos de 4 dígitos: 0000 0000 0000...
  const chaveFormatada = sale.access_key.replace(/(\d{4})/g, '$1 ').trim();

  // Estimativa de tributos da Lei 12.741/2012
  const tributosAprox = Math.round((sale.total_value * 0.314) * 100) / 100;

  return {
    success: true,
    sale_id: sale.id,
    nfe_number: sale.nfe_number,
    nfe_series: sale.nfe_series,
    fiscal_status: sale.fiscal_status,
    is_contingency: sale.fiscal_status === 'CONTINGENCIA',
    contingency_reason: sale.contingency_reason || null,
    access_key: sale.access_key,
    access_key_formatted: chaveFormatada,
    protocol_number: sale.protocol_number,
    issued_at: sale.issued_at || sale.created_at,
    qr_code_url: sale.qr_code_url,
    qr_code_base64: qrCodeBase64,
    ambiente: config.ambiente === 'producao' ? 'Produção' : 'Homologação (Sem Valor Fiscal)',
    empresa: {
      razao_social: config.razao_social || 'BELA FARMA SUL LTDA',
      nome_fantasia: config.nome_fantasia || 'DROGARIA BELA FARMA',
      cnpj: config.cnpj || '47.378.578/0001-40',
      inscricao_estadual: config.inscricao_estadual || '0041234560089',
      endereco: `${config.logradouro || 'RUA PREVIDENCIARIOS'}, ${config.numero || 'S/N'} - ${config.bairro || 'PREVIDENCIARIOS'}, ${config.municipio || 'JUIZ DE FORA'} - ${config.uf || 'MG'}`
    },
    consumidor: {
      cpf: sale.customer_cpf || 'CONSUMIDOR NÃO IDENTIFICADO',
      nome: sale.customer_name || 'Consumidor Final'
    },
    totais: {
      total_items_value: sale.total_items_value,
      discount_value: sale.discount_value,
      total_value: sale.total_value,
      total_tributos_aprox: tributosAprox
    },
    itens: items.map((it, i) => ({
      index: i + 1,
      code: it.product_code,
      barcode: it.barcode,
      name: it.product_name,
      quantity: it.quantity,
      unit_price: it.unit_price,
      total_price: it.total_price
    })),
    pagamentos: payments.map(p => ({
      metodo: p.payment_method,
      valor: p.amount
    }))
  };
}

/**
 * Cancela um Cupom Fiscal emitido com transmissão síncrona do evento 110111 para SEFAZ
 * e estorno atômico de estoque e caixa no Digifarma e BelaFarma.
 */
async function cancelarCupomFiscal(saleId, motivo = 'Cancelamento a pedido do operador/cliente') {
  initErpDatabase();

  const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(saleId);
  if (!sale) throw new Error('Venda não encontrada.');

  const cleanMotivo = String(motivo || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
  if (cleanMotivo.length < 15) {
    throw new Error(`A justificativa de cancelamento fiscal deve ter no mínimo 15 caracteres conforme exigência legal da SEFAZ (atual: ${cleanMotivo.length}).`);
  }

  // 1. Verificação de Prazo Legal SEFAZ (30 minutos para NFC-e Modelo 65)
  let sefazCancellationResult = null;
  if (sale.fiscal_status === 'EMITIDO') {
    if (!sale.access_key || !sale.protocol_number) {
      throw new Error('NFC-e autorizada sem Chave de Acesso ou Protocolo registrado.');
    }

    const dataRefEmissao = sale.issued_at ? new Date(sale.issued_at) : new Date(sale.created_at);
    const minutosDecorridos = (Date.now() - dataRefEmissao.getTime()) / (60 * 1000);

    if (minutosDecorridos > 30) {
      throw new Error(`Prazo legal de 30 minutos para cancelamento de NFC-e na SEFAZ expirado. Decorreram ${Math.floor(minutosDecorridos)} minutos desde a autorização. Conforme RICMS/MG, emita uma NF-e de devolução (CFOP 1.202/1.949) ou solicite cancelamento extemporâneo junto ao Posto Fiscal.`);
    }

    // Carregar configurações fiscais e certificado A1
    const config = db.prepare('SELECT * FROM fiscal_settings WHERE id = ?').get('primary');
    if (!config || !config.certificate_pfx_base64) {
      throw new Error('Certificado Digital A1 não configurado para transmissão do cancelamento à SEFAZ.');
    }

    const dadosCert = extrairDadosCertificadoA1(config.certificate_pfx_base64, config.certificate_password || '');

    // Disparar evento 110111 para SEFAZ
    sefazCancellationResult = await transmitirCancelamentoSefaz({
      chaveAcesso: sale.access_key,
      nProt: sale.protocol_number,
      motivo: cleanMotivo,
      pfxBuffer: dadosCert.pfxBuffer,
      passphrase: config.certificate_password || '',
      ambiente: config.ambiente || 'homologacao',
      cUF: CODIGOS_UF[config.uf || 'MG'] || '31',
      cnpj: config.cnpj || '47378578000140',
      privateKeyPem: dadosCert.privateKeyPem,
      certificateClean: dadosCert.certificateClean
    });

    if (!sefazCancellationResult.success) {
      throw new Error(`Rejeição da SEFAZ no cancelamento: [${sefazCancellationResult.cStat}] ${sefazCancellationResult.xMotivo}`);
    }

    console.log(`[Fiscal Cancel] 🛡️ Evento de cancelamento da NFC-e #${sale.nfe_number} homologado na SEFAZ sob protocolo ${sefazCancellationResult.nProtEvento}`);
  }

  // 2. Estorno Atômico no Digifarma (Firebird) se vinculado
  let digifarmaEstorno = null;
  if (sale.digifarma_venda_id) {
    try {
      const { estornarVendaDigifarma } = require('./erp-digifarma-sales-sync.service');
      digifarmaEstorno = await estornarVendaDigifarma(sale.digifarma_venda_id, cleanMotivo);
    } catch (dgErr) {
      console.warn(`[Fiscal Cancel] ⚠️ Falha ao estornar venda ${sale.digifarma_venda_id} no Digifarma:`, dgErr.message);
    }
  }

  // 3. Atualização Atômica no SQLite (BelaFarma)
  const tx = db.transaction(() => {
    db.prepare(`
      UPDATE sales
      SET status = 'CANCELADA',
          fiscal_status = 'CANCELADO',
          cancellation_reason = ?,
          cancelled_at = datetime('now', 'localtime'),
          cancellation_protocol = ?,
          xml_cancellation = ?
      WHERE id = ?
    `).run(
      cleanMotivo,
      sefazCancellationResult?.nProtEvento || null,
      sefazCancellationResult?.xmlProcEvento || null,
      saleId
    );

    // Devolve estoque no SQLite
    const items = db.prepare('SELECT product_code, quantity FROM sale_items WHERE sale_id = ?').all(saleId);
    const restockStmt = db.prepare(`
      UPDATE products 
      SET stock_qty = stock_qty + ?, updated_at = datetime('now', 'localtime') 
      WHERE code = ?
    `);
    for (const it of items) {
      restockStmt.run(it.quantity, it.product_code);
    }

    // Cancela débitos de crediário (legado + Central Unificada + cache Digifarma)
    db.prepare(`
      UPDATE customer_debts 
      SET status = 'CANCELADO', balance = 0 
      WHERE sale_id = ?
    `).run(saleId);

    try {
      const lpRows = db.prepare('SELECT id, card_id, amount FROM crediario_local_purchases WHERE sale_id = ?').all(saleId);
      for (const lp of lpRows) {
        db.prepare("UPDATE belafarma_cards SET used_limit = MAX(0, used_limit - ?), updated_at = datetime('now', 'localtime') WHERE id = ?")
          .run(Number(lp.amount || 0), lp.card_id);
      }
      db.prepare('DELETE FROM crediario_local_purchases WHERE sale_id = ?').run(saleId);
      if (sale.digifarma_venda_id) {
        db.prepare('DELETE FROM digifarma_crediario_cache WHERE venda_nota_id = ?').run(String(sale.digifarma_venda_id));
      }
    } catch (_) {}
  });

  tx();

  return {
    success: true,
    message: `NFC-e #${sale.nfe_number || saleId} cancelada com sucesso na SEFAZ e estornada no sistema!`,
    sale_id: saleId,
    nfe_number: sale.nfe_number,
    protocolo_cancelamento: sefazCancellationResult?.nProtEvento || null,
    digifarma_estorno: digifarmaEstorno
  };
}

/**
 * Lista cupons fiscais emitidos para consulta e conferência
 */
function listarCuponsEmitidos({ limit = 50, offset = 0, search = '', status = '' } = {}) {
  initErpDatabase();

  let where = "fiscal_status != 'NAO_EMITIDO' AND fiscal_status IS NOT NULL";
  const params = [];

  if (search) {
    where += " AND (access_key LIKE ? OR nfe_number LIKE ? OR customer_cpf LIKE ?)";
    const p = `%${search}%`;
    params.push(p, p, p);
  }

  if (status) {
    where += " AND fiscal_status = ?";
    params.push(status);
  }

  const sql = `
    SELECT id, sale_date, sale_time, total_value, user_name, fiscal_status,
           nfe_number, nfe_series, access_key, protocol_number, customer_cpf, issued_at
    FROM sales
    WHERE ${where}
    ORDER BY nfe_number DESC, issued_at DESC
    LIMIT ? OFFSET ?
  `;

  params.push(limit, offset);
  return db.prepare(sql).all(...params);
}

/**
 * Converte a forma de pagamento do PDV no código oficial da SEFAZ
 */
function mapearTipoPagamentoNfce(method) {
  if (!method) return '99';
  const m = String(method).toUpperCase();
  if (m.includes('DINHEIRO')) return '01';
  if (m.includes('PIX')) return '17';
  if (m.includes('DEBITO') || m.includes('DÉBITO')) return '04';
  if (m.includes('CREDITO') || m.includes('CRÉDITO')) return '03';
  if (m.includes('CONVENIO') || m.includes('CONVÊNIO') || m.includes('CREDIARIO') || m.includes('CREDIÁRIO')) return '05';
  return '99';
}

/**
 * Mapeia a bandeira do cartão para o código oficial da SEFAZ (tBand)
 * 01=Visa, 02=Mastercard, 03=American Express, 04=Sorocred, 05=Diners Club, 
 * 06=Elo, 07=Hipercard, 08=Aura, 09=Cabal, 99=Outros
 */
function mapearBandeiraCartaoNfce(brand) {
  if (!brand) return '99';
  const b = String(brand).toUpperCase();
  if (b.includes('VISA')) return '01';
  if (b.includes('MASTER')) return '02';
  if (b.includes('AMEX') || b.includes('AMERICAN')) return '03';
  if (b.includes('SORO')) return '04';
  if (b.includes('DINERS')) return '05';
  if (b.includes('ELO')) return '06';
  if (b.includes('HIPER')) return '07';
  if (b.includes('AURA')) return '08';
  if (b.includes('CABAL')) return '09';
  return '99';
}

/**
 * Consulta o status operacional do WebService da SEFAZ-MG com o Certificado Digital A1
 */
async function consultarStatusSefaz() {
  initErpDatabase();
  const config = db.prepare('SELECT * FROM fiscal_settings WHERE id = ?').get('primary');
  if (!config || !config.certificate_pfx_base64) {
    return {
      success: false,
      configured: false,
      message: 'Certificado Digital A1 (.pfx) não configurado.'
    };
  }

  let certData;
  try {
    certData = extrairDadosCertificadoA1(config.certificate_pfx_base64, config.certificate_password);
  } catch (err) {
    return {
      success: false,
      configured: true,
      error: `Erro ao abrir certificado A1: ${err.message}`,
      message: err.message
    };
  }

  try {
    const statusRes = await consultarStatusServicoSefaz(
      certData.pfxBuffer,
      config.certificate_password,
      config.ambiente || 'homologacao',
      config.uf || 'MG'
    );

    return {
      success: true,
      configured: true,
      online: statusRes.online,
      cStat: statusRes.cStat,
      xMotivo: statusRes.xMotivo,
      tempoRespostaMs: statusRes.tempoRespostaMs,
      ambiente: statusRes.ambiente,
      uf: config.uf || 'MG',
      dhRecbto: statusRes.dhRecbto,
      certificado: {
        titular: certData.commonName,
        cnpj: certData.cnpjTitular,
        validFrom: certData.validFrom,
        validTo: certData.validTo,
        isExpired: certData.isExpired
      }
    };
  } catch (err) {
    return {
      success: false,
      configured: true,
      online: false,
      error: err.message,
      message: `Falha ao conectar com SEFAZ: ${err.message}`,
      ambiente: config.ambiente === 'producao' ? 'Produção' : 'Homologação',
      certificado: {
        titular: certData.commonName,
        cnpj: certData.cnpjTitular,
        validFrom: certData.validFrom,
        validTo: certData.validTo,
        isExpired: certData.isExpired
      }
    };
  }
}

module.exports = {
  obterConfiguracoesFiscais,
  salvarConfiguracoesFiscais,
  calcularDvModulo11,
  gerarChaveAcessoNfce,
  gerarQrCodeUrl,
  emitirCupomFiscal,
  obterDanfeNfce,
  cancelarCupomFiscal,
  listarCuponsEmitidos,
  mapearTipoPagamentoNfce,
  mapearBandeiraCartaoNfce,
  consultarStatusSefaz
};
