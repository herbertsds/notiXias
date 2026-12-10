# 03 — Userscript

Arquivo único (inicialmente): `userscript/notixias.user.js`. Roda em `https://x.com/*` (e `twitter.com`, que redireciona).

## Ambiente

| Plataforma | Gerenciador | Observação |
|---|---|---|
| Chrome (Mac) | Tampermonkey | Primeira plataforma de desenvolvimento e teste. Pode ser necessário habilitar o modo desenvolvedor / "permitir scripts de usuário" no Chrome. |
| Safari (iPhone) | App **Userscripts** | Fase posterior. Chrome do iOS não aceita extensões. |

### Metadados e permissões

- `@match`: `https://x.com/*`, `https://twitter.com/*`
- `@run-at`: `document-idle`
- `@grant`: `GM_xmlhttpRequest`, `GM_setValue`, `GM_getValue`, `GM_deleteValue`
- `@connect`: host da API (`localhost` no desenvolvimento; o domínio do servidor depois)

**Por quê `GM_xmlhttpRequest`:** a política de segurança do x.com bloqueia `fetch` da página para outros domínios. O `GM_xmlhttpRequest` roda fora do alcance da página e não sofre esse bloqueio. Também mantém a chave de API fora do alcance de qualquer código do X.

**Por quê `GM_setValue/GM_getValue`:** o armazenamento é do gerenciador de scripts, não do `localStorage` do x.com. Ali ficam a chave da API e a URL da API.

> Consequência: com `@grant` ativo, o script roda em um sandbox. Ele **lê o DOM normalmente**, mas não intercepta `fetch`/XHR da página. Isso é compatível com a decisão de não usar o JSON interno do X.

## Configuração

| Chave | Padrão | Descrição |
|---|---|---|
| `apiBaseUrl` | `http://localhost:8010` | Base da API. Pedido na primeira execução. |
| `apiKey` | — | Chave da API. Pedida na primeira execução; **nunca** escrita no arquivo. |
| `feedUrl` | `https://x.com/home` | Feed. Para uma Lista: `https://x.com/i/lists/<ID>`. |
| `feedTabIndex` | `1` | Aba (0-based) a selecionar em `/home`. `1` = "Seguindo". `null` para listas. |
| `maxSteps` | sem limite | Passos de rolagem por busca (o que limita são `maxCollect` e `maxMs`). |
| `maxCollect` | sem limite (normal) / `900` (profunda) | Máximo de aparições por busca. |
| `maxMs` | sem limite (normal) / 45 min (profunda) | Tempo máximo da busca. |
| `olderRun` | `20` | Originais consecutivos anteriores à fronteira que encerram a busca. |
| `stepDelayMs` | `[900, 1700]` | Pausa aleatória entre passos. |
| `stepSize` | `0.7 × altura da janela` | Distância de cada rolagem. |
| `prefetch` | desligado | Reservado (cartão próprio / imagens), fora do escopo inicial. |

Trocar o feed deve ser um menu simples ("Trocar feed…") que grava `feedUrl`/`feedTabIndex`. Selecionar a aba "Seguindo" por **posição** (não por texto) evita depender do idioma.

## Módulos

Manter a dependência da estrutura do X isolada:

1. **`x-dom` (único módulo que conhece o X):** leitura de posts, reposters, abas, esqueleto.
2. **`scanner`:** rolagem e coleta.
3. **`queue`:** lógica de posição, próxima/anterior, cobertura de threads.
4. **`api`:** cliente da API (via `GM_xmlhttpRequest`).
5. **`ui`:** tela de busca, barra flutuante, menus, avisos.
6. **`state`:** máquina de fases e persistência local mínima.

## `x-dom`: como reconhecer posts

### Princípio

Ancorar no que é visível e estável para o usuário, **nunca em classes CSS** (geradas, mudam a cada versão).

### Âncoras, da mais para a menos estável

1. **Link do post:** `<a href="/<usuario>/status/<ID>">` que contenha um `<time>`. Padrão de caminho: `^/([^/]+)/status/(\d+)$`.
2. **Elemento `<time>`** dentro do link (distingue o post de links soltos no texto).
3. **`article[data-testid="tweet"]`** como contêiner (pista, não requisito).
4. **`article`** semântico como reserva.

Em cada `article`, o **primeiro** link que cumpre (1)+(2) é o post principal; links posteriores pertencem a posts citados dentro dele.

### Dados extraídos por post

| Campo | Fonte |
|---|---|
| `tweet_id` | grupo numérico do link do post |
| `author` | primeiro segmento do caminho do link |
| `url` | `https://x.com/<author>/status/<tweet_id>` |
| `reposter` | link de perfil (`^/[^/]+$`) dentro de `[data-testid="socialContext"]`, se diferente de `author` |
| `kind` | `repost` se há `reposter`; senão `post` (refinar depois: `reply`, `quote`) |
| `appearance_key` | `<tweet_id>\|<reposter em minúsculas ou vazio>` |

O repostador é lido pelo **href do perfil**, não pelo texto da frase ("fulano repostou"), para independer de idioma. Se o contexto social não tiver link de perfil (ex.: "Fixado"), não é repost.

Anúncios não têm link de post com `<time>` e são descartados naturalmente.

### Verificador de saúde

Falha se:
- o feed não mostra nenhum `article` em até ~15 s; ou
- existem `article`s, mas nenhum deles resulta em post reconhecido; ou
- uma busca termina com zero aparições e a fila local estava vazia.

Ao falhar: interrompe a fase de busca, gera o **esqueleto** do primeiro `article` (tags, `data-testid`, `role`, padrão de `href` com IDs/usuários mascarados; **sem texto**, profundidade ≤ 14, ≤ 400 nós), envia a `POST /health/skeleton` e mostra um aviso com botão "copiar esqueleto". Nunca falhar em silêncio.

## `scanner`: busca de novas

```
entrada: fronteira de tempo (olderThanMs) e limites
saída:   sequência de aparições (do mais novo ao mais antigo), boundaryReached, reason
```

(Desde 2026-12-10 a busca **normal** e a **profunda** usam o mesmo motor, de tempo; só muda a fronteira. Não há mais âncoras.)

1. Rola ao topo; espera ~800 ms.
2. Em cada passo, lê os posts visíveis em ordem de DOM; para cada um:
   - se já visto neste scan, ignora; anúncio (`promoted`) é descartado;
   - senão, adiciona à sequência e confere a fronteira (`olderRun`, abaixo).
3. Condições de parada: **20 originais consecutivos anteriores à fronteira** (`time_boundary`; `boundaryReached = true` ⇒ o envio vai com `anchor_found = true`, sem lacuna); `maxCollect`; `maxMs`; fim do feed (altura estável por 3 passos); cancelamento. Qualquer parada sem fronteira envia `anchor_found = false` e a API marca `gap_before` na primeira entrada nova (quando a fila já tinha entradas).
4. Rola `stepSize` e espera um tempo aleatório em `stepDelayMs`.
5. Mostra progresso na tela própria; botão "Cancelar".

O feed é virtualizado (só os posts perto da tela estão no DOM), por isso a leitura é feita **a cada passo**.

## `queue`: leitura e cobertura

- **Posição:** vem da API (`GET /state`) e é atualizada em cada mudança de entrada.
- **Próxima:** marca visualização da atual e das cobertas por ela; vai para a próxima não coberta; se não houver, dispara busca.
- **Anterior:** volta à entrada anterior não coberta (não desfaz visualizações).
- **Entradas cobertas** são puladas na navegação.

### Threads e respostas (cobertura)

Preferência do dono: abrir o **último post** da thread; o mesmo para respostas (a resposta mostra o post respondido acima). (Atualizado na 0.8.5: o script não rola mais ao topo; a página fica como o X a abriu.)

Verificação na hora de exibir a entrada `E`:

1. Aguarda a página de `E` renderizar (`article` presente) e ~2 s adicionais.
2. Lê, em ordem de DOM, os posts da página. A partir do post focal (`E.tweet_id`), percorre os seguintes **enquanto o autor for o mesmo** (cadeia contígua do autor).
3. Se há pelo menos um pedaço após o focal, o **último** da cadeia é o destino: navega para ele (sem rolar ao topo desde a 0.8.5).
4. Depois de a página de destino renderizar, coleta os IDs de posts **efetivamente presentes** no DOM. Para cada entrada **não lida** da fila com esse ID e mesmo autor: `covered = true`, `covered_by = <entrada de destino>`.
5. A barra mostra "inclui N posts desta thread".

Regras de segurança contra pular posts:

- **Só a conversa conta.** `xdom.pageItems` lê apenas a coluna principal e **para no primeiro título de seção** depois do primeiro post ("Descubra mais"...). Tudo depois é recomendação do X, mesmo do mesmo autor e com ID maior (causa do bug visto em 2026-10-04: saltava para um post de outra conversa e o marcava como coberto/visto).

- **Nunca** agrupar por vizinhança na lista (mesmo autor/horário). Só o que aparece encadeado na página.
- Só marcar como coberto o que está **no DOM** da página final.
- Pedaços escondidos por "mostrar mais" **não** são cobertos e permanecem na fila.
- Cobertura é **reversível** (menu "reabrir cobertos").
- Respostas entre contas **diferentes**: ao abrir uma resposta, **todos os posts acima dela** na conversa (de qualquer autor) que ainda estão por ler na fila viram o **mesmo registro** (`ancestor_ids` do `cover`); a tela já mostra a cadeia de cima para baixo. Descendentes de outro autor **não** são cobertos (podem ser ramos irmãos).
- Pedaço novo de thread já lida → nova entrada, com a etiqueta de continuação.

> A experiência do salto (mostrar brevemente o post 1 ou uma tela de "carregando") fica como pendência para ajuste na prática.

## Navegação

