/**
 * belaped-pedidos-helper.js
 * Helpers compartilhados para normalização e extração de pedidos recentes nos portais.
 */

function extrairDataIso(valor) {
  if (!valor) return null;
  const s = String(valor).trim();
  // YYYY-MM-DD ou ISO timestamp
  const mIso = s.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (mIso) return `${mIso[1]}-${mIso[2]}-${mIso[3]}`;
  // DD/MM/YYYY ou DD/MM/YY
  const mBr = s.match(/(\d{2})\/(\d{2})\/(\d{2,4})/);
  if (mBr) {
    const ano = mBr[3].length === 2 ? `20${mBr[3]}` : mBr[3];
    return `${ano}-${mBr[2]}-${mBr[1]}`;
  }
  return null;
}

function dentroJanelaDias(dataIso, dias = 15) {
  if (!dataIso) return true;
  const dt = new Date(`${dataIso}T12:00:00Z`);
  if (Number.isNaN(dt.getTime())) return true;
  const agora = new Date();
  const hojeUtc = Date.UTC(agora.getUTCFullYear(), agora.getUTCMonth(), agora.getUTCDate(), 12, 0, 0);
  const diffDias = (hojeUtc - dt.getTime()) / 86400000;
  return diffDias <= dias && diffDias >= -2;
}

