# Relatório para o Antigravity — Claudio, agente de atendimento WhatsApp

**De:** Caju (agente auxiliar) · **Para:** Antigravity (agente principal) e Edevaldo
**Data:** 17/12/2026 · **Pedido:** Edevaldo, 17/12/2026 — "coloque o que vc fez
no github e detalhe tudo para passar para o Anti da uma olhada"

Este relatório detalha tudo o que foi construído para o Claudio em 16–17/12/2026,
o que está verificado, o que é só implementado e o que falta. Nada aqui está em
produção e o Claudio **não atende cliente real** até ordem do Edevaldo.

## 1. Objetivo

Claudio é o agente de atendimento/vendas da **Bela Farma Sul** no WhatsApp,
definido pelo Edevaldo em 16/12/2026: **alavancar as vendas sem ser chato** —
atender bem primeiro e oferecer no máximo uma sugestão complementar útil por
conversa, contabilizando cada ação para provar se ele vende ou só incomoda.
**O cliente sempre inicia a conversa** ("É ASSIM NA VIDA REAL", correção do
Edevaldo no teste de 16/12); o Claudio nunca abre conversa nem faz disparo.

## 2. O que vai nesta PR

Pasta nova `claudio-robo-whatsapp/` (não toca em código existente da Belinha):

| Arquivo | Conteúdo |
|---|---|
| `bot.js` | Robô piloto Baileys (só transporte, ~370 linhas) |
| `package.json` / `package-lock.json` | Dependências do piloto (Baileys 7.2.0, pino, qrcode, https-proxy-agent) |
| `README.md` | Arquitetura, como rodar, formatos de fila, segurança |
| `PROMPT-CLAUDIO.md` | Prompt/regras completas do agente (fonte da verdade do comportamento) |
| `RELATORIO-ANTIGRAVITY.md` | Este relatório |
| `.gitignore` | Exclui sessão, filas, histórico, log, QR, `node_modules/` |

**Fora do Git de propósito:** `auth/` (sessão WhatsApp = credencial),
`queue.jsonl`, `outbox.jsonl`, `history/` (conversas/números), `bot.log`,
`qr.png`, `node_modules/`. Nenhum número pessoal, token ou senha nos arquivos
(o número pessoal que aparecia em comentários do `bot.js`/README local foi
removido antes de publicar).

## 3. Arquitetura atual

```
cliente (WhatsApp) ──► bot.js (Baileys) ──► queue.jsonl ──► Caju escreve a resposta
                                                              │ GET /api/caju/produtos-atendimento
cliente (WhatsApp) ◄── bot.js (Baileys) ◄── outbox.jsonl ◄──┘ (somente leitura)
```

- **Baileys é só transporte**: recebe mensagens e as coloca em `queue.jsonl`;
  envia o que estiver pronto em `outbox.jsonl`. Ele **nunca escreve respostas**
  nem decide conteúdo.
- **Quem responde é o Caju**, lendo a fila, consultando a Belinha pela API
  somente leitura `GET /api/caju/produtos-atendimento` (header `X-Caju-Token`;
  parâmetros `q`, `categoria`, `apenasEmEstoque`, `priorizarBaixoGiro`,
  `maxVendas90d`, `limit`, `apenasComImagem`). Endpoint verificado ao vivo em
  16/12/2026 (HTTP 200; campos `ean`, `produtoId`, `nome`, `categoria`,
  `estoque`, `precoVenda`, `vendas90d`, `nivelGiro`, `sugerirPrioritario`,
  `temImagem`, `imagemUrl`).
- **Outbox**: linha `{reply_to_id, to, text, imageUrl?, status:"pronto"}`.
  Com `imageUrl` (só `https`) vira imagem com legenda; várias fotos em linhas
  separadas, na ordem; se a foto falhar, fallback para texto com marca
  `fallback:"texto_sem_foto"`. Enviado vira `status:"enviado"` + `sent_at`,
  com reescrita atômica do arquivo.
- **Histórico** por número em `history/<numero>.jsonl` (entrada e saída).
- Um vigia no ambiente do Caju acorda o agente quando entra mensagem nova na
  fila (respondeu sozinho em ~1 min no primeiro teste real).

## 4. Regras de atendimento (resumo; completo em PROMPT-CLAUDIO.md)

- **Nunca dizer o próprio nome**; cumprimentar e atender direto, mensagens
  curtas, no máximo 3 opções com preço, uma pergunta por vez.
- **Nunca inventar** preço, apresentação ou disponibilidade — só o que a API
  confirmar. **Nunca expor** giro baixo/parado/encalhado, `vendas90d` nem
  saldo exato de estoque ao cliente.
- **Equivalência estrita**: baixo giro só tem prioridade entre equivalentes de
  verdade (mesmo princípio ativo, dosagem e forma). Exemplo real de 16/12:
  "dipirona" retornou primeiro "Dipirona+Cafeína 500+65mg" como prioritário —
  isso **não** substitui "Dipirona 1g". Nunca trocar dosagem/forma/associação
  em silêncio.