- **Objetivo:** não recarregar o código do X a cada post.
- **Mecanismo 1 (preferencial):** navegação interna do roteador do X (por exemplo, mudar o histórico e notificar o roteador). **Precisa ser validado na prática**; pode não funcionar de forma confiável.
- **Mecanismo 2 (fallback):** `location.assign(url)`. Como a página recarrega e o script reinicia, **o estado de fase precisa ser persistente** (API + cache mínimo do gerenciador), para retomar sozinho.
- A decisão entre 1 e 2 é encapsulada numa função `go(url)`, para trocar sem tocar no resto.

### Pós-carregamento de uma página de post

- Esperar o `article` principal. (Até a 0.8.4 o script rolava ao topo por ~3 s; **removido na 0.8.5**: a página fica como o X a abriu, que rola até o post focal sozinho.)

## Máquina de fases

| Fase | Significado |
|---|---|
| `idle` | Lendo normalmente. |
| `fetching` | Em busca de novas (tela própria visível, feed sendo rolado). |
| `error` | Verificador de saúde falhou; aguardando ação do dono. |

Transições: `idle → fetching` (fila acabou ou "Buscar novas"); `fetching → idle` (sucesso); `fetching → error` (falha); `error → idle` (dono resolve/cancela). Se a fase for `fetching` mas a página atual não for o feed, mostra botão "Continuar busca" (nunca redireciona em loop).

Se a página for de login (`/i/flow/login`, `/login`), o script não age.

## UI (versão 0.2)

### Barra inferior (substitui a barra de navegação do X)

- Fica fixa no rodapé e **reserva espaço** no fim da página (`padding-bottom` no `<html>`, medido por `ResizeObserver`), então não tapa conteúdo.
- A barra de navegação inferior do X é **escondida** (menu "Barra do X"). Ela é reconhecida pelo comportamento, não por classe: um `<nav>` dentro de um contêiner `position: fixed`, colado embaixo e largo (`xdom.findBottomBars`).
- **Modo leitura:** `◀` 40% · centro 20% · `▶` 40%. O centro mostra a posição ("4 / 9") e, acima dela, o aviso do momento ("12 novos · ⚠ pode haver lacuna", "Você está em dia"), que some em ~6 s.
- **Modo navegação:** `⋯` · 🏠 · centro · 🔔 · ✉️ (cada 20%). 🏠 volta ao feed (e a retomada automática reabre a leitura).
- **Alternar o modo:** tocar no centro. **Pressão longa** no centro abre o menu em qualquer modo.
- Quando a fila acaba, `▶` vira `⟳` (buscar novas).

### Configurações (salvas no gerenciador de scripts; menu `⋯`)

| Opção | Valores | Efeito |
|---|---|---|
| Mão | ambas (largura total) · esquerda · direita | Nas duas últimas a barra ocupa ~65% da largura, colada ao lado escolhido (uso com uma mão). |
| Botões | ambos · só avançar · só voltar | Com um só botão: 80% / centro 20%. |
| Barra do X | escondida · visível | |
| Retomar automaticamente, Navegação interna | sim · não | |

### Etiquetas dentro da página (`src/labels.js`)

Estilo do "fulano repostou" nativo do X: **texto cinza discreto, largura inteira, acima do avatar e do nome**, sem fundo colorido; `@fulano` é link para o perfil.

- **Faixa do post da fila:** "↻ @fulano repostou", "👁 Visto em…", "⛓ inclui N posts desta thread", "⚠ pode haver posts não capturados…" (esta em âmbar).
- **Aviso de repost no topo da tela:** se o post repostado **não** é o primeiro da página (há cadeia acima), o primeiro post ganha "↻ Fulano repostou uma mensagem dessa thread". Se o primeiro já é o repostado, só a faixa dele aparece.
- **Posição no DOM:** a faixa é **irmã imediatamente anterior ao `<article>`**, e não filha. Os filhos do `article` do X ficam lado a lado, então um filho novo virava uma coluna estreita (defeito visto na 0.2.0 e corrigido na 0.2.1).
- O X redesenha posts o tempo todo: um `MutationObserver` reexecuta `Labels.sync`, que é **idempotente** (só escreve no DOM se algo mudou), então não há laço de mutação.
- (Removido na 0.8.5) A página não é mais rolada ao topo pelo script.

### Datas

Formato brasileiro: `dd/mm/aaaa às hh:mm`, fuso do aparelho. A API guarda em UTC.

### Fora do escopo: "sempre abrir a versão mobile"

O X escolhe o layout mobile pela **largura da janela**; um userscript não consegue alterar a largura nem o user-agent. No iPhone o layout mobile já é o padrão. No computador, é preciso uma janela estreita.

## Discrição e ritmo

- Rolagem só quando o dono dispara (fila acabou ou botão).
- Passos moderados, pausas aleatórias, limites de passos e posts.
- Somente leitura: nunca clicar em curtir, repostar, seguir ou postar.
- Nunca automatizar login; o dono entra manualmente no X.
- Se o X exibir verificação, captcha ou aviso, **parar** e avisar. Nunca tentar contornar.

## Comunicação com a API

- Toda chamada via `GM_xmlhttpRequest`, com `Authorization: Bearer <apiKey>` e `Content-Type: application/json`.
- Erros 401 → pedir a chave de novo. Erros de rede → aviso e nova tentativa manual; a leitura local atual continua possível.
- Idempotência: reenviar o mesmo lote não duplica (ver `04-api.md`).

## Testes do userscript

- **Unitários (sem navegador):** funções puras (parse de href, chaves de aparição, ordenação, cálculo de próxima/cobertas) isoladas em funções testáveis.
- **Fixtures de DOM:** HTML de `article` anonimizado, guardado em `userscript/tests/fixtures`, para testar o `x-dom` offline.
- **Manual, com a conta do dono:** checklist em `08-roteiro.md`.

## Iphone (fase posterior)

- Instalar o app **Userscripts**, habilitar a extensão no Safari, apontar a pasta de scripts.
- `@connect` para o domínio HTTPS do servidor (o Safari bloqueia conteúdo misto).
- Verificar compatibilidade de `GM_xmlhttpRequest` e `GM_setValue` no Userscripts.
- Aba precisa ficar em primeiro plano durante a busca.


## Busca: por que não para no primeiro item conhecido (0.3.0)

O X **reagrupa conversas**: quando um post antigo ganha respostas, ele sobe no feed junto delas, ficando *acima* de posts novos. Parar no primeiro item conhecido fazia a busca perder tudo que ficava abaixo dele (6 posts reais foram perdidos assim em 2026-10-04). Primeiro a busca passou a exigir vários conhecidos seguidos; **desde 2026-12-10 não há âncoras**: a normal também para por tempo (seção "0.9.0", abaixo), que tem o mesmo cuidado (20 originais seguidos anteriores à fronteira).

- se o X demora a desenhar, o scanner espera alguns instantes antes de rolar mais (não pula posts);
- menu "Buscar novas (varredura profunda)" para recuperar lacunas antigas.

### Conversas no feed

`Core.clusterize`: corrida de itens **consecutivos, sem reposts, com ID crescente de cima para baixo e ligados pela linha de conversa do X** = conversa (raiz, respostas). (Até a 0.10.6 bastava o ID crescente; ver 0.10.7.) Verificado com o Seguindo real: `[703, RicardoPF, venecasagrande]` e `[militaofernand, flamengomeumund, flamengomeumund]` aparecem assim. Cada conversa vira **um registro** com a última resposta como referência; ao abrir a página da referência o script cobre os posts acima dela (`ancestor_ids`) e chama `settle` para confirmar o que a página mostra e soltar o resto.


## Ordem padrão da fila (0.3.1)

- A fila **não segue o reagrupamento do X** para o que você ainda não leu: se o post do João (10h) não foi lido e o José responde às 12h, o registro continua na posição das 10h; só o **link** passa a abrir a resposta do José (a conversa inteira aparece, de cima para baixo).
- **Exceção:** se o post do João **já foi lido**, a resposta do José entra como registro novo no fim da fila (com o "Visto em" do que você já tinha visto).
- O script abre a página de `open_id` (a resposta mais recente), reconhece essa página como "da fila" e rotula/cobre a partir dela.


## 0.4.0: nome de quem repostou e ordem por horário

- A etiqueta mostra o **nome de exibição** de quem repostou (link para o perfil). O nome é lido do elemento com `dir` dentro do contexto social do post (`<span dir="ltr">Nome</span> repostou`), então independe do idioma; sem ele, aparece o `@`.
- Novas entradas entram **entre as não lidas, pelo horário do tweet original** (ver `04-api.md`, "Posição na fila"). O script só pergunta "qual é a próxima" e abre a primeira não lida depois do cursor.


## 0.5.0: contas seguidas

- **Leitura completa (uma vez):** o script abre `x.com/<seu usuário>/following`, rola até o fim da lista (esperando a rolagem infinita carregar) e envia a lista para a API. Dispara sozinho na primeira busca, se a lista nunca foi lida e não falhou nas últimas 24 h, e a qualquer hora pelo menu **Atualizar contas seguidas**. A lista só substitui a anterior se a leitura **terminou**; cancelar ou estourar o limite não sobrescreve nada. Seu @ vem do link do perfil na navegação do X (`AppTabBar_Profile_Link`); o guardado só vale se a página não o mostrar.
- **Ao vivo:** o script observa os botões `data-testid="<id>-follow|unfollow"`. Depois de um clique (e, para deixar de seguir, depois de confirmar na janela do X), espera o **resultado** (o botão trocar de "seguir" para "seguindo" ou o contrário) e só então envia `add`/`remove` para a API. Cancelar a confirmação não registra nada. O @ vem do cartão do usuário, do cartão que aparece ao passar o mouse ou da URL do perfil; se não der para saber, marca a lista como possivelmente desatualizada (⚠ no menu) em vez de adivinhar. Operações que falham ficam numa fila local e são reenviadas depois.
- **Lembretes:** a barra avisa quando a lista nunca foi lida ou tem mais de 30 dias.
- Mudanças feitas **fora** do script (app do X no celular, outro navegador) não são vistas: use o botão do menu.
- Nunca clica em nada: só lê a página e escuta os cliques seus.


