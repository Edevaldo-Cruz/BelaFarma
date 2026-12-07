---
name: belaped-completar-minimo
description: Completa o pedido mínimo de qualquer distribuidora no BelaPed (Divimed, DPC, Oriente, Distrimed, Profarma, MG Med, Orgafarma) selecionando faltas reais do Digifarma com bom preço (abaixo ou próximo da última compra) e blindagem total contra duplicidade com pedidos recentes e carrinhos abertos. Use sempre que o usuário pedir para completar pedido mínimo, fechar mínimo de uma distribuidora, ou incluir itens que tiram falta com bom preço em um carrinho.
---

# Protocolo BelaFarma — Completar Pedido Mínimo sem Duplicidade

Sempre que o usuário pedir para **completar o pedido mínimo** de uma distribuidora (ex.: Divimed, DPC, Oriente, Distrimed, Profarma, MG Med, Orgafarma), execute este fluxo completo **sem pedir para o usuário repetir as regras**:

## Regras Invioláveis
1. **NUNCA limpar carrinho (`limparCarrinho()`) nem finalizar pedido** sem autorização explícita do usuário.
2. **Blindagem total contra duplicidade:** jamais sugerir ou adicionar um item que:
   - Já esteja no carrinho atual do portal alvo;
   - Já esteja em outro carrinho aberto;
   - Já tenha sido pedido nos últimos **7 dias** em qualquer distribuidora (Oriente, Distrimed, DPC, Profarma, MG Med, Divimed, Orgafarma);
   - Esteja marcado como `ja_pedido_ate >= hoje` no BelaPed ou listado em `scratch/itens_marcar_pedido_*.json` recentes.
3. **Somente faltas reais com giro:** consultar o **Digifarma** (`backend/services/digifarma.service.js`, filtrando sempre `WHERE PROD_ATIVO = 'S'` e executando as queries de vendas e produtos **sequencialmente** para evitar timeout no Firebird):
   - Prioridade 1: `PROD_SALDO <= 0` com venda nos últimos 90 dias (`V90 >= 2`, ordenando por `V30 * 3 + V90`).
   - Prioridade 2 (só se não fechar o mínimo): `PROD_SALDO == 1` com `V30 >= 2`.
4. **Critério estrito de bom preço:**
   - Sempre usar **validação estrita de EAN** (nunca aceitar item cujo EAN não corresponda, salvo genérico equivalente claramente identificado).
   - Comparar o preço do portal alvo com a **`VALOR_ULT_COMPRA`** do Digifarma (descartando registros distorcidos como `R$ 0,00` ou `R$ 0,05` ou embalagem divergente cx vs un).
   - Priorizar itens com **preço ≤ última compra** (economia real) ou, no máximo, até **+3%** se for falta crítica de alto giro (`V30 >= 3`).
   - Quando possível, fazer um cross-check rápido contra 1 ou 2 portais de referência (ex.: MG Med em memória / Oriente / Distrimed) para evitar pagar muito mais caro na distribuidora alvo do que em outro portal aberto.
5. **Quantidades realistas:** sugerir quantidade proporcional ao giro mensal (`V30`), respeitando múltiplos/caixas do portal (ex.: esmaltes cx c/6 = 1 cx), sem inflar estoque parado.

## Passo a Passo Operacional
1. **Diagnóstico do Carrinho Alvo:**
   - Iniciar o robô do portal alvo (`backend/belaped-robot-<portal>.js`) em modo somente leitura.
   - Ler o **valor atual**, o **pedido mínimo**, o **valor faltante** e os **EANs já presentes** no carrinho.
2. **Coleta Anti-Duplicidade:**
   - Carregar EANs do carrinho alvo + pedidos recentes (7 dias) via `listarPedidosRecentes(7)` nos portais ativos (Oriente, Distrimed, etc.) + arquivos recentes em `scratch/itens_marcar_pedido_*.json`.
3. **Levantamento de Faltas no Digifarma:**
   - Buscar `V30` e `V90` em `ITEM_VENDAS` + `CAB_VENDAS` (`CANCELADO <> 'S'`).
   - Buscar `PRODUTOS WHERE PROD_ATIVO = 'S'`.
   - Remover todos os EANs bloqueados pela etapa 2 e ranquear as top faltas (ex.: top 60–100 por giro).
4. **Cotação em Lote no Portal Alvo:**
   - Cotar os EANs elegíveis no portal alvo até encontrar um conjunto de oportunidades suficiente para cobrir o valor faltante com folga.
   - Calcular para cada item: `Preço Portal`, `Últ. Compra`, `Diferença (R$ e %)`, `Giro (V30/V90)`, `Qtd sugerida` e `Subtotal`.
5. **Apresentação Clara ao Usuário:**
   - Informar: **Valor atual do carrinho**, **Pedido mínimo**, **Quanto falta**, e **quantos EANs foram bloqueados** pela checagem anti-duplicidade.
   - Mostrar uma **tabela enxuta** com os itens recomendados (ordenados por melhor economia + giro), o **total da sugestão** e o **novo total projetado** (superando o mínimo).
   - Perguntar se o usuário autoriza **inserir no carrinho** (a menos que ele já tenha pedido para colocar direto no carrinho).
6. **Inserção Segura (quando autorizado):**
   - Adicionar item a item preservando tudo que já está no carrinho, ler o total final direto da tela de checkout/carrinho do portal e confirmar ao usuário.
