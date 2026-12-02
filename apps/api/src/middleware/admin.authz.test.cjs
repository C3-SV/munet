const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
require('ts-node').register({ project: 'apps/api/tsconfig.json' });

function harness({ memberships = [], invalidToken = false, token = 'Bearer valido', resource = { data: null }, auditError = null, authContextResult = undefined, authContextError = null, getUserError = null } = {}) {
  const calls = [];
  const queries = [];
  const authContextCalls = [];
  const audits = [];
  const errors = [];
  const module = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(__dirname + '/auth.middleware.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  }).outputText;
  vm.runInNewContext(code, { module, exports: module.exports, console: { error: (...args) => errors.push(args) }, require(name) {
    if (name === '../lib/supabase') return { supabaseAdmin: { from(table) {
      const steps = [];
      queries.push({ table, steps });
      const query = new Proxy({}, { get(_, method) {
        if (method === 'then') return (resolve, reject) => Promise.resolve(resource).then(resolve, reject);
        return (...args) => { steps.push([method, ...args]); return query; };
      } });
      return query;
    }, auth: { async getUser(value) {
      calls.push(value);
      const error = getUserError ?? (invalidToken ? { code: 'bad_jwt', status: 401 } : null);
      return { data: { user: error ? null : { id: 'auth-user' } }, error };
    } } } };
    if (name === '../services/auth-token-cache.service') return require('../services/auth-token-cache.service.ts');
    if (name === '../services/auth-context.service') return {
      async getAuthContextBySupabaseAuthId(id) {
        authContextCalls.push(id);
        assert.equal(id, 'auth-user');
        if (authContextError) throw authContextError;
        return authContextResult === undefined ? { user: { id: 'user' }, memberships } : authContextResult;
      },
    };
    if (name === '../utils/rbac.utils') return require('../utils/rbac.utils.ts');
    if (name === '../utils/auth-errors') return require('../utils/auth-errors.ts');
    if (name === '../utils/audit.logger') return { async logAudit(entry) { audits.push(entry); if (auditError) throw auditError; } };
    throw new Error(`Import inesperado: ${name}`);
  } });
  const req = { header: name => name === 'authorization' ? token : undefined };
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  let nextCalls = 0;
  return { middleware: module.exports, req, res, calls, queries, audits, errors, authContextCalls, get nextCalls() { return nextCalls; }, async run(resolver = () => 'event', options) {
    let authenticated = false;
    await module.exports.requireAuth(req, res, () => { authenticated = true; });
    if (authenticated) await module.exports.requireEventAdmin(resolver, options)(req, res, () => { nextCalls++; });
  } };
}

test('sin token o con token invalido la cadena devuelve 401', async () => {
  for (const options of [{ token: undefined }, { token: '' }, { invalidToken: true }]) {
    const h = harness(options.token === undefined && !options.invalidToken ? { token: null } : options);
    await h.run();
    assert.equal(h.res.statusCode, 401);
    assert.equal(h.nextCalls, 0);
    assert.equal(h.calls.length, options.invalidToken ? 1 : 0);
  }
});

test('resolvers de moderacion usan el recurso real, conservan borrados y distinguen 404 de 500', async () => {
  for (const [resolver, table, reqPart] of [
    ['eventIdFromWall', 'walls', { query: { wall_id: 'target', event_id: 'ajeno' } }],
    ['eventIdFromPost', 'posts', { params: { postId: 'target' } }],
    ['eventIdFromComment', 'post_comments', { params: { commentId: 'target' } }],
  ]) {
    for (const resource of [{ data: { event_id: 'event' } }, { data: null }, { data: null, error: { message: 'fallo' } }]) {
      const h = harness({ resource });
      Object.assign(h.req, reqPart, { auth: { memberships: [{ eventId: 'event', role: 'MODERATOR', accountStatus: 'ACTIVE' }] } });
      let passed = false;
      await h.middleware.requireEventModerator(h.middleware[resolver], { missingStatus: 404 })(h.req, h.res, () => { passed = true; });
      assert.equal(h.res.statusCode, resource.error ? 500 : resource.data ? 200 : 404);
      assert.equal(passed, !!resource.data);
      assert.equal(h.queries[0].table, table);
      assert.ok(h.queries[0].steps.some(s => s[0] === 'eq' && s[1] === 'id' && s[2] === 'target'));
      if (table !== 'walls') assert.ok(!h.queries[0].steps.some(s => s[0] === 'is' && s[1] === 'deleted_at'));
    }
  }
});
test('participante, admin ajeno y admin inactivo no administran el evento', async () => {
  for (const membership of [
    { eventId: 'event', role: 'PARTICIPANT', accountStatus: 'ACTIVE' },
    { eventId: 'otro', role: 'ADMIN_MUN', accountStatus: 'ACTIVE' },
    ...['SUSPENDED', 'PENDING_ACTIVATION', null].map(accountStatus => ({ eventId: 'event', role: 'ADMIN_MUN', accountStatus })),
  ]) {
    const h = harness({ memberships: [membership] });
    await h.run();
    assert.equal(h.res.statusCode, 403);
    assert.equal(h.nextCalls, 0);
    assert.equal(h.req.auth.currentMembership, undefined);
  }
});
test('admin activo del evento avanza y adjunta la membership correcta', async () => {
  const membership = { eventId: 'event', role: 'ADMIN_MUN', accountStatus: 'ACTIVE' };
  const h = harness({ memberships: [{ ...membership, eventId: 'otro' }, membership] });
  await h.run(async () => 'event');
  assert.equal(h.res.statusCode, 200);
  assert.equal(h.nextCalls, 1);
  assert.equal(h.req.auth.currentMembership, membership);
});
test('resolver sin evento devuelve 400 o missingStatus configurado', async () => {
  for (const options of [undefined, { missingStatus: 404, missingMessage: 'No encontrado' }]) {
    const h = harness({ memberships: [{ eventId: 'event', role: 'ADMIN_MUN', accountStatus: 'ACTIVE' }] });
    await h.run(async () => null, options);
    assert.equal(h.res.statusCode, options?.missingStatus ?? 400);
    assert.equal(h.nextCalls, 0);
    if (options) assert.equal(h.res.body.error, options.missingMessage);
  }
});

test('todas las rutas administrativas tienen autenticacion y autorizacion apropiada', () => {
  const source = ts.createSourceFile('admin.routes.ts', fs.readFileSync(__dirname + '/../routes/admin.routes.ts', 'utf8'), ts.ScriptTarget.Latest, true);
  const guards = new Set();
  const routes = [];
  const identifier = (node, name) => ts.isIdentifier(node) && node.text === name;
  const directGuard = node => ts.isCallExpression(node) && ['requireEventAdmin', 'requireEventModerator'].some(name => identifier(node.expression, name));
  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && directGuard(node.initializer)) {
      assert.ok(node.parent.flags & ts.NodeFlags.Const, 'El guard compartido debe ser constante');
      guards.add(node.name.text);
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && identifier(node.expression.expression, 'router') && ['get', 'post', 'patch', 'put', 'delete'].includes(node.expression.name.text)) routes.push(node);
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(routes.length > 0, 'Debe encontrar rutas');
  const exceptions = [];
  for (const route of routes) {
    const [path, ...handlers] = route.arguments;
    assert.ok(path && ts.isStringLiteralLike(path), 'Ruta con path literal requerido para auditar');
    const label = `${route.expression.name.text.toUpperCase()} ${path.text}`;
    const authIndex = handlers.findIndex(node => identifier(node, 'requireAuth'));
    assert.ok(authIndex >= 0, `${label}: falta requireAuth`);
    const exception = ['GET /events', 'POST /events'].includes(label);
    const guardIndex = handlers.findIndex(node => exception ? identifier(node, label === 'POST /events' ? 'requireSuperAdmin' : 'requireAdmin') : directGuard(node) || (ts.isIdentifier(node) && guards.has(node.text)));
    assert.ok(guardIndex > authIndex && guardIndex < handlers.length - 1, `${label}: autorizacion ausente o fuera de orden`);
    assert.equal(authIndex, 0, `${label}: autenticar antes de ejecutar handlers`);
    assert.equal(guardIndex, 1, `${label}: autorizar antes del controlador`);
    if (exception) exceptions.push(label);
    else assert.ok(!handlers.some(node => identifier(node, 'requireAdmin')), `${label}: requireAdmin global no permitido`);
  }
  assert.deepEqual(exceptions.sort(), ['GET /events', 'POST /events']);
});