## 0.5.1: lacunas e "Ver novos posts" na busca

O que foi confirmado na página real: o botão do topo é `<button>` com `data-testid="pillLabel"` ("Ver novos posts"); o "Mostrar mais" que aparece é `tweet-text-show-more-link` e fica **dentro** de um post (só expande texto longo, não esconde posts). **Células de lacuna entre posts não puderam ser reproduzidas** (a conta de teste segue poucas contas), então o tratamento é genérico e conservador:

- No início da busca, clica em **"Ver novos posts"** se existir (inclui o que chegou depois de o feed carregar).
- Durante a rolagem, se há na tela uma **célula sem post, sem usuário, sem links e com UM botão** de texto curto que bate numa lista fechada (`Mostrar mais`, `Show more`, `Ver mais`, `Load more`, `Mostrar N posts`...), clica nele e **relê o mesmo trecho** antes de rolar. Nunca clica em promoções ("Inscrever-se"), "Quem seguir", botões de seguir, células com links, nem no "Mostrar mais" de dentro de um post.
- Até 40 cliques por busca. Se uma lacuna **não puder ser aberta** (limite), a busca marca `anchor_found = false`: a primeira entrada nova recebe `gap_before` e a barra avisa "pode haver lacuna" — nada é pulado em silêncio.
- Os posts de uma lacuna recém-aberta entram **no meio**, na ordem do feed (cada item novo é inserido junto do vizinho que o X mostra acima dele).
- Se o X usar outro texto/estrutura para a lacuna, o botão não é reconhecido e a busca segue como antes; nesse caso mande o esqueleto/captura para eu incluir.


## 0.6.0: comandos pela URL (atalho do iPhone, favoritos)

O script entende o parâmetro `nx` na URL do X e executa o comando assim que a página carrega (e limpa o parâmetro da barra de endereço, então recarregar a página não repete a ação). O comando vale por 2 minutos depois da abertura.

| URL | Efeito |
|---|---|
| `https://x.com/home?nx=update` | Busca novas (igual a "Buscar novas agora"). |
| `https://x.com/home?nx=deep` | Busca com varredura profunda. |
| `https://x.com/home?nx=following` | Lê/atualiza as contas seguidas. |
| `https://x.com/home?nx=read` | Continua a leitura. |

Valores desconhecidos são ignorados (e removidos da URL). Todos só fazem o que você já faria pelo menu; nada é destrutivo.

### Atalho no iPhone (app Atalhos)
1. Atalhos → **+** → ação **Abrir URLs** → URL `x-safari-https://x.com/home?nx=update`.
2. Dar um nome (ex.: "Atualizar notícias") → ⓘ → **Adicionar à Tela de Início**.
3. Opcional: **Automação** → "Hora do dia" → **Executar o Atalho** (sem pedir confirmação, se o iOS permitir) nos horários desejados.

Por que `x-safari-https://` e não `https://`: um link `https://x.com/...` aberto de outro app costuma ir para o **app do X** (links universais), onde o script não roda. O esquema `x-safari-https://` força o **Safari**. Se o iOS não aceitar, alternativas: um favorito do Safari com a URL (abre direto no Safari) ou colar a URL no Safari.

O script só roda no Safari (extensão Userscripts), não no app do X nem em aplicativos "adicionados à Tela de Início" como web app.


## 0.6.2: texto do repost

A etiqueta diz **"↻ Fulano repostou"** (nome de exibição; sem nome, o @), e no plural **"↻ Ana e Beto repostaram"** / **"↻ Ana, Beto e Caio repostaram"**. O aviso no topo da tela fica **"↻ Fulano repostou uma mensagem dessa thread"**.

## 0.6.3 e 0.6.4: armazenamento no app Userscripts (iOS)

No app Userscripts, `GM_getValue`/`GM_setValue` devolvem Promise (no Tampermonkey são síncronos). A leitura síncrona falhava e o script pedia a configuração da API a cada carga. Agora o `main.js` lê todas as chaves uma vez antes de iniciar (`gm.load()`), usa um cache em memória e grava com `GM_setValue` sem depender do retorno.

0.6.4: o Userscripts só fornece as APIs pedidas por `@grant` e o armazenamento dele é `GM.getValue`/`GM.setValue` (com ponto); as versões com sublinhado podem não existir lá, e a gravação falhava em silêncio. O cabeçalho agora pede os dois pares e o código usa o que existir.

0.6.6: a faixa "Abrir no app X" do topo (X mobile) é escondida junto com a barra inferior (opção "Barra do X"). Reconhecida pelo texto e pelo tamanho (faixa baixa e larga, sem posts dentro), sem depender de classes. `notixias-sem-banner.user.js` (remove a tag `apple-itunes-app`) ficou como tentativa que não resolveu; pode ser apagado.

0.6.7: o `@name` voltou a ser só `notiXias`. O gerenciador usa o nome para identificar o script e guardar a configuração; com a versão no nome, cada atualização criava um script novo e a API era pedida de novo. A versão agora aparece no `@description` e no último item do menu ⋯ ("notiXias versão X"). Nunca mais mude o `@name` nem o `@namespace`.

0.6.8: ao terminar uma busca de novas, o script **não avança** para o primeiro post novo: volta para a entrada em que você estava (a posição de leitura) e mostra "N novos" na barra; você segue com ▶. Só abre o primeiro novo se ainda não existir posição de leitura.

0.7.1: menu ⋯ → **Execuções…** (histórico em tela cheia, mais recente no topo: manual/automática, normal/profunda, horário e resultado). Cada busca informa `run: { source, mode }` à API; falhas vão para `POST /runs`.

0.7.2: o topo de **Execuções…** mostra a próxima execução automática (horário sorteado, normal ou profunda, tempo restante) ou o estado do robô (pausado, aguardando sessão).

0.7.3: **idade do post ao lado do nome** nas páginas de post (focal, thread e respostas): "Nome ✓ · 35 h @usuario". Calculada pelo ID do post (snowflake), sempre em `min` ou `h` (nunca dias ou meses: 3 dias = `72 h`). Usa a mesma fonte, tamanho e cor do @; o horário próprio do X na linha do @ é escondido para não duplicar. Atualiza sozinho enquanto a página está aberta. Não roda no feed nem no robô.

0.7.4: a idade do post agora acompanha a disposição do cabeçalho, medida pela posição na tela: **@ na mesma linha do nome** (respostas, feed) -> "Nome ✓ @usuario · 35 h" (no fim de tudo, como no X); **@ abaixo do nome** (post em foco) -> "Nome ✓ · 35 h" / "@usuario". Se a janela mudar de largura, a idade muda de lugar sozinha. Sem medidas (testes) assume o @ abaixo.

0.7.5: saíram do menu ⋯ "Reabrir posts cobertos" e "Exportar dados" (a API mantém `POST /entries/uncover` e `GET /export`; o export também serve para conferências por linha de comando).

0.7.6: ao abrir uma **resposta**, o script abre sozinho o "Mostrar mais" dos posts originais **acima** dela (o botão expande no lugar, sem trocar de página). Só os que estão antes do post aberto; o próprio post e as respostas abaixo não são tocados. Tenta algumas vezes porque o X desenha os de cima aos poucos.

0.7.7: o "Mostrar mais" é aberto em **todos** os posts da página (originais acima, o post aberto e as respostas), não só nos de cima. Cada botão é clicado uma vez; se um clique levar a outra página, o script volta e para.

0.7.8: **velocidade do vídeo**. O X no celular não tem controle de velocidade; quando há um vídeo na tela (pelo menos 30% visível), aparece um botão no canto superior esquerdo dele ("1x"). Cada toque passa para a próxima velocidade: 1x → 1.25x → 1.5x → 2x → 0.75x → 1x. A escolha fica salva (`videoSpeed`) e vale para os próximos vídeos; em 1x o script não mexe em nada. Reaplica a velocidade quando o X recria o vídeo. No player em tela cheia nativo do iOS o botão não aparece (não é página).

0.7.9: o botão de velocidade passou a ficar **dentro do player do X** (`[data-testid="videoComponent"]`, posição absoluta no canto superior esquerdo): rola junto com o vídeo, sem atraso, e **só aparece enquanto os controles do X estão visíveis** (acompanha a opacidade do botão de som `mute-button`). Antes era um botão fixo na tela atualizado a cada 0,6 s, que ficava por cima de tudo durante a rolagem. Fora de um player conhecido, usa o botão fixo e o esconde enquanto a página rola.

0.8.0: o botão de velocidade abre um **menu** com as opções **0,25x · 0,5x · 0,75x · 1x · 1,25x · 1,5x · 1,75x · 2x · 2,5x · 3x** (duas colunas, a atual destacada). Tocar numa opção aplica e fecha; tocar fora também fecha; o menu fecha sozinho se os controles do X sumirem. A altura do menu se limita à do vídeo (rola se o vídeo for pequeno).

0.8.1: nova opção **0,1x** no menu de velocidades (agora 0,1x a 3x). Alguns navegadores recusam velocidades muito baixas (o iOS pode limitar); se recusar, o vídeo segue como estava e o botão continua mostrando a escolha.

0.8.2: nova opção **2,75x** no menu de velocidades (0,1x · 0,25x · 0,5x · 0,75x · 1x · 1,25x · 1,5x · 1,75x · 2x · 2,5x · 2,75x · 3x).

0.8.3: o botão de velocidade foi para o **canto superior direito** do vídeo (no esquerdo coincidia com o botão de voltar), **menor** (28 px) e **mais translúcido**; o menu abre alinhado à direita, com botões também menores.

