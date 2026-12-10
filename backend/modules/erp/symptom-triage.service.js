/**
 * Belinha ERP - Triagem Clínica & Recomendação de Medicamentos no Balcão (PDV)
 * - Motor Híbrido: Árvore clínica instantânea (0ms) para os 15 sintomas campeões + IA dinâmica para relatos livres/refinamentos
 * - Permite MIPs + Tarja Vermelha sem retenção (sinalizada com badge de orientação farmacêutica)
 * - Bloqueio TOTAL de psicotrópicos, antibióticos e medicamentos de receita retida
 * - Destaque duplo em estoque real: 🏆 Campeão de Vendas + 🔄 Menor Giro (Girar Estoque)
 */

const express = require('express');
const { db } = require('./erp-database');
const { callAI } = require('../../services/ai.service');
const { enrichProduct } = require('./erp-products.service');
const { QUICK_SYMPTOMS, tryLocalTreeStep } = require('./symptom-triage-trees');

// Cache curto em memória (60s) para deixar o cruzamento no Raspberry Pi instantâneo (<15ms)
let catalogCache = { ts: 0, items: [] };
const CATALOG_CACHE_TTL_MS = 60 * 1000;

function normalizeText(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractJsonObject(rawText) {
  const text = String(rawText || '').trim();
  if (!text) throw new Error('Resposta vazia da IA.');

  try {
    return JSON.parse(text);
  } catch (_) {
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced && fenced[1]) {
      return JSON.parse(fenced[1].trim());
    }
    const firstBrace = text.indexOf('{');
    const lastBrace = text.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(text.slice(firstBrace, lastBrace + 1));
    }
    throw new Error('Não foi possível interpretar o JSON retornado pela IA.');
  }
}

/**
 * Carrega o catálogo em estoque (produtos ativos, stock_qty > 0, sem psicotrópicos/antimicrobianos)
 * com 3 níveis de fallback SQL para máxima resiliência em produção.
 */
function loadInStockSafeCatalog() {
  const now = Date.now();
  if (catalogCache.items.length > 0 && now - catalogCache.ts < CATALOG_CACHE_TTL_MS) {
    return catalogCache.items;
  }

  let rows = [];

  // Nível 1: Query completa com product_posologies + compras_estoque_cache
  try {
    rows = db.prepare(`
      SELECT p.*,
             COALESCE(c.vendas_30d, p.vendas_30d, 0) AS vendas_30d_real,
             COALESCE(c.vendas_10m, p.vendas_10m, 0) AS vendas_10m_real,
             pos.active_ingredient AS pos_active_ingredient,
             pos.prescription_stripe AS pos_stripe
      FROM products p
      LEFT JOIN product_posologies pos ON pos.product_code = p.code
      LEFT JOIN compras_estoque_cache c ON (c.ean = p.barcode AND c.ean IS NOT NULL AND c.ean != '')
      WHERE p.is_active = 1
        AND p.stock_qty > 0
        AND p.code NOT LIKE '%.0'
        AND COALESCE(p.psicotropico, 'N') != 'S'
        AND COALESCE(p.antimicrobiano, 'N') != 'S'
        AND (p.recipe_type IS NULL OR p.recipe_type = '' OR p.recipe_type = 'NONE')
    `).all();
  } catch (err1) {
    console.warn('[SymptomTriage] Fallback Nível 2 ao carregar estoque:', err1.message);
    // Nível 2: Sem compras_estoque_cache
    try {
      rows = db.prepare(`
        SELECT p.*,
               COALESCE(p.vendas_30d, 0) AS vendas_30d_real,
               COALESCE(p.vendas_10m, 0) AS vendas_10m_real,
               pos.active_ingredient AS pos_active_ingredient,
               pos.prescription_stripe AS pos_stripe
        FROM products p
        LEFT JOIN product_posologies pos ON pos.product_code = p.code
        WHERE p.is_active = 1
          AND p.stock_qty > 0
          AND p.code NOT LIKE '%.0'
          AND COALESCE(p.psicotropico, 'N') != 'S'
          AND COALESCE(p.antimicrobiano, 'N') != 'S'
      `).all();
    } catch (err2) {
      console.warn('[SymptomTriage] Fallback Nível 3 ao carregar estoque:', err2.message);
      // Nível 3: Query mínima só em products
      rows = db.prepare(`
        SELECT p.*,
               0 AS vendas_30d_real,
               0 AS vendas_10m_real,
               '' AS pos_active_ingredient,
               '' AS pos_stripe
        FROM products p
        WHERE p.stock_qty > 0
      `).all().filter((r) => {
        const active = r.is_active === undefined || r.is_active === null || Number(r.is_active) === 1;
        const psico = String(r.psicotropico || 'N').toUpperCase() === 'S';
        const anti = String(r.antimicrobiano || 'N').toUpperCase() === 'S';
        const rec = String(r.recipe_type || '').trim().toUpperCase();
        const blockedRec = rec && rec !== 'NONE';
        return active && !psico && !anti && !blockedRec && !String(r.code || '').endsWith('.0');
      });
    }
  }

  const items = rows.map((r) => {
    const fullName = `${String(r.name || '').trim()}${r.presentation ? ` ${String(r.presentation).trim()}` : ''}`.trim();
    const searchBlob = normalizeText([
      fullName,
      r.pos_active_ingredient
    ].filter(Boolean).join(' '));

    return {
      raw: r,
      fullName,
      normName: normalizeText(fullName),
      normActive: normalizeText(r.pos_active_ingredient || ''),
      searchBlob,
      vendas30d: Number(r.vendas_30d_real || r.vendas_30d || 0),
      vendas10m: Number(r.vendas_10m_real || r.vendas_10m || 0),
      stockQty: Number(r.stock_qty || 0),
      isMedicationCategory: [1, 2, 7].includes(Number(r.category_id))
    };
  });

  catalogCache = { ts: now, items };
  return items;
}

