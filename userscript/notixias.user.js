// ==UserScript==
// @name         notiXias
// @namespace    notixias
// @version      0.23.2
// @description  Leitor sequencial da timeline do X com posição salva (uso pessoal). v0.23.2
// @match        https://x.com/*
// @match        https://twitter.com/*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM_cookie
// @connect      localhost
// @connect      127.0.0.1
// @connect      notixias.163.176.176.10.nip.io
// ==/UserScript==

(function () {
'use strict';

// ---- core.js ----
// core: funções puras (sem DOM, sem rede). Testáveis em Node.
const Core = (function () {
  const STATUS_RE = /^\/([^/]+)\/status\/(\d+)$/;
  const PROFILE_RE = /^\/([A-Za-z0-9_]{1,15})$/;
  const RESERVED = new Set([
    'home', 'explore', 'notifications', 'messages', 'search', 'settings',
    'compose', 'i', 'login', 'signup', 'tos', 'privacy',
  ]);
  const HOST_RE = /(^|\.)(x|twitter)\.com$/i;

  function toUrl(href, origin) {
    try {
      return new URL(href, origin);
    } catch (e) {
      return null;
    }
  }

  // "/usuario/status/123" -> { author, id }. Qualquer sufixo (ex.: /photo/1) não casa.
  function parseStatusPath(pathname) {
    const m = STATUS_RE.exec(pathname || '');
    return m ? { author: m[1], id: m[2] } : null;
  }

  function parseStatusHref(href, origin) {
    const u = toUrl(href, origin);
    if (!u || !HOST_RE.test(u.hostname)) return null;
    return parseStatusPath(u.pathname);
  }

  // "/fulano" -> "fulano" (perfil). Rotas reservadas do X não são perfis.
  function parseProfileHref(href, origin) {
    const u = toUrl(href, origin);
    if (!u || !HOST_RE.test(u.hostname)) return null;
    const m = PROFILE_RE.exec(u.pathname.replace(/\/+$/, ''));
    if (!m || RESERVED.has(m[1].toLowerCase())) return null;
    return m[1];
  }

  function appearanceKey(id, reposter) {
    return id + '|' + (reposter || '').toLowerCase();
  }

  function pad(n) {
    return String(n).padStart(2, '0');
  }

  // dd/mm/aaaa às hh:mm, no fuso do aparelho.
  function formatDateBR(input) {
    const d = input instanceof Date ? input : new Date(input);
    if (isNaN(d.getTime())) return '';
    return (
      pad(d.getDate()) + '/' + pad(d.getMonth() + 1) + '/' + d.getFullYear() +
      ' às ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
    );
  }

  // Horário de criação (ms desde 1970) a partir do ID do post (snowflake do X); null se o ID for inválido.
  function snowflakeMs(id) {
    try { return Number(BigInt(id) >> 22n) + 1288834974657; } catch (e) { return null; }
  }

  // Idade do post a partir do ID (snowflake: ms desde 2010-11-04 nos 42 bits altos). Escala:
  //   menos de 1 h: "N min" | até 47 h: "N h" | 2 dias ou mais: "Nd" | 1 mês ou mais: "Nm Nd" | 1 ano ou mais: "Na Nm"
  //   (d = dias, m = meses, a = anos; abreviado, sem plural). Meses e anos são de calendário (dia do mês do post até hoje).
  function ageLabel(id, nowMs) {
    const created = snowflakeMs(id);
    if (created === null) return '';
    const now = nowMs === undefined ? Date.now() : nowMs;
    const mins = Math.max(1, Math.floor((now - created) / 60000));
    if (mins < 60) return mins + ' min';
    const hours = Math.floor(mins / 60);
    if (hours < 48) return hours + ' h';
    // Meses de calendário: o maior número de meses que, somado à data do post (com o dia ajustado ao tamanho do mês),
    // ainda não passa de agora; o que sobra são dias.
    const start = new Date(created);
    const end = new Date(now);
    const addMonths = (date, m) => {
      const r = new Date(date.getTime());
      const day = r.getDate();
      r.setDate(1);
      r.setMonth(r.getMonth() + m);
      r.setDate(Math.min(day, new Date(r.getFullYear(), r.getMonth() + 1, 0).getDate()));
      return r;
    };
    let total = (end.getFullYear() - start.getFullYear()) * 12 + (end.getMonth() - start.getMonth());
    while (total > 0 && addMonths(start, total) > end) total--;
    const years = Math.floor(total / 12);
    const months = total % 12;
    const days = Math.floor((end - addMonths(start, total)) / 86400000);
    if (years >= 1) return years + 'a' + (months ? ' ' + months + 'm' : '');
    if (months >= 1) return months + 'm' + (days ? ' ' + days + 'd' : '');
    return Math.floor(hours / 24) + 'd';
  }

  // Dos cookies do navegador ([{name, value, domain, ...}] vindos do `GM_cookie.list`), os dois que valem o login do X:
  // `auth_token` e `ct0`, do domínio x.com (ou twitter.com). Devolve { auth_token, ct0 } ou null se faltar algum.
  function pickSessionCookies(list) {
    const isX = (c) => /(^|\.)(x|twitter)\.com$/i.test(String(c.domain || '').replace(/^\./, ''));
    const get = (name) => {
      const c = (list || []).find((k) => k && k.name === name && isX(k) && k.value);
      return c ? String(c.value) : null;
    };
    const auth = get('auth_token');
    const ct0 = get('ct0');
    return auth && ct0 ? { auth_token: auth, ct0 } : null;
  }

  // Velocidades do vídeo (o X no celular não tem controle): o botão abre um menu com estas opções.
  const SPEEDS = [0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 2.75, 3];
  const formatSpeed = (r) => String(r).replace('.', ',') + 'x';

  // ---- histórico de execuções (menu ⋯ -> Execuções) ----
  const STOP_REASON = {
    anchor: 'chegou ao que já estava salvo', // anchor e backfill: só em execuções antigas do histórico
    backfill: 'primeira carga',
    max_steps: 'parou no limite de rolagem',
    max_collect: 'parou no limite de posts',
    end: 'chegou ao fim do feed',
    gap_unresolved: 'ficou lacuna "Mostrar mais" sem abrir',
    time_boundary: 'chegou à fronteira de tempo',
    max_time: 'parou no limite de tempo',
  };

  const MODE_LABEL = { normal: 'Normal', deep: 'Profunda (feed)', profiles: 'Profunda (perfis)', following: 'Contas seguidas' };

  // Uma linha do histórico da API em duas linhas de texto. Pode ser uma execução ({at, source, mode, ok, created, updated,
  // gap, reason, steps, error, trigger}) ou um evento ({kind: 'request'|'reschedule', at, reason}): pedido de busca
  // por causa da leitura, ou horário da próxima busca antecipado. Devolve { main, sub, tone }.
  function formatRun(run) {
    const d = new Date(run.at);
    const when = isNaN(d.getTime()) ? '?' : pad(d.getDate()) + '/' + pad(d.getMonth() + 1) + '/' + d.getFullYear() + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    if (run.kind === 'following') {
      const list = (a) => (a && a.length ? a.map((h) => '@' + h).join(', ') : 'ninguém');
      const changed = (run.added && run.added.length) || (run.removed && run.removed.length);
      return {
        main: when + ' · Contas seguidas: ' + (changed ? 'houve mudança' : 'sem mudanças') + (run.total != null ? ' (' + run.total + ')' : ''),
        sub: changed ? 'Entraram: ' + list(run.added) + ' · Saíram: ' + list(run.removed) + (run.dropped ? ' · ' + run.dropped + ' posts não lidos tirados da fila' : '') : 'A lista continua igual',
        tone: 'event',
      };
    }
    if (run.kind === 'purge') return { main: when + ' · Limpeza diária', sub: run.reason, tone: 'event' };
    if (run.kind === 'request') return { main: when + ' · Busca solicitada (' + (run.source === 'manual' ? 'manual' : 'leitura') + ')', sub: 'Motivo: ' + run.reason, tone: 'event' };
    if (run.kind === 'reschedule') return { main: when + ' · Próxima busca antecipada', sub: run.reason, tone: 'event' };
    const main = when + ' · ' + (run.source === 'robot' ? 'Automática' : 'Manual') + ' · ' + (MODE_LABEL[run.mode] || 'Normal');
    const why = run.trigger ? 'Motivo: ' + run.trigger : null;
    if (!run.ok) return { main, sub: [why, '⚠ Falhou: ' + (run.error || 'erro desconhecido')].filter(Boolean).join(' · '), tone: 'error' };
    const parts = [];
    if (why) parts.push(why);
    if (run.created) parts.push(run.created + (run.created === 1 ? ' novo' : ' novos'));
    if (run.updated) parts.push(run.updated + ' com resposta nova');
    if (parts.length === (why ? 1 : 0)) parts.push('nada novo');
    if (run.profiles_done) parts.push(run.profiles_done + ' perfis verificados' + (run.profile_created ? ' (' + run.profile_created + ' novos neles)' : '') + (run.profiles_skipped ? ', ' + run.profiles_skipped + ' sem leitura' : ''));
    if (run.repositioned) parts.push(run.repositioned + (run.repositioned === 1 ? ' reposicionado' : ' reposicionados'));
    if (run.gap) parts.push('⚠ pode haver lacuna');
    const stop = STOP_REASON[run.reason];
    if (stop) parts.push(stop + (run.steps ? ' (' + run.steps + ' passos)' : ''));
    return { main, sub: parts.join(' · '), tone: run.gap ? 'warn' : 'ok' };
  }

  // Linha "próxima execução automática" no topo do histórico. `next` vem de GET /runs ({at, mode, state} ou null).
  function formatNext(next, now) {
    if (!next) return null;
    if (next.state === 'paused') return { main: 'Robô pausado', sub: 'Falhas seguidas ou sessão do X expirada: envie uma sessão nova ou reinicie o contêiner (docs/11-robo.md).', tone: 'error' };
    if (next.state === 'waiting_session') return { main: 'Robô aguardando a sessão do X', sub: 'Rode scripts/robot_login.sh e scripts/robot_install_session.sh no computador.', tone: 'warn' };
    const d = new Date(next.at);
    if (isNaN(d.getTime())) return null;
    const when = pad(d.getDate()) + '/' + pad(d.getMonth() + 1) + '/' + d.getFullYear() + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    const mins = Math.round((d.getTime() - (now || new Date()).getTime()) / 60000);
    const rel = mins >= 60 ? 'em ' + Math.floor(mins / 60) + ' h ' + pad(mins % 60) + ' min' : mins >= 1 ? 'em ' + mins + ' min' : mins > -10 ? 'agora' : 'atrasada ' + Math.abs(mins) + ' min: confira o robô';
    return {
      main: 'Próxima automática: ' + when + ' · ' + (MODE_LABEL[next.mode] || 'Normal'),
      sub: rel + (typeof next.unread === 'number' ? ' · ' + next.unread + ' não lidas' : ''),
      tone: mins <= -10 ? 'warn' : 'next',
    };
  }

  // Thread: depois do post focal, posts do MESMO autor em sequência contígua, com IDs crescentes.
  // `items` = posts da página, em ordem de DOM: [{id, author}].
  // Devolve { target, chain } (target = último da cadeia) ou null.
  function pickThreadTarget(items, focalId, focalAuthor) {
    const idx = items.findIndex((i) => i.id === focalId);
    if (idx < 0) return null;
    const author = (focalAuthor || items[idx].author).toLowerCase();
    const chain = [];
    let prev = BigInt(focalId);
    for (let j = idx + 1; j < items.length; j++) {
      const it = items[j];
      if (it.author.toLowerCase() !== author) break;
      const cur = BigInt(it.id);
      if (cur <= prev) break;
      chain.push(it);
      prev = cur;
    }
    if (!chain.length) return null;
    return { target: chain[chain.length - 1], chain };
  }

  // "@ana repostou" / "@ana e @beto repostaram" / "@ana, @beto e @caio repostaram". O @ vira o nome de exibição na tela.
  function repostPhrase(reps) {
    const h = reps.map((r) => '@' + r);
    const who = h.length === 1 ? h[0] : h.slice(0, -1).join(', ') + ' e ' + h[h.length - 1];
    return who + (h.length === 1 ? ' repostou' : ' repostaram');
  }

  // Ao abrir o X (ou ▶ fora de uma entrada): o que fazer? Volta ao ÚLTIMO aberto (a posição de leitura), mesmo que ele já tenha
  // sido lido; só sem nenhuma posição abre a primeira não lida; sem nada para ler, busca novas.
  // `st` = GET /state. Devolve { kind: 'current'|'next'|'fetch' }.
  function resumeAction(st) {
    if (st && st.current) return { kind: 'current' };
    if (st && st.next_seq) return { kind: 'next' };
    return { kind: 'fetch' };
  }

  // O post de uma entrada não existe mais: para onde ir? Na MESMA direção em que você vinha: voltando (◀) vai para a entrada
  // anterior; avançando (▶, retomar, busca) vai para a seguinte. Só avançando a entrada é marcada como vista (voltando, não se
  // mexe no histórico de leitura). `view` = o `nx_view` guardado ao abrir a entrada (campo `dir`: 'back' | 'fwd').
  function unavailablePlan(view) {
    const back = !!view && view.dir === 'back';
    return { direction: back ? 'back' : 'fwd', markViewed: !back };
  }

  // Texto da tela de carregamento ao abrir uma entrada: "Abrindo o post de @ana" / "Abrindo o repost de Beto" (nome de
  // exibição se a API o conhece, senão o @); com vários, "Ana, Beto e Caio" (mais de 3: "Ana, Beto e mais 2").
  function openingLabel(entry) {
    const reps = (entry && entry.reposters) || [];
    if (reps.length) {
      const names = reps.map((r) => ((entry.reposter_names || {})[String(r).toLowerCase()]) || '@' + r);
      const who = names.length === 1 ? names[0]
        : names.length <= 3 ? names.slice(0, -1).join(', ') + ' e ' + names[names.length - 1]
        : names.slice(0, 2).join(', ') + ' e mais ' + (names.length - 2);
      return 'Abrindo o repost de ' + who;
    }
    return entry && entry.author ? 'Abrindo o post de @' + entry.author : 'Abrindo…';
  }

  // Quem repostou o tweet em qualquer entrada (lida ou não); cai para os reposters da própria entrada.
  function repostersOf(entry) {
    if (!entry) return [];
    if (entry.all_reposters && entry.all_reposters.length) return entry.all_reposters;
    return entry.reposters || [];
  }

  // Separa a conversa da página em: posts ACIMA do focal (cadeia de ancestrais, de qualquer autor) e abaixo.
  // `items` = [{id, author}] em ordem de DOM; `focalId` = ID do post da URL.
  function splitConversation(items, focalId) {
    const idx = items.findIndex((i) => i.id === focalId);
    if (idx < 0) return { before: [], after: [] };
    return { before: items.slice(0, idx), after: items.slice(idx + 1) };
  }

  // Etiquetas exibidas na barra para uma entrada (formato da API).
  function buildBadges(entry, fmt) {
    const f = fmt || formatDateBR;
    const out = [];
    if (!entry) return out;
    const reps = repostersOf(entry);
    if (reps.length) {
      out.push('↻ ' + repostPhrase(reps));
    }
    if (entry.view_count > 0 && entry.views && entry.views.length) {
      let t = '👁 Visto em ' + f(entry.views[0].viewed_at);
      if (entry.view_count > 1) t += ' (' + entry.view_count + ' vezes)';
      out.push(t);
    }
    if (entry.covered_count > 0) {
      out.push('⛓ inclui ' + entry.covered_count + (entry.covered_count === 1 ? ' post' : ' posts') + ' desta thread');
    }
    if (entry.gap_before) out.push('⚠ pode haver posts não capturados antes deste');
    return out;
  }

  // Divide as etiquetas: `top` fica acima do post; `seen` ("já visto") vai logo abaixo da data do post.
  function buildLabelParts(entry, fmt) {
    const f = fmt || formatDateBR;
    const parts = { top: [], seen: null };
    if (!entry) return parts;
    const reps = repostersOf(entry);
    if (reps.length) {
      parts.top.push('↻ ' + repostPhrase(reps));
    }
    if (entry.covered_count > 0) {
      parts.top.push('⛓ inclui ' + entry.covered_count + (entry.covered_count === 1 ? ' post' : ' posts') + ' desta thread');
    }
    if (entry.gap_before) parts.top.push('⚠ pode haver posts não capturados antes deste');
    if (entry.view_count > 0 && entry.views && entry.views.length) {
      parts.seen = '👁 Visto em ' + f(entry.views[0].viewed_at) + (entry.view_count > 1 ? ' (' + entry.view_count + ' vezes)' : '');
    }
    return parts;
  }

  // Aviso no topo da página, quando o post repostado não é o primeiro da tela.
  function buildBannerText(entry) {
    const reps = repostersOf(entry);
    if (!reps.length) return null;
    return '↻ ' + repostPhrase(reps) + ' uma mensagem dessa thread';
  }

  // Comando de abertura pela URL (atalho do iPhone, favorito...): `https://x.com/home?nx=update`.
  //   update    -> busca novas;  deep -> busca com varredura profunda;
  //   following -> lê as contas seguidas;  read -> continua a leitura.
  // Devolve o comando (ou null, se ausente/desconhecido) e a query SEM o parâmetro, para limpar a barra de endereço
  // (recarregar a página não repete a ação).
  const LAUNCH_CMDS = ['update', 'deep', 'profiles', 'following', 'read'];
  function parseLaunch(search) {
    const p = new URLSearchParams(search || '');
    const raw = p.get('nx');
    if (raw === null) return { cmd: null, search: search || '' };
    p.delete('nx');
    const rest = p.toString();
    return { cmd: LAUNCH_CMDS.includes(raw) ? raw : null, search: rest ? '?' + rest : '' };
  }

  function normPath(p) {
    return (p || '').replace(/\/+$/, '') || '/';
  }

  function isFeedPath(feedUrl, pathname) {
    const u = toUrl(feedUrl, 'https://x.com');
    return !!u && normPath(u.pathname) === normPath(pathname);
  }

  // Conversas no feed: o X mostra raiz e respostas em sequência, com IDs CRESCENTES de cima para baixo (o
  // contrário do normal, que é do mais novo ao mais antigo). Uma corrida de posts consecutivos, sem reposts,
  // com ID crescente é uma conversa. Devolve cópias com `cluster` (1, 2, ...) nos itens que a formam.
  // Os dois itens consecutivos estão ligados pela linha de conversa do X? (`linkNext` do de cima e `linkPrev` do de baixo,
  // medidos no DOM por `Xdom.threadLinks`). Sem medida em nenhum dos dois (desconhecido), vale só a ordem dos IDs.
  function linked(a, b) {
    if (a.linkNext === undefined && b.linkPrev === undefined) return true;
    return a.linkNext === true && b.linkPrev === true;
  }

  function clusterize(items) {
    const out = items.map((i) => Object.assign({}, i));
    let n = 0;
    let i = 0;
    while (i < out.length) {
      let j = i;
      if (!out[i].reposter) {
        while (j + 1 < out.length && !out[j + 1].reposter && BigInt(out[j + 1].id) > BigInt(out[j].id) && linked(out[j], out[j + 1])) j++;
      }
      if (j > i) {
        n++;
        for (let k = i; k <= j; k++) out[k].cluster = n;
      }
      i = j + 1;
    }
    return out;
  }

  function toApiItem(item) {
    const o = {
      tweet_id: item.id,
      author: item.author,
      reposter: item.reposter || null,
      kind: item.reposter ? 'repost' : 'post',
    };
    if (item.reposter && item.reposterName) o.reposter_name = item.reposterName;
    if (item.cluster) o.cluster = item.cluster;
    return o;
  }

  function newBatchId() {
    return 'b-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  return {
    parseStatusPath, parseStatusHref, parseProfileHref, appearanceKey, formatDateBR, formatRun, formatNext, ageLabel, snowflakeMs, SPEEDS, formatSpeed,
    pickThreadTarget, splitConversation, clusterize, parseLaunch, buildBadges, buildLabelParts, openingLabel, pickSessionCookies, resumeAction, unavailablePlan, buildBannerText, isFeedPath, toApiItem, newBatchId,
  };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = Core;

// ---- xdom.js ----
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

// ---- labels.js ----
// labels: linhas de contexto injetadas NA página do X, no estilo do "fulano repostou" nativo
// (texto cinza, largura inteira), em três posições:
//  - "label":  acima do post da fila (repostado por, thread, lacuna);
//  - "banner": acima do primeiro post da tela, quando ele NÃO é o post da fila e este foi repostado;
//  - "seen":   ("já visto") logo ABAIXO da linha da data do post da fila. Se a página não mostra essa linha
//              (layout compacto), a informação cai para o fim do "label", para nunca se perder.
// "label" e "banner" são IRMÃS imediatamente anteriores ao <article> (os filhos do article do X ficam lado a
// lado, então um filho novo viraria uma coluna). `sync` é idempotente: só escreve no DOM se algo mudou.
const Labels = (function () {
  const X = () => (typeof Xdom !== 'undefined' ? Xdom : require('./xdom.js'));
  const HANDLE_SPLIT = /(@[A-Za-z0-9_]{1,15})/;
  const ICON_SPLIT = /^([^\p{L}\p{N}\s]+)\s+([\s\S]*)$/u;
  const FONT = 'font:600 16px/1.45 -apple-system,system-ui,"Segoe UI",sans-serif;color:#71767b;';
  const BOX = {
    top: 'box-sizing:border-box;width:100%;flex:0 0 100%;padding:12px 16px 14px;margin:0;' + FONT,
    seen: 'box-sizing:border-box;width:100%;padding:8px 0 4px;margin:0;' + FONT,
  };
  const ICON = 'display:inline-block;width:34px;';
  const ICON_SEEN = 'display:inline-block;margin-right:8px;'; // linha abaixo da data: ícone colado ao texto
  const LINK = 'color:inherit;text-decoration:none;';
  const WARN = 'color:#f0b429;';

  function find(art, kind) {
    if (kind === 'seen') return art.querySelector('[data-nx="seen"]');
    const p = art.previousElementSibling;
    return p && p.getAttribute('data-nx') === kind ? p : null;
  }

  // "@fulano" vira link para o perfil; o resto é texto puro (nunca HTML).
  function fillText(doc, parent, text, names) {
    for (const part of text.split(HANDLE_SPLIT)) {
      if (!part) continue;
      if (part.startsWith('@') && HANDLE_SPLIT.test(part)) {
        const a = doc.createElement('a');
        a.href = 'https://x.com/' + part.slice(1);
        a.textContent = (names && names[part.slice(1).toLowerCase()]) || part; // nome de exibição, se conhecido
        a.setAttribute('style', LINK);
        a.addEventListener('mouseenter', () => { a.style.textDecoration = 'underline'; });
        a.addEventListener('mouseleave', () => { a.style.textDecoration = 'none'; });
        parent.append(a);
      } else {
        parent.append(doc.createTextNode(part));
      }
    }
  }

  // Ícone numa coluna própria, com o texto um pouco mais à direita.
  function fillLine(doc, row, text, kind, names) {
    const m = ICON_SPLIT.exec(text);
    if (m) {
      const icon = doc.createElement('span');
      icon.setAttribute('style', kind === 'seen' ? ICON_SEEN : ICON);
      icon.textContent = m[1];
      row.append(icon);
      fillText(doc, row, m[2], names);
    } else {
      fillText(doc, row, text, names);
    }
  }

  function build(doc, kind, lines, names) {
    const node = doc.createElement('div');
    node.setAttribute('data-nx', kind);
    node.setAttribute('data-nx-text', stamp(lines, names));
    node.setAttribute('style', kind === 'seen' ? BOX.seen : BOX.top);
    for (const l of lines) {
      const row = doc.createElement('div');
      if (l.startsWith('⚠')) row.setAttribute('style', WARN);
      fillLine(doc, row, l, kind, names);
      node.append(row);
    }
    return node;
  }

  // Posição correta de cada tipo em relação ao article.
  function placed(art, kind, node, dateRow) {
    if (kind === 'seen') return !!dateRow && dateRow.nextElementSibling === node;
    return art.previousElementSibling === node;
  }

  // Assinatura do conteúdo (texto + nomes): só reescreve o DOM quando algo mudou.
  function stamp(lines, names) {
    return lines.join('\n') + '\u0001' + JSON.stringify(names || {});
  }

  function ensure(doc, art, kind, lines, dateRow, names) {
    const text = stamp(lines, names);
    let node = find(art, kind);
    if (node && node.getAttribute('data-nx-text') === text && placed(art, kind, node, dateRow)) return false;
    if (node) node.remove();
    node = build(doc, kind, lines, names);
    if (kind === 'seen') dateRow.after(node);
    else art.parentNode.insertBefore(node, art);
    return true;
  }

  function remove(art, kind) {
    const node = find(art, kind);
    if (node) node.remove();
  }

  // model: { tweetId, lines: string[] (topo), seen: string|null, bannerText: string|null }
  function sync(root, model) {
    const doc = root.ownerDocument || root;
    const arts = X().articles(root).filter((a) => a.parentNode);
    const first = arts[0] || null;
    const target = arts.find((a) => {
      const p = X().parseArticle(a);
      return p && p.id === model.tweetId;
    }) || null;
    const dateRow = target && model.seen ? X().findDateRow(target) : null;
    const topLines = model.lines.slice();
    if (model.seen && !dateRow) topLines.push(model.seen); // sem linha de data: não perde a informação

    for (const a of arts) {
      if (a !== target || !topLines.length) remove(a, 'label');
      if (a !== target || !dateRow) remove(a, 'seen');
      if (a !== first || a === target || !model.bannerText) remove(a, 'banner');
    }
    if (target && topLines.length) ensure(doc, target, 'label', topLines, null, model.names);
    if (target && dateRow) ensure(doc, target, 'seen', [model.seen], dateRow, model.names);
    if (first && first !== target && model.bannerText) ensure(doc, first, 'banner', [model.bannerText], null, model.names);
    return {
      label: !!(target && topLines.length),
      seen: !!(target && dateRow),
      banner: !!(first && first !== target && model.bannerText),
    };
  }

  function clear(root) {
    for (const n of Array.from(root.querySelectorAll('[data-nx]'))) n.remove();
  }

  return { sync, clear };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = Labels;

// ---- following.js ----
// following: lista de contas que você segue. (1) leitura completa da página de Seguindo; (2) reconhecimento dos
// botões de seguir/deixar de seguir para manter a lista atualizada ao vivo. Só lê a página: nunca clica em nada.
//
// Estrutura do X usada (conferida na página real): botões `data-testid="<idNumérico>-follow|unfollow"`, dentro de
// `[data-testid="UserCell"]` com o link do perfil; meu perfil em `a[data-testid="AppTabBar_Profile_Link"]`.
const Following = (function () {
  const C = () => (typeof Core !== 'undefined' ? Core : require('./core.js'));
  const ORIGIN = 'https://x.com';
  const BTN_RE = /^(\d+)-(follow|unfollow)$/;

  // Meu @, lido do link do perfil na navegação do X.
  function ownHandle(root) {
    const a = root.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
    return a ? C().parseProfileHref(a.getAttribute('href'), ORIGIN) : null;
  }

  // Botão de seguir/deixar de seguir a partir do elemento clicado (o clique costuma cair num span interno).
  function buttonOf(target) {
    let n = target;
    for (let i = 0; n && i < 8; i++, n = n.parentElement) {
      const t = n.getAttribute && n.getAttribute('data-testid');
      if (t && BTN_RE.test(t)) return n;
    }
    return null;
  }

  function profileLinkIn(container) {
    for (const a of container.querySelectorAll('a[href^="/"]')) {
      const h = C().parseProfileHref(a.getAttribute('href'), ORIGIN);
      if (h) return h;
    }
    return null;
  }

  // Nome de exibição: primeiro texto dentro de um elemento com `dir` (o @ vem depois e começa com "@").
  function nameIn(container) {
    for (const el of container.querySelectorAll('[dir="ltr"] span')) {
      const t = el.textContent.trim();
      if (t && !t.startsWith('@')) return t;
    }
    return null;
  }

  // { id, kind: 'follow'|'unfollow', handle|null, name|null }
  function infoFor(btn, pathname) {
    const m = BTN_RE.exec(btn.getAttribute('data-testid'));
    const container = btn.closest('[data-testid="UserCell"]') || btn.closest('[data-testid="HoverCard"]');
    let handle = container ? profileLinkIn(container) : null;
    if (!handle) handle = C().parseProfileHref(pathname || '', ORIGIN); // cabeçalho da página de perfil
    return { id: m[1], kind: m[2], handle, name: container ? nameIn(container) : null };
  }

  // Seletor do botão que aparece DEPOIS de a ação dar certo (seguir -> "seguindo" e vice-versa).
  function oppositeSelector(id, kind) {
    return '[data-testid="' + id + '-' + (kind === 'follow' ? 'unfollow' : 'follow') + '"]';
  }

  // Contas listadas na página de Seguindo, em ordem de DOM.
  function readCells(root) {
    const out = [];
    for (const c of root.querySelectorAll('[data-testid="UserCell"]')) {
      const handle = profileLinkIn(c);
      if (handle) out.push({ handle, name: nameIn(c) });
    }
    return out;
  }

  // env: { readCells(), scrollToTop(), scrollBy(px), viewportHeight(), atBottom(), sleep(ms), rand(a,b),
  //        onProgress(n, steps), isCancelled() }
  // Devolve { accounts, complete, reason }. Só é "completa" ao chegar ao fim da lista (estável por 3 passos).
  async function collect(env, options) {
    const o = Object.assign(
      { maxSteps: 150, stepFraction: 0.8, stepDelayMs: [700, 1300], settleMs: 1000, stagnantLimit: 3, settlePolls: 4, pollMs: 500 },
      options || {}
    );
    const seen = new Map();
    let stagnant = 0;
    let steps = 0;
    env.scrollToTop();
    await env.sleep(o.settleMs);
    for (;;) {
      const before = seen.size;
      for (const c of env.readCells()) if (!seen.has(c.handle.toLowerCase())) seen.set(c.handle.toLowerCase(), c);
      env.onProgress(seen.size, steps);
      const accounts = () => Array.from(seen.values());
      if (env.isCancelled()) return { accounts: accounts(), complete: false, reason: 'cancelled' };
      if (steps >= o.maxSteps) return { accounts: accounts(), complete: false, reason: 'max_steps' };

      env.scrollBy(Math.round(env.viewportHeight() * o.stepFraction));
      await env.sleep(env.rand(o.stepDelayMs[0], o.stepDelayMs[1]));
      // Espera o X desenhar/carregar mais, inclusive no fim da página (rolagem infinita: é quando ele carrega).
      for (let p = 0; p < o.settlePolls; p++) {
        if (env.readCells().some((c) => !seen.has(c.handle.toLowerCase()))) break;
        await env.sleep(o.pollMs);
      }
      steps++;
      if (seen.size === before && env.atBottom()) {
        // lê mais uma vez antes de contar como parado (o X pode ter desenhado agora)
        for (const c of env.readCells()) if (!seen.has(c.handle.toLowerCase())) seen.set(c.handle.toLowerCase(), c);
        if (seen.size === before && ++stagnant >= o.stagnantLimit) return { accounts: accounts(), complete: true, reason: 'end' };
      } else if (seen.size !== before) {
        stagnant = 0;
      }
    }
  }

  return { ownHandle, buttonOf, infoFor, oppositeSelector, readCells, collect };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = Following;

// ---- scanner.js ----
// scanner: rola o feed e coleta aparições até a fronteira de TEMPO (busca normal e profunda usam o mesmo motor, com
// fronteiras diferentes). Todo efeito colateral passa por `env` (rolagem, leitura do DOM, tempo), o que permite simular
// um feed nos testes.
const Scanner = (function () {
  const DEFAULTS = {
    maxSteps: 150,
    maxCollect: 400,
    stepDelayMs: [900, 1700],
    stepFraction: 0.7,
    settleMs: 800,
    settlePolls: 4, // esperas extras (pollMs) por itens novos quando o X ainda não desenhou nada
    pollMs: 500,
    maxExpand: 40, // cliques máximos em "Mostrar mais" (lacunas) por busca
    // Fronteira de TEMPO (busca normal: início da última busca - 30 min; profunda: meia-noite do dia da última leitura).
    olderThanMs: 0, // horário (ms) da fronteira; 0 = desligado (só os limites e o fim do feed encerram a busca)
    olderRun: 0, // para após N posts ORIGINAIS CONSECUTIVOS anteriores à fronteira (0 = desligado). Repost, fixado e promovido são ignorados: não contam nem quebram a sequência
    dropPromoted: false, // true: anúncios (item.promoted) não são coletados nem contam
    followed: null, // Set de handles (minúsculos) das contas seguidas; se vier, posts ORIGINAIS de autor fora dele são descartados (não coletados, não contam). null/vazio = sem filtro
    maxMs: 0, // limite de tempo total da busca (0 = sem limite)
  };

  function snowflakeMs(id) {
    try { return Number(BigInt(id) >> 22n) + 1288834974657; } catch (e) { return null; }
  }

  // env: { readItems(), scrollToTop(), scrollBy(px), scrollHeight(), viewportHeight(), atBottom(),
  //        sleep(ms), rand(a,b), onProgress(n, steps), isCancelled(),
  //        expand(click)?  -> { found, clicked }  (opcional: com click=true abre UMA lacuna "Mostrar mais" visível;
  //                           com click=false só conta quantas há),
  //        expandTop()? (opcional: clica em "Ver novos posts" antes de começar),
  //        onStep(stats)? (opcional: chamado a cada leitura com { step, seen, batchNew, olderRun, ignored, promoted }) }
  //
  // Por que a fronteira é de TEMPO e exige `olderRun` posts originais consecutivos antes dela: o X reagrupa conversas (um post
  // antigo com respostas novas sobe no feed junto delas) e não ordena o feed estritamente por horário, então um único post
  // antigo não prova que acabaram os novos.
  //
  // Devolve { seq, boundaryReached, reason, steps, expanded, gapUnresolved, olderRun, ignored, promoted }. `seq` traz todos os
  // itens lidos, do mais novo ao mais antigo. `boundaryReached` = parou pela fronteira (sem lacuna); `reason` = time_boundary |
  // cancelled | max_collect | max_steps | max_time | end.
  async function run(env, options) {
    const o = Object.assign({}, DEFAULTS, options || {});
    const t0 = Date.now();
    let olderRun = 0; // posts originais consecutivos antes da fronteira (sequência atual)
    let ignored = 0; // repost / fixado (ou sem horário legível): não contam para a fronteira
    let promoted = 0; // anúncios descartados
    let notFollowed = 0; // posts originais de contas não seguidas (na prática, anúncios) descartados
    let boundaryReached = false;
    const seen = new Set();
    const byKey = new Map();
    const seq = [];
    let stagnant = 0;
    let steps = 0;
    let reason = '';
    let expanded = 0;
    let gapUnresolved = 0;

    if (env.expandTop && env.expandTop()) await env.sleep(o.settleMs * 2);
    env.scrollToTop();
    await env.sleep(o.settleMs);

    for (;;) {
      // Cada item novo entra logo abaixo do vizinho que o X mostra acima dele (assim, posts de uma lacuna que
      // acabou de ser aberta ficam NO MEIO, na ordem do feed, e não depois dos que já tinham sido vistos).
      let prev = null;
      let batchNew = 0;
      for (const it of env.readItems()) {
        if (seen.has(it.key)) {
          prev = byKey.get(it.key);
          continue;
        }
        seen.add(it.key);
        if (o.dropPromoted && it.promoted) { promoted++; continue; }
        if (o.followed && o.followed.size && !it.reposter && !it.pinned && !o.followed.has(String(it.author || '').toLowerCase())) { notFollowed++; continue; }
        batchNew++;
        byKey.set(it.key, it);
        seq.splice(prev ? seq.indexOf(prev) + 1 : seq.length, 0, it);
        prev = it;
        if (o.olderThanMs) {
          const created = it.reposter || it.pinned ? null : snowflakeMs(it.id);
          if (created === null) {
            ignored++; // o horário do ID de um repost/fixado não diz nada sobre o feed
          } else if (created < o.olderThanMs) {
            olderRun++;
            if (o.olderRun && olderRun >= o.olderRun) {
              boundaryReached = true;
              break;
            }
          } else {
            olderRun = 0; // um original dentro da janela zera a sequência
          }
        }
      }
      env.onProgress(seq.length, steps);
      if (env.onStep) env.onStep({ step: steps, seen: seen.size, batchNew, olderRun, ignored, promoted, notFollowed });

      // Lacuna "Mostrar mais" na tela: abre e relê o mesmo trecho antes de rolar (nada é pulado). Passando do limite
      // de cliques, só conta: fica registrado que pode haver posts escondidos.
      if (!boundaryReached && env.expand) {
        const ex = env.expand(expanded < o.maxExpand); // { found, clicked }
        if (ex.clicked) {
          expanded++;
          await env.sleep(o.pollMs * 3);
          continue;
        }
        gapUnresolved += ex.found;
      }

      if (boundaryReached) { reason = 'time_boundary'; break; }
      if (env.isCancelled()) { reason = 'cancelled'; break; }
      if (seq.length >= o.maxCollect) { reason = 'max_collect'; break; }
      if (steps >= o.maxSteps) { reason = 'max_steps'; break; }
      if (o.maxMs && Date.now() - t0 > o.maxMs) { reason = 'max_time'; break; }

      const before = env.scrollHeight();
      env.scrollBy(Math.round(env.viewportHeight() * o.stepFraction));
      await env.sleep(env.rand(o.stepDelayMs[0], o.stepDelayMs[1]));
      // O X às vezes demora a desenhar: espera um pouco antes de seguir (não pula posts sem ler).
      // (inclusive no fim da página: é quando a rolagem infinita carrega mais)
      for (let p = 0; p < o.settlePolls; p++) {
        if (env.readItems().some((it) => !seen.has(it.key))) break;
        await env.sleep(o.pollMs);
      }
      steps++;
      if (env.atBottom() && env.scrollHeight() === before) {
        if (++stagnant >= 3) { reason = 'end'; break; }
      } else {
        stagnant = 0;
      }
    }
    return { seq, boundaryReached, reason, steps, expanded, gapUnresolved, olderRun, ignored, promoted, notFollowed };
  }

  return { run, DEFAULTS };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = Scanner;

// ---- profiles.js ----
// profiles: verificação de UM perfil (aba Posts ou Respostas) na busca profunda. Lê só o que a própria conta publicou,
// do mais novo para o mais antigo, e para ao achar `olderStop` posts feitos ANTES da última verificação profunda.
// Nunca clica em nada: só rola e lê. Todo efeito colateral passa por `env` (testável com um perfil simulado).
const Profiles = (function () {
  const C = () => (typeof Core !== 'undefined' ? Core : require('./core.js'));
  const DEFAULTS = {
    olderStop: 5, // posts mais antigos que a fronteira para encerrar
    maxSteps: 150,
    stepFraction: 0.7,
    stepDelayMs: [800, 1500],
    settleMs: 800,
    settlePolls: 4,
    pollMs: 500,
  };

  // env: { readItems(), scrollToTop(), scrollBy(px), scrollHeight(), viewportHeight(), atBottom(), sleep(ms),
  //        rand(a,b), isCancelled(), onStep(steps)? }
  // Devolve { items, reason, steps, older }:
  //   items  = posts da conta com horário >= fronteira (sem reposts, sem fixado), do mais novo ao mais antigo;
  //   reason = 'older' (achou os posts antigos) | 'end' (fim da página) | 'max_steps' | 'cancelled'.
  // Posts de OUTRAS contas (a resposta mostra o post respondido acima, por exemplo) e reposts não contam nem entram:
  // o horário de um repost não está no ID, e quem reposta já aparece no Seguindo.
  async function scan(env, handle, boundaryMs, options) {
    const o = Object.assign({}, DEFAULTS, options || {});
    const me = String(handle).toLowerCase();
    const seen = new Set();
    const items = [];
    let older = 0;
    let steps = 0;
    let stagnant = 0;
    env.scrollToTop();
    await env.sleep(o.settleMs);
    for (;;) {
      for (const it of env.readItems()) {
        if (seen.has(it.key)) continue;
        seen.add(it.key);
        if (it.author.toLowerCase() !== me || it.reposter || it.pinned) continue;
        const created = C().snowflakeMs(it.id);
        if (created !== null && created < boundaryMs) {
          older++;
          if (older >= o.olderStop) return { items, reason: 'older', steps, older };
        } else {
          items.push(it);
        }
      }
      if (env.isCancelled()) return { items, reason: 'cancelled', steps, older };
      if (steps >= o.maxSteps) return { items, reason: 'max_steps', steps, older };
      const before = env.scrollHeight();
      env.scrollBy(Math.round(env.viewportHeight() * o.stepFraction));
      await env.sleep(env.rand(o.stepDelayMs[0], o.stepDelayMs[1]));
      // o X desenha aos poucos (e carrega mais no fim da página): espera antes de contar como parado
      for (let p = 0; p < o.settlePolls; p++) {
        if (env.readItems().some((x) => !seen.has(x.key))) break;
        await env.sleep(o.pollMs);
      }
      steps++;
      if (env.onStep) env.onStep(steps);
      if (env.atBottom() && env.scrollHeight() === before) {
        if (++stagnant >= 3) return { items, reason: 'end', steps, older };
      } else {
        stagnant = 0;
      }
    }
  }

  return { scan };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = Profiles;

// ---- api.js ----
// api: cliente da API do notiXias. `request` é injetado (GM_xmlhttpRequest no navegador, fake nos testes).
const Api = (function () {
  class ApiError extends Error {
    constructor(status, body, message) {
      super(message || 'API respondeu ' + status);
      this.name = 'ApiError';
      this.status = status;
      this.body = body;
    }
  }

  function qs(params) {
    const parts = [];
    for (const [k, v] of Object.entries(params || {})) {
      if (v === undefined || v === null) continue;
      parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
    }
    return parts.length ? '?' + parts.join('&') : '';
  }

  // request({method, url, headers, body}) -> Promise<{status, json}>
  function create({ request, getConfig }) {
    async function call(method, path, { params, body } = {}) {
      const cfg = getConfig();
      const url = cfg.apiBaseUrl.replace(/\/+$/, '') + '/api/v1' + path + qs(params);
      const headers = { Authorization: 'Bearer ' + cfg.apiKey, Accept: 'application/json' };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const res = await request({
        method,
        url,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (res.status >= 200 && res.status < 300) return res.json;
      throw new ApiError(res.status, res.json);
    }

    return {
      state: () => call('GET', '/state'),
      putState: (body) => call('PUT', '/state', { body }),
      append: (body) => call('POST', '/queue/append', { body }),
      runs: (limit) => call('GET', '/runs', { params: { limit } }),
      runNow: (body) => call('POST', '/robot/run-now', { body }),
      robotRunning: () => call('GET', '/robot/running'),
      robotRequest: () => call('GET', '/robot/request'),
      putSession: (body) => call('PUT', '/robot/session', { body }),
      runFailed: (body) => call('POST', '/runs', { body }),
      runReport: (body) => call('POST', '/runs/report', { body }),
      feedFrontier: (mode) => call('GET', '/runs/feed-frontier', { params: { mode } }),
      deepLast: (mode) => call('GET', '/runs/deep-last', { params: { mode } }),
      queue: (params) => call('GET', '/queue', { params }),
      entry: (seq) => call('GET', '/entries/' + seq),
      patchEntry: (seq, body) => call('PATCH', '/entries/' + seq, { body }),
      cover: (body) => call('POST', '/entries/cover', { body }),
      uncover: (body) => call('POST', '/entries/uncover', { body }),
      settle: (body) => call('POST', '/entries/settle', { body }),
      views: (body) => call('POST', '/views', { body }),
      following: (include) => call('GET', '/accounts/following', { params: { include: include ? 'true' : undefined } }),
      putFollowing: (body) => call('PUT', '/accounts/following', { body }),
      followAdd: (body) => call('POST', '/accounts/following/add', { body }),
      followRemove: (body) => call('POST', '/accounts/following/remove', { body }),
      skeleton: (body) => call('POST', '/health/skeleton', { body }),
      exportAll: () => call('GET', '/export'),
    };
  }

  return { create, ApiError };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = Api;

// ---- ui.js ----
// ui: barra inferior (40% / 20% / 40%) e tela de busca. Tudo em Shadow DOM, para os estilos do X não vazarem.
// A barra reserva espaço no fim da página (padding-bottom no <html>), então não tapa conteúdo.
const Ui = (function () {
  const BAR_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: -apple-system, system-ui, "Segoe UI", sans-serif; }
    .wrap { position: fixed; left: 0; right: 0; bottom: 0; z-index: 2147483646; display: flex; pointer-events: none; }
    .wrap.full { justify-content: stretch; }
    .wrap.left { justify-content: flex-start; }
    .wrap.right { justify-content: flex-end; }
    .inner { position: relative; pointer-events: auto; width: 100%; background: rgba(15,20,25,.97); color: #e7e9ea;
      border-top: 1px solid #2f3336; padding: 6px 6px calc(6px + env(safe-area-inset-bottom)); }
    .wrap.left .inner, .wrap.right .inner { width: 65%; border-radius: 14px 14px 0 0; border: 1px solid #2f3336; border-bottom: 0; }
    .row { display: flex; gap: 6px; align-items: stretch; }
    .cell { flex: 0 1 auto; min-width: 0; }
    button { appearance: none; border: 1px solid #536471; background: #16181c; color: #e7e9ea; border-radius: 14px;
      padding: 0 4px; font-size: 22px; min-height: 56px; cursor: pointer; width: 100%; -webkit-tap-highlight-color: transparent; }
    button.primary { background: #1d9bf0; border-color: #1d9bf0; color: #fff; font-weight: 600; }
    button.center { background: transparent; border-color: transparent; font-size: 14px; color: #9aa0a6;
      display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px; line-height: 1.2; padding: 2px; }
    button.center .notice { font-size: 11px; color: #f0b429; white-space: normal; overflow-wrap: anywhere; }
    button.center .pos { font-size: 14px; color: #e7e9ea; }
    button.nav { font-size: 22px; }
    button:disabled { opacity: .3; cursor: default; }
    button.dim { opacity: .45; }
    .menu { position: absolute; right: 6px; left: 6px; bottom: calc(100% + 6px); background: #16181c;
      border: 1px solid #536471; border-radius: 12px; padding: 4px; max-height: 60vh; overflow: auto; }
    .menu button { display: block; text-align: left; border: 0; border-radius: 8px; background: transparent;
      font-size: 16px; min-height: 44px; padding: 8px 12px; }
    .menu button:hover { background: #1f2327; }
  `;
  const OVERLAY_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: -apple-system, system-ui, "Segoe UI", sans-serif; }
    .ov { position: fixed; inset: 0; z-index: 2147483647; background: #0b0e11; color: #e7e9ea;
      display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px; padding: 24px; text-align: center; }
    .ov h1 { font-size: 22px; margin: 0; }
    .ov p { margin: 0; color: #9aa0a6; max-width: 34em; line-height: 1.5; }
    .ov.error h1 { color: #f4212e; }
    .btns { display: flex; gap: 10px; flex-wrap: wrap; justify-content: center; }
    .ov.list { justify-content: flex-start; align-items: stretch; text-align: left; padding: 16px 14px calc(16px + env(safe-area-inset-bottom)); }
    .ov.list h1 { text-align: center; }
    .ov.list .btns { flex: none; }
    .rows { flex: 1 1 auto; overflow-y: auto; min-height: 0; width: 100%; max-width: 42em; margin: 0 auto; -webkit-overflow-scrolling: touch;
      border-top: 1px solid #2f3336; }
    .rw { padding: 12px 6px; border-bottom: 1px solid #2f3336; }
    .rw .m { font-size: 15px; font-weight: 600; }
    .rw .s { font-size: 14px; color: #9aa0a6; margin-top: 4px; line-height: 1.4; overflow-wrap: anywhere; }
    .rw.warn .s { color: #f0b429; }
    .rw.next { background: #0f1c27; border-radius: 10px; border-bottom: 1px solid #1d9bf0; margin: 8px 0; }
    .rw.next .m { color: #1d9bf0; }
    .rw.event { background: #14110a; }
    .rw.event .m { color: #f0b429; }
    .rw.event .s { color: #c9b27a; }
    .rw.error .s { color: #f4212e; }
    .rw.empty { color: #9aa0a6; text-align: center; border: 0; }
    button { appearance: none; border: 1px solid #536471; background: #16181c; color: #e7e9ea;
      border-radius: 999px; padding: 12px 20px; font-size: 16px; min-height: 44px; cursor: pointer; }
  `;
  // Aviso rápido no topo (pílula escura): busca no servidor em andamento / resultado. Não bloqueia toques.
  const TOAST_CSS = `
    :host { all: initial; }
    .t { position: fixed; top: calc(env(safe-area-inset-top) + 12px); left: 50%; transform: translate(-50%, -8px); z-index: 2147483646;
      max-width: min(92vw, 30em); display: flex; align-items: center; gap: 10px; padding: 11px 18px; border-radius: 999px;
      background: rgba(15,20,25,.94); color: #e7e9ea; border: 1px solid #536471; box-shadow: 0 6px 24px rgba(0,0,0,.45);
      font: 600 14px/1.3 -apple-system, system-ui, "Segoe UI", sans-serif; pointer-events: none; opacity: 0; transition: opacity .25s, transform .25s; }
    .t.on { opacity: 1; transform: translate(-50%, 0); }
    .t.ok { border-color: #00ba7c; } .t.warn { border-color: #f0b429; } .t.err { border-color: #f4212e; }
    .sp { flex: none; width: 14px; height: 14px; border-radius: 50%; border: 2px solid #536471; border-top-color: #1d9bf0; animation: r .8s linear infinite; }
    @keyframes r { to { transform: rotate(360deg); } }
  `;
  const SPEED_CSS = `
    :host { all: initial; }
    button { display: block; min-width: 46px; height: 28px; padding: 0 10px; border-radius: 14px;
      border: 1px solid rgba(255,255,255,.25); background: rgba(15,20,25,.42); color: rgba(255,255,255,.9); cursor: pointer;
      font: 600 13px -apple-system, system-ui, "Segoe UI", sans-serif; -webkit-tap-highlight-color: transparent; }
  `;
  const SPEED_MENU_CSS = `
    .menu { position: absolute; top: 34px; right: 0; display: grid; grid-template-columns: repeat(2, minmax(62px, 1fr)); gap: 4px;
      padding: 5px; background: rgba(15,20,25,.88); border: 1px solid rgba(255,255,255,.3); border-radius: 12px; overflow-y: auto; }
    .menu button { height: 32px; min-width: 62px; padding: 0 8px; font-size: 14px; border-radius: 9px; font-weight: 500;
      background: rgba(255,255,255,.06); color: #fff; }
    .menu button.sel { background: #1d9bf0; border-color: #1d9bf0; font-weight: 700; }
  `;
  // Tela de carregamento ao abrir um post da fila: cobre a página enquanto o script a arruma (rola ao topo, abre os
  // "Mostrar mais", confere a conversa) e some num fade suave, deixando o post já na posição certa.
  const LOADING_CSS = `
    :host { all: initial; }
    /* O fundo é MAIOR que qualquer tela: no Safari do iPhone as barras do navegador recolhem e voltam (principalmente quando a
       página é rolada ao topo) e a "tela fixa" encolhe/cresce; com a borda fora da tela ela nunca aparece nem deixa o conteúdo
       de baixo "pular". 100lvh = altura com as barras recolhidas; o resto cobre a barra de baixo do Safari e o topo. */
    .ld { position: fixed; left: 0; right: 0; top: -120px; height: calc(100vh + 400px); height: calc(100lvh + 400px);
      z-index: 2147483647; background: #000; opacity: 1; transition: opacity .45s ease;
      touch-action: none; overscroll-behavior: none; }
    .ld.out { opacity: 0; pointer-events: none; }
    /* o indicador fica centralizado na parte VISÍVEL (separado do fundo, que é maior) */
    .ct { position: fixed; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center;
      gap: 16px; pointer-events: none; }
    .sp { width: 44px; height: 44px; border-radius: 50%; border: 4px solid rgba(255,255,255,.14); border-top-color: #1d9bf0;
      animation: nxspin .9s linear infinite; }
    .tx { color: #71767b; font: 500 14px -apple-system, system-ui, "Segoe UI", sans-serif; letter-spacing: .02em;
      text-align: center; padding: 0 24px; }
    @keyframes nxspin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .sp { animation-duration: 2.6s; } .ld { transition-duration: .2s; } }
  `;
  const LOADING_MAX_MS = 3000; // a tela de carregamento nunca passa disto, aconteça o que acontecer
  const LONG_PRESS_MS = 600;

  function el(doc, tag, props, ...kids) {
    const e = doc.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'class') e.className = v;
      else if (k === 'onclick') e.addEventListener('click', v);
      else if (k === 'disabled') e.disabled = !!v;
      else if (k === 'style') e.style.cssText = v;
      else e.setAttribute(k, v);
    }
    for (const kid of kids.flat()) if (kid != null) e.append(kid);
    return e;
  }

  function makeHost(doc, id, css) {
    const host = doc.createElement('div');
    host.id = id;
    const root = host.attachShadow({ mode: 'open' });
    root.append(el(doc, 'style', {}, css));
    return { host, root };
  }

  // Larguras (em %) das três células do modo leitura, conforme os botões escolhidos.
  function readWidths(buttons) {
    if (buttons === 'next') return { prev: 0, center: 20, next: 80 };
    if (buttons === 'prev') return { prev: 80, center: 20, next: 0 };
    return { prev: 40, center: 20, next: 40 };
  }

  function create(doc, opts) {
    const loadingMaxMs = (opts && opts.loadingMaxMs) || LOADING_MAX_MS;
    const win = doc.defaultView;
    const bar = makeHost(doc, 'notixias-bar', BAR_CSS);
    const ov = makeHost(doc, 'notixias-overlay', OVERLAY_CSS);
    const spd = makeHost(doc, 'notixias-speed', SPEED_CSS + SPEED_MENU_CSS);
    const ld = makeHost(doc, 'notixias-loading', LOADING_CSS);
    const tt = makeHost(doc, 'notixias-toast', TOAST_CSS);
    let ttNode = null;
    let ttTimer = null;
    let ldNode = null;
    let ldRemoveTimer = null;
    let ldFailTimer = null;
    let spdNode = null;
    let spdOpen = false;
    let spdModel = null;
    let spdMenu = null;
    let wrapNode = null;
    let ovNode = null;
    let ovEscape = null;
    let menuOpen = false;
    let lastModel = null;
    let observer = null;
    let pressTimer = null;
    let longPressed = false;

    function attach(h) {
      if (!h.host.isConnected) (h === ld ? doc.documentElement : doc.body || doc.documentElement).append(h.host);
    }

    function reserve(h) {
      const root = doc.documentElement;
      if (h == null) root.style.removeProperty('padding-bottom');
      else root.style.setProperty('padding-bottom', Math.ceil(h) + 'px', 'important');
    }

    function watchHeight(inner) {
      if (observer) observer.disconnect();
      if (!win || typeof win.ResizeObserver === 'undefined') return;
      observer = new win.ResizeObserver((entries) => {
        const e = entries[0];
        const bs = e.borderBoxSize && (e.borderBoxSize[0] || e.borderBoxSize);
        reserve(bs && bs.blockSize != null ? bs.blockSize : e.target.getBoundingClientRect().height);
      });
      observer.observe(inner);
    }

    function cell(node, pct) {
      return el(doc, 'div', { class: 'cell', style: 'flex-basis:' + pct + '%' }, node);
    }

    function centerButton(m) {
      const startPress = () => {
        longPressed = false;
        clearTimeout(pressTimer);
        pressTimer = setTimeout(() => { longPressed = true; menuOpen = !menuOpen; renderBar(lastModel); }, LONG_PRESS_MS);
      };
      const endPress = () => clearTimeout(pressTimer);
      const b = el(doc, 'button', {
        class: 'center', 'data-act': 'toggle', 'aria-label': 'Alternar entre leitura e navegação',
        onclick: () => { if (longPressed) { longPressed = false; return; } m.onToggle && m.onToggle(); },
      },
        m.notice ? el(doc, 'span', { class: 'notice' }, m.notice) : null,
        el(doc, 'span', { class: 'pos' }, m.position != null && m.total != null ? m.position + ' / ' + m.total : '●'));
      b.addEventListener('pointerdown', startPress);
      b.addEventListener('pointerup', endPress);
      b.addEventListener('pointerleave', endPress);
      return b;
    }

    function readRow(m) {
      const w = readWidths(m.buttons);
      const row = el(doc, 'div', { class: 'row' });
      if (w.prev) {
        row.append(cell(el(doc, 'button', {
          'data-act': 'prev', 'aria-label': 'Anterior', disabled: !m.onPrev || m.busy, onclick: () => m.onPrev && m.onPrev(),
        }, '◀'), w.prev));
      }
      row.append(cell(centerButton(m), w.center));
      if (w.next) {
        row.append(cell(el(doc, 'button', {
          class: 'primary' + (m.searching ? ' dim' : ''), 'data-act': 'next', 'aria-label': 'Próxima', 'aria-disabled': m.searching ? 'true' : 'false', disabled: !m.onNext || m.busy,
          onclick: () => m.onNext && m.onNext(),
        }, m.nextLabel || '▶'), w.next));
      }
      return row;
    }

    // Navegação: ⋯ | item0 | centro | item1 | item2 (cada 20%)
    function navRow(m) {
      const items = m.navItems || [];
      const navBtn = (it, i) => cell(el(doc, 'button', {
        class: 'nav', 'data-act': 'nav-' + i, 'aria-label': it.title || it.label, onclick: () => it.onClick(),
      }, it.label), 20);
      const menuBtn = cell(el(doc, 'button', {
        class: 'nav', 'data-act': 'menu', 'aria-label': 'Menu',
        onclick: () => { menuOpen = !menuOpen; renderBar(lastModel); },
      }, '⋯'), 20);
      const row = el(doc, 'div', { class: 'row' }, menuBtn, items[0] ? navBtn(items[0], 0) : null,
        cell(centerButton(m), 20), items[1] ? navBtn(items[1], 1) : null, items[2] ? navBtn(items[2], 2) : null);
      return row;
    }

    // m: { mode, layout, buttons, position, total, notice, onPrev, onNext, nextLabel, onToggle,
    //      navItems[{label,title,onClick}], menuItems[{label,onClick}], busy }
    function renderBar(m) {
      lastModel = m;
      attach(bar);
      if (wrapNode) wrapNode.remove();
      const menu = menuOpen
        ? el(doc, 'div', { class: 'menu', 'data-menu': '1' }, (m.menuItems || []).map((it) =>
            el(doc, 'button', { class: it.dim ? 'dim' : '', 'aria-disabled': it.dim ? 'true' : 'false', onclick: () => { menuOpen = false; renderBar(lastModel); it.onClick(); } }, it.label)))
        : null;
      const inner = el(doc, 'div', { class: 'inner' }, menu, m.mode === 'nav' ? navRow(m) : readRow(m));
      wrapNode = el(doc, 'div', { class: 'wrap ' + (m.layout || 'full') }, inner);
      bar.root.append(wrapNode);
      watchHeight(inner);
    }

    // Aviso no topo. o: { sticky (fica até hideToast), tone: 'ok'|'warn'|'err', spinner, ms }
    function toast(text, o) {
      o = o || {};
      attach(tt);
      clearTimeout(ttTimer);
      if (ttNode) ttNode.remove();
      ttNode = el(doc, 'div', { class: 't' + (o.tone ? ' ' + o.tone : ''), role: 'status' }, o.spinner ? el(doc, 'div', { class: 'sp' }) : null, el(doc, 'span', {}, text));
      tt.root.append(ttNode);
      const node = ttNode;
      win.requestAnimationFrame ? win.requestAnimationFrame(() => node.classList.add('on')) : node.classList.add('on');
      if (!o.sticky) ttTimer = setTimeout(hideToast, o.ms || 4500);
    }

    function hideToast() {
      clearTimeout(ttTimer);
      const node = ttNode;
      if (!node) return;
      ttNode = null;
      node.classList.remove('on');
      setTimeout(() => node.remove(), 300);
    }

    // Esconde/mostra a barra inferior SEM desmontá-la (vídeo em tela cheia: ela ficava na frente). Escondida, a faixa que a
    // página reserva para ela também some (o ResizeObserver percebe o tamanho 0).
    function setBarHidden(hidden) {
      if (hidden) bar.host.style.setProperty('display', 'none', 'important');
      else bar.host.style.removeProperty('display');
    }

    function hideBar() {
      if (wrapNode) wrapNode.remove();
      wrapNode = null;
      menuOpen = false;
      if (observer) observer.disconnect();
      reserve(null);
    }

    // o: { title, detail, error, rows[{main, sub, tone}] (lista rolável), buttons[{label,onClick}] }
    function showOverlay(o) {
      attach(ov);
      if (ovNode) ovNode.remove();
      ovNode = el(doc, 'div', { class: 'ov' + (o.error ? ' error' : '') + (o.rows ? ' list' : ''), role: o.dialog ? 'dialog' : 'status', 'aria-modal': o.dialog ? 'true' : 'false', 'aria-label': o.title || '', tabindex: '-1' },
        el(doc, 'h1', {}, o.title || ''),
        o.detail ? el(doc, 'p', {}, o.detail) : null,
        o.rows
          ? el(doc, 'div', { class: 'rows' }, o.rows.length
              ? o.rows.map((r) => el(doc, 'div', { class: 'rw ' + (r.tone || '') }, el(doc, 'div', { class: 'm' }, r.main), r.sub ? el(doc, 'div', { class: 's' }, r.sub) : null))
              : el(doc, 'div', { class: 'rw empty' }, 'Nenhuma execução registrada ainda.'))
          : null,
        el(doc, 'div', { class: 'btns' }, (o.buttons || []).map((b) => el(doc, 'button', { onclick: b.onClick }, b.label))));
      ov.root.append(ovNode);
      // diálogo de confirmação: foco no primeiro botão e Esc fecha (chama `onEscape`, ou só esconde)
      if (ovEscape) { doc.removeEventListener('keydown', ovEscape, true); ovEscape = null; }
      if (o.dialog) {
        ovEscape = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (o.onEscape) o.onEscape(); else hideOverlay(); } };
        doc.addEventListener('keydown', ovEscape, true);
        const first = ovNode.querySelector('button');
        if (first && first.focus) first.focus(); else if (ovNode.focus) ovNode.focus();
      }
    }

    function hideOverlay() {
      if (ovEscape) { doc.removeEventListener('keydown', ovEscape, true); ovEscape = null; }
      if (ovNode) ovNode.remove();
      ovNode = null;
    }

    // Botão de velocidade do vídeo; ao tocar abre um menu com as opções.
    // o: { label, options[{value,label,selected}], onPick(value), container?, visible?, maxHeight?, top?, right? }
    //  - com `container` (o player do X): o botão vai DENTRO dele, em posição absoluta, e rola junto com o vídeo sem
    //    atraso; `visible=false` esconde (os controles do X sumiram) e fecha o menu;
    //  - sem `container`: fixo na tela em top/right (quem chama o esconde enquanto a página rola).
    function renderSpeedMenu() {
      if (spdMenu) spdMenu.remove();
      spdMenu = null;
      if (!spdOpen || !spdModel || spdModel.visible === false) return;
      spdMenu = el(doc, 'div', { class: 'menu', style: 'max-height:' + Math.max(120, Math.round(spdModel.maxHeight || 260)) + 'px' },
        (spdModel.options || []).map((op) => el(doc, 'button', {
          class: op.selected ? 'sel' : '',
          onclick: (e) => { e.preventDefault(); e.stopPropagation(); spdOpen = false; renderSpeedMenu(); if (spdModel.onPick) spdModel.onPick(op.value); },
        }, op.label)));
      spd.root.append(spdMenu);
    }

    function showSpeed(o) {
      spdModel = o;
      const host = spd.host;
      if (!spdNode) {
        spdNode = el(doc, 'button', {});
        const stop = (e) => { e.stopPropagation(); };
        for (const ev of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend']) host.addEventListener(ev, stop);
        spdNode.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); spdOpen = !spdOpen; renderSpeedMenu(); });
        spd.root.append(spdNode);
        // toque fora do botão/menu fecha o menu
        doc.addEventListener('click', (e) => {
          if (spdOpen && !(e.composedPath && e.composedPath().includes(host))) { spdOpen = false; renderSpeedMenu(); }
        }, true);
      }
      if (spdNode.textContent !== o.label) spdNode.textContent = o.label;
      const hidden = o.visible === false ? 'display:none;' : '';
      if (o.container) {
        if (host.parentElement !== o.container) o.container.append(host);
        host.style.cssText = 'position:absolute;top:10px;right:10px;z-index:5;' + hidden;
      } else {
        const root = doc.documentElement;
        if (host.parentElement !== root) root.append(host);
        host.style.cssText = 'position:fixed;top:' + Math.round(o.top) + 'px;right:' + Math.round(o.right) + 'px;z-index:2147483645;' + hidden;
      }
      if (o.visible === false && spdOpen) { spdOpen = false; renderSpeedMenu(); }
      else if (spdOpen && spdMenu) {
        // mantém o menu em dia (opção marcada, altura máxima) sem fechá-lo
        const sel = (o.options || []).map((x) => x.selected).join();
        if (spdMenu.getAttribute('data-sel') !== sel) { renderSpeedMenu(); }
      }
      if (spdMenu) spdMenu.setAttribute('data-sel', (o.options || []).map((x) => x.selected).join());
    }

    function hideSpeed() {
      spdOpen = false;
      if (spdMenu) spdMenu.remove();
      spdMenu = null;
      spd.host.remove();
    }

    // Trava a rolagem da página por baixo enquanto a tela de carregamento está de pé: sem rolagem o Safari do iPhone não recolhe
    // nem mostra as barras (que é o que fazia a tela da frente "pular"). Padrão do iOS: <html> sem overflow e <body> fixo,
    // deslocado pelo quanto já estava rolado. Destravar restaura tudo (e a posição, ou o topo).
    let scrollLock = null;
    function lockScroll() {
      if (scrollLock) return;
      const html = doc.documentElement;
      const body = doc.body;
      if (!body) return;
      const y = (win && win.scrollY) || 0;
      scrollLock = { y, html: html.getAttribute('style'), body: body.getAttribute('style') };
      html.style.setProperty('overflow', 'hidden', 'important');
      body.style.setProperty('position', 'fixed', 'important');
      body.style.setProperty('top', -y + 'px', 'important');
      body.style.setProperty('left', '0', 'important');
      body.style.setProperty('right', '0', 'important');
      body.style.setProperty('width', '100%', 'important');
      body.style.setProperty('overflow', 'hidden', 'important');
    }

    function unlockScroll(toTop) {
      if (!scrollLock) return;
      const html = doc.documentElement;
      const body = doc.body;
      const s = scrollLock;
      scrollLock = null;
      if (s.html === null) html.removeAttribute('style'); else html.setAttribute('style', s.html);
      if (body) { if (s.body === null) body.removeAttribute('style'); else body.setAttribute('style', s.body); }
      if (win && win.scrollTo) win.scrollTo(0, toTop ? 0 : s.y);
    }

    // `maxMs`: prazo próprio (a espera por várias telas do app é mais longa que os 3 s de uma página só)
    function showLoading(label, maxMs) {
      attach(ld);
      lockScroll();
      clearTimeout(ldRemoveTimer);
      if (!ldNode) {
        ldNode = el(doc, 'div', { class: 'ld' }, el(doc, 'div', { class: 'ct' }, el(doc, 'div', { class: 'sp' }), el(doc, 'div', { class: 'tx' }, label || 'Abrindo…')));
        ld.root.append(ldNode);
      }
      const fresh = ldNode.classList.contains('out'); // só uma tela NOVA reinicia a contagem dos 3 s
      ldNode.classList.remove('out');
      const tx = ldNode.querySelector('.tx');
      if (tx && label && tx.textContent !== label) tx.textContent = label; // ao abrir outro post, o texto acompanha
      if (fresh || !ldFailTimer || maxMs) {
        clearTimeout(ldFailTimer);
        ldFailTimer = setTimeout(hideLoading, maxMs || loadingMaxMs);
      }
    }

    // Fade out suave; depois remove da página. `{ scrollTop: true }`: ao destravar, a página vai para o topo (em vez de voltar
    // à posição em que estava); isso acontece na hora, ainda sob a tela de carregamento.
    function hideLoading(opts) {
      unlockScroll(!!(opts && opts.scrollTop));
      if (!ldNode) return;
      clearTimeout(ldFailTimer);
      ldFailTimer = null;
      const node = ldNode;
      node.classList.add('out');
      clearTimeout(ldRemoveTimer);
      ldRemoveTimer = setTimeout(() => {
        if (ldNode !== node) return;
        node.remove();
        ldNode = null;
        ld.host.remove();
      }, 520);
    }

    const loadingShown = () => !!ldNode && !ldNode.classList.contains('out');
    return { renderBar, hideBar, setBarHidden, showOverlay, hideOverlay, showSpeed, hideSpeed, showLoading, hideLoading, loadingShown, toast, hideToast };
  }

  return { create, readWidths };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = Ui;

// ---- main.js ----
// main: orquestração no navegador (GM_*, navegação, fases). Não é coberto por testes unitários;
// ver o checklist manual em docs/STATUS.md.
async function startApp() {
  const NX_VERSION = '0.23.2'; // trocado na montagem (build.js)
  const DEFAULTS = {
    apiBaseUrl: 'http://localhost:8010',
    apiKey: '',
    autoResume: true,
    internalNav: true,
    layout: 'full', // 'full' | 'left' | 'right'  (modo uma mão: botões em ~65% da largura, no lado escolhido)
    buttons: 'both', // 'both' | 'next' | 'prev'
    hideXBar: true, // esconde a barra de navegação inferior do X (mobile)
    autoSendSession: true, // se o robô parar por falta de sessão, manda o login deste navegador sozinho (só no Tampermonkey do computador)
    landscapeLayout: true, // tela deitada: texto à esquerda e mídia à direita
    captionsOff: true, // legendas (closed caption) desligadas por padrão nos vídeos
    loopVideos: true, // o vídeo repete ao terminar (e assim o X nunca avança sozinho para o próximo)
    videoSpeed: 1, // velocidade dos vídeos (botão sobre o vídeo; o X no celular não tem controle)
    bot: false, // robô do servidor (navegador sem tela): só busca novas, nunca abre/lê entradas nem mexe na posição
  };
  // Busca do feed (normal e profunda): mesmo motor, de TEMPO, com fronteiras diferentes, ambas vindas da API
  // (GET /runs/feed-frontier?mode=normal|deep; sem a API, agora - 24 h). Para após 20 posts ORIGINAIS CONSECUTIVOS anteriores à
  // fronteira (repost, fixado e promovido não contam nem quebram a sequência; um original mais novo zera). Anúncios não são
  // coletados. Sem limite de passos; o robô roda sem pessoa olhando, então aceita buscas longas.
  //   normal:   fronteira = início da última busca do feed que gravou posts - 30 min. Limites: 800 posts ou 20 min.
  //   profunda: fronteira = meia-noite (São Paulo) do dia em que o dono viu pela última vez onde parou. Limites: 900 posts ou 45 min.
  const FEED_SCAN = { maxSteps: 1e9, stepDelayMs: [900, 1700], stepFraction: 0.7, olderRun: 20, dropPromoted: true };
  const NORMAL_SCAN = Object.assign({}, FEED_SCAN, { maxCollect: Infinity, maxMs: 0 }); // normal sem teto de posts nem de tempo: para só na fronteira, no fim do feed ou ao cancelar (o robô tem prazo de 60 min)
  const DEEP_SCAN = Object.assign({}, FEED_SCAN, { maxCollect: 900, maxMs: 45 * 60 * 1000 });
  const PROFILE_PAUSE_MS = [1500, 4000]; // pausa entre um perfil e o seguinte
  const PROFILE_MAX_FAILS = 5; // perfis seguidos sem conseguir ler antes de desistir da verificação
  const FETCH_STALE_MS = 60 * 60 * 1000; // uma busca profunda no feed pode durar até 45 min
  const PROFILES_STALE_MS = 3 * 60 * 60 * 1000; // a verificação de perfis atravessa dezenas de páginas
  const ERROR_STALE_MS = 5 * 60 * 1000;
  const NOTICE_MS = 6000;

  // ---------- armazenamento do gerenciador de scripts (nunca o armazenamento do próprio x.com) ----------
  // No Tampermonkey GM_getValue é síncrono; no app Userscripts (iOS) devolve Promise. Por isso tudo é lido uma vez,
  // antes de iniciar, para um cache em memória, e o resto do código continua lendo de forma síncrona.
  const GM_KEYS = ['nx_beat', 'nx_cfg', 'nx_why', 'nx_follow_dirty', 'nx_follow_fail_at', 'nx_follow_ops', 'nx_launch', 'nx_mode', 'nx_notice', 'nx_phase', 'nx_search', 'nx_session_auto_at', 'nx_skeleton', 'nx_view', 'nx_role'];
  const gmCache = new Map();
  // Tampermonkey: GM_getValue/GM_setValue. Userscripts (iOS): GM.getValue/GM.setValue (assíncronos).
  const gmGet = (k) => (typeof GM_getValue === 'function' ? GM_getValue(k) : GM.getValue(k));
  const gmSet = (k, v) => (typeof GM_setValue === 'function' ? GM_setValue(k, v) : GM.setValue(k, v));
  const gm = {
    async load() {
      // Limite de tempo: se o gerenciador não responder, o app inicia com os padrões em vez de ficar parado.
      const one = async (k) => {
        try {
          const raw = await Promise.race([gmGet(k), new Promise((r) => setTimeout(() => r(undefined), 1500))]);
          if (raw !== undefined && raw !== null && raw !== '') gmCache.set(k, JSON.parse(raw));
        } catch (e) { /* valor ausente ou ilegível: usa o padrão */ }
      };
      await Promise.all(GM_KEYS.map(one));
    },
    get(k, d) {
      return gmCache.has(k) ? gmCache.get(k) : d;
    },
    set(k, v) {
      gmCache.set(k, v);
      try {
        const r = gmSet(k, JSON.stringify(v));
        if (r && typeof r.catch === 'function') r.catch(() => {});
      } catch (e) { /* sem armazenamento */ }
    },
  };
  await gm.load();
  let cfg = Object.assign({}, DEFAULTS, gm.get('nx_cfg', {}));
  const saveCfg = () => gm.set('nx_cfg', cfg);
  // 0.16.4: sair da tela cheia a cada volta do loop atrapalhava; desliga uma vez nas instalações que tinham guardado "sim".
  if (!cfg.fsLoopMigrated) { cfg.exitFullscreenOnEnd = false; cfg.fsLoopMigrated = true; saveCfg(); }

  function gmRequest({ method, url, headers, body }) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method, url, headers, data: body, timeout: 30000,
        onload: (r) => {
          let json = null;
          try { json = JSON.parse(r.responseText); } catch (e) { /* corpo não-JSON */ }
          resolve({ status: r.status, json });
        },
        onerror: () => reject(new Error('Sem conexão com a API (' + url.split('/api/')[0] + ')')),
        ontimeout: () => reject(new Error('A API demorou demais para responder')),
      });
    });
  }

  const api = Api.create({ request: gmRequest, getConfig: () => cfg });
  const ui = Ui.create(document);

  // ---------- utilidades ----------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Sinal para o robô do servidor (lido pelo navegador sem tela): a busca terminou, com sucesso ou erro.
  // Identificação da execução (histórico): quem disparou e se foi normal ou profunda.
  // `x`: "normal" | "deep" (busca profunda do feed) | "profiles" (verificação dos perfis); aceita booleano (deep) por compatibilidade.
  // `trigger`: por que o robô rodou fora de hora (ex.: "restam 29 não lidas"), vindo do robô.
  const runMeta = (x) => {
    const mode = typeof x === 'string' ? x : x ? 'deep' : 'normal';
    const meta = { source: cfg.bot ? 'robot' : 'manual', mode };
    const why = cfg.bot ? gm.get('nx_why', null) : null;
    if (why) meta.trigger = String(why).slice(0, 200);
    return meta;
  };
  // Batimento de progresso (só no robô): o robô do servidor lê isto para saber se a busca está andando ou travou.
  const beat = () => { if (cfg.bot) gm.set('nx_beat', Date.now()); };
  const botDone = (result) => { if (cfg.bot) window.__nxBotResult = Object.assign({ at: Date.now() }, result); };
  const rand = (a, b) => a + Math.random() * (b - a);
  async function waitFor(fn, timeout, every) {
    const t0 = Date.now();
    while (Date.now() - t0 < (timeout || 8000)) {
      const v = fn();
      if (v) return v;
      await sleep(every || 250);
    }
    return null;
  }

  // Espera o post `wantId` aparecer ou o X dizer que ele não existe. O "não existe" só vale se continuar assim 2,5 s depois
  // (um post de cima apagado, numa conversa, aparece antes do post pedido). Devolve { state: 'present', id } (o id com que ele
  // aparece: o de um post editado pode ser outro), { state: 'missing' } ou { state: 'unknown' } (nem um nem outro no prazo).
  async function findPost(wantId, author, ms) {
    const look = () => Xdom.statusPresent(document, wantId, author);
    await waitFor(() => look() || Xdom.pageMissing(document), ms, 150);
    let id = look();
    if (id) return { state: 'present', id };
    if (!Xdom.pageMissing(document)) return { state: 'unknown' };
    id = await waitFor(look, 2500, 150);
    if (id) return { state: 'present', id };
    return Xdom.pageMissing(document) ? { state: 'missing' } : { state: 'unknown' };
  }

  let routeToken = 0;
  let lastHref = '';
  let prevPath = '';
  let cancelled = false;
  let busy = false;
  let feed = { url: 'https://x.com/home', tab_index: 1 };

  // ---------- telas do app (Android) ----------
  // O app mantém até três telas do X para a fila: a da frente (papel "active") e duas atrás ("standby") com o post anterior e o
  // próximo já abertos. Passar de post = o app troca as telas na hora; a que veio para a frente só então mexe na posição/API. Um
  // link para fora da fila abre numa quarta tela por cima ("detached"); fechá-la volta ao post da fila sem recarregar. No navegador
  // (Tampermonkey/Userscripts) não há papel: tudo segue como sempre.
  const roleInfo = gm.get('nx_role', null);
  let appRole = roleInfo && roleInfo.role ? roleInfo.role : null;
  // No app, o vídeo toca no player do app (ver "player do app" abaixo): nada do que mexia no vídeo do X vale lá.
  const inApp = !!appRole;
  const appCall = (k, v) => {
    try { return Promise.resolve(gmSet(k, JSON.stringify(v))).catch(() => null); } catch (e) { return Promise.resolve(null); }
  };
  let selfNavAt = 0; // navegação feita pelo próprio script (não é o dono saindo da fila)
  let curEntry = null; // entrada da fila mostrada e registrada por esta tela
  let neighbors = null; // { cur, prev, next } publicados ao app
  let slotEntry = null; // entrada aberta (ou abrindo) nesta tela
  let slotView = null; // o "nx_view" desta tela (seq, tweetId, targetId, label, dir)
  let slotMissing = false; // o post não existe mais
  let preloadP = null; // pré-carga em andamento (ou já feita)
  let slotToken = 0;
  let activating = false;
  let detachReturnAt = 0; // a tela da fila acabou de voltar ao post (a página nova foi para a tela por cima)
  let activationP = null; // registro da tela que acabou de vir para a frente
  const GATE_MAX_MS = 20000; // espera máxima da tela de carregamento enquanto as telas da frente/de trás carregam
  // Diagnóstico: tela de carregamento por mais de 6 s com o post já na página manda à API (esqueleto, sem texto de post) de onde
  // ela veio, para achar carregamentos à toa. No máximo um por minuto.
  let loadingWhy = '';
  let loadingDiagAt = 0;
  function showLoadingFor(why, label, maxMs) {
    loadingWhy = why;
    ui.showLoading(label, maxMs);
    const at = Date.now();
    setTimeout(() => {
      if (cfg.bot || !ui.loadingShown() || loadingWhy !== why || Date.now() - loadingDiagAt < 60000) return;
      const v = gm.get('nx_view', null) || {};
      const present = v.tweetId ? Xdom.statusPresent(document, v.tweetId, curEntry && curEntry.author) : null;
      if (!present) return;
      loadingDiagAt = Date.now();
      const info = { why, ms: Date.now() - at, role: appRole, path: location.pathname, viewSeq: v.seq, cur: curEntry && curEntry.seq, present, missing: Xdom.pageMissing(document), videos: document.querySelectorAll('video').length, hidden: document.hidden };
      api.skeleton({ page: location.pathname.slice(0, 100), user_agent: navigator.userAgent.slice(0, 300), skeleton: JSON.stringify(info), note: ('carregamento com o post pronto; v' + NX_VERSION).slice(0, 500) }).catch(() => {});
    }, 6000);
  }

  const getPhase = () => {
    const p = gm.get('nx_phase', { name: 'idle' });
    const age = Date.now() - (p.at || 0);
    if (p.name === 'fetching' && age > FETCH_STALE_MS) return { name: 'idle' };
    if (p.name === 'error' && age > ERROR_STALE_MS) return { name: 'idle' };
    if (p.name === 'following' && age > FETCH_STALE_MS) return { name: 'idle' };
    if (p.name === 'profiles' && age > PROFILES_STALE_MS) return { name: 'idle' };
    return p;
  };
  const setPhase = (name, extra) => gm.set('nx_phase', Object.assign({ name, at: Date.now() }, extra || {}));

  // Página escondida (tela de trás já pronta, ou o app fora de foco): os laços do script não fazem nada. Ao voltar a aparecer, tudo
  // é reaplicado na hora. O robô (navegador sem tela) nunca dorme.
  const asleep = () => !cfg.bot && document.hidden;

  // ---------- barra do X escondida ----------
  function applyXBar() {
    if (asleep()) return;
    try { Xdom.setBottomBarsHidden(document, window, cfg.hideXBar); } catch (e) { /* melhor esforço */ }
  }
  setInterval(applyXBar, 1500);
  function applyLandscape() {
    if (cfg.bot || asleep()) return;
    try { Xdom.setLandscapeLayout(document, window, cfg.landscapeLayout); } catch (e) { /* melhor esforço */ }
  }
  setInterval(applyLandscape, 700);

  // "· 35 h" ao lado do nome, nas páginas de post (o horário próprio do X nessa linha é escondido).
  function applyAges() {
    if (cfg.bot || asleep() || !Core.parseStatusPath(location.pathname)) return;
    try { Xdom.setHeaderStatic(document, window); } catch (e) { /* melhor esforço */ }
    try { Xdom.setAges(document, window); } catch (e) { /* melhor esforço */ }
  }
  setInterval(applyAges, 1500);
  document.addEventListener('visibilitychange', () => {
    if (asleep()) return;
    applyXBar(); applyLandscape(); applyAges(); syncLabels();
  });

  // Velocidade do vídeo: botão dentro do player (rola junto com o vídeo) que só aparece com os controles do X visíveis;
  // o toque abre um menu de 0,1x a 3x. Só mexe no vídeo quando a escolhida não é 1x.
  // Sem o player conhecido (página diferente), usa um botão fixo que some enquanto a página rola.
  let scrollingUntil = 0;
  const speedTouched = new WeakSet(); // vídeos cuja velocidade o script já alterou
  window.addEventListener('scroll', () => { scrollingUntil = Date.now() + 300; }, true);
  function applySpeed() {
    if (cfg.bot || asleep()) return;
    let v = null;
    try { v = Xdom.visibleVideo(document, window); } catch (e) { /* melhor esforço */ }
    if (!v || (!v.component && Date.now() < scrollingUntil)) { ui.hideSpeed(); return; }
    const rate = cfg.videoSpeed || 1;
    Xdom.applyPlaybackRate(v.video, rate, speedTouched);
    ui.showSpeed({
      label: Core.formatSpeed(rate),
      options: Core.SPEEDS.map((s) => ({ value: s, label: Core.formatSpeed(s), selected: s === rate })),
      onPick: (s) => { cfg.videoSpeed = s; saveCfg(); applySpeed(); },
      container: v.component,
      visible: Xdom.controlsVisible(v.component, window),
      maxHeight: v.rect.bottom - v.rect.top - 60,   // o menu cabe dentro do vídeo (rola se for pequeno)
      top: v.rect.top + 10, right: window.innerWidth - v.rect.right + 10,
    });
  }
  setInterval(applySpeed, 300);
  // Legendas desligadas e loop: só quando um vídeo carrega/começa (sem laço). O X recria o vídeo e devolve a velocidade a 1x ao
  // (re)começar: reaplica na hora, sem esperar o intervalo.
  if (!cfg.bot) {
    for (const ev of ['play', 'loadedmetadata']) document.addEventListener(ev, (e) => {
      const v = e.target;
      if (!v || v.tagName !== 'VIDEO') return;
      try { if (cfg.captionsOff) Xdom.disableCaptions(document); } catch (err) { /* melhor esforço */ }
      try { if (cfg.loopVideos && !v.loop) v.loop = true; } catch (err) { /* melhor esforço */ }
      applySpeed();
    }, true);
  }

  // ---------- etiquetas dentro da página ----------
  let labelModel = null;
  let labelTimer = null;
  function syncLabels() {
    if (labelModel) Labels.sync(document, labelModel);
  }
  function setLabels(entry) {
    if (!entry) { labelModel = null; Labels.clear(document); return; }
    const parts = Core.buildLabelParts(entry);
    labelModel = {
      tweetId: entry.open_id || entry.tweet_id,
      lines: parts.top,
      seen: parts.seen,
      bannerText: Core.buildBannerText(entry),
      names: entry.all_reposter_names || entry.reposter_names || {},
    };
    syncLabels();
  }
  // O X redesenha posts o tempo todo; reinserimos as etiquetas quando sumirem (sync é idempotente).
  new MutationObserver(() => {
    if (labelTimer || !labelModel || asleep()) return;
    labelTimer = setTimeout(() => { labelTimer = null; syncLabels(); }, 200);
  }).observe(document.documentElement, { childList: true, subtree: true });

  // ---------- navegação ----------
  // Preferencial: navegação interna do X (sem recarregar). Se não renderizar em 7 s, abre a página normalmente.
  function go(url) {
    selfNavAt = Date.now();
    if (cfg.internalNav) {
      try {
        const u = new URL(url, location.href);
        if (u.origin === location.origin) {
          history.pushState({}, '', u.pathname + u.search + u.hash);
          window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
          verifyNavigation(u);
          return;
        }
      } catch (e) { /* cai no fallback */ }
    }
    location.assign(url);
  }

  async function verifyNavigation(u) {
    const st = Core.parseStatusPath(u.pathname);
    const ok = await waitFor(
      () => (st ? Xdom.hasStatus(document, st.id) : Xdom.hasArticles(document) || u.pathname !== '/home'),
      7000,
      300
    );
    if (!ok && location.pathname === u.pathname) location.assign(u.href);
  }

  // Espera a página "assentar": o número de posts desenhados fica igual por `stableMs`, ou passa `maxMs`.
  async function waitSettled(maxMs, stableMs) {
    const t0 = Date.now();
    let last = -1;
    let since = Date.now();
    while (Date.now() - t0 < maxMs) {
      const n = document.querySelectorAll('article').length;
      if (n !== last) { last = n; since = Date.now(); } else if (Date.now() - since >= stableMs) return;
      await sleep(100);
    }
  }

  // Rola ao topo repetidamente por alguns segundos (o X rola sozinho até o post aberto), parando se o dono interagir.
  // Fica escondido atrás da tela de carregamento, então a página não "pula" diante dos olhos. Devolve { stop }.
  function pinTop(ms) {
    let stop = false;
    const off = () => { stop = true; };
    ['wheel', 'touchstart', 'keydown', 'mousedown'].forEach((ev) => window.addEventListener(ev, off, { once: true, passive: true }));
    const t0 = Date.now();
    (function tick() {
      if (stop || Date.now() - t0 > (ms || 3000)) return;
      try { Xdom.setHeaderStatic(document, window); } catch (e) { /* melhor esforço */ } // a barra do topo deixa de ficar fixa
      if (window.scrollY > 0) window.scrollTo(0, 0);
      setTimeout(tick, 150);
    })();
    return { stop: () => { stop = true; } };
  }

  // O post da fila que está sendo aberto? (o `nx_view` guardado ao abrir bate com o endereço)
  function isEntryPath() {
    const s = Core.parseStatusPath(location.pathname);
    const v = gm.get('nx_view', null);
    return !!(s && v && (s.id === v.tweetId || s.id === v.targetId));
  }

  // ---------- barra ----------
  const CYCLE = {
    layout: { order: ['full', 'left', 'right'], label: { full: 'ambas (largura total)', left: 'esquerda', right: 'direita' } },
    buttons: { order: ['both', 'next', 'prev'], label: { both: 'ambos', next: 'só avançar', prev: 'só voltar' } },
  };
  function cycle(key) {
    const { order } = CYCLE[key];
    cfg[key] = order[(order.indexOf(cfg[key]) + 1) % order.length];
    saveCfg();
    drawBar();
  }

  // Histórico das execuções (manuais e do robô), da mais recente para a mais antiga, em tela cheia com rolagem.
  async function showRuns() {
    ui.showOverlay({ title: 'Execuções', detail: 'Carregando…', buttons: [{ label: 'Fechar', onClick: ui.hideOverlay }] });
    try {
      const r = await api.runs(100);
      const nextRow = Core.formatNext(r.next);
      ui.showOverlay({ title: 'Execuções', rows: (nextRow ? [nextRow] : []).concat(r.items.map(Core.formatRun)), buttons: [{ label: 'Fechar', onClick: ui.hideOverlay }] });
    } catch (e) {
      ui.showOverlay({ title: 'Execuções', detail: '⚠ ' + (e && e.message ? e.message : 'Não consegui carregar.'), error: true, buttons: [{ label: 'Fechar', onClick: ui.hideOverlay }] });
    }
  }

  function menuItems(st) {
    const items = [
      { label: 'Execuções…', onClick: showRuns },
      { label: st && st.robot && st.robot.paused ? '⚠ Robô parado: enviar sessão do X agora' : 'Enviar sessão do X para o robô', onClick: sendSession },
      { label: 'Enviar sessão sozinho se o robô parar: ' + (cfg.autoSendSession ? 'sim' : 'não'), onClick: () => { cfg.autoSendSession = !cfg.autoSendSession; saveCfg(); drawBar(); } },
      { label: 'Buscar novas agora', onClick: () => startFetch(false, { confirm: true }), dim: serverBusy(st) },
      { label: 'Buscar novas (varredura profunda do feed)', onClick: () => startFetch(true, { confirm: true }), dim: serverBusy(st) },
      { label: 'Verificar perfis de quem sigo (profunda)', onClick: () => startProfilesRun({ confirm: true }), dim: serverBusy(st) },
      { label: followingLabel(st), onClick: () => startFollowingRefresh() },
      { label: 'Mão: ' + CYCLE.layout.label[cfg.layout], onClick: () => cycle('layout') },
      { label: 'Botões: ' + CYCLE.buttons.label[cfg.buttons], onClick: () => cycle('buttons') },
      { label: 'Barra do X: ' + (cfg.hideXBar ? 'escondida' : 'visível'), onClick: () => { cfg.hideXBar = !cfg.hideXBar; saveCfg(); applyXBar(); drawBar(); } },
      { label: 'Ir para Explorar', onClick: () => goOut('https://x.com/explore') },
      { label: 'Trocar feed…', onClick: changeFeed },
      { label: 'Copiar esqueleto da última falha', onClick: copySkeleton },
      { label: 'Configurar API…', onClick: () => promptConfig() },
      { label: 'Retomar automaticamente: ' + (cfg.autoResume ? 'sim' : 'não'), onClick: () => { cfg.autoResume = !cfg.autoResume; saveCfg(); drawBar(); } },
      { label: 'Enviar diagnóstico do layout', onClick: () => {
          const arts = Xdom.articles ? Xdom.articles(document) : [];
          const sk = (arts.slice(0, 3).map((a) => Xdom.skeleton(a))).join('\n----\n') || Xdom.skeleton(document.querySelector('main') || document.body);
          const meta = 'inner=' + window.innerWidth + 'x' + window.innerHeight + ' land=' + document.documentElement.hasAttribute('data-nx-land') + ' cfg=' + cfg.landscapeLayout;
          api.skeleton({ page: location.pathname.slice(0, 100), user_agent: navigator.userAgent.slice(0, 300), skeleton: (Xdom.layoutDebug(document, window) + '\n====\n' + sk).slice(0, 60000), note: ('layout: ' + meta).slice(0, 500) })
            .then(() => ui.toast('Diagnóstico enviado'), () => ui.toast('Falha ao enviar o diagnóstico'));
        } },
      { label: 'Tela deitada em duas colunas: ' + (cfg.landscapeLayout ? 'sim' : 'não'), onClick: () => { cfg.landscapeLayout = !cfg.landscapeLayout; saveCfg(); applyLandscape(); drawBar(); } },
      { label: 'Legendas desligadas por padrão: ' + (cfg.captionsOff ? 'sim' : 'não'), onClick: () => { cfg.captionsOff = !cfg.captionsOff; saveCfg(); drawBar(); } },
      { label: 'Repetir vídeo (loop): ' + (cfg.loopVideos ? 'sim' : 'não'), onClick: () => { cfg.loopVideos = !cfg.loopVideos; saveCfg(); drawBar(); } },
      { label: 'Navegação interna: ' + (cfg.internalNav ? 'sim' : 'não'), onClick: () => { cfg.internalNav = !cfg.internalNav; saveCfg(); drawBar(); } },
      { label: 'notiXias versão ' + NX_VERSION, onClick: () => {} },
    ];
    return items;
  }

  const NAV_ITEMS = () => [
    { label: '🏠', title: 'Início', onClick: () => goOut('https://x.com/home') },
    { label: '🔔', title: 'Notificações', onClick: () => goOut('https://x.com/notifications') },
    { label: '✉️', title: 'Mensagens', onClick: () => goOut('https://x.com/messages') },
  ];

  // barState: { st, notice, message }  (message => fora da fila; sem botões de passar)
  let barState = null;
  function toggleMode() {
    gm.set('nx_mode', gm.get('nx_mode', 'read') === 'read' ? 'nav' : 'read');
    drawBar();
  }

  function barModel() {
    const { st, notice, message } = barState;
    const inEntry = !message && st && st.current;
    return {
      mode: gm.get('nx_mode', 'read'),
      layout: cfg.layout,
      buttons: cfg.buttons,
      position: inEntry ? st.position : null,
      total: inEntry ? st.total_visible : null,
      notice: message || notice || null,
      onPrev: inEntry ? onPrev : null,
      onNext: inEntry ? onNext : () => resumeReading({ confirm: true }),
      nextLabel: inEntry && st.unread_after === 0 ? '⟳' : '▶',
      onToggle: toggleMode,
      navItems: NAV_ITEMS(),
      menuItems: menuItems(st || {}),
      busy,
      searching: serverBusy(st) && (!inEntry || st.unread_after === 0),
    };
  }

  function drawBar() {
    if (barState) ui.renderBar(barModel());
  }

  function showBar(state) {
    barState = state;
    drawBar();
    const n = state.notice;
    if (n) {
      setTimeout(() => {
        if (barState && barState.notice === n) { barState.notice = null; drawBar(); }
      }, NOTICE_MS);
    }
  }

  // Lembrete discreto quando a lista de contas seguidas nunca foi lida ou está velha.
  function followingHint(st) {
    const f = st && st.following;
    if (!f || !f.last_full_at) return 'Contas seguidas ainda não lidas — menu ⋯';
    const days = Math.floor((Date.now() - new Date(f.last_full_at).getTime()) / 86400000);
    return days >= 30 ? 'Lista de contas seguidas com mais de 30 dias — menu ⋯' : null;
  }

  function renderEntryBar(st, notice) {
    showBar({ st, notice: notice || followingHint(st) });
    setLabels(st.current);
  }

  function renderSideBar(message, st) {
    setLabels(null);
    showBar({ st: st || null, message });
  }

  // ---------- leitura ----------
  // `dir`: 'fwd' (padrão) ou 'back' (veio do ◀). Guardada para, se o post não existir mais, seguir na mesma direção.
  async function openEntry(entry, dir) {
    if (appRole === 'active' && await appSwap(entry, dir === 'back' ? 'back' : 'fwd', null)) return;
    if (appRole === 'active') { neighbors = null; curEntry = null; }
    const label = Core.openingLabel(entry);
    if (!cfg.bot) showLoadingFor('open', label, appRole === 'active' ? GATE_MAX_MS : undefined); // cobre a página já na saída; some em fade quando o post estiver pronto
    await api.putState({ cursor_seq: entry.seq });
    gm.set('nx_view', { seq: entry.seq, tweetId: entry.open_id || entry.tweet_id, targetId: null, label, dir: dir === 'back' ? 'back' : 'fwd' });
    gm.set('nx_mode', 'read');
    go(entry.url);
  }

  async function resumeReading(opts) {
    if (appRole === 'detached') return void appCall('nx_nav', { dir: 'fwd' });
    const st = await api.state();
    const act = Core.resumeAction(st);
    if (act.kind === 'current') return openEntry(st.current); // volta ao último aberto, mesmo já lido (não pula para a primeira não lida)
    if (act.kind === 'next') {
      const q = await api.queue({ after: st.cursor_seq || 0, limit: 1 });
      if (q.items.length) return openEntry(q.items[0]);
    }
    return startFetch(false, opts);
  }

  async function guarded(fn) {
    if (busy) return;
    busy = true;
    drawBar();
    try { await fn(); } catch (e) { handleError(e); } finally { busy = false; drawBar(); }
  }

  // Depois de ▶/◀, os próximos toques ficam ignorados por um instante (dois toques seguidos sem querer pulavam dois posts).
  const NAV_COOLDOWN_MS = 500;
  let navAt = 0;
  const navCooling = () => {
    const now = Date.now();
    if (now - navAt < NAV_COOLDOWN_MS) return true;
    navAt = now;
    return false;
  };

  // No app, ▶ só passa quando pelo menos 2 dos posts seguintes já estão abertos nas telas de trás (ou todos, se houver menos),
  // para a leitura não cair em carregamento. Não trava para sempre: depois de GATE_MAX_MS no post, passa de qualquer jeito.
  async function nextBlocked() {
    if (appRole !== 'active' || !curEntry || !neighbors || neighbors.cur !== curEntry.seq || !neighbors.next.length) return false;
    if (Date.now() - shownAt > GATE_MAX_MS) return false;
    const seqs = neighbors.next.slice(0, 5).map((e) => e.seq);
    const readyN = await appCall('nx_ready_count', { seqs });
    if (typeof readyN !== 'number') return false;
    return readyN < Math.min(2, seqs.length);
  }

  const onNext = () => navCooling() ? undefined : guarded(async () => {
    if (activationP) await activationP;
    if (appRole === 'detached') return void appCall('nx_nav', { dir: 'fwd' });
    if (await nextBlocked()) { ui.toast('Carregando os próximos posts…', { ms: 1500 }); return; }
    if (appRole === 'active' && curEntry && neighbors && neighbors.cur === curEntry.seq && neighbors.next.length &&
      await appSwap(neighbors.next[0], 'fwd', curEntry.seq)) return;
    const st = await api.state();
    const cur = st.current;
    if (!cur) return resumeReading({ confirm: true });
    await api.views({ seqs: [cur.seq] });
    const q = await api.queue({ after: cur.seq, limit: 1 });
    if (q.items.length) return openEntry(q.items[0]);
    return startFetch(false, { confirm: true });
  });

  const onPrev = () => navCooling() ? undefined : guarded(async () => {
    if (activationP) await activationP;
    if (appRole === 'detached') return void appCall('nx_nav', { dir: 'back' });
    if (appRole === 'active' && curEntry && neighbors && neighbors.cur === curEntry.seq && neighbors.prev.length &&
      await appSwap(neighbors.prev[0], 'back', null)) return;
    const st = await api.state();
    if (!st.current) return;
    const q = await api.queue({ before: st.current.seq, limit: 1 });
    if (q.items.length) return openEntry(q.items[0], 'back');
    showBar({ st, notice: 'Início da fila' });
  });

  // O post desta entrada não existe mais: marca como visto e abre o próximo, sem deixar a tela de carregamento esperando.
  // Se o que sumiu foi só o fim de uma thread (destino do salto), volta à entrada original, sem tentar o salto de novo.
  async function skipUnavailable(status, cur, view) {
    if (view.targetId && status.id === view.targetId) {
      gm.set('nx_view', Object.assign({}, view, { targetId: null, noJump: true }));
      go(cur.url);
      return 'jump';
    }
    const plan = Core.unavailablePlan(view);
    if (plan.direction === 'back') {
      // Voltando: vai para a entrada ANTERIOR (e continua voltando se também não existir). Sem mexer no histórico de leitura.
      gm.set('nx_notice', 'Post indisponível (apagado?): pulado');
      const q = await api.queue({ before: cur.seq, limit: 1 });
      if (q.items.length) { await openEntry(q.items[0], 'back'); return 'jump'; }
      gm.set('nx_notice', null);
      ui.hideLoading();
      showBar({ st: await api.state(), notice: 'Início da fila: este post não existe mais' });
      return 'done';
    }
    // Avançando: marca como visto e abre a seguinte.
    await api.views({ seqs: [cur.seq] });
    gm.set('nx_notice', 'Post indisponível (apagado?): pulado');
    const q = await api.queue({ after: cur.seq, limit: 1 });
    if (q.items.length) { await openEntry(q.items[0]); return 'jump'; }
    ui.hideLoading();
    await startFetch();
    return 'jump';
  }

  async function onStatusPage(token, status, st) {
    const cur = st.current;
    const view = gm.get('nx_view', null);
    const openId = cur && (cur.open_id || cur.tweet_id);
    const inQueue = cur && view && view.seq === cur.seq && (status.id === cur.tweet_id || status.id === openId || status.id === view.targetId);
    if (!inQueue) { renderSideBar('Fora da fila', st); return 'out'; }

    const notice = gm.get('nx_notice', null);
    if (notice) gm.set('nx_notice', null);
    renderEntryBar(st, notice);
    const pin = pinTop(3000); // só enquanto a tela de carregamento (no máximo 3 s) cobre a página
    const stale = () => { pin.stop(); return 'stale'; }; // outra navegação assumiu: para de rolar

    // Espera o post aparecer OU o X avisar que ele não existe mais (apagado, conta suspensa...): nesse caso não adianta esperar.
    const found = await findPost(status.id, (status.id === view.targetId ? null : cur.author), 10000);
    if (token !== routeToken) return stale();
    if (found.state !== 'present') {
      pin.stop();
      if (found.state === 'missing') return skipUnavailable(status, cur, view);
      ui.hideLoading();
      return 'done';
    }
    const sid = found.id; // post editado: o X pode mostrá-lo com o id da versão mais nova
    syncLabels();
    // Em vez de uma pausa fixa, espera a conversa parar de mudar (o X desenha os posts de cima aos poucos).
    await waitSettled(2500, 450);
    if (token !== routeToken) return stale();

    if (!(await expandMores(() => token === routeToken))) return stale();

    // Thread: pedaços do mesmo autor encadeados abaixo do post focal -> salta para o último.
    if (!view.targetId && !view.noJump) {
      const target = threadTarget(sid, cur);
      if (target) {
        view.targetId = target.id;
        gm.set('nx_view', view);
        pin.stop();
        go('https://x.com/' + target.author + '/status/' + target.id);
        return 'jump'; // a tela de carregamento continua até a página de destino ficar pronta
      }
    }

    // Tudo o que mexe no que se vê terminou: fixa no topo e revela o post pronto (a conferência da conversa, abaixo,
    // só fala com a API e não muda a tela).
    pin.stop();
    // Só o post da frente precisa estar pronto: as telas de trás abrem depois, sem segurar a leitura.
    ui.hideLoading({ scrollTop: true }); // destrava a rolagem, vai ao topo (ainda coberto) e começa o fade
    pinTop(600); // o X pode tentar rolar até o post logo depois de destravar: segura o topo por um instante

    if (!(await coverPage(cur, sid, notice, () => token === routeToken))) return 'stale';
    await entryShown(cur, view);
    return 'done';
  }

  // Abre todo "Mostrar mais" do texto dos posts da página (originais acima, o aberto e as respostas). O X desenha
  // os posts aos poucos, então olha de novo algumas vezes. Cada botão é clicado uma vez só; se um clique levar a
  // outra página, volta e para. Devolve false se outra navegação assumiu (`alive()` falso).
  async function expandMores(alive) {
    const clickedMore = new WeakSet();
    for (let round = 0, idle = 0, clicks = 0; round < 12 && idle < 2 && clicks < 40; round++) {
      const btn = Xdom.findTextMoreButtons(document).find((b) => !clickedMore.has(b));
      if (!btn) { idle++; await sleep(250); if (!alive()) return false; continue; }
      idle = 0;
      clickedMore.add(btn);
      clicks++;
      const href = location.href;
      selfNavAt = Date.now();
      btn.click();
      await sleep(300);
      if (!alive()) return false;
      if (location.href !== href) { selfNavAt = Date.now(); history.back(); await sleep(800); break; }
    }
    return true;
  }

  // Último pedaço da thread do mesmo autor abaixo do post focal ({ id, author }), ou null.
  function threadTarget(statusId, cur) {
    const pageItems = Xdom.pageItems(document);
    const focal = pageItems.find((i) => i.id === statusId);
    const pick = Core.pickThreadTarget(pageItems, statusId, focal ? focal.author : cur.author);
    return pick && pick.target.id !== statusId ? pick.target : null;
  }

  // Cobertura: só o que está de fato desenhado na conversa da página.
  //  - pedaços do mesmo autor (thread) e
  //  - TODOS os posts acima do post aberto (resposta -> original), de qualquer autor: um único registro.
  // Devolve false se outra navegação assumiu.
  async function coverPage(cur, statusId, notice, alive) {
    const openId = cur.open_id || cur.tweet_id;
    const items = Xdom.pageItems(document);
    const split = Core.splitConversation(items, statusId);
    const own = new Set([cur.tweet_id, openId]);
    const ancestorIds = split.before.map((i) => i.id).filter((id) => !own.has(id));
    const sameAuthorIds = items.map((i) => i.id).filter((id) => !own.has(id));
    if (ancestorIds.length || sameAuthorIds.length) {
      const res = await api.cover({ covered_by: cur.seq, tweet_ids: sameAuthorIds, ancestor_ids: ancestorIds });
      if (!alive()) return false;
      // Confirma a cobertura provisória do que esta página mostra; o que não aparece volta à fila.
      const st2 = await api.settle({ covered_by: cur.seq, present_ids: items.map((i) => i.id) });
      if (!alive()) return false;
      if (res.covered > 0 || st2.confirmed > 0 || st2.released > 0) renderEntryBar(await api.state(), notice);
    } else {
      await api.settle({ covered_by: cur.seq, present_ids: [] });
    }
    return true;
  }

  // O post da fila está pronto nesta tela. No app, avisa quais são o anterior e o próximo (o app os abre nas telas de trás);
  // vem depois da cobertura, porque ela pode tirar da fila posts que viriam a seguir.
  let shownAt = 0;
  function entryShown(cur, view) {
    shownAt = Date.now();
    curEntry = cur;
    slotEntry = cur;
    slotView = view;
    slotMissing = false;
    preloadP = Promise.resolve();
    if (appRole === 'active') appCall('nx_ready', { seq: cur.seq });
    return publishNeighbors(cur);
  }

  async function publishNeighbors(cur) {
    if (appRole !== 'active' || !cur) return;
    try {
      // Os 5 seguintes e o anterior (o app abre todos em telas de trás).
      const [n, p] = await Promise.all([api.queue({ after: cur.seq, limit: 5 }), api.queue({ before: cur.seq, limit: 1 })]);
      if (appRole !== 'active' || !curEntry || curEntry.seq !== cur.seq) return;
      neighbors = { cur: cur.seq, next: n.items, prev: p.items };
      await appCall('nx_neighbors', { cur, next: n.items, prev: p.items });
    } catch (e) { /* sem vizinhos: passar de post segue pelo caminho normal */ }
  }

  // Uma tela de trás achou um post apagado (já tirado da fila): o app pede os vizinhos de novo, e a tela livre recebe outro post.
  window.nxRefreshNeighbors = () => { if (appRole === 'active' && curEntry) publishNeighbors(curEntry); };

  // Pede ao app para trazer para a frente a tela que já tem `entry` aberta. false: nenhuma tem (segue o caminho normal).
  async function appSwap(entry, dir, fromSeq) {
    const notice = gm.get('nx_notice', null);
    const r = await appCall('nx_swap', { entry, dir, fromSeq, st: barState && barState.st, notice });
    if (r !== 1 && r !== 2) return false; // 0: sem tela pronta; 1: troca direta; 2: troca com tela de carregamento
    if (notice) gm.set('nx_notice', null);
    return true;
  }

  // Espera (até GATE_MAX_MS) o post da frente e os 3 seguintes na direção `dir` terminarem de carregar (o app sabe quais já foram).
  async function waitWindow(dir, alive) {
    const t0 = Date.now();
    while (alive() && Date.now() - t0 < GATE_MAX_MS - 1500) {
      const left = await appCall('nx_window', { dir });
      if (typeof left !== 'number' || left <= 0) return;
      await sleep(250);
    }
  }

  // ---- tela de trás: abre o post sem falar com a API nem mexer na posição, com os vídeos parados ----
  const heldVideos = new Set();
  // Tela de trás: vídeo nenhum toca (nem o automático do X). Sem laço: pausa os que já tocam e cada um que começar a tocar.
  let holdOn = false;
  const holdOne = (v) => { if (!v.paused) { try { v.pause(); heldVideos.add(v); } catch (e) { /* segue */ } } };
  document.addEventListener('play', (e) => { if (holdOn && e.target && e.target.tagName === 'VIDEO') holdOne(e.target); }, true);
  function holdVideos(on) {
    if (on) {
      if (holdOn) return;
      holdOn = true;
      document.querySelectorAll('video').forEach(holdOne);
      return;
    }
    holdOn = false;
    // Volta a tocar (como o X faria) os vídeos que paramos e que estão na tela.
    heldVideos.forEach((v) => {
      try {
        const r = v.getBoundingClientRect();
        if (v.isConnected && r.bottom > 0 && r.top < window.innerHeight) v.play().catch(() => {});
      } catch (e) { /* segue */ }
    });
    heldVideos.clear();
  }

  const statusIdOf = (url) => {
    try { const s = Core.parseStatusPath(new URL(url, location.href).pathname); return s && s.id; } catch (e) { return null; }
  };

  // Mesmo preparo de quando o post é aberto na frente (esperar, "Mostrar mais", salto para o fim da thread), sem API.
  function startPreload(entry, dir) {
    const tok = ++slotToken;
    const alive = () => tok === slotToken;
    const id = statusIdOf(entry.url) || entry.open_id || entry.tweet_id;
    slotEntry = entry;
    slotMissing = false;
    slotView = { seq: entry.seq, tweetId: id, targetId: null, label: Core.openingLabel(entry), dir: dir === 'back' ? 'back' : 'fwd' };
    const view = slotView;
    // 'present' | 'missing' | 'unknown'. Sem resposta no prazo ('unknown') NÃO é apagado: a tela da frente confere de novo.
    const open = async (url, wantId, author) => {
      const s = Core.parseStatusPath(location.pathname);
      if (!s || s.id !== wantId) go(url);
      // Atrás não há pressa: com várias telas abrindo juntas (e vídeos), o post pode demorar; continua conferindo até 60 s.
      const t0 = Date.now();
      let f = await findPost(wantId, author, 15000);
      while (f.state === 'unknown' && alive() && appRole === 'standby' && Date.now() - t0 < 60000) f = await findPost(wantId, author, 5000);
      if (f.state === 'present') view.foundId = f.id;
      return f.state;
    };
    preloadP = (async () => {
      const first = await open(entry.url, id, entry.author);
      if (!alive()) return;
      if (first === 'missing') { slotMissing = true; return; }
      if (first === 'unknown') { view.unknown = true; return; }
      await waitSettled(2500, 450);
      if (!alive() || !(await expandMores(alive))) return;
      const target = threadTarget(view.foundId || id, entry);
      if (target) {
        view.targetId = target.id;
        if (await open('https://x.com/' + target.author + '/status/' + target.id, target.id, null) === 'present') {
          if (!alive()) return;
          await waitSettled(2500, 450);
          if (!alive() || !(await expandMores(alive))) return;
        } else {
          if (!alive()) return; // o fim da thread sumiu: fica no post da fila
          view.targetId = null;
          view.noJump = true;
          const back = await open(entry.url, id, entry.author);
          if (!alive()) return;
          if (back === 'missing') { slotMissing = true; return; }
          if (back === 'unknown') { view.unknown = true; return; }
        }
      }
      if (alive()) pinTop(800);
    })().catch(() => {}).then(async () => {
      if (!alive() || !appRole) return;
      // Apagado de verdade, achado ainda atrás: sai da fila e a tela fica livre para outro post (o app pede os vizinhos de novo).
      if (slotMissing && appRole === 'standby') {
        try { await api.patchEntry(entry.seq, { removed: true }); } catch (e) { /* fica para a tela da frente pular */ }
        if (alive() && appRole === 'standby') return void appCall('nx_gone', { seq: entry.seq });
      }
      appCall('nx_ready', { seq: entry.seq });
    });
    return preloadP;
  }

  // ---- a tela veio para a frente: agora sim registra a leitura ----
  async function activate(a) {
    const entry = a.entry;
    const fwd = a.dir !== 'back';
    appRole = 'active';
    activating = true;
    routeToken++;
    holdVideos(false);
    window.scrollTo(0, 0); // o X pode ter rolado a tela de trás até o post: sempre abre no topo
    pinTop(2000);
    if (!slotEntry || slotEntry.seq !== entry.seq || !preloadP) startPreload(entry, a.dir);
    // A barra aparece já (posição estimada a partir da tela anterior); a de verdade vem da API logo depois.
    if (a.st && a.st.current) {
      const pos = typeof a.st.position === 'number' ? a.st.position + (fwd ? 1 : -1) : a.st.position;
      const after = typeof a.st.unread_after === 'number' ? Math.max(0, a.st.unread_after + (fwd ? -1 : 1)) : a.st.unread_after;
      renderEntryBar(Object.assign({}, a.st, { current: entry, position: pos, unread_after: after }), a.notice);
    }
    // O app manda `gate` quando esta tela ainda não terminou de abrir o post: só então aparece a tela de carregamento, até ela ficar
    // pronta. Sem `gate`, a troca é direta.
    const gate = !!a.gate;
    if (gate) showLoadingFor('gate', slotView && slotView.label, GATE_MAX_MS);
    else ui.hideLoading({ scrollTop: true });
    const tok0 = routeToken;
    try {
      await preloadP;
      if (appRole !== 'active') return;
      lastHref = location.href;
      prevPath = location.pathname;
      activating = false;
      const view = slotView;
      view.dir = fwd ? 'fwd' : 'back'; // o anterior de agora pode ter sido aberto como "próximo"
      gm.set('nx_view', view);
      gm.set('nx_mode', 'read');
      if (fwd && a.fromSeq) await api.views({ seqs: [a.fromSeq] });
      if (slotMissing) {
        await api.putState({ cursor_seq: entry.seq });
        const r = await skipUnavailable({ id: view.tweetId }, entry, view);
        if (r !== 'jump') ui.hideLoading();
        return;
      }
      if (view.unknown) {
        // A tela de trás não confirmou o post a tempo. Se ele já está na página, segue normal (sem tela de carregamento);
        // senão abre do jeito normal (confere de novo, com a tela de carregamento).
        view.unknown = false;
        const now = Xdom.statusPresent(document, view.tweetId, entry.author);
        if (now) {
          view.foundId = now;
          await expandMores(() => appRole === 'active');
        } else {
          gm.set('nx_view', view);
          await api.putState({ cursor_seq: entry.seq });
          showLoadingFor('unknown', view.label, GATE_MAX_MS);
          prevPath = '';
          onRoute();
          return;
        }
      }
      await api.putState({ cursor_seq: entry.seq });
      const st = await api.state();
      if (appRole !== 'active') return;
      renderEntryBar(st, a.notice);
      const cur = st.current || entry;
      const statusId = view.foundId || (Core.parseStatusPath(location.pathname) || {}).id || view.tweetId;
      const tok = routeToken;
      if (!(await coverPage(cur, statusId, a.notice, () => tok === routeToken && appRole === 'active'))) return;
      await entryShown(cur, view);
      if (gate && tok0 === routeToken) {
        // Fora do registro da ativação: dá para apertar ▶/◀ de novo enquanto espera (a próxima troca assume e a espera termina).
        waitWindow(a.dir === 'back' ? 'back' : 'fwd', () => tok0 === routeToken && appRole === 'active').then(() => {
          if (tok0 === routeToken && appRole === 'active') { ui.hideLoading({ scrollTop: true }); pinTop(600); }
        });
      }
    } catch (e) {
      handleError(e);
    } finally {
      activating = false;
    }
  }

  // Ordens do app: papel e entrada desta tela (pode chegar repetida).
  window.nxSlot = (a) => {
    try { if (typeof a === 'string') a = JSON.parse(a); } catch (e) { return; }
    if (!a || !a.role) return;
    if (a.role === 'standby') {
      const was = appRole;
      appRole = 'standby';
      routeToken++;
      holdVideos(true);
      if (was === 'active') { neighbors = null; ui.hideLoading(); }
      if (a.entry && (!slotEntry || slotEntry.seq !== a.entry.seq)) startPreload(a.entry, a.dir);
      return;
    }
    if (a.role === 'active' && a.entry) {
      const p = activate(a);
      activationP = p;
      p.finally(() => { if (activationP === p) activationP = null; });
      return;
    }
    appRole = a.role;
  };
  // Tela de trás: o X rola sozinho até o post (também quando a página termina de carregar mídia); mantém no topo.
  window.addEventListener('scroll', () => { if (appRole === 'standby' && window.scrollY > 0) window.scrollTo(0, 0); }, { passive: true });
  // Voltar do Android na tela da fila: é navegação nossa (não abre a tela por cima).
  window.nxBack = () => { selfNavAt = Date.now(); history.back(); };

  // Rotas que ficam na tela da fila: foto/vídeo do próprio post, escrever resposta, telas /i/ (Grok etc.).
  const keepInView = (p) => /\/status\/\d+\/(?:photo|video|mediaViewer)\b/i.test(p || '') || /^\/(?:compose|i|intent)\//i.test(p || '');
  const goOut = (url) => (appRole === 'active' ? appCall('nx_detach', { url: new URL(url, location.href).href }) : go(url));

  // ---------- busca no SERVIDOR (o celular/navegador nunca rola o feed para buscar) ----------
  const POLL_MS = 3000;
  const PICKUP_MAX_MS = 150 * 1000;        // o robô olha pedidos a cada ~3 s; passou disto sem começar, algo está errado
  const RUN_MAX_MS = 130 * 60 * 1000;      // maior prazo de uma execução do robô (perfis: 120 min)
  const MODE_LABEL = { normal: 'busca', deep: 'busca profunda do feed', profiles: 'verificação de perfis' };
  let watching = false;
  // Estado da busca no servidor (GET /robot/running e /robot/request), atualizado a cada 15 s com a UI visível e antes de cada pedido.
  let srv = { running: false, pending: false, kind: null, started_at: null };
  const serverBusy = (st) => watching || srv.running || srv.pending || !!(st && st.robot && st.robot.running);
  const KIND_LABEL = { normal: 'normal', deep: 'profunda', profiles: 'de perfis', following: 'de contas seguidas' };

  // `ok: false` quando /robot/running falhou: nesse caso não bloqueia o dono.
  async function fetchServerSearchState() {
    let r;
    try { r = await api.robotRunning(); } catch (e) { return { ok: false, running: false, pending: false, kind: null, started_at: null }; }
    let pending = false;
    if (!r.running) { try { pending = !!(await api.robotRequest()).pending; } catch (e) { /* sem o pedido pendente, segue */ } }
    return { ok: true, running: !!r.running, pending, kind: r.kind || null, started_at: r.started_at || null };
  }

  async function refreshServerState() {
    if (cfg.bot) return;
    const s = await fetchServerSearchState();
    const changed = s.running !== srv.running || s.pending !== srv.pending;
    srv = s.ok ? s : { running: false, pending: false, kind: null, started_at: null };
    if (changed) drawBar();
  }
  let srvTimer = null;
  function startServerStatePoll() {
    if (srvTimer || cfg.bot) return;
    refreshServerState();
    srvTimer = setInterval(() => { if (document.visibilityState !== 'hidden' && barState) refreshServerState(); }, 15000);
  }

  function elapsedText(iso) {
    const t = iso ? Date.parse(iso) : NaN;
    if (!isFinite(t)) return '';
    const m = Math.max(0, Math.floor((Date.now() - t) / 60000));
    if (m < 1) return ' (começou agora há pouco)';
    return ' (começou há ' + (m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + String(m % 60).padStart(2, '0') + ' min') + ')';
  }

  // Clique do dono em "buscar": avisa se já há busca (em andamento ou pedida); senão pede confirmação antes de pedir ao servidor.
  async function confirmServerSearch(mode) {
    const s = await fetchServerSearchState();
    srv = s.ok ? s : { running: false, pending: false, kind: null, started_at: null };
    drawBar();
    if (s.running) {
      ui.toast('Já há uma busca em andamento' + (s.kind && KIND_LABEL[s.kind] ? ' (' + KIND_LABEL[s.kind] + ')' : '') + elapsedText(s.started_at) + '.', { tone: 'warn', ms: 6000 });
      return;
    }
    if (s.pending) { ui.toast('Já há uma busca pedida; o servidor vai começar em instantes.', { tone: 'warn', ms: 6000 }); return; }
    ui.showOverlay({
      dialog: true, title: 'Pedir uma nova atualização ao servidor?',
      onEscape: ui.hideOverlay,
      buttons: [{ label: 'Confirmar', onClick: () => requestServerSearch(mode) }, { label: 'Cancelar', onClick: ui.hideOverlay }],
    });
  }

  function searchResultText(r) {
    if (!r || !r.result) return { text: 'Busca concluída', tone: 'ok' };
    if (r.result.ok === false) return { text: 'A busca falhou' + (r.result.error ? ': ' + r.result.error : ''), tone: 'err' };
    const n = (r.result.created || 0);
    return { text: n > 0 ? n + (n === 1 ? ' post novo' : ' posts novos') : 'Nada novo: você está em dia', tone: 'ok' };
  }

  async function refreshBarCounts() {
    try {
      const st = await api.state();
      if (barState && !barState.message) { barState.st = st; drawBar(); } else if (barState) drawBar();
    } catch (e) { /* a contagem se atualiza na próxima leitura */ }
  }

  // Acompanha a busca do servidor até acabar e então atualiza a contagem. `since`: início da execução anterior (para saber
  // que a de agora é outra).
  async function watchServerSearch(since, label, t0start) {
    if (watching) return;
    watching = true;
    const t0 = t0start || Date.now();
    gm.set('nx_search', { since: since || null, label, t0 }); // sobrevive à navegação (abrir um post recarrega a página)
    drawBar();
    ui.toast('Aguardando o servidor… (' + label + ')', { sticky: true, spinner: true });
    let started = !!t0start;
    try {
      for (;;) {
        await new Promise((r) => setTimeout(r, POLL_MS));
        let r;
        try { r = await api.robotRunning(); } catch (e) { if (Date.now() - t0 > RUN_MAX_MS) throw e; continue; }
        const mine = r.started_at && r.started_at !== since;
        if (r.running) started = true;
        else if (started || (mine && r.finished_at)) {
          const out = searchResultText(r);
          ui.toast(out.text, { tone: out.tone, ms: 6000 });
          await refreshBarCounts();
          return;
        }
        if (!started && Date.now() - t0 > PICKUP_MAX_MS) {
          ui.toast('O servidor não começou a busca. Tente de novo mais tarde.', { tone: 'err', ms: 7000 });
          return;
        }
        if (Date.now() - t0 > RUN_MAX_MS) {
          ui.toast('A busca está demorando demais no servidor.', { tone: 'warn', ms: 7000 });
          return;
        }
      }
    } catch (e) {
      ui.toast('Não consegui falar com o servidor: ' + (e && e.message ? e.message : 'erro'), { tone: 'err', ms: 7000 });
    } finally {
      watching = false;
      gm.set('nx_search', null);
      drawBar();
    }
  }

  // Voltou de uma navegação no meio da espera: retoma o acompanhamento.
  function resumeServerSearch() {
    const s = gm.get('nx_search', null);
    if (!s || watching || cfg.bot) return;
    if (Date.now() - s.t0 > RUN_MAX_MS) { gm.set('nx_search', null); return; }
    watchServerSearch(s.since, s.label, s.t0);
  }

  async function requestServerSearch(mode) {
    ui.hideOverlay();
    if (watching) { ui.toast('Aguardando uma busca concluir…', { tone: 'warn', ms: 3500, spinner: true }); return; }
    try {
      const before = await api.robotRunning();
      if (before.running) {
        ui.toast('Já há uma busca em andamento. Aguardando uma busca concluir…', { tone: 'warn', spinner: true, sticky: true });
        watchServerSearch(before.started_at, 'em andamento');
        return;
      }
      const r = await api.runNow({ mode });
      if (!r.accepted) {
        ui.toast('Já há uma busca em andamento. Aguardando uma busca concluir…', { tone: 'warn', spinner: true, sticky: true });
        watchServerSearch(before.started_at, 'em andamento');
        return;
      }
      watchServerSearch(before.started_at, MODE_LABEL[mode] || 'busca');
    } catch (e) {
      handleError(e);
    }
  }

  // ---------- busca de novas ----------
  async function startFetch(deep, opts) {
    if (!cfg.bot) return opts && opts.confirm ? confirmServerSearch(deep ? 'deep' : 'normal') : requestServerSearch(deep ? 'deep' : 'normal');
    // Sem a lista de contas seguidas (nunca lida), lê primeiro; se falhou há pouco, segue sem ela.
    try {
      const f = await api.following();
      const failedRecently = Date.now() - gm.get('nx_follow_fail_at', 0) < 24 * 3600 * 1000;
      if (!f.last_full_at && !failedRecently && !cfg.bot) return startFollowingRefresh({ then: 'fetch', deep: !!deep });
    } catch (e) { /* sem a lista, a busca ainda funciona (usa o aprendido do feed) */ }
    // Fronteira de tempo calculada pela API (ver docs/04-api.md). `startedAt` = início real da busca: a fronteira da
    // próxima busca normal parte dele.
    const startedAt = new Date().toISOString();
    let boundary = Date.now() - 24 * 3600 * 1000;
    let frontier = new Date(boundary).toISOString();
    let frontierSource = 'fallback_24h';
    try {
      const f = await api.feedFrontier(deep ? 'deep' : 'normal');
      const t = new Date(f.frontier).getTime();
      if (Number.isFinite(t)) { boundary = t; frontier = f.frontier; frontierSource = f.source; }
    } catch (e) { /* sem a rota: usa agora - 24 h */ }
    console.log('[notixias] busca ' + (deep ? 'profunda' : 'normal') + ': fronteira=' + frontier + ' source=' + frontierSource);
    setPhase('fetching', { deep: !!deep, boundary, frontier, frontierSource, startedAt });
    if (Core.isFeedPath(feed.url, location.pathname)) onRoute();
    else go(feed.url);
  }

  // Garante que o feed está na aba "Seguindo" (por posição; se falhar, pelo texto). Devolve false se não conseguiu.
  // No robô o diagnóstico vai para o console (o robô o captura); no uso manual fica quieto.
  async function ensureFeedTab() {
    console.log('[notixias] ensureFeedTab: tab_index=' + feed.tab_index + ' path=' + location.pathname + ' bot=' + cfg.bot);
    if (feed.tab_index == null || location.pathname.replace(/\/+$/, '') !== '/home') return true;
    const dbg = (msg, extra) => {
      if (!cfg.bot) return;
      const info = Xdom.tabsInfo(document);
      console.log('[notixias] aba: ' + msg + ' | abas=' + info.tabs.length + ' ' +
        JSON.stringify(info.tabs.map((t) => (t.selected ? '*' : '') + t.text)) + (extra ? ' ' + extra : ''));
    };
    const tl = await waitFor(() => document.querySelector('[role="tablist"]'), 10000);
    if (!tl) { dbg('sem lista de abas'); return !cfg.bot; } // uso manual: segue com o feed que está na tela
    const isOn = () => { const t = Xdom.tabsInfo(document).tabs[feed.tab_index]; return !!(t && t.selected); };
    dbg('antes do clique');
    if (isOn()) return true;
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = Xdom.selectTab(document, feed.tab_index);
      dbg('clique por posição ' + feed.tab_index + ' (tentativa ' + (attempt + 1) + ')', 'clicou=' + r.clicked);
      if (await waitFor(isOn, 5000)) { dbg('aba selecionada'); await sleep(2000); return true; }
      await sleep(1000);
    }
    const r = Xdom.selectTabByText(document, /following|seguindo/i);
    dbg('clique por texto', 'achou=' + r.found + ' clicou=' + r.clicked);
    if (r.found) {
      const onText = () => { const t = Xdom.tabsInfo(document).tabs[r.index]; return !!(t && t.selected); };
      if (await waitFor(onText, 5000)) { dbg('aba selecionada pelo texto'); await sleep(2000); return true; }
    }
    dbg('falhou');
    return false;
  }

  async function failFetch(message, art, reason) {
    const ph0 = getPhase();
    const wasMode = ph0.mode || (ph0.deep ? 'deep' : 'normal');
    botDone(Object.assign({ ok: false, error: message }, reason ? { reason } : {}));
    setPhase('error');
    try { await api.runFailed(Object.assign(runMeta(wasMode), { error: message.slice(0, 300) })); } catch (e) { /* o histórico é só informativo */ }
    const sk = Xdom.skeleton(art || document.querySelector('main') || document.body);
    gm.set('nx_skeleton', sk);
    try {
      await api.skeleton({ page: location.pathname.slice(0, 100), user_agent: navigator.userAgent.slice(0, 300), skeleton: sk, note: message.slice(0, 500) });
    } catch (e) { /* o esqueleto local já foi guardado */ }
    ui.showOverlay({
      title: '⚠ A captura falhou',
      detail: message + ' O X provavelmente mudou a página. Copie o esqueleto (sem texto) e envie para ajustar o capturador.',
      error: true,
      buttons: [
        { label: 'Copiar esqueleto', onClick: copySkeleton },
        { label: 'Voltar', onClick: () => { setPhase('idle'); ui.hideOverlay(); onRoute(); } },
      ],
    });
  }

  async function runFetch(token) {
    cancelled = false;
    ui.hideBar();
    const progress = (n, steps) => { beat(); ui.showOverlay({
      title: 'Buscando novas…',
      detail: n + ' posts lidos · passo ' + steps,
      buttons: [{ label: 'Cancelar', onClick: () => { cancelled = true; } }],
    }); };
    progress(0, 0);

    if (!(await ensureFeedTab())) return failFetch('Não encontrou a aba Seguindo.');
    const first = await waitFor(() => Xdom.hasArticles(document) && document.querySelector('article'), 15000);
    if (token !== routeToken) return;
    if (!first) return failFetch('Nenhum post carregou no feed.');
    if (!Xdom.readItems(document).length) return failFetch('Há posts na tela, mas nenhum link de post foi reconhecido.', first);

    const ph = getPhase();
    const deep = !!ph.deep;
    if (feed.tab_index != null && location.pathname.replace(/\/+$/, '') === '/home') {
      // A busca (normal ou profunda) só vale na aba Seguindo: em "Para você" o horário dos posts não ordena o feed.
      const tab = Xdom.selectedTabText(document);
      if (tab !== null && !/seguindo|following/i.test(tab)) {
        console.log('[notixias] wrong_tab: aba selecionada="' + tab + '" (esperada: Seguindo); busca ' + (deep ? 'profunda' : 'normal') + ' abortada');
        return failFetch('Aba errada (wrong_tab): "' + tab + '" está selecionada, e a busca exige Seguindo.', first, 'wrong_tab');
      }
    }
    const modeName = deep ? 'deep' : 'normal';
    console.log('[notixias] busca ' + (deep ? 'profunda' : 'normal') + ': iniciando; fronteira=' + (ph.frontier || new Date(ph.boundary).toISOString()) + ' source=' + (ph.frontierSource || '?'));
    // Anúncios que o rótulo não pega entram como posts de contas não seguidas: descarta posts originais de autor fora da lista.
    let followed = null;
    try {
      const f = await api.following(true);
      const hs = (f.accounts || []).map((a) => String(a.handle || '').toLowerCase()).filter(Boolean);
      if (hs.length) followed = new Set(hs);
    } catch (e) { /* cai no aviso abaixo */ }
    if (!followed) console.log('[notixias] lista de seguidos indisponível; sem filtro');
    if (token !== routeToken) return;
    let lastRead = { failed: 0, promoted: 0 };
    const env = {
      readItems: () => {
        const r = Xdom.readItemsEx(document);
        lastRead = r;
        return r.items;
      },
      onStep: (s) => console.log('[notixias] feed step ' + modeName + ' ' + s.step + ': vistos=' + s.seen + ' novos_no_lote=' + s.batchNew +
        ' originais_antes_da_fronteira_na_sequencia=' + s.olderRun + ' ignorados=' + s.ignored + ' promovidos=' + s.promoted + ' nao_seguidos=' + s.notFollowed + ' promovidos_sem_link_na_tela=' + lastRead.promoted +
        ' parse_falhos_na_tela=' + lastRead.failed),
      scrollToTop: () => window.scrollTo(0, 0),
      scrollBy: (px) => window.scrollBy(0, px),
      scrollHeight: () => document.documentElement.scrollHeight,
      viewportHeight: () => window.innerHeight,
      atBottom: () => window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 4,
      sleep, rand,
      onProgress: progress,
      isCancelled: () => cancelled || token !== routeToken,
      // Abre lacunas "Mostrar mais" no meio do feed (e o botão "Ver novos posts"): nada escondido é pulado.
      expand: (click) => {
        const btns = Xdom.findGapButtons(document, window);
        if (click && btns.length) { btns[0].click(); return { found: btns.length, clicked: true }; }
        return { found: btns.length, clicked: false };
      },
      expandTop: () => {
        const pill = Xdom.findNewPostsPill(document);
        if (pill) { pill.click(); return true; }
        return false;
      },
    };
    const scan = await Scanner.run(env, Object.assign({}, deep ? DEEP_SCAN : NORMAL_SCAN, { followed, olderThanMs: ph.boundary || Date.now() - 24 * 3600 * 1000 }));
    if (token !== routeToken) return;

    if (scan.reason === 'cancelled') {
      setPhase('idle');
      ui.hideOverlay();
      const st = await api.state();
      if (st.current) { await openEntry(st.current); return; }
      return;
    }
    if (!scan.seq.length) return failFetch('A busca terminou sem capturar nenhum post.');

    const res = await api.append({
      items: Core.clusterize(scan.seq).map(Core.toApiItem),
      anchor_found: scan.boundaryReached && !scan.gapUnresolved,  // chegou à fronteira sem lacuna não aberta; senão a API marca "pode haver lacuna"
      batch_id: Core.newBatchId(),
      // diagnóstico: por que a busca parou (fica na lacuna e no lote, para a causa não precisar ser adivinhada)
      // A normal registra a execução aqui (com o início real e a fronteira: a próxima fronteira parte do `started_at`); a profunda do
      // feed registra com o relatório, logo abaixo.
      run: deep ? undefined : Object.assign(runMeta('normal'), { started_at: ph.startedAt, frontier: ph.frontier, frontier_source: ph.frontierSource }),
      scan: { reason: scan.reason || 'unknown', steps: scan.steps || 0, collected: scan.seq.length, gap_unresolved: scan.gapUnresolved || 0 },
    });
    if (deep) {
      // Fecha a busca profunda do feed: a fronteira da próxima só avança se este relatório chegar.
      try {
        await api.runReport(Object.assign(runMeta('deep'), {
          started_at: ph.startedAt, created: res.created, updated: res.updated, gap: !!res.gap, reason: scan.reason || null,
          steps: scan.steps || 0, collected: scan.seq.length,
          frontier: ph.frontier, frontier_source: ph.frontierSource,
        }));
      } catch (e) { /* o histórico é só informativo */ }
    }
    setPhase('idle');
    if (cfg.bot) {
      // Robô: não abre nada (abrir uma entrada registraria leitura e mexeria na posição). Só informa o resultado.
      botDone({ ok: true, created: res.created, updated: res.updated, gap: !!res.gap, reason: scan.reason, steps: scan.steps });
      return;
    }

    const st = await api.state();
    if (res.created > 0 || res.updated > 0) {
      const parts = [];
      if (res.created > 0) parts.push(res.created + ' novos');
      if (res.updated > 0) parts.push(res.updated + ' com resposta nova');
      gm.set('nx_notice', parts.join(' · ') + (res.gap ? ' · ⚠ pode haver lacuna' : ''));
      ui.hideOverlay();
      // Não avança sozinho: volta para onde você estava e você segue com ▶. Só abre o primeiro novo se ainda não
      // havia nenhuma posição de leitura.
      if (st.current) return openEntry(st.current);
      const q = await api.queue({ after: st.cursor_seq || 0, limit: 1 });
      if (q.items.length) return openEntry(q.items[0]);
    }
    gm.set('nx_notice', 'Você está em dia');
    ui.hideOverlay();
    if (st.current) return openEntry(st.current);
    ui.showOverlay({ title: 'Nada para ler', detail: 'O feed não trouxe posts.', buttons: [{ label: 'Fechar', onClick: ui.hideOverlay }] });
  }

  // ---------- verificação profunda: perfis de quem você segue ----------
  // Depois do feed, a busca profunda abre o perfil de cada conta seguida (aba Posts e aba Respostas) e confere se há
  // posts da conta, feitos DEPOIS da última verificação profunda, que ainda não estão na fila. Para cada aba, para ao achar
  // 5 posts anteriores a essa verificação. Um perfil por página (navegação completa); o andamento fica na fase 'profiles'.
  const profileUrl = (p) => 'https://x.com/' + p.handles[p.i] + (p.tab === 'replies' ? '/with_replies' : '');

  // Verificação dos perfis (a "profunda dos perfis"): não lê o feed, só os perfis de quem você segue.
  async function startProfilesRun(opts) {
    if (!cfg.bot) return opts && opts.confirm ? confirmServerSearch('profiles') : requestServerSearch('profiles');
    ui.hideOverlay();
    // Fronteira: o começo da última verificação de perfis concluída, no máximo 24 h atrás.
    let boundary = Date.now() - 24 * 3600 * 1000;
    try {
      const last = await api.deepLast('profiles');
      if (last.started_at) boundary = Math.max(boundary, new Date(last.started_at).getTime());
    } catch (e) { /* sem a data da última: usa as 24 h */ }
    let handles = [];
    try {
      const f = await api.following(true);
      handles = (f.accounts || []).map((a) => a.handle).filter(Boolean);
    } catch (e) { /* sem a lista não há o que verificar */ }
    const feedPart = { created: 0, updated: 0, gap: false, reason: null, steps: 0, collected: 0 };
    setPhase('profiles', { deep: true, mode: 'profiles', boundary, startedAt: new Date().toISOString(), handles, i: 0, tab: 'posts', feed: feedPart, done: 0, skipped: 0, pcreated: 0, pupdated: 0, failRun: 0, nav: 0 });
    return advanceProfile(getPhase());
  }

  // Abre o perfil/aba atual (ou encerra se acabaram os perfis).
  function advanceProfile(p) {
    if (p.i >= p.handles.length) return finishDeep(p);
    location.assign(profileUrl(p));
  }

  async function runProfiles(token, p) {
    beat();
    if (p.i >= p.handles.length) return finishDeep(p);
    const handle = p.handles[p.i];
    const here = location.pathname.replace(/\/+$/, '').toLowerCase();
    const want = new URL(profileUrl(p)).pathname.toLowerCase();
    if (here !== want) {
      // Não está na página esperada (o X redirecionou ou a navegação falhou): tenta de novo uma vez, depois pula o perfil.
      if ((p.nav || 0) >= 2) return nextProfile(p, { skipped: true });
      setPhase('profiles', Object.assign({}, p, { nav: (p.nav || 0) + 1 }));
      return advanceProfile(getPhase());
    }
    cancelled = false;
    ui.hideBar();
    ui.showOverlay({
      title: 'Verificação profunda',
      detail: 'Perfil ' + (p.i + 1) + ' de ' + p.handles.length + ': @' + handle + (p.tab === 'replies' ? ' (respostas)' : ' (posts)'),
      buttons: [{ label: 'Cancelar', onClick: () => { cancelled = true; } }],
    });
    try {
      await waitFor(() => { beat(); return document.querySelector('article'); }, 12000); // perfil vazio/privado/suspenso: segue sem posts
      if (token !== routeToken) return;
      const env = {
        readItems: () => Xdom.readItems(document),
        scrollToTop: () => window.scrollTo(0, 0),
        scrollBy: (px) => window.scrollBy(0, px),
        scrollHeight: () => document.documentElement.scrollHeight,
        viewportHeight: () => window.innerHeight,
        atBottom: () => window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 4,
        sleep, rand,
        isCancelled: () => cancelled || token !== routeToken,
        onStep: beat,
      };
      const r = await Profiles.scan(env, handle, p.boundary);
      if (token !== routeToken) return;
      if (r.reason === 'cancelled') {
        setPhase('idle');
        ui.hideOverlay();
        const st = await api.state();
        if (st.current) await openEntry(st.current);
        return;
      }
      let created = 0;
      let updated = 0;
      if (r.items.length) {
        const res = await api.append({ items: r.items.map(Core.toApiItem), anchor_found: true, batch_id: Core.newBatchId() });
        created = res.created;
        updated = res.updated;
      }
      return nextProfile(p, { created, updated });
    } catch (e) {
      if (token !== routeToken) return;
      if (e && e.status === 401) return handleError(e);
      return nextProfile(p, { skipped: true });
    }
  }

  // Registra o resultado do perfil/aba e abre o seguinte (ou fecha a verificação).
  async function nextProfile(p, r) {
    const q = Object.assign({}, p, { nav: 0, pcreated: p.pcreated + (r.created || 0), pupdated: p.pupdated + (r.updated || 0) });
    q.failRun = r.skipped ? (p.failRun || 0) + 1 : 0;
    if (q.failRun >= PROFILE_MAX_FAILS) {
      setPhase('profiles', q);
      return failFetch('A verificação de perfis falhou: ' + PROFILE_MAX_FAILS + ' perfis seguidos sem leitura.');
    }
    if (r.skipped) { q.skipped = p.skipped + 1; q.tab = 'posts'; q.i = p.i + 1; }       // pula a conta inteira
    else if (p.tab === 'posts') { q.tab = 'replies'; }
    else { q.done = p.done + 1; q.tab = 'posts'; q.i = p.i + 1; }
    setPhase('profiles', q);
    beat();
    await sleep(rand(PROFILE_PAUSE_MS[0], PROFILE_PAUSE_MS[1]));
    beat();
    return advanceProfile(getPhase());
  }

  async function finishDeep(p) {
    const created = p.feed.created + p.pcreated;
    const updated = p.feed.updated + p.pupdated;
    try {
      await api.runReport({
        ...runMeta('profiles'), started_at: p.startedAt,
        created, updated, gap: p.feed.gap, reason: p.feed.reason, steps: p.feed.steps, collected: p.feed.collected,
        profiles_done: p.done, profiles_skipped: p.skipped, profile_created: p.pcreated,
      });
    } catch (e) { /* o histórico é só informativo; a fronteira só avança se o relatório chegar */ }
    setPhase('idle');
    if (cfg.bot) {
      botDone({ ok: true, created, updated, gap: p.feed.gap, reason: p.feed.reason, steps: p.feed.steps, profiles_done: p.done, profiles_skipped: p.skipped, profile_created: p.pcreated });
      return;
    }
    const parts = [];
    if (created > 0) parts.push(created + ' novos' + (p.pcreated ? ' (' + p.pcreated + ' nos perfis)' : ''));
    if (updated > 0) parts.push(updated + ' com resposta nova');
    parts.push(p.done + ' perfis verificados' + (p.skipped ? ' (' + p.skipped + ' sem leitura)' : ''));
    gm.set('nx_notice', 'Perfis: ' + parts.join(' · ') + (p.feed.gap ? ' · ⚠ pode haver lacuna' : ''));
    ui.hideOverlay();
    const st = await api.state();
    if (st.current) return openEntry(st.current);
    return go('https://x.com/home');
  }

  // ---------- sessão do X para o robô ----------
  // O login do X está num cookie protegido (`HttpOnly`): a página não o lê, só o gerenciador de scripts (`GM_cookie`, no
  // Tampermonkey do computador; o app Userscripts do iPhone não tem). O envio vai para a API, que guarda só até o robô buscar.
  function listCookies() {
    return new Promise((resolve, reject) => {
      if (typeof GM_cookie === 'undefined' || !GM_cookie || typeof GM_cookie.list !== 'function') {
        reject(new Error('Este navegador não deixa o script ler o login do X. Faça isto no Chrome do computador, com o Tampermonkey.'));
        return;
      }
      try {
        GM_cookie.list({ url: 'https://x.com/' }, (list, err) => (err ? reject(new Error(String(err))) : resolve(list || [])));
      } catch (e) {
        reject(e);
      }
    });
  }

  async function sendSession() {
    const close = { label: 'Fechar', onClick: ui.hideOverlay };
    ui.showOverlay({ title: 'Enviando a sessão do X…', detail: 'Lendo o login deste navegador.', buttons: [] });
    try {
      const picked = Core.pickSessionCookies(await listCookies());
      if (!picked) throw new Error('Não achei o login do X neste navegador. Entre na sua conta no X (aqui mesmo) e tente de novo.');
      await api.putSession(picked);
      ui.showOverlay({ title: 'Sessão enviada ✓', detail: 'O robô a usa em até 1 minuto e volta a buscar sozinho. Veja em Execuções… se a próxima busca aparece.', buttons: [close] });
    } catch (e) {
      ui.showOverlay({ title: '⚠ Não consegui enviar a sessão', detail: (e && e.message) || 'Erro desconhecido.', error: true, buttons: [close] });
    }
  }

  // Robô parado (sessão vencida / bloqueio): manda sozinho o login deste navegador, no máximo a cada 30 min. Só funciona onde
  // o script lê cookies (Tampermonkey do computador); no iPhone fica o aviso no menu.
  async function autoSendSession(st) {
    if (cfg.bot || !cfg.autoSendSession || !(st && st.robot && st.robot.paused)) return;
    if (Date.now() - gm.get('nx_session_auto_at', 0) < 30 * 60 * 1000) return;
    gm.set('nx_session_auto_at', Date.now());
    try {
      const picked = Core.pickSessionCookies(await listCookies());
      if (!picked) return;
      await api.putSession(picked);
      ui.toast('O robô estava parado: enviei a sessão do X deste navegador.', { tone: 'ok', ms: 7000 });
    } catch (e) { /* sem GM_cookie (iPhone) ou sem login: o menu avisa */ }
  }

  // ---------- contas seguidas ----------
  function followingLabel(st) {
    const f = st && st.following;
    const dirty = gm.get('nx_follow_dirty', false);
    if (!f || !f.last_full_at) return 'Ler contas seguidas (ainda não lidas)';
    const days = Math.floor((Date.now() - new Date(f.last_full_at).getTime()) / 86400000);
    return 'Atualizar contas seguidas (' + f.count + (dirty ? ' · ⚠ pode estar desatualizada' : days >= 30 ? ' · há ' + days + ' dias' : '') + ')';
  }

  function myHandle() {
    // Lê do próprio X (muda se você trocar de conta); o guardado só vale se a página não mostrar o perfil.
    let h = Following.ownHandle(document) || cfg.myHandle;
    if (!h && !cfg.bot) {
      const v = prompt('Seu usuário no X (sem @), para abrir a lista de quem você segue');
      h = v ? v.trim().replace(/^@/, '') : null;
    }
    if (h && h !== cfg.myHandle) { cfg.myHandle = h; saveCfg(); }
    return h || null;
  }

  function startFollowingRefresh(opts) {
    const h = myHandle();
    if (!h) { botDone({ ok: false, error: 'não achei o @ da conta na página' }); return; }
    setPhase('following', { handle: h, then: opts && opts.then ? opts.then : null, deep: !!(opts && opts.deep), returnTo: location.href });
    if (location.pathname.toLowerCase() === '/' + h.toLowerCase() + '/following') onRoute();
    else go('https://x.com/' + h + '/following');
  }

  function leaveFollowing(phase) {
    if (phase.then === 'fetch') return startFetch(!!phase.deep);
    return go(phase.returnTo && phase.returnTo.indexOf('/following') < 0 ? phase.returnTo : 'https://x.com/home');
  }

  async function failFollowing(message, art) {
    setPhase(cfg.bot ? 'idle' : 'error');
    if (cfg.bot) { botDone({ ok: false, error: 'contas seguidas: ' + message }); return; }
    gm.set('nx_follow_fail_at', Date.now());
    const sk = Xdom.skeleton(art || document.querySelector('main') || document.body);
    gm.set('nx_skeleton', sk);
    try {
      await api.skeleton({ page: location.pathname.slice(0, 100), user_agent: navigator.userAgent.slice(0, 300), skeleton: sk, note: ('following: ' + message).slice(0, 500) });
    } catch (e) { /* o esqueleto local já foi guardado */ }
    ui.showOverlay({
      title: '⚠ Não consegui ler as contas seguidas',
      detail: message + ' Copie o esqueleto (sem texto) para eu ajustar. A busca continua funcionando sem a lista.',
      error: true,
      buttons: [
        { label: 'Copiar esqueleto', onClick: copySkeleton },
        { label: 'Voltar', onClick: () => { setPhase('idle'); ui.hideOverlay(); go('https://x.com/home'); } },
      ],
    });
  }

  async function runFollowingScan(token, phase) {
    cancelled = false;
    ui.hideBar();
    const progress = (n) => beat() || ui.showOverlay({
      title: 'Atualizando contas seguidas…',
      detail: n + ' contas lidas',
      buttons: [{ label: 'Cancelar', onClick: () => { cancelled = true; } }],
    });
    progress(0);
    const first = await waitFor(() => document.querySelector('[data-testid="UserCell"]'), 15000);
    if (token !== routeToken) return;
    if (!first) return failFollowing('Nenhuma conta apareceu na página de Seguindo.');
    const env = {
      readCells: () => Following.readCells(document),
      scrollToTop: () => window.scrollTo(0, 0),
      scrollBy: (px) => window.scrollBy(0, px),
      viewportHeight: () => window.innerHeight,
      atBottom: () => window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 4,
      sleep, rand,
      onProgress: progress,
      isCancelled: () => cancelled || token !== routeToken,
    };
    const res = await Following.collect(env);
    if (token !== routeToken) return;
    if (!res.complete) {
      gm.set('nx_follow_fail_at', Date.now());
      setPhase('idle');
      ui.hideOverlay();
      if (cfg.bot) { botDone({ ok: false, error: 'a leitura das contas seguidas não terminou (' + res.reason + ')' }); return; }
      gm.set('nx_notice', res.reason === 'cancelled' ? 'Leitura das contas seguidas cancelada' : 'A leitura das contas seguidas não terminou');
      return leaveFollowing(Object.assign({}, phase, { then: null }));
    }
    if (cfg.bot && !res.accounts.length) { botDone({ ok: false, error: 'a lista de contas seguidas veio vazia' }); return; }
    const sum = await api.putFollowing({ accounts: res.accounts.map((a) => ({ handle: a.handle, name: a.name || null })) });
    setPhase('idle');
    if (cfg.bot) { botDone({ ok: true, count: sum.count }); return; }
    gm.set('nx_follow_dirty', false);
    gm.set('nx_follow_fail_at', 0);
    gm.set('nx_notice', sum.count + ' contas seguidas atualizadas');
    ui.hideOverlay();
    return leaveFollowing(phase);
  }

  // --- atualização ao vivo: observa o RESULTADO do clique (o botão muda de "seguir" para "seguindo" e vice-versa) ---
  let pendingUnfollow = null;

  function flashNotice(text) {
    if (barState) { barState.notice = text; drawBar(); setTimeout(() => { if (barState && barState.notice === text) { barState.notice = null; drawBar(); } }, NOTICE_MS); }
  }

  async function flushFollowOps() {
    const q = gm.get('nx_follow_ops', []);
    while (q.length) {
      const op = q[0];
      try {
        if (op.op === 'add') await api.followAdd({ handle: op.handle, name: op.name || null });
        else await api.followRemove({ handle: op.handle });
      } catch (e) {
        gm.set('nx_follow_ops', q);
        return;
      }
      q.shift();
    }
    gm.set('nx_follow_ops', q);
  }

  async function queueFollowOp(op) {
    const q = gm.get('nx_follow_ops', []);
    q.push(op);
    gm.set('nx_follow_ops', q.slice(-300));
    await flushFollowOps();
    flashNotice((op.op === 'add' ? 'Seguindo @' : 'Deixou de seguir @') + op.handle + ' (lista atualizada)');
  }

  async function watchFollowChange(info) {
    const changed = await waitFor(() => document.querySelector(Following.oppositeSelector(info.id, info.kind)), 8000, 400);
    if (!changed) return; // confirmação cancelada, erro do X...
    if (!info.handle) {
      gm.set('nx_follow_dirty', true);
      flashNotice('Não identifiquei quem foi (de)seguido — atualize as contas seguidas no menu ⋯');
      return;
    }
    queueFollowOp({ op: info.kind === 'follow' ? 'add' : 'remove', handle: info.handle, name: info.name });
  }

  document.addEventListener('click', (e) => {
    try {
      const btn = Following.buttonOf(e.target);
      if (btn) {
        const info = Following.infoFor(btn, location.pathname);
        if (info.kind === 'unfollow') pendingUnfollow = { info, t: Date.now() };
        watchFollowChange(info);
        return;
      }
      if (e.target.closest && e.target.closest('[data-testid="confirmationSheetConfirm"]') && pendingUnfollow && Date.now() - pendingUnfollow.t < 60000) {
        watchFollowChange(pendingUnfollow.info);
        pendingUnfollow = null;
      }
    } catch (err) { /* nunca atrapalha o clique do X */ }
  }, true);

  // ---------- menu ----------
  function promptConfig() {
    const url = prompt('URL da API do notiXias', cfg.apiBaseUrl);
    if (url === null) return false;
    const key = prompt('Chave da API (fica só no armazenamento do gerenciador de scripts)', cfg.apiKey ? '(manter a atual)' : '');
    if (key === null) return false;
    cfg.apiBaseUrl = url.trim() || cfg.apiBaseUrl;
    if (key.trim() && key !== '(manter a atual)') cfg.apiKey = key.trim();
    saveCfg();
    return !!cfg.apiKey;
  }

  async function changeFeed() {
    const url = prompt('URL do feed (https://x.com/home para "Seguindo", ou https://x.com/i/lists/ID)', feed.url);
    if (!url) return;
    const isHome = /^https:\/\/(x|twitter)\.com\/home\/?$/.test(url.trim());
    await api.putState({ feed: { url: url.trim(), tab_index: isHome ? 1 : null } });
    onRoute();
  }

  async function copySkeleton() {
    const sk = gm.get('nx_skeleton', '');
    try { await navigator.clipboard.writeText(sk); alert('Esqueleto copiado (' + sk.length + ' caracteres).'); }
    catch (e) { prompt('Copie o esqueleto:', sk.slice(0, 5000)); }
  }

  // Comando vindo da URL, válido por 2 minutos (uma busca nunca dispara por uma abertura antiga).
  function takeLaunch() {
    const l = gm.get('nx_launch', null);
    if (!l) return null;
    gm.set('nx_launch', null);
    return Date.now() - (l.at || 0) < 2 * 60 * 1000 ? l.cmd : null;
  }

  // ---------- roteamento ----------
  function handleError(e) {
    ui.hideLoading();
    botDone({ ok: false, error: (e && e.message) || 'erro', status: e && e.status });
    if (e && e.status === 401) {
      if (promptConfig()) onRoute();
      return;
    }
    ui.hideOverlay();
    setLabels(null);
    showBar({ st: null, message: '⚠ ' + (e && e.message ? e.message : 'Erro desconhecido') });
  }

  // Voltar do visualizador de vídeo (/usuario/status/ID/mediaViewer) para o post de onde ele veio: é só sair da tela cheia.
  // Não reabre a entrada (nada de tela de carregamento, rolagem ao topo etc.): só refaz a barra.
  const viewerStatusId = (p) => { const m = /^\/[^/]+\/status\/(\d+)\/(?:mediaViewer|video\/\d+|photo\/\d+)/i.exec(p || ''); return m ? m[1] : null; };

  async function onRoute() {
    if (appRole === 'standby') return; // tela de trás: só a pré-carga mexe nela
    const token = ++routeToken;
    // De volta ao post depois de mandar a página nova para a tela por cima: o post já estava pronto (nada de reabrir).
    if (appRole === 'active' && Date.now() - detachReturnAt < 4000 && isEntryPath()) {
      detachReturnAt = 0;
      prevPath = location.pathname;
      ui.hideLoading();
      return;
    }
    const fromPath = prevPath;
    prevPath = location.pathname;
    setLabels(null);
    const here = Core.parseStatusPath(location.pathname);
    if (!cfg.bot && here && viewerStatusId(fromPath) === here.id && isEntryPath()) {
      ui.hideLoading();
      try {
        const st = await api.state();
        if (token === routeToken) renderEntryBar(st);
      } catch (e) { handleError(e); }
      return;
    }
    // Abrindo um post da fila: cobre a página já (antes de falar com a API); em qualquer outra página, descobre.
    if (!cfg.bot && isEntryPath()) showLoadingFor('route', (gm.get('nx_view', null) || {}).label); else ui.hideLoading();
    try {
      if (Xdom.isLoginPath(location.pathname)) { botDone({ ok: false, error: 'sessão do X expirada (tela de login)', login: true }); return; }
      if (!cfg.apiKey && !promptConfig()) return handleError(new Error('Configure a API para começar'));

      const st = await api.state();
      if (token !== routeToken) return;
      feed = st.feed;
      flushFollowOps();
      resumeServerSearch();
      startServerStatePoll();
      autoSendSession(st);
      const cmd = takeLaunch();
      if (cmd) {
        ui.hideOverlay();
        if (cmd === 'update' || cmd === 'deep' || cmd === 'profiles') {
          await (cmd === 'profiles' ? startProfilesRun() : startFetch(cmd === 'deep'));
          if (!cfg.bot) return await resumeReading(); // o celular não rola o feed: a busca roda no servidor e a leitura continua
          return;
        }
        if (cmd === 'following') return startFollowingRefresh();
        if (cmd === 'read') return await resumeReading();
      }
      const phase = getPhase();
      const feedHere = Core.isFeedPath(feed.url, location.pathname);

      if (phase.name === 'fetching') {
        if (feedHere) return await runFetch(token);
        return renderSideBar('Busca em andamento', st);
      }
      if (phase.name === 'profiles') return await runProfiles(token, phase);
      if (phase.name === 'following') {
        if (location.pathname.toLowerCase() === '/' + String(phase.handle).toLowerCase() + '/following') return await runFollowingScan(token, phase);
        return renderSideBar('Atualização das contas seguidas em andamento', st);
      }
      if (phase.name === 'error') return renderSideBar('Última busca falhou — veja o menu ⋯', st);

      if (cfg.bot) return; // robô: sem comando de busca, não faz nada
      if (appRole === 'detached') return renderSideBar('Fora da fila', st); // tela por cima: ▶ volta à fila
      if (feedHere && cfg.autoResume) return await resumeReading();

      const status = Core.parseStatusPath(location.pathname);
      if (status) {
        const r = await onStatusPage(token, status, st);
        if (r !== 'jump' && r !== 'stale') ui.hideLoading();
        return;
      }
      return renderSideBar('Notixias pronto', st);
    } catch (e) {
      handleError(e);
    }
  }

  // Detecta mudança de rota do SPA por polling (independe de eventos internos do X).
  setInterval(() => {
    if (asleep()) return;
    if (location.href !== lastHref) {
      let fromPath = '';
      try { fromPath = new URL(lastHref).pathname; } catch (e) { /* primeira vez */ }
      lastHref = location.href;
      if (appRole === 'standby' || activating) { prevPath = location.pathname; return; }
      if (appRole === 'active' && leaveToDetached(fromPath)) return;
      onRoute();
    }
  }, 300);

  // App: o dono saiu do post da fila por um toque que não é link (ex.: o corpo de uma resposta). A página nova abre na tela por
  // cima e esta volta ao post (fica pronta, atrás, para quando a de cima fechar).
  function leaveToDetached(fromPath) {
    if (Date.now() - selfNavAt < 2500) return false;
    const v = gm.get('nx_view', null);
    const from = Core.parseStatusPath(fromPath);
    if (!from || !v || (from.id !== v.tweetId && from.id !== v.targetId)) return false;
    if (isEntryPath() || keepInView(location.pathname)) return false;
    appCall('nx_detach', { url: location.href });
    selfNavAt = Date.now();
    detachReturnAt = Date.now();
    history.back();
    return true;
  }

  // App: link (perfil, outro post, hashtag...) tocado no post da fila abre na tela por cima, sem tirar esta do post.
  window.addEventListener('click', (e) => {
    if (!e.isTrusted || !appRole) return;
    const t = e.target;
    if (!t || !t.closest || t.closest('[id^="notixias"]')) return;
    if (appRole === 'detached') {
      // Na tela por cima, a seta "voltar" do X na primeira página levaria ao início: volta à fila.
      if (Xdom.isBackButton(t)) { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); appCall('nx_back', {}); }
      return;
    }
    if (appRole !== 'active') return;
    if (Xdom.isBackButton(t)) { selfNavAt = Date.now(); return; }
    const a = t.closest('a[href]');
    if (!a || !isEntryPath()) return;
    let u;
    try { u = new URL(a.getAttribute('href'), location.href); } catch (err) { return; }
    if (u.origin !== location.origin || u.pathname === location.pathname || keepInView(u.pathname)) return;
    e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
    appCall('nx_detach', { url: u.href });
  }, true);

  // No app, o botão de compartilhar de um post abre direto a folha de compartilhar do celular (o app troca o `navigator.share`,
  // que o WebView não tem) com o link do post, em vez do menu do X que só copia o link.
  window.addEventListener('click', (e) => {
    if (!inApp || cfg.bot || typeof navigator.share !== 'function' || !navigator.share.__nx) return;
    if (!Xdom.isShareButton(e.target)) return;
    const art = e.target.closest('article');
    const post = art && Xdom.parseArticle(art);
    if (!post) return;
    e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
    navigator.share({ url: post.url }).catch(() => {});
  }, true);

  window.addEventListener('keydown', (e) => {
    if (!e.altKey) return;
    if (e.key === 'ArrowRight') { e.preventDefault(); onNext(); }
    if (e.key === 'ArrowLeft') { e.preventDefault(); onPrev(); }
  });

  // Comando pela URL (atalho do iPhone: https://x.com/home?nx=update): guarda e limpa o parâmetro.
  const launch = Core.parseLaunch(location.search);
  if (launch.cmd || /[?&]nx=/.test(location.search)) {
    history.replaceState(history.state, '', location.pathname + launch.search + location.hash);
    if (launch.cmd) gm.set('nx_launch', { cmd: launch.cmd, at: Date.now() });
  }

  lastHref = location.href;
  applyXBar();
  if (appRole === 'standby') {
    prevPath = location.pathname;
    holdVideos(true);
    if (roleInfo.entry) startPreload(roleInfo.entry, roleInfo.dir);
  }
  onRoute();
  // O app pode ter mudado o papel desta tela enquanto o script iniciava: pergunta de novo.
  if (appRole) {
    try {
      const raw = await Promise.race([gmGet('nx_role'), sleep(1500)]);
      const r = raw ? JSON.parse(raw) : null;
      if (r && r.role && (r.role !== appRole || (r.entry && (!slotEntry || slotEntry.seq !== r.entry.seq)))) window.nxSlot(r);
    } catch (e) { /* segue com o papel do início */ }
  }
}

if (typeof window !== 'undefined' && typeof GM_xmlhttpRequest !== 'undefined') {
  startApp().catch((e) => {
    // Sem isto, uma falha ao iniciar deixa a página sem nada e sem pista do motivo.
    try {
      const d = document.createElement('div');
      d.textContent = 'notiXias: erro ao iniciar: ' + (e && e.message ? e.message : e);
      d.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#b00020;color:#fff;padding:8px;font:13px sans-serif;text-align:center';
      document.documentElement.appendChild(d);
    } catch (e2) { /* nada a fazer */ }
  });
}

})();
