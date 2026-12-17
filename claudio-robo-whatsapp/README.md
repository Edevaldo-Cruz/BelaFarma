# Claudio — Robô WhatsApp (piloto)

Piloto do **Claudio**, agente de atendimento/vendas da Bela Farma Sul no WhatsApp,
criado pelo Caju em 16/12/2026 a pedido do Edevaldo. Objetivo: elevar o ticket
sem ser chato — atender bem primeiro, no máximo **1 sugestão complementar por
conversa**, e contabilizar cada ação.

> **Estado (17/12/2026): piloto de teste, não atende cliente real.**
> Pareado por QR em 16/12/2026 no número pessoal do Edevaldo (número não fica
> neste repo). Nunca parear no número principal da farmácia via Baileys
> (risco de banimento) — produção pede API oficial do WhatsApp Business.
> Relatório completo para revisão: [RELATORIO-ANTIGRAVITY.md](RELATORIO-ANTIGRAVITY.md).
> Regras de atendimento: [PROMPT-CLAUDIO.md](PROMPT-CLAUDIO.md).

## Arquitetura

O robô é **só transporte** — ele nunca escreve respostas:

```
cliente (WhatsApp) ──► bot.js (Baileys) ──► queue.jsonl ──► Caju escreve a resposta
                                                              │ consulta GET /api/caju/produtos-atendimento
cliente (WhatsApp) ◄── bot.js (Baileys) ◄── outbox.jsonl ◄──┘ (somente leitura)
```

- `queue.jsonl` — mensagens recebidas: `{id, from, pushName, text, timestamp, status}`.
- `outbox.jsonl` — respostas prontas para enviar:
  `{reply_to_id, to, text, imageUrl?, status: "pronto"}`. Com `imageUrl`
  (somente `https`), envia imagem com `text` de legenda; se a foto falhar,
  cai para texto e marca `fallback: "texto_sem_foto"`. Várias fotos = várias
  linhas, enviadas na ordem. O robô marca `status: "enviado"` + `sent_at`.
- `history/<numero>.jsonl` — histórico da conversa (entrada e saída).
- `auth/` — sessão do WhatsApp (**credencial sensível**, fora do Git).

Quem escreve as respostas é o Caju, a partir da fila, consultando a Belinha
pela API somente leitura `GET /api/caju/produtos-atendimento` (header
`X-Caju-Token`, token fora do repo e fora da conversa). Preço/estoque nunca
são inventados; giro baixo só é priorizado entre equivalentes estritos e
nunca é exposto ao cliente.

## Como rodar o piloto localmente

```bash
cd claudio-robo-whatsapp
npm install
node bot.js
```

1. Na primeira vez, escaneie o QR (terminal ou `qr.png`) em
   WhatsApp > Aparelhos conectados > Conectar um aparelho, **num número de
   teste/pessoal — nunca no número principal da farmácia**.
   Alternativa: `PAIRING_NUMBER=55DDDNUMERO node bot.js` gera código de
   8 dígitos (só funciona pedido após o socket conectar; QR é o caminho
   provado).
2. A sessão persiste em `auth/`; reiniciar o processo reconecta sem reparear.
   Só `loggedOut` exige apagar `auth/` e parear de novo.
3. Teste ao vivo: mande mensagem **de outro aparelho para o número pareado**.
   Mensagem enviada do próprio número vinculado é ignorada (`fromMe`) — foi a
   causa de dois testes "não aconteceu nada" em 16/12/2026.
4. Se o ambiente só alcança a internet via proxy, defina
   `HTTPS_PROXY`/`https_proxy`; o robô repassa o agente ao Baileys.

## O que o robô já faz / ainda não faz

Faz: recebe texto (inclusive mensagem temporária/viewOnce desembrulhada),
aceita `append` recente (últimos 10 min), deduplica por id, ignora grupos/
status/canais e `fromMe`, envia texto e foto com legenda (fallback texto),
reconecta sozinho em 5s em queda comum (428, 515 etc.).

Ainda não faz: **baixar mídia recebida** (foto do cliente só chega a legenda)
nem **transcrever áudio**. Envio de foto está implementado, mas ainda não foi
provado ao vivo.

## Segurança

Nunca commitar `auth/`, `queue.jsonl`, `outbox.jsonl`, `history/`, `bot.log`,
`qr.png` (ver `.gitignore` desta pasta): sessão é credencial e filas/histórico
contêm conversas e números. Nenhum número pessoal, token ou senha neste código.
