// Front-end NOVO do X (sem data-testid). As fixtures são sintéticas (ver builders.js); as antigas continuam em xdom.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const Xdom = require('../src/xdom.js');
const { articleNew, pageNew, SECRET } = require('./fixtures/builders.js');

const dom = (html, url = 'https://x.com/home') => new JSDOM(html, { url }).window.document;

test('novo: post comum de feed (sem <time>, sem testid) é reconhecido pelo link exato do post', () => {
  const d = dom(pageNew(articleNew({ id: '100', author: 'conta_a' })));
  assert.equal(Xdom.hasArticles(d), true);
  assert.deepEqual(Xdom.readItems(d)[0], { id: '100', author: 'conta_a', reposter: null, reposterName: null, pinned: false, key: '100|', url: 'https://x.com/conta_a/status/100' });
  assert.equal(Xdom.hasStatus(d, '100'), true);
});

test('novo: o post focal usa o link com data-status/aria-current; /analytics e perfis não valem', () => {
  const d = dom(pageNew(articleNew({ id: '200', author: 'foco', focal: true })), 'https://x.com/foco/status/200');
  assert.deepEqual(Xdom.readItems(d).map((i) => [i.id, i.author]), [['200', 'foco']]);
  assert.equal(Xdom.statusPresent(d, '200', 'foco'), '200');
});

test('novo: post com citação vale o externo; o citado (article aninhado) não vira item', () => {
  const d = dom(pageNew(articleNew({ id: '1', author: 'a', quoted: { id: '999', author: 'q' } }), articleNew({ id: '2', author: 'b', index: 1 })));
  assert.deepEqual(Xdom.readItems(d).map((i) => i.id), ['1', '2']);
  assert.equal(Xdom.articles(d).length, 2);
  assert.equal(Xdom.hasStatus(d, '999'), false);
  assert.deepEqual(Xdom.pageItems(d).map((i) => i.id), ['1', '2']);
});

test('novo: link para outro post dentro do texto do post não é o link do próprio post', () => {
  const html = pageNew(articleNew({ id: '5', author: 'a', text: '<a href="/z/status/777">veja</a>' }));
  assert.equal(Xdom.readItems(dom(html))[0].id, '5');
});

