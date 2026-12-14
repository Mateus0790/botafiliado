import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCache } from '../utils/cache.js';
import {
  checkComposio, checkComposioGate, composioCouponSenders, composioDestinations, composioLimits, composioNetworks, composioOfferSenders, executeComposio,
  linkedinEscape, pickHeader, recordComposioPost, xLength
} from '../publishers/composio.js';
import { destinations, publishCoupon, publishOffer } from '../publishers/index.js';

// Nada aqui chega ao Composio de verdade: o fetch é trocado por um falso em todos os testes.
const offer = { platform: 'shopee', platformLabel: 'Shopee', id: 'S1', title: 'Fone Bluetooth TWS (Preto) com Case', price: 'R$ 59,90', priceValue: 59.9,
  originalPrice: 119.9, discount: 50, rating: 4.8, sales: 3200, freeShipping: true, image: 'https://cf.shopee.com.br/file/abc',
  affiliateUrl: 'https://s.shopee.com.br/aff123' };
const coupon = { platform: 'shopee', title: 'R$ 20 OFF acima de R$ 99', code: 'FONE20', affiliateUrl: 'https://s.shopee.com.br/cupom' };
const baseEnv = {
  POST_COMPOSIO: 'true', COMPOSIO_API_KEY: 'ak_teste_123456', COMPOSIO_USER_ID: 'mateus', POST_DISCORD: 'false', POST_TELEGRAM: 'false',
  COMPOSIO_REDES: 'x,facebook,threads,linkedin,pinterest,reddit,instagram', COMPOSIO_FACEBOOK_PAGE_ID: '123456789',
  COMPOSIO_LINKEDIN_AUTHOR: 'urn:li:person:abc123', COMPOSIO_PINTEREST_BOARD_ID: '987654321', COMPOSIO_REDDIT_SUBREDDIT: 'r/achadinhos_do_mateus', COMPOSIO_REDDIT_PROPRIO: 'true'
};
const newStore = () => createCache(join(mkdtempSync(join(tmpdir(), 'composio-')), 'db.sqlite'));

const realFetch = globalThis.fetch;
const savedEnv = { ...process.env };
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
});

/** fetch falso que registra as chamadas e responde como o Composio. */
function fakeComposio(respond = () => ({ successful: true, data: { id: '1' } })) {
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    const slug = String(url).split('/').pop();
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ url: String(url), slug, body, headers: options.headers });
    const result = respond(slug, body);
    return result instanceof Response ? result : Response.json(result);
  };
  return calls;
}

test('lê as redes escolhidas e ignora repetidas e desconhecidas', () => {
  assert.deepEqual(composioNetworks({ COMPOSIO_REDES: 'X, threads,x,orkut' }), ['x', 'threads']);
  assert.deepEqual(composioDestinations({ env: { ...baseEnv, COMPOSIO_REDES: 'x,facebook', COMPOSIO_FACEBOOK_PAGE_ID: '' } }), ['X'], 'Facebook sem página não conta como destino');
  assert.deepEqual(composioDestinations({ env: baseEnv, coupon: true }), ['X', 'Threads', 'LinkedIn'], 'cupom só vai para as redes de texto');
  assert.deepEqual(composioDestinations({ env: { ...baseEnv, POST_COMPOSIO: 'false' } }), []);
  assert.deepEqual(composioDestinations({ env: { ...baseEnv, COMPOSIO_API_KEY: '' } }), []);
});

test('executa a ação com a chave no cabeçalho e o ID de usuário no corpo', async () => {
  const calls = fakeComposio();
  await executeComposio('TWITTER_CREATION_OF_A_POST', { text: 'oi' }, { env: baseEnv });
  assert.equal(calls[0].url, 'https://backend.composio.dev/api/v3.1/tools/execute/TWITTER_CREATION_OF_A_POST');
  assert.equal(calls[0].headers['x-api-key'], 'ak_teste_123456');
  assert.deepEqual(calls[0].body, { user_id: 'mateus', arguments: { text: 'oi' } });
});

test('erro da ação vira mensagem; 5xx não é repetido (não duplica post), 429 espera e tenta de novo uma vez', async () => {
  fakeComposio(() => ({ successful: false, error: 'No connected account found for twitter' }));
  await assert.rejects(executeComposio('TWITTER_CREATION_OF_A_POST', {}, { env: baseEnv }), /No connected account/);

  let calls = fakeComposio(() => new Response('{"message":"boom"}', { status: 502 }));
  await assert.rejects(executeComposio('X', {}, { env: baseEnv }), /HTTP 502: boom/);
  assert.equal(calls.length, 1);

  let first = true;
  calls = fakeComposio(() => {
    if (first) { first = false; return new Response('{}', { status: 429, headers: { 'retry-after': '1' } }); }
    return { successful: true, data: { ok: 1 } };
  });
  const waited = [];
  assert.deepEqual(await executeComposio('X', {}, { env: baseEnv, wait: async (ms) => waited.push(ms) }), { ok: 1 });
  assert.equal(calls.length, 2);
  assert.deepEqual(waited, [1000]);
});

