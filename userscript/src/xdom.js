// xdom: ÚNICO módulo que conhece a estrutura do X. Todas as funções recebem `root` (document ou elemento)
// para poderem ser testadas com jsdom. Âncora principal: link /usuario/status/ID do próprio post.
// Duas versões do front-end do X são aceitas (o X pode servir qualquer uma):
//  - ANTIGA: `data-testid` por toda parte (`tweet`, `primaryColumn`, `cellInnerDiv`, `tweetText`, `User-Name`...) e <time> no link do horário;
//  - NOVA (dez/2026): nenhum `data-testid`; o <article> só tem `class`, o horário é texto puro no link, a lista é `ul > li[data-index]`,
//    o post citado é um <article> ANINHADO dentro de `[data-slot=embedded-tweet-frame]`, o foco da página tem `a[data-status=active]`,
//    a barra de ações é `[data-engagement-action=reply|retweet|like|share]`, a foto de perfil `[data-post-avatar]`.
const Xdom = (function () {
  const C = () => (typeof Core !== 'undefined' ? Core : require('./core.js'));
  const ARTICLE_SEL = 'article[data-testid="tweet"]';
  const ORIGIN = 'https://x.com';
  const CELL_SEL = '[data-testid="cellInnerDiv"], li[data-index]';
  const QUOTE_SEL = '[data-slot="embedded-tweet-frame"]';

  // Coluna principal: a antiga, ou o <main> da versão nova. Sem nenhuma das duas, a própria raiz.
  function column(root) {
    return root.querySelector('[data-testid="primaryColumn"]') || root.querySelector('main') || root;
  }

  // Posts da página em ordem de DOM. Na versão nova o post citado é um <article> dentro de outro: só conta o de fora.
  function articles(root) {
    let list = Array.from(root.querySelectorAll(ARTICLE_SEL));
    if (!list.length) list = Array.from(root.querySelectorAll('article')).filter((a) => !a.parentElement || !a.parentElement.closest('article'));
    return list;
  }

  // O elemento está dentro de OUTRO post (article aninhado) ou do bloco do post citado deste `art`?
  function inOther(art, el) {
    const n = el.closest('article');
    if (n && n !== art) return true;
    const f = el.closest(QUOTE_SEL);
    return !!(f && art.contains(f));
  }

  // Primeiro link de post com <time> dentro do article = post principal (citados vêm depois). Em post EDITADO, o horário da
  // página do post é "Última edição …" e aponta para /usuario/status/ID/history: também vale.
  // Versão nova (sem <time>): o link do próprio post é /usuario/status/ID EXATO (ou /history); /analytics, /photo/N, /quotes etc.
  // não contam, nem links do citado, da barra de ações ou do texto do post. No post em foco o link tem data-status/aria-current.
  const HISTORY_RE = /^\/([^/]+)\/status\/(\d+)\/history\/?$/;
  function exactStatus(href) {
    const p = C().parseStatusHref(href, ORIGIN);
    if (p) return p;
    let m = null;
    try { m = HISTORY_RE.exec(new URL(href, ORIGIN).pathname); } catch (e) { /* href inválido */ }
    return m ? { author: m[1], id: m[2] } : null;
  }
  function primaryStatus(art) {
    const links = art.querySelectorAll('a[href*="/status/"]');
    for (const a of links) {
      if (!a.querySelector('time')) continue;
      const p = exactStatus(a.getAttribute('href'));
      if (p) return p;
    }
    let first = null;
    for (const a of links) {
      if (a.getAttribute('aria-hidden') === 'true' || inOther(art, a) || a.closest('[role="group"], div[dir="auto"]')) continue;
      const p = exactStatus(a.getAttribute('href'));
      if (!p) continue;
      if (a.getAttribute('data-status') === 'active' || a.getAttribute('aria-current') === 'page') return p;
      if (!first) first = p;
    }
    if (first) return first;
    // Último recurso: o invólucro clicável do item do feed leva ao post (`div[role=link][data-href=/usuario/status/ID]`).
    const w = art.closest('[data-href]');
    return w && w.querySelector('article') === art ? exactStatus(w.getAttribute('data-href')) : null;
  }

  // Quem repostou: link de perfil dentro do contexto social. O @ vem do href (não do texto); o NOME de exibição
  // vem do elemento com `dir` dentro do contexto ("<span dir=ltr>Nome</span> repostou"), então independe do idioma.
  // Versão nova: a linha de contexto ("Fulano repostou", "Fixado") fica ANTES da foto de perfil (`[data-post-avatar]`), dentro do
  // article ou na célula; o primeiro link de perfil ali, que não é o do autor, é quem repostou.
  const REPOST_WORD_RE = /\s*(repostou|reposted|reposts?)\s*$/i;
  function contextBefore(art) {
    const av = art.querySelector('[data-post-avatar]');
    if (!av) return { links: [], text: '' };
    const before = (el) => !!(el.compareDocumentPosition(av) & 4); // el vem antes do avatar na ordem do DOM
    const links = Array.from(art.querySelectorAll('a[href]')).filter(before);
    const cell = art.closest(CELL_SEL);
    if (cell) for (const a of cell.querySelectorAll('a[href]')) if (!art.contains(a) && !a.closest('article') && (a.compareDocumentPosition(art) & 4)) links.push(a);
    const texts = [];
    for (const el of art.querySelectorAll('span, div')) if (!el.children.length && el.textContent && before(el)) texts.push(el.textContent.trim());
    return { links, text: texts.join(' ') };
  }

  function reposterOf(art, author) {
    const cell = art.closest(CELL_SEL);
    const sc =
      art.querySelector('[data-testid="socialContext"]') ||
      (cell && cell.querySelector('[data-testid="socialContext"]'));
    if (sc) {
      const a = sc.closest('a') || sc.querySelector('a[href]');
      if (!a) return null;
      const handle = C().parseProfileHref(a.getAttribute('href'), ORIGIN);
      if (!handle || handle.toLowerCase() === author.toLowerCase()) return null;
      const nameEl = sc.querySelector('[dir]');
      const name = nameEl ? nameEl.textContent.trim() : '';
      return { handle, name: name || null };
    }
    for (const a of contextBefore(art).links) {
      const handle = C().parseProfileHref(a.getAttribute('href'), ORIGIN);
      if (!handle || handle.toLowerCase() === author.toLowerCase()) continue;
      const nameEl = a.querySelector('[dir]');
      const name = ((nameEl || a).textContent || '').replace(REPOST_WORD_RE, '').trim();
      return { handle, name: name || null };
    }
    return null;
  }

  // Anúncio ("Promovido"/"Promoted"/"Ad"): o X marca com um rótulo de TEXTO (folha <span>/<div>/<a>) ou aria-label, fora do
  // post citado, do nome do autor (User-Name / link de perfil) e do corpo do post (um autor chamado "Ad" ou um texto "Ad"
  // não são anúncio). Sem depender de classe CSS. O `placementTracking` (data-testid antigo) só existe em anúncios.
  const PROMO_RE = /^(promovido|promoted|ad|an[uú]ncio|patrocinado)$/i;
  function isPromoted(art) {
    if (art.querySelector('[data-testid="placementTracking"]') || art.closest('[data-testid="placementTracking"]')) return true;
    const bodies = textEls(art).filter((t) => !inOther(art, t));
    for (const el of art.querySelectorAll('span, div, a, [aria-label]')) {
      if (inOther(art, el)) continue;
      const label = el.getAttribute('aria-label');
      const byLabel = !!(label && PROMO_RE.test(label.trim()));
      const byText = !el.children.length && !!el.textContent && PROMO_RE.test(el.textContent.trim());
      if (!byLabel && !byText) continue;
      if (el.closest('[data-testid="User-Name"], [data-testid="tweetText"]')) continue;
      const link = el.closest('a[href]');
      if (link && C().parseProfileHref(link.getAttribute('href'), ORIGIN)) continue; // nome/@ do autor
      if (bodies.some((t) => t.contains(el))) continue;
      return true;
    }
    return false;
  }

  function parseArticle(art) {
    const st = primaryStatus(art);
    if (!st) return null; // anúncios e cartões sem link de post caem aqui
    const rp = reposterOf(art, st.author);
    const reposter = rp ? rp.handle : null;
    const sc = art.querySelector('[data-testid="socialContext"]');
    const label = sc ? sc.textContent || '' : contextBefore(art).text;
    const it = {
      pinned: !rp && /fixad|pinned/i.test(label),
      id: st.id,
      author: st.author,
      reposter,
      reposterName: rp ? rp.name : null,
      key: C().appearanceKey(st.id, reposter),
      url: ORIGIN + '/' + st.author + '/status/' + st.id,
    };
    if (isPromoted(art)) it.promoted = true; // só presente em anúncios
    return it;
  }

  // Uma conversa do feed é ligada por uma LINHA VERTICAL entre as fotos de perfil: a célula de cima tem a linha chegando
  // ao fim dela e a de baixo tem um pedaço de linha logo no começo. Posts avulsos (mesmo em sequência, com IDs crescentes,
  // porque o feed não é cronológico) NÃO têm linha. Sem medidas de layout (página oculta, testes) devolve {} = desconhecido.
  // Devolve { linkPrev, linkNext } booleanos.
  function threadLinks(art) {
    const cell = art.closest(CELL_SEL);
    if (!cell || !cell.getBoundingClientRect) return {};
    const win = (cell.ownerDocument && cell.ownerDocument.defaultView) || null;
    const cr = cell.getBoundingClientRect();
    if (!win || !cr.height) return {};
    let linkPrev = false;
    let linkNext = false;
    for (const d of cell.querySelectorAll('div')) {
      const r = d.getBoundingClientRect();
      if (!r.width || r.width > 3 || r.height < 6) continue;
      const bg = win.getComputedStyle(d).backgroundColor;
      if (!bg || bg === 'transparent' || bg === 'rgba(0, 0, 0, 0)') continue;
      if (r.top - cr.top <= 2) linkPrev = true;
      if (cr.bottom - r.bottom <= 2) linkNext = true;
    }
    return { linkPrev, linkNext };
  }

  // Posts visíveis, em ordem de DOM, e a contagem dos <article> que não viraram post: `failed` (sem link de post
  // reconhecido, e não é anúncio) e `promoted` (anúncio sem link de post).
  function readItemsEx(root) {
    const items = [];
    let failed = 0;
    let promoted = 0;
    for (const art of articles(root)) {
      const it = parseArticle(art);
      if (it) items.push(Object.assign(it, threadLinks(art)));
      else if (isPromoted(art)) promoted++;
      else failed++;
    }
    return { items, failed, promoted };
  }

  // Posts visíveis, em ordem de DOM.
  function readItems(root) {
    return readItemsEx(root).items;
  }

  // Posts da CONVERSA de uma página de post (cadeia acima, focal, respostas), únicos por ID, em ordem de DOM.
  // Só conta o que vem antes do primeiro título de seção depois do primeiro post ("Descubra mais", etc.):
  // tudo que está depois é recomendação do X, mesmo que seja do mesmo autor. A coluna lateral fica de fora.
  function pageItems(root) {
    const scope = column(root);
    const seen = new Set();
    const out = [];
    let started = false;
    for (const n of scope.querySelectorAll('article, [role="heading"], h2')) {
      if (n.tagName === 'ARTICLE') {
        if (n.parentElement && n.parentElement.closest('article')) continue; // post citado (aninhado)
        const it = parseArticle(n);
        if (!it) continue;
        started = true;
        if (seen.has(it.id)) continue;
        seen.add(it.id);
        out.push({ id: it.id, author: it.author });
      } else if (started && !n.closest('article')) {
        break;
      }
    }
    return out;
  }

  // Linha da data do post na página de detalhe ("11:50 PM · 3 de out de 2026 · 60 mil Visualizações").
  // Reconhecida pelo link do post com horário (contém ":"; <time> na versão antiga, texto puro na nova); o layout compacto da
  // timeline mostra só "11 h" e devolve null. Sobe enquanto o pai só tem esse filho, para pegar a linha inteira.
  function findDateRow(art) {
    for (const a of art.querySelectorAll('a[href*="/status/"]')) {
      const t = a.querySelector('time');
      if (!t && (a.getAttribute('aria-hidden') === 'true' || inOther(art, a) || a.closest('[role="group"], div[dir="auto"]'))) continue;
      if (!exactStatus(a.getAttribute('href'))) continue;
      if (!/\d:\d/.test((t || a).textContent || '')) { if (t) return null; continue; }
      let node = a.parentElement;
      while (node && node !== art && node.children.length === 1) node = node.parentElement;
      return node && node !== art ? node : null;
    }
    return null;
  }

  function hasStatus(root, id) {
    return readItems(root).some((i) => i.id === id);
  }

  // O post focal da página de um post: `article[tabindex="-1"]` (antigo) ou o article que tem o link do próprio post marcado como
  // página atual (`a[data-status=active][aria-current=page]` com /usuario/status/ID; os links de perfil também levam essas marcas,
  // por isso o href tem de ser de post).
  function focalArticle(col) {
    const old = col.querySelector('article[tabindex="-1"]');
    if (old) return old;
    for (const a of col.querySelectorAll('a[data-status="active"][href*="/status/"], a[aria-current="page"][href*="/status/"]')) {
      if (!exactStatus(a.getAttribute('href'))) continue;
      const art = a.closest('article');
      if (art && !inOther(art, a)) return art;
    }
    return null;
  }

  // O post pedido está na página? Devolve o id com que ele aparece (ou null). Além do id exato, aceita: um link para o post
  // dentro da conversa (o X liga as versões de um post editado) e o post focal do mesmo autor, que é o
  // que o X mostra quando o id pedido é de uma versão antiga.
  function statusPresent(root, id, author) {
    if (hasStatus(root, id)) return id;
    const col = column(root);
    for (const art of articles(col)) {
      if (art.querySelector('a[href*="/status/' + id + '"]')) { const it = parseArticle(art); if (it) return it.id; }
    }
    if (author) {
      const focal = focalArticle(col);
      const it = focal && parseArticle(focal);
      if (it && it.author.toLowerCase() === String(author).toLowerCase()) return it.id;
    }
    return null;
  }

  function hasArticles(root) {
    return articles(root).length > 0;
  }

  // Simula um clique real (pointer + mouse + click) para disparar handlers React.
  function realClick(el) {
    if (typeof PointerEvent === 'undefined') { el.click(); return; }
    var rect = el.getBoundingClientRect();
    var pos = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
    var view = el.ownerDocument.defaultView || undefined;
    var pOpts = Object.assign({ bubbles: true, cancelable: true }, pos);
    var mOpts = Object.assign({ bubbles: true, cancelable: true, view: view }, pos);
    el.dispatchEvent(new PointerEvent('pointerdown', pOpts));
    el.dispatchEvent(new MouseEvent('mousedown', mOpts));
    el.dispatchEvent(new PointerEvent('pointerup', pOpts));
    el.dispatchEvent(new MouseEvent('mouseup', mOpts));
    el.dispatchEvent(new PointerEvent('click', pOpts));
    el.dispatchEvent(new MouseEvent('click', mOpts));
  }

  // Seleciona a aba por POSIÇÃO (independe de idioma).
  function selectTab(root, index) {
    const tl = root.querySelector('[role="tablist"]');
    if (!tl) return { found: false, clicked: false };
    const tab = tl.querySelectorAll('[role="tab"]')[index];
    if (!tab) return { found: false, clicked: false };
    if (tab.getAttribute('aria-selected') === 'true') return { found: true, clicked: false };
    realClick(tab);
    return { found: true, clicked: true };
  }

  // Estado das abas do feed (diagnóstico e verificação): texto aparado e aria-selected de cada uma.
  function tabsInfo(root) {
    const tl = root.querySelector('[role="tablist"]');
    if (!tl) return { found: false, tabs: [] };
    const tabs = Array.from(tl.querySelectorAll('[role="tab"]')).map((t) => ({
      text: (t.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40),
      selected: t.getAttribute('aria-selected') === 'true',
    }));
    return { found: true, tabs };
  }

  // Texto (aparado) da aba selecionada (`aria-selected="true"`) da primeira lista de abas; null se não há lista ou aba selecionada.
  function selectedTabText(root) {
    const tl = root.querySelector('[role="tablist"]');
    if (!tl) return null;
    const tab = Array.from(tl.querySelectorAll('[role="tab"]')).find((t) => t.getAttribute('aria-selected') === 'true');
    return tab ? (tab.textContent || '').replace(/\s+/g, ' ').trim() : null;
  }

  // Alternativa à seleção por posição: a primeira aba cujo texto casa com `re` (ex.: /following|seguindo/i).
  function selectTabByText(root, re) {
    const tl = root.querySelector('[role="tablist"]');
    if (!tl) return { found: false, clicked: false, index: -1 };
    const tabs = Array.from(tl.querySelectorAll('[role="tab"]'));
    const index = tabs.findIndex((t) => re.test((t.textContent || '').replace(/\s+/g, ' ').trim()));
    if (index < 0) return { found: false, clicked: false, index: -1 };
    if (tabs[index].getAttribute('aria-selected') === 'true') return { found: true, clicked: false, index };
    realClick(tabs[index]);
    return { found: true, clicked: true, index };
  }

  function maskHref(h) {
    try {
      const p = new URL(h, ORIGIN).pathname;
      return p
        .replace(/\d+/g, 'N')
        .replace(/^\/[^/]+(?=\/status\/)/, '/@u')
        .replace(/^\/[^/]+$/, '/@u');
    } catch (e) {
      return '?';
    }
  }

  // Esqueleto estrutural SEM TEXTO: tags, data-testid e atributos semânticos do X, role, padrão de href mascarado.
  function skeleton(el, depth, ctx) {
    depth = depth || 0;
    ctx = ctx || { n: 0 };
    if (!el || ctx.n >= 400 || depth > 14) return '';
    ctx.n++;
    let line = '  '.repeat(depth) + el.tagName.toLowerCase();
    for (const a of ['data-testid', 'role', 'data-status', 'aria-current', 'data-engagement-action', 'data-post-avatar', 'data-slot', 'data-top-chrome', 'data-bottom-bar', 'data-not-found', 'data-nx-grid', 'data-nx-flat', 'data-nx-media', 'data-nx-fit', 'data-nx-wide']) {
      const v = el.getAttribute(a);
      if (v) line += ' ' + a + '=' + v;
    }
    if (el.tagName === 'A' && el.getAttribute('href')) line += ' href~' + maskHref(el.getAttribute('href'));
    if (el.tagName === 'TIME') line += ' [datetime]';
    const kids = [];
    for (const c of el.children) {
      const s = skeleton(c, depth + 1, ctx);
      if (s) kids.push(s);
    }
    return kids.length ? line + '\n' + kids.join('\n') : line;
  }


  // ---- barra de navegação inferior do X (mobile) ----
  // Reconhecida pelo comportamento, não por classe: um <nav> dentro de um contêiner position:fixed colado
  // no rodapé e largo (fixed no X antigo, sticky no novo; este ainda marca o <nav> com `data-bottom-bar`). Assim não depende
  // de idioma nem de CSS gerado.
  function fixedAncestor(el, win) {
    const stop = win.document.body;
    for (let n = el; n && n !== stop && n !== win.document.documentElement; n = n.parentElement) {
      const pos = win.getComputedStyle(n).position;
      if (pos === 'fixed' || pos === 'sticky') return n; // o X novo prende a barra de baixo com `sticky`
    }
    return null;
  }

  function findBottomBars(root, win) {
    const out = [];
    const vh = win.innerHeight;
    const vw = win.innerWidth;
    for (const nav of root.querySelectorAll('nav, [role="navigation"]')) {
      if (nav.closest('[id^="notixias"]')) continue;
      const box = fixedAncestor(nav, win);
      if (!box || out.includes(box)) continue;
      const r = box.getBoundingClientRect();
      if (r.top >= vh * 0.6 && r.width >= vw * 0.6) out.push(box);
    }
    return out;
  }

  // Faixa "Abrir no app X" no topo do X mobile. Reconhecida pelo texto (lista fechada) e pelo tamanho: sobe do texto
  // até o maior ancestral que seja uma faixa baixa e larga e que NÃO contenha conteúdo do X (posts, coluna principal).
  const APP_BANNER_RE = /^(abrir|open)\s+(no|in|o|the)?\s*(app|aplicativo)\b/i;
  function findAppBanners(root, win) {
    const out = [];
    const vw = win.innerWidth;
    for (const el of root.querySelectorAll('div, span, a')) {
      if (el.children.length || !APP_BANNER_RE.test((el.textContent || '').trim())) continue;
      let best = null;
      for (let n = el; n && n.parentElement && n !== win.document.body; n = n.parentElement) {
        if (n.querySelector('article, [data-testid="primaryColumn"], [data-testid="cellInnerDiv"], li[data-index], main')) break;
        const r = n.getBoundingClientRect();
        if (r.height > 160) break;
        if (r.width >= vw * 0.9) best = n;
      }
      if (best && !out.includes(best)) out.push(best);
    }
    return out;
  }

  const HIDE_ATTR = 'data-nx-hidden';
  const STATIC_ATTR = 'data-nx-static';
  const HIDE_CSS = '[' + HIDE_ATTR + ']{display:none!important}[' + STATIC_ATTR + ']{position:static!important}';

  function ensureStyle(doc) {
    if (doc.getElementById('nx-style')) return;
    const st = doc.createElement('style');
    st.id = 'nx-style';
    st.textContent = HIDE_CSS + LAND_CSS;
    (doc.head || doc.documentElement).append(st);
  }

  // enabled=true: marca as barras inferiores encontradas; false: desfaz tudo.
  function setBottomBarsHidden(root, win, enabled) {
    if (!enabled) {
      root.querySelectorAll('[' + HIDE_ATTR + ']').forEach((n) => n.removeAttribute(HIDE_ATTR));
      return 0;
    }
    ensureStyle(root.ownerDocument || root);
    const bars = findBottomBars(root, win).concat(findAppBanners(root, win));
    bars.forEach((b) => b.setAttribute(HIDE_ATTR, '1'));
    return bars.length;
  }

  // ---- tela deitada: texto à esquerda, mídia do post à direita ----
  // Só na página do post (rota /usuario/status/ID), fora de tela cheia. A coluna do X (600px) é alargada (ancestrais da
  // coluna principal marcados), a lateral some, e no post principal o menor ancestral comum do texto e da mídia vira uma
  // grade de 2 colunas: o bloco da mídia vai para a direita, ocupando todas as linhas. Mídia de post citado fica de fora.
  const LAND_ATTR = 'data-nx-land';
  const WIDE_ATTR = 'data-nx-wide';
  const GRID_ATTR = 'data-nx-grid';
  const MEDIA_ATTR = 'data-nx-media';
  const FLAT_ATTR = 'data-nx-flat';
  const LAND_CSS =
    'html[' + LAND_ATTR + '] header[role="banner"],html[' + LAND_ATTR + '] [data-testid="sidebarColumn"]{display:none!important}' +
    '[' + WIDE_ATTR + ']{max-width:none!important;width:100%!important;min-width:0!important;flex:1 1 auto!important}' +
    '[' + GRID_ATTR + ']{display:grid!important;grid-template-columns:minmax(0,1fr) minmax(0,1fr);grid-template-rows:repeat(29,auto) 1fr;column-gap:16px;align-items:start}' +
    '[' + FLAT_ATTR + ']{display:contents!important}' +
    '[' + GRID_ATTR + ']>*,[' + FLAT_ATTR + ']>*{grid-column:1}' +
    '[' + MEDIA_ATTR + ']{grid-column:2!important;grid-row:1 / span 30;justify-self:stretch;min-width:0}';
  const MEDIA_SEL = '[data-testid="tweetPhoto"],[data-testid="videoPlayer"],[data-testid="videoComponent"],[data-testid="card.wrapper"],[data-slot="xds-context-menu-trigger"],a[data-engagement-action="media"],a[href*="/photo/"],video,img[src*="pbs.twimg.com/media"]';

  // Texto do post e cabeçalho (nome do autor): âncoras do layout. Antigo: data-testid. Novo: o texto é um `div[dir=auto]` fora
  // de links/botões/barra de ações, e o nome é o link de perfil que contém um `div[dir=auto]`.
  function textEls(scope) {
    const old = Array.from(scope.querySelectorAll('[data-testid="tweetText"]'));
    if (old.length) return old;
    return Array.from(scope.querySelectorAll('div[dir="auto"]')).filter((d) => !d.closest('a, button, [role="group"]'));
  }
  function headEls(scope) {
    const old = Array.from(scope.querySelectorAll('[data-testid="User-Name"]'));
    if (old.length) return old;
    return Array.from(scope.querySelectorAll('a[href] > div[dir="auto"]'))
      .map((d) => d.parentElement)
      .filter((a) => C().parseProfileHref(a.getAttribute('href'), ORIGIN));
  }

  // Nenhuma mídia passa da altura da tela (menos a barra do notiXias): o bloco é reduzido com `zoom` (encolhe largura E
  // altura na mesma proporção, qualquer que seja a forma como o X dimensiona a caixa). Ajusta pela medida real, no máximo
  // 3 vezes por bloco, e depois desiste (nunca encolhe a cada ciclo). Estado em `el.__nxFit`; `data-nx-fit` marca o que
  // tem zoom aplicado, para desfazer ao sair do modo.
  const FIT_ATTR = 'data-nx-fit';
  function unfit(el) {
    el.style.removeProperty('zoom');
    el.removeAttribute(FIT_ATTR);
  }
  function fitMediaHeight(root, win, el) {
    const bar = (el.ownerDocument || root).getElementById('notixias-bar');
    const barH = bar && bar.getBoundingClientRect ? bar.getBoundingClientRect().height : 0;
    const max = win.innerHeight - (barH || 0);
    const st = el.__nxFit || (el.__nxFit = { tries: 0, z: 1 });
    if (st.tries >= 3) return;
    const r = el.getBoundingClientRect();
    if (!(r.height > max + 4) || !(r.width > 0)) { if (el.hasAttribute(FIT_ATTR)) st.tries = 3; return; }
    st.tries++;
    st.z = Math.max(0.2, st.z * (max / r.height));
    el.style.setProperty('zoom', String(st.z), 'important');
    el.setAttribute(FIT_ATTR, '1');
  }

  function clearLandscape(root) {
    const doc = root.ownerDocument || root;
    doc.documentElement.removeAttribute(LAND_ATTR);
    root.querySelectorAll('[' + FIT_ATTR + ']').forEach(unfit);
    root.querySelectorAll(MEDIA_SEL + ',[' + MEDIA_ATTR + ']').forEach((n) => { delete n.__nxFit; });
    for (const a of [WIDE_ATTR, GRID_ATTR, MEDIA_ATTR, FLAT_ATTR]) root.querySelectorAll('[' + a + ']').forEach((n) => n.removeAttribute(a));
  }

  // Diagnóstico (sem texto de post): por que a grade foi (ou não) montada em cada post, com as medidas reais.
  function layoutDebug(root, win) {
    const tag = (n) => (n ? n.tagName.toLowerCase() + (n.getAttribute('data-testid') ? '[' + n.getAttribute('data-testid') + ']' : '') + (n.getAttribute('role') ? '{' + n.getAttribute('role') + '}' : '') : '-');
    const rect = (n) => { if (!n) return '-'; const r = n.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round).join(','); };
    const lines = [];
    // Posts com a barra de ações por cima do texto vêm primeiro (os de "Descubra mais" estão longe do topo da página).
    const overlaps = (art) => {
      const t = textEls(art)[0];
      const g = art.querySelector('[role="group"]');
      return !!(t && g && g.getBoundingClientRect().top < t.getBoundingClientRect().bottom - 2);
    };
    const all = articles(root);
    const picked = all.filter(overlaps).concat(all.filter((a) => !overlaps(a))).slice(0, 4);
    picked.forEach((art, i) => {
      const medias = Array.from(art.querySelectorAll(MEDIA_SEL));
      const own = medias.find((n) => !n.closest('[role="link"]'));
      const grid = art.querySelector('[' + GRID_ATTR + ']');
      const block = art.querySelector('[' + MEDIA_ATTR + ']');
      const chain = [];
      for (let n = own; n && n !== art; n = n.parentElement) chain.push(tag(n));
      lines.push('post ' + i + (overlaps(art) ? ' [AÇÕES SOBRE O TEXTO]' : '') + ': mídias=' + medias.length + ' própria=' + tag(own) + ' texto=' + !!textEls(art).length +
        ' nome=' + !!headEls(art).length + ' grade=' + !!grid + ' bloco=' + !!block);
      lines.push('  cadeia da mídia (de baixo p/ cima): ' + chain.join(' < '));
      if (grid) lines.push('  grade ' + tag(grid) + ' display=' + win.getComputedStyle(grid).display + ' cols=' + win.getComputedStyle(grid).gridTemplateColumns + ' rect=' + rect(grid));
      if (block) lines.push('  bloco rect=' + rect(block) + ' col=' + win.getComputedStyle(block).gridColumnStart + ' estilo-largura=' + block.style.width);
      if (grid) {
        const items = [];
        const walk = (el) => { for (const c of el.children) { if (c.hasAttribute(FLAT_ATTR)) walk(c); else items.push(c); } };
        walk(grid);
        items.slice(0, 14).forEach((c, k) => {
          const cs = win.getComputedStyle(c);
          lines.push('  item ' + k + ' ' + tag(c) + (textEls(c).length ? ' (texto)' : '') + (c.querySelector('[role="group"]') ? ' (ações)' : '') +
            ' rect=' + rect(c) + ' pos=' + cs.position + ' h=' + cs.height + ' maxH=' + cs.maxHeight + ' ov=' + cs.overflow + ' mt=' + cs.marginTop + ' row=' + cs.gridRowStart + ' col=' + cs.gridColumnStart + ' filhos=' + c.children.length);
        });
        const t = textEls(art)[0];
        const g = art.querySelector('[role="group"]');
        lines.push('  tweetText rect=' + rect(t) + ' | ações rect=' + rect(g));
      }
      lines.push('  artigo rect=' + rect(art));
    });
    return lines.join('\n');
  }

  // enabled=true: aplica se estiver deitado, em página de post e fora de tela cheia; senão desfaz. Idempotente.
  // Devolve true quando a grade de duas colunas está montada.
  function setLandscapeLayout(root, win, enabled) {
    const doc = root.ownerDocument || root;
    const landscape = win.innerWidth > win.innerHeight && win.innerWidth >= 600;
    if (!enabled || !landscape || !/\/status\/\d+/.test(win.location.pathname) || videoFullscreenActive(root, win)) {
      if (doc.documentElement.hasAttribute(LAND_ATTR)) clearLandscape(root);
      return false;
    }
    ensureStyle(doc);
    doc.documentElement.setAttribute(LAND_ATTR, '1');
    const col = root.querySelector('[data-testid="primaryColumn"]') || root.querySelector('main');
    if (col) for (let n = col; n && n !== doc.body; n = n.parentElement) if (!n.hasAttribute(WIDE_ATTR)) n.setAttribute(WIDE_ATTR, '1');
    // Todo tweet com mídia da página (o principal, as respostas e o post citado dentro de um) ganha o mesmo layout.
    let built = false;
    for (const art of articles(root)) {
      if (layoutScope(root, win, art, art, false)) built = true;
      for (const q of art.querySelectorAll('[role="link"]')) if (layoutScope(root, win, q, art, true)) built = true;
    }
    // Mídia que ficou fora de qualquer grade: só limita a altura.
    for (const m of root.querySelectorAll(MEDIA_SEL)) if (!m.closest('[' + MEDIA_ATTR + ']')) fitMediaHeight(root, win, m);
    return built;
  }

  // Monta a grade de duas colunas em `scope` (um article, ou um post citado): a grade fica no menor ancestral que contém
  // cabeçalho (nome, foto, Grok, "..."), texto e mídia, e a mídia começa no topo do post, ao lado do cabeçalho. Os invólucros
  // entre a grade e a mídia que também contêm o texto viram `display: contents`, para que tudo seja item da mesma grade.
  // No article, mídia/texto/cabeçalho de posts citados (dentro de `[role=link]`) não contam; no citado, só os dele.
  function layoutScope(root, win, scope, art, quoted) {
    // "Do próprio post": fora de qualquer `[role=link]` que contenha texto/nome de OUTRO post (o citado). Foto e card de
    // link também ficam dentro de `[role=link]` (âncoras), mas sem texto/nome próprios: esses contam.
    const own = (n) => {
      if (quoted) return true;
      for (let l = n.closest('[role="link"]'); l && scope.contains(l) && l !== scope; l = l.parentElement && l.parentElement.closest('[role="link"]')) {
        if (textEls(l).length || headEls(l).length) return false;
      }
      return true;
    };
    const media = Array.from(scope.querySelectorAll(MEDIA_SEL)).find(own);
    const text0 = textEls(scope).find(own);
    const head0 = headEls(scope).find(own);
    // Post só com foto/vídeo não tem texto: o cabeçalho serve de âncora (e vice-versa).
    const text = text0 || head0;
    const head = head0 || text0;
    if (!media || !text || media.contains(text) || media.contains(head)) return false;
    let common = media.parentElement;
    while (common && !(common.contains(text) && common.contains(head))) common = common.parentElement;
    if (!common || !scope.contains(common) || (!quoted && common === art) || common.contains(art) && common !== scope) return false;
    let block = media;
    while (block.parentElement !== common && !block.parentElement.contains(text) && !block.parentElement.contains(head)) block = block.parentElement;
    for (let n = block.parentElement; n && n !== common; n = n.parentElement) if (!n.hasAttribute(FLAT_ATTR)) n.setAttribute(FLAT_ATTR, '1');
    if (!common.hasAttribute(GRID_ATTR)) common.setAttribute(GRID_ATTR, '1');
    if (!block.hasAttribute(MEDIA_ATTR)) block.setAttribute(MEDIA_ATTR, '1');
    fitMediaHeight(root, win, block);
    return true;
  }

  // ---- barra do topo ("← Post") ----
  // A barra original do X é fixa (`position: fixed/sticky`) e fica POR CIMA do primeiro post. No computador ela mora dentro da
  // coluna principal; no CELULAR ela está numa camada separada, `position: fixed`, FORA da coluna (`TopNavBar`), e o conteúdo
  // começa em y=0, por baixo dela. Por isso: (1) a barra é procurada na página inteira; (2) o maior ancestral fixo/sticky dela é
  // ESCONDIDO inteiro (sem nunca conter posts, a coluna principal ou a barra de baixo); (3) uma barra NOSSA, comum, entra
  // no fluxo, como primeiro filho do conteúdo da coluna, empurrando a conversa para baixo e rolando junto com ela.
  // Garantida uma só (o X recria a original ao redesenhar). Devolve 1 quando criou a nossa.
  const HEADER_ATTR = 'data-nx-header';
  // Sem serifa, como o X: usada se a fonte do título original não puder ser lida.
  const SANS = 'TwitterChirp, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

  function topBarOf(root, win) {
    const marker = root.querySelector('[data-testid="TopNavBar"]') || root.querySelector('[data-testid="app-bar-back"]') || root.querySelector('[data-top-chrome]');
    if (!marker) return null;
    let outer = null; // o maior ancestral fixo/sticky
    let small = null; // sem fixo: o maior ancestral que ainda é uma faixa
    for (let el = marker; el && el.tagName !== 'BODY' && el !== root.documentElement; el = el.parentElement) {
      if (el.hasAttribute(HEADER_ATTR)) return null; // é a nossa
      if (el.querySelector('article, [data-testid="primaryColumn"], nav[role="navigation"], nav[data-bottom-bar], [data-testid="BottomBar"]')) break;
      const pos = win.getComputedStyle(el).position;
      if (pos === 'fixed' || pos === 'sticky') outer = el;
      const h = el.getBoundingClientRect ? el.getBoundingClientRect().height : 0;
      if (h && h <= 90) small = el;
    }
    return { bar: outer || small || marker, marker };
  }

  const GENERIC_FONT_RE = /^\s*(-webkit-standard|-apple-system-body|serif|ui-serif|times|"times new roman"|georgia)\b/i;

  // Fonte e cor do texto principal do X: de um texto de post, depois de qualquer <span> da coluna ou da barra. Só vale uma
  // fonte que NÃO seja a padrão do navegador (serifada).
  function pickTextStyle(col, marker, win) {
    const candidates = [
      (textEls(col)[0] || col).querySelector('span'),
      col.querySelector('article span'),
      col.querySelector('span'),
      marker && marker.querySelector('span'),
    ];
    for (const el of candidates) {
      if (!el) continue;
      const cs = win.getComputedStyle(el);
      if (cs.fontFamily && !GENERIC_FONT_RE.test(cs.fontFamily)) return { fontFamily: cs.fontFamily, color: cs.color };
    }
    return { fontFamily: '', color: '' };
  }

  function setHeaderStatic(root, win) {
    const doc = root.ownerDocument || root;
    const col = root.querySelector('[data-testid="primaryColumn"]') || root.querySelector('main');
    if (!col) return 0;
    ensureStyle(doc);
    const found = topBarOf(root, win);
    let own = root.querySelector('[' + HEADER_ATTR + ']');
    let created = 0;
    if (found) {
      found.bar.setAttribute(HIDE_ATTR, '1');
      if (!own) {
        const heading = found.marker.querySelector('h2[role="heading"], [role="heading"], h2') || found.bar.querySelector('h2[role="heading"], [role="heading"], h2');
        const title = ((heading && heading.textContent) || '').trim() || 'Post';
        own = doc.createElement('div');
        own.setAttribute(HEADER_ATTR, '1');
        own.innerHTML =
          '<button type="button" aria-label="Voltar" style="all:unset;box-sizing:border-box;display:flex;align-items:center;' +
          'justify-content:center;width:30px;height:30px;border-radius:50%;cursor:pointer;margin-right:14px;flex:none">' +
          '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M7.414 13l5.043 5.04-1.414 1.42L3.586 12l7.457-7.46 1.414 1.42L7.414 11H21v2H7.414z"/></svg></button>' +
          '<span data-nx-title style="font-size:16px;font-weight:700;line-height:20px"></span>';
        own.querySelector('[data-nx-title]').textContent = title;
        own.querySelector('button').addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          win.history.back();
        });
        // Fonte e cor do X. NÃO vêm do título original: o <h2> do X não define fonte própria (a fonte fica nos elementos de dentro),
        // então o navegador informa a padrão (`-webkit-standard`, com serifa). Vêm do texto de um post de verdade, que sempre
        // tem a fonte e a cor principais; a fonte padrão/serifada é sempre ignorada. Guardadas na barra (a original some).
        const f = pickTextStyle(col, found.marker, win);
        if (f.fontFamily) own.setAttribute('data-nx-font', f.fontFamily);
        if (f.color) own.setAttribute('data-nx-color', f.color);
        created = 1;
      }
    }
    if (found) {
      // No celular o X reserva, no fluxo, um bloco VAZIO (<header role="banner"> com um <div style="height: 50px">) do tamanho
      // da barra fixa. Escondida a barra, ele sobraria como uma faixa em branco acima da nossa. Só some se for baixo e não
      // tiver link, botão, navegação nem texto (a barra lateral do computador tem tudo isso e fica como está).
      for (const h of root.querySelectorAll('header[role="banner"]')) {
        const r = h.getBoundingClientRect();
        if (r.height > 70 || h.querySelector('a, button, nav, input, [role="button"], [role="link"]') || h.textContent.trim()) continue;
        h.setAttribute(HIDE_ATTR, '1');
      }
    }
    if (own) {
      // Cores do tema do X (claro/escuro): fundo e texto do próprio <body>. Comum: nada de fixed/sticky.
      const cs = win.getComputedStyle(doc.body);
      const bg = cs.backgroundColor && cs.backgroundColor !== 'rgba(0, 0, 0, 0)' ? cs.backgroundColor : '#000';
      const off = parseFloat(own.getAttribute('data-nx-offset') || '0') || 0; // compensação do topo (medida uma vez, abaixo)
      own.style.cssText =
        (off ? 'margin-top:' + off + 'px;' : '') +
        'display:flex;align-items:center;box-sizing:border-box;position:static;width:100%;min-height:40px;padding:0 12px;' +
        'background:' + bg + ';color:' + (own.getAttribute('data-nx-color') || cs.color || '#e7e9ea') +
        ';border-bottom:1px solid rgba(113,118,123,.35);' +
        'font-family:' + (own.getAttribute('data-nx-font') || SANS);
      // No fluxo, ANTES do conteúdo da coluna: empurra a conversa para baixo (os posts ficam em células absolutas dentro do
      // contêiner da lista, que começa depois da nossa barra).
      const target = col.firstElementChild || col;
      if (own.parentElement !== target || target.firstChild !== own) target.insertBefore(own, target.firstChild);
      // O layout do X às vezes deixa o começo do conteúdo um pouco ACIMA da tela (margem negativa: ~10 px no computador, 1 px
      // no celular), o que cortaria o topo da nossa barra. Com a página no topo, empurra a barra para dentro, uma vez só.
      if (!own.hasAttribute('data-nx-offset') && (win.scrollY || 0) === 0) {
        const top = own.getBoundingClientRect().top;
        const need = top < -0.5 && top > -60 ? Math.ceil(-top) : 0;
        own.setAttribute('data-nx-offset', String(need));
        if (need) own.style.marginTop = need + 'px';
      }
    }
    return created;
  }

  // ---- página de post que não existe mais ----
  // O X mostra "Esta página não existe" (data-testid="error-detail", ou `[data-not-found]` na versão nova) ou um estado vazio (conta suspensa/protegida), ou uma
  // célula avisando que o post foi excluído/está indisponível. Texto só vale FORA dos posts (a recomendação de outros posts
  // pode conter qualquer frase) e só quando o post pedido não está na tela (quem chama confere isso antes).
  // O post apagado aparece também como um <article> SEM link de post ("Este post está indisponível"). Erro passageiro do X
  // ("Algo deu errado. Tente de novo") não conta: o post pode existir.
  const MISSING_RE = /(foi exclu[ií]d|n[ãa]o existe|indispon[ií]vel|n[ãa]o est[áa] dispon[ií]vel|was deleted|doesn.t exist|does not exist|is unavailable|not available)/i;
  const RETRY_RE = /(algo deu errado|tente (de novo|novamente)|recarregar|something went wrong|try again|retry|reload)/i;
  function pageMissing(root) {
    const col = column(root);
    // Versão nova: a página inexistente é um bloco `[data-not-found]` ("Hm, esta página não existe").
    const err = col.querySelector('[data-testid="error-detail"], [data-not-found]');
    if (err && !RETRY_RE.test((err.textContent || '').slice(0, 400))) return true;
    if (col.querySelector('[data-testid="emptyState"]')) return true;
    for (const cell of col.querySelectorAll(CELL_SEL)) {
      const art = cell.querySelector('article');
      if (art && primaryStatus(art)) continue;
      const t = (cell.textContent || '').slice(0, 400);
      if (MISSING_RE.test(t) && !RETRY_RE.test(t)) return true;
    }
    return false;
  }

  // Rotas do visualizador de vídeo do X (a tela própria, não a página do post): /usuario/status/ID/video/N, e as de modo
  // imersivo. Uma página de post comum (/usuario/status/ID) NUNCA entra aqui.
  const VIEWER_RE = /\/mediaViewer\b|\/status\/\d+\/video\/\d+|\/immersive|\/i\/videos?(\/|$)/i;

  // Legendas (closed caption) desligadas por padrão: desliga as faixas de texto do <video> e aperta, UMA vez por botão, o
  // "Desativar legendas" do player do X (o aria-label muda para "Ativar..." depois; se o dono ligar de novo, respeita).
  const CAPTION_OFF_RE = /(desativ|desligar|ocultar|esconder|turn off|hide|disable).{0,24}(legenda|caption|subtitle)/i;
  const capDone = typeof WeakSet !== 'undefined' ? new WeakSet() : { has: () => false, add: () => {} };
  // O vídeo está em TELA CHEIA agora? Qualquer um dos jeitos: tela cheia comum (`fullscreenElement`), player nativo do iPhone
  // (`webkitDisplayingFullscreen`) ou o visualizador de vídeo do X (rota `/mediaViewer`... ou os elementos `immersive-*`).
  function videoFullscreenActive(root, win) {
    const doc = root.ownerDocument || root;
    if (doc.fullscreenElement || doc.webkitFullscreenElement) return true;
    for (const v of root.querySelectorAll('video')) if (v.webkitDisplayingFullscreen) return true;
    if (win.location && VIEWER_RE.test(win.location.pathname)) return true;
    return !!root.querySelector('[data-testid^="immersive-"]');
  }

  function disableCaptions(root) {
    let did = false;
    for (const v of root.querySelectorAll('video')) {
      try { for (const t of v.textTracks || []) if (t.mode === 'showing') { t.mode = 'disabled'; did = true; } } catch (e) { /* segue */ }
    }
    for (const b of root.querySelectorAll('button, [role="button"]')) {
      if (capDone.has(b) || !CAPTION_OFF_RE.test(b.getAttribute('aria-label') || '')) continue;
      capDone.add(b);
      b.click();
      did = true;
    }
    return did;
  }

  // ---- vídeo na tela ----
  // O vídeo mais visível (pelo menos 30% da área dentro da janela e largura mínima: ignora ícones/GIFs minúsculos).
  // Devolve { video, rect (parte visível) } ou null.
  function visibleVideo(root, win) {
    let best = null;
    for (const v of root.querySelectorAll('video')) {
      const r = v.getBoundingClientRect();
      if (!r.width || !r.height || r.width < 150) continue;
      const w = Math.max(0, Math.min(r.right, win.innerWidth) - Math.max(r.left, 0));
      const h = Math.max(0, Math.min(r.bottom, win.innerHeight) - Math.max(r.top, 0));
      const share = (w * h) / (r.width * r.height);
      if (share < 0.3) continue;
      if (!best || share > best.share) {
        best = { video: v, share, component: v.closest('[data-testid="videoComponent"]'), rect: { top: Math.max(r.top, 0), left: Math.max(r.left, 0), bottom: Math.min(r.bottom, win.innerHeight), right: Math.min(r.right, win.innerWidth) } };
      }
    }
    return best ? { video: best.video, rect: best.rect, component: best.component } : null;
  }

  // Botão "Tela cheia" do player do vídeo visível (achado pelo diagnóstico: `button` com aria-label "Tela cheia", dentro de
  // `videoPlayer`). Devolve o centro dele (px do CSS) e se o vídeo é retrato; sem o botão na tela, só o formato.
  const FS_BUTTON_RE = /(tela cheia|full ?screen)/i;
  const FS_EXIT_RE = /(sair|exit|minimi|leave)/i;
  // Aplica a velocidade escolhida. Só mexe no vídeo quando a escolha não é 1x OU quando já o tinha mexido (`touched`):
  // escolher 1x depois de outra velocidade tem de devolver o vídeo ao normal, e o padrão (1x, nunca mexido) deixa o X
  // em paz. O navegador pode recusar velocidades baixas demais (o iOS limita): então o vídeo segue como estava.
  function applyPlaybackRate(video, rate, touched) {
    if (rate === 1 && !touched.has(video)) return false;
    if (video.playbackRate !== rate) {
      try { video.playbackRate = rate; } catch (e) { return false; }
    }
    if (rate !== 1) touched.add(video);
    else if (video.playbackRate === 1) touched.delete(video);
    return true;
  }

  // Os controles do X (botão de som) estão aparecendo? Eles surgem e somem com transição de opacidade, dentro do player.
  // Sem botão de som (vídeo sem áudio, GIF) não há como saber: considera visíveis.
  function controlsVisible(component, win) {
    if (!component) return true;
    const btn = component.querySelector('[data-testid="mute-button"]');
    if (!btn) return true;
    let o = 1;
    for (let n = btn; n && n !== component.parentElement; n = n.parentElement) {
      const cs = win.getComputedStyle(n);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      o *= parseFloat(cs.opacity === '' ? '1' : cs.opacity);
    }
    return o > 0.1;
  }

  // ---- "Mostrar mais" do texto dos posts (página de um post) ----
  // Posts longos vêm cortados com um botão "Mostrar mais" que expande no próprio lugar. Devolve os botões ainda
  // fechados de TODOS os posts da conversa (originais acima, o aberto e as respostas), na coluna principal.
  // Versão nova: o botão fica DENTRO do bloco de texto do próprio post (`div[dir=auto] > ... > button`, texto curto, sem aria-label
  // nem aria-expanded). O texto do post não tem outro botão.
  function showMoreOf(art) {
    const old = art.querySelector('[data-testid="tweet-text-show-more-link"]');
    if (old) return old;
    for (const t of textEls(art)) {
      if (inOther(art, t)) continue;
      for (const b of t.querySelectorAll('button')) {
        if (b.hasAttribute('aria-label') && b.getAttribute('aria-label')) continue;
        const txt = (b.textContent || '').trim();
        if (txt && txt.length <= 30 && b.getAttribute('aria-expanded') !== 'true') return b;
      }
    }
    return null;
  }

  function findTextMoreButtons(root) {
    const scope = column(root);
    const out = [];
    for (const art of articles(scope)) {
      const more = showMoreOf(art);
      if (more) out.push(more);
    }
    return out;
  }

  // ---- idade do post ----
  // Duas disposições do cabeçalho no X, e a idade acompanha cada uma (medido pela posição na tela, não por classe):
  //  - @ na MESMA linha do nome (respostas, feed): "Nome ✓ @usuario · 35 h" -> a idade vai no FIM de tudo;
  //  - @ ABAIXO do nome (post em foco): "Nome ✓ · 35 h" / "@usuario" -> a idade vai logo depois do nome e do selo.
  // O horário próprio do X na linha do @ ("· 5 de out", "· 9 h") é escondido para não duplicar. Estrutura real:
  // [data-testid="User-Name"] > (linha do nome: a > div flex) + (linha do @: div > [@, "·", a > time]).
  function handleOnSameLine(un) {
    const nameLink = un.querySelector('a[href^="/"]');
    const handleLink = un.children[1] && un.children[1].querySelector('a[href^="/"]');
    if (!nameLink || !handleLink || !nameLink.getBoundingClientRect) return false;
    const a = nameLink.getBoundingClientRect();
    const b = handleLink.getBoundingClientRect();
    if (!a.height || !b.height) return false;
    return Math.abs(a.top + a.height / 2 - (b.top + b.height / 2)) < Math.max(a.height, b.height) / 2;
  }

  // Esconde o horário PRÓPRIO do X no cabeçalho (o "· 16 h" depois do @) e o "·" que o precede. Estrutura e nível de
  // aninhamento variam (computador/celular, resposta/post em foco), então: para cada <time> do cabeçalho, sobe até o maior
  // ancestral que ainda NÃO contém o link do @ (o "irmão" do @ na linha) e esconde esse ancestral e o "·" logo antes dele.
  // É refeito a cada passada: o X recria esses elementos ao redesenhar a resposta e o horário voltava, duplicado.
  function hideOwnTime(un) {
    const handleLink = (un.children[1] && un.children[1].querySelector('a[href^="/"]')) || un.querySelector('a[href^="/"]');
    for (const t of un.querySelectorAll('time')) {
      let el = t;
      while (el.parentElement && el.parentElement !== un && !(handleLink && el.parentElement.contains(handleLink))) el = el.parentElement;
      if (el.hasAttribute('data-nx-age') || el === handleLink || (handleLink && el.contains(handleLink))) continue;
      el.setAttribute(HIDE_ATTR, '1');
      const prev = el.previousElementSibling;
      if (prev && prev.textContent.trim() === '·') prev.setAttribute(HIDE_ATTR, '1');
    }
  }

  // Versão nova (sem User-Name): o link do horário é um link de post EXATO fora do texto, da barra de ações e do citado.
  // No feed e nas respostas ele mostra só a idade ("11 h"): é escondido e a idade nossa entra no mesmo lugar. No post em foco
  // o link está na linha da data (com ":"), que fica como está, e a idade vai ao fim da linha do nome/@ do cabeçalho.
  function ownTimeLink(art) {
    for (const a of art.querySelectorAll('a[href*="/status/"]')) {
      if (a.getAttribute('aria-hidden') === 'true' || inOther(art, a) || a.closest('[role="group"], div[dir="auto"]')) continue;
      if (exactStatus(a.getAttribute('href'))) return a;
    }
    return null;
  }

  function setAgeNew(art, label, doc, win) {
    const link = ownTimeLink(art);
    const compact = link && !/\d:\d/.test(link.textContent || '') ? link : null;
    let target = null;
    let ref = link;
    if (compact && compact.parentElement) {
      target = compact.parentElement;
    } else {
      const head = headEls(art)[0]; // link do nome: o pai é o span do nome, e o avô, a linha com nome e @
      target = head && head.parentElement && head.parentElement.parentElement;
      ref = head;
    }
    if (!target) return false;
    let sp = art.querySelector('[data-nx-age]');
    if (!sp) {
      sp = doc.createElement('span');
      sp.setAttribute('data-nx-age', '1');
      const cs = ref && win && win.getComputedStyle ? win.getComputedStyle(ref.querySelector('[dir]') || ref) : null;
      sp.style.cssText =
        'margin-left:4px;white-space:nowrap;flex:none;font-weight:400;' +
        (cs && cs.fontFamily ? 'font-family:' + cs.fontFamily + ';' : '') +
        (cs && cs.fontSize ? 'font-size:' + cs.fontSize + ';' : '') +
        (compact && cs && cs.color ? 'color:' + cs.color + ';' : 'color:rgb(113,118,123);');
    }
    if (compact) compact.setAttribute(HIDE_ATTR, '1');
    if (sp.parentElement !== target) target.append(sp);
    const text = (compact ? '' : '· ') + label;
    if (sp.textContent !== text) sp.textContent = text;
    return true;
  }

  function setAges(root, win, nowMs) {
    ensureStyle(root.ownerDocument || root);
    const doc = root.ownerDocument || root;
    const scope = column(root);
    let n = 0;
    for (const art of articles(scope)) {
      const un = art.querySelector('[data-testid="User-Name"]');
      const it = parseArticle(art);
      if (!it) continue;
      const label = C().ageLabel(it.id, nowMs);
      if (!label) continue;
      if (!un) {
        if (setAgeNew(art, label, doc, win)) n++;
        continue;
      }
      const link = un.querySelector('a[href^="/"]');
      const nameRow = link && link.firstElementChild;
      const handleInner = un.children[1] && un.children[1].firstElementChild;
      const target = handleOnSameLine(un) && handleInner ? handleInner : nameRow;
      if (!target) continue;
      let sp = un.querySelector('[data-nx-age]');
      if (!sp) {
        sp = doc.createElement('span');
        sp.setAttribute('data-nx-age', '1');
        // mesma fonte, tamanho e cor do @ (senão o texto herda a fonte padrão do navegador)
        const ref = (un.children[1] && un.children[1].querySelector('span')) || un.querySelector('span');
        const cs = ref && win && win.getComputedStyle ? win.getComputedStyle(ref) : null;
        sp.style.cssText =
          'margin-left:4px;white-space:nowrap;flex:none;font-weight:400;' +
          (cs && cs.fontFamily ? 'font-family:' + cs.fontFamily + ';' : '') +
          (cs && cs.fontSize ? 'font-size:' + cs.fontSize + ';' : '') +
          (cs && cs.color ? 'color:' + cs.color + ';' : 'color:rgb(113,118,123);');
      }
      hideOwnTime(un);
      if (sp.parentElement !== target) target.append(sp); // a janela mudou de largura: o @ passou para outra linha
      const text = '· ' + label;
      if (sp.textContent !== text) sp.textContent = text;
      n++;
    }
    return n;
  }

  // ---- lacunas e "novos posts" no feed ----
  // Texto de botão que revela posts escondidos ("Mostrar mais", "Show more", "Mostrar 12 posts"...). Lista fechada
  // de propósito: nunca clicar em botões de promoção ("Inscrever-se"), "Quem seguir" etc.
  const GAP_RE = /\b(mostrar|ver|show|load|carregar|cargar)\b[^\n]*\b(mais|more|más|posts?)\b|\b\d+\b[^\n]*\bposts?\b/i;

  // Botões que preenchem uma LACUNA entre posts: célula sem post, sem usuário, sem links e com UM botão de texto
  // curto que bate em GAP_RE. Só os que estão na tela (o X carrega a lacuna ao rolar até ela).
  function findGapButtons(root, win) {
    const scope = column(root);
    const out = [];
    for (const cell of scope.querySelectorAll(CELL_SEL)) {
      if (cell.querySelector('article, [data-testid="UserCell"], a[href]')) continue;
      const btns = Array.from(cell.querySelectorAll('button, [role="button"]')).filter(
        (b) => !/-(un)?follow$/.test(b.getAttribute('data-testid') || '')
      );
      if (btns.length !== 1) continue;
      const b = btns[0];
      const t = (b.innerText || b.textContent || '').trim();
      if (!t || t.length > 40 || !GAP_RE.test(t)) continue;
      if (win && b.getBoundingClientRect) {
        const r = b.getBoundingClientRect();
        if (r.height && (r.bottom < 0 || r.top > win.innerHeight)) continue;
      }
      out.push(b);
    }
    return out;
  }

  // Botão do topo "Ver novos posts" / "Show N posts" (posts que chegaram depois de o feed carregar).
  function findNewPostsPill(root) {
    for (const lab of root.querySelectorAll('[data-testid="pillLabel"]')) {
      const b = lab.closest('button, [role="button"]');
      if (b && /posts?/i.test(b.innerText || b.textContent || '')) return b;
    }
    return null;
  }

  // Botão "Voltar" da barra do topo (antigo: data-testid app-bar-back; novo: botão com aria-label de voltar na `[data-top-chrome]`).
  const BACK_RE = /^(voltar|back|volver|retour|zur[uü]ck|indietro)\b/i;
  function isBackButton(el) {
    if (!el || !el.closest) return false;
    if (el.closest('[data-testid="app-bar-back"]')) return true;
    const b = el.closest('[data-top-chrome] button, [data-top-chrome] [role="button"], [data-top-chrome] a');
    return !!(b && BACK_RE.test(b.getAttribute('aria-label') || ''));
  }

  // Botão "Compartilhar" da barra de ações de um post (novo: data-engagement-action=share; antigo: aria-label no grupo de ações).
  const SHARE_RE = /compartilh|share/i;
  function isShareButton(el) {
    const b = el && el.closest && el.closest('button, [role="button"]');
    if (!b) return false;
    if (b.getAttribute('data-engagement-action') === 'share') return true;
    return !!(b.closest('[role="group"]') && SHARE_RE.test(b.getAttribute('aria-label') || ''));
  }

  function isLoginPath(pathname) {
    return /^\/(i\/flow\/login|login)(\/|$)/.test(pathname || '');
  }

  return {
    articles, parseArticle, readItems, readItemsEx, selectedTabText, threadLinks, pageItems, findDateRow, hasStatus, hasArticles,
    selectTab, tabsInfo, selectTabByText, skeleton, isLoginPath, findBottomBars, findAppBanners, setBottomBarsHidden, setLandscapeLayout, layoutDebug, setAges, findTextMoreButtons, visibleVideo, controlsVisible, applyPlaybackRate, pageMissing, statusPresent, focalArticle, isBackButton, isShareButton, setHeaderStatic, videoFullscreenActive, disableCaptions, findGapButtons, findNewPostsPill,
  };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = Xdom;
