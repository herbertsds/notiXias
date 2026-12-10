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
