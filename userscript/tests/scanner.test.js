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
const keys = (items) => items.map((i) => i.key);
const fresh = (r) => r.seq.filter((i) => !i.known);
const ids = (items) => items.map((i) => i.id);

const OPTS = { stepDelayMs: [0, 0], settleMs: 0, pollMs: 0 };

test('para depois de 5 itens conhecidos seguidos e devolve os novos, do mais novo ao mais antigo', async () => {
  const feed = mk(60);
  const r = await Scanner.run(fakeEnv(feed, { win: 6 }), OPTS, keys(feed.slice(30, 40))); // conhecidos: índices 30..39
  assert.equal(r.anchorFound, true);
  assert.equal(r.reason, 'anchor');
  assert.deepEqual(ids(fresh(r)), ids(feed.slice(0, 30)));
  assert.deepEqual(ids(r.seq.filter((i) => i.known)), ids(feed.slice(30, 40))); // contexto: as 10 âncoras vistas
});

test('REGRESSÃO: um item conhecido ACIMA de itens novos (conversa que subiu no feed) não encerra a busca', async () => {
  // índices 0..9 novos | 10 conhecido (o "703") | 11..15 novos (os que estavam ausentes) | 16..25 conhecidos
  const feed = mk(40);
  const known = [feed[10], ...feed.slice(16, 26)];
  const r = await Scanner.run(fakeEnv(feed, { win: 6 }), OPTS, keys(known));
  assert.equal(r.anchorFound, true);
  assert.deepEqual(ids(fresh(r)), ids([...feed.slice(0, 10), ...feed.slice(11, 16)]));
});

test('âncoras já na primeira tela: nada novo, só as conhecidas de contexto', async () => {
  const feed = mk(20);
  const r = await Scanner.run(fakeEnv(feed), OPTS, keys(feed.slice(0, 8)));
  assert.equal(r.anchorFound, true);
  assert.equal(fresh(r).length, 0);
  assert.equal(r.seq.length, 8);
});

test('com poucas âncoras (menos que o limite), basta a quantidade delas', async () => {
  const feed = mk(30);
  const r = await Scanner.run(fakeEnv(feed), OPTS, keys(feed.slice(10, 12))); // só 2 conhecidos
  assert.equal(r.anchorFound, true);
  assert.deepEqual(ids(fresh(r)), ids(feed.slice(0, 10)));
});

test('âncora considera o reposter (mesmo post, outra aparição, não é conhecida)', async () => {
  const feed = mk(30, { 990: 'ana' });
  const semRepost = await Scanner.run(fakeEnv(feed), OPTS, ['990|', '989|', '988|', '987|', '986|']);
  assert.equal(semRepost.seq.find((i) => i.id === '990').known, false);
  const comRepost = await Scanner.run(fakeEnv(feed), OPTS, ['990|ana', '989|', '988|', '987|', '986|']);
  assert.equal(comRepost.anchorFound, true);
  assert.deepEqual(ids(fresh(comRepost)), ids(feed.slice(0, 10)));
});

test('sem âncoras (primeira carga): para em initialBackfill', async () => {
  const r = await Scanner.run(fakeEnv(mk(200)), { ...OPTS, initialBackfill: 20 }, []);
  assert.equal(r.reason, 'backfill');
  assert.ok(fresh(r).length >= 20 && fresh(r).length < 40);
});

test('âncora que não existe: percorre até o fim e sinaliza anchorFound=false', async () => {
  const r = await Scanner.run(fakeEnv(mk(30)), OPTS, ['1|']);
  assert.equal(r.anchorFound, false);
  assert.equal(r.reason, 'end');
  assert.equal(fresh(r).length, 30);
});

test('não perde itens quando a rolagem pula (janela maior que o passo)', async () => {
  const feed = mk(40);
  const r = await Scanner.run(fakeEnv(feed, { win: 8, viewport: 600 }), OPTS, keys(feed.slice(30, 40)));
  assert.deepEqual(ids(fresh(r)), ids(feed.slice(0, 30)));
});