0.8.4: correção do **1x** no menu de velocidade: o script só alterava o vídeo quando a escolha não era 1x, então voltar a 1x depois de outra velocidade não fazia nada. Agora o vídeo que o script já alterou volta ao normal ao escolher 1x; um vídeo nunca alterado continua sem ser tocado. Regra em `Xdom.applyPlaybackRate` (testada).

0.8.5: **fim do scroll ao topo** ao abrir uma resposta ou a continuação de uma thread: o script não força mais a página para o topo (`pinTop` removido); ela fica do jeito que o X a abriu (normalmente com o post aberto à vista). A busca de novas e a leitura das contas seguidas continuam rolando por conta própria, como antes.

## 0.9.0: nova política da busca profunda

**Feed.** Em vez de parar por âncora e por 400 passos, a profunda agora para por **tempo**:
- Fronteira (atualizada em 2026-12-10): vem da API, `GET /runs/feed-frontier?mode=deep` = **meia-noite (America/Sao_Paulo) do dia em que você viu pela última vez a entrada em que parou** (visualização da entrada do cursor; senão a visualização mais recente; sem nenhuma, agora − 24 h). O userscript registra a fronteira e a origem no console (`[notixias] busca profunda: fronteira=… source=…`) e as manda no `POST /runs/report`.
- Só roda na aba **Seguindo** (a normal também): antes de varrer confere a aba selecionada (`aria-selected`); se o texto não for `seguindo|following`, aborta com o motivo `wrong_tab`.
- Para quando acha **20 posts originais CONSECUTIVOS** (opção `olderRun`) com horário do ID anterior à fronteira. Repost, fixado e **promovido** (anúncio) são ignorados: não contam e não quebram a sequência; um original dentro da janela zera a contagem. Motivo de parada: `time_boundary`. (Substitui a janela deslizante de 30 posts/85%.)
- **Promovidos** são reconhecidos por rótulo de texto/aria-label ("Promovido", "Promoted", "Ad", "Anúncio", "Patrocinado") ou pelo `data-testid="placementTracking"` (`Xdom.parseArticle` marca `promoted: true`); não são coletados (nem na normal, desde 2026-12-10).
- **Não seguidos (2026-12-10):** a busca (normal e profunda, bot e Tampermonkey) lê `/accounts/following` antes de varrer e descarta todo post ORIGINAL (sem reposter, não fixado) cujo autor não está na lista (anúncios que o rótulo não pega); não conta nem quebra a sequência. Reposts de seguidos continuam coletados. Lista indisponível ou vazia: sem filtro (`[notixias] lista de seguidos indisponível; sem filtro`). O log por passo traz `nao_seguidos=`. Filtro em `scanner.js` (opção `followed`).
- A cada rolagem a busca escreve no console `[notixias] feed step (normal|deep) N: vistos=… novos_no_lote=… originais_antes_da_fronteira_na_sequencia=… ignorados=… promovidos=… parse_falhos_na_tela=…` (parse falho = `<article>` sem link de post reconhecível que não é anúncio).
- **Sem limite de passos.** Outras paradas: fim do feed, 900 posts (a API aceita 1000 por envio) ou 45 min.
- Itens já conhecidos **não** encerram a busca; o userscript não busca mais âncoras (`GET /queue/anchor` foi removida).

**Busca normal (2026-12-10).** Mesmo motor da profunda (`olderRun` 20, `dropPromoted`, `wrong_tab`, log por passo), com outra fronteira e outros limites:
- Fronteira: `GET /runs/feed-frontier?mode=normal` = **início (`started_at`) da última execução do feed (normal ou profunda) que terminou bem e gravou posts (`created > 0`), menos 30 min** (`source = last_run`); sem nenhuma, agora − 24 h (`fallback_24h`). Se a chamada falhar, o script usa agora − 24 h. Console: `[notixias] busca normal: fronteira=… source=…`.
- Sem limite de posts, de tempo nem de passos (2026-12-10): para só na fronteira, no fim do feed ou ao cancelar; o robô corta em 60 min.
- Registro: o `POST /queue/append` leva `run: { source, mode: "normal", started_at, frontier, frontier_source }`. `started_at` é o instante em que o script começou a busca (antes de pedir a fronteira): é dele que parte a próxima fronteira. A profunda grava o mesmo `started_at` em `POST /runs/report`.
- `anchor_found` = chegou à fronteira (`time_boundary`) sem lacuna "Mostrar mais" aberta; senão `false`, e a API marca `gap_before` (regras de ordem e lacuna inalteradas).

**Perfis.** Depois do feed, a profunda abre o perfil de **cada conta que você segue** (lista da API), a aba **Posts** e a aba **Respostas** (`/usuario` e `/usuario/with_replies`), uma página por vez:
- Só entram posts **da própria conta**, feitos **depois** da fronteira (o post respondido que aparece acima de uma resposta, reposts e o fixado ficam de fora; o horário de um repost não está no ID).
- Cada aba para ao achar **5 posts anteriores** à fronteira (ou no fim da página, ou em 150 passos).
- Pausa de 1,5 a 4 s entre páginas; conta que não carrega é pulada; **5 perfis seguidos sem leitura** abortam a verificação (registrada como falha).
- Os posts novos vão para a fila pela mesma regra de sempre (horário do post entre os não lidos) e o que já existe é ignorado (dedupe por `id|quem repostou`).

**Registro.** A profunda registra **uma** execução ao final (`POST /runs/report`): totais, quantos novos vieram dos perfis, perfis verificados/sem leitura. **A fronteira só avança se o relatório chegar**: uma profunda interrompida não encurta a próxima.

**Robô.** Tempo máximo de uma profunda: 120 min (a normal continua em 25).

0.9.1: no modo robô o script emite um batimento de progresso (`nx_beat`) em cada passo, para o robô do servidor detectar travamento (ver `docs/11-robo.md`). Sem mudança para você.

0.9.2: **rolagem ao topo de volta, mas escondida atrás de uma tela de carregamento.** Ao abrir um post da fila, uma tela preta de tela inteira com um indicador girando cobre a página (já na saída do post anterior, em `openEntry`) enquanto o script faz tudo o que mexe no que se vê: rola ao topo, abre os "Mostrar mais" e, se for o caso, salta para o fim de uma thread. Só então fixa o topo e revela o post pronto num **fade out suave** (0,45 s). A conferência da conversa (cobertura) roda depois, sem mudar a tela. Se o post for uma continuação de thread, a tela de carregamento continua até a página de destino ficar pronta. Páginas fora da fila não ganham tela de carregamento. Rede de segurança: some sozinha em 25 s.

0.9.3: a abertura de um post ficou bem mais rápida: no lugar das pausas fixas (2 s para o X desenhar + até 1,4 s procurando "Mostrar mais"), o script espera a conversa **parar de mudar** (o número de posts desenhados fica igual por 0,45 s, no máximo 2,5 s), olha o primeiro "Mostrar mais" em 0,25 s e espera 0,3 s depois de cada clique. Tipicamente cerca de 1 s de tela de carregamento. Custo: se o X desenhar um post de cima depois da página ter "assentado", o "Mostrar mais" dele pode ficar sem abrir.

## 0.10.0: profunda do feed e verificação de perfis separadas

- Menu ⋯: **"Buscar novas (varredura profunda do feed)"** (só o feed, até a fronteira de tempo; sem entrar nos perfis) e **"Verificar perfis de quem sigo (profunda)"** (só os perfis, aba Posts e Respostas; fronteira própria, máximo 24 h). Comandos de URL: `?nx=deep` e `?nx=profiles`.
- Histórico (**Execuções…**): tipos "Normal", "Profunda (feed)" e "Profunda (perfis)"; linhas amarelas de **"Busca solicitada (leitura)"** com o motivo e de **"Próxima busca antecipada"**; uma busca feita por pedido mostra **"Motivo: …"**; a próxima automática mostra quantas não lidas havia ao sortear.
- O robô registra o motivo em `nx_why` (armazenamento do script) e a execução o grava (`trigger`).

0.10.1: **post que não existe mais** (apagado, conta suspensa/protegida, página inexistente): o script reconhece o aviso do X (`error-detail`, `emptyState` ou uma célula "foi excluído"/"indisponível", só fora dos posts) assim que ele aparece, **marca a entrada como vista e abre a próxima**, com o aviso "Post indisponível (apagado?): pulado". A tela de carregamento não fica mais esperando os 10 s. Se o que sumiu foi só o fim de uma thread (destino do salto), volta à entrada original, sem tentar o salto de novo (`noJump`).

0.10.2: a tela de carregamento diz **o que está abrindo**: "Abrindo o post de @autor" ou "Abrindo o repost de Nome" (nome de exibição do reposter quando a API o conhece; vários: "Ana, Beto e Caio"; mais de 3: "Ana, Beto e mais 2"). O texto fica guardado em `nx_view.label`, então reaparece ao recarregar o post.

0.10.3: a tela de carregamento dura **no máximo 3 segundos** (antes, 25 s de rede de segurança). A contagem começa quando a tela aparece e **não reinicia** se ela for pedida de novo durante a mesma abertura (por exemplo, no salto de uma thread); a rolagem ao topo também termina em 3 s. Se a página ainda estiver se ajustando nesse ponto, o fade acontece mesmo assim.

0.10.4: a barra do topo da página de post ("← Post") deixa de ser fixa: no X ela é `position: sticky; top: 0` (53 px, fundo translúcido com desfoque) e, ao rolar ao topo, ficava na frente do primeiro post. Agora ela é solta (`position: static`) e faz parte da página, no topo, rolando junto com o conteúdo. Reconhecida pelo botão de voltar (`app-bar-back`) ou, sem ele, pelo primeiro título da coluna; os ancestrais sticky/fixed até a coluna principal são soltos. Reaplicada a cada 150 ms durante a abertura e a cada 1,5 s depois, caso o X recrie a barra. Só em páginas de post.