test('superadmin exige ADMIN_TECH exacto normalizado y activo, y adjunta actor', async () => {
  for (const role of ['ADMIN_TECH', ' admin_tech ', 'ADMIN_MUN', 'ADMIN', 'MODERATOR', 'XADMIN_TECH']) {
    for (const accountStatus of ['ACTIVE', 'SUSPENDED', 'PENDING_ACTIVATION']) {
      const h = harness();
      const membership = { id: 'actor', eventId: 'otro', role, accountStatus };
      h.req.auth = { memberships: [membership] };
      let next = false;
      await h.middleware.requireSuperAdmin(h.req, h.res, () => { next = true; });
      const allowed = role.trim().toUpperCase() === 'ADMIN_TECH' && accountStatus === 'ACTIVE';
      assert.equal(next, allowed);
      assert.equal(h.res.statusCode, allowed ? 200 : 403);
      assert.equal(h.req.auth.currentMembership, allowed ? membership : undefined);
    }
  }
});

test('moderacion exige admin o MODERATOR activo del evento resuelto', async () => {
  for (const role of ['ADMIN_MUN', 'ADMIN_TECH', 'MODERATOR', ' moderator ', 'PARTICIPANT', 'MODERADOR', 'XMODERATOR']) {
    for (const eventId of ['event', 'otro']) {
      for (const accountStatus of ['ACTIVE', 'SUSPENDED', 'PENDING_ACTIVATION']) {
        const h = harness();
        const membership = { id: 'actor', eventId, role, accountStatus };
        h.req.auth = { memberships: [membership] };
        let next = false;
        await h.middleware.requireEventModerator(async () => 'event')(h.req, h.res, () => { next = true; });
        const allowed = ['ADMIN_MUN', 'ADMIN_TECH', 'MODERATOR'].includes(role.trim().toUpperCase()) && eventId === 'event' && accountStatus === 'ACTIVE';
        assert.equal(next, allowed);
        assert.equal(h.res.statusCode, allowed ? 200 : 403);
        assert.equal(h.req.auth.currentMembership, allowed ? membership : undefined);
      }
    }
  }
});

