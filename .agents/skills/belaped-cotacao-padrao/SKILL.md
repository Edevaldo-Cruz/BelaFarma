---
name: belaped-cotacao-padrao
description: Padrão oficial da BelaFarma para pesquisar produtos nos portais de distribuidoras (BelaPed), auditar Digifarma/anti-duplicidade, incluir nos carrinhos e entregar o relatório em tabelas Markdown padronizadas. Qualquer modelo de IA deve seguir exatamente este fluxo e formato de resposta.
---

# Padrão Oficial de Cotação e Resposta em Tabelas — BelaFarma

Este documento define o **contrato obrigatório** para qualquer modelo de IA (Antigravity, Caju/Muse ou outro agente) ao realizar pesquisas, cotações e montagem de carrinhos na BelaFarma.

---

## 1. Distribuidoras Ativas e Regras Comerciais Vigentes

| Distribuidora | Robô (`backend/`) | Pedido Mínimo | Status / Regra Especial |
| :--- | :--- | :--- | :--- |
| **Oriente Farma** | `belaped-robot-oriente.js` | **R$ 450,00** | ✅ Ativa (cota e adiciona no carrinho). O portal divide automaticamente **Medicamentos** e **Perfumaria** em pedidos separados ao finalizar. |
| **Distrimed** | `belaped-robot-distrimed.js` | **R$ 150,00 por categoria** | ✅ Ativa (cota e adiciona no carrinho). **Sempre usar condição comercial `PADRÃO`**. Mínimos separados: **FARMA R$ 150**, **DEDICADA/PERFUMARIA R$ 150** e **FRALDAS R$ 150**. |
| **MG Medicamentos** | `belaped-robot-mgmedicamentos.js` | **R$ 300,00** | ✅ Ativa (cota e adiciona no carrinho). **Adicionar todos os itens em uma única sessão** (sessões separadas dividem o carrinho/pedido no portal). |
| **Divimed** | `belaped-robot-divimed.js` | **R$ 300,00** | ✅ Ativa (cotar sempre; só deixar carrinho se bater o mínimo de R$ 300, senão realocar para Oriente/Distrimed). |
| **Profarma** | `belaped-robot-profarma.js` | Conforme `belaped_portais` | ✅ Ativa (cotar quando disponível). |
| **Orgafarma** | `belaped-robot-orgafarma.js` | Conforme `belaped_portais` | ✅ Ativa (cotar quando disponível). |
| **DPC Distribuidora** | `belaped-robot-dpc.js` | **R$ 300,00 s/ ST** | ⏸️ **PAUSA DE CARRINHO (desde 19/12/2026):** continuar **cotando apenas como referência/comparação de preço**, mas **NÃO adicionar itens no carrinho da DPC** até nova autorização explícita (atraso > 15 dias nas entregas). |
| **Soton Farma** | `belaped-robot-soton.js` | — | 🚫 **BLOQUEADA:** **NUNCA** incluir em pesquisas ou cotações. |

### Regras de Operação e Segurança
- **Somente sob demanda:** nunca criar ou reativar cotações automáticas.
- **Fluxo direto de cotação + carrinho (autorizado em 13/12/2026):** ao receber uma lista para cotação, cotar nos portais ativos (sem Soton) **e já incluir automaticamente as melhores opções nos carrinhos das distribuidoras vencedoras** (exceto **DPC**, que está pausada para carrinho).
- **Travas absolutas:** **NUNCA** executar `limparCarrinho()` nem **finalizar/fechar pedido** sem autorização explícita do usuário.
- **Não alterar itens existentes:** ao adicionar novos itens a pedido do usuário, apenas acrescentar — nunca remover ou sobrescrever o que já está no carrinho.

---

## 2. Etapa 1 — Consulta Prévia ao Digifarma e Anti-Duplicidade (Obrigatório)

Antes de pesquisar nos portais, consulte em modo **SOMENTE LEITURA**:
- **Local / Rede da farmácia:** Digifarma (Firebird via `backend/services/digifarma.service.js`) + SQLite (`belaped_pedidos`, `belaped_pedidos_itens`, `orders`, `belaped_produtos_regras`, `shortages`).
- **Na nuvem (sem acesso local):** usar a API somente leitura **`/api/caju/*`** com header `X-Caju-Token: $CAJU_READONLY_TOKEN` (`GET /produtos-contexto`, `/faltas-importantes`, `/pedidos-recentes`, `/portais-regras`, `/economia-retroativa`).