0.10.5: dois ajustes na idade do post ao lado do nome.
- **Horário duplicado corrigido.** O horário próprio do X ("· 16 h") era escondido só uma vez, na criação do nosso; ao redesenhar uma resposta o X recriava o elemento e ele reaparecia ao lado do nosso ("· 16 h · 16 h"). Agora a esconde a cada passada e de forma independente do aninhamento (computador ou celular): para cada `<time>` do cabeçalho, sobe até o maior ancestral que ainda não contém o link do @ e esconde esse ancestral e o "·" logo antes.
- **Nova escala:** menos de 1 h `N min`; até 47 h `N h`; **2 dias ou mais `N d`**; **1 mês ou mais `N mês(es) e N d`**; **1 ano ou mais `N ano(s) e N mês(es)`**. Meses e anos são de calendário (com o dia ajustado ao tamanho do mês, ex.: 31/jan → 1/mar = "1 mês e 1 d"); sem resto, o resto some ("1 mês", "1 ano").

0.10.6: a escala de dias, meses e anos fica **abreviada**: `4d`, `1m 5d`, `2m 16d`, `1a`, `1a 2m` (d = dias, m = meses, a = anos; sem plural nem por extenso). Minutos e horas seguem como `35 min` e `35 h`. Sem resto, ele some (`1m`, `1a`).

0.10.7: **correção das conversas falsas.** O detector de conversa do feed só exigia IDs crescentes de cima para baixo; como o feed do X não é cronológico, dois posts AVULSOS em sequência (ex.: @Flamengo 20:35 e @Flazone_ 21:20, que não é resposta de ninguém) viravam uma "conversa": um único registro na hora do primeiro (20:35) que abria a página do segundo (21:20), parecendo "fora de ordem". Agora é exigida a **linha vertical que o X desenha entre as fotos de perfil** de uma conversa: a célula de cima tem uma linha que chega ao fim dela (`linkNext`) e a de baixo tem um pedaço de linha no começo (`linkPrev`), medidas em `Xdom.threadLinks` (largura até 3 px, fundo com cor, encostada no topo/fim da célula). Conferido no feed real: as 3 conversas verdadeiras (inclusive entre autores diferentes) têm as linhas e continuam; posts avulsos não têm. Sem medida de layout (página oculta, testes), vale a regra antiga só pelos IDs. Registros antigos já criados pela regra errada não são alterados.

0.11.0: menu ⋯ → **Enviar sessão do X para o robô** (precisa do `@grant GM_cookie`, que o Tampermonkey pede para aprovar ao atualizar o script). Ver `docs/11-robo.md`.

0.11.1: **o vídeo nunca avança sozinho para o próximo ao terminar.** O X no celular pula para o próximo vídeo quando o evento `ended` dispara (o app tem um botão para desligar o avanço automático; a web não). O script registra um ouvinte de **captura em `window`** (o primeiro da cadeia) que, para eventos `ended` de `<video>`, chama `stopImmediatePropagation()` e pausa: nenhum ouvinte do X (no vídeo ou em ancestrais) vê o fim e o vídeo fica parado no último quadro (tocar de novo recomeça). Menu ⋯ → **"Vídeo avança sozinho: não/sim"** liga e desliga (padrão: não avança). Não testado no visualizador de vídeos do celular de verdade; se o X avançar por outro caminho (um temporizador, por exemplo), o `ended` bloqueado não basta.

0.11.2: **a tela de carregamento não "pula" mais por baixo.** No Safari do iPhone as barras do navegador recolhem e voltam (sobretudo quando a página é rolada ao topo) e uma tela `position: fixed; inset: 0` encolhe/cresce junto, deixando a borda de baixo aparecer e o conteúdo "pular". Agora o fundo preto é bem maior que a tela (`top: -120px`, altura `100lvh + 400px`, que cobre a barra de baixo do Safari e a nossa), o indicador fica num contêiner próprio centralizado na parte visível, e `touch-action: none`/`overscroll-behavior: none` impedem a página de baixo de rolar por toques na tela de carregamento.

0.11.3: **a tela de carregamento passa a TRAVAR a rolagem da página por baixo.** Aumentar o fundo (0.11.2) não bastava: enquanto a página por baixo rolava (o script rola ao topo; o X rola até o post), o Safari do iPhone recolhia/mostrava as barras e a camada fixa acompanhava, "pulando". Agora, enquanto ela está de pé, `<html>` fica sem overflow e `<body>` fixo (padrão para iOS, deslocado pelo quanto estava rolado): nada rola, as barras não mexem e a camada não varia. Ao terminar, destrava, vai ao topo (ainda coberto) e só então começa o fade; o topo é segurado por 0,6 s caso o X tente rolar até o post. A camada fica anexada a `<html>` (não ao `<body>` travado). Rede de segurança: some e destrava sozinha em 3 s.

0.12.0: **a barra do topo ("← Post") é substituída por uma NOSSA.** Soltar a original por CSS (0.10.4) não bastava: o X a recolocava por cima do primeiro post no iPhone. Agora ela é **escondida inteira** (o maior ancestral que é sticky/fixed ou uma faixa de até 90 px, sem nunca engolir posts) e uma barra própria entra no fluxo da página, logo antes dela: seta de voltar (`history.back()`), o mesmo título ("Post"/"Conversa") e as cores do tema do X. Nada de fixo/sticky: rola junto com o conteúdo. Garantida uma só, reposicionada se o X recriar a original. Só em páginas de post.

0.12.1: **a barra própria (0.12.0) não funcionava no CELULAR; corrigido.** Investigado numa janela de 421 px: no layout do celular a barra "← Post" **não está dentro da coluna principal**; ela fica numa camada separada, `position: fixed` (`[data-testid="TopNavBar"]` dentro de um contêiner fixo h=0, dentro de uma camada `absolute`), e o primeiro post começa em y=0, **por baixo** dela (a lista é virtualizada em células `absolute`). A 0.12.0 procurava a barra só dentro da coluna e nem a encontrava. Agora: (1) a barra é procurada na página inteira (`TopNavBar` ou o botão de voltar); (2) o **maior ancestral fixo/sticky** dela é escondido inteiro, sem nunca conter posts, a coluna principal ou a barra de baixo; (3) a nossa barra entra como **primeiro filho do conteúdo da coluna**, no fluxo, empurrando a lista para baixo (conferido: o primeiro post vai de y=0 para y=53; com a página rolada 500 px a barra está em y=−500, ou seja, rola junto).

0.12.2: **a barra própria fica realmente no topo no iPhone.** Reproduzido com o mecanismo do Safari (WebKit simulando iPhone 13, mesma sessão do robô): no celular o X reserva, no fluxo da página, um bloco vazio (`<header role="banner">` com um `<div style="height: 50px">`, sem link/botão/texto) do tamanho da barra fixa. Escondida a barra, ele sobrava como uma faixa em branco de 50 px **acima** da nossa. Agora esse espaçador também é escondido, mas só quando é baixo (≤ 70 px) e vazio (sem `a`, `button`, `nav`, `input`, `[role=button]`, `[role=link]` nem texto): a barra lateral do computador (que tem tudo isso) nunca é tocada. Resultado conferido: a barra "← Post" fica no topo (y≈0) e o primeiro post logo abaixo (y≈52), tudo no fluxo, rolando junto.

0.12.3: a barra própria compensa o deslocamento do X (o começo do conteúdo fica um pouco acima da tela: ~10 px no computador, ~1 px no celular), que cortava o topo dela; com a página no topo ela ganha a margem necessária, uma única vez. Conferido também no layout de computador (barra original sticky escondida, a nossa `static`, rolando junto).

0.12.4: a barra própria do topo volta a usar a **fonte sem serifa do X**. Ela herdava a fonte do `<body>`, que no X não é a TwitterChirp (cai na padrão do navegador, com serifa). Agora lê a fonte e a cor do próprio título da barra original no momento da criação (guarda em `data-nx-font`/`data-nx-color`, para sobreviver quando o X redesenha) e, se não conseguir, usa a pilha `TwitterChirp, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif`.

0.13.0: **o vídeo sai da tela cheia quando termina.** No mesmo ouvinte do fim do vídeo (`ended`, em `window`), `Xdom.leaveFullscreen`: (1) player nativo do iPhone (`webkitExitFullscreen()` / `webkitSetPresentationMode('inline')`); (2) Fullscreen API (`document.exitFullscreen()`); (3) se nada disso se aplica e a página é o visualizador de vídeo do X (rota `/usuario/status/ID/video/N`), volta uma página (`history.back()`). Vídeo comum na linha do tempo, que não está em tela cheia, não é tocado. Menu ⋯ → **"Sair da tela cheia ao terminar: sim/não"** (padrão: sim), independente de "Vídeo avança sozinho". Não testado num iPhone real.

0.13.1: a barra própria do topo ficou **menor**: altura mínima 53 → 40 px, título 20 → 16 px, botão de voltar 36 → 30 px (seta 22 → 18 px) e espaçamentos reduzidos.

0.13.2: (1) **o vídeo volta a 1x ao terminar**: a velocidade escolhida vale para um vídeo (`cfg.videoSpeed` volta a 1 e o vídeo também); menu ⋯ → "Voltar a 1x ao terminar: sim/não" (padrão: sim). (2) **Sair da tela cheia "como o botão voltar"**: além do player nativo e do Fullscreen API, volta uma página quando o endereço é o do visualizador (`/usuario/status/ID/video/N`, `/immersive...`, `/i/video(s)`); a página de um post comum nunca volta. Como o endereço exato do visualizador no celular não pôde ser reproduzido fora do aparelho, quando o vídeo termina e **nada** consegue sair da tela cheia o script envia à API um diagnóstico (caminho, histórico, flags de tela cheia, `testid`s; sem texto de posts) como esqueleto com a nota "video terminou sem sair da tela cheia" (`GET /health/skeleton`), para ajustar a regra.

