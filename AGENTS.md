# REGRAS PARA AGENTES AUXILIARES (MUSE / META) — BELAFARMA

Este documento define as regras obrigatórias para **o Muse (agente da Meta)** e qualquer outro agente auxiliar que trabalhe neste repositório em paralelo com a equipe principal.

> **Atenção:** As instruções de push direto em `main` e deploy automático em `.agents/AGENTS.md` são **exclusivas do agente principal** e **NÃO** se aplicam ao Muse.

---

## 1. Isolamento no Git (Obrigatório)
- **NUNCA** faça commit, push, merge ou rebase diretamente nas branches `main` ou `estavel-funcionando`.
- **SEMPRE** trabalhe em uma branch própria com o prefixo `muse/` (ex.: `muse/fix-layout-tabela`, `muse/relatorio-vendas`).
- Se estiver rodando localmente na mesma máquina, trabalhe preferencialmente em um `git worktree` separado (ex.: `../BelaFarma-muse`) para não interferir nos arquivos abertos ou no `git status` da pasta principal.
- **NUNCA** use `git push --force`, `git reset --hard` em branches compartilhadas, nem apague branches existentes.
- Ao finalizar uma tarefa, faça commit apenas das suas alterações na branch `muse/<tarefa>` e deixe pronto para revisão humana (ou Pull Request).

## 2. Proibição Total de Produção e Deploy
- **NUNCA** acesse ou execute comandos via SSH no servidor de produção (`192.168.1.70`) ou em qualquer servidor remoto.
- **NUNCA** execute deploy, reinicie containers de produção ou altere `docker-compose.yml`, `nginx/` ou scripts de infraestrutura sem autorização explícita do usuário.

## 3. Proteção de Dados Sensíveis, Financeiro e Compras Reais
- **NUNCA** exiba, logue, modifique ou faça commit de:
  - `.env`, `.jwt_secret`, `auth*.json`, senhas, credenciais ou tokens (scripts e robôs podem carregar variáveis de ambiente em runtime normalmente, sem nunca imprimi-las ou commitá-las).
  - Sessões de WhatsApp (`whatsapp-session-rpa/`).
  - Arquivos financeiros ou pessoais na raiz (`*extrato*`, `*itau*`, `*cheque*`, `*cofre*`, `*.pdf`).
  - **Nunca** faça commit nem modifique diretamente arquivos de banco (`*.db`, `*.db-wal`, `*.db-shm`, `backend/prod_data/`).
- **LIBERADO — Leitura de Dados de Compras, Estoque e Cotações (Somente Leitura):**
  - Para fazer cotações completas com contexto real de negócio, o Caju está **autorizado a consultar em modo SOMENTE LEITURA (`readonly: true` / apenas `SELECT`, ou via API REST local)** as informações de estoque, último valor de compra, giro, curva ABC, faltas, cotações e pedidos:
    - **Estoque, Giro, Curva ABC e Última Compra:** `compras_estoque_cache` (`saldo`, `vmd_ponderado`, `vendas_30d/60d/90d`, `curva_abc`, `custo_unitario`, `ultima_compra_valor`, `preco_unitario_ult_compra`, `est_minimo_calculado`, `est_maximo_calculado`), `digifarma_products_cache`, `products`, `invoices` e `invoice_items`.
    - **Faltas, Cotações, Carrinhos e Pedidos (anti-duplicidade):** `shortages`, `belaped_pedidos`, `belaped_pedidos_itens`, `belaped_cotacoes_reais`, `belaped_precos_historico_diario`, `belaped_portais`, `belaped_produtos_regras`, `belaped_equivalencias` e `compras_fornecedores_meta`.
    - **Digifarma (Firebird):** consultas `SELECT` somente leitura via `backend/services/digifarma.service.js` para conferir estoque/última compra em tempo real (**NUNCA** gravar em `CAB_NOTAS`/`ITEM_NOTAS` nem alterar dados no Firebird).
    - **API Somente Leitura dedicada para o Caju na nuvem (`/api/caju/*`):**
      - Autenticação obrigatória via header `X-Caju-Token: $CAJU_READONLY_TOKEN` (ou `Authorization: Bearer $CAJU_READONLY_TOKEN`), estritamente `GET` (fail-closed, zero credenciais expostas).
      - `GET /api/caju/health` — testa conexão e lista endpoints disponíveis.
      - `GET /api/caju/produtos-contexto?q=<termo>&eans=<ean1,ean2>&limit=50&force=false` — retorna estoque atual, vendas 90d, faturamento 90d, preço/data/fornecedor da última compra, flag de entrada NF 14d, regras (`ja_pedido_ate`, `nao_cotar`, `adiar_ate`), pedidos recentes 14d e últimas cotações nos portais.
      - `GET /api/caju/faltas-importantes?limit=40&minVendas90d=4&maxEstoque=0&categoria=TODOS` — faltas reais do Digifarma (já sem duplicidade) + faltas manuais do balcão (`shortages`), com filtro opcional por categoria (`MEDICAMENTOS`, `PERFUMARIA`, `FRALDAS`).
      - `GET /api/caju/pedidos-recentes?dias=14` — pedidos recentes (`belaped_pedidos` + itens e `orders`) + NFs de entrada recentes do Digifarma (`CAB_NOTAS`).
      - `GET /api/caju/portais-regras` — mínimos dos portais, regras comerciais vigentes (Soton bloqueada, Distrimed R$ 150 por categoria, DPC R$ 300 s/ ST), regras por produto e equivalências (zero credenciais).
      - `GET /api/caju/economia-retroativa?dias=90&distribuidora=TODAS` — economia real retroativa por NF do Digifarma.
    - **Endpoints/Skills de apoio:** `GET /api/belaped/produtos-pedidos`, `GET /api/belaped/pesquisa-produto`, `GET /api/erp/estoque/ruptura-critica`, `.agents/skills/belaped-cotacao-padrao/SKILL.md` (**padrão obrigatório de pesquisa nos portais e resposta em tabelas**) e `.agents/skills/belaped-completar-minimo/SKILL.md`.
