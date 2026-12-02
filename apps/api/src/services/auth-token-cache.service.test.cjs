const test = require('node:test');
const assert = require('node:assert/strict');
const { createAuthTokenCache, resolveTtlMs } = require('./auth-token-cache.service.ts');

const jwt = (expSeconds) =>
  `h.${Buffer.from(JSON.stringify({ exp: expSeconds })).toString('base64url')}.s`;
const ok = (id = 'u1') => ({ data: { user: { id, email: 'a@b.c' } }, error: null });

function setup(options = {}) {
  let time = 1_000_000;
  const cache = createAuthTokenCache({ now: () => time, ttlMs: 15000, ...options });
  const calls = [];
  const fetchUser = async (token) => { calls.push(token); return ok(); };
  return { cache, calls, fetchUser, advance: (ms) => { time += ms; }, token: jwt(time / 1000 + 3600) };
}

test('reutiliza el usuario validado dentro del TTL y vuelve a validar después', async () => {
  const h = setup();
  await h.cache.getCachedAuthUser(h.token, h.fetchUser);
  await h.cache.getCachedAuthUser(h.token, h.fetchUser);
  assert.equal(h.calls.length, 1);
  h.advance(15001);
  await h.cache.getCachedAuthUser(h.token, h.fetchUser);
  assert.equal(h.calls.length, 2);
});

test('solicitudes concurrentes del mismo token comparten una sola validación', async () => {
  const h = setup();
  await Promise.all([1, 2, 3].map(() => h.cache.getCachedAuthUser(h.token, h.fetchUser)));
  assert.equal(h.calls.length, 1);
});

test('no cachea errores ni usuarios vacíos', async () => {
  const h = setup();
  const bad = async () => ({ data: { user: null }, error: { status: 401 } });
  await h.cache.getCachedAuthUser(h.token, bad);
  await h.cache.getCachedAuthUser(h.token, h.fetchUser);
  await h.cache.getCachedAuthUser(h.token, h.fetchUser);
  assert.equal(h.calls.length, 1);
  assert.equal(h.cache.size(), 1);
});

test('sin exp legible, token vencido o TTL 0 no se cachea', async () => {
  const h = setup();
  await h.cache.getCachedAuthUser('token-opaco', h.fetchUser);
  await h.cache.getCachedAuthUser('token-opaco', h.fetchUser);
  assert.equal(h.calls.length, 2);
  const expired = jwt(1000);
  await h.cache.getCachedAuthUser(expired, h.fetchUser);
  await h.cache.getCachedAuthUser(expired, h.fetchUser);
  assert.equal(h.cache.size(), 0);
  const off = setup({ ttlMs: 0 });
  await off.cache.getCachedAuthUser(off.token, off.fetchUser);
  await off.cache.getCachedAuthUser(off.token, off.fetchUser);
  assert.equal(off.calls.length, 2);
});

test('el TTL no supera el vencimiento del JWT menos el margen', async () => {
  const h = setup();
  const token = jwt(1_000_000 / 1000 + 5); // vence en 5 s: TTL efectivo 3 s
  await h.cache.getCachedAuthUser(token, h.fetchUser);
  h.advance(3001);
  await h.cache.getCachedAuthUser(token, h.fetchUser);
  assert.equal(h.calls.length, 2);
});

test('invalidar al usuario descarta sus tokens', async () => {
  const h = setup();
  await h.cache.getCachedAuthUser(h.token, h.fetchUser);
  h.cache.invalidateAuthUser('u1');
  await h.cache.getCachedAuthUser(h.token, h.fetchUser);
  assert.equal(h.calls.length, 2);
});

test('una validación en vuelo durante la invalidación no se guarda', async () => {
  const h = setup();
  let release;
  const slow = () => new Promise((resolve) => { release = () => resolve(ok()); });
  const pending = h.cache.getCachedAuthUser(h.token, slow);
  h.cache.invalidateAuthUser('u1');
  release();
  await pending;
  assert.equal(h.cache.size(), 0);
});

test('respeta el máximo de entradas, la clave no es el token y la copia está congelada', async () => {
  const h = setup();
  for (let i = 0; i < 501; i += 1) await h.cache.getCachedAuthUser(jwt(h.token.length + 4000 + i), h.fetchUser);
  assert.equal(h.cache.size(), 500);
  const first = await h.cache.getCachedAuthUser(h.token, h.fetchUser);
  const second = await h.cache.getCachedAuthUser(h.token, h.fetchUser);
  assert.equal(Object.isFrozen(second.data.user), true);
  assert.equal(first.data.user.id, 'u1');
});

test('resolveTtlMs: inválido usa 15000, tope 20000 y 0 apaga', () => {
  assert.equal(resolveTtlMs(undefined), 15000);
  assert.equal(resolveTtlMs('abc'), 15000);
  assert.equal(resolveTtlMs('-5'), 15000);
  assert.equal(resolveTtlMs('99999'), 20000);
  assert.equal(resolveTtlMs('0'), 0);
});