test('cada rede recebe o formato dela', async () => {
  const store = newStore();
  const calls = fakeComposio((slug) => ({ successful: true, data: { id: slug === 'INSTAGRAM_POST_IG_USER_MEDIA' ? 'C1' : 'M1' } }));
  const senders = composioOfferSenders(offer, { store, env: baseEnv });
  assert.deepEqual(senders.map(([name]) => name), ['X', 'Facebook', 'Threads', 'LinkedIn', 'Pinterest', 'Reddit', 'Instagram (Composio)']);
  for (const [, , send] of senders) await send();
  const by = Object.fromEntries(calls.map((call) => [call.slug, call.body.arguments]));

  const tweet = by.TWITTER_CREATION_OF_A_POST.text;
  assert.ok(xLength(tweet) <= 280);
  assert.match(tweet, /https:\/\/s\.shopee\.com\.br\/aff123$/);

  assert.equal(by.FACEBOOK_CREATE_PHOTO_POST.page_id, '123456789');
  assert.equal(by.FACEBOOK_CREATE_PHOTO_POST.url, offer.image);
  assert.match(by.FACEBOOK_CREATE_PHOTO_POST.message, /De R\$\s119,90 por 💰 R\$ 59,90/);

  assert.equal(by.THREADS_CREATE_AND_SHARE_POST.media_type, 'IMAGE');
  assert.ok(Buffer.byteLength(by.THREADS_CREATE_AND_SHARE_POST.text) <= 500);

  assert.equal(by.LINKEDIN_CREATE_LINKED_IN_POST.author, 'urn:li:person:abc123');
  assert.match(by.LINKEDIN_CREATE_LINKED_IN_POST.commentary, /TWS \\\(Preto\\\)/, 'parênteses escapados para o LinkedIn');

  assert.deepEqual(by.PINTEREST_CREATE_PIN.media_source, { source_type: 'image_url', url: offer.image });
  assert.equal(by.PINTEREST_CREATE_PIN.link, offer.affiliateUrl);
  assert.ok(by.PINTEREST_CREATE_PIN.title.length <= 100);

  assert.equal(by.REDDIT_CREATE_REDDIT_POST.subreddit, 'achadinhos_do_mateus');
  assert.equal(by.REDDIT_CREATE_REDDIT_POST.kind, 'link');
  assert.equal(by.REDDIT_CREATE_REDDIT_POST.url, offer.affiliateUrl);

  assert.match(by.INSTAGRAM_POST_IG_USER_MEDIA.caption, /🔗 Link na bio/);
  assert.match(by.INSTAGRAM_POST_IG_USER_MEDIA.caption, /%23achadinhos/);
  assert.doesNotMatch(by.INSTAGRAM_POST_IG_USER_MEDIA.caption, /Comente/);
  assert.equal(by.INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH.creation_id, 'C1');

  // Aviso de publicidade logo no começo de cada post (CONAR).
  assert.match(tweet, /^#publi · link de afiliado\n/);
  assert.match(by.FACEBOOK_CREATE_PHOTO_POST.message, /^#publi/);
  assert.match(by.THREADS_CREATE_AND_SHARE_POST.text, /^#publi/);
  assert.match(by.LINKEDIN_CREATE_LINKED_IN_POST.commentary, /^\\#publi/);
  assert.match(by.PINTEREST_CREATE_PIN.description, /^#publi/);
  assert.match(by.REDDIT_CREATE_REDDIT_POST.title, /^\[#publi · link de afiliado\] /);
  assert.ok(by.REDDIT_CREATE_REDDIT_POST.title.length <= 300);
  assert.match(by.INSTAGRAM_POST_IG_USER_MEDIA.caption, /^%23publi/);
});

test('título enorme é cortado para caber no X e no Threads', async () => {
  const calls = fakeComposio();
  const long = { ...offer, title: 'Produto 🎧 '.repeat(200) };
  for (const [, , send] of composioOfferSenders(long, { store: newStore(), env: { ...baseEnv, COMPOSIO_REDES: 'x,threads' } })) await send();
  assert.ok(xLength(calls[0].body.arguments.text) <= 280);
  assert.ok(Buffer.byteLength(calls[1].body.arguments.text) <= 500);
  assert.match(calls[0].body.arguments.text, /aff123$/, 'o link nunca é cortado');
});

test('contagem do X: link vale 23 e emoji vale 2', () => {
  assert.equal(xLength('abc'), 3);
  assert.equal(xLength('🎧'), 2);
  assert.equal(xLength(`ver https://exemplo.com/${'a'.repeat(100)}`), 4 + 23);
  assert.equal(linkedinEscape('a (b) #c'), 'a \\(b\\) \\#c');
});

test('uma rede com erro não derruba as outras nem os outros destinos', async () => {
  for (const [key, value] of Object.entries(baseEnv)) process.env[key] = value;
  process.env.COMPOSIO_REDES = 'x,threads,facebook';
  delete process.env.COMPOSIO_FACEBOOK_PAGE_ID;
  fakeComposio((slug) => (slug === 'TWITTER_CREATION_OF_A_POST' ? { successful: false, error: 'limite do X' } : { successful: true, data: {} }));
  const result = await publishOffer(offer, { client: null, discordChannelId: null, store: newStore() });
  assert.deepEqual(result.sent, ['Threads']);
  assert.deepEqual(result.errors, ['X: limite do X']);
  assert.match(result.skipped[0], /Facebook: falta o ID da Página/);
  assert.deepEqual(destinations(null), ['X', 'Threads']);
});

test('cupom vai só para X, Threads e LinkedIn', async () => {
  for (const [key, value] of Object.entries(baseEnv)) process.env[key] = value;
  const calls = fakeComposio();
  const result = await publishCoupon(coupon, { client: null, discordChannelId: null, store: newStore() });
  assert.deepEqual(result.sent, ['X', 'Threads', 'LinkedIn']);
  assert.ok(calls.every((call) => call.body.arguments.text?.includes('FONE20') || call.body.arguments.commentary?.includes('FONE20')));
  assert.equal(composioCouponSenders(coupon, { env: { ...baseEnv, POST_COMPOSIO: 'false' } }).length, 0);
});

test('Instagram pelo Composio é pulado quando o Instagram próprio do bot já está ligado (evita post duplo)', async () => {
  const calls = fakeComposio();
  const [[, , send]] = composioOfferSenders(offer, { store: newStore(), env: { ...baseEnv, COMPOSIO_REDES: 'instagram', POST_INSTAGRAM: 'true' } });
  await assert.rejects(send(), (error) => error.skipped && /API própria/.test(error.message));
  assert.equal(calls.length, 0);
});

test('conferir contas: lista o que está conectado sem postar nada', async () => {
  const calls = fakeComposio(() => ({ items: [{ toolkit: { slug: 'twitter' } }, { toolkit: { slug: 'facebook' } }] }));
  const result = await checkComposio({ ...baseEnv, COMPOSIO_REDES: 'x,facebook,threads', COMPOSIO_FACEBOOK_PAGE_ID: '' });
  assert.match(calls[0].url, /\/api\/v3\.1\/connected_accounts\?user_ids=mateus&statuses=ACTIVE/);
  assert.equal(calls[0].body, undefined);
  assert.deepEqual(result.map((item) => [item.network, item.ready]), [['x', true], ['facebook', false], ['threads', false]]);
  assert.match(result[1].problem, /ID da Página/);
  assert.match(result[2].problem, /conecte a conta/);

  fakeComposio(() => new Response('{}', { status: 401 }));
  await assert.rejects(checkComposio(baseEnv), /recusou a chave/);
});

test('limite por dia, intervalo com variação aleatória e texto repetido seguram o post (sem erro)', () => {
  const store = newStore();
  const env = { ...baseEnv, COMPOSIO_LIMITES: 'x=2/60', COMPOSIO_VARIACAO_PCT: '50' };
  const t0 = Date.UTC(2026, 11, 14, 12);
  checkComposioGate('x', 'oferta A', { store, env, now: t0 });
  recordComposioPost('x', 'oferta A', { store, env, now: t0, random: () => 1 });
  // 60 min + 50% de variação = próximo só depois de 90 min.
  assert.throws(() => checkComposioGate('x', 'oferta B', { store, env, now: t0 + 89 * 60000 }), (error) => error.skipped && /intervalo/.test(error.message));
  checkComposioGate('x', 'oferta B', { store, env, now: t0 + 90 * 60000 });
  // Mesmo texto (link diferente não conta) é barrado.
  assert.throws(() => checkComposioGate('x', 'Oferta   A https://outro.link/x', { store, env, now: t0 + 100 * 60000 }), (error) => error.skipped && /igual/.test(error.message));
  recordComposioPost('x', 'oferta B', { store, env, now: t0 + 90 * 60000, random: () => 0 });
  assert.throws(() => checkComposioGate('x', 'oferta C', { store, env, now: t0 + 200 * 60000 }), (error) => error.skipped && /2 posts por dia/.test(error.message));
  // Passadas 24 h do primeiro post, libera de novo; outras redes têm contagem própria.
  checkComposioGate('x', 'oferta C', { store, env, now: t0 + 24 * 60 * 60000 + 1 });
  checkComposioGate('threads', 'oferta C', { store, env, now: t0 + 200 * 60000 });
});

test('o segundo post seguido na mesma rede é pulado pelo intervalo', async () => {
  for (const [key, value] of Object.entries(baseEnv)) process.env[key] = value;
  process.env.COMPOSIO_REDES = 'x';
  const store = newStore();
  const calls = fakeComposio();
  assert.deepEqual((await publishOffer(offer, { client: null, discordChannelId: null, store })).sent, ['X']);
  await assert.rejects(publishOffer({ ...offer, id: 'S2', title: 'Outro produto' }, { client: null, discordChannelId: null, store }), /X: intervalo mínimo/);
  assert.equal(calls.length, 1);
});

test('limites padrão conservadores e sobrescrita pelo painel', () => {
  const limits = composioLimits({ COMPOSIO_LIMITES: 'X=3/200,orkut=1/1,threads=abc' });
  assert.deepEqual(limits.x, [3, 200]);
  assert.deepEqual(limits.threads, [8, 90]);
  assert.deepEqual(limits.reddit, [1, 1440]);
  assert.equal(limits.orkut, undefined);
});

test('frase de abertura varia e não repete a anterior na mesma rede', () => {
  const store = newStore();
  const env = { COMPOSIO_CABECALHOS: 'A,B' };
  const first = pickHeader(offer, { env, store, network: 'x', random: () => 0 });
  const second = pickHeader(offer, { env, store, network: 'x', random: () => 0 });
  assert.notEqual(first, second);
  assert.equal(pickHeader({ ...offer, header: '🔥 URGENTE' }, { env, store, network: 'x' }), '🔥 URGENTE', 'oferta urgente mantém o próprio título');
});

test('Reddit só posta com a confirmação de que o subreddit é seu; aviso de publi pode ser desligado', async () => {
  const calls = fakeComposio();
  const [[, , send]] = composioOfferSenders(offer, { store: newStore(), env: { ...baseEnv, COMPOSIO_REDES: 'reddit', COMPOSIO_REDDIT_PROPRIO: 'false' } });
  await assert.rejects(send(), (error) => error.skipped && /subreddit é seu/.test(error.message));
  assert.equal(calls.length, 0);
  const [[, , sendX]] = composioOfferSenders(offer, { store: newStore(), env: { ...baseEnv, COMPOSIO_REDES: 'x', AVISO_PUBLI: '' } });
  await sendX();
  assert.doesNotMatch(calls[0].body.arguments.text, /publi/);
});

test('aviso de publi em todos os destinos: Discord, Telegram, WhatsApp e Instagram próprio; vazio desliga', async () => {
  const { productMessage } = await import('../utils/embed.js');
  const { telegramCaption, telegramCouponText } = await import('../publishers/telegram.js');
  const { whatsappText, whatsappCouponText } = await import('../publishers/whatsapp.js');
  const { instagramCaption } = await import('../publishers/instagram.js');
  delete process.env.AVISO_PUBLI;
  for (const text of [telegramCaption(offer), telegramCouponText(coupon), whatsappText(offer), whatsappCouponText(coupon), instagramCaption(offer, { env: {} })]) {
    assert.match(text, /^#publi · link de afiliado\n\n/);
  }
  // Discord: aviso na linha acima do título, fora do embed.
  for (const [key, value] of Object.entries(baseEnv)) process.env[key] = value;
  process.env.POST_DISCORD = 'true';
  process.env.COMPOSIO_REDES = '';
  let sent;
  const client = { channels: { fetch: async () => ({ isTextBased: () => true, send: async (message) => { sent = message; } }) } };
  await publishOffer(offer, { client, discordChannelId: '1', store: newStore() });
  assert.match(sent.content, /^#publi · link de afiliado\n\*\*/);
  assert.ok(productMessage(offer).embeds.length);

  process.env.AVISO_PUBLI = '';
  assert.doesNotMatch(whatsappText(offer), /publi/);
  assert.doesNotMatch(telegramCaption(offer), /publi/);
  assert.doesNotMatch(instagramCaption(offer, { env: { AVISO_PUBLI: '' } }), /publi/);
});
