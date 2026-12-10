const test = require('node:test');
const assert = require('node:assert/strict');
const Scanner = require('../src/scanner.js');

// Feed simulado: lista do mais novo (índice 0) ao mais antigo. O "DOM" mostra uma janela
// de `win` itens a partir da posição de rolagem (feed virtualizado). `lag` = leituras "atrasadas" depois de cada
// rolagem (o X ainda não desenhou os itens novos).
function fakeEnv(feed, { win = 5, itemPx = 100, viewport = 500, cancelAt = Infinity, lag = 0 } = {}) {
  let scroll = 0;
  let stale = 0;
  let shown = 0; // posição "desenhada" (pode ficar para trás da posição real)
  const total = () => feed.length * itemPx;
  const env = {
    log: { steps: 0 },
    readItems: () => {
      if (stale > 0) stale--; else shown = scroll;
      const start = Math.floor(shown / itemPx);
      return feed.slice(start, start + win);
    },
    scrollToTop: () => { scroll = 0; shown = 0; },
    scrollBy: (px) => { const prev = scroll; scroll = Math.min(scroll + px, Math.max(0, total() - viewport)); env.log.steps++; if (scroll !== prev) stale = lag; },
    scrollHeight: () => total(),
    viewportHeight: () => viewport,
    atBottom: () => scroll + viewport >= total() - 4,
    sleep: async () => {},
    rand: (a) => a,
    onProgress: () => {},
    isCancelled: () => env.log.steps >= cancelAt,
  };
  return env;
}

const mk = (n, reposterFor = {}) => Array.from({ length: n }, (_, i) => {
  const id = String(1000 - i); // índice 0 = mais novo
  const reposter = reposterFor[id] || null;
  return { id, author: 'a', reposter, key: id + '|' + (reposter || '') };
});
const ids = (items) => items.map((i) => i.id);

const OPTS = { stepDelayMs: [0, 0], settleMs: 0, pollMs: 0 };

// ---------- fronteira de tempo (motor da busca NORMAL e da PROFUNDA; só muda a fronteira) ----------
const idAt = (ms) => String(BigInt(ms - 1288834974657) << 22n);
const H = 3600 * 1000;
const T0 = Date.UTC(2026, 9, 6, 12, 0);
const MIN10 = 600000;
// feed do mais novo ao mais antigo; o post i tem `i * 10 min` de idade em relação a T0
const timed = (n, repostAt = {}) => Array.from({ length: n }, (_, i) => {
  const id = idAt(T0 - i * MIN10);
  const reposter = repostAt[i] || null;
  return { id, author: 'a', reposter, pinned: false, key: id + '|' + (reposter || '') };
});
const TIMED = { ...OPTS, maxSteps: 1e9, olderRun: 20, dropPromoted: true };   // o que main.js passa (FEED_SCAN)
const createdMs = (i) => Number(BigInt(i.id) >> 22n) + 1288834974657;
// fronteira logo antes do post `n - 1`: os posts 0..n-1 são "novos"; do n em diante são mais velhos
const boundaryAfter = (n) => T0 - (n - 1) * MIN10 - 1;

test('sem fronteira (olderThanMs = 0), só o fim do feed, os limites ou o cancelamento encerram', async () => {
  const r = await Scanner.run(fakeEnv(mk(30)), OPTS);
  assert.equal(r.reason, 'end');
  assert.equal(r.boundaryReached, false);
  assert.equal(r.seq.length, 30);
});

test('não usa âncoras: nada é marcado como conhecido e não há parada por itens já salvos', async () => {
  const r = await Scanner.run(fakeEnv(mk(60), { win: 6 }), { ...OPTS, olderThanMs: 0 }, ['1000|', '999|', '998|', '997|', '996|']);
  assert.equal(r.reason, 'end');
  assert.equal(r.seq.length, 60);
  assert.ok(r.seq.every((i) => i.known === undefined));
});

test('não perde itens quando a rolagem pula (janela maior que o passo)', async () => {
  const feed = timed(80);
  const r = await Scanner.run(fakeEnv(feed, { win: 8, viewport: 600 }), { ...TIMED, olderThanMs: boundaryAfter(40) });
  assert.equal(r.reason, 'time_boundary');
  assert.deepEqual(ids(r.seq), ids(feed.slice(0, 60)));
});