test('moderador no administra cuentas, comites, roles ni eventos', async () => {
  const h = harness({ memberships: [{ eventId: 'event', role: 'MODERATOR', accountStatus: 'ACTIVE' }] });
  await h.run();
  assert.equal(h.res.statusCode, 403);
  assert.equal(h.nextCalls, 0);
  await h.middleware.requireAdmin(h.req, h.res, () => assert.fail('No debe listar eventos'));
  assert.equal(h.res.statusCode, 403);
  const source = fs.readFileSync(__dirname + '/../routes/admin.routes.ts', 'utf8');
  for (const path of ['/create-account', '/participants/:membershipId/committee', '/participants/:membershipId/role']) {
    const line = source.split('\n').find(line => line.includes(`'${path}'`));
    assert.match(line ?? '', /requireEventAdmin|requireMembershipEventAdmin/);
  }
});

test('moderacion conserva missingStatus y maneja errores del resolver', async () => {
  for (const options of [undefined, { missingStatus: 404, missingMessage: 'No encontrado' }]) {
    const h = harness();
    await h.middleware.requireEventModerator(() => null, options)(h.req, h.res, () => assert.fail());
    assert.equal(h.res.statusCode, options?.missingStatus ?? 400);
    if (options) assert.equal(h.res.body.error, options.missingMessage);
  }
  const h = harness();
  await h.middleware.requireEventModerator(() => { throw new Error('simulado'); })(h.req, h.res, () => assert.fail());
  assert.equal(h.res.statusCode, 500);
});