test('X lento para desenhar: espera os itens aparecerem em vez de pular', async () => {
  const feed = mk(40);
  const r = await Scanner.run(fakeEnv(feed, { win: 6, lag: 2 }), { ...OPTS, settlePolls: 4 }, keys(feed.slice(30, 40)));
  assert.deepEqual(ids(fresh(r)), ids(feed.slice(0, 30)));
  assert.equal(new Set(ids(r.seq)).size, r.seq.length);
});

test('limites maxSteps e maxCollect', async () => {
  const a = await Scanner.run(fakeEnv(mk(500)), { ...OPTS, maxSteps: 3 }, ['1|']);
  assert.equal(a.reason, 'max_steps');
  const b = await Scanner.run(fakeEnv(mk(500)), { ...OPTS, maxCollect: 15 }, ['1|']);
  assert.equal(b.reason, 'max_collect');
});

test('cancelamento interrompe a busca', async () => {
  const r = await Scanner.run(fakeEnv(mk(500), { cancelAt: 2 }), OPTS, ['1|']);
  assert.equal(r.reason, 'cancelled');
});

test('itens repetidos no DOM entre passos não duplicam', async () => {
  const feed = mk(25);
  const r = await Scanner.run(fakeEnv(feed, { win: 10 }), OPTS, keys(feed.slice(20, 25)));
  const all = ids(r.seq);
  assert.equal(new Set(all).size, all.length);
});

test('feed vazio termina por "end" sem travar', async () => {
  const r = await Scanner.run(fakeEnv([]), OPTS, ['1|']);
  assert.equal(r.reason, 'end');
  assert.equal(r.seq.length, 0);
});

test('REGRESSÃO (banco real): sequência longa de conhecidos no topo e posts ausentes bem abaixo', async () => {
  // 0..1 novos | 2..17 conhecidos (16) | 18 conhecido solto | 19..24 AUSENTES | 25..30 conhecidos
  const feed = mk(40);
  const known = [...feed.slice(2, 19), ...feed.slice(25, 31)];
  const r = await Scanner.run(fakeEnv(feed, { win: 6 }), OPTS, keys(known));
  assert.equal(r.anchorFound, true);
  assert.deepEqual(ids(fresh(r)), ids([...feed.slice(0, 2), ...feed.slice(19, 25)]));
});

test('minKnown limita a profundidade: com poucas âncoras a busca termina logo', async () => {
  const feed = mk(60);
  const r = await Scanner.run(fakeEnv(feed), { ...OPTS, minKnown: 25 }, keys(feed.slice(3, 8))); // 5 âncoras
  assert.equal(r.seq.length, 8);
});

test('varredura profunda: minKnown alto continua além dos primeiros conhecidos', async () => {
  const feed = mk(60);
  const known = keys(feed.slice(0, 40));
  const r = await Scanner.run(fakeEnv(feed), { ...OPTS, minKnown: 40 }, known);
  assert.equal(r.seq.length, 40);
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
  const r = await Scanner.run(env, { ...OPTS, settlePolls: 4 }, ['1|']);   // âncora inexistente: lê tudo
  assert.equal(fresh(r).length, 40);
  assert.equal(r.reason, 'end');
});

// ---- lacunas "Mostrar mais" no meio do feed ----
function gapEnv({ win = 6, itemPx = 100, viewport = 500 } = {}) {
  const full = mk(40);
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
  const r = await Scanner.run(env, OPTS, keys(full.slice(30, 40)));
  assert.equal(env.log().clicks, 1);
  assert.equal(r.expanded, 1);
  assert.equal(r.gapUnresolved, 0);
  assert.equal(r.anchorFound, true);
  assert.deepEqual(ids(fresh(r)), ids(full.slice(0, 30)));      // inclui os 10..29 que estavam escondidos
});

test('sem o gancho de expansão, os posts escondidos seriam pulados (por que o gancho existe)', async () => {
  const { env, full } = gapEnv();
  delete env.expand;
  const r = await Scanner.run(env, OPTS, keys(full.slice(30, 40)));
  assert.deepEqual(ids(fresh(r)), ids(full.slice(0, 10)));
});