0.14.0: **vídeos: loop e saída da tela de vídeo, a partir do diagnóstico real do iPhone.** O registro enviado pelo próprio script (0.13.2) mostrou que a tela de vídeo do X no celular é a rota **`/usuario/status/ID/mediaViewer?currentTweet=ID&currentTweetUser=usuario`**, uma lista vertical (`vss-scroll-view`) de células `cellInnerDiv-tweet-ID`, cada uma com `immersive-tweet-back-button-ID` (voltar), mute, legendas e pausa; não é tela cheia nativa (`vMode: inline`, sem `fullscreenElement`). Antes só se reconhecia `/video/N`, por isso "voltar" nunca disparava, e bloquear o `ended` não segurava o avanço (o X o ouve antes do script). Agora: (1) **loop**: ao tocar, `video.loop = true`: o vídeo não termina, o `ended` não existe e o X não tem como pular para o próximo; (2) a cada **volta ao começo** (o tempo "dá a volta": `currentTime` passa de >85% para <15% da duração) o script faz o "fim": volta a 1x e, se ligado, **aperta o botão voltar do vídeo que acabou** (`immersive-tweet-back-button-ID` da própria célula) ou, sem ele, `history.back()` na rota `/mediaViewer`. Menu ⋯ → **"Repetir vídeo (loop): sim/não"** (padrão: sim); "Sair da tela cheia ao terminar" e "Voltar a 1x ao terminar" continuam.

0.14.1: **"Post" não fica mais serifado no iPhone.** No Safari o `<h2>` do título do X não define fonte própria (a fonte fica nos elementos de dentro), então o navegador informa a padrão (`-webkit-standard`, com serifa) e a barra própria copiava justamente essa. Agora a fonte e a cor vêm do texto de um post de verdade (`tweetText span`, depois `article span`, depois qualquer `span`), ignorando fontes padrão/serifadas (`-webkit-standard`, `serif`, `Times`, `Georgia`...); sem nenhuma, cai na pilha `TwitterChirp, -apple-system, ... sans-serif`.

0.15.0: (1) **A barra inferior do notiXias some com o vídeo em tela cheia** (ficava na frente): `Xdom.videoFullscreenActive` (tela cheia comum, player nativo do iPhone `webkitDisplayingFullscreen`, ou o visualizador do X: rota `/mediaViewer`/`/immersive`… ou elementos `immersive-*`), checada a cada 0,3 s; `Ui.setBarHidden` só esconde (`display: none !important`) sem desmontar e a faixa reservada na página some junto. (2) **Ao abrir o X volta ao ÚLTIMO aberto, não à primeira não lida**: `Core.resumeAction`: com posição de leitura, reabre essa entrada mesmo já lida (antes, se ela estivesse lida, pulava para a primeira não lida); só sem posição abre a primeira não lida; sem nada, busca novas. Vale para a abertura automática do X, para `?nx=read` e para o ▶ fora de uma entrada.

0.15.1: **post que não existe mais segue na MESMA direção.** Antes, ao voltar (◀) e cair num post apagado, o script o pulava sempre para a frente (marcava como visto e abria a seguinte), o que levava de volta ao post de onde você veio. Agora a direção (`dir: 'back' | 'fwd'`) é guardada com a entrada aberta (`nx_view`): voltando, abre a entrada **anterior** (e continua voltando se também não existir), **sem marcar nada como visto**; avançando (▶, retomar, busca de novas), marca como visto e abre a **seguinte**. Se não houver anterior, fica na página com o aviso "Início da fila: este post não existe mais". `Core.unavailablePlan`.

0.16.0: **o celular/navegador nunca mais busca; quem busca é o servidor.** "Buscar novas agora", "varredura profunda do feed", "Verificar perfis" e o ⟳ (fim da fila) chamam `POST /robot/run-now {mode}`: o robô do servidor (que olha pedidos a cada ~3 s) executa na hora, e a próxima busca automática é sorteada a partir do fim dessa. O script acompanha `GET /robot/running` a cada 3 s, mostra um aviso (pílula escura no topo, com spinner) "Aguardando o servidor… (busca)", e ao terminar mostra "N posts novos" / "Nada novo: você está em dia" / "A busca falhou: …" e **atualiza a contagem da barra** (`api.state()`). Se já há busca rodando (`state.robot.running`), o item do menu e o ▶ (quando ele faria uma busca) ficam **esmaecidos** (continuam clicáveis) e o toque mostra "Já há uma busca em andamento. Aguardando uma busca concluir…" e passa a acompanhar essa. A espera é guardada em `nx_search` (sobrevive à navegação de abrir um post). O varredor local só roda no modo robô (`cfg.bot`). Comandos de lançamento `?nx=update|deep|profiles` pedem a busca ao servidor e retomam a leitura. Histórico: "Busca solicitada (manual)" e "Limpeza diária".

0.16.1: modo robô lê a lista de contas seguidas (`?nx=following`) sem navegar para outra página ao terminar e informa o resultado; `Contas seguidas` aparece nos rótulos do histórico.

0.16.2: o histórico de execuções mostra "Contas seguidas" (quem entrou, quem saiu, quantos posts não lidos foram tirados da fila) e falhas do robô que o script não registrou (página travada, tempo esgotado).

0.16.3: se o robô está parado (`state.robot.paused`: sessão vencida ou 3 falhas), o item do menu vira "⚠ Robô parado: enviar sessão do X agora" e, com "Enviar sessão sozinho se o robô parar" ligado (padrão), o script manda sozinho o login do navegador (Tampermonkey; no máximo a cada 30 min) ao abrir o X. Faixa alta de não lidas agora 45–135 min.

0.16.4: o vídeo repete (loop) **sem sair da tela cheia**: "Sair da tela cheia ao terminar" passa a vir desligado e é desligado uma vez nas instalações que o tinham ligado (dá para religar no menu).

0.16.5: (1) voltar do visualizador de vídeo (`/usuario/status/ID/mediaViewer`) para o post de onde ele veio **não reabre a entrada** (sem tela de carregamento nem rolagem ao topo): só refaz a barra (`viewerStatusId` em `onRoute`); (2) legendas (closed caption) **desligadas por padrão**: desliga as faixas de texto do vídeo e aperta uma vez o botão "Desativar legendas" do player (`Xdom.disableCaptions`, menu "Legendas desligadas por padrão"); depende do `aria-label` do botão do X — não verificado na página real; (3) o script avisa o app do Android (`nx_awake`) quando há vídeo tocando em tela cheia.

0.16.6: **tela deitada em duas colunas** (`Xdom.setLandscapeLayout`, menu "Tela deitada em duas colunas"): na página de um post, com a tela mais larga que alta (≥ 600px) e fora de tela cheia, esconde a navegação lateral, alarga a coluna do X (ancestrais da `primaryColumn` marcados com `data-nx-wide`) e, no post principal, o menor ancestral comum do texto e da mídia vira grade de 2 colunas (texto à esquerda, mídia à direita; mídia de post citado fica de fora). Desfaz tudo ao voltar para em pé. Estrutura do X não verificada na página real: ajustar conforme o uso.

0.16.7: na tela deitada a grade passa a abranger também o cabeçalho do post (`User-Name`): a mídia começa no topo do post, ao lado do nome, e não no topo do texto.

0.16.8: tela deitada — (1) se a estrutura não permitir a grade com o cabeçalho, volta ao menor ancestral comum de texto e mídia (0.16.7 podia deixar de montar a grade); (2) **nenhuma mídia da página passa da altura da tela**: se passar, a largura encolhe na mesma proporção (`fitMediaHeight`, marca `data-nx-fit`, desfeito ao sair do modo).

0.16.9: tela deitada — a grade fica no menor ancestral que contém cabeçalho (`User-Name`), texto e mídia; invólucros entre a grade e a mídia que contêm o texto viram `display: contents` (`data-nx-flat`), assim a mídia começa no topo do post (ao lado de nome/Grok/"...") e o resto vai para a coluna da esquerda. Altura máxima da mídia = altura da tela menos a altura da barra do notiXias.

0.16.10: corrige o encolhimento da mídia na tela deitada (0.16.9 reaplicava o cálculo a cada ciclo e, se a altura não acompanhasse a largura, reduzia a mídia a um quadradinho): agora a largura é aplicada uma vez; se a altura não acompanhar, desfaz e desiste após 3 tentativas.

0.16.11: causa do "quadradinho" na tela deitada: o bloco da mídia tinha `justify-self: start`, e a caixa de mídia do X (largura automática, altura pela proporção) encolhia para a largura do conteúdo. Agora ocupa toda a coluna da direita (`justify-self: stretch`).

0.16.12: tela deitada — **todo tweet com mídia da página** (o principal, as respostas e o post citado dentro de um) ganha a mesma grade texto à esquerda / mídia à direita (`layoutScope`); no post citado (`[role=link]`) só contam o texto, a mídia e o nome dele. Mídia fora de qualquer grade só tem a altura limitada.

0.16.13: tela deitada — post **só com foto/vídeo (sem texto)** e **carrossel/várias fotos** também entram: o texto passa a ser opcional (o cabeçalho é a âncora) e a mídia também é reconhecida por `a[href*="/photo/"]` e `img` de `pbs.twimg.com/media`; várias fotos ficam juntas no bloco da direita.

0.16.14: menu "Enviar diagnóstico do layout": manda para a API (`/health/skeleton`, sem texto de posts) o esqueleto dos 3 primeiros posts da página, já com as marcas `data-nx-*` do layout deitado. Serve para ver na estrutura real do X por que uma foto/vídeo não foi para a coluna da direita.