### Cuidados obrigatórios no Firebird (Digifarma)
1. **Consultas sequenciais:** nunca disparar várias queries pesadas em paralelo no Firebird (evita `Query Timeout`). Filtre texto preferencialmente em JS.
2. **Colunas corretas:**
   - `PRODUTOS`: `PRODUTO_ID`, `COD_BARRAS`, `PRODUTO`, `APRESENTACAO`, `PROD_SALDO`, `PROD_PRCOMPRA`, `VALOR_ULT_COMPRA`, `PROD_PRVENDA`, `PROD_ATIVO`
   - `ITEM_VENDAS` + `CAB_VENDAS`: `VENDA_NOTA_ID`, `VENDA_DATA_HORA`, `ITEMVEND_QUANT`, e filtro `(v.CANCELADO IS NULL OR v.CANCELADO <> 'S')`
   - `ITEM_NOTAS` + `CAB_NOTAS`: `CAB_NOTA_ID`, `DATA_EMISSAO` *(não existe `DATA_ENTRADA`)*, `ITEM_NOTAS_QUANT`, `ITEM_NOTAS_PRCOMPRA`, e filtro `c.ENTRADA_SAIDA = 'E' AND (c.CANCELAMENTO IS NULL OR c.CANCELAMENTO <> 'S')`
3. **Referência de preço:** sempre buscar o **preço unitário da última compra**, **estoque atual (`PROD_SALDO`)** e **vendas dos últimos 90 dias**.
4. **Anti-duplicidade:** verificar se o EAN (ou equivalente pedido recentemente) já está em `belaped_pedidos`, `orders`, `ja_pedido_ate` vigente ou NF dos últimos 14 dias. Sinalizar claramente ao usuário.
5. **Pedidos abertos/genéricos** (ex.: *"repor esmaltes"*, *"hidratantes"*, *"tintas faltando"*): levantar no Digifarma os itens com giro em 90d/180d e estoque baixo/zerado para definir os EANs exatos e quantidades antes de cotar.

---

## 3. Etapa 2 — Como Pesquisar nos Portais e Auditar Resultados

1. **Busca paralela por portal** (um navegador por portal, com timeout por item de `~12s` para não travar a rodada inteira):
   - Se o navegador falhar por contenção ao abrir muitos Chromes juntos, reexecutar o portal isolado (comum na **Distrimed**).
   - Na **DPC**, aguardar `2500ms` após `iniciar()` para evitar `Navigating frame was detached`.
   - Sempre usar **termos amplos de fallback** quando o termo exato retornar vazio (ex.: `APIXABANA` se `APIXABANA 2,5MG` não achar).
   - Sempre preferir `cotarEAN(ean, descricao)` quando houver EAN conhecido do Digifarma, e `buscarTermo(termo)` quando for busca genérica ou "similar mais barato".
2. **Auditoria estrita (OBRIGATÓRIO antes de eleger ganhador ou adicionar ao carrinho):**
   - **EAN / Princípio ativo:** nunca aceitar falso positivo por substring (ex.: `OLEO DE BANANA` contendo `NAN`, `NITAZOXANIDA + SERINGA` para `SERINGA 5ML`).
   - **Dosagem, volume e apresentação:** nunca misturar `5mg` com `20mg`, `100ml` com `500ml`, aerosol com líquido, creme dermatológico com creme vaginal.
   - **Embalagem / Display / Fardo:** identificar e avisar explicitamente quando o preço for de **caixa/display/fardo** (ex.: `30x2`, `c/24`, `L12P10`, `2x32un`, `8x10un`) — **nunca** comparar preço de fardo com preço unitário de última compra nem adicionar quantidade exagerada de fardos.
   - **Estoque real:** ignorar itens indisponíveis, esgotados ou com estoque zerado.
   - **Quando o usuário pedir "ou similar mais barato":** comparar original e equivalentes/genéricos da mesma concentração e forma farmacêutica, elegendo o menor preço unitário real.
3. **Alocação inteligente nos carrinhos:**
   - Se apenas 1–2 itens baratos ficarem em uma distribuidora abaixo do mínimo (ex.: Divimed), comparar o 2º lugar em distribuidoras que já bateram o mínimo (Oriente/Distrimed/MG Med) e realocar quando a diferença for pequena, evitando abrir pedido inviável.
   - Ao incluir itens na **Distrimed**, usar importação em lote CSV na condição `PADRÃO` (`EAN;Quantidade`). Note que o drawer pagina a cada 20 linhas — confirmar o total de itens e os subtotais de `FARMA`, `DEDICADA` e `FRALDAS`.

---

## 4. Etapa 3 — Formato Obrigatório de Entrega (Sempre em Português, em Tabelas)

Toda resposta de cotação deve seguir **exatamente** esta estrutura em Markdown (sem enrolação, números alinhados à direita, `R\$` escapado ou limpo conforme o renderizador, datas em `DD/MM`):