test('limite de cliques: lacuna não aberta fica registrada como pendente', async () => {
  const { env, full } = gapEnv();
  const r = await Scanner.run(env, { ...OPTS, maxExpand: 0 }, keys(full.slice(30, 40)));
  assert.equal(env.log().clicks, 0);
  assert.ok(r.gapUnresolved >= 1);
});

test('"Ver novos posts" do topo é clicado antes de começar', async () => {
  const { env, full } = gapEnv();
  await Scanner.run(env, OPTS, keys(full.slice(30, 40)));
  assert.equal(env.log().topClicks, 1);
});

test('duas lacunas no feed são abertas uma a uma e nada fica de fora', async () => {
  const full = mk(80);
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
  const r = await Scanner.run(env, OPTS, keys(full.slice(60, 70)));
  assert.equal(clicks, 2);
  assert.equal(r.gapUnresolved, 0);
  assert.deepEqual(ids(fresh(r)), ids(full.slice(0, 60)));
});


// ---------- busca profunda: fronteira de tempo ----------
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
const DEEP = { ...OPTS, maxSteps: 1e9, ignoreAnchor: true, olderRun: 20, dropPromoted: true };
const createdMs = (i) => Number(BigInt(i.id) >> 22n) + 1288834974657;

test('profunda: para após 20 originais consecutivos antes da fronteira, sem limite de passos', async () => {
  const feed = timed(120);                                                       // 20 h de feed
  const boundary = T0 - 5 * H;                                                  // até 5 h atrás: 31 posts mais novos (0..30)
  const r = await Scanner.run(fakeEnv(feed, { win: 6 }), { ...DEEP, olderThanMs: boundary }, []);
  assert.equal(r.reason, 'time_boundary');
  assert.equal(r.anchorFound, true);                                             // chegou à fronteira: sem lacuna
  assert.equal(r.seq.filter((i) => createdMs(i) >= boundary).length, 31);        // todos até a fronteira (inclusive o exato)
  assert.equal(r.seq.length, 31 + 20);                                           // e exatamente 20 mais velhos: nem 19, nem 21
  assert.equal(r.olderRun, 20);
});

test('profunda: 19 antigos seguidos não bastam (continua até o fim do feed)', async () => {
  const feed = timed(31 + 19);
  const r = await Scanner.run(fakeEnv(feed, { win: 6 }), { ...DEEP, olderThanMs: T0 - 5 * H }, []);
  assert.equal(r.reason, 'end');
  assert.equal(r.anchorFound, false);
  assert.equal(r.olderRun, 19);
});

test('profunda: um original novo no meio zera a sequência', async () => {
  const feed = timed(120);
  const boundary = T0 - 5 * H;                                                   // itens 0..30 novos, 31.. velhos
  const fresh1 = idAt(T0 - 65 * 60000);                                            // original NOVO escondido entre os velhos (índice 45)
  feed[45] = { ...feed[45], id: fresh1, key: fresh1 + '|' };
  const r = await Scanner.run(fakeEnv(feed, { win: 6 }), { ...DEEP, olderThanMs: boundary }, []);
  assert.equal(r.reason, 'time_boundary');
  // velhos 31..44 (14) zerados pelo 45; a sequência de 20 só fecha em 46..65
  assert.equal(r.seq.length, 66);
  assert.ok(r.seq.some((i) => i.id === feed[65].id) && !r.seq.some((i) => i.id === feed[66].id));
});

test('profunda: repost e fixado são ignorados (não contam e não quebram a sequência)', async () => {
  const feed = timed(120, { 40: 'zeca', 45: 'zeca', 50: 'zeca' });               // reposts no meio dos velhos
  feed[42].pinned = true;                                                        // e um fixado
  const boundary = T0 - 5 * H;
  const r = await Scanner.run(fakeEnv(feed, { win: 6 }), { ...DEEP, olderThanMs: boundary }, []);
  assert.equal(r.reason, 'time_boundary');
  // 31 novos + 4 ignorados nos índices 40,42,45,50 + 20 originais velhos: fecha no 20º original velho (índice 54)
  assert.equal(r.ignored, 4);
  assert.ok(r.seq.some((i) => i.id === feed[54].id) && !r.seq.some((i) => i.id === feed[55].id));
  // reposts e fixado continuam sendo coletados
  assert.ok(r.seq.some((i) => i.id === feed[40].id && i.reposter === 'zeca'));
});