0.16.15: o diagnóstico do layout passa a incluir, antes do esqueleto, `Xdom.layoutDebug`: por post, mídia própria encontrada, cadeia de ancestrais, se a grade/bloco foram marcados e as medidas reais (display, colunas, retângulos).

0.16.16: (1) mídia dentro de `[role=link]` (foto, card, carrossel de cards são âncoras) agora conta como do post: só é de "outro post" o `[role=link]` que contém texto/nome próprios (o citado); (2) a altura máxima passa a usar `zoom` no bloco (encolhe largura e altura juntas), com no máximo 3 ajustes pela medida real: no diagnóstico, mudar a largura não mudava a altura do bloco de fotos.

0.16.17: `layoutDebug` lista também os itens da grade (retângulo, position, altura, overflow, margem, linha/coluna) e os retângulos do texto e da barra de ações — para achar por que, em alguns posts, a barra de ações (comentários, reposts, curtidas) aparece por cima do texto na tela deitada.

0.16.18: `layoutDebug` escolhe primeiro os posts em que a barra de ações está sobre o texto (marcados `[AÇÕES SOBRE O TEXTO]`), pois os afetados ficam em "Descubra mais", longe do topo.

0.16.19: corrige a barra de ações sobre o texto na tela deitada. Diagnóstico: a mídia ocupava 20 linhas `auto` e a altura dela era dividida igualmente entre elas (358/20 ≈ 18 px), deixando a linha do texto (66 px) menor que o texto. Agora a grade tem 29 linhas `auto` + 1 linha `1fr` e a mídia cobre as 30: a altura extra vai só para a linha flexível.

0.16.20: `Alt + seta para cima` (botão X do controle no app Android) chama `Xdom.openMediaFullscreen`: com vídeo visível aperta o botão de tela cheia do player (aria-label "tela cheia/full screen/expandir"; sem ele, toca no player); sem vídeo, toca na foto mais visível (visualizador de fotos). Depende do aria-label do botão do X, não verificado na página real.

0.16.21: (1) o botão X do controle (Alt+seta para cima) não procura mais o botão de tela cheia do player: navega (internamente, `go`) para o visualizador do X, `/usuario/status/ID/video/1` (vídeo visível) ou o link `/photo/N` (foto mais visível); (2) **tocar no vídeo** (fora de botões/controles) abre o visualizador em vez de dar play/pause (menu "Tocar no vídeo abre em tela cheia"); o mudo/som segue a preferência do X. Já em tela cheia o toque é do player.

0.16.22: ao abrir o visualizador (toque no vídeo ou botão X), o vídeo do visualizador volta ao mudo/som que o do feed tinha (`openViewer`: até ~4,5 s, aperta o botão de som do X se o estado difere; sem o botão, usa `muted`).

0.16.23: ao abrir o visualizador de vídeo (rota `/status/ID/video/N` etc.), envia sozinho para `/health/skeleton` (no máximo a cada 2 min, sem texto de post) `Xdom.viewerDebug`: janela, visualViewport, zoom e as medidas do vídeo e dos ancestrais — para achar por que o vídeo passa do tamanho da tela.

0.16.24: o vídeo do visualizador (dimensionado pela largura, 442px numa tela de 320px) passa a caber na altura do contêiner: `Xdom.fitViewerVideo` reduz com `zoom` o primeiro ancestral do vídeo mais alto que o seu contêiner e o centra (diagnóstico real: contêiner 784x272, player 784x442).

0.16.25: `fitViewerVideo` escolhia o próprio `<video>` (transform de 1,005 o deixa 2px maior que o pai) e aplicava o zoom nele, sem efeito no player. Agora só conta ancestral pelo menos 20px mais alto que o contêiner (no diagnóstico real: o bloco 784x442 dentro de 784x272).

0.16.26: o ajuste do visualizador usa `transform: scale()` (origem no centro) em vez de `zoom` — o `zoom` no bloco do player parecia impedir o vídeo de carregar/renderizar (relato: tela preta com áudio). O ajuste do mudo/som só age com o vídeo já tocando (`readyState >= 2`) e aperta o botão de som no máximo 2 vezes. Dois itens no menu desligam cada um: "Vídeo da tela cheia encaixado na tela" e "Tela cheia mantém mudo/som do feed".

0.16.27: **tela cheia de verdade** para vídeo (botão X do controle = tecla F9 enviada pelo app; toque no vídeo): `requestFullscreen` no player (`videoPlayer`), como o botão do X, em vez de navegar para o visualizador `/video/1` (que é só uma rota do X e não ocupa a tela, causando os problemas de tamanho/carregamento/som). O mesmo vídeo segue tocando: mudo/som e posição não mudam. Recusando o navegador, cai no visualizador. Removidos: ajuste de tamanho do visualizador, regra de mudo/som, diagnóstico automático e as chaves de menu correspondentes.

0.16.28: o botão X do controle (F9) também **sai** da tela cheia quando o vídeo já está em tela cheia (`Xdom.leaveFullscreen`, ou `document.exitFullscreen`).

0.16.29: se o navegador recusar a tela cheia, mostra o motivo num aviso (não cai mais no visualizador do X); `window.nxVideoCenter()` devolve um ponto do vídeo visível para o app do Android tocar (botão X do controle).

0.16.30: a tela cheia do vídeo é pedida no primeiro ancestral que contém os controles do player (`mute-button`/`scrubber`), não só no `videoPlayer`: sem eles não havia botão para sair (o toque em tela cheia segue o comportamento padrão do X).

0.16.31: tela cheia do vídeo — (1) estado de pausa/som anotado no início do toque e devolvido depois de entrar (o X pausava/ligava o som no toque); (2) orientação pedida ao app (`nx_orient`) antes de pedir a tela cheia, esperando a tela girar; `auto` ao sair.

0.16.32: tela cheia depois de girar a tela: o X redesenha o post e o elemento guardado saía da página ("element is not connected"). Agora, ao pedir a tela cheia, se o vídeo não estiver mais na página, acha o vídeo visível de novo (`Xdom.visibleVideo`) e recalcula o elemento com os controles; espera 400 ms (não 150) depois do giro.

0.16.33: menu "Enviar diagnóstico do player" (`Xdom.playerDebug`): botões/controles do vídeo visível com `aria-label`, para achar o botão de tela cheia nativo do X.

0.16.34: o diagnóstico do player inclui a versão do script e o valor de `tapVideoViewer`.

0.16.35: **removido** o toque do dono no vídeo que abria a tela cheia (a opção do menu não desligava). O clique interceptado agora só existe armado por `nxVideoCenter()` (o toque que o app do Android dá ao apertar o botão X do controle), por 1,5 s; o toque normal do dono é sempre o padrão do X (play/pause).

0.16.36: diagnóstico temporário: `requestFullscreen` é envolvido para mandar à API (`/health/skeleton`, nota `diag requestFullscreen`) a pilha de quem pediu a tela cheia (script do notiXias ou código do X), no máximo a cada 20 s. Serve para achar por que um toque ainda abre a tela cheia.

0.16.37: **tela cheia do vídeo = o botão "Tela cheia" do player do X.** O diagnóstico real mostrou `button` com `aria-label="Tela cheia"` dentro de `div[videoPlayer]` (ao lado de "Desativar silêncio", "Configurações de vídeo", "Reproduzir"). Removido todo o código próprio de tela cheia (`requestFullscreen`, tecla F9, toque armado, espera de giro, diagnóstico do `requestFullscreen`). `window.nxVideoCenter()` agora devolve só o centro desse botão e o formato do vídeo; o app dá o toque de verdade nele. Sem vídeo, o botão X abre a foto (`openMediaFullscreen`).

0.16.38: **tocar no vídeo** (fora dos controles) faz o mesmo que o botão X do controle: aperta o botão "Tela cheia" do player (`Xdom.fullscreenButton`), antes girando a tela pelo app (`nx_orient`) quando o formato do vídeo não bate com a posição do celular. Estado de pausa/som devolvido depois. Sem o botão na página, o toque segue o padrão do X (play/pause). Em tela cheia, o toque é do X.

0.16.39: (1) tela cheia **num gesto só**: com o botão "Tela cheia" já na página, o toque só faz a tela cheia; sem ele (o X o desenha com os controles), o toque mostra os controles e o script aperta o botão assim que ele aparece (até 1,5 s). (2) o botão X do controle usa o mesmo caminho (o app dá um toque no vídeo; `nxVideoCenter` agora só indica o ponto). (3) a orientação do vídeo (`nx_orient`) é pedida SEMPRE antes — também quando a tela já está nela — para o app travá-la (o X tenta travar em deitado ao entrar em tela cheia, o que abria vídeo em pé de lado no celular em retrato); formato pela caixa na tela quando o vídeo ainda não informou o tamanho.

0.16.40: o diagnóstico do player (`Xdom.playerDebug`) é enviado sozinho (no máximo a cada 20 s) quando o toque no vídeo não acha o botão "Tela cheia" (suspeita: layout de retrato) e quando o visualizador de vídeo do X abre — para ver o que o X desenha em retrato.

0.16.41: **retrato**: o diagnóstico real mostrou que o X desenha só a "mini UI" (`video-player-mini-ui-ID` com "Pausar" e "Desativar silêncio") — sem botão "Tela cheia" — e o toque abre o visualizador do X (não é tela cheia de verdade, e tocava com som). Agora, com a mini UI e sem o botão, o toque é interceptado e a tela cheia é pedida direto ao elemento que contém os controles (`requestFullscreen`, no mesmo gesto), com a mesma orientação travada pelo app antes. Em paisagem segue apertando o botão "Tela cheia" do X.

0.16.42: (1) em tela estreita (< 600 px) sem o botão do X o toque SEMPRE vira tela cheia pedida por nós (antes dependia da mini UI estar desenhada: sem ela, o toque seguia o padrão e dava "botão de tela cheia não encontrado"); (2) [removido na 0.16.43: o player tem botão de sair; o ✕ nosso não era para existir].