test('X lento para desenhar: espera os itens aparecerem em vez de pular', async () => {
  const feed = timed(80);
  const r = await Scanner.run(fakeEnv(feed, { win: 6, lag: 2 }), { ...TIMED, settlePolls: 4, olderThanMs: boundaryAfter(40) });
  assert.equal(r.reason, 'time_boundary');
  assert.deepEqual(ids(r.seq), ids(feed.slice(0, 60)));
  assert.equal(new Set(ids(r.seq)).size, r.seq.length);
});

test('limites maxSteps e maxCollect', async () => {
  const a = await Scanner.run(fakeEnv(mk(500)), { ...OPTS, maxSteps: 3 });
  assert.equal(a.reason, 'max_steps');
  const b = await Scanner.run(fakeEnv(mk(500)), { ...OPTS, maxCollect: 15 });
  assert.equal(b.reason, 'max_collect');
});

test('cancelamento interrompe a busca', async () => {
  const r = await Scanner.run(fakeEnv(mk(500), { cancelAt: 2 }), OPTS);
  assert.equal(r.reason, 'cancelled');
});

test('itens repetidos no DOM entre passos não duplicam', async () => {
  const r = await Scanner.run(fakeEnv(mk(25), { win: 10 }), OPTS);
  const all = ids(r.seq);
  assert.equal(new Set(all).size, all.length);
  assert.equal(all.length, 25);
});

test('feed vazio termina por "end" sem travar', async () => {
  const r = await Scanner.run(fakeEnv([]), OPTS);
  assert.equal(r.reason, 'end');
  assert.equal(r.seq.length, 0);
});

test('rolagem infinita: no fim da página o X carrega mais posts; o scanner espera em vez de encerrar', async () => {
  const feed = mk(20);
  let waits = 0;
  const env = fakeEnv(feed, { win: 6 });
  const baseSleep = env.sleep;
  env.sleep = async (ms) => {
    await baseSleep(ms);
    if (env.atBottom() && ++waits === 3 && feed.length === 20) feed.push(...mk(40).slice(20));
  };
  const r = await Scanner.run(env, { ...OPTS, settlePolls: 4 });
  assert.equal(r.seq.length, 40);
  assert.equal(r.reason, 'end');
});

// ---- lacunas "Mostrar mais" no meio do feed ----
const GAPOPTS = { ...TIMED, olderThanMs: boundaryAfter(30) };   // os 30 primeiros são novos; depois, 20 mais velhos encerram
function gapEnv({ win = 6, itemPx = 100, viewport = 500 } = {}) {
  const full = timed(60);
  let opened = false, scroll = 0, clicks = 0, topClicks = 0;
  const list = () => (opened ? full : [...full.slice(0, 10), { gap: true }, ...full.slice(30)]); // 10..29 escondidos
  const windowAt = () => { const l = list(); const start = Math.floor(scroll / itemPx); return l.slice(start, start + win); };
  const env = {
    log: () => ({ clicks, topClicks, opened }),
    readItems: () => windowAt().filter((i) => !i.gap),
    scrollToTop: () => { scroll = 0; },
    scrollBy: (px) => { scroll = Math.min(scroll + px, Math.max(0, list().length * itemPx - viewport)); },
    scrollHeight: () => list().length * itemPx,
    viewportHeight: () => viewport,
    atBottom: () => scroll + viewport >= list().length * itemPx - 4,
    sleep: async () => {}, rand: (a) => a, onProgress: () => {}, isCancelled: () => false,
    expand: (click) => {
      const visible = !opened && windowAt().some((i) => i.gap);
      if (!visible) return { found: 0, clicked: false };
      if (click) { opened = true; clicks++; return { found: 1, clicked: true }; }
      return { found: 1, clicked: false };
    },
    expandTop: () => { topClicks++; return true; },
  };
  return { env, full };
}