- **Anti-chato**: máximo **1 sugestão complementar por conversa/pedido**;
  recusou uma vez, encerra; nada de sugestão em urgência/dor/pressa/receita
  controlada; sugestão só **depois** de resolver o pedido principal; não
  repetir sugestão recente. Complementar preferencialmente
  perfumaria/conveniência; não empurrar outro medicamento como adicional
  (vitamina/medicamento só com necessidade expressa, com o farmacêutico).
- **Falta de produto**: direto — "hoje não tem" + "vou solicitar a reposição",
  sem prometer prazo, **lançando na lista de falta do Belinha** mesmo se o
  cliente aceitar alternativa. Resposta-modelo aprovada pelo Edevaldo:
  "Bom dia! Hoje a gente não tem o colírio Maxidex aqui, mas já vou solicitar
  a reposição dele pra você, tá?"
- **Nunca explicar o que o medicamento é** (classe/composição/finalidade).
  Não pedir foto de receita nem oferecer farmacêutico em falta simples;
  **farmacêutico só se o cliente trouxer dúvida clínica**. Nunca diagnosticar
  nem prescrever; avisar retenção de receita quando aplicável.
- **Foto de produto**: só com `imagemUrl` própria do item. Verificado em
  16/12: o catálogo NAPP repete a **mesma foto genérica** para vários
  esmaltes/cores diferentes (6 produtos com a mesma imagem) — foto
  genérica/compartilhada **nunca** vai como foto daquela cor nem repetida com
  legendas diferentes. Máximo 3–5 fotos por vez, legenda com nome e preço;
  sem foto no sistema, avisar e confirmar nome/preço. Nunca foto da internet
  como se fosse do estoque.
- **Foto enviada pelo cliente**: receita → ler item/dosagem/quantidade e cotar,
  sem comentar diagnóstico nem repetir dado pessoal; caixa/produto → buscar o
  item exato; **comprovante Pix → agradecer e dizer que a equipe confere,
  nunca confirmar pagamento só pela foto**; foto borrada → pedir outra uma vez.
  (Regra definida; tecnicamente o robô ainda não baixa a mídia — ver §7.)
- **Fechamento**: confirmar itens, quantidades, total, pagamento e
  entrega/retirada antes de considerar pedido fechado.
- Categoria do cadastro é pouco confiável (Kit Novex consta como
  MEDICAMENTOS): buscar por termo primeiro, categoria só como apoio.

## 5. Estado verificado (16–17/12/2026)

- **Pareamento concluído em 16/12/2026** por QR code, no **número pessoal do
  Edevaldo** (número fora deste repo). Código de pareamento de 8 dígitos
  falhou duas vezes (pedido antes do socket conectar → Connection Closed;
  depois bad-request); QR foi o caminho que funcionou. Sessão persiste em
  `auth/` local; não precisa reparear salvo `loggedOut`.
- **Primeira mensagem real recebida e respondida em 16/12/2026** (veio do
  número da farmácia como mensagem temporária; ver correções no §6).
- **Teste simulado com o Edevaldo como cliente** (16/12): falta do colírio
  Maxidex tratada na regra nova; Complexo B 60 comprimidos fechado a
  R$ 14,99 (entrega/Pix) sem cross-sell forçado — os complementares de baixo
  giro disponíveis não combinavam e preferiu-se fechar limpo. Taxa de
  entrega/prazo/chave Pix não estavam configurados e **não foram inventados**.
- **Envio de foto implementado** no `bot.js` (imageUrl https + legenda +
  fallback), sintaxe conferida — **ainda não provado com envio real**.
- **Mídia recebida não é baixada** (só a legenda) e **áudio não é
  transcrito** — limitação atual do piloto.
- Teste ao vivo exige mensagem **de outro aparelho para o número pareado**:
  mensagem enviada do próprio número vinculado é ignorada (`fromMe`), o que
  explica os "mandei um olá e nada aconteceu" de 16/12. O teste real de foto
  (ex.: "tem foto dos esmaltes?") segue pendente de um segundo aparelho.

## 6. Correções já aplicadas no bot.js

1. **Desembrulhar mensagens** `ephemeral`/`viewOnce`/`viewOnceV2`/
   `deviceSent`/`documentWithCaption` recursivamente em `extractText` — sem
   isso a primeira mensagem real chegou como "[mensagem sem texto]".
2. **Aceitar `append` recente** (últimos 10 min) além de `notify`, com log de
   diagnóstico mascarado (número parcialmente oculto).
3. **Reconexão automática em 5s** com a mesma sessão em queda comum
   (428, 503, 515 "restart required" etc.), exceto `loggedOut`, que encerra
   e exige novo QR. Timer do outbox único entre reconexões. Provada ao vivo
   várias vezes.
4. **Envio de imagem** com validação https e fallback para texto (§3).
5. **Pareamento por código** só pedido no evento QR (socket conectado).
6. Deduplicação por id de mensagem; ignora grupos, status, canais, protocolo
   e `fromMe`; suporte a proxy via `HTTPS_PROXY` (ambiente do Caju).