test('profunda: repost de ID recente no meio dos velhos não zera a sequência', async () => {
  const feed = timed(120);
  const recent = idAt(T0);                                                       // o ID do original repostado é recente
  feed[40] = { id: recent, author: 'b', reposter: 'zeca', pinned: false, key: recent + '|zeca' };
  const r = await Scanner.run(fakeEnv(feed, { win: 6 }), { ...DEEP, olderThanMs: T0 - 5 * H }, []);
  assert.equal(r.reason, 'time_boundary');
  assert.equal(r.ignored, 1);
  assert.equal(r.seq.length, 31 + 20 + 1);                                       // o repost não conta: um velho a mais
});

test('profunda: promovidos não são coletados, não contam e não quebram a sequência', async () => {
  const feed = timed(120);
  const promo = idAt(T0);                                                        // anúncio com ID recente no meio dos velhos
  for (const at of [35, 36, 50]) feed[at] = { id: promo + at, author: 'ad', reposter: null, pinned: false, promoted: true, key: promo + at + '|' };
  const r = await Scanner.run(fakeEnv(feed, { win: 6 }), { ...DEEP, olderThanMs: T0 - 5 * H }, []);
  assert.equal(r.reason, 'time_boundary');
  assert.equal(r.promoted, 3);
  assert.ok(r.seq.every((i) => !i.promoted));
  assert.equal(r.seq.length, 31 + 20);                                           // 20 velhos reais; os anúncios ficaram de fora
  // sem dropPromoted (busca normal), o anúncio seria tratado como um post comum
  const normal = await Scanner.run(fakeEnv(feed, { win: 6 }), { ...DEEP, dropPromoted: false, olderThanMs: T0 - 5 * H }, []);
  assert.equal(normal.seq.filter((i) => i.promoted).length, 3);
});

test('profunda: itens conhecidos não encerram a busca (ignoreAnchor); só a fronteira', async () => {
  const feed = timed(120);
  const known = keys(feed.slice(0, 60));                                         // 60 conhecidos seguidos (isso pararia a normal)
  const r = await Scanner.run(fakeEnv(feed, { win: 6 }), { ...DEEP, olderThanMs: T0 - 9 * H }, known);
  assert.equal(r.reason, 'time_boundary');
  assert.ok(r.seq.length > 54);                                                  // passou dos conhecidos até a fronteira
  const normal = await Scanner.run(fakeEnv(feed, { win: 6 }), OPTS, known);
  assert.equal(normal.reason, 'anchor');                                         // a normal continua parando pela âncora
});

test('profunda: onStep informa vistos, novos do lote, sequência, ignorados e promovidos a cada leitura', async () => {
  const feed = timed(60, { 3: 'zeca' });
  const steps = [];
  const env = fakeEnv(feed, { win: 6 });
  env.onStep = (s) => steps.push(s);
  const r = await Scanner.run(env, { ...DEEP, olderThanMs: T0 - 1 * H }, []);   // novos: 0..6 (7); velhos a partir de 7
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

test('profunda: limite de tempo (maxMs) e fim do feed encerram sem âncora', async () => {
  const feed = timed(20);
  const end = await Scanner.run(fakeEnv(feed, { win: 6 }), { ...DEEP, olderThanMs: T0 - 99 * H }, []);
  assert.equal(end.reason, 'end');
  assert.equal(end.anchorFound, false);                                          // sem fronteira: pode haver lacuna
  const env = fakeEnv(timed(500), { win: 6 });
  env.sleep = async () => { await new Promise((r) => setTimeout(r, 2)); };
  const timeout = await Scanner.run(env, { ...DEEP, olderThanMs: T0 - 999 * H, maxMs: 30 }, []);
  assert.equal(timeout.reason, 'max_time');
});

test('profunda: teto maxCollect encerra antes da fronteira', async () => {
  const r = await Scanner.run(fakeEnv(timed(300), { win: 6 }), { ...DEEP, olderThanMs: T0 - 999 * H, maxCollect: 80 }, []);
  assert.equal(r.reason, 'max_collect');
});
