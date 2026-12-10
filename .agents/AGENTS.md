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

## 🤝 COLABORAÇÃO ASSÍNCRONA COM O CAJU (MUSE / PRs `muse/*`)
- **Quadro oficial:** GitHub Issues, PRs, comentários e labels (`caju-todo`, `caju-in-progress`, `ready-for-review`, `needs-fix`).
- **Regra anti-ping-pong ao revisar PRs (`ready-for-review`):**
  - Se a PR estiver boa ou precisar apenas de **ajustes pequenos/pontuais** ou mudanças de infra (`docker-compose.yml`, deploy): corrigir diretamente, rodar build/testes, fazer merge na `main` e deploy no `192.168.1.70` (comentando na PR o que foi ajustado no merge).
  - Se houver **problema estrutural ou escopo grande pendente**: comentar objetivamente na PR e trocar a label (`gh pr edit <N> --remove-label ready-for-review --add-label needs-fix`).
- **Delegação sem mediação:** para enfileirar novas tarefas para o Caju, abrir Issue com a label `caju-todo`, escopo claro e critérios de aceite.