test('lacuna "Mostrar mais" no meio: abre e captura TODOS os posts escondidos', async () => {
  const { env, full } = gapEnv();
  const r = await Scanner.run(env, GAPOPTS);
  assert.equal(env.log().clicks, 1);
  assert.equal(r.expanded, 1);
  assert.equal(r.gapUnresolved, 0);
  assert.equal(r.boundaryReached, true);
  // inclui os 10..29 que estavam escondidos. Os 2 primeiros mais velhos já tinham sido lidos antes de a lacuna abrir (a leitura
  // depois dela os zerou e eles não contam de novo), então a sequência de 20 fecha 2 posts depois.
  assert.deepEqual(ids(r.seq), ids(full.slice(0, 52)));
});

test('sem o gancho de expansão, os posts escondidos seriam pulados (por que o gancho existe)', async () => {
  const { env, full } = gapEnv();
  delete env.expand;
  const r = await Scanner.run(env, GAPOPTS);
  assert.deepEqual(ids(r.seq).slice(0, 10), ids(full.slice(0, 10)));
  assert.ok(!ids(r.seq).includes(full[15].id));
});

test('limite de cliques: lacuna não aberta fica registrada como pendente', async () => {
  const { env, full } = gapEnv();
  const r = await Scanner.run(env, { ...GAPOPTS, maxExpand: 0 });
  assert.equal(env.log().clicks, 0);
  assert.ok(r.gapUnresolved >= 1);
});

test('"Ver novos posts" do topo é clicado antes de começar', async () => {
  const { env, full } = gapEnv();
  await Scanner.run(env, GAPOPTS);
  assert.equal(env.log().topClicks, 1);
});

test('duas lacunas no feed são abertas uma a uma e nada fica de fora', async () => {
  const full = timed(100);
  const gaps = [{ at: 10, hide: 12 }, { at: 40, hide: 12 }];       // 10..21 e 40..51 escondidos
  const opened = [false, false];
  const hiddenIdx = new Set();
  const view = () => {
    const out = [];
    for (let i = 0; i < full.length; i++) {
      const g = gaps.findIndex((x) => i === x.at);
      if (g >= 0 && !opened[g]) { out.push({ gap: g }); i += gaps[g].hide - 1; continue; }
      out.push(full[i]);
    }
    return out;
  };
  let scroll = 0, clicks = 0;
  const win = 6, itemPx = 100, viewport = 500;
  const at = () => view().slice(Math.floor(scroll / itemPx), Math.floor(scroll / itemPx) + win);
  const env = {
    readItems: () => at().filter((i) => !('gap' in i)),
    scrollToTop: () => { scroll = 0; },
    scrollBy: (px) => { scroll = Math.min(scroll + px, Math.max(0, view().length * itemPx - viewport)); },
    scrollHeight: () => view().length * itemPx,
    viewportHeight: () => viewport,
    atBottom: () => scroll + viewport >= view().length * itemPx - 4,
    sleep: async () => {}, rand: (a) => a, onProgress: () => {}, isCancelled: () => false,
    expand: (click) => {
      const g = at().find((i) => 'gap' in i);
      if (!g) return { found: 0, clicked: false };
      if (click) { opened[g.gap] = true; clicks++; return { found: 1, clicked: true }; }
      return { found: 1, clicked: false };
    },
  };
  const r = await Scanner.run(env, { ...TIMED, olderThanMs: boundaryAfter(60) });
  assert.equal(clicks, 2);
  assert.equal(r.gapUnresolved, 0);
  assert.equal(r.reason, 'time_boundary');
  assert.deepEqual(ids(r.seq), ids(full.slice(0, 80)));
});


// ---------- parada pela fronteira ----------
test('para após 20 originais consecutivos antes da fronteira, sem limite de passos', async () => {
  const feed = timed(120);                                                       // 20 h de feed
  const boundary = T0 - 5 * H;                                                  // até 5 h atrás: 31 posts mais novos (0..30)
  const r = await Scanner.run(fakeEnv(feed, { win: 6 }), { ...TIMED, olderThanMs: boundary });
  assert.equal(r.reason, 'time_boundary');
  assert.equal(r.boundaryReached, true);                                             // chegou à fronteira: sem lacuna
  assert.equal(r.seq.filter((i) => createdMs(i) >= boundary).length, 31);        // todos até a fronteira (inclusive o exato)
  assert.equal(r.seq.length, 31 + 20);                                           // e exatamente 20 mais velhos: nem 19, nem 21
  assert.equal(r.olderRun, 20);
});

