import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCache } from '../utils/cache.js';
import {
  checkComposio, composioCouponSenders, composioDestinations, composioNetworks, composioOfferSenders, executeComposio, linkedinEscape, xLength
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
  COMPOSIO_LINKEDIN_AUTHOR: 'urn:li:person:abc123', COMPOSIO_PINTEREST_BOARD_ID: '987654321', COMPOSIO_REDDIT_SUBREDDIT: 'r/achadinhos_do_mateus'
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
  assert.equal(store.recentInstagramPosts(new Date(0))[0].mediaId, 'M1');
});

test('título enorme é cortado para caber no X e no Threads', async () => {
  const calls = fakeComposio();
  const long = { ...offer, title: 'Produto 🎧 '.repeat(200) };
  for (const [, , send] of composioOfferSenders(long, { env: { ...baseEnv, COMPOSIO_REDES: 'x,threads' } })) await send();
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
  const result = await publishOffer(offer, { client: null, discordChannelId: null });
  assert.deepEqual(result.sent, ['Threads']);
  assert.deepEqual(result.errors, ['X: limite do X']);
  assert.match(result.skipped[0], /Facebook: falta o ID da Página/);
  assert.deepEqual(destinations(null), ['X', 'Threads']);
});

test('cupom vai só para X, Threads e LinkedIn', async () => {
  for (const [key, value] of Object.entries(baseEnv)) process.env[key] = value;
  const calls = fakeComposio();
  const result = await publishCoupon(coupon, { client: null, discordChannelId: null });
  assert.deepEqual(result.sent, ['X', 'Threads', 'LinkedIn']);
  assert.ok(calls.every((call) => call.body.arguments.text?.includes('FONE20') || call.body.arguments.commentary?.includes('FONE20')));
  assert.equal(composioCouponSenders(coupon, { env: { ...baseEnv, POST_COMPOSIO: 'false' } }).length, 0);
});

test('Instagram pelo Composio é pulado quando o Instagram próprio do bot já está ligado (evita post duplo)', async () => {
  const calls = fakeComposio();
  const [[, , send]] = composioOfferSenders(offer, { env: { ...baseEnv, COMPOSIO_REDES: 'instagram', POST_INSTAGRAM: 'true' } });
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
