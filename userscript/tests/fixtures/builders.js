// HTML SINTÉTICO que imita a estrutura conhecida do X (não é captura real).
// Deve ser substituído/complementado por fixtures reais anonimizadas quando houver acesso ao X.
const SECRET = 'TEXTO-SECRETO-DO-POST';

function article({ id, author, reposter, reposterName, repostStyle = 'anchor-wraps', quoted, ad = false, pinned = false, detail = false, text = SECRET }) {
  let ctx = '';
  if (reposter) {
    ctx =
      repostStyle === 'anchor-wraps'
        ? `<a href="/${reposter}" role="link"><span data-testid="socialContext"><span dir="ltr"><span>${reposterName === undefined ? reposter + ' Silva' : reposterName}</span></span> repostou</span></a>`
        : `<div data-testid="socialContext"><a href="/${reposter}"><span>${reposter} reposted</span></a></div>`;
  } else if (pinned) {
    ctx = `<div data-testid="socialContext"><span>Pinned</span></div>`;
  }
  const time = ad
    ? `<span>Ad</span>`
    : detail
    ? `<div><div data-testid="dateRow"><a href="/${author}/status/${id}" role="link"><time datetime="2026-10-03T21:00:00.000Z">11:50 PM · 3 de out de 2026</time></a><span>·</span><a href="/${author}/status/${id}/analytics">60,2 mil Visualizações</a></div></div>`
    : `<a href="/${author}/status/${id}" role="link"><time datetime="2026-10-03T21:00:00.000Z">21:00</time></a>`;
  const q = quoted
    ? `<div role="link"><a href="/${quoted.author}/status/${quoted.id}"><time datetime="2026-10-01T10:00:00.000Z">1 out</time></a></div>`
    : '';
  return `<div data-testid="cellInnerDiv"><article data-testid="tweet" role="article">
    ${ctx}
    <div data-testid="User-Name"><a href="/${author}"><span>${author}</span></a></div>
    ${time}
    <div data-testid="tweetText"><span>${text}</span></div>
    <a href="/${author}/status/${id}/photo/1"><img src="x.png"></a>
    ${q}
  </article></div>`;
}

// Célula da página de Seguindo / sugestões, como no X: botão <id>-follow|unfollow, link do perfil e nome.
function userCell({ handle, name, id = '123', following = true }) {
  return `<div data-testid="UserCell"><a href="/${handle}" role="link"><div dir="ltr"><span>${name}</span></div></a>
    <a href="/${handle}"><div dir="ltr"><span>@${handle}</span></div></a>
    <button data-testid="${id}-${following ? 'unfollow' : 'follow'}"><span><span>${following ? 'Seguindo' : 'Seguir'}</span></span></button></div>`;
}

function page(...articles) {
  return `<!doctype html><html><body><main><div role="tablist"><div role="tab" aria-selected="true">Para você</div><div role="tab" aria-selected="false">Seguindo</div></div>${articles.join('\n')}</main></body></html>`;
}


// ---- Front-end NOVO do X (dez/2026): SEM data-testid. HTML SINTÉTICO que imita o esqueleto medido (sem texto real de posts) ----
// Item de lista: `li[data-index] > div[role=link][data-href] > article`; no post em foco, `div[tabindex=-1] > article`.
// O horário é texto puro no link do post ("11 h" no feed, "10:20 · 9 de dez. de 2026" no foco), sem <time>.
function articleNew({ id, author, reposter, reposterName, pinned = false, focal = false, quoted, withMore = false, ad = false, text = SECRET, index = 0, media = false, video = false }) {
  const act = focal ? ' data-status="active" aria-current="page"' : '';
  let ctx = '';
  if (reposter) ctx = `<div><span aria-hidden="false"></span><a href="/${reposter}"><span dir="ltr"><span>${reposterName === undefined ? reposter + ' Silva' : reposterName}</span></span> repostou</a></div>`;
  else if (pinned) ctx = `<div><span aria-hidden="false"></span><span>Fixado</span></div>`;
  const time = ad
    ? ''
    : focal
    ? `<div><span><a href="/${author}/status/${id}"${act}>10:20 · 9 de dez. de 2026</a></span><span>·</span><a href="/${author}/status/${id}/analytics"><div></div><div>955Visualizações</div></a></div>`
    : `<span><a href="/${author}/status/${id}">11 h</a></span>`;
  const q = quoted
    ? `<div role="link" tabindex="0" data-slot="embedded-tweet-frame"><a tabindex="-1" aria-hidden="true" href="/${quoted.author}/status/${quoted.id}"></a>` +
      `<article><a tabindex="-1" href="/${quoted.author}"><img></a><a href="/${quoted.author}"><div dir="auto">${quoted.author}</div></a>` +
      `<a tabindex="-1" href="/${quoted.author}"><span dir="ltr">@${quoted.author}</span></a><a href="/${quoted.author}/status/${quoted.id}">3 h</a>` +
      `<div dir="auto"><span>${SECRET}-CITADO</span></div>${quoted.video ? '<video></video>' : ''}</article></div>`
    : '';
  const more = withMore ? '<button type="button">Mostrar mais</button>' : '';
  const mediaHtml = video
    ? `<div data-slot="xds-context-menu-trigger"><video></video><button aria-label="Reproduzir"></button></div>`
    : media
    ? `<div data-slot="xds-context-menu-trigger"><a data-engagement-action="media" href="/${author}/status/${id}/photo/1"><img src="x.png"></a></div>`
    : '';
  const body =
    `<article>${ctx}<div><div data-post-avatar="true"><div></div></div>` +
    `<div><div><a tabindex="-1" href="/${author}"${act}><div><img></div></a>` +
    `<div><span><a href="/${author}"${act}><div dir="auto">Nome ${author}</div></a></span>` +
    `<span><a tabindex="-1" href="/${author}"${act}><span dir="ltr">@${author}</span></a></span></div>` +
    `${focal ? '' : time}<button aria-label="Mais"></button></div>` +
    (ad ? '' : `<div dir="auto"><span>${text}</span>${more}</div>`) +
    `${mediaHtml}${q}${focal ? time : ''}</div>` +
    `<div role="group"><div data-engagement-action="reply"><button aria-label="27 Respostas. Responder"></button></div>` +
    `<div data-engagement-action="retweet"><button aria-label="31 reposts. Repost"></button></div>` +
    `<div data-engagement-action="like"><button aria-label="708 curtidas. Curtir"></button></div>` +
    `<a href="/${author}/status/${id}/analytics">955</a>` +
    `<button data-engagement-action="share" aria-label="Compartilhar"></button></div></div></article>`;
  const wrapped = focal
    ? `<div tabindex="-1" data-navigation-stop="">${body}</div>`
    : `<div role="link" tabindex="0" data-navigation-stop="" data-href="/${author}/status/${id}"><a aria-hidden="true" tabindex="-1" href="/${author}/status/${id}"></a>${body}</div>`;
  return `<li data-index="${index}">${wrapped}</li>`;
}

// Página do post/feed no X novo: <main> com a barra do topo (`[data-top-chrome]`), título de seção e `ul` de itens.
function pageNew(...items) {
  return `<!doctype html><html><body><main><div><div data-top-chrome=""><button type="button" aria-label="Voltar"></button><h2>Postar</h2></div>` +
    `<section><h2>Conversa</h2><ul>${items.join('\n')}</ul></section></div></main></body></html>`;
}

module.exports = { article, page, userCell, articleNew, pageNew, SECRET };