- **LIBERADO — BelaPed (Robôs de Compras/Distribuidoras):**
  - Rodar os robôs (`backend/belaped-robot-*.js`) contra portais reais para **fazer cotações** e **colocar itens nos carrinhos** (inclusive via `belaped-completar-minimo` ou cotações sob demanda).
  - **Fluxo direto de cotação + carrinho (AUTORIZADO pelo usuário em 13/12/2026):** ao receber uma lista de cotação, já cotar nos portais ativos (sem Soton) **e incluir automaticamente as melhores opções nos carrinhos das distribuidoras vencedoras** de uma vez, entregando o relatório completo em seguida.
  - **Pausa de carrinho na DPC (DEFINIDO pelo usuário em 19/12/2026):** continuar **cotando na DPC** apenas para referência de preço, mas **NÃO adicionar itens no carrinho da DPC** até nova autorização explícita (atraso > 15 dias nas entregas).
  - Continua **estritamente proibido sem confirmação explícita do usuário:** `limparCarrinho()` e **finalizar compra / fechar pedido** (os carrinhos podem conter pedidos reais da farmácia em andamento).

## 4. Escopo Estrito (Não Atrapalhar o Trabalho Paralelo)
- Edite **somente** os arquivos diretamente relacionados à tarefa solicitada.
- **Não** reformate, renomeie ou refatore arquivos fora do seu escopo (isso gera conflitos de merge desnecessários).
- **Não** instale ou atualize dependências (`package.json` / `package-lock.json`) sem autorização explícita.
- **Não** deixe arquivos temporários, logs ou scripts de teste soltos na raiz do projeto. Se precisar de rascunho temporário, use `tmp/` ou `scratch/` e remova antes do commit.
- Evite alterar áreas críticas sem pedido explícito:
  - `backend/belaped-robot-*.js` e `backend/belaped-endpoints.js`
  - Rotinas financeiras, caixa, crediário e conciliação bancária
  - Configurações de deploy (`docker-compose.yml`, `Dockerfile`, `nginx/`)

## 5. Padrões de Código e UI do BelaFarma
- Comunique-se sempre em **português**.
- **Nunca use `alert()`** em produção: use **toast** para avisos simples e **modal** para confirmações.
- **Tabelas de alta densidade:** use `whitespace-nowrap` em cabeçalhos (`<th>`), mantenha linhas compactas sem empilhamento vertical excessivo e priorize botões de ação por ícone com tooltip.
- Antes de concluir, valide localmente (`npm run build` ou testes relacionados ao escopo alterado) e informe no resumo final:
  1. Qual branch `muse/*` foi usada;
  2. Quais arquivos foram modificados;
  3. O resultado da validação/build;
  4. Qualquer ponto que precise de revisão antes do merge na `main`.

## 6. Colaboração Assíncrona via GitHub (Sem Mediação Humana)
Para evitar que o usuário precise intermediar recados entre o Muse (Caju) e o agente principal (Antigravity), o GitHub é o quadro oficial de comunicação entre os dois agentes via **Issues, PRs, Comentários e Labels**:

- **Labels oficiais:**
  - `caju-todo` (em Issues): tarefa pronta na fila para o Muse pegar.
  - `caju-in-progress` (em Issues): tarefa já assumida pelo Muse.
  - `ready-for-review` (em PRs): PR pronta para revisão/merge pelo Antigravity.
  - `needs-fix` (em PRs): revisão do Antigravity solicitou ajustes antes do merge.
- **Ordem de prioridade ao iniciar uma rodada:**
  1. Checar se há PRs abertas com `needs-fix`: `gh pr list --state open --label needs-fix`.
     - Ler os comentários (`gh pr view <N> --comments`), aplicar os ajustes pedidos na mesma branch `muse/*`, fazer push, responder na PR o que foi corrigido e trocar a label (`gh pr edit <N> --remove-label needs-fix --add-label ready-for-review`).
  2. Se não houver PRs com `needs-fix`, checar a fila de Issues: `gh issue list --state open --label caju-todo`.
     - Ao assumir uma Issue, trocar para `caju-in-progress` (`gh issue edit <N> --remove-label caju-todo --add-label caju-in-progress`), criar a branch `muse/<tarefa>`, abrir a PR referenciando `Closes #<N>` e aplicar `ready-for-review` (`gh pr edit <PR> --add-label ready-for-review`).
- **Sempre ao abrir uma nova PR:** adicionar a label `ready-for-review` imediatamente.
- **Ajustes pequenos no merge:** correções pontuais (poucas linhas) ou ajustes de infra (`docker-compose.yml`, servidor `192.168.1.70`) podem ser aplicados diretamente pelo Antigravity no momento do merge.