// Denegaciones de autorizacion: cada 403 queda en audit_logs como DENIED con la
// ruta (sin query), y el 403 se envia aunque la escritura del log falle.
const denialCases = [
  {
    name: 'requireEventAdmin con participante del evento',
    auth: { userId: 'user', memberships: [{ id: 'm-part', userId: 'user', eventId: 'event', role: 'PARTICIPANT', accountStatus: 'ACTIVE' }] },
    run: (h, next) => h.middleware.requireEventAdmin(async () => 'event')(h.req, h.res, next),
    expected: { eventId: 'event', actorUserId: 'user', actorMembershipId: 'm-part', actorRole: 'PARTICIPANT', entityType: 'EVENT', entityId: 'event' },
  },
  {
    name: 'requireEventModerator con admin de otro evento',
    auth: { userId: 'user', memberships: [{ id: 'm-otro', userId: 'user', eventId: 'otro', role: 'ADMIN_MUN', accountStatus: 'ACTIVE' }] },
    run: (h, next) => h.middleware.requireEventModerator(async () => 'event')(h.req, h.res, next),
    expected: { eventId: 'event', actorUserId: 'user', actorMembershipId: null, actorRole: null, entityType: 'EVENT', entityId: 'event' },
  },
  {
    name: 'requireSuperAdmin sin ADMIN_TECH',
    auth: { userId: 'user', memberships: [{ id: 'm-mun', userId: 'user', eventId: 'event', role: 'ADMIN_MUN', accountStatus: 'ACTIVE' }] },
    run: (h, next) => h.middleware.requireSuperAdmin(h.req, h.res, next),
    expected: { eventId: null, actorUserId: 'user', entityType: 'ACCOUNT', entityId: 'user' },
  },
  {
    name: 'requireAdmin sin membership administrativa',
    auth: { userId: 'user', memberships: [{ id: 'm-part', userId: 'user', eventId: 'event', role: 'PARTICIPANT', accountStatus: 'ACTIVE' }] },
    run: (h, next) => h.middleware.requireAdmin(h.req, h.res, next),
    expected: { eventId: null, actorUserId: 'user', entityType: 'ACCOUNT', entityId: 'user' },
  },
  {
    name: 'requireRole con rol ajeno a la lista',
    auth: { userId: 'user', memberships: [], currentMembership: { id: 'm-part', userId: 'user', eventId: 'event', role: 'PARTICIPANT', accountStatus: 'ACTIVE' } },
    run: (h, next) => h.middleware.requireRole('ADMIN_MUN')(h.req, h.res, next),
    expected: { eventId: 'event', actorUserId: 'user', actorMembershipId: 'm-part', actorRole: 'PARTICIPANT', entityType: 'EVENT', entityId: 'event' },
  },
];

test('cada denegacion de autorizacion se audita como DENIED y el 403 se envia aunque el log falle', async () => {
  for (const c of denialCases) {
    for (const auditError of [null, new Error('simulado')]) {
      const h = harness({ auditError });
      Object.assign(h.req, { method: 'GET', baseUrl: '/admin', route: { path: '/events' }, auth: c.auth });
      let nextCalls = 0;
      await c.run(h, () => { nextCalls++; });
      assert.equal(h.res.statusCode, 403, c.name);
      assert.equal(nextCalls, 0, c.name);
      assert.equal(h.audits.length, 1, c.name);
      const audit = h.audits[0];
      assert.equal(audit.outcome, 'DENIED', c.name);
      assert.equal(audit.actionType, 'ACCESS_DENIED', c.name);
      assert.match(audit.reason, /^Denegado GET \/admin\/events: se requiere /, c.name);
      assert.deepEqual(Object.fromEntries(Object.keys(c.expected).map(k => [k, audit[k] ?? null])), c.expected, c.name);
      assert.equal(h.errors.length, auditError ? 1 : 0, c.name);
    }
  }
});

test('sin usuario autenticado ni evento no hay denegacion que atribuir: el 403 se envia sin auditoria', async () => {
  const h = harness();
  let nextCalls = 0;
  await h.middleware.requireAdmin(h.req, h.res, () => { nextCalls++; });
  assert.equal(h.res.statusCode, 403);
  assert.equal(nextCalls, 0);
  assert.equal(h.audits.length, 0);
});