### Bloco 1 — Itens Excluídos / Alertas de Duplicidade *(quando houver)*
```markdown
### 1. Itens Excluídos (Já Pedidos / Estoque OK)
| Produto | Motivo |
| :--- | :--- |
| **Nome do Produto** | Já pedido em DD/MM na Distribuidora (Qtd) / NF recente / saldo atual |
```

### Bloco 2 — Tabela Resumo na Ordem Exata Enviada pelo Usuário
Manter **rigorosamente a mesma ordem** da lista recebida (usando `7a`, `7b` quando um item se desdobrar em variações como `c/4 e c/8` ou `P/M e G/XG`). Incluir sempre a coluna de **Outras Dist. / Ref. DPC** quando houver comparação relevante (especialmente com a DPC pausada).

```markdown
### 2. Resumo na Ordem Exata da Sua Lista (com Ganhador)
| # | Produto (como pedido) | Item Cotado | Ganhador | Qtd | Preço Unit. | Últ. Compra | Dif. | Outras Dist. / Ref. DPC |
| :-: | :--- | :--- | :--- | :-: | ---: | ---: | ---: | :--- |
| 1 | Exemplo 1 | Descrição exata do portal | **Oriente** ✅ | 6 | R\$ 8,53 | R\$ 8,89 | **-4,0%** | DPC R\$ 9,10 |
| 2 | Exemplo 2 | *Sem estoque nos portais* | — | — | — | R\$ 4,95 | — | — |
```

### Bloco 3 — Tabelas Separadas por Distribuidora + Status do Pedido Mínimo
Uma tabela para **cada distribuidora** que recebeu itens no carrinho, com:
- `Produto | EAN | Qtd | Preço Unit. | Subtotal | Últ. Compra`
- No título da seção: **Total da distribuidora** + status do **Pedido Mínimo** (`✅ Mínimo batido` ou `⚠️ Faltam R\$ X`).
- Na **Distrimed**, sempre quebrar o subtotal por categoria: `FARMA`, `DEDICADA/PERFUMARIA` e `FRALDAS` (cada uma com meta `≥ R\$ 150,00`).

```markdown
### 3. Tabelas por Distribuidora (Já nos Carrinhos)

#### Oriente Farma (`Carrinho #XXXXX`) — **R\$ 580,76** *(14/14 itens ✅ — Mínimo R\$ 450 batido!)*
| Produto | EAN | Qtd | Unit. | Subtotal | Últ. Compra |
| :--- | :--- | :-: | ---: | ---: | ---: |
| Descrição exata | `7890000000000` | 6 | R\$ 8,53 | R\$ 51,18 | R\$ 8,89 |
```

### Bloco 4 — Itens Não Encontrados / Sem Estoque
```markdown
### 4. Itens Não Encontrados / Sem Estoque nos Portais
| Produto | EAN Pesquisado | Observação |
| :--- | :--- | :--- |
| **Nome** | `789...` | Sem estoque nos portais ativos (ou só na DPC — pausada) |
```

### Bloco 5 — Resumo Financeiro (Economia Real)
Excluir da base comparável itens sem histórico de última compra ou com divergência de embalagem (fardo vs. unidade) e deixar isso explícito:
- **Total Geral Cotado (X itens):** `R\$ X.XXX,XX`
- **Comparável com a Última Compra (Y itens):** Cotado `R\$ X.XXX,XX` vs. Últ. Compra `R\$ X.XXX,XX` → **Economia líquida de `R\$ XX,XX (-X,X%)`** (ou aumento `+R\$ XX,XX (+X,X%)`).
- Destacar em 1 linha as maiores economias e maiores aumentos.

### Bloco 6 — Lista para WhatsApp *(quando o usuário pedir para enviar ao representante)*
Entregar em bloco de código `text` pronto para copiar e colar, com:
`• <Qtd>x <Produto> — EAN <EAN> — R$ <Preço>`
e o total estimado ao final (e, se pedido, os itens em falta marcados como `(ver estoque/similar)`).

---

## 5. Checklist Rápido Antes de Responder
- [ ] A **Soton** foi ignorada?
- [ ] Nenhum item foi adicionado ao carrinho da **DPC** (pausada; apenas referência)?
- [ ] Nenhum falso positivo de EAN/nome/dosagem/fardo passou sem alerta?
- [ ] `limparCarrinho()` e finalizar pedido **não** foram executados sem autorização explícita?
- [ ] A resposta está em português e segue os blocos de tabela na ordem exata enviada pelo usuário?
- [ ] Os subtotais batem exatamente com `Qtd × Preço Unit.` e o mínimo de cada distribuidora (e cada categoria da Distrimed) está informado?
