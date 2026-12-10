# Resumo da sessão — 2026-12-10

## Contexto

O notiXias é um sistema de captura de tweets. Um robô (Camoufox, um Firefox anti-detecção, com Playwright) abre o X.com e injeta um userscript. O userscript rola o feed, coleta IDs de tweets e os envia para uma API FastAPI + MongoDB.

## Problema original

Depois da migração de Playwright/Chromium para Camoufox, o robô passou a capturar posts do feed errado ("Para você" em vez de "Seguindo"). No Firefox, o `dispatchEvent` do JavaScript não ativa os handlers do React. Só cliques nativos do Playwright funcionam.

## Cronologia

### 1. Correção do clique na aba Seguindo (commits anteriores a esta sessão)

- `c949bfb` — v0.23.2: `realClick` com PointerEvent + MouseEvent.
- `deb9a96` — log de diagnóstico incondicional em `ensureFeedTab`.
- `6013e83` — v0.23.3: opts do PointerEvent (sem `view`) separadas das do MouseEvent.
- `eea05fb` — `ownerDocument.defaultView` em vez de `window` no init script.

### 2. Clique nativo do Playwright no runner (commit `93425c7`)

- Arquivo: `robot/app/runner.py`, linhas 156-172.
- O robô clica na aba "Seguindo" (tab de índice 1) antes de o userscript iniciar.
- Usa `page.locator('[role="tablist"] [role="tab"]').nth(1).click()`. O Firefox/Camoufox trata esse clique como humano real, o que é mais confiável que `dispatchEvent`.

### 3. Validação

| Busca | Resultado | Avaliação |
|---|---|---|
| Normal | 418 entries, 240 steps, 90% de contas seguidas | OK |
| Profunda | 21 entries, 6 steps | Falhou |

Causa raiz da falha na busca profunda: o critério `olderRun: 3` (3 posts consecutivos mais velhos que a fronteira encerram a busca) é frágil demais no feed algorítmico do X, que mistura posts recentes e antigos.

### 4. Limpeza de dados

- Todas as entries acima de `cursor_seq = 25654` foram deletadas via pymongo.
- Confirmado: 0 entries novas no banco.

### 5. Robô parado

- `docker compose -f docker-compose.prod.yml stop robot` executado no servidor Oracle.
- As buscas normais também saíram da programação, porque o robô está parado.

### 6. Análise comparativa (agente Opus)

Um agente analisou `scanner.js` e `main.js`. O `olderRun: 3` conta posts consecutivos com snowflake menor que a fronteira. No feed algorítmico, 3 posts originais antigos seguidos aparecem com facilidade (cerca de 6 steps), e isso causa parada prematura. A busca normal não sofre disso porque usa âncoras (posts já conhecidos).

### 7. Nova estratégia: janela deslizante (commit `4d093f6`)

Arquivos alterados:

- `userscript/src/scanner.js`: `olderStreak` foi substituído por `olderRing` (janela deslizante).
- `userscript/src/main.js`: `DEEP_SCAN` atualizado.
- `userscript/tests/scanner.test.js`: 4 testes de busca profunda atualizados.
- `userscript/notixias.user.js`: regenerado.

Parâmetros antigos (removidos):

```javascript
const DEEP_SCAN = { maxSteps: 1e9, maxCollect: 900, ignoreAnchor: true, olderRun: 3, maxMs: 45 * 60 * 1000 };
```

Parâmetros novos:

```javascript
const DEEP_SCAN = { maxSteps: 1e9, maxCollect: 900, ignoreAnchor: true, olderWindow: 30, olderThreshold: 0.85, olderMinSeen: 60, maxMs: 45 * 60 * 1000 };
```

Lógica nova:

- `olderWindow: 30` — janela deslizante dos últimos 30 posts originais (não repost, não fixado).
- `olderThreshold: 0.85` — só para quando pelo menos 85% da janela é mais velha que a fronteira.
- `olderMinSeen: 60` — mínimo de 60 posts originais avaliados antes de considerar a parada.
- O array `olderRing` faz `shift` quando ultrapassa o tamanho da janela.
- Posts com `reposter` ou `pinned` continuam fora da contagem.

Testes: 207/207 passando.

### 8. Deploy no servidor Oracle

- Push para o GitHub e pull no servidor: OK.
- Rebuild: `docker compose -f docker-compose.prod.yml build robot`.
- O robô continua parado (não foi reiniciado).

## Estado atual

| Item | Estado |
|---|---|
| Código | Commitado e enviado (`4d093f6`) |
| Testes | 207/207 passando |
| Robô no servidor | Parado |
| Entries no banco | Limpas (nada acima de seq 25654) |
| cursor_seq | 25654 |
| Validação da busca profunda | **Pendente** |

## Próximos passos

1. Pedir a busca profunda no servidor:

```bash
cd ~/projetos/notixias && KEY=$(cat .secrets/api_key.txt) && curl -X POST http://127.0.0.1:8010/api/v1/robot/run-now -H "Content-Type: application/json" -H "X-Api-Key: $KEY" -d '{"mode":"deep"}'
```

2. Iniciar o robô:

```bash
docker compose -f docker-compose.prod.yml up -d robot
```

3. Acompanhar os logs e ver se a busca profunda roda mais steps e encontra mais entries:

```bash
docker compose -f docker-compose.prod.yml logs -f robot
```

4. Validar o resultado. A busca profunda deve encontrar centenas de entries, não mais 21.

```bash
source .env && docker exec notixias-mongo-1 mongosh --quiet -u "$MONGO_ROOT_USER" -p "$MONGO_ROOT_PASSWORD" --authenticationDatabase admin notixias --eval 'db.entries.countDocuments({seq:{$gt:25654}})'
```

5. Depois de validar, agendar uma busca normal 5 minutos depois para comparar.

6. Pendente, não implementado: filtrar tweets promovidos ou de contas não seguidas na captura. O dono pediu, mas o conserto da busca profunda teve prioridade. Pode ser feito no servidor (rejeitar em queue/append) ou no cliente (pular "Promovido" no DOM).

## Arquivos-chave

- `robot/app/runner.py` — orquestra o Camoufox e faz o clique na aba Seguindo (linhas 156-172).
- `userscript/src/scanner.js` — rolagem e critério de parada (janela deslizante, linhas 89-104).
- `userscript/src/main.js` — constantes `DEEP_SCAN` (linha 25), `startFetch` (~1016), `runFetch` (~1093).
- `userscript/src/xdom.js` — leitura do DOM do X (`readItems`, `parseArticle`, `selectTab`).
- `docker-compose.prod.yml` — compose de produção no Oracle (mongo, api, robot).
