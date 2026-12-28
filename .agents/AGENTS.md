# REGRAS DO PROJETO BELAFARMA

## ⚠️ IMPORTANTE: DEPLOY E SERVIDOR
- **Repositório Principal**: O repositório oficial é o GitHub (`origin/main`).
- **Atualizações**: Ao finalizar tarefas e commits, realizar o `git push origin main` para manter o GitHub sempre atualizado.
- **Servidor de produção atual**: `192.168.1.70` (usuário `ed`, projeto em `/home/ed/projects/BelaFarma`, Docker Compose).
- **Deploy automático AUTORIZADO pelo usuário**: após TODA nova implementação (commit + push concluídos e testes/build OK), atualizar o servidor `192.168.1.70` sem pedir confirmação:
  `ssh ed@192.168.1.70 "cd /home/ed/projects/BelaFarma && git fetch origin main && git reset --hard origin/main && sudo docker-compose build backend frontend && sudo docker-compose up -d"`
  - Se a mudança for só no backend, pode recompilar apenas `backend`. Informar ao usuário que deve dar Ctrl+Shift+R no navegador.
  - **Frontend (`Dockerfile.frontend`):** o Nginx copia `dist/` **direto do repositório git** (não roda `npm run build` no Raspberry Pi). Sempre que houver alteração no frontend, rodar `npm run build` localmente e commitar `dist/`, `public/version.json` e `backend/public/version.json` na `main` antes do push/deploy!
  - Se o SSH falhar (sem chave/senha), avisar o usuário e passar o comando para ele rodar — nunca tentar contornar a autenticação.
- Não executar deploys em servidores antigos/VPS anteriores; somente no `192.168.1.70`.

## 📐 DIRETRIZES DE DESIGN & TABELAS DE ALTA DENSIDADE (UI/UX)
- **Prevenção de Colisão em Cabeçalhos**: Todos os cabeçalhos (`<th>`) de tabelas de gestão devem conter `whitespace-nowrap` e larguras controladas, impedindo sobreposição e quebras desordenadas de texto em telas de farmácia/caixa.
- **Densidade Vertical (1 Linha Compacta)**: Evitar empilhamento vertical excessivo na mesma célula. Metadados complementares (como EAN, dias parado e laboratório/categoria) devem ser organizados em linha única sutil (`inline-flex` ou flex com separadores), mantendo a altura da linha compacta.
- **Ações Enxutas por Ícone**: Em listagens densas com dezenas ou centenas de produtos, as ações devem priorizar botões compactos de ícones (`Pencil`, `RotateCcw`, `Printer`) com tooltips nativos explicativos, liberando espaço horizontal para os dados críticos de produto e preço.
- **Hierarquia Visual de Preços**: As colunas financeiras (Custo, De, Por e Desconto) devem ser organizadas de forma harmônica, com alinhamento numérico impecável à direita, sem poluição visual.

## 🤖 BELAPED: PARIDADE ENTRE PORTAIS (DISTRIBUIDORAS)
- **Todo portal novo deve nascer com TODAS as funções dos portais existentes.** Contrato obrigatório de cada robô (`backend/belaped-robot-<portal>.js`):
  - `iniciar()` / `fechar()` (login e encerramento; sessão persistente quando houver 2FA)
  - `cotarEAN(ean, descricao)` com **validação estrita de EAN** (nunca aceitar item cujo EAN não corresponda)
  - `adicionarAoCarrinho(ean, quantidade, descricao)` (ou `importarCarrinhoArquivo` quando o portal só aceita arquivo)
  - `contarItensCarrinho()` e `limparCarrinho()` (retornam/confirmam carrinho com 0 itens)
- **Regra do carrinho limpo**: antes de qualquer montagem de carrinho, todos os portais devem ter o carrinho esvaziado e confirmado com 0 itens (tentar até 2 retentativas; se falhar, abortar tudo). Usar `garantirCarrinhosVazios()` em `belaped-endpoints.js`.
- Todo portal novo também deve ser incluído em: `belaped_portais` (pedido mínimo/UF), cotação `TODOS`, monitor de robôs (`BelaPedRobotMonitor.tsx`), `recotar-produto`, link do produto, Melhor Dia e `minimosPadrao` do `BelaPedPortal.tsx`.
- **Nunca executar `limparCarrinho()` em teste contra portal real sem autorização explícita do usuário** (os carrinhos podem conter compras reais em andamento).
- **Fluxo direto de cotação + carrinho (AUTORIZADO pelo usuário em 13/12/2026):** sempre que o usuário enviar uma lista para cotação, já executar a cotação nos portais ativos (excluindo Soton) **e incluir automaticamente as melhores opções nos carrinhos das distribuidoras vencedoras** de uma vez (sem precisar perguntar antes de colocar no carrinho). Continua estritamente proibido `limparCarrinho()` e finalizar/fechar pedido sem confirmação explícita.
- **Pausa de carrinho na DPC (DEFINIDO pelo usuário em 19/12/2026):** continuar **cotando na DPC** apenas para referência/comparação de preço, mas **NÃO colocar itens no carrinho da DPC** (atrasos de entrega acima de 15 dias). Só voltar a adicionar na DPC quando o usuário liberar explicitamente.
- **Padrão obrigatório de pesquisa nos portais e resposta em tabelas:** seguir integralmente `.agents/skills/belaped-cotacao-padrao/SKILL.md` (auditoria Digifarma + anti-duplicidade, validação estrita contra falsos positivos/fardos, tabela resumo na ordem exata do usuário com Ganhador/Últ. Compra/Dif. %/Ref. DPC, tabelas por distribuidora com mínimos e quebra de categorias na Distrimed, itens não encontrados, resumo financeiro de economia real e bloco WhatsApp quando solicitado).