function classificarStatusBelinha(statusPortal = '', cancelado = false, dataEntrega = null) {
  if (cancelado) return 'Cancelado';
  const s = String(statusPortal || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase();
  if (/CANCEL|RECUS|REJEIT|ESTORN/.test(s)) return 'Cancelado';
  if (dataEntrega || /\bENTREGUE\b|\bRECEBIDO\b|\bCONCLUID/.test(s)) return 'Entregue';
  return 'Pendente';
}

function normalizarItemPedidoPortal(raw = {}) {
  const codigo = raw.codigo || raw.codigoProduto || raw.codProduto || raw.COD_PROD || '';
  const ean = String(raw.ean || raw.codigoBarras || raw.barra || '').replace(/\D/g, '');
  const descricao = String(raw.descricao || raw.DESCRICAO || '').trim();
  const qtdSol = Number(raw.quantidadeSolicitada ?? raw.quantidade ?? raw.QTDE ?? 1) || 0;
  const qtdAtendRaw = raw.quantidadeAtendida ?? raw.QUANTIDADE_ATENDIDA;
  const qtdAtend = qtdAtendRaw !== undefined && qtdAtendRaw !== null && qtdAtendRaw !== ''
    ? Number(qtdAtendRaw)
    : qtdSol;
  const qtdCorte = raw.quantidadeCorte !== undefined && raw.quantidadeCorte !== null
    ? Number(raw.quantidadeCorte)
    : Math.max(0, qtdSol - qtdAtend);

  const precoUnit = Number(Number(raw.precoUnitario ?? raw.precoAtendido ?? raw.preco ?? raw.PRECO_LIQUIDO ?? 0).toFixed(2));
  const valorST = Number(Number(raw.valorST ?? raw.ST ?? 0).toFixed(2));
  const desconto = Number(Number(raw.desconto ?? raw.PERC_DESCONTO ?? 0).toFixed(2));
  const subtotalRaw = raw.subtotal ?? raw.totalAtendido ?? raw.total;
  const subtotal = subtotalRaw !== undefined && subtotalRaw !== null
    ? Number(Number(subtotalRaw).toFixed(2))
    : Number(((qtdAtend > 0 ? qtdAtend : qtdSol) * precoUnit + valorST).toFixed(2));

  let status = raw.status;
  if (!status) {
    if (qtdAtend <= 0 && qtdSol > 0) status = 'Corte';
    else if (qtdCorte > 0) status = 'Corte';
    else status = 'Atendido';
  }

  return {
    codigo: codigo ? String(codigo) : '',
    codigoProduto: codigo ? String(codigo) : '',
    ean,
    codigoBarras: ean,
    descricao,
    quantidade: qtdSol,
    quantidadeSolicitada: qtdSol,
    quantidadeAtendida: qtdAtend,
    quantidadeCorte: qtdCorte,
    precoUnitario: precoUnit,
    valorST,
    desconto,
    subtotal,
    status
  };
}

function criarRespostaPedidos({
  sucesso = true,
  requer2FA = false,
  offlineLocal = false,
  erro = null,
  pedidos = []
} = {}) {
  return {
    sucesso: Boolean(sucesso),
    requer2FA: Boolean(requer2FA),
    offlineLocal: Boolean(offlineLocal),
    erro: erro ? String(erro) : null,
    pedidos: Array.isArray(pedidos) ? pedidos : []
  };
}

/**
 * Leitura padronizada para portais ServCli (MG Medicamentos e Orgafarma).
 */
async function listarPedidosServCli(robot, baseUrl, dias = 15) {
  if (!robot.iniciado) {
    const init = await robot.iniciar();
    if (init && init.sucesso === false) {
      return criarRespostaPedidos({ sucesso: false, erro: init.erro || 'Falha de autenticação ServCli' });
    }
  }

  const headers = {
    Cookie: robot.cookie || '',
    'X-Requested-With': 'XMLHttpRequest',
    'User-Agent': 'Mozilla/5.0'
  };

  const resp = await fetch(`${baseUrl}/pedido/lista`, { headers });
  if (!resp.ok) {
    return criarRespostaPedidos({ sucesso: false, erro: `HTTP ${resp.status} ao listar pedidos` });
  }

  const rawJson = await resp.json().catch(() => null);
  const lista = Array.isArray(rawJson) ? rawJson : (Array.isArray(rawJson?.dados) ? rawJson.dados : []);
  const pedidos = [];

  for (const row of lista) {
    const statusPortal = String(row.STATUS || '').trim();
    const stNorm = statusPortal.toUpperCase();
    // Ignora carrinhos/rascunhos não enviados
    if (stNorm === 'DIGITADO' || stNorm === 'ABERTO') continue;

    const dataPedido = extrairDataIso(row.DTSORT || row.DTPEDIDO || row.DT);
    if (!dentroJanelaDias(dataPedido, dias)) continue;

    const nrPedido = String(row.NRPEDIDO || row.id || '').trim();
    if (!nrPedido) continue;

    let itens = [];
    try {
      const itResp = await fetch(`${baseUrl}/pedido/itens/${encodeURIComponent(nrPedido)}`, { headers });
      if (itResp.ok) {
        const itJson = await itResp.json().catch(() => []);
        if (Array.isArray(itJson)) {
          itens = itJson.map((it) => {
            const precoLiq = Number(it.PRECO_LIQUIDO || it.PRECO_UNITARIO || it.PRECO || 0);
            const st = Number(it.ST || 0);
            const qtd = Number(it.QTDE || 1);
            const qtdAtend = it.QUANTIDADE_ATENDIDA !== null && it.QUANTIDADE_ATENDIDA !== undefined && it.QUANTIDADE_ATENDIDA !== ''
              ? Number(it.QUANTIDADE_ATENDIDA)
              : qtd;
            const unitComSt = precoLiq + st;
            return normalizarItemPedidoPortal({
              codigo: it.COD_PROD,
              descricao: it.DESCRICAO,
              quantidade: qtd,
              quantidadeSolicitada: qtd,
              quantidadeAtendida: qtdAtend,
              precoUnitario: unitComSt > 0 ? unitComSt : precoLiq,
              valorST: st,
              desconto: Number(it.PERC_DESCONTO || it.DESCONTO || 0),
              subtotal: Number(((qtdAtend > 0 ? qtdAtend : qtd) * (unitComSt > 0 ? unitComSt : precoLiq)).toFixed(2))
            });
          });
        }
      }
    } catch (_) {}

    const valorFat = parseFloat(row.VALOR_FAT || 0);
    const valorPed = parseFloat(row.VALOR || 0);
    const valorTotal = Number((valorFat > 0 ? valorFat : valorPed).toFixed(2));
    const notaFiscal = row.PRENOTA ? String(row.PRENOTA).trim() : null;

    pedidos.push({
      numeroPedido: nrPedido,
      notaFiscal,
      canal: 'Portal',
      segmento: null,
      dataPedido: dataPedido || new Date().toISOString().slice(0, 10),
      dataEntrega: null,
      statusPortal: statusPortal || 'Enviado',
      statusBelinha: classificarStatusBelinha(statusPortal, false, null),
      valorTotal,
      prazoPagamento: row.ID_PRAZO ? `Prazo ${row.ID_PRAZO}` : null,
      vendedor: row.CODUSUARIO ? String(row.CODUSUARIO) : null,
      itens
    });
  }

  return criarRespostaPedidos({ sucesso: true, pedidos });
}

module.exports = {
  extrairDataIso,
  dentroJanelaDias,
  classificarStatusBelinha,
  normalizarItemPedidoPortal,
  criarRespostaPedidos,
  listarPedidosServCli
};
