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
