import { buyLabel, couponButtonLabel, couponLines, originalPriceText } from '../utils/embed.js';
import { instagramCaption, instagramImageUrl } from './instagram.js';

/**
 * Redes sociais pelo Composio (composio.dev): o bot chama as ações do Composio com a chave da sua
 * conta de lá, e o Composio posta pelas contas que você conectou no painel dele. Assim não é preciso
 * criar app nem pedir acesso à API de cada rede. Cada rede é um destino separado: se uma falhar,
 * as outras (e o Discord, Telegram etc.) seguem normalmente.
 *
 * Usa a API REST (POST /api/v3.1/tools/execute/{ação}) em vez do SDK @composio/core, que traz
 * dependências pesadas (OpenAI, Pusher…) para um bot que roda num mini PC.
 */
export const COMPOSIO_API = 'https://backend.composio.dev/api/v3.1';

/** [id, nome no painel, toolkit do Composio, aceita cupom (só texto)] */
export const COMPOSIO_NETWORKS = [
  ['x', 'X (Twitter)', 'twitter', true],
  ['facebook', 'Página do Facebook', 'facebook', false],
  ['threads', 'Threads', 'threads', true],
  ['linkedin', 'LinkedIn', 'linkedin', true],
  ['pinterest', 'Pinterest', 'pinterest', false],
  ['reddit', 'Reddit', 'reddit', false],
  ['instagram', 'Instagram', 'instagram', false]
];
const BY_ID = new Map(COMPOSIO_NETWORKS.map(([id, label, toolkit, coupons]) => [id, { id, label, toolkit, coupons }]));

/** Nome do destino nas mensagens e no painel ("X", "Facebook"…). */
const DESTINATION = { x: 'X', facebook: 'Facebook', threads: 'Threads', linkedin: 'LinkedIn', pinterest: 'Pinterest', reddit: 'Reddit', instagram: 'Instagram (Composio)' };
export const composioDestination = (network) => DESTINATION[network] ?? network;

/** Configuração extra que cada rede precisa além da conta conectada no Composio. */
const REQUIRED = {
  facebook: ['COMPOSIO_FACEBOOK_PAGE_ID', 'ID da Página do Facebook'],
  linkedin: ['COMPOSIO_LINKEDIN_AUTHOR', 'autor do LinkedIn (urn:li:person:… ou urn:li:organization:…)'],
  pinterest: ['COMPOSIO_PINTEREST_BOARD_ID', 'ID da pasta do Pinterest'],
  reddit: ['COMPOSIO_REDDIT_SUBREDDIT', 'subreddit']
};

export const composioConfigured = (env = process.env) => Boolean(env.COMPOSIO_API_KEY && env.COMPOSIO_USER_ID);
export const composioEnabled = (env = process.env) => env.POST_COMPOSIO === 'true' && composioConfigured(env);

/** Redes escolhidas (COMPOSIO_REDES=x,threads,…), sem repetidas nem desconhecidas. */
export function composioNetworks(env = process.env) {
  return [...new Set(String(env.COMPOSIO_REDES ?? '').split(',').map((item) => item.trim().toLowerCase()).filter((item) => BY_ID.has(item)))];
}

/** O que falta configurar para a rede (texto) ou null se está pronta. */
export function composioMissing(network, env = process.env) {
  const [key, label] = REQUIRED[network] ?? [];
  if (key && !env[key]?.trim()) return `falta o ${label}`;
  // O Instagram próprio do bot (token da Meta) já posta; postar de novo pelo Composio duplicaria o post.
  if (network === 'instagram' && env.POST_INSTAGRAM === 'true') return 'o Instagram já está ligado pela API própria do bot (página Instagram)';
  return null;
}