function safeEnrichProduct(rawRow) {
  try {
    return enrichProduct(rawRow) || rawRow;
  } catch (err) {
    console.warn('[SymptomTriage] Aviso ao enriquecer produto', rawRow?.code, ':', err.message);
    return {
      ...rawRow,
      is_controlado: false,
      crediario_price: Number(rawRow?.crediario_price || 0) || 0,
      promo_vista: rawRow?.promo_vista === 'S' ? 'S' : 'N',
      tiered_rules: []
    };
  }
}

/**
 * Cruza um candidato com o estoque real da farmácia e aplica o destaque duplo:
 * - 🏆 Campeão de Vendas (maior giro 30d)
 * - 🔄 Menor Giro / Girar Estoque (menor giro 30d entre os equivalentes em estoque)
 */
function matchCandidateInStock(candidate, catalog, options = {}) {
  const maxProducts = options.maxProducts || 8;
  const preferCheapest = Boolean(options.preferCheapest);

  const rawTerms = [
    ...(Array.isArray(candidate.search_terms) ? candidate.search_terms : []),
    candidate.active_ingredient || ''
  ];

  const terms = [];
  const seenTerms = new Set();
  for (const t of rawTerms) {
    const norm = normalizeText(t);
    if (norm.length >= 3 && !norm.includes('_none') && !seenTerms.has(norm)) {
      seenTerms.add(norm);
      terms.push(norm);
    }
  }

  const preferredForms = (Array.isArray(candidate.preferred_forms) ? candidate.preferred_forms : [])
    .map(normalizeText)
    .filter((t) => t.length >= 2);

  const avoidTerms = (Array.isArray(candidate.avoid_terms) ? candidate.avoid_terms : [])
    .map(normalizeText)
    .filter((t) => t.length >= 2);

  if (terms.length === 0) return [];

  const scored = [];

  for (const item of catalog) {
    const stripeNorm = normalizeText(item.raw.pos_stripe || '');
    if (
      stripeNorm.includes('preta') ||
      stripeNorm.includes('retencao') ||
      stripeNorm.includes('antimicrobiano') ||
      stripeNorm.includes('controlado')
    ) {
      continue;
    }

    let score = 0;
    for (let i = 0; i < terms.length; i++) {
      const term = terms[i];
      const words = term.split(' ').filter((w) => w.length >= 3);
      if (words.length === 0) continue;

      if (item.normName.includes(term)) {
        score += i === 0 ? 120 : 95;
      } else if (item.normActive && item.normActive.includes(term)) {
        score += 110;
      } else if (item.searchBlob.includes(term)) {
        score += 80;
      } else if (words.length > 1 && words.every((w) => item.searchBlob.includes(w))) {
        score += 75;
      }
    }

    if (score <= 0) continue;

    let avoidedHit = false;
    for (const av of avoidTerms) {
      if (item.normName.includes(av)) {
        avoidedHit = true;
        score -= 90;
      }
    }
    if (avoidedHit && score < 40) continue;

    for (const pref of preferredForms) {
      if (item.normName.includes(pref)) {
        score += 30;
      }
    }

    if (item.isMedicationCategory) score += 15;
    if (item.stockQty >= 2) score += 10;

    scored.push({ item, score });
  }

  if (scored.length === 0) return [];

  const eligible = [];
  const seenCodes = new Set();

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.item.vendas30d - a.item.vendas30d;
  });

  for (const entry of scored) {
    const code = String(entry.item.raw.code || '').trim();
    if (!code || seenCodes.has(code)) continue;
    seenCodes.add(code);

    const enriched = safeEnrichProduct(entry.item.raw);
    if (enriched.is_controlado) continue;

    const salePrice = Number(enriched.sale_price || 0);
    const promoPrice = Number(enriched.promo_price || 0);
    const effectiveCashPrice = promoPrice > 0 ? promoPrice : salePrice;
    const crediarioPrice = Number(enriched.crediario_price || 0);
    const stripeNorm = normalizeText(entry.item.raw.pos_stripe || '');
    const isTarjaVermelha =
      Boolean(candidate.requires_guidance) ||
      stripeNorm.includes('vermelha') ||
      stripeNorm.includes('prescricao');

    eligible.push({
      code: enriched.code,
      barcode: enriched.barcode || '',
      name: entry.item.fullName,
      presentation: enriched.presentation || '',
      stock_qty: Number(enriched.stock_qty || 0),
      sale_price: salePrice,
      promo_price: promoPrice,
      effective_price: effectiveCashPrice,
      crediario_price: crediarioPrice,
      promo_vista: enriched.promo_vista || 'N',
      cost_price: Number(enriched.cost_price || 0),
      vendas_30d: entry.item.vendas30d,
      vendas_10m: entry.item.vendas10m,
      active_ingredient: entry.item.raw.pos_active_ingredient || candidate.active_ingredient || '',
      has_posology: Boolean(entry.item.raw.pos_active_ingredient),
      requires_guidance: isTarjaVermelha,
      spotlight: null,
      match_score: entry.score,
      rawProduct: enriched
    });

    if (eligible.length >= 20) break;
  }

  if (eligible.length === 0) return [];

  const topSeller = [...eligible].sort((a, b) => {
    if (b.vendas_30d !== a.vendas_30d) return b.vendas_30d - a.vendas_30d;
    if (b.vendas_10m !== a.vendas_10m) return b.vendas_10m - a.vendas_10m;
    return b.match_score - a.match_score;
  })[0];

  if (topSeller) {
    topSeller.spotlight = 'TOP_SELLER';
  }

  let slowMover = null;
  if (eligible.length >= 2) {
    const others = eligible.filter((p) => p.code !== topSeller.code);
    slowMover = others.sort((a, b) => {
      if (a.vendas_30d !== b.vendas_30d) return a.vendas_30d - b.vendas_30d;
      if (a.vendas_10m !== b.vendas_10m) return a.vendas_10m - b.vendas_10m;
      return b.stock_qty - a.stock_qty;
    })[0];

    if (slowMover) {
      slowMover.spotlight = 'SLOW_MOVER';
    }
  }

  const ordered = [];
  if (topSeller) ordered.push(topSeller);
  if (slowMover) ordered.push(slowMover);

  const rest = eligible.filter(
    (p) => p.code !== topSeller?.code && p.code !== slowMover?.code
  );
  if (preferCheapest) {
    rest.sort((a, b) => (a.effective_price || 999999) - (b.effective_price || 999999));
  } else {
    rest.sort((a, b) => {
      if (b.match_score !== a.match_score) return b.match_score - a.match_score;
      return b.vendas_30d - a.vendas_30d;
    });
  }

  return [...ordered, ...rest].slice(0, maxProducts);
}