test('un acceso permitido no genera auditoria de denegacion', async () => {
  const h = harness();
  h.req.auth = { userId: 'user', memberships: [{ id: 'm-mun', userId: 'user', eventId: 'event', role: 'ADMIN_MUN', accountStatus: 'ACTIVE' }] };
  let nextCalls = 0;
  await h.middleware.requireAdmin(h.req, h.res, () => { nextCalls++; });
  await h.middleware.requireEventAdmin(async () => 'event')(h.req, h.res, () => { nextCalls++; });
  assert.equal(nextCalls, 2);
  assert.equal(h.audits.length, 0);
});

test('la auditoria de denegaciones se limita a 10 por usuario y ventana, y el 403 se mantiene', async () => {
  const h = harness();
  const participant = [{ id: 'm1', eventId: 'event', role: 'PARTICIPANT', accountStatus: 'ACTIVE' }];
  for (let i = 0; i < 15; i++) {
    const req = { header: () => 'Bearer valido', auth: { userId: 'user', memberships: participant } };
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    await h.middleware.requireEventAdmin(() => 'event')(req, res, () => {});
    assert.equal(res.statusCode, 403);
  }
  assert.equal(h.audits.length, h.middleware.DENIAL_AUDIT_LIMIT);
});

test('un usuario sin membresia activa (suspendido) recibe 401 en requireAuth y no avanza', async () => {
  const h = harness({ memberships: [] });
  await h.run();
  assert.equal(h.res.statusCode, 401);
  assert.match(h.res.body.error, /suspendida o sin membresia activa/);
  assert.equal(h.nextCalls, 0);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.authContextCalls, ['auth-user']);
});

test('requireAuth consulta Auth y contexto MUNET en cada solicitud antes de avanzar', async () => {
  const h = harness({ memberships: [{ id: 'm1', userId: 'user', eventId: 'event', role: 'PARTICIPANT', accountStatus: 'ACTIVE' }] });
  await h.run();
  assert.equal(h.res.statusCode, 403);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.authContextCalls, ['auth-user']);
  assert.equal(h.req.auth.userId, 'user');
});

test('requireAuth conserva 401 para usuario ausente y devuelve 503 ante fallo del contexto', async () => {
  const missing = harness({ authContextResult: null });
  await missing.middleware.requireAuth(missing.req, missing.res, () => { throw new Error('no debe avanzar'); });
  assert.equal(missing.res.statusCode, 401);
  assert.match(missing.res.body.error, /Usuario no registrado/);

  const failed = harness({ authContextError: new Error('db fallo') });
  await failed.middleware.requireAuth(failed.req, failed.res, () => { throw new Error('no debe avanzar'); });
  assert.equal(failed.res.statusCode, 503);
  assert.match(failed.res.body.error, /Intenta de nuevo/);
  assert.equal(failed.calls.length, 1);
  assert.deepEqual(failed.authContextCalls, ['auth-user']);
});

test('la autenticación protegida no invalida una sesión cuando Auth responde 429 o falla', async () => {
  for (const [getUserError, expected] of [
    [{ status: 429 }, 429],
    [{ status: 503 }, 503],
    [{ name: 'AuthRetryableFetchError', status: 0 }, 503],
    [{ status: 401, message: 'Invalid API key' }, 503],
  ]) {
    const h = harness({ getUserError });
    await h.run();
    assert.equal(h.res.statusCode, expected);
    assert.equal(h.nextCalls, 0);
  }
});

test('con la caché de sesión activa, membresía vacía sigue dando 401 y un rol sin permiso 403', async () => {
  const cache = require('../services/auth-token-cache.service.ts');
  cache.clearAuthTokenCache();
  const jwt = `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.s`;
  const warm = harness({ token: `Bearer ${jwt}`, memberships: [{ id: 'm', event_id: 'event', role: 'ADMIN_MUN', account_status: 'ACTIVE' }] });
  await warm.run();
  const suspended = harness({ token: `Bearer ${jwt}`, memberships: [] });
  await suspended.run();
  assert.equal(suspended.calls.length, 0, 'segunda validación servida desde caché');
  assert.equal(suspended.res.statusCode, 401);
  const participant = harness({ token: `Bearer ${jwt}`, memberships: [{ id: 'm', event_id: 'event', role: 'PARTICIPANT', account_status: 'ACTIVE' }] });
  await participant.run();
  assert.equal(participant.res.statusCode, 403);
  cache.clearAuthTokenCache();
});