const skip = (message) => Object.assign(new Error(message), { skipped: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const timeoutMs = (env) => Number(env.REQUEST_TIMEOUT_MS || 15000);

/**
 * Executa uma ação do Composio. Postar não é repetido em erro de rede ou 5xx (o post pode ter saído
 * e repetir duplicaria); só quando o Composio pede para esperar (429), e uma vez.
 */
export async function executeComposio(slug, args, { env = process.env, wait = sleep } = {}) {
  const request = () => fetch(`${COMPOSIO_API}/tools/execute/${slug}`, {
    method: 'POST',
    headers: { 'x-api-key': env.COMPOSIO_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ user_id: env.COMPOSIO_USER_ID, arguments: args }),
    signal: AbortSignal.timeout(Math.max(timeoutMs(env), 60000))
  });
  let response = await request();
  if (response.status === 429) {
    await wait(Number(response.headers.get('retry-after')) * 1000 || 5000);
    response = await request();
  }
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${errorText(body) || 'erro do Composio'}`);
  if (body.successful === false) throw new Error(errorText(body) || 'a ação falhou');
  return body.data ?? {};
}

const errorText = (body) => {
  const error = body?.error;
  const text = typeof error === 'string' ? error : error?.message || body?.message;
  return text ? String(text).slice(0, 300) : '';
};

// ---------- textos ----------

const headerText = (product, env) => product.header ?? (env.POST_HEADER?.trim() || '🚨 PROMOÇÃO ENCONTRADA!');

/** "De R$ 399,90 por R$ 299,90 · 25% OFF" */
function priceLine(product) {
  const original = originalPriceText(product);
  const parts = [`${original ? `De ${original} por ` : ''}💰 ${product.price}`];
  if (product.discount) parts.push(`🏷️ ${product.discount}% OFF`);
  return parts.join('  ·  ');
}

function detailLines(product) {
  const lines = [priceLine(product)];
  if (product.rating) lines.push(`⭐ ${product.rating.toFixed(1)}  ·  ${Number(product.sales || 0).toLocaleString('pt-BR')} vendidos`);
  if (product.freeShipping) lines.push('🚚 Frete grátis');
  return lines;
}

const cut = (text, max) => (text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`);

/** Encaixa o título no limite, cortando só ele: build(título) → texto; size(texto) → tamanho. */
function fit(title, build, max, size = (text) => text.length) {
  let text = build(title);
  let room = title.length;
  while (size(text) > max && room > 10) {
    room -= Math.max(1, size(text) - max);
    text = build(cut(title, room));
  }
  return text;
}

/** Texto simples com link no fim (Facebook, Threads, LinkedIn, X). */
export function offerText(product, { env = process.env, details = true } = {}) {
  return (title) => [headerText(product, env), title, details ? detailLines(product).join('\n') : priceLine(product), `🛒 ${buyLabel(product)}:\n${product.affiliateUrl}`]
    .filter(Boolean).join('\n\n');
}

function couponText(coupon, env) {
  const header = env.COUPON_HEADER?.trim() || '🎟️ CUPOM DE DESCONTO!';
  return (title) => [header, title, couponLines(coupon, { code: (code) => code }).join('\n'), `🎟️ ${couponButtonLabel(coupon)}:\n${coupon.affiliateUrl}`]
    .filter(Boolean).join('\n\n');
}

/**
 * Tamanho que o X conta: link = 23, letras latinas = 1, emoji e outros = 2.
 * (Regra de "weighted length" do X: faixas 0-4351, 8192-8205, 8208-8223 e 8242-8247 valem 1.)
 */
export function xLength(text) {
  let total = 0;
  const withoutUrls = text.replace(/https?:\/\/\S+/g, () => { total += 23; return ''; });
  for (const char of withoutUrls) {
    const code = char.codePointAt(0);
    const light = code <= 4351 || (code >= 8192 && code <= 8205) || (code >= 8208 && code <= 8223) || (code >= 8242 && code <= 8247);
    total += light ? 1 : 2;
  }
  return total;
}

const utf8Length = (text) => Buffer.byteLength(text, 'utf8');

/** O LinkedIn trata ( ) [ ] { } < > @ | ~ _ * # \ como marcação no texto do post; escapar evita cortes. */
export const linkedinEscape = (text) => text.replace(/[\\|{}@[\]()<>#*_~]/g, '\\$&');

// ---------- envio por rede ----------

const SENDERS = {
  async x(product, { env }) {
    const text = fit(product.title, offerText(product, { env, details: false }), 280, xLength);
    return executeComposio('TWITTER_CREATION_OF_A_POST', { text }, { env });
  },
  async facebook(product, { env }) {
    const message = offerText(product, { env })(product.title);
    // A ação de post com foto exige imagem; sem ela a oferta não vai para o Facebook.
    if (!product.image) throw skip('oferta sem foto');
    return executeComposio('FACEBOOK_CREATE_PHOTO_POST', { page_id: env.COMPOSIO_FACEBOOK_PAGE_ID.trim(), url: product.image, message, published: true }, { env });
  },
  async threads(product, { env }) {
    const text = fit(product.title, offerText(product, { env, details: false }), 500, utf8Length);
    const args = product.image ? { media_type: 'IMAGE', image_url: instagramImageUrl(product.image), text } : { media_type: 'TEXT', text };
    return executeComposio('THREADS_CREATE_AND_SHARE_POST', args, { env });
  },
  async linkedin(product, { env }) {
    const commentary = linkedinEscape(fit(product.title, offerText(product, { env }), 2800));
    return executeComposio('LINKEDIN_CREATE_LINKED_IN_POST', {
      author: env.COMPOSIO_LINKEDIN_AUTHOR.trim(), commentary, visibility: 'PUBLIC', lifecycleState: 'PUBLISHED'
    }, { env });
  },
  async pinterest(product, { env }) {
    if (!product.image) throw skip('oferta sem foto');
    return executeComposio('PINTEREST_CREATE_PIN', {
      board_id: env.COMPOSIO_PINTEREST_BOARD_ID.trim(),
      media_source: { source_type: 'image_url', url: instagramImageUrl(product.image) },
      link: product.affiliateUrl,
      title: cut(product.title, 100),
      description: cut([detailLines(product).join('\n'), buyLabel(product)].join('\n\n'), 800),
      alt_text: cut(product.title, 500)
    }, { env });
  },
  async reddit(product, { env }) {
    const price = [product.price, product.discount ? `${product.discount}% OFF` : ''].filter(Boolean).join(' · ');
    const suffix = ` | ${price} (${product.platformLabel})`;
    return executeComposio('REDDIT_CREATE_REDDIT_POST', {
      subreddit: env.COMPOSIO_REDDIT_SUBREDDIT.trim().replace(/^\/?r\//i, ''),
      kind: 'link', url: product.affiliateUrl, title: `${cut(product.title, 300 - suffix.length)}${suffix}`
    }, { env });
  },
  async instagram(product, { env, store }) {
    if (!product.image) throw skip('oferta sem foto');
    const limit = Number(env.INSTAGRAM_MAX_PER_DAY || 10);
    if (store && store.countInstagramPostsSince(new Date(Date.now() - 24 * 60 * 60 * 1000)) >= limit) throw skip(`limite de ${limit} posts por dia atingido`);
    // Sem a API própria não há o "comente e receba no direct", então a chamada é configurável.
    const cta = env.COMPOSIO_INSTAGRAM_CTA?.trim() || '🔗 Link na bio';
    // A ação do Composio pede as hashtags codificadas (# vira %23).
    const caption = instagramCaption(product, { env, cta }).replace(/#/g, '%23');
    const container = await executeComposio('INSTAGRAM_POST_IG_USER_MEDIA', { ig_user_id: 'me', image_url: instagramImageUrl(product.image), caption }, { env });
    const creationId = container?.id ?? container?.data?.id;
    if (!creationId) throw new Error('o Composio não devolveu o ID do post');
    const media = await executeComposio('INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH', { ig_user_id: 'me', creation_id: String(creationId) }, { env });
    const mediaId = media?.id ?? media?.data?.id;
    if (mediaId) store?.saveInstagramPost(String(mediaId), product);
    return media;
  }
};

const COUPON_SENDERS = {
  async x(coupon, { env }) {
    return executeComposio('TWITTER_CREATION_OF_A_POST', { text: fit(coupon.title, couponText(coupon, env), 280, xLength) }, { env });
  },
  async threads(coupon, { env }) {
    return executeComposio('THREADS_CREATE_AND_SHARE_POST', { media_type: 'TEXT', text: fit(coupon.title, couponText(coupon, env), 500, utf8Length) }, { env });
  },
  async linkedin(coupon, { env }) {
    return executeComposio('LINKEDIN_CREATE_LINKED_IN_POST', {
      author: env.COMPOSIO_LINKEDIN_AUTHOR.trim(), commentary: linkedinEscape(fit(coupon.title, couponText(coupon, env), 2800)),
      visibility: 'PUBLIC', lifecycleState: 'PUBLISHED'
    }, { env });
  }
};

async function sendTo(network, item, senders, options) {
  const missing = composioMissing(network, options.env);
  if (missing) throw skip(missing);
  try {
    return await senders[network](item, options);
  } catch (error) {
    if (error.skipped) throw error;
    throw new Error(`${composioDestination(network)}: ${error.message}`);
  }
}

/** Remetentes no formato do publishers/index.js: [nome, ligado, enviar]. */
export function composioOfferSenders(product, { store, env = process.env } = {}) {
  if (!composioEnabled(env)) return [];
  return composioNetworks(env).map((network) => [composioDestination(network), true, () => sendTo(network, product, SENDERS, { env, store })]);
}

export function composioCouponSenders(coupon, { env = process.env } = {}) {
  if (!composioEnabled(env)) return [];
  return composioNetworks(env).filter((network) => BY_ID.get(network).coupons)
    .map((network) => [composioDestination(network), true, () => sendTo(network, coupon, COUPON_SENDERS, { env })]);
}

/** Destinos ativos (para o painel e as mensagens): só as redes sem configuração faltando. */
export function composioDestinations({ coupon = false, env = process.env } = {}) {
  if (!composioEnabled(env)) return [];
  return composioNetworks(env).filter((network) => !composioMissing(network, env) && (!coupon || BY_ID.get(network).coupons)).map(composioDestination);
}

/**
 * Confere a chave e quais redes escolhidas têm conta conectada no Composio, sem postar nada.
 * Usa GET /api/v3.1/connected_accounts filtrando pelo seu usuário.
 */
export async function checkComposio(env = process.env) {
  if (!composioConfigured(env)) throw new Error('Preencha a chave de API e o ID de usuário do Composio.');
  const url = new URL(`${COMPOSIO_API}/connected_accounts`);
  url.searchParams.set('user_ids', env.COMPOSIO_USER_ID);
  url.searchParams.set('statuses', 'ACTIVE');
  url.searchParams.set('limit', '100');
  const response = await fetch(url, { headers: { 'x-api-key': env.COMPOSIO_API_KEY }, signal: AbortSignal.timeout(timeoutMs(env)) });
  const body = await response.json().catch(() => ({}));
  if (response.status === 401 || response.status === 403) throw new Error('O Composio recusou a chave de API.');
  if (!response.ok) throw new Error(`Composio: HTTP ${response.status}${errorText(body) ? ` (${errorText(body)})` : ''}`);
  const connected = new Set((body.items ?? []).map((item) => item.toolkit?.slug).filter(Boolean));
  return composioNetworks(env).map((network) => {
    const { label, toolkit } = BY_ID.get(network);
    const problem = !connected.has(toolkit) ? `conecte a conta no Composio (app "${toolkit}") com o mesmo ID de usuário` : composioMissing(network, env);
    return { network, label, ready: !problem, problem };
  });
}
