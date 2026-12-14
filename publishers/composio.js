import { createHash } from 'node:crypto';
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

/**
 * Limites padrão por rede: [posts por dia, minutos entre posts]. São conservadores de propósito,
 * bem abaixo dos tetos técnicos (ex.: Instagram 100/dia e Threads 250/dia pela API), porque o que
 * derruba conta de afiliado é parecer spam: volume alto, intervalos fixos e textos repetidos.
 * O Reddit fica em 1 por dia e só posta com a confirmação de que o subreddit é seu.
 */
export const DEFAULT_LIMITS = {
  x: [8, 90], facebook: [5, 120], threads: [8, 90], linkedin: [2, 360], pinterest: [10, 60], reddit: [1, 1440], instagram: [5, 120]
};
const DAY_MS = 24 * 60 * 60 * 1000;
const RECENT_TEXTS = 30;

/** COMPOSIO_LIMITES: uma linha (ou item separado por vírgula) por rede, "x=8/90" = 8 por dia, 90 min entre posts. */
export function composioLimits(env = process.env) {
  const limits = Object.fromEntries(Object.entries(DEFAULT_LIMITS).map(([network, value]) => [network, [...value]]));
  for (const item of String(env.COMPOSIO_LIMITES ?? '').split(/[\n,]/)) {
    const match = item.trim().toLowerCase().match(/^(\w+)\s*=\s*(\d+)\s*\/\s*(\d+)$/);
    if (match && limits[match[1]]) limits[match[1]] = [Number(match[2]), Number(match[3])];
  }
  return limits;
}

/** Variação aleatória do intervalo (0 a 100%), para os posts não saírem em horários certinhos. */
const jitter = (env) => Math.min(Math.max(Number(env.COMPOSIO_VARIACAO_PCT ?? 30), 0), 100) / 100;

// Sem banco (ex.: testes), guarda o histórico na memória.
const memory = new Map();
const settings = (store) => (store?.getSetting ? store : { getSetting: (key) => memory.get(key), setSetting: (key, value) => memory.set(key, value) });
const readJson = (store, key) => { try { return JSON.parse(settings(store).getSetting(key) ?? '[]'); } catch { return []; } };
const textHash = (text) => createHash('sha1').update(text.replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim().toLowerCase()).digest('hex').slice(0, 16);
const clock = (ms) => new Date(ms).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: process.env.TZ || 'America/Sao_Paulo' });

/** Confere limite diário, intervalo mínimo e texto repetido antes de postar. Pula (sem erro) se não pode. */
export function checkComposioGate(network, text, { store, env = process.env, now = Date.now() } = {}) {
  const [perDay] = composioLimits(env)[network];
  const recent = readJson(store, `composio:posts:${network}`).filter((time) => now - time < DAY_MS);
  if (recent.length >= perDay) throw skip(`limite de ${perDay} posts por dia atingido`);
  const next = Number(settings(store).getSetting(`composio:next:${network}`) || 0);
  if (now < next) throw skip(`intervalo mínimo entre posts; próximo liberado às ${clock(next)}`);
  if (text && readJson(store, `composio:texts:${network}`).includes(textHash(text))) throw skip('texto igual a um post recente');
}

/** Registra o post e sorteia quando o próximo fica liberado (intervalo + variação aleatória). */
export function recordComposioPost(network, text, { store, env = process.env, now = Date.now(), random = Math.random } = {}) {
  const [, minutes] = composioLimits(env)[network];
  const db = settings(store);
  const posts = [...readJson(store, `composio:posts:${network}`).filter((time) => now - time < DAY_MS), now];
  db.setSetting(`composio:posts:${network}`, JSON.stringify(posts));
  db.setSetting(`composio:next:${network}`, String(Math.round(now + minutes * 60000 * (1 + random() * jitter(env)))));
  if (text) db.setSetting(`composio:texts:${network}`, JSON.stringify([...readJson(store, `composio:texts:${network}`), textHash(text)].slice(-RECENT_TEXTS)));
}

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
  // O Reddit trata autopromoção repetida como spam e a maioria dos subreddits proíbe link de afiliado.
  if (network === 'reddit' && env.COMPOSIO_REDDIT_PROPRIO !== 'true') return 'confirme no painel que o subreddit é seu ou permite links de afiliado';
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

/**
 * Aviso de publicidade no começo do post: pelo guia do CONAR para influenciadores (2026), ganhar
 * comissão com link de afiliado é publicidade e precisa estar identificado de forma visível,
 * sem a pessoa precisar abrir "mais". Vazio desliga (não recomendado).
 */