function pickFastAIProvider() {
  if (process.env.GEMINI_API_KEY) return 'gemini';
  if (process.env.OPENAI_API_KEY && !process.env.OPENAI_API_KEY.includes('placeholder')) return 'openai';
  return undefined;
}

/**
 * Executa um passo da triagem clínica (Híbrido: Árvore Local 0ms -> IA Dinâmica)
 * + cruzamento em tempo real no estoque da farmácia.
 */
async function runTriageStep({ symptom, history = [], refinement = '' }) {
  const cleanSymptom = String(symptom || '').trim();
  if (!cleanSymptom) {
    throw new Error('Descreva o sintoma relatado pelo cliente.');
  }

  const safeHistory = Array.isArray(history)
    ? history
        .filter((h) => h && (h.question || h.answer))
        .map((h) => ({
          question: String(h.question || '').trim(),
          answer: String(h.answer || '').trim()
        }))
    : [];

  const cleanRefinement = String(refinement || '').trim();
  const preferCheapest =
    normalizeText(cleanRefinement).includes('barato') ||
    normalizeText(cleanRefinement).includes('econom') ||
    normalizeText(cleanRefinement).includes('generico');

  // 1. Tenta Árvore Clínica Instantânea (0ms) para os 15 sintomas campeões
  let parsed = tryLocalTreeStep({
    symptom: cleanSymptom,
    history: safeHistory,
    refinement: cleanRefinement
  });

  // 2. Se não estiver na árvore local (ou for refinamento complexo), aciona IA dinâmica
  if (!parsed) {
    const questionCount = safeHistory.length;
    const mustRecommendNow = Boolean(cleanRefinement) || questionCount >= 3;

    const systemPrompt = `Você é um Farmacêutico Clínico brasileiro experiente apoiando um balconista no PDV da Bela Farma.
Conduza uma triagem rápida e segura (no máximo 3 perguntas curtas, 1 por vez) para recomendar medicamentos disponíveis no Brasil.

REGRAS OBRIGATÓRIAS:
1. Permita MIPs (Medicamentos Isentos de Prescrição) e, quando clinicamente pertinente, Tarja Vermelha sem retenção (marcando "requires_guidance": true nesses casos). NUNCA recomende psicotrópicos, tarja preta, antibióticos ou medicamentos com retenção de receita.
2. ${mustRecommendNow ? 'OBRIGATÓRIO: Retorne "status": "recommendation" AGORA (já temos respostas suficientes).' : 'Faça 1 pergunta curta com 3 a 5 opções clicáveis, OU já recomende se tiver informação suficiente.'}
3. Se houver sinal de alerta grave (falta de ar, dor no peito, sangue, febre alta > 3 dias, bebê < 2 anos com sintoma grave, anafilaxia), defina "red_flag": true e explique em "red_flag_message".
4. Em "search_terms", inclua o princípio ativo em português E 2 a 4 marcas populares no Brasil para localizar no estoque da loja.
5. RESPONDA ESTRITAMENTE EM JSON VÁLIDO.`;

    const historyText = safeHistory.length > 0
      ? safeHistory.map((h, i) => `P${i + 1}: ${h.question}\nR${i + 1}: ${h.answer}`).join('\n\n')
      : '(Primeira interação)';

    const refinementBlock = cleanRefinement
      ? `\nREFINAMENTO SOLICITADO: "${cleanRefinement}"`
      : '';

    const userPrompt = `QUEIXA INICIAL: "${cleanSymptom}"
HISTÓRICO (${questionCount} respostas):
${historyText}${refinementBlock}

Retorne APENAS JSON válido no formato:
{
  "status": "${mustRecommendNow ? 'recommendation' : 'question'}",
  "step_number": ${questionCount + 1},
  "estimated_total_steps": 3,
  "red_flag": false,
  "red_flag_message": "",
  "question": "...",
  "hint": "...",
  "options": ["..."],
  "clinical_summary": "...",
  "pharmacist_guidance": ["..."],
  "candidates": [
    {
      "active_ingredient": "Princípio Ativo",
      "therapeutic_role": "Classe/ação",
      "search_terms": ["principio", "marca1", "marca2"],
      "preferred_forms": ["comprimido", "xarope"],
      "avoid_terms": ["infantil"],
      "why_recommended": "Motivo",
      "dosage_tip": "Posologia usual",
      "caution": "Precaução",
      "requires_guidance": false
    }
  ],
  "complementary_candidates": [],
  "refinement_suggestions": ["Opção sem açúcar (diabético)", "Opção que não dê sono", "Opção mais econômica / genérico", "Outra apresentação"]
}`;

    const aiRaw = await callAI(userPrompt, systemPrompt, {
      provider: pickFastAIProvider(),
      temperature: 0.2,
      maxTokens: 3000,
      jsonMode: true
    });
    parsed = extractJsonObject(aiRaw);
    parsed.mode = 'AI_DYNAMIC';
  }

  // Se ainda é etapa de pergunta
  if (parsed.status === 'question' && !cleanRefinement) {
    return {
      mode: parsed.mode || 'AI_DYNAMIC',
      status: 'question',
      step_number: Number(parsed.step_number) || safeHistory.length + 1,
      estimated_total_steps: Math.max(Number(parsed.estimated_total_steps) || 3, safeHistory.length + 1),
      red_flag: Boolean(parsed.red_flag),
      red_flag_message: String(parsed.red_flag_message || '').trim(),
      question: String(parsed.question || 'Pode me dar mais detalhes sobre o sintoma?').trim(),
      hint: String(parsed.hint || '').trim(),
      options: Array.isArray(parsed.options)
        ? parsed.options.map((o) => String(o || '').trim()).filter(Boolean).slice(0, 6)
        : []
    };
  }

  // Modo recomendação: cruza com o estoque real da farmácia com destaque Campeão + Menor Giro!
  const catalog = loadInStockSafeCatalog();
  const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
  const complementaryCandidates = Array.isArray(parsed.complementary_candidates) ? parsed.complementary_candidates : [];

  const matchedRecommendations = [];
  const unavailableRecommendations = [];
  let totalInStockMatches = 0;

  for (const cand of candidates) {
    if (!cand || typeof cand !== 'object') continue;
    const stockProducts = matchCandidateInStock(cand, catalog, { maxProducts: 8, preferCheapest });
    const enrichedCand = {
      active_ingredient: String(cand.active_ingredient || '').trim(),
      therapeutic_role: String(cand.therapeutic_role || '').trim(),
      why_recommended: String(cand.why_recommended || '').trim(),
      dosage_tip: String(cand.dosage_tip || '').trim(),
      caution: String(cand.caution || '').trim(),
      requires_guidance: Boolean(cand.requires_guidance),
      stock_products: stockProducts
    };

    if (stockProducts.length > 0) {
      totalInStockMatches += stockProducts.length;
      matchedRecommendations.push(enrichedCand);
    } else if (enrichedCand.active_ingredient) {
      unavailableRecommendations.push(enrichedCand);
    }
  }

  const matchedComplementary = [];
  for (const comp of complementaryCandidates) {
    if (!comp || typeof comp !== 'object') continue;
    const stockProducts = matchCandidateInStock(comp, catalog, { maxProducts: 4, preferCheapest });
    if (stockProducts.length > 0) {
      matchedComplementary.push({
        active_ingredient: String(comp.active_ingredient || '').trim(),
        therapeutic_role: String(comp.therapeutic_role || 'Alívio Complementar').trim(),
        why_recommended: String(comp.why_recommended || '').trim(),
        dosage_tip: String(comp.dosage_tip || '').trim(),
        caution: String(comp.caution || '').trim(),
        requires_guidance: Boolean(comp.requires_guidance),
        stock_products: stockProducts
      });
    }
  }

  return {
    mode: parsed.mode || 'AI_DYNAMIC',
    status: 'recommendation',
    red_flag: Boolean(parsed.red_flag),
    red_flag_message: String(parsed.red_flag_message || '').trim(),
    clinical_summary: String(parsed.clinical_summary || '').trim(),
    pharmacist_guidance: Array.isArray(parsed.pharmacist_guidance)
      ? parsed.pharmacist_guidance.map((g) => String(g || '').trim()).filter(Boolean)
      : [],
    recommendations: matchedRecommendations,
    unavailable_recommendations: unavailableRecommendations,
    complementary: matchedComplementary,
    total_in_stock_matches: totalInStockMatches,
    refinement_suggestions: Array.isArray(parsed.refinement_suggestions)
      ? parsed.refinement_suggestions.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 5)
      : [
          'Opção sem açúcar (diabético)',
          'Opção que não dê sono',
          'Opção mais econômica / genérico',
          'Prefere outra apresentação'
        ]
  };
}

function createSymptomTriageRouter() {
  const router = express.Router();

  // GET /api/erp/triage/quick-symptoms
  router.get('/quick-symptoms', (req, res) => {
    res.json({ success: true, symptoms: QUICK_SYMPTOMS });
  });

  // POST /api/erp/triage/step
  router.post('/step', async (req, res) => {
    try {
      const { symptom, history, refinement } = req.body || {};
      const result = await runTriageStep({ symptom, history, refinement });
      res.json({ success: true, data: result });
    } catch (err) {
      console.error('[SymptomTriage API] Erro na triagem:', err.stack || err.message);
      res.status(500).json({
        success: false,
        error: err.message || 'Erro ao processar triagem de sintomas.'
      });
    }
  });

  return router;
}

module.exports = {
  QUICK_SYMPTOMS,
  runTriageStep,
  createSymptomTriageRouter
};