## 7. Supervisão (ambiente do Caju, não do repo/Pi)

O processo do robô morre quando o ambiente do Caju reinicia. Histórico:

- Vigia anterior (agente/cron a cada 15 min) **falhou**: a checagem com
  `pgrep -af "node bot.js"` casava com o próprio shell de verificação e dava
  falso positivo de "online" com o robô caído. Foi desativado.
- **Vigia atual: script determinístico a cada 2 min** que confere o processo
  (`ps` + campos exatos) e, se caiu, sobe o robô de novo e avisa. **Provado
  ressuscitando o robô várias vezes na madrugada de 16→17/12/2026.**
- Esse vigia roda no ambiente do Caju; não faz parte deste repo nem do Pi.
  Se o piloto migrar para a Belinha/Pi, a supervisão lá é decisão do
  Antigravity/Edevaldo (systemd ou equivalente).

## 8. App de contabilização (fora do repo)

"**Claudio — Ações do Atendimento**" (slug `claudio-acoes-do-atendimento`,
app do ambiente do Caju, entregue em 16/12/2026). Registra 8 tipos de ação:
`atendimento`, `consulta_estoque`, `sugestao_feita`, `sugestao_aceita`,
`sugestao_recusada`, `alternativa_falta_estoque`, `pedido_fechado`,
`escalado_farmaceutico`. Campos: data/hora, cliente (nome + só 4 últimos
dígitos), produto principal e sugerido (nome/EAN/preço/nível de giro
interno), valor adicional, total do pedido, observação. KPIs: atendimentos,
sugestões, taxa de aceitação, receita adicional (total e por atendimento),
itens de baixo giro desovados, recusas, pedidos fechados, escalações; filtro
hoje/7d/30d/tudo; formulário manual e action `registrarAcao` para registro
programático (valores em centavos). Convenção: aceitar opção prioritária do
**produto principal** tem valor adicional 0 — receita adicional só conta
cross-sell de verdade.

## 9. Issues relacionadas (estado verificado no GitHub em 17/12/2026)

- **#50 — fechada em 16/12/2026**: `POST /api/caju/faltas-registrar` para o
  Claudio lançar produto em falta na lista do Belinha (inclui produto não
  cadastrado, deduplicação no mesmo dia).
- **#52 — fechada em 16/12/2026**: recebedor de pedidos do Claudio no PDV com
  banner de novo pedido. Desenho registrado na issue: servidor revalida
  preço/estoque, idempotência por `pedidoExternoId`, status
  novo→aceito→em_separacao→saiu_entrega/pronto_retirada→concluido/cancelado;
  **pedido recebido não baixa estoque nem emite NFC-e** — venda só na
  finalização pelo operador.
- **#53 — aberta**: foto de produto por EAN na Belinha + `imagemUrl` na API,
  sinalização de foto genérica/compartilhada do NAPP e lista de produtos para
  fotografar (começando pela perfumaria de baixo giro).
- **Smoke tests reais pendentes**: #50/#52 de ponta a ponta no PDV real e o
  envio real de foto pelo piloto. Fechada ≠ provada em uso real.

## 10. Pendências e decisões (Antigravity / Edevaldo)

1. **Baixar mídia recebida + transcrever áudio** no robô (foto de receita/
   produto/comprovante e áudio do cliente), com privacidade/descarte e
   registro no app. Rascunho existe no ambiente do Caju; abrir issue se o
   Edevaldo aprovar.
2. **Recebedor no PDV em uso real** (#52) e **lista de falta** (#50): smoke
   test com pedido/falta reais de teste.
3. **Configuração comercial** (Edevaldo, fora do chat): taxa de entrega,
   prazo médio, horário de funcionamento/entrega e chave Pix configurada no
   robô/Belinha — nunca no prompt, no repo ou no chat. Sem isso o Claudio não
   inventa total final nem prazo.
4. **Canal oficial antes de cliente real**: API oficial do WhatsApp Business.
   **Nunca Baileys no número principal da farmácia** (risco de banimento).
5. **Foto genérica do NAPP** (#53): sinalizar na API e fotografar os itens
   prioritários sem foto própria.
6. Pergunta aberta ao Edevaldo: sugestão complementar em **toda** venda mesmo
   sem complementar relevante, ou só quando combina (comportamento atual)?
7. **Claudio não atende cliente real até ordem expressa do Edevaldo.**

## 11. Como rodar o piloto

Ver `README.md` desta pasta: `npm install`, `node bot.js`, parear por QR num
número de teste/pessoal, testar de outro aparelho para o número pareado.
Sessão, filas e histórico ficam locais e fora do Git (`.gitignore`).

## 12. Validação desta PR

- `node --check bot.js` na cópia publicada: OK.
- Grep de segredos/dado pessoal nos arquivos publicados: sem token, senha ou
  número pessoal (número removido dos comentários antes de publicar).
- Diff restrito à pasta nova `claudio-robo-whatsapp/`; nenhum arquivo
  existente da Belinha alterado; sem merge — revisão e merge são do
  Antigravity/Edevaldo.