0.16.43: **tela preta ao sair da tela cheia com o dedo**: o botão de sair do X sai ao soltar o dedo e o `click` seguinte caía no vídeo (já em tamanho normal); o tratamento de clique do notiXias o via como toque novo e voltava à tela cheia, brigando com a saída. Agora o clique até 800 ms depois de sair da tela cheia é engolido (`fsExitAt`). Removido o botão ✕ nosso.

0.16.44: tela cheia pedida por nós (retrato): o botão de tela cheia/sair do X, tocado com o dedo, é desviado (captura em `window`, antes do X) para o mesmo `document.exitFullscreen()` que o botão X do controle usa — que funciona —, porque o X, que não pediu essa tela cheia, brigava com a saída (tela preta). Registro curto da sequência (pedido, entrada, cliques, saída) é mandado à API depois de cada saída, para confirmar.

0.16.45: tela cheia por toque mais firme: (1) usa o vídeo TOCADO (antes: o "mais visível", que podia ser outro ou nenhum) e, depois de girar a tela, o reencontra pelo ID do post; (2) se o X ainda está redesenhando, espera o vídeo voltar (a cada 150 ms) em vez de avisar "não encontrado"; (3) com giro, espera a orientação pedida e o tamanho da tela parado por 300 ms antes de pedir; (4) confere 1 s depois e, se não entrou em tela cheia, tenta de novo (até 4 vezes) enquanto o gesto do toque vale (~4,5 s).

0.17.0: telas do app (só no app Android; no navegador nada muda). O app diz o papel de cada tela pela chave `nx_role`: "active" (a da frente), "standby" (atrás) ou "detached" (por cima). A da frente, depois de abrir e cobrir o post, publica o anterior e o próximo da fila (`nx_neighbors`); as de trás os abrem sem falar com a API (esperam, abrem "Mostrar mais", saltam para o fim da thread) e deixam os vídeos parados. ▶/◀ (e A/B) pedem `nx_swap`: o app traz para a frente a tela que já tem o post e só então ela registra a leitura (visto do anterior, posição, barra, cobertura) e publica os novos vizinhos; sem tela pronta, abre do jeito normal. Na tela da fila, links (perfil, outro post, hashtag, 🏠🔔✉️, Explorar) e toques que levariam a outra página vão para a tela por cima (`nx_detach`), e a da fila fica parada no post; foto/vídeo do post, escrever resposta e telas /i/ ficam na mesma tela. Na tela por cima, ▶ fecha e avança, ◀/voltar/seta do X na primeira página fecham e voltam ao post.

0.18.0: janela de 3 telas para cada lado (app). A tela da frente publica até 4 seguintes e 4 anteriores (`nx_neighbors`); o app abre os 3 mais próximos de cada lado e cada tela avisa quando terminou (`nx_ready`). Tela de carregamento só quando, na janela (a tela que vem + 3 além dela na direção da troca), 3 das 4 ainda não carregaram; aí ela fica até as 4 estarem prontas (`nx_window`, no máximo 20 s). Vale para avançar e para voltar. Um post aberto "do zero" (primeira abertura, salto longe) também espera ele e os 3 seguintes. Apertar ▶/◀ durante a espera assume a nova troca.

0.19.0: player de vídeo do app. No app, tocar no vídeo (ou o botão X do controle) manda `nx_player` ao app com os links do vídeo, o formato (largura x altura), se estava mudo e o ponto em que estava; o vídeo da página é pausado. Os links vêm do captador no `shim.js` (guarda as variantes mp4/HLS que o X já envia nas respostas da API, achadas pelo pôster do `<video>` ou pelo id do post). Sem link (ou GIF), o toque segue o comportamento do X. No app ficam desligados o botão de velocidade, legendas, loop, "voltar a 1x", sair da tela cheia ao terminar, bloqueio de avanço do vídeo, aviso de tela acesa e os itens de menu correspondentes; no navegador (Tampermonkey/iPhone) tudo segue como antes.

0.19.1: ao fechar o player do app, o script (`nxPlayerClosed`) recentra a página no vídeo (alguns ajustes em 1,5 s, porque a tela gira de volta e o X reflui).

0.19.2: tela de trás (standby) volta ao topo a cada 0,7 s se o X a rolar sozinho até o post; ao vir para a frente, rola ao topo na hora e segura o topo por 2 s.

0.19.3: ao fechar o player do app, o POST que tem o vídeo (não o vídeo) vai para o topo da tela; se o X recriar o post na rotação, o script o acha de novo pelo id. Para de reposicionar se o dono tocar/rolar.

0.20.0: vídeos de volta ao padrão do X. Saíram: player do app (`nx_player`, `nxPlayVisible`, `nxPlayerClosed`), toque no vídeo abrindo tela cheia (e o pedido de orientação `nx_orient`), aviso de tela acesa (`nx_awake`), voltar a 1x ao terminar, sair da tela cheia ao terminar, bloqueio de avanço ao terminar, barra que some em tela cheia, atalho Alt+↑ (foto) e os diagnósticos do player; no `xdom.js`, `leaveFullscreen`, `blockEndedAdvance`, `fullscreenVideoPlaying`, `watchVideoLoop`, `openMediaFullscreen`, `fullscreenButton(Point)` e `playerDebug`. Ficaram (também no app): botão de velocidade, legendas desligadas e repetir vídeo (estes dois agora só nos eventos `play`/`loadedmetadata`, sem laço). Energia: com a página escondida (tela de trás pronta, app fora de foco) os laços do script não fazem nada (`asleep()`) e tudo é reaplicado no `visibilitychange`; a pausa de vídeos e o "fica no topo" das telas de trás passaram a ser por evento; o app recebe só 1 anterior em `nx_neighbors`.

0.21.0: posts editados não são mais tomados por apagados. Na página de um post editado o horário vira "Última edição …" e aponta para `/usuario/status/ID/history`, que o `primaryStatus` não reconhecia: o post "não aparecia", a tela de trás desistia em 12 s e o marcava como apagado. Agora vale o link `/history`, e `Xdom.statusPresent` aceita também um link para o id pedido dentro da conversa e o post focal (`article[tabindex="-1"]`) do mesmo autor (id de versão antiga). `findPost` só dá "apagado" se o aviso do X continuar 2,5 s depois (um post de cima apagado aparece antes do pedido); prazo esgotado sem resposta não é apagado (a tela da frente confere de novo). `pageMissing`: post indisponível desenhado como `<article>` sem link conta; erro passageiro do X ("Algo deu errado. Tente de novo") não. Apagado de verdade achado numa tela de trás sai da fila (`PATCH /entries/{seq} {removed:true}`) e o app libera a tela (`nx_gone`, `nxRefreshNeighbors`). Primeira abertura: só o post da frente precisa estar pronto. ▶/◀ ignoram toques por 800 ms depois de um toque. Vizinhos: 5 seguintes.

0.21.1: no app, ▶ só passa quando pelo menos 2 dos 5 posts seguintes já estão prontos em telas de trás (todos, se houver menos; `nx_ready_count`); senão avisa "Carregando os próximos posts…". Não trava para sempre: depois de 20 s no post, passa. Pausa entre toques em ▶/◀: 500 ms.

0.21.2: tela de trás que não acha o post em 15 s continua conferindo (até 60 s) em vez de desistir; ao vir para a frente, se o post já está na página, segue sem tela de carregamento (antes, todo post "não confirmado" atrás reabria com carregamento, mesmo já desenhado; com várias telas abrindo juntas e vídeos, isso era comum). Diagnóstico: tela de carregamento por mais de 6 s com o post já na página manda à API um esqueleto (`carregamento com o post pronto`: de onde veio — open/gate/unknown/route —, papel da tela, quantos vídeos), no máximo um por minuto.

0.22.0: no app, o botão de compartilhar de um post (botão do grupo de ações com aria-label "Compartilhar…"/"Share…") chama `navigator.share({ url })` com o link do post, que o app transforma na folha de compartilhar do Android. Só quando o `navigator.share` é o do app (`__nx`).

0.23.0: novo front-end do X (dez/2026), que **não tem nenhum `data-testid`**. O `xdom.js` aceita as duas versões (o X pode servir qualquer uma; os seletores antigos ficam como alternativa). Novo: o `<article>` só tem `class`; o horário é o texto do link `/usuario/status/ID` (sem `<time>`); o link do próprio post é o EXATO (ou `/history`), fora do texto, da barra de ações e do post citado (agora um `<article>` aninhado em `[data-slot=embedded-tweet-frame]`; `articles()` ignora artigos aninhados); no foco esse link traz `data-status="active"` e `aria-current="page"` (os links de perfil também, por isso o href tem de ser de post); último recurso, o `data-href` do invólucro do item. Repost e "Fixado": linha antes de `[data-post-avatar]`, no article ou na célula (`li[data-index]`, antes `cellInnerDiv`); o primeiro link de perfil ali que não é do autor é quem repostou. Coluna: `primaryColumn` ou `main`. Página inexistente: `[data-not-found]`. Barra do topo: `[data-top-chrome]` (botão com aria-label "Voltar"); barra de baixo: `nav[data-bottom-bar]` num contêiner `sticky` (antes `fixed`). "Mostrar mais": botão dentro do `div[dir=auto]` do texto. Compartilhar: `[data-engagement-action=share]`. Idade (`setAges`): o link de horário do feed é escondido e a idade nossa entra no mesmo lugar; no foco vai ao lado do nome. O robô (`robot/`) não tem seletores próprios: usa o mesmo script. Fixtures sintéticas novas em `tests/fixtures/builders.js` (`articleNew`, `pageNew`) e `tests/xdom_new.test.js`. Não conferidos no X real: repost (nenhum visto em perfis públicos), post apagado dentro de uma conversa, o layout deitado no computador (lateral nova) e as telas de seguidores (`UserCell`).