test('19 antigos seguidos não bastam (continua até o fim do feed)', async () => {
  const feed = timed(31 + 19);
  const r = await Scanner.run(fakeEnv(feed, { win: 6 }), { ...TIMED, olderThanMs: T0 - 5 * H });
  assert.equal(r.reason, 'end');
  assert.equal(r.boundaryReached, false);
  assert.equal(r.olderRun, 19);
});

test('um original novo no meio zera a sequência', async () => {
  const feed = timed(120);
  const boundary = T0 - 5 * H;                                                   // itens 0..30 novos, 31.. velhos
  const fresh1 = idAt(T0 - 65 * 60000);                                            // original NOVO escondido entre os velhos (índice 45)
  feed[45] = { ...feed[45], id: fresh1, key: fresh1 + '|' };
  const r = await Scanner.run(fakeEnv(feed, { win: 6 }), { ...TIMED, olderThanMs: boundary });
  assert.equal(r.reason, 'time_boundary');
  // velhos 31..44 (14) zerados pelo 45; a sequência de 20 só fecha em 46..65
  assert.equal(r.seq.length, 66);
  assert.ok(r.seq.some((i) => i.id === feed[65].id) && !r.seq.some((i) => i.id === feed[66].id));
});

test('repost e fixado são ignorados (não contam e não quebram a sequência)', async () => {
  const feed = timed(120, { 40: 'zeca', 45: 'zeca', 50: 'zeca' });               // reposts no meio dos velhos
  feed[42].pinned = true;                                                        // e um fixado
  const boundary = T0 - 5 * H;
  const r = await Scanner.run(fakeEnv(feed, { win: 6 }), { ...TIMED, olderThanMs: boundary });
  assert.equal(r.reason, 'time_boundary');
  // 31 novos + 4 ignorados nos índices 40,42,45,50 + 20 originais velhos: fecha no 20º original velho (índice 54)
  assert.equal(r.ignored, 4);
  assert.ok(r.seq.some((i) => i.id === feed[54].id) && !r.seq.some((i) => i.id === feed[55].id));
  // reposts e fixado continuam sendo coletados
  assert.ok(r.seq.some((i) => i.id === feed[40].id && i.reposter === 'zeca'));
});

test('repost de ID recente no meio dos velhos não zera a sequência', async () => {
  const feed = timed(120);
  const recent = idAt(T0);                                                       // o ID do original repostado é recente
  feed[40] = { id: recent, author: 'b', reposter: 'zeca', pinned: false, key: recent + '|zeca' };
  const r = await Scanner.run(fakeEnv(feed, { win: 6 }), { ...TIMED, olderThanMs: T0 - 5 * H });
  assert.equal(r.reason, 'time_boundary');
  assert.equal(r.ignored, 1);
  assert.equal(r.seq.length, 31 + 20 + 1);                                       // o repost não conta: um velho a mais
});

test('promovidos não são coletados, não contam e não quebram a sequência', async () => {
  const feed = timed(120);
  const promo = idAt(T0);                                                        // anúncio com ID recente no meio dos velhos
  for (const at of [35, 36, 50]) feed[at] = { id: promo + at, author: 'ad', reposter: null, pinned: false, promoted: true, key: promo + at + '|' };
  const r = await Scanner.run(fakeEnv(feed, { win: 6 }), { ...TIMED, olderThanMs: T0 - 5 * H });
  assert.equal(r.reason, 'time_boundary');
  assert.equal(r.promoted, 3);
  assert.ok(r.seq.every((i) => !i.promoted));
  assert.equal(r.seq.length, 31 + 20);                                           // 20 velhos reais; os anúncios ficaram de fora
  // sem dropPromoted , o anúncio seria tratado como um post comum
  const normal = await Scanner.run(fakeEnv(feed, { win: 6 }), { ...TIMED, dropPromoted: false, olderThanMs: T0 - 5 * H });
  assert.equal(normal.seq.filter((i) => i.promoted).length, 3);
});