export const disclosure = (env = process.env) => (env.COMPOSIO_AVISO ?? '#publi · link de afiliado').trim();

const DEFAULT_HEADERS = ['🔥 Achado do dia', '💸 Baixou o preço', '🛒 Oferta que encontrei', '👀 Olha esse preço'];

/** Varia a frase de abertura (sem repetir a anterior da mesma rede) para os posts não saírem iguais. */
export function pickHeader(product, { env = process.env, store, network = 'all', random = Math.random } = {}) {
  if (product.header) return product.header;
  const custom = String(env.COMPOSIO_CABECALHOS ?? '').split(/[\n,]/).map((item) => item.trim()).filter(Boolean);
  const options = custom.length ? custom : [env.POST_HEADER?.trim() || '🚨 PROMOÇÃO ENCONTRADA!', ...DEFAULT_HEADERS];
  const key = `composio:header:${network}`;
  const last = settings(store).getSetting(key);
  const pool = options.length > 1 ? options.filter((item) => item !== last) : options;
  const chosen = pool[Math.floor(random() * pool.length)] ?? options[0];
  settings(store).setSetting(key, chosen);
  return chosen;
}

const headerText = (product, env, ctx = {}) => pickHeader(product, { env, ...ctx });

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

/** Texto simples com o aviso de publi no topo e o link no fim (Facebook, Threads, LinkedIn, X). */
export function offerText(product, { env = process.env, details = true, header = headerText(product, env) } = {}) {
  return (title) => [disclosure(env), header, title, details ? detailLines(product).join('\n') : priceLine(product), `🛒 ${buyLabel(product)}:\n${product.affiliateUrl}`]
    .filter(Boolean).join('\n\n');
}