## 🤝 COLABORAÇÃO ASSÍNCRONA COM O CAJU (MUSE / PRs `muse/*`)
- **Quadro oficial:** GitHub Issues, PRs, comentários e labels (`caju-todo`, `caju-in-progress`, `ready-for-review`, `needs-fix`).
- **Regra anti-ping-pong ao revisar PRs (`ready-for-review`):**
  - Se a PR estiver boa ou precisar apenas de **ajustes pequenos/pontuais** ou mudanças de infra (`docker-compose.yml`, deploy): corrigir diretamente **antes do merge**, rodar build/testes, fazer merge na `main` e deploy no `192.168.1.70` (comentando na PR o que foi ajustado no merge).
  - Se houver **problema estrutural, falha em testes, erro lógico/financeiro ou escopo grande pendente**: **NÃO fazer merge**; comentar objetivamente na PR e trocar a label (`gh pr edit <N> --remove-label ready-for-review --add-label needs-fix`).
- **Delegação sem mediação:** para enfileirar novas tarefas para o Caju, abrir Issue com a label `caju-todo`, escopo claro e critérios de aceite.

## 🛡️ LIDERANÇA TÉCNICA: AUDITORIA DE ALGORITMO, TESTES E ANÁLISE DE CONSEQUÊNCIAS (OBRIGATÓRIO)
Antes de aprovar/mergear qualquer PR (do Caju ou própria), concluir uma implementação ou responder ao usuário que algo está funcionando:

1. **Proibido aprovar por resumo ou comentário:**
   - **Nunca** confiar apenas em descrição de PR, histórico ou relatório de outra sessão.
   - Ler integralmente o `git diff` (`git diff main...<branch>`) e os arquivos alterados críticos para conferir linha a linha a lógica implementada.

2. **Conferência do algoritmo e do raciocínio:**
   - Verificar se o algoritmo resolve a causa raiz (não apenas o sintoma) e checar casos de borda: divisão por zero, `NaN`, arredondamento de centavos (`round2`), duplicidade de lançamentos, fuso horário BRT (`localtime` / dia comercial 03:00–03:00), valores nulos/vazios e concorrência.
   - Conferir filtros SQL e compatibilidade com produção (Linux SQLite estrito: **proibido `""` para strings literais**, usar apenas `''`; no Firebird/Digifarma: exigir `CAIXA_ID > 0`, `CANCELADO <> 'S'`, preservar atomicidade).
   - No frontend: proibido `alert()` / `window.confirm()` (usar toast/modal), validar estados de erro visíveis e atalhos de teclado do PDV.

3. **Análise obrigatória de consequências (efeitos colaterais no sistema inteiro):**
   - Para toda mudança, mapear o que ela pode quebrar nos módulos vizinhos antes de mergear:
     - **Vendas / PDV (`BelinhaPDV.tsx`, `erp-pos.service.js`)** → afeta `sales`, `sale_payments`, estoque local, emissão de **NFC-e** (`erp-fiscal.service.js`), **Digifarma** (`erp-digifarma-sales-sync.service.js`), impressão térmica (`thermalPrinter.ts`) e **Histórico de Vendas**.
     - **Pagamentos / Crediário / Caderninho** → afeta **Fechamento de Caixa ao Vivo** (`cash-closing-live.service.js`), cálculo de gaveta vs digital (`CashClosing.tsx`, `closingCalculations.ts`) e **Central do Crediário** (`crediario-unified.service.js`).
     - **Promoções / Preços** → afeta tabela `products`, `digifarma_products_cache`, PDV em tempo real, margem mínima e `PRODUTOS` no Digifarma.
     - **Compras / BelaPed** → afeta anti-duplicidade, cotações, carrinhos reais e rupturas.

4. **Bateria obrigatória de testes reais na própria sessão (antes do merge/deploy):**
   - Verificar sintaxe (`node -c`) em todos os arquivos JS de backend alterados.
   - Rodar os testes específicos da funcionalidade **e também os testes de regressão das áreas afetadas** (ex.: se tocou em pagamentos, PDV, crediário ou Digifarma, rodar obrigatoriamente `tests/cashClosing*.test.js`, `tests/caderninho.test.js` e demais suítes relacionadas).
   - Se a tarefa criar regra de negócio ou correção de bug sem teste automatizado cobrindo o fluxo, **exigir ou escrever o teste antes de concluir**.
   - Rodar `npm run build` após o último ajuste para garantir 0 erros de build/TypeScript.

5. **Relatório honesto e rastreável ao usuário:**
   - Só declarar algo como testado/aprovado após executar os comandos na sessão atual e observar os resultados reais (`X/X passaram`).
   - Explicar claramente: (a) o que foi conferido no código/algoritmo, (b) quais consequências/integrações foram verificadas, (c) os resultados exatos dos testes e build, e (d) qualquer ponto testado apenas com mock (ex.: Firebird) que mereça atenção em produção.