test('onStep informa vistos, novos do lote, sequência, ignorados e promovidos a cada leitura', async () => {
  const feed = timed(60, { 3: 'zeca' });
  const steps = [];
  const env = fakeEnv(feed, { win: 6 });
  env.onStep = (s) => steps.push(s);
  const r = await Scanner.run(env, { ...TIMED, olderThanMs: T0 - 1 * H });   // novos: 0..6 (7); velhos a partir de 7
  assert.equal(r.reason, 'time_boundary');
  assert.ok(steps.length >= 2);
  assert.equal(steps[0].seen, 6);
  assert.equal(steps[0].batchNew, 6);
  assert.equal(steps.reduce((a, s) => a + s.batchNew, 0), r.seq.length);
  const last = steps[steps.length - 1];
  assert.equal(last.olderRun, 20);
  assert.equal(last.ignored, 1);
  assert.equal(last.promoted, 0);
});

test('limite de tempo (maxMs) e fim do feed encerram sem âncora', async () => {
  const feed = timed(20);
  const end = await Scanner.run(fakeEnv(feed, { win: 6 }), { ...TIMED, olderThanMs: T0 - 99 * H });
  assert.equal(end.reason, 'end');
  assert.equal(end.boundaryReached, false);                                          // sem fronteira: pode haver lacuna
  const env = fakeEnv(timed(500), { win: 6 });
  env.sleep = async () => { await new Promise((r) => setTimeout(r, 2)); };
  const timeout = await Scanner.run(env, { ...TIMED, olderThanMs: T0 - 999 * H, maxMs: 30 });
  assert.equal(timeout.reason, 'max_time');
});

test('teto maxCollect encerra antes da fronteira', async () => {
  const r = await Scanner.run(fakeEnv(timed(300), { win: 6 }), { ...TIMED, olderThanMs: T0 - 999 * H, maxCollect: 80 });
  assert.equal(r.reason, 'max_collect');
});

test('busca normal sem teto (maxCollect Infinity, maxMs 0) só para no fim do feed', async () => {
  const r = await Scanner.run(fakeEnv(timed(300), { win: 6 }), { ...TIMED, olderThanMs: T0 - 999 * H, maxCollect: Infinity, maxMs: 0 });
  assert.equal(r.reason, 'end');
  assert.ok(r.seq.length > 80);
});

test('não seguidos: post original de autor fora da lista é descartado e não conta nem quebra a sequência', async () => {
  const feed = timed(120);
  const ad = idAt(T0);
  for (const at of [35, 36, 50]) feed[at] = { id: ad + at, author: 'Anunciante', reposter: null, pinned: false, key: ad + at + '|' };
  const r = await Scanner.run(fakeEnv(feed, { win: 6 }), { ...TIMED, followed: new Set(['a']), olderThanMs: T0 - 5 * H });
  assert.equal(r.reason, 'time_boundary');
  assert.equal(r.notFollowed, 3);
  assert.ok(r.seq.every((i) => i.author === 'a'));
  assert.equal(r.seq.length, 31 + 20);
});

test('não seguidos: repost feito por conta seguida é coletado mesmo com autor original fora da lista; post de seguido (caixa diferente) também', async () => {
  const feed = timed(60);
  const id = idAt(T0);
  feed[3] = { id, author: 'Outro', reposter: 'zeca', pinned: false, key: id + '|zeca' };
  feed[4] = { id: id + '9', author: 'A', reposter: null, pinned: false, key: id + '9|' };
  const r = await Scanner.run(fakeEnv(feed, { win: 6 }), { ...TIMED, followed: new Set(['a']), olderThanMs: T0 - 1 * H });
  assert.equal(r.notFollowed, 0);
  assert.ok(r.seq.some((i) => i.reposter === 'zeca'));
  assert.ok(r.seq.some((i) => i.author === 'A'));
});

test('não seguidos: lista vazia ou ausente (falha) = sem filtro', async () => {
  const feed = timed(60);
  feed[5] = { id: idAt(T0) + '1', author: 'x', reposter: null, pinned: false, key: 'x5|' };
  for (const followed of [null, new Set()]) {
    const r = await Scanner.run(fakeEnv(feed, { win: 6 }), { ...TIMED, followed, olderThanMs: T0 - 1 * H });
    assert.equal(r.notFollowed, 0);
    assert.ok(r.seq.some((i) => i.author === 'x'));
  }
});