test('novo: item sem link de post (anúncio) é ignorado; o invólucro data-href NÃO o resgata sem article correspondente', () => {
  const d = dom(pageNew(articleNew({ id: '1', author: 'a', ad: true }).replace(/data-href="[^"]*"/, 'data-href="/"'), articleNew({ id: '2', author: 'b', index: 1 })));
  assert.deepEqual(Xdom.readItems(d).map((i) => i.id), ['2']);
});

test('novo: sem link no article, o data-href do invólucro dá o post (último recurso)', () => {
  const html = pageNew(articleNew({ id: '3', author: 'a' }).replace('<span><a href="/a/status/3">11 h</a></span>', '').replace('<a href="/a/status/3/analytics">955</a>', ''));
  assert.equal(Xdom.readItems(dom(html))[0].id, '3');
});

test('novo: repost (linha de contexto antes da foto de perfil), "Fixado" e autor repostando a si mesmo', () => {
  const d = dom(pageNew(
    articleNew({ id: '1', author: 'orig', reposter: 'Ana', reposterName: 'Ana Souza' }),
    articleNew({ id: '2', author: 'b', pinned: true, index: 1 }),
    articleNew({ id: '3', author: 'ana', reposter: 'ana', index: 2 }),
    articleNew({ id: '4', author: 'c', reposter: 'beto', reposterName: undefined, index: 3 }),
  ));
  const [a, b, c, e] = Xdom.readItems(d);
  assert.equal(a.reposter, 'Ana');
  assert.equal(a.reposterName, 'Ana Souza');
  assert.equal(a.key, '1|ana');
  assert.equal(a.pinned, false);
  assert.equal(b.reposter, null);
  assert.equal(b.pinned, true);
  assert.equal(c.reposter, null);
  assert.equal(e.reposter, 'beto');
  assert.equal(e.reposterName, 'beto Silva');
});

test('novo: o perfil do próprio autor antes da foto não conta como repost; link de perfil da barra de ações idem', () => {
  const d = dom(pageNew(articleNew({ id: '1', author: 'orig' })));
  assert.equal(Xdom.readItems(d)[0].reposter, null);
});

test('novo: statusPresent acha o focal do mesmo autor quando o id pedido é de versão antiga', () => {
  const d = dom(pageNew(articleNew({ id: '300', author: 'foco', focal: true })), 'https://x.com/foco/status/300');
  assert.equal(Xdom.statusPresent(d, '299', 'foco'), '300');
  assert.equal(Xdom.statusPresent(d, '299', 'outro'), null);
  assert.equal(Xdom.focalArticle(d.querySelector('main')) !== null, true);
});

test('novo: pageItems para no título de seção que vem depois da conversa; "Conversa" e "Postar" antes não cortam', () => {
  const d = dom(pageNew(articleNew({ id: '1', author: 'a', focal: true }), articleNew({ id: '2', author: 'b', index: 1 })));
  d.querySelector('ul').insertAdjacentHTML('afterend', '<h2>Descubra mais</h2><ul>' + articleNew({ id: '3', author: 'a', index: 0 }) + '</ul>');
  assert.deepEqual(Xdom.pageItems(d).map((i) => i.id), ['1', '2']);
});

test('novo: findDateRow no foco devolve a linha da data; no feed ("11 h") devolve null', () => {
  const d = dom(pageNew(articleNew({ id: '1', author: 'a', focal: true }), articleNew({ id: '2', author: 'b', index: 1 })));
  const [focal, feed] = Xdom.articles(d);
  const row = Xdom.findDateRow(focal);
  assert.ok(row && row.querySelector('a[href$="/status/1/analytics"]'));
  assert.equal(Xdom.findDateRow(feed), null);
});

test('novo: findTextMoreButtons acha o "Mostrar mais" dentro do texto do post, não o do citado nem botões de ação', () => {
  const d = dom(pageNew(
    articleNew({ id: '1', author: 'a', withMore: true, focal: true }),
    articleNew({ id: '2', author: 'b', index: 1 }),
    articleNew({ id: '3', author: 'c', index: 2, withMore: true, quoted: { id: '9', author: 'q' } }),
  ));
  const btns = Xdom.findTextMoreButtons(d);
  assert.equal(btns.length, 2);
  assert.ok(btns.every((b) => b.textContent === 'Mostrar mais' && !b.closest('[data-slot="embedded-tweet-frame"]')));
});

test('novo: pageMissing reconhece [data-not-found] mas não a página com posts nem erro passageiro', () => {
  assert.equal(Xdom.pageMissing(dom('<main><div data-top-chrome=""></div><div data-not-found=""><div>Hm, esta página não existe. Tente buscar outra coisa.</div></div></main>')), true);
  assert.equal(Xdom.pageMissing(dom('<main><div data-not-found=""><div>Algo deu errado. Tente de novo.</div></div></main>')), false);
  assert.equal(Xdom.pageMissing(dom(pageNew(articleNew({ id: '1', author: 'a', focal: true })))), false);
  assert.equal(Xdom.pageMissing(dom(pageNew('<li data-index="0"><div>Este post está indisponível.</div></li>'))), true);
});

test('novo: findBottomBars aceita a barra de baixo `sticky` (nav[data-bottom-bar])', () => {
  const d = dom('<body><main></main><div id="w" style="position:sticky"><nav data-bottom-bar="" aria-label="Principal"></nav></div></body>');
  const win = d.defaultView;
  Object.defineProperty(win, 'innerHeight', { value: 800 });
  Object.defineProperty(win, 'innerWidth', { value: 380 });
  win.HTMLElement.prototype.getBoundingClientRect = function () { return this.id === 'w' ? { top: 632, left: 0, width: 380, height: 128, bottom: 760, right: 380 } : { top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0 }; };
  const bars = Xdom.findBottomBars(d, win);
  assert.equal(bars.length, 1);
  assert.equal(bars[0].id, 'w');
});

test('novo: botão voltar da barra do topo e botão compartilhar da barra de ações', () => {
  const d = dom(pageNew(articleNew({ id: '1', author: 'a' })));
  assert.equal(Xdom.isBackButton(d.querySelector('[data-top-chrome] button')), true);
  assert.equal(Xdom.isBackButton(d.querySelector('[role=group] button')), false);
  assert.equal(Xdom.isShareButton(d.querySelector('[data-engagement-action=share]')), true);
  assert.equal(Xdom.isShareButton(d.querySelector('[data-engagement-action=like] button')), false);
});

test('novo: setHeaderStatic esconde a barra `[data-top-chrome]` e põe a nossa no fluxo da coluna <main>', () => {
  const d = dom(pageNew(articleNew({ id: '1', author: 'a', focal: true })), 'https://x.com/a/status/1');
  const win = d.defaultView;
  assert.equal(Xdom.setHeaderStatic(d, win), 1);
  assert.equal(d.querySelector('[data-top-chrome]').hasAttribute('data-nx-hidden'), true);
  const own = d.querySelector('[data-nx-header]');
  assert.ok(own && own.textContent.includes('Postar'));
  assert.equal(Xdom.setHeaderStatic(d, win), 0);
});

test('novo: setAges troca a idade do X ("11 h") pela nossa no mesmo lugar e, no foco, põe ao lado do nome', () => {
  const d = dom(pageNew(articleNew({ id: '1790000000000000000', author: 'a', focal: true }), articleNew({ id: '1790000000000000001', author: 'b', index: 1 })));
  const now = Date.UTC(2026, 11, 9);
  assert.equal(Xdom.setAges(d, d.defaultView, now), 2);
  assert.equal(Xdom.setAges(d, d.defaultView, now), 2);
  const [focal, feed] = Xdom.articles(d);
  assert.equal(focal.querySelectorAll('[data-nx-age]').length, 1);
  assert.equal(feed.querySelectorAll('[data-nx-age]').length, 1);
  assert.equal(feed.querySelector('a[href="/b/status/1790000000000000001"]').hasAttribute('data-nx-hidden'), true);
  assert.equal(focal.querySelector('a[href="/a/status/1790000000000000000"]').hasAttribute('data-nx-hidden'), false);
  assert.match(focal.querySelector('[data-nx-age]').textContent, /^· /);
});

test('novo: layout deitado monta a grade com foto e com vídeo (texto = div[dir=auto] fora de links); a mídia do citado fica de fora', () => {
  const html = pageNew(
    articleNew({ id: '1', author: 'a', focal: true, media: true }),
    articleNew({ id: '2', author: 'b', index: 1, video: true, quoted: { id: '9', author: 'q', video: true } }),
  );
  const d = dom(html, 'https://x.com/a/status/1');
  const win = d.defaultView;
  Object.defineProperty(win, 'innerWidth', { value: 900 });
  Object.defineProperty(win, 'innerHeight', { value: 400 });
  assert.equal(Xdom.setLandscapeLayout(d, win, true), true);
  assert.equal(d.querySelectorAll('[data-nx-media]').length >= 2, true);
  const [first, second] = Xdom.articles(d);
  assert.ok(first.querySelector('[data-nx-media] a[data-engagement-action=media]'));
  assert.ok(second.querySelector('[data-nx-media] video'));
  Xdom.setLandscapeLayout(d, win, false);
  assert.equal(d.querySelectorAll('[data-nx-media],[data-nx-grid]').length, 0);
});

test('novo: skeleton não vaza texto e mostra os atributos semânticos novos', () => {
  const d = dom(pageNew(articleNew({ id: '1', author: 'a', focal: true })));
  const sk = Xdom.skeleton(d.querySelector('article'));
  assert.equal(sk.includes(SECRET), false);
  assert.match(sk, /data-engagement-action=share/);
  assert.match(sk, /data-post-avatar=true/);
  assert.match(sk, /data-status=active/);
});
