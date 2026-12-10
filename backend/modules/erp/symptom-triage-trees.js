/**
 * Belinha ERP - Árvores Clínicas Rápidas (0ms) para os 15 Sintomas Campeões de Balcão
 * - Perguntas instantâneas sem depender de internet/IA
 * - Regras de segurança (Red Flags, Diabetes, Hipertensão, Pediátrico, Gestante)
 * - Suporte a MIPs + Tarja Vermelha sem retenção (sinalizada com requires_guidance: true)
 */

function normalizeText(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const QUICK_SYMPTOMS = [
  { id: 'tosse_seca', label: 'Tosse seca', category: 'Respiratório' },
  { id: 'tosse_catarro', label: 'Tosse com catarro', category: 'Respiratório' },
  { id: 'dor_garganta', label: 'Dor de garganta', category: 'Respiratório' },
  { id: 'gripe_resfriado', label: 'Gripe / Resfriado', category: 'Respiratório' },
  { id: 'nariz_entupido', label: 'Nariz entupido / Rinite', category: 'Respiratório' },
  { id: 'dor_cabeca', label: 'Dor de cabeça / Enxaqueca', category: 'Dor & Febre' },
  { id: 'febre_dor_corpo', label: 'Febre / Dor no corpo', category: 'Dor & Febre' },
  { id: 'dor_muscular', label: 'Dor muscular / Coluna', category: 'Dor & Febre' },
  { id: 'azia_estomago', label: 'Azia / Queimação / Má digestão', category: 'Digestivo' },
  { id: 'diarreia_colica', label: 'Diarreia / Dor de barriga', category: 'Digestivo' },
  { id: 'nausea_enjoo', label: 'Enjoo / Náusea / Vômito', category: 'Digestivo' },
  { id: 'constipacao', label: 'Intestino preso / Prisão de ventre', category: 'Digestivo' },
  { id: 'alergia_pele', label: 'Alergia / Coceira na pele', category: 'Alergia & Pele' },
  { id: 'colica_menstrual', label: 'Cólica menstrual', category: 'Saúde da Mulher' },
  { id: 'afta_boca', label: 'Afta / Ferida na boca', category: 'Outros' }
];

const SYMPTOM_MATCHERS = [
  { id: 'tosse_seca', patterns: ['tosse seca', 'tosse irritativa', 'tosse sem catarro', 'tosse alérgica', 'tosse alergica'] },
  { id: 'tosse_catarro', patterns: ['tosse com catarro', 'tosse produtiva', 'tosse carregada', 'catarro', 'secrecao no peito', 'expectorar'] },
  { id: 'dor_garganta', patterns: ['dor de garganta', 'garganta inflamada', 'garganta arranhando', 'garganta doendo', 'rouquidao'] },
  { id: 'gripe_resfriado', patterns: ['gripe', 'resfriado', 'gripado', 'coriza e febre', 'corpo ruim'] },
  { id: 'nariz_entupido', patterns: ['nariz entupido', 'rinite', 'sinusite', 'congestao nasal', 'espirros', 'coriza'] },
  { id: 'dor_cabeca', patterns: ['dor de cabeca', 'enxaqueca', 'cefaleia', 'cabeca doendo'] },
  { id: 'febre_dor_corpo', patterns: ['febre', 'dor no corpo', 'mal estar', 'febril'] },
  { id: 'dor_muscular', patterns: ['dor muscular', 'dor nas costas', 'dor na coluna', 'torcicolo', 'lombalgia', 'contusao', 'pancada', 'distensao'] },
  { id: 'azia_estomago', patterns: ['azia', 'queimacao', 'ma digestao', 'refluxo', 'dor de estomago', 'estomago', 'gastrite', 'empachamento'] },
  { id: 'diarreia_colica', patterns: ['diarreia', 'dor de barriga', 'intestino solto', 'desarranjo', 'colica abdominal'] },
  { id: 'nausea_enjoo', patterns: ['enjoo', 'nausea', 'vomito', 'ansia', 'labirintite'] },
  { id: 'constipacao', patterns: ['intestino preso', 'prisao de ventre', 'constipacao', 'nao consegue evacuar', 'fezes ressecadas'] },
  { id: 'alergia_pele', patterns: ['alergia', 'coceira', 'urticaria', 'picada de inseto', 'manchas vermelhas', 'dermatite'] },
  { id: 'colica_menstrual', patterns: ['colica menstrual', 'colica de menstruacao', 'menstruacao', 'tpm'] },
  { id: 'afta_boca', patterns: ['afta', 'ferida na boca', 'estomatite', 'bolinha na boca'] }
];

function detectSymptomTreeId(symptomText) {
  const norm = normalizeText(symptomText);
  if (!norm) return null;
  for (const m of SYMPTOM_MATCHERS) {
    if (m.patterns.some((p) => norm.includes(normalizeText(p)))) {
      return m.id;
    }
  }
  return null;
}

/**
 * Extrai perfil estruturado das respostas já coletadas para aplicar filtros de segurança e forma farmacêutica.
 */
function parseProfile(history = []) {
  const allAnswers = normalizeText(history.map((h) => h.answer || '').join(' | '));
  const isBebe = allAnswers.includes('bebe') || allAnswers.includes('menor de 2') || allAnswers.includes('recem nascido');
  const isCrianca = !isBebe && (allAnswers.includes('crianca') || allAnswers.includes('pediatrico') || allAnswers.includes('infantil'));
  const isGestante = allAnswers.includes('gestante') || allAnswers.includes('gravida') || allAnswers.includes('lactante') || allAnswers.includes('amamentando');
  const isIdoso = allAnswers.includes('idoso') || allAnswers.includes('60');
  const isDiabetico = allAnswers.includes('diabet') || allAnswers.includes('sem acucar') || allAnswers.includes('zero acucar');
  const isHipertenso = allAnswers.includes('hipertens') || allAnswers.includes('pressao alta');
  const isGastrite = allAnswers.includes('gastrite') || allAnswers.includes('ulcera') || allAnswers.includes('estomago sensivel');
  const wantsNoSleep = allAnswers.includes('nao de sono') || allAnswers.includes('sem sono') || allAnswers.includes('dirigir') || allAnswers.includes('trabalhar');
  const wantsTablets = allAnswers.includes('comprimido') || allAnswers.includes('capsula');
  const wantsLiquid = allAnswers.includes('xarope') || allAnswers.includes('gotas') || allAnswers.includes('liquido') || allAnswers.includes('solucao');
  const wantsTopical = allAnswers.includes('pomada') || allAnswers.includes('gel') || allAnswers.includes('creme') || allAnswers.includes('spray');
  const hasRedFlagAnswer =
    allAnswers.includes('falta de ar') ||
    allAnswers.includes('dor no peito') ||
    allAnswers.includes('sangue') ||
    allAnswers.includes('febre alta') ||
    allAnswers.includes('mais de 7 dias') ||
    allAnswers.includes('mais de 3 dias') ||
    allAnswers.includes('inchaco na garganta') ||
    allAnswers.includes('desidratacao') ||
    allAnswers.includes('muito forte');

  return {
    allAnswers,
    isBebe,
    isCrianca,
    isGestante,
    isIdoso,
    isDiabetico,
    isHipertenso,
    isGastrite,
    wantsNoSleep,
    wantsTablets,
    wantsLiquid,
    wantsTopical,
    hasRedFlagAnswer
  };
}

function applyProfileModifiers(candidates, profile) {
  return candidates.map((c) => {
    const preferred = [...(c.preferred_forms || [])];
    const avoid = [...(c.avoid_terms || [])];
    let caution = c.caution || '';

    if (profile.isCrianca) {
      preferred.push('pediatrico', 'infantil', 'ped', 'inf', 'gotas', 'gts', 'xarope', 'xpe', 'suspensao');
      avoid.push('adulto', 'adt');
    } else if (!profile.isBebe) {
      avoid.push('infantil', 'pediatrico', 'bebe', ' ped ', ' inf ');
    }

    if (profile.isDiabetico) {
      preferred.push('sem acucar', 'zero', 'diet', 'gotas', 'gts', 'comprimido', 'cpr');
      avoid.push('mel', 'c acucar', 'com acucar');
      if (!normalizeText(caution).includes('acucar')) {
        caution = `${caution ? caution + ' ' : ''}Atenção diabético: confirmar versão sem açúcar/diet na embalagem.`;
      }
    }

    if (profile.wantsTablets) {
      preferred.push('comprimido', 'cpr', 'cp', 'capsula', 'caps', 'dragea');
    }
    if (profile.wantsLiquid) {
      preferred.push('xarope', 'xpe', 'gotas', 'gts', 'solucao', 'suspensao');
    }
    if (profile.wantsTopical) {
      preferred.push('gel', 'pomada', 'creme', 'spray', 'aerossol');
    }

    return {
      ...c,
      preferred_forms: Array.from(new Set(preferred)),
      avoid_terms: Array.from(new Set(avoid)),
      caution: caution.trim()
    };
  });
}

const TREES = {
  tosse_seca: {
    questions: [
      {
        question: 'Para quem é o medicamento?',
        hint: 'Define a apresentação segura (adulto, infantil ou restrição de gestante/bebê).',
        options: ['Adulto (12+ anos)', 'Criança (2 a 12 anos)', 'Idoso (60+)', 'Gestante / Lactante', 'Bebê (menor de 2 anos)']
      },
      {
        question: 'Qual a característica da tosse e há quanto tempo está assim?',
        hint: 'Ajuda a separar tosse irritativa noturna, alérgica ou sinal de alerta.',
        options: [
          'Recente (até 5 dias), irritativa / piora à noite',
          'Alérgica (com coceira na garganta / espirros)',
          'Com dor de garganta ou gripe leve',
          'Falta de ar, dor no peito, sangue ou febre alta'
        ]
      },
      {
        question: 'O paciente tem diabetes, hipertensão ou preferência de uso?',
        hint: 'Evita xaropes com açúcar para diabéticos ou sonolência para quem vai dirigir.',
        options: [
          'Nenhuma restrição / Saudável',
          'Diabético (precisa sem açúcar)',
          'Prefere opção que não dê sono',
          'Hipertenso (pressão alta)'
        ]
      }
    ],
    recommend(profile) {
      if (profile.isBebe || profile.hasRedFlagAnswer) {
        return {
          red_flag: true,
          red_flag_message: profile.isBebe
            ? 'Bebês menores de 2 anos com tosse não devem usar xaropes antitussígenos sem avaliação pediátrica. Indique apenas lavagem nasal com soro fisiológico e avaliação médica.'
            : 'Tosse acompanhada de falta de ar, dor no peito, sangue ou febre alta é sinal de alerta. Oriente procura imediata de atendimento médico/UPA.',
          clinical_summary: 'Sinal de alerta identificado na triagem de tosse seca — prioridade é avaliação médica.',
          pharmacist_guidance: [
            'Orientar avaliação médica/pediátrica o quanto antes.',
            'Manter boa hidratação e ambiente umidificado.',
            'Lavagem nasal com soro fisiológico pode trazer conforto sem riscos.'
          ],
          candidates: [
            {
              active_ingredient: 'Cloreto de Sódio 0,9% (Soro Nasal)',
              therapeutic_role: 'Suporte seguro (umidificação nasal)',
              search_terms: ['soro fisiologico', 'sorine', 'rinesoro', 'maresis', 'snif', 'cloreto de sodio'],
              preferred_forms: ['spray', 'gotas', 'nasal'],
              avoid_terms: ['nafazolina', 'oximetazolina', 'descongestionante'],
              why_recommended: 'Medida física segura para umidificar vias aéreas enquanto aguarda avaliação médica.',
              dosage_tip: 'Aplicar nas narinas conforme necessidade.',
              caution: 'Não substitui avaliação médica.'
            }
          ],
          complementary_candidates: []
        };
      }

      const isAllergic = profile.allAnswers.includes('alergic') || profile.allAnswers.includes('coceira');
      const candidates = [];

      if (profile.isGestante) {
        candidates.push({
          active_ingredient: 'Cloreto de Sódio 0,9% / Medidas de Suporte',
          therapeutic_role: 'Hidratação de vias aéreas (seguro na gestação)',
          search_terms: ['soro fisiologico', 'maresis', 'rinesoro', 'sorine'],
          preferred_forms: ['spray', 'nasal'],
          avoid_terms: ['nafazolina', 'oximetazolina'],
          why_recommended: 'Na gestação, antitussígenos sistêmicos exigem liberação do obstetra. Soro nasal e hidratação são opções seguras.',
          dosage_tip: 'Lavagem nasal várias vezes ao dia.',
          caution: 'Para xaropes antitussígenos em gestantes, confirmar com o obstetra.'
        });
      } else {
        candidates.push({
          active_ingredient: 'Dropropizina',
          therapeutic_role: 'Antitussígeno para tosse seca (MIP)',
          search_terms: ['dropropizina', 'neotoss', 'frenotosse', 'vibral', 'atossion', 'notuss', 'flextoss'],
          preferred_forms: ['xarope', 'xpe', 'gotas', 'gts', 'ad', 'adt'],
          avoid_terms: ['expectorante', 'acetilcisteina', 'ambroxol', 'carbocisteina'],
          why_recommended: 'Ação direta nos receptores da tosse seca irritativa, com baixo risco de sonolência.',
          dosage_tip: profile.isCrianca
            ? 'Crianças: dose conforme peso/idade na bula (versão pediátrica).'
            : 'Adultos: 10 mL (30 mg) até 4x ao dia.',
          caution: 'Não usar em tosse com catarro (produtiva).'
        });

        candidates.push({
          active_ingredient: 'Levodropropizina / Guaifenesina Calmante (Vick 44E / Antux)',
          therapeutic_role: 'Antitussígeno / alívio da tosse irritativa (não dá sono)',
          search_terms: ['levodropropizina', 'antux', 'percof', 'zyplo', 'vick xpe', 'vick 44e', 'guaco'],
          preferred_forms: ['xarope', 'xpe', 'gotas'],
          avoid_terms: ['expectorante'],
          why_recommended: 'Excelente escolha para acalmar a tosse seca irritativa sem causar sedação/sono durante o dia.',
          dosage_tip: profile.isCrianca
            ? 'Dose pediátrica conforme peso (ver bula).'
            : 'Adultos: conforme bula (geralmente 10 a 15 mL até 3x ao dia).',
          caution: 'Evitar em tosse com muita secreção.'
        });

        if (!profile.wantsNoSleep && !profile.isCrianca) {
          candidates.push({
            active_ingredient: 'Clobutinol + Doxilamina',
            therapeutic_role: 'Antitussígeno + Antialérgico (tosse noturna)',
            search_terms: ['clobutinol', 'doxilamina', 'hytos', 'silomat'],
            preferred_forms: ['xarope', 'gotas'],
            avoid_terms: ['expectorante'],
            why_recommended: 'Indicado para tosse seca persistente ou alérgica, especialmente quando atrapalha o sono.',
            dosage_tip: 'Adultos: 10 mL ou 20 gotas até 3x ao dia.',
            caution: 'Pode causar sonolência — evitar dirigir ou operar máquinas.',
            requires_guidance: true
          });
        }

        if (isAllergic) {
          candidates.unshift({
            active_ingredient: 'Loratadina / Desloratadina',
            therapeutic_role: 'Antialérgico (não dá sono)',
            search_terms: ['loratadina', 'desloratadina', 'claritin', 'loralerg', 'desalex', 'histadin'],
            preferred_forms: profile.isCrianca ? ['xarope', 'solucao'] : ['comprimido'],
            avoid_terms: [],
            why_recommended: 'Reduz a irritação alérgica da garganta e vias aéreas que dispara a tosse seca.',
            dosage_tip: profile.isCrianca ? 'Dose pediátrica 1x ao dia.' : 'Adultos: 1 comprimido 1x ao dia.',
            caution: 'Baixo risco de sonolência.'
          });
        }
      }

      return {
        red_flag: false,
        red_flag_message: '',
        clinical_summary: `Tosse seca ${isAllergic ? 'com perfil alérgico' : 'irritativa'} em ${profile.isCrianca ? 'criança' : profile.isGestante ? 'gestante' : 'adulto'}${profile.isDiabetico ? ' (diabético)' : ''}.`,
        pharmacist_guidance: [
          'Beber bastante água ao longo do dia ajuda a acalmar a mucosa da garganta.',
          'Elevar levemente a cabeceira à noite reduz crises de tosse ao deitar.',
          'Se a tosse persistir por mais de 7 dias ou surgir febre/falta de ar, orientar avaliação médica.'
        ],
        candidates: applyProfileModifiers(candidates, profile),
        complementary_candidates: [
          {
            active_ingredient: 'Pastilha para Garganta / Própolis',
            therapeutic_role: 'Alívio imediato da irritação',
            search_terms: ['pastilha', 'strepsils', 'benalet', 'vick', 'propolis', 'melagriao', 'valda'],
            preferred_forms: profile.isDiabetico ? ['zero', 'sem acucar', 'diet'] : ['pastilha', 'spray'],
            avoid_terms: profile.isDiabetico ? ['mel', 'acucar'] : [],
            why_recommended: 'Lubrifica a garganta e reduz o reflexo de tosse seca na hora.',
            dosage_tip: 'Dissolver lentamente na boca quando sentir irritação.',
            caution: profile.isDiabetico ? 'Preferir versão Zero Açúcar.' : ''
          }
        ]
      };
    }
  },

  tosse_catarro: {
    questions: [
      {
        question: 'Para quem é o medicamento?',
        hint: 'Define concentração e segurança para adulto ou criança.',
        options: ['Adulto (12+ anos)', 'Criança (2 a 12 anos)', 'Idoso (60+)', 'Gestante / Lactante', 'Bebê (menor de 2 anos)']
      },
      {
        question: 'Como está a secreção e há sinais de gravidade?',
        hint: 'Identifica se precisa de mucolítico/expectorante ou encaminhamento médico.',
        options: [
          'Catarro claro ou amarelado, menos de 7 dias, sem falta de ar',
          'Catarro preso / difícil de soltar',
          'Junto com nariz entupido / gripe',
          'Falta de ar, chiado forte, sangue ou febre alta > 3 dias'
        ]
      },
      {
        question: 'O paciente tem diabetes, gastrite ou preferência de apresentação?',
        hint: 'Ajuda a escolher entre xarope sem açúcar, sachê ou comprimido.',
        options: [
          'Sem restrições (prefere xarope)',
          'Prefere sachê / comprimido efervescente',
          'Diabético (sem açúcar)',
          'Tem gastrite / úlcera'
        ]
      }
    ],
    recommend(profile) {
      if (profile.isBebe || profile.hasRedFlagAnswer) {
        return {
          red_flag: true,
          red_flag_message: 'Tosse produtiva em bebê < 2 anos ou com falta de ar, chiado forte, febre alta persistente ou sangue exige avaliação médica/UPA.',
          clinical_summary: 'Sinal de alerta em tosse com catarro — orientar avaliação médica.',
          pharmacist_guidance: [
            'Encaminhar para avaliação médica/pediátrica.',
            'Não usar antitussígenos (que travam a tosse) quando há catarro.',
            'Reforçar ingestão de líquidos e lavagem nasal com soro.'
          ],
          candidates: [
            {
              active_ingredient: 'Cloreto de Sódio 0,9% (Soro Nasal)',
              therapeutic_role: 'Suporte seguro',
              search_terms: ['soro fisiologico', 'maresis', 'rinesoro', 'sorine'],
              preferred_forms: ['spray', 'nasal'],
              avoid_terms: ['nafazolina'],
              why_recommended: 'Ajuda a fluidificar secreções nasais com segurança.',
              dosage_tip: 'Uso livre nas narinas.',
              caution: 'Procurar médico.'
            }
          ],
          complementary_candidates: []
        };
      }

      const candidates = [
        {
          active_ingredient: 'Acetilcisteína',
          therapeutic_role: 'Mucolítico (solta o catarro preso)',
          search_terms: ['acetilcisteina', 'fluimucil', 'aires', 'mucolitic'],
          preferred_forms: profile.wantsTablets ? ['efervescente', 'granulado', 'sache', '600'] : ['xarope', 'granulado', '600'],
          avoid_terms: [],
          why_recommended: 'Quebra a viscosidade do catarro denso facilitando a eliminação.',
          dosage_tip: profile.isCrianca ? 'Versão pediátrica 20 mg/mL conforme idade.' : 'Adultos: 600 mg 1x ao dia (noite) ou 200 mg 3x ao dia.',
          caution: 'Beber bastante água potencializa o efeito. Cautela em úlcera gástrica ativa.'
        },
        {
          active_ingredient: 'Cloridrato de Ambroxol / Bromexina',
          therapeutic_role: 'Expectorante e mucolítico (MIP)',
          search_terms: ['ambroxol', 'ambrol', 'mucosolvan', 'mucoxolan', 'neossolvan', 'bromexina', 'bisolvon'],
          preferred_forms: ['xarope', 'xpe', 'gotas'],
          avoid_terms: [],
          why_recommended: 'Fluidifica a secreção e facilita a expectoração com boa tolerabilidade.',
          dosage_tip: profile.isCrianca ? 'Xarope pediátrico 15 mg/5mL.' : 'Adultos: 5 mL (30 mg) 3x ao dia.',
          caution: 'Evitar no 1º trimestre de gestação.'
        },
        {
          active_ingredient: 'Acebrofilina',
          therapeutic_role: 'Broncodilatador e expectorante (catarro preso)',
          search_terms: ['acebrofilina', 'brondilat', 'filinar', 'dilabronco'],
          preferred_forms: ['xarope', 'xpe'],
          avoid_terms: [],
          why_recommended: 'Ajuda a abrir as vias aéreas e eliminar catarro espesso.',
          dosage_tip: profile.isCrianca ? 'Versão pediátrica 25 mg/5mL.' : 'Adultos: 10 mL (50 mg/5mL) a cada 12h.',
          caution: 'Medicamento tarjado — requer orientação farmacêutica / receita.',
          requires_guidance: true
        },
        {
          active_ingredient: 'Carbocisteína',
          therapeutic_role: 'Mucolítico e regulador de secreção',
          search_terms: ['carbocisteina', 'mucofan', 'mucolitic', 'mucotoss'],
          preferred_forms: ['xarope', 'gotas'],
          avoid_terms: [],
          why_recommended: 'Ajuda a eliminar catarro acumulado nas vias respiratórias.',
          dosage_tip: profile.isCrianca ? 'Versão pediátrica conforme bula.' : 'Adultos: 5 a 10 mL 3x ao dia.',
          caution: 'Evitar em casos de úlcera estomacal ativa.'
        },
        {
          active_ingredient: 'Hedera helix (Fitoterápico)',
          therapeutic_role: 'Expectorante natural (sem açúcar em várias marcas)',
          search_terms: ['hedera', 'abrilar', 'abryflui', 'hedera helix'],
          preferred_forms: ['xarope'],
          avoid_terms: [],
          why_recommended: 'Fitoterápico bem tolerado que auxilia na fluidificação do muco.',
          dosage_tip: 'Conforme bula do fabricante (geralmente 2 a 3x ao dia).',
          caution: 'Ótima alternativa para quem prefere fitoterápico.'
        }
      ];

      return {
        red_flag: false,
        red_flag_message: '',
        clinical_summary: `Tosse produtiva (com catarro) em ${profile.isCrianca ? 'criança' : 'adulto'} — foco em mucolíticos/expectorantes.`,
        pharmacist_guidance: [
          'Reforçar que água é o melhor expectorante natural: beber bastante líquido.',
          'Nunca misturar com remédio que "trava" a tosse (antitussígeno) quando há catarro.',
          'Se surgir febre persistente ou falta de ar, procurar avaliação médica.'
        ],
        candidates: applyProfileModifiers(candidates, profile),
        complementary_candidates: [
          {
            active_ingredient: 'Soro Fisiológico / Spray Nasal',
            therapeutic_role: 'Higienização das vias aéreas',
            search_terms: ['soro fisiologico', 'maresis', 'sorine', 'rinesoro', 'neilmed'],
            preferred_forms: ['spray', 'nasal'],
            avoid_terms: ['nafazolina'],
            why_recommended: 'Ajuda a limpar a secreção nasal e reduzir gotejamento na garganta.',
            dosage_tip: 'Aplicar várias vezes ao dia.',
            caution: ''
          }
        ]
      };
    }
  },

  dor_garganta: {
    questions: [
      {
        question: 'Para quem é o medicamento?',
        hint: 'Define opções seguras por idade.',
        options: ['Adulto (12+ anos)', 'Criança (2 a 12 anos)', 'Idoso (60+)', 'Gestante / Lactante']
      },
      {
        question: 'Como estão os sintomas na garganta?',
        hint: 'Separa irritação/inflamação leve de possível infecção bacteriana que exige médico.',
        options: [
          'Garganta arranhando / dor leve ao engolir',
          'Dor moderada / inflamada, sem febre alta',
          'Com rouquidão / irritação por esforço vocal',
          'Placas de pus, febre alta (>38,5°C) ou dificuldade para engolir/respirar'
        ]
      },
      {
        question: 'Possui gastrite, alergia a anti-inflamatórios ou preferência de formato?',
        hint: 'Define se pode usar anti-inflamatório ou preferir spray/pastilha/analgésico.',
        options: [
          'Sem restrições (pode comprimido ou pastilha)',
          'Prefere spray ou pastilha local',
          'Tem gastrite / alergia a AINEs (ibuprofeno/diclofenaco)',
          'Diabético (sem açúcar)'
        ]
      }
    ],
    recommend(profile) {
      if (profile.hasRedFlagAnswer || profile.allAnswers.includes('pus')) {
        return {
          red_flag: true,
          red_flag_message: 'Placas de pus na garganta com febre alta ou dificuldade para respirar/engolir podem indicar infecção bacteriana (amigdalite) que requer avaliação médica e possível antibiótico com receita.',
          clinical_summary: 'Possível infecção bacteriana de garganta — orientar avaliação médica; oferecer apenas alívio sintomático seguro.',
          pharmacist_guidance: [
            'Orientar consulta médica para avaliar necessidade de antibiótico.',
            'Oferecer analgésico/pastilha apenas para conforto da dor até a consulta.',
            'Evitar bebidas geladas em excesso e manter boa hidratação.'
          ],
          candidates: applyProfileModifiers([
            {
              active_ingredient: 'Dipirona / Paracetamol',
              therapeutic_role: 'Analgésico e antitérmico para conforto até consulta',
              search_terms: ['dipirona', 'novalgina', 'paracetamol', 'tylenol'],
              preferred_forms: ['comprimido', 'gotas'],
              avoid_terms: [],
              why_recommended: 'Alivia a dor e febre com segurança enquanto aguarda avaliação médica.',
              dosage_tip: 'Conforme peso/idade na bula.',
              caution: 'Não trata infecção bacteriana — procurar médico.'
            }
          ], profile),
          complementary_candidates: []
        };
      }

      const avoidAine = profile.isGastrite || profile.isGestante || profile.allAnswers.includes('alergia');
      const candidates = [
        {
          active_ingredient: 'Flurbiprofeno / Benzidamina / Pastilha Analgésica',
          therapeutic_role: 'Alívio local de dor e inflamação de garganta (MIP)',
          search_terms: ['strepsils', 'flurbiprofeno', 'cymbalta_none', 'flogoral', 'benzidamina', 'cepacaina', 'hexomedine', 'neopiridin'],
          preferred_forms: ['pastilha', 'spray', 'colutorio'],
          avoid_terms: [],
          why_recommended: 'Ação direta no foco da dor e inflamação da garganta com alívio rápido.',
          dosage_tip: 'Pastilha ou spray a cada 3 a 6 horas conforme bula.',
          caution: profile.isDiabetico ? 'Conferir versão sem açúcar.' : 'Evitar comer/beber logo após aplicar spray.'
        }
      ];

      if (!avoidAine) {
        candidates.push({
          active_ingredient: 'Ibuprofeno',
          therapeutic_role: 'Anti-inflamatório e analgésico (MIP)',
          search_terms: ['ibuprofeno', 'advil', 'alivium', 'buscofem'],
          preferred_forms: profile.isCrianca ? ['gotas', 'suspensao'] : ['comprimido', 'capsula', '400', '600'],
          avoid_terms: [],
          why_recommended: 'Reduz a inflamação e a dor ao engolir com rapidez.',
          dosage_tip: profile.isCrianca ? 'Gotas conforme peso.' : 'Adultos: 400 mg a cada 6–8h após alimentação.',
          caution: 'Tomar após as refeições. Evitar em gastrite, úlcera ou dengue suspeita.'
        });
      }

      candidates.push({
        active_ingredient: 'Paracetamol / Dipirona',
        therapeutic_role: 'Analgésico seguro (sem agredir estômago)',
        search_terms: ['paracetamol', 'tylenol', 'dipirona', 'novalgina'],
        preferred_forms: profile.isCrianca ? ['gotas', 'suspensao'] : ['comprimido', '500', '750', '1g'],
        avoid_terms: [],
        why_recommended: 'Alivia a dor de garganta com segurança para quem tem gastrite ou restrição a anti-inflamatórios.',
        dosage_tip: 'A cada 6 a 8 horas conforme orientação de bula.',
        caution: 'Respeitar dose máxima diária.'
      });

      return {
        red_flag: false,
        red_flag_message: '',
        clinical_summary: `Dor de garganta leve/moderada em ${profile.isCrianca ? 'criança' : 'adulto'}${avoidAine ? ' (evitando AINEs)' : ''}.`,
        pharmacist_guidance: [
          'Gargarejos com água morna e sal ajudam a desinchar a mucosa.',
          'Beber água em temperatura ambiente ou chás mornos alivia a irritação.',
          'Se aparecerem placas de pus ou febre alta persistente, orientar avaliação médica.'
        ],
        candidates: applyProfileModifiers(candidates, profile),
        complementary_candidates: [
          {
            active_ingredient: 'Spray de Própolis / Vitamina C',
            therapeutic_role: 'Suporte local e imunidade',
            search_terms: ['propolis', 'vitamina c', 'redoxon', 'cewin', 'targifor'],
            preferred_forms: ['spray', 'efervescente', 'pastilha'],
            avoid_terms: [],
            why_recommended: 'Ação calmante na garganta e reforço nutricional.',
            dosage_tip: 'Uso conforme embalagem.',
            caution: ''
          }
        ]
      };
    }
  },

  gripe_resfriado: {
    questions: [
      {
        question: 'Para quem é o medicamento?',
        hint: 'Define concentração e segurança (antigripais têm restrições em crianças e gestantes).',
        options: ['Adulto (12+ anos)', 'Criança (2 a 12 anos)', 'Idoso (60+)', 'Gestante / Lactante']
      },
      {
        question: 'Quais sintomas mais incomodam agora?',
        hint: 'Define se precisa de antigripal completo ou sintomático direcionado.',
        options: [
          'Coriza, espirros, dor no corpo e febre leve',
          'Nariz muito entupido + dor de cabeça',
          'Só coriza e mal-estar leve (precisa trabalhar/sem sono)',
          'Febre alta > 3 dias, falta de ar ou dor forte no peito'
        ]
      },
      {
        question: 'O paciente tem pressão alta (hipertensão) ou diabetes?',
        hint: 'Hipertensos devem evitar descongestionantes como fenilefrina/pseudoefedrina!',
        options: [
          'Nenhuma restrição / Saudável',
          'Hipertenso (pressão alta)',
          'Diabético',
          'Usa remédios contínuos / prefere opção sem sono'
        ]
      }
    ],
    recommend(profile) {
      if (profile.hasRedFlagAnswer) {
        return {
          red_flag: true,
          red_flag_message: 'Febre alta persistente (> 3 dias), falta de ar ou dor torácica exigem avaliação médica (descartar pneumonia, influenza grave ou dengue).',
          clinical_summary: 'Sinal de alerta em quadro gripal — orientar avaliação médica.',
          pharmacist_guidance: [
            'Encaminhar para avaliação médica/UPA.',
            'Em caso de suspeita de dengue, evitar AAS e anti-inflamatórios (preferir dipirona/paracetamol).',
            'Hidratação oral intensa.'
          ],
          candidates: applyProfileModifiers([
            {
              active_ingredient: 'Dipirona / Paracetamol',
              therapeutic_role: 'Antitérmico/analgésico seguro',
              search_terms: ['dipirona', 'paracetamol', 'novalgina', 'tylenol'],
              preferred_forms: ['comprimido', 'gotas'],
              avoid_terms: [],
              why_recommended: 'Controle seguro de febre e dor até avaliação médica.',
              dosage_tip: 'Conforme bula.',
              caution: 'Procurar atendimento médico.'
            }
          ], profile),
          complementary_candidates: []
        };
      }

      const avoidDecongestant = profile.isHipertenso || profile.isGestante || profile.isIdoso;
      const candidates = [];

      if (!avoidDecongestant && !profile.isCrianca) {
        candidates.push({
          active_ingredient: 'Paracetamol + Fenilefrina + Clorfeniramina (Antigripal)',
          therapeutic_role: 'Antigripal completo (febre, dor, coriza e congestão)',
          search_terms: ['cimegripe', 'benegrip', 'resfenol', 'multigrip', 'naldecon', 'fluviral', 'coristina', 'tylenol sinus'],
          preferred_forms: profile.wantsNoSleep ? ['dia', 'noite', 'comprimido'] : ['capsula', 'comprimido'],
          avoid_terms: [],
          why_recommended: 'Combinação completa para aliviar coriza, dor no corpo, febre e nariz entupido.',
          dosage_tip: 'Conforme bula do fabricante (geralmente a cada 4 a 8h).',
          caution: 'Pode causar sonolência (exceto versões "Dia"). Evitar em hipertensos.'
        });
      }

      candidates.push({
        active_ingredient: 'Paracetamol / Dipirona',
        therapeutic_role: avoidDecongestant ? 'Analgésico/antitérmico seguro para hipertenso/gestante' : 'Alívio de febre e dor no corpo',
        search_terms: ['paracetamol', 'tylenol', 'dipirona', 'novalgina'],
        preferred_forms: profile.isCrianca ? ['gotas', 'suspensao'] : ['comprimido', 'gotas'],
        avoid_terms: [],
        why_recommended: avoidDecongestant
          ? 'Seguro para pressão alta e gestação (sem descongestionante vasoconstritor).'
          : 'Alivia dor no corpo, dor de cabeça e febre sem causar sonolência.',
        dosage_tip: 'Conforme peso/idade na bula.',
        caution: 'Não exceder dose máxima diária.'
      });

      if (avoidDecongestant || profile.wantsNoSleep) {
        candidates.push({
          active_ingredient: 'Loratadina / Desloratadina',
          therapeutic_role: 'Antialérgico para coriza e espirros (não sobe pressão / não dá sono)',
          search_terms: ['loratadina', 'desloratadina', 'claritin', 'loralerg', 'desalex'],
          preferred_forms: profile.isCrianca ? ['xarope'] : ['comprimido'],
          avoid_terms: [],
          why_recommended: 'Controla coriza e espirros sem elevar a pressão arterial e sem dar sono.',
          dosage_tip: '1 dose ao dia.',
          caution: 'Seguro para hipertensos.'
        });
      }

      return {
        red_flag: false,
        red_flag_message: '',
        clinical_summary: `Quadro gripal em ${profile.isCrianca ? 'criança' : 'adulto'}${avoidDecongestant ? ' (evitando descongestionante oral por segurança)' : ''}.`,
        pharmacist_guidance: [
          'Repouso e muita água/líquidos aceleram a recuperação.',
          avoidDecongestant
            ? 'Por segurança (pressão alta/gestação), evitar antigripais com fenilefrina/pseudoefedrina.'
            : 'Se usar antigripal com antialérgico clássico, avisar sobre possível sonolência.',
          'Se a febre passar de 3 dias ou houver falta de ar, orientar avaliação médica.'
        ],
        candidates: applyProfileModifiers(candidates, profile),
        complementary_candidates: [
          {
            active_ingredient: 'Vitamina C + Zinco / Soro Nasal',
            therapeutic_role: 'Suporte imunológico e desobstrução nasal segura',
            search_terms: ['vitamina c', 'redoxon', 'targifor', 'cewin', 'soro fisiologico', 'maresis'],
            preferred_forms: ['efervescente', 'spray'],
            avoid_terms: [],
            why_recommended: 'Auxilia na imunidade e alivia o nariz entupido sem risco à pressão.',
            dosage_tip: 'Uso diário conforme embalagem.',
            caution: ''
          }
        ]
      };
    }
  },

  nariz_entupido: {
    questions: [
      {
        question: 'Para quem é o medicamento?',
        hint: 'Crianças e gestantes têm restrição a descongestionantes vasoconstritores.',
        options: ['Adulto (12+ anos)', 'Criança (2 a 12 anos)', 'Idoso (60+)', 'Gestante / Lactante']
      },
      {
        question: 'Qual o principal incômodo?',
        hint: 'Separa rinite alérgica (espirros/coceira) de congestão nasal simples.',
        options: [
          'Espirros, coceira no nariz e coriza clara (rinite alérgica)',
          'Nariz muito entupido / dificuldade para respirar pelo nariz',
          'Pressão na face / secreção espessa (sinusite leve)',
          'Febre alta persistente ou dor facial intensa'
        ]
      },
      {
        question: 'Tem hipertensão (pressão alta) ou precisa dirigir (sem sono)?',
        hint: 'Hipertensos devem evitar vasoconstritores nasais/orais.',
        options: [
          'Saudável / sem restrições',
          'Hipertenso (pressão alta)',
          'Precisa de opção que não dê sono',
          'Prefere lavagem nasal natural (sem remédio forte)'
        ]
      }
    ],
    recommend(profile) {
      const avoidVaso = profile.isHipertenso || profile.isGestante || profile.isCrianca || profile.isIdoso;
      const candidates = [
        {
          active_ingredient: 'Cloreto de Sódio 0,9% ou 3% (Lavagem / Spray Nasal)',
          therapeutic_role: 'Desobstrução segura sem efeito rebote (MIP)',
          search_terms: ['maresis', 'sorine', 'rinesoro', 'snif', 'soro fisiologico', 'nasoar', 'rinaris'],
          preferred_forms: ['spray', 'jato', 'nasal', 'hipertonico'],
          avoid_terms: ['nafazolina', 'oximetazolina'],
          why_recommended: 'Desentope e limpa as narinas sem viciar, sem efeito rebote e seguro para hipertensos e gestantes.',
          dosage_tip: 'Aplicar em cada narina várias vezes ao dia.',
          caution: 'Primeira escolha segura para qualquer perfil.'
        },
        {
          active_ingredient: 'Loratadina / Desloratadina / Fexofenadina',
          therapeutic_role: 'Antialérgico para rinite (não dá sono)',
          search_terms: ['loratadina', 'desloratadina', 'fexofenadina', 'allegra', 'claritin', 'desalex', 'loralerg'],
          preferred_forms: profile.isCrianca ? ['xarope'] : ['comprimido'],
          avoid_terms: [],
          why_recommended: 'Alivia espirros, coriza e coceira nasal da rinite alérgica sem causar sonolência.',
          dosage_tip: '1 comprimido (ou dose pediátrica) 1x ao dia.',
          caution: 'Seguro para quem precisa trabalhar/dirigir.'
        }
      ];

      if (!avoidVaso) {
        candidates.push({
          active_ingredient: 'Oximetazolina / Nafazolina Nasal (uso curto)',
          therapeutic_role: 'Descongestionante nasal de alívio rápido',
          search_terms: ['afrin', 'oximetazolina', 'neosoro', 'naridrin', 'atrovent_none'],
          preferred_forms: ['spray', 'gotas'],
          avoid_terms: [],
          why_recommended: 'Desentope o nariz rapidamente em crises agudas de congestão.',
          dosage_tip: 'Usar por no MÁXIMO 3 a 5 dias seguidos.',
          caution: 'Não usar por mais de 5 dias (causa efeito rebote/vício nasal). Evitar em hipertensos.'
        });
      }

      return {
        red_flag: profile.hasRedFlagAnswer,
        red_flag_message: profile.hasRedFlagAnswer
          ? 'Dor facial intensa com febre alta pode indicar sinusite bacteriana — orientar avaliação médica.'
          : '',
        clinical_summary: `Congestão nasal / rinite em ${profile.isCrianca ? 'criança' : 'adulto'}${avoidVaso ? ' (priorizando opções sem vasoconstritor)' : ''}.`,
        pharmacist_guidance: [
          'A lavagem nasal com soro fisiológico é o método mais seguro e eficaz para desentupir sem viciar.',
          'Se levar descongestionante tópico (Afrin/Neosoro), reforçar uso máximo de 3 a 5 dias.',
          'Manter ambiente arejado e longe de poeira/ácaros.'
        ],
        candidates: applyProfileModifiers(candidates, profile),
        complementary_candidates: []
      };
    }
  },

  dor_cabeca: {
    questions: [
      {
        question: 'Para quem é o medicamento?',
        hint: 'Define dosagem e segurança (gestantes têm restrição a vários analgésicos).',
        options: ['Adulto (12+ anos)', 'Criança (2 a 12 anos)', 'Idoso (60+)', 'Gestante / Lactante']
      },
      {
        question: 'Como é essa dor de cabeça?',
        hint: 'Diferencia dor tensional comum de enxaqueca ou sinal de alerta.',
        options: [
          'Dor comum / tensão / cansaço',
          'Enxaqueca (latejante, incômodo com luz/barulho)',
          'Com dor muscular no pescoço/ombros',
          'Dor súbita "a pior da vida", visão turva, febre/rigidez na nuca ou após pancada'
        ]
      },
      {
        question: 'Possui alguma alergia ou condição importante?',
        hint: 'Evita dipirona em alérgicos ou cafeína/AINEs em hipertensos e gastrite.',
        options: [
          'Sem restrições / alergias',
          'Alergia à Dipirona',
          'Tem gastrite / estômago sensível',
          'Hipertenso (pressão alta)'
        ]
      }
    ],
    recommend(profile) {
      if (profile.hasRedFlagAnswer || profile.allAnswers.includes('pior da vida') || profile.allAnswers.includes('pancada')) {
        return {
          red_flag: true,
          red_flag_message: 'Dor de cabeça súbita muito intensa, após trauma/pancada, com visão turva ou febre/rigidez na nuca é sinal de urgência médica (UPA/Pronto-Socorro).',
          clinical_summary: 'Sinal de alerta neurológico em cefaleia — encaminhamento médico imediato.',
          pharmacist_guidance: ['Orientar atendimento médico de urgência imediatamente.'],
          candidates: [],
          complementary_candidates: []
        };
      }

      const allergicDipirona = profile.allAnswers.includes('alergia a dipirona');
      const isMigraine = profile.allAnswers.includes('enxaqueca');
      const candidates = [];

      if (!allergicDipirona && !profile.isGestante) {
        if (isMigraine && !profile.isCrianca) {
          candidates.push({
            active_ingredient: 'Dipirona + Isometepteno + Cafeína',
            therapeutic_role: 'Analgésico específico para enxaqueca (MIP)',
            search_terms: ['neosaldina', 'isometepteno', 'neosa', 'dipirona cafeina', 'dorflex'],
            preferred_forms: ['dragea', 'comprimido', 'gotas'],
            avoid_terms: [],
            why_recommended: 'Combinação clássica de ação rápida para crises de enxaqueca e cefaleia vascular.',
            dosage_tip: 'Adultos: 1 a 2 drágeas a cada 6h (máx. 8/dia).',
            caution: 'Contém cafeína — cautela em hipertensos descompensados.'
          });
        }
        candidates.push({
          active_ingredient: 'Dipirona Monoidratada',
          therapeutic_role: 'Analgésico de ação rápida (MIP)',
          search_terms: ['dipirona', 'novalgina', 'anador', 'maxalgina'],
          preferred_forms: profile.isCrianca ? ['gotas', 'solucao'] : ['comprimido', '1g', '500'],
          avoid_terms: [],
          why_recommended: 'Alívio rápido e eficaz para dor de cabeça comum sem irritar o estômago.',
          dosage_tip: profile.isCrianca ? 'Gotas conforme peso.' : 'Adultos: 500 mg a 1 g a cada 6h se necessário.',
          caution: 'Contraindicada para alérgicos à dipirona.'
        });
      }

      candidates.push({
        active_ingredient: 'Paracetamol',
        therapeutic_role: 'Analgésico seguro (inclusive gestantes e gastrite)',
        search_terms: ['paracetamol', 'tylenol', 'doricin'],
        preferred_forms: profile.isCrianca ? ['gotas'] : ['comprimido', '750', '500'],
        avoid_terms: [],
        why_recommended: 'Seguro para quem tem gastrite, alergia à dipirona ou gestação.',
        dosage_tip: 'Adultos: 500 a 750 mg a cada 6h (máx. 4g/dia).',
        caution: 'Não associar com álcool ou outros produtos contendo paracetamol.'
      });

      if (!profile.isGastrite && !profile.isGestante) {
        candidates.push({
          active_ingredient: 'Ibuprofeno',
          therapeutic_role: 'Analgésico e anti-inflamatório (MIP)',
          search_terms: ['ibuprofeno', 'advil', 'alivium'],
          preferred_forms: profile.isCrianca ? ['gotas'] : ['capsula', 'comprimido', '400'],
          avoid_terms: [],
          why_recommended: 'Excelente opção para dor de cabeça tensional ou enxaqueca leve.',
          dosage_tip: 'Adultos: 400 mg a cada 6–8h após alimentação.',
          caution: 'Evitar em gastrite/úlcera ou suspeita de dengue.'
        });
      }

      return {
        red_flag: false,
        red_flag_message: '',
        clinical_summary: `${isMigraine ? 'Enxaqueca' : 'Dor de cabeça comum'} em ${profile.isCrianca ? 'criança' : profile.isGestante ? 'gestante' : 'adulto'}.`,
        pharmacist_guidance: [
          'Beber um copo de água e descansar em local tranquilo potencializa o efeito.',
          'Se dores de cabeça forem frequentes (várias vezes na semana), orientar avaliação médica para evitar cefaleia por abuso de analgésicos.'
        ],
        candidates: applyProfileModifiers(candidates, profile),
        complementary_candidates: []
      };
    }
  },

  febre_dor_corpo: {
    questions: [
      {
        question: 'Para quem é o medicamento?',
        hint: 'Define a dose e segurança (bebês < 3 meses com febre precisam de médico urgente).',
        options: ['Adulto (12+ anos)', 'Criança (2 a 12 anos)', 'Idoso (60+)', 'Gestante / Lactante', 'Bebê (menor de 2 anos)']
      },
      {
        question: 'Há quanto tempo está com febre e qual a intensidade?',
        hint: 'Febre persistente > 3 dias ou manchas vermelhas exigem atenção (dengue/infecção).',
        options: [
          'Começou hoje / febre baixa ou moderada',
          'Dor no corpo e mal-estar sem febre alta',
          'Suspeita de dengue / virose com dor atrás dos olhos',
          'Febre alta (>39°C) há mais de 3 dias ou falta de ar'
        ]
      },
      {
        question: 'Existe alergia à dipirona ou problema no estômago?',
        hint: 'Garante escolha segura do antitérmico.',
        options: ['Sem alergias / restrições', 'Alergia à Dipirona', 'Tem gastrite / úlcera']
      }
    ],
    recommend(profile) {
      const suspectedDengue = profile.allAnswers.includes('dengue');
      const allergicDipirona = profile.allAnswers.includes('alergia a dipirona');
      const candidates = [];

      if (!allergicDipirona && !profile.isGestante) {
        candidates.push({
          active_ingredient: 'Dipirona Monoidratada',
          therapeutic_role: 'Antitérmico e analgésico potente (MIP)',
          search_terms: ['dipirona', 'novalgina', 'anador'],
          preferred_forms: profile.isCrianca || profile.isBebe ? ['gotas', 'solucao'] : ['comprimido', '1g', '500', 'gotas'],
          avoid_terms: [],
          why_recommended: 'Excelente controle de febre e dor no corpo — seguro inclusive em casos suspeitos de dengue.',
          dosage_tip: 'Conforme peso/idade na bula, a cada 6h se necessário.',
          caution: 'Não usar em caso de alergia à dipirona.'
        });
      }

      candidates.push({
        active_ingredient: 'Paracetamol',
        therapeutic_role: 'Antitérmico e analgésico seguro (MIP)',
        search_terms: ['paracetamol', 'tylenol'],
        preferred_forms: profile.isCrianca || profile.isBebe ? ['gotas', 'suspensao'] : ['comprimido', '750', '500'],
        avoid_terms: [],
        why_recommended: 'Primeira escolha para gestantes, alérgicos à dipirona e suspeita de dengue.',
        dosage_tip: 'A cada 6h conforme peso/idade na bula.',
        caution: 'Respeitar limite máximo diário.'
      });

      if (!suspectedDengue && !profile.isGastrite && !profile.isGestante && !profile.isBebe) {
        candidates.push({
          active_ingredient: 'Ibuprofeno',
          therapeutic_role: 'Antitérmico e anti-inflamatório (MIP)',
          search_terms: ['ibuprofeno', 'alivium', 'advil'],
          preferred_forms: profile.isCrianca ? ['gotas', 'suspensao'] : ['comprimido', '400'],
          avoid_terms: [],
          why_recommended: 'Reduz febre e dores musculares/articulares.',
          dosage_tip: 'A cada 6–8h após alimentação.',
          caution: 'NUNCA usar em suspeita de dengue.'
        });
      }

      return {
        red_flag: profile.hasRedFlagAnswer || profile.isBebe,
        red_flag_message: profile.isBebe
          ? 'Febre em bebês pequenos exige avaliação pediátrica. Oriente acompanhamento médico.'
          : profile.hasRedFlagAnswer
          ? 'Febre alta > 3 dias ou falta de ar exige avaliação médica/UPA.'
          : '',
        clinical_summary: `Febre / dor no corpo${suspectedDengue ? ' (com cautela para suspeita de dengue — sem AINEs)' : ''}.`,
        pharmacist_guidance: [
          'Manter hidratação intensa (água, soro de reidratação oral).',
          suspectedDengue
            ? 'ATENÇÃO: Em suspeita de dengue, evitar AAS, Ibuprofeno, Nimesulida e Diclofenaco.'
            : 'Banho morno e roupas leves auxiliam a baixar a febre.',
          'Se a febre persistir por mais de 72h, procurar atendimento médico.'
        ],
        candidates: applyProfileModifiers(candidates, profile),
        complementary_candidates: [
          {
            active_ingredient: 'Sais de Reidratação Oral / Termômetro',
            therapeutic_role: 'Hidratação e monitoramento',
            search_terms: ['reidrat', 'pedialyte', 'soro oral', 'floralyte', 'termometro'],
            preferred_forms: ['sache', 'solucao'],
            avoid_terms: [],
            why_recommended: 'A febre desidrata rapidamente; repor eletrólitos ajuda na recuperação.',
            dosage_tip: 'Oferecer em pequenos goles ao longo do dia.',
            caution: ''
          }
        ]
      };
    }
  },

  dor_muscular: {
    questions: [
      {
        question: 'Qual a causa ou localização da dor?',
        hint: 'Separa contratura/tensão muscular de pancada/entorse ou dor lombar.',
        options: [
          'Tensão / contratura muscular / torcicolo',
          'Dor nas costas / lombar',
          'Pancada, contusão ou esforço físico (academia)',
          'Dor muito forte com formigamento nas pernas ou após acidente grave'
        ]
      },
      {
        question: 'Qual formato o cliente prefere e tem alguma restrição?',
        hint: 'Gastrite e pressão alta pedem cautela com anti-inflamatórios orais (preferir tópico).',
        options: [
          'Comprimido (pode relaxante muscular)',
          'Pomada / gel / spray tópico (uso local)',
          'Tem gastrite ou hipertensão (evitar AINE oral)',
          'Precisa trabalhar / não pode dar sono'
        ]
      }
    ],
    recommend(profile) {
      const avoidOralAine = profile.isGastrite || profile.isHipertenso || profile.isGestante;
      const candidates = [];

      if (!profile.wantsTopical) {
        if (!profile.wantsNoSleep) {
          candidates.push({
            active_ingredient: 'Dipirona + Orfenadrina + Cafeína (Relaxante Muscular)',
            therapeutic_role: 'Analgésico + Relaxante Muscular (MIP)',
            search_terms: ['dorflex', 'orfenadrina', 'mioflex', 'nevralgex', 'sedilax'],
            preferred_forms: ['comprimido'],
            avoid_terms: [],
            why_recommended: 'Alivia contratura muscular, torcicolo e dor nas costas rapidamente.',
            dosage_tip: 'Adultos: 1 a 2 comprimidos 3 a 4x ao dia.',
            caution: 'Pode causar leve sonolência em pessoas sensíveis.'
          });
        }
        if (!avoidOralAine) {
          candidates.push({
            active_ingredient: 'Ibuprofeno / Diclofenaco / Nimesulida',
            therapeutic_role: 'Anti-inflamatório para dor muscular/articular',
            search_terms: ['ibuprofeno', 'advil', 'diclofenaco', 'cataflam', 'voltaren', 'nimesulida'],
            preferred_forms: ['comprimido', 'capsula'],
            avoid_terms: ['gel', 'pomada'],
            why_recommended: 'Reduz a inflamação muscular e a dor localizada.',
            dosage_tip: 'Tomar após alimentação conforme bula.',
            caution: 'Anti-inflamatórios orais (diclofenaco/nimesulida) exigem orientação farmacêutica e cautela em gastrite/hipertensão.',
            requires_guidance: true
          });
        }
      }

      candidates.push({
        active_ingredient: 'Diclofenaco Gel / Salicilato de Metila / Arnica (Uso Tópico)',
        therapeutic_role: 'Anti-inflamatório / analgésico local (sem agredir estômago)',
        search_terms: ['cataflampro', 'diclofenaco gel', 'gelol', 'salompas', 'salonpas', 'biofenac', 'arnica', 'calminex'],
        preferred_forms: ['gel', 'spray', 'adesivo', 'pomada', 'aerossol'],
        avoid_terms: [],
        why_recommended: 'Atua diretamente no local da dor sem sobrecarregar o estômago.',
        dosage_tip: 'Aplicar na região dolorida 3 a 4x ao dia.',
        caution: 'Não aplicar sobre pele ferida ou machucada.'
      });

      return {
        red_flag: profile.hasRedFlagAnswer || profile.allAnswers.includes('formigamento'),
        red_flag_message: profile.hasRedFlagAnswer || profile.allAnswers.includes('formigamento')
          ? 'Dor lombar com formigamento/perda de força nas pernas ou após acidente grave exige avaliação médica.'
          : '',
        clinical_summary: `Dor muscular / contusão${avoidOralAine ? ' (priorizando uso tópico/relaxante seguro)' : ''}.`,
        pharmacist_guidance: [
          'Para pancadas recentes (primeiras 48h): compressa fria/gelo. Para tensão/contratura: compressa morna.',
          'Associar comprimido + gel/adesivo tópico costuma dar alívio muito mais rápido.'
        ],
        candidates: applyProfileModifiers(candidates, profile),
        complementary_candidates: [
          {
            active_ingredient: 'Adesivo / Spray Analgésico (Salonpas / Gelol)',
            therapeutic_role: 'Alívio local prolongado',
            search_terms: ['salonpas', 'gelol', 'emplastro', 'calminex'],
            preferred_forms: ['adesivo', 'spray', 'pomada'],
            avoid_terms: [],
            why_recommended: 'Complemento prático para alívio localizado ao longo do dia.',
            dosage_tip: 'Aplicar sobre a pele limpa e seca.',
            caution: ''
          }
        ]
      };
    }
  },

  azia_estomago: {
    questions: [
      {
        question: 'Qual o principal sintoma gástrico?',
        hint: 'Separa azia/queimação imediata, má digestão/empachamento ou refluxo frequente.',
        options: [
          'Azia / queimação imediata após comer',
          'Má digestão / estômago pesado / gases',
          'Refluxo / queimação frequente (vários dias)',
          'Dor muito forte, vômito com sangue ou fezes escuras'
        ]
      },
      {
        question: 'O paciente é hipertenso (evitar sódio) ou gestante?',
        hint: 'Bicarbonato/sal de frutas tem muito sódio e deve ser evitado por hipertensos!',
        options: [
          'Saudável / sem restrições',
          'Hipertenso (evitar sódio/sal de frutas)',
          'Gestante / Lactante',
          'Prefere líquido/pastilha de ação imediata'
        ]
      }
    ],
    recommend(profile) {
      if (profile.hasRedFlagAnswer || profile.allAnswers.includes('sangue')) {
        return {
          red_flag: true,
          red_flag_message: 'Vômito com sangue, fezes escuras ou dor abdominal intensa exigem avaliação médica urgente.',
          clinical_summary: 'Sinal de alerta gástrico — orientar atendimento médico.',
          pharmacist_guidance: ['Procurar avaliação médica imediatamente.'],
          candidates: [],
          complementary_candidates: []
        };
      }

      const isDigestion = profile.allAnswers.includes('ma digestao') || profile.allAnswers.includes('gases');
      const isFrequent = profile.allAnswers.includes('frequente') || profile.allAnswers.includes('refluxo');
      const candidates = [];

      candidates.push({
        active_ingredient: 'Hidróxido de Alumínio + Magnésio + Simeticona',
        therapeutic_role: 'Antiácido e antiflatulento (alívio imediato, baixo sódio)',
        search_terms: ['mylanta', 'hidroxido de aluminio', 'pepsamar', 'kolantyl', 'gaviscon', 'alginato', 'estomagel'],
        preferred_forms: ['suspensao', 'liquido', 'mastigavel'],
        avoid_terms: [],
        why_recommended: 'Neutraliza o ácido na hora e protege a mucosa; opção segura inclusive para hipertensos e gestantes.',
        dosage_tip: 'Tomar 10 a 20 mL (ou 1–2 comprimidos mastigáveis) 1h após refeições e ao deitar.',
        caution: 'Dar intervalo de 2h de outros medicamentos contínuos.'
      });

      if (!profile.isHipertenso && !profile.isGestante) {
        candidates.push({
          active_ingredient: 'Bicarbonato de Sódio / Sal de Frutas / Boldo',
          therapeutic_role: 'Alívio rápido de azia e má digestão pontual (MIP)',
          search_terms: ['eno', 'estomazil', 'sonrisal', 'epocler', 'figatil', 'engov'],
          preferred_forms: ['po', 'efervescente', 'flaconete', 'sache'],
          avoid_terms: [],
          why_recommended: 'Ação efervescente muito rápida para desconforto após refeições pesadas.',
          dosage_tip: 'Dissolver em água e tomar logo após efervescência.',
          caution: 'Alto teor de sódio — evitar em hipertensos e renais.'
        });
      }

      if (isFrequent && !profile.isGestante) {
        candidates.push({
          active_ingredient: 'Omeprazol / Pantoprazol / Esomeprazol 20mg',
          therapeutic_role: 'Inibidor de ácido gástrico (controle prolongado)',
          search_terms: ['omeprazol', 'pantoprazol', 'esomeprazol', 'prazol'],
          preferred_forms: ['capsula', 'comprimido', '20mg'],
          avoid_terms: [],
          why_recommended: 'Reduz a produção de ácido por 24h em quadros de azia/refluxo recorrente.',
          dosage_tip: '1 cápsula em jejum, 30 minutos antes do café da manhã.',
          caution: 'Uso prolongado (>14 dias) requer avaliação médica.',
          requires_guidance: true
        });
      }

      if (isDigestion) {
        candidates.unshift({
          active_ingredient: 'Simeticona (Gases / Estufamento)',
          therapeutic_role: 'Antiflatulento (alivia gases e estufamento)',
          search_terms: ['simeticona', 'luftal', 'flagass', 'dimeticona'],
          preferred_forms: ['gotas', 'capsula', 'comprimido'],
          avoid_terms: [],
          why_recommended: 'Rompe as bolhas de gases aliviando cólica e sensação de barriga estufada.',
          dosage_tip: 'Conforme apresentação (gotas ou cápsula gelatinosa até 4x/dia).',
          caution: 'Muito seguro — não é absorvido pelo organismo.'
        });
      }

      return {
        red_flag: false,
        red_flag_message: '',
        clinical_summary: `Desconforto gástrico (${isDigestion ? 'má digestão/gases' : 'azia/queimação'})${profile.isHipertenso ? ' — evitando sódio' : ''}.`,
        pharmacist_guidance: [
          'Evitar deitar logo após comer (aguardar pelo menos 2 horas).',
          'Reduzir café, frituras, refrigerantes e alimentos muito condimentados durante a crise.'
        ],
        candidates: applyProfileModifiers(candidates, profile),
        complementary_candidates: [
          {
            active_ingredient: 'Simeticona / Probiótico Digestivo',
            therapeutic_role: 'Conforto abdominal complementar',
            search_terms: ['simeticona', 'luftal', 'epocler'],
            preferred_forms: ['capsula', 'gotas', 'flaconete'],
            avoid_terms: [],
            why_recommended: 'Ajuda quando há sensação de estufamento junto com a azia.',
            dosage_tip: 'Conforme bula.',
            caution: ''
          }
        ]
      };
    }
  },

  diarreia_colica: {
    questions: [
      {
        question: 'Para quem é o medicamento?',
        hint: 'Crianças e idosos desidratam mais rápido — hidratação é prioridade.',
        options: ['Adulto (12+ anos)', 'Criança (2 a 12 anos)', 'Idoso (60+)', 'Gestante / Lactante']
      },
      {
        question: 'Há sinais de alerta ou cólicas associadas?',
        hint: 'Sangue nas fezes ou febre alta exigem médico e proíbem prender o intestino.',
        options: [
          'Diarreia aguda simples (sem febre alta e sem sangue)',
          'Diarreia com muita cólica / dor na barriga',
          'Após uso de antibiótico ou comida pesada',
          'Sangue nas fezes, febre alta ou sinais de desidratação forte'
        ]
      }
    ],
    recommend(profile) {
      if (profile.hasRedFlagAnswer || profile.allAnswers.includes('sangue')) {
        return {
          red_flag: true,
          red_flag_message: 'Diarreia com sangue, febre alta ou desidratação intensa exige avaliação médica. Não usar remédios para travar o intestino (como loperamida).',
          clinical_summary: 'Sinal de alerta em diarreia — foco em reidratação oral e avaliação médica.',
          pharmacist_guidance: [
            'Priorizar Soro de Reidratação Oral imediatamente.',
            'Encaminhar para avaliação médica.'
          ],
          candidates: [
            {
              active_ingredient: 'Sais de Reidratação Oral',
              therapeutic_role: 'Prevenção de desidratação (essencial)',
              search_terms: ['reidrat', 'pedialyte', 'floralyte', 'soro oral', 'hidraplex'],
              preferred_forms: ['sache', 'solucao'],
              avoid_terms: [],
              why_recommended: 'Repõe água e sais minerais perdidos com segurança.',
              dosage_tip: 'Beber após cada evacuação líquida.',
              caution: 'Procurar médico.'
            }
          ],
          complementary_candidates: []
        };
      }

      const hasColic = profile.allAnswers.includes('colica') || profile.allAnswers.includes('dor na barriga');
      const candidates = [
        {
          active_ingredient: 'Saccharomyces boulardii / Probiótico (Floratil / Repoflor)',
          therapeutic_role: 'Restaurador da flora intestinal (MIP)',
          search_terms: ['floratil', 'repoflor', 'enterogermina', 'saccharomyces', 'probiotico', 'floranew', '205'],
          preferred_forms: profile.isCrianca ? ['po', 'sache', 'flaconete'] : ['capsula', 'flaconete', 'sache'],
          avoid_terms: [],
          why_recommended: 'Reequilibra a flora intestinal e reduz a duração da diarreia com segurança.',
          dosage_tip: '1 a 2 doses ao dia por 3 a 5 dias.',
          caution: 'Não misturar com líquidos quentes ou álcool.'
        },
        {
          active_ingredient: 'Sais de Reidratação Oral',
          therapeutic_role: 'Hidratação e reposição de eletrólitos',
          search_terms: ['reidrat', 'pedialyte', 'floralyte', 'soro oral', 'hidraplex', 'soro reidratacao'],
          preferred_forms: ['sache', 'solucao'],
          avoid_terms: [],
          why_recommended: 'Evita fraqueza e desidratação durante episódios de diarreia.',
          dosage_tip: 'Tomar em pequenos goles após cada evacuação.',
          caution: 'Fundamental especialmente em crianças e idosos.'
        }
      ];

      if (hasColic) {
        candidates.push({
          active_ingredient: 'Butilbrometo de Escopolamina (Buscopan)',
          therapeutic_role: 'Antiespasmódico para cólica abdominal (MIP)',
          search_terms: ['buscopan', 'escopolamina', 'hioscina', 'buscoduo', 'tropinal'],
          preferred_forms: profile.isCrianca ? ['gotas'] : ['dragea', 'comprimido', 'gotas'],
          avoid_terms: [],
          why_recommended: 'Relaxa a musculatura intestinal aliviando as cólicas abdominais.',
          dosage_tip: 'Adultos: 1 a 2 drágeas até 3–5x ao dia conforme dor.',
          caution: 'Evitar em glaucoma ou obstrução intestinal.'
        });
      }

      return {
        red_flag: false,
        red_flag_message: '',
        clinical_summary: `Diarreia aguda simples${hasColic ? ' com cólica abdominal' : ''} — foco em probiótico + reidratação.`,
        pharmacist_guidance: [
          'Alimentação leve (arroz, frango, maçã, banana, bolacha água e sal) e evitar leite/frituras.',
          'Hidratação é o passo mais importante: beber água e soro oral frequentemente.'
        ],
        candidates: applyProfileModifiers(candidates, profile),
        complementary_candidates: []
      };
    }
  },

  nausea_enjoo: {
    questions: [
      {
        question: 'Qual a causa provável do enjoo?',
        hint: 'Enjoo de viagem/movimento, má digestão ou gestação têm escolhas diferentes.',
        options: [
          'Enjoo de viagem / carro / labirintite',
          'Enjoo por má digestão / comida pesada',
          'Gestante com enjoo',
          'Vômitos intensos há mais de 24h ou sangue'
        ]
      },
      {
        question: 'Pode causar sonolência ou precisa ficar acordado?',
        hint: 'Dimenidrinato (Dramin) costuma dar sono.',
        options: ['Pode dar sono (sem problema)', 'Precisa evitar sonolência']
      }
    ],
    recommend(profile) {
      if (profile.hasRedFlagAnswer) {
        return {
          red_flag: true,
          red_flag_message: 'Vômitos persistentes sem conseguir reter líquidos ou com sangue exigem avaliação médica/UPA.',
          clinical_summary: 'Sinal de alerta em vômitos — orientar atendimento médico.',
          pharmacist_guidance: ['Orientar avaliação médica para evitar desidratação grave.'],
          candidates: [],
          complementary_candidates: []
        };
      }

      const candidates = [
        {
          active_ingredient: 'Dimenidrinato + Piridoxina (Dramin B6)',
          therapeutic_role: 'Antiemético para enjoo, náusea e viagem (MIP)',
          search_terms: ['dramin', 'dimenidrinato', 'nausedron_none', 'dramavit'],
          preferred_forms: ['comprimido', 'gotas', 'capsula'],
          avoid_terms: [],
          why_recommended: 'Eficaz contra náuseas, vômitos e enjoos de movimento/viagem.',
          dosage_tip: 'Adultos: 1 comprimido a cada 4–6h (em viagem, 30 min antes).',
          caution: 'Pode causar sonolência — evitar dirigir.'
        },
        {
          active_ingredient: 'Bromoprida / Ondansetrona',
          therapeutic_role: 'Antiemético (baixo efeito de sono)',
          search_terms: ['bromoprida', 'digesan', 'ondansetrona', 'vonau', 'plasil'],
          preferred_forms: ['comprimido', 'orodispersivel', 'gotas'],
          avoid_terms: [],
          why_recommended: 'Alivia náusea e melhora o esvaziamento gástrico com menor sonolência.',
          dosage_tip: 'Conforme orientação de bula.',
          caution: 'Medicamento tarjado — requer orientação farmacêutica/prescrição.',
          requires_guidance: true
        }
      ];

      return {
        red_flag: false,
        red_flag_message: '',
        clinical_summary: 'Náusea / enjoo leve a moderado.',
        pharmacist_guidance: [
          'Ingerir líquidos frios em pequenos goles e evitar alimentos gordurosos.',
          'Em caso de gestação, confirmar liberação do obstetra antes de usar qualquer medicamento.'
        ],
        candidates: applyProfileModifiers(candidates, profile),
        complementary_candidates: [
          {
            active_ingredient: 'Sais de Reidratação Oral',
            therapeutic_role: 'Reposição de líquidos',
            search_terms: ['reidrat', 'pedialyte', 'floralyte'],
            preferred_forms: ['sache', 'solucao'],
            avoid_terms: [],
            why_recommended: 'Previne desidratação após episódios de vômito.',
            dosage_tip: 'Pequenos goles gelados.',
            caution: ''
          }
        ]
      };
    }
  },

  constipacao: {
    questions: [
      {
        question: 'Para quem é e há quanto tempo o intestino está preso?',
        hint: 'Define se precisa de fibras/osmótico suave ou ação mais rápida.',
        options: [
          'Adulto — 2 a 4 dias preso (precisa de alívio rápido)',
          'Adulto — intestino preso frequente (uso mais suave)',
          'Criança ou Idoso',
          'Dor abdominal muito forte, vômitos ou mais de 7 dias sem evacuar'
        ]
      }
    ],
    recommend(profile) {
      if (profile.hasRedFlagAnswer) {
        return {
          red_flag: true,
          red_flag_message: 'Prisão de ventre prolongada com dor abdominal intensa ou vômitos requer avaliação médica para descartar obstrução intestinal.',
          clinical_summary: 'Sinal de alerta em constipação — orientar avaliação médica.',
          pharmacist_guidance: ['Não usar laxante estimulante forte sem avaliação médica.'],
          candidates: [],
          complementary_candidates: []
        };
      }

      const candidates = [
        {
          active_ingredient: 'Lactulose / Polietilenoglicol (Osmótico suave)',
          therapeutic_role: 'Laxante osmótico seguro (não agride o intestino)',
          search_terms: ['lactulose', 'lactulona', 'muvnlax', 'muvinlax', 'peg', 'farlac'],
          preferred_forms: ['xarope', 'sache', 'po'],
          avoid_terms: [],
          why_recommended: 'Amolece as fezes puxando água naturalmente; seguro para idosos, crianças e uso recorrente.',
          dosage_tip: 'Conforme bula — beber bastante água junto.',
          caution: 'Pode levar 24 a 48h para efeito pleno.'
        },
        {
          active_ingredient: 'Bisacodil / Picossulfato de Sódio (Laxante estimulante)',
          therapeutic_role: 'Alívio rápido noturno (MIP)',
          search_terms: ['dulcolax', 'bisacodil', 'guttalax', 'picossulfato', 'lacto purga', 'almeida prado'],
          preferred_forms: ['dragea', 'comprimido', 'gotas'],
          avoid_terms: [],
          why_recommended: 'Ação previsível em 6 a 12 horas (tomando à noite, age pela manhã).',
          dosage_tip: 'Tomar antes de dormir (uso pontual).',
          caution: 'Usar apenas pontualmente — uso diário contínuo pode causar dependência intestinal.'
        },
        {
          active_ingredient: 'Fibras / Psyllium (Metamucil / Fibermais)',
          therapeutic_role: 'Regulador intestinal natural',
          search_terms: ['metamucil', 'psyllium', 'fibermais', 'tamarine fibras', 'benefiber'],
          preferred_forms: ['po', 'sache', 'capsula'],
          avoid_terms: [],
          why_recommended: 'Aumenta o bolo fecal e regula o trânsito intestinal naturalmente.',
          dosage_tip: 'Misturar em água e beber bastante líquido ao longo do dia.',
          caution: 'Sem água suficiente, fibras podem ressecar ainda mais.'
        }
      ];

      return {
        red_flag: false,
        red_flag_message: '',
        clinical_summary: 'Constipação intestinal — opções suaves (osmótico/fibras) e alívio pontual rápido.',
        pharmacist_guidance: [
          'Aumentar consumo de água (mínimo 2L/dia) e alimentos ricos em fibras (mamão, ameixa, aveia).',
          'Evitar uso contínuo de laxantes estimulantes sem orientação médica.'
        ],
        candidates: applyProfileModifiers(candidates, profile),
        complementary_candidates: []
      };
    }
  },

  alergia_pele: {
    questions: [
      {
        question: 'Qual o tipo de reação na pele?',
        hint: 'Separa alergia/picada local de reação alérgica sistêmica grave.',
        options: [
          'Coceira, vermelhidão ou placas de alergia (urticária leve)',
          'Picada de inseto / coceira localizada',
          'Pele irritada / assadura / ressecamento',
          'Inchaço nos lábios/olhos/garganta ou falta de ar'
        ]
      },
      {
        question: 'Prefere comprimido, pomada/creme ou ambos? Precisa evitar sono?',
        hint: 'Antialérgicos de 2ª geração não causam sonolência.',
        options: [
          'Comprimido que não dê sono',
          'Pomada / creme tópico para passar no local',
          'Comprimido + pomada para alívio completo',
          'Criança (prefere xarope ou creme)'
        ]
      }
    ],
    recommend(profile) {
      if (profile.hasRedFlagAnswer || profile.allAnswers.includes('labios') || profile.allAnswers.includes('garganta')) {
        return {
          red_flag: true,
          red_flag_message: 'Inchaço nos lábios, olhos, língua/garganta ou falta de ar são sinais de reação alérgica grave (anafilaxia). Encaminhar IMEDIATAMENTE ao pronto-socorro/UPA!',
          clinical_summary: 'Suspeita de reação alérgica grave — urgência médica.',
          pharmacist_guidance: ['Acionar pronto-socorro / UPA imediatamente.'],
          candidates: [],
          complementary_candidates: []
        };
      }

      const candidates = [
        {
          active_ingredient: 'Loratadina / Desloratadina / Bilastina / Fexofenadina',
          therapeutic_role: 'Antialérgico oral de 2ª geração (não dá sono)',
          search_terms: ['loratadina', 'desloratadina', 'fexofenadina', 'allegra', 'claritin', 'desalex', 'histadin', 'alektos'],
          preferred_forms: profile.isCrianca ? ['xarope', 'solucao'] : ['comprimido'],
          avoid_terms: [],
          why_recommended: 'Controla coceira, urticária e vermelhidão alérgica por 24h sem causar sono.',
          dosage_tip: '1 dose ao dia.',
          caution: 'Seguro para atividades diárias.'
        },
        {
          active_ingredient: 'Dexametasona Creme / Hidrocortisona / Calamina (Tópico)',
          therapeutic_role: 'Alívio local de coceira e vermelhidão',
          search_terms: ['dexametasona creme', 'hidrocortisona', 'caladryl', 'pasta d agua', 'fernergan', 'prometazina creme', 'polaramine creme', 'bepantol'],
          preferred_forms: ['creme', 'pomada', 'locao', 'gel'],
          avoid_terms: [],
          why_recommended: 'Acalma a coceira e inflamação diretamente na área afetada.',
          dosage_tip: 'Aplicar camada fina 2 a 3x ao dia.',
          caution: 'Corticoides tópicos devem ser usados por curto período; evitar em feridas abertas ou infecções.',
          requires_guidance: true
        }
      ];

      return {
        red_flag: false,
        red_flag_message: '',
        clinical_summary: 'Alergia cutânea leve / picada de inseto — antialérgico oral + alívio tópico.',
        pharmacist_guidance: [
          'Evitar banhos muito quentes e sabonetes muito perfumados na região irritada.',
          'Se as manchas se espalharem rapidamente ou surgir inchaço no rosto, procurar pronto-socorro.'
        ],
        candidates: applyProfileModifiers(candidates, profile),
        complementary_candidates: []
      };
    }
  },

  colica_menstrual: {
    questions: [
      {
        question: 'Como está a intensidade da cólica e há alguma restrição?',
        hint: 'Permite escolher entre antiespasmódico específico ou anti-inflamatório.',
        options: [
          'Cólica leve a moderada (sem restrições)',
          'Cólica forte (precisa de alívio rápido)',
          'Tem gastrite / estômago sensível',
          'Alergia à dipirona'
        ]
      }
    ],
    recommend(profile) {
      const allergicDipirona = profile.allAnswers.includes('alergia a dipirona');
      const candidates = [];

      if (!profile.isGastrite) {
        candidates.push({
          active_ingredient: 'Ibuprofeno 400mg (Cápsula Líquida / Comprimido)',
          therapeutic_role: 'Anti-inflamatório de 1ª linha para cólica menstrual (MIP)',
          search_terms: ['buscofem', 'ibuprofeno', 'advil', 'alivium'],
          preferred_forms: ['capsula', '400', 'comprimido'],
          avoid_terms: ['infantil', 'gotas'],
          why_recommended: 'Inibe as prostaglandinas que causam a contração uterina, com ação rápida.',
          dosage_tip: '400 mg a cada 6–8h após alimentação.',
          caution: 'Tomar após refeição; evitar em gastrite/úlcera.'
        });
      }

      candidates.push({
        active_ingredient: 'Escopolamina + Dipirona / Paracetamol (Buscopan Composto / Buscoduo)',
        therapeutic_role: 'Antiespasmódico + Analgésico para cólica',
        search_terms: allergicDipirona ? ['buscoduo', 'buscopan', 'escopolamina'] : ['buscopan composto', 'buscoduo', 'buscopan', 'atroveran', 'tropinal'],
        preferred_forms: ['comprimido', 'dragea', 'gotas'],
        avoid_terms: [],
        why_recommended: 'Relaxa a musculatura uterina aliviando a dor em cólica sem agredir o estômago.',
        dosage_tip: '1 comprimido a cada 6–8h conforme dor.',
        caution: allergicDipirona ? 'Escolher versão sem dipirona (Buscopan simples ou Buscoduo).' : ''
      });

      return {
        red_flag: false,
        red_flag_message: '',
        clinical_summary: `Cólica menstrual${profile.isGastrite ? ' (com proteção gástrica / sem AINE)' : ''}.`,
        pharmacist_guidance: [
          'Bolsa de água morna no abdômen potencializa o relaxamento da musculatura.',
          'Se a cólica for incapacitante todos os meses, orientar acompanhamento ginecológico.'
        ],
        candidates: applyProfileModifiers(candidates, profile),
        complementary_candidates: []
      };
    }
  },

  afta_boca: {
    questions: [
      {
        question: 'Como estão as aftas?',
        hint: 'Define entre alívio anestésico/cicatrizante local ou avaliação médica.',
        options: [
          '1 ou poucas aftas doloridas (recentes)',
          'Várias aftas ou dor forte ao comer',
          'Afta que não cicatriza há mais de 14 dias'
        ]
      }
    ],
    recommend(profile) {
      const chronic = profile.allAnswers.includes('14 dias');
      const candidates = [
        {
          active_ingredient: 'Triancinolona Acetonida (Omcilon-A Orabase)',
          therapeutic_role: 'Pomada bucal cicatrizante e anti-inflamatória',
          search_terms: ['omcilon', 'triancinolona', 'mud oral', 'orabase'],
          preferred_forms: ['pomada', 'orabase'],
          avoid_terms: [],
          why_recommended: 'Forma película protetora sobre a afta, reduzindo inflamação e acelerando cicatrização.',
          dosage_tip: 'Aplicar pequena quantidade sem esfregar, preferencialmente após escovar os dentes e ao deitar.',
          caution: 'Uso tópico bucal por curto período.',
          requires_guidance: true
        },
        {
          active_ingredient: 'Bismuto / Lidocaína / Própolis (Bismujet / Gingilone / Spray)',
          therapeutic_role: 'Alívio anestésico e antisséptico imediato (MIP)',
          search_terms: ['bismujet', 'gingilone', 'albocresil', 'aftine', 'hexomedine', 'malvatricin', 'propolis'],
          preferred_forms: ['solucao', 'spray', 'pomada', 'gel'],
          avoid_terms: [],
          why_recommended: 'Alivia a ardência rapidamente antes das refeições.',
          dosage_tip: 'Aplicar diretamente na afta 2 a 4x ao dia.',
          caution: 'Evitar alimentos muito ácidos ou apimentados.'
        }
      ];

      return {
        red_flag: chronic,
        red_flag_message: chronic
          ? 'Lesão na boca que não cicatriza há mais de 14 dias deve ser avaliada por dentista ou médico.'
          : '',
        clinical_summary: 'Afta / lesão bucal leve — proteção local e alívio da dor.',
        pharmacist_guidance: [
          'Evitar frutas cítricas, refrigerantes e alimentos muito quentes ou condimentados.',
          'Manter higiene bucal suave com escova macia.'
        ],
        candidates: applyProfileModifiers(candidates, profile),
        complementary_candidates: []
      };
    }
  }
};

/**
 * Tenta resolver o passo da triagem instantaneamente (0ms) via árvore local.
 * Retorna `null` se o sintoma não estiver na árvore ou se houver pedido de refinamento livre complexo.
 */
function tryLocalTreeStep({ symptom, history = [], refinement = '' }) {
  const treeId = detectSymptomTreeId(symptom);
  if (!treeId || !TREES[treeId]) return null;

  // Se o balconista digitou um refinamento livre após a recomendação,
  // tentamos tratar refinamentos rápidos comuns localmente; se for muito específico, delegamos à IA.
  const normRef = normalizeText(refinement);
  const isSimpleRefinement =
    !normRef ||
    normRef.includes('pressa') ||
    normRef.includes('sem acucar') ||
    normRef.includes('diabet') ||
    normRef.includes('nao de sono') ||
    normRef.includes('sem sono') ||
    normRef.includes('comprimido') ||
    normRef.includes('xarope') ||
    normRef.includes('gotas') ||
    normRef.includes('barato') ||
    normRef.includes('econom') ||
    normRef.includes('generico');

  if (normRef && !isSimpleRefinement) {
    return null; // delega refinamento complexo à IA
  }

  const tree = TREES[treeId];
  const answeredCount = Array.isArray(history) ? history.length : 0;

  // Se ainda há perguntas na árvore e não houve pedido de pular/refinar
  if (!normRef && answeredCount < tree.questions.length) {
    const q = tree.questions[answeredCount];
    return {
      mode: 'LOCAL_TREE',
      status: 'question',
      step_number: answeredCount + 1,
      estimated_total_steps: tree.questions.length,
      red_flag: false,
      red_flag_message: '',
      question: q.question,
      hint: q.hint,
      options: q.options
    };
  }

  // Chegou na recomendação!
  const effectiveHistory = normRef
    ? [...history, { question: 'Refinamento', answer: refinement }]
    : history;
  const profile = parseProfile(effectiveHistory);
  const rec = tree.recommend(profile);

  return {
    mode: 'LOCAL_TREE',
    status: 'recommendation',
    red_flag: Boolean(rec.red_flag),
    red_flag_message: rec.red_flag_message || '',
    clinical_summary: rec.clinical_summary || '',
    pharmacist_guidance: rec.pharmacist_guidance || [],
    candidates: rec.candidates || [],
    complementary_candidates: rec.complementary_candidates || [],
    refinement_suggestions: [
      'Opção sem açúcar (diabético)',
      'Opção que não dê sono',
      'Prefere comprimido',
      'Prefere xarope / gotas',
      'Opção mais econômica / genérico'
    ]
  };
}

module.exports = {
  QUICK_SYMPTOMS,
  detectSymptomTreeId,
  tryLocalTreeStep
};