function couponText(coupon, env) {
  const header = env.COUPON_HEADER?.trim() || '🎟️ CUPOM DE DESCONTO!';
  return (title) => [disclosure(env), header, title, couponLines(coupon, { code: (code) => code }).join('\n'), `🎟️ ${couponButtonLabel(coupon)}:\n${coupon.affiliateUrl}`]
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

/**
 * Cada rede devolve { text, send }: o texto (para conferir repetição) e a função que posta.
 * Antes de postar o bot confere limite, intervalo e repetição; depois registra o post.
 */
const SENDERS = {
  x(product, { env, header }) {
    const text = fit(product.title, offerText(product, { env, header, details: false }), 280, xLength);
    return { text, send: () => executeComposio('TWITTER_CREATION_OF_A_POST', { text }, { env }) };
  },
  facebook(product, { env, header }) {
    // A ação de post com foto exige imagem; sem ela a oferta não vai para o Facebook.
    if (!product.image) throw skip('oferta sem foto');
    const message = offerText(product, { env, header })(product.title);
    return { text: message, send: () => executeComposio('FACEBOOK_CREATE_PHOTO_POST', { page_id: env.COMPOSIO_FACEBOOK_PAGE_ID.trim(), url: product.image, message, published: true }, { env }) };
  },
  threads(product, { env, header }) {
    const text = fit(product.title, offerText(product, { env, header, details: false }), 500, utf8Length);
    const args = product.image ? { media_type: 'IMAGE', image_url: instagramImageUrl(product.image), text } : { media_type: 'TEXT', text };
    return { text, send: () => executeComposio('THREADS_CREATE_AND_SHARE_POST', args, { env }) };
  },
  linkedin(product, { env, header }) {
    const text = fit(product.title, offerText(product, { env, header }), 2800);
    return { text, send: () => executeComposio('LINKEDIN_CREATE_LINKED_IN_POST', {
      author: env.COMPOSIO_LINKEDIN_AUTHOR.trim(), commentary: linkedinEscape(text), visibility: 'PUBLIC', lifecycleState: 'PUBLISHED'
    }, { env }) };
  },
  pinterest(product, { env }) {
    if (!product.image) throw skip('oferta sem foto');
    const description = cut([disclosure(env), detailLines(product).join('\n'), buyLabel(product)].filter(Boolean).join('\n\n'), 800);
    return { text: `${product.title}\n${description}`, send: () => executeComposio('PINTEREST_CREATE_PIN', {
      board_id: env.COMPOSIO_PINTEREST_BOARD_ID.trim(),
      media_source: { source_type: 'image_url', url: instagramImageUrl(product.image) },
      link: product.affiliateUrl, title: cut(product.title, 100), description, alt_text: cut(product.title, 500)
    }, { env }) };
  },
  reddit(product, { env }) {
    const price = [product.price, product.discount ? `${product.discount}% OFF` : ''].filter(Boolean).join(' · ');
    // O aviso vai no título, que é o que aparece na listagem do subreddit.
    const prefix = disclosure(env) ? `[${disclosure(env)}] ` : '';
    const suffix = ` | ${price} (${product.platformLabel})`;
    const title = `${prefix}${cut(product.title, 300 - prefix.length - suffix.length)}${suffix}`;
    return { text: title, send: () => executeComposio('REDDIT_CREATE_REDDIT_POST', {
      subreddit: env.COMPOSIO_REDDIT_SUBREDDIT.trim().replace(/^\/?r\//i, ''), kind: 'link', url: product.affiliateUrl, title
    }, { env }) };
  },
  instagram(product, { env, header }) {
    if (!product.image) throw skip('oferta sem foto');
    // Sem a API própria não há o "comente e receba no direct", então a chamada é configurável.
    const cta = env.COMPOSIO_INSTAGRAM_CTA?.trim() || '🔗 Link na bio';
    const caption = [disclosure(env), instagramCaption({ ...product, header }, { env, cta })].filter(Boolean).join('\n\n');
    return { text: caption, async send() {
      // A ação do Composio pede as hashtags codificadas (# vira %23).
      const container = await executeComposio('INSTAGRAM_POST_IG_USER_MEDIA', { ig_user_id: 'me', image_url: instagramImageUrl(product.image), caption: caption.replace(/#/g, '%23') }, { env });
      const creationId = container?.id ?? container?.data?.id;
      if (!creationId) throw new Error('o Composio não devolveu o ID do post');
      return executeComposio('INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH', { ig_user_id: 'me', creation_id: String(creationId) }, { env });
    } };
  }
};

const COUPON_SENDERS = {
  x(coupon, { env }) {
    const text = fit(coupon.title, couponText(coupon, env), 280, xLength);
    return { text, send: () => executeComposio('TWITTER_CREATION_OF_A_POST', { text }, { env }) };
  },
  threads(coupon, { env }) {
    const text = fit(coupon.title, couponText(coupon, env), 500, utf8Length);
    return { text, send: () => executeComposio('THREADS_CREATE_AND_SHARE_POST', { media_type: 'TEXT', text }, { env }) };
  },
  linkedin(coupon, { env }) {
    const text = fit(coupon.title, couponText(coupon, env), 2800);
    return { text, send: () => executeComposio('LINKEDIN_CREATE_LINKED_IN_POST', {
      author: env.COMPOSIO_LINKEDIN_AUTHOR.trim(), commentary: linkedinEscape(text), visibility: 'PUBLIC', lifecycleState: 'PUBLISHED'
    }, { env }) };
  }
};

async function sendTo(network, item, senders, options) {
  const { env, store } = options;
  const now = options.now ?? Date.now();
  const random = options.random ?? Math.random;
  const missing = composioMissing(network, env);
  if (missing) throw skip(missing);
  // Confere limite e intervalo antes de montar o texto, para não gastar a variação de cabeçalho à toa.
  checkComposioGate(network, null, { store, env, now });
  const header = senders === SENDERS ? pickHeader(item, { env, store, network, random }) : undefined;
  const { text, send } = senders[network](item, { ...options, header });
  checkComposioGate(network, text, { store, env, now });
  try {
    const result = await send();
    recordComposioPost(network, text, { store, env, now, random });
    return result;
  } catch (error) {
    throw new Error(`${composioDestination(network)}: ${error.message}`);
  }
}

/** Remetentes no formato do publishers/index.js: [nome, ligado, enviar]. */
export function composioOfferSenders(product, { store, env = process.env, now, random } = {}) {
  if (!composioEnabled(env)) return [];
  return composioNetworks(env).map((network) => [composioDestination(network), true, () => sendTo(network, product, SENDERS, { env, store, now, random })]);
}

export function composioCouponSenders(coupon, { store, env = process.env, now, random } = {}) {
  if (!composioEnabled(env)) return [];
  return composioNetworks(env).filter((network) => BY_ID.get(network).coupons)
    .map((network) => [composioDestination(network), true, () => sendTo(network, coupon, COUPON_SENDERS, { env, store, now, random })]);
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
