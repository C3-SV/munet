const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
require('ts-node').register({ project: 'apps/api/tsconfig.json' });
const validation = require('../utils/admin.validation.ts');

function harness(results, service = {}) {
  const calls = [];
  const audits = [];
  const serviceCalls = [];
  const searchCalls = [];
  const participantService = Object.fromEntries(['createParticipantAccount', 'assignDelegationCode', 'findCodeUsedByAnotherPerson'].map(name => [name, async (...args) => {
    serviceCalls.push({ name, args });
    assert.equal(typeof service[name], 'function', `Servicio inesperado: ${name}`);
    return service[name](...args);
  }]));
  const authUpdates = [];
  const client = { auth: { admin: { async updateUserById(id, attrs) { authUpdates.push({ id, attrs }); return { error: null }; } } }, from(table) {
    const call = { table, steps: [] };
    calls.push(call);
    const result = results.shift();
    assert.ok(result, `Consulta inesperada: ${table}`);
    const query = new Proxy({}, { get(_, method) {
      if (method === 'then') return (resolve, reject) => Promise.resolve(typeof result === 'function' ? result(call) : result).then(resolve, reject);
      return (...args) => { call.steps.push([method, ...args]); return query; };
    } });
    return query;
  } };
  const module = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(__dirname + '/admin.controller.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  }).outputText;
  vm.runInNewContext(code, { exports: module.exports, module, console, require(name) {
    if (name === '../lib/supabase') return { supabaseAdmin: client };
    if (name === '../utils/audit.logger') return { logAudit: async value => audits.push(value) };
    if (name === '../utils/admin.validation') return validation;
    if (name === '../services/participant-account.service') return participantService;
    if (name === '../services/participant-search.service') return { async searchParticipants(...args) {
      searchCalls.push(args);
      assert.equal(typeof service.searchParticipants, 'function', 'Busqueda inesperada');
      return service.searchParticipants(...args);
    } };
    if (name === '../services/auth-token-cache.service') return require('../services/auth-token-cache.service.ts');
    if (name === '../utils/password.utils') return require('../utils/password.utils.ts');
    if (name === '../utils/rbac.utils') return require('../utils/rbac.utils.ts');
    if (name === '../utils/auth-errors') return require('../utils/auth-errors.ts');
    if (name === 'node:crypto') return require('node:crypto');
    if (name === 'bcrypt') return { hash: async () => 'hashed-password' };
    throw new Error(name);
  } });
  const res = { statusCode: 200, headers: {}, setHeader(name, value) { this.headers[name.toLowerCase()] = value; return this; }, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  return { controller: module.exports, calls, audits, serviceCalls, searchCalls, authUpdates, res };
}

test('createEvent crea membership ADMIN_TECH y ambos muros antes de auditar', async () => {
  const h = harness([{ data: null }, { data: { id: 'event' } }, {}, {}]);
  const actor = { id: 'superadmin', userId: 'u1', role: 'ADMIN_TECH' };
  await h.controller.createEvent({ body: { name: 'Modelo', slug: 'modelo' }, auth: { userId: 'u1', currentMembership: actor } }, h.res);
  assert.equal(h.res.statusCode, 200);
  assert.equal(h.calls[2].steps[0][1].role, 'ADMIN_TECH');
  assert.equal(h.calls[3].table, 'walls');
  const walls = JSON.parse(JSON.stringify(h.calls[3].steps[0][1]));
  assert.deepEqual(walls.map(w => [w.event_id, w.name, w.wall_type, w.committee_id, w.status]), [
    ['event', 'General', 'GENERAL', null, 'ACTIVE'],
    ['event', 'Avisos', 'ANNOUNCEMENTS', null, 'ACTIVE'],
  ]);
  assert.equal(h.audits.length, 1);
  assert.equal(h.audits[0].membership, actor);
  assert.equal(h.audits[0].actionType, 'CREATE_EVENT');
});

test('createEvent revierte fisicamente hijos y evento ante errores o excepciones, sin auditar', async () => {
  for (const step of ['membership', 'walls']) {
    for (const throws of [false, true]) {
      const failure = throws ? () => { throw new Error('fallo simulado'); } : { error: { message: 'fallo simulado' } };
      const h = harness([{ data: null }, { data: { id: 'event' } }, ...(step === 'walls' ? [{}] : []), failure, {}, {}, {}]);
      await h.controller.createEvent({ body: { name: 'Modelo', slug: 'modelo' }, auth: { userId: 'u1' } }, h.res);
      assert.equal(h.res.statusCode, throws ? 500 : 400);
      const deletes = h.calls.filter(c => c.steps.some(s => s[0] === 'delete'));
      assert.deepEqual(deletes.map(c => c.table), ['walls', 'event_memberships', 'events']);
      assert.deepEqual(deletes.map(c => c.steps.find(s => s[0] === 'eq')), [
        ['eq', 'event_id', 'event'], ['eq', 'event_id', 'event'], ['eq', 'id', 'event'],
      ]);
      assert.equal(h.calls.some(c => c.steps.some(s => s[0] === 'update')), false);
      assert.equal(h.audits.length, 0);
    }
  }
});

test('createEvent intenta todos los borrados y avisa si el rollback falla', async () => {
  for (const failure of [{ error: { message: 'borrado fallido' } }, () => { throw new Error('borrado fallido'); }]) {
    const h = harness([{ data: null }, { data: { id: 'event' } }, {}, { error: { message: 'muros' } }, failure, {}, {}]);
    await h.controller.createEvent({ body: { name: 'Modelo', slug: 'modelo' } }, h.res);
    assert.equal(h.res.statusCode, 500);
    assert.match(h.res.body.error, /revision del administrador/);
    assert.deepEqual(h.calls.slice(-3).map(c => c.table), ['walls', 'event_memberships', 'events']);
    assert.equal(h.audits.length, 0);
  }
});

test('createEvent no crea hijos ni audita ante slug ocupado o error al crear evento', async () => {
  for (const results of [
    [{ data: { id: 'existing' } }],
    [{ error: { message: 'lookup' } }],
    [{ data: null }, { error: { message: 'insert' } }],
  ]) {
    const h = harness(results);
    await h.controller.createEvent({ body: { name: 'Modelo', slug: 'modelo' } }, h.res);
    assert.ok([400, 500].includes(h.res.statusCode));
    assert.ok(h.calls.every(c => c.table === 'events'));
    assert.equal(h.audits.length, 0);
  }
});

test('lista eventos con paginación estable y conteo', async () => {
  const h = harness([{ data: [{ id: 'event' }], count: 45 }]);
  const req = {
    query: { page: '2', limit: '20' },
    auth: { memberships: [{ eventId: 'event', role: 'ADMIN_MUN', accountStatus: 'ACTIVE' }] },
  };
  await h.controller.listEvents(req, h.res);
  assert.equal(h.res.body.pagination.total_pages, 3);
  assert.deepEqual(h.calls[0].steps.find(step => step[0] === 'range'), ['range', 20, 39]);
});
test('no consulta ni filtra eventos si no hay membership admin', async () => {
  const h = harness([]);
  await h.controller.listEvents({ query: {}, auth: { memberships: [] } }, h.res);
  assert.equal(h.calls.length, 0);
  assert.equal(h.res.body.events.length, 0);
});
test('rechaza paginación inválida antes de consultar', async () => {
  const h = harness([]);
  await h.controller.listEvents({ query: { page: '0' } }, h.res);
  assert.equal(h.res.statusCode, 400);
});
test('valida fechas de PATCH contra la fecha guardada', async () => {
  const h = harness([{ data: { id: 'event', start_date: '2026-10-10', end_date: '2026-10-12' } }]);
  await h.controller.updateEvent({ params: { eventId: 'event' }, body: { start_date: '2026-10-13' } }, h.res);
  assert.equal(h.res.statusCode, 400);
  assert.equal(h.calls.length, 1);
});
test('error de consulta no se reporta como registro inexistente', async () => {
  const h = harness([{ error: { message: 'offline' } }]);
  await h.controller.updateCommittee({ params: { committeeId: 'committee' }, body: { name: 'CSNU' } }, h.res);
  assert.equal(h.res.statusCode, 500);
});
test('no reporta éxito ni audita éxito si falla sincronización del muro', async () => {
  const h = harness([
    { data: { id: 'committee', event_id: 'event' } },
    { data: null },
    { data: { id: 'committee', name: 'CSNU' } },
    { error: { message: 'offline' } },
  ]);
  await h.controller.updateCommittee({ params: { committeeId: 'committee' }, body: { name: 'CSNU' } }, h.res);
  assert.equal(h.res.statusCode, 500);
  assert.equal(h.audits.length, 0);
});
test('crea comité y muro antes de auditar éxito', async () => {
  const h = harness([
    { data: { id: 'event', status: 'ACTIVE' } }, { data: null }, { data: null },
    { data: { id: 'committee' } }, { data: { id: 'wall' } },
  ]);
  await h.controller.createCommittee({ body: { event_id: 'event', name: 'CSNU', code: 'CSNU' } }, h.res);
  assert.equal(h.res.statusCode, 200);
  assert.equal(h.res.body.wall.id, 'wall');
  assert.equal(h.audits[0].actionType, 'CREATE_COMMITTEE');
  assert.equal(h.calls[4].steps[0][1].committee_id, 'committee');
});

test('lista participantes exige event_id antes de consultar', async () => {
  const h = harness([]);
  await h.controller.listParticipants({ query: {} }, h.res);
  assert.equal(h.res.statusCode, 400);
  assert.equal(h.calls.length, 0);
});

test('actualizar participante rechaza body sin campos editables', async () => {
  const h = harness([]);
  await h.controller.updateParticipant({ params: { membershipId: 'm1' }, body: {} }, h.res);
  assert.equal(h.res.statusCode, 400);
  assert.equal(h.calls.length, 0);
});

test('suspender exige motivo antes de consultar', async () => {
  const h = harness([]);
  await h.controller.suspendParticipant({ params: { membershipId: 'm1' }, body: {} }, h.res);
  assert.equal(h.res.statusCode, 400);
  assert.equal(h.calls.length, 0);
});

test('suspende cuenta activa y audita con el motivo dado', async () => {
  const h = harness([
    { data: { id: 'm1', event_id: 'event', account_status: 'ACTIVE' } },
    { data: { id: 'm1', account_status: 'SUSPENDED' } },
  ]);
  await h.controller.suspendParticipant(
    { params: { membershipId: 'm1' }, body: { reason: 'Conducta inapropiada' } },
    h.res
  );
  assert.equal(h.res.statusCode, 200);
  assert.equal(h.audits[0].actionType, 'SUSPEND_ACCOUNT');
  assert.equal(h.audits[0].reason, 'Conducta inapropiada');
});

test('no suspende una cuenta que ya esta suspendida', async () => {
  const h = harness([{ data: { id: 'm1', event_id: 'event', account_status: 'SUSPENDED' } }]);
  await h.controller.suspendParticipant(
    { params: { membershipId: 'm1' }, body: { reason: 'motivo' } },
    h.res
  );
  assert.equal(h.res.statusCode, 400);
  assert.equal(h.audits.length, 0);
});

test('no reactiva una cuenta que no esta suspendida', async () => {
  const h = harness([{ data: { id: 'm1', event_id: 'event', account_status: 'ACTIVE' } }]);
  await h.controller.reactivateParticipant(
    { params: { membershipId: 'm1' }, body: { reason: 'motivo' } },
    h.res
  );
  assert.equal(h.res.statusCode, 400);
  assert.equal(h.audits.length, 0);
});

test('restablece la contrasena inicial si la cuenta esta pendiente de activacion', async () => {
  const h = harness([
    { data: { id: 'm1', event_id: 'event', user_id: 'u1', account_status: 'PENDING_ACTIVATION', participant_code: 'C1' } },
    { data: null },
  ]);
  await h.controller.resetParticipantPassword({ params: { membershipId: 'm1' } }, h.res);
  assert.equal(h.res.statusCode, 200);
  assert.ok(h.res.body.temporary_password);
  assert.equal(h.audits[0].actionType, 'RESET_PASSWORD');
});

test('no restablece la contrasena de una cuenta suspendida', async () => {
  const h = harness([
    { data: { id: 'm1', event_id: 'event', user_id: 'u1', account_status: 'SUSPENDED', participant_code: 'C1' } },
  ]);
  await h.controller.resetParticipantPassword({ params: { membershipId: 'm1' } }, h.res);
  assert.equal(h.res.statusCode, 400);
  assert.equal(h.audits.length, 0);
});

const accountBody = () => ({
  event_id: 'event', participant_code: 'COD001', role: 'PARTICIPANT',
  first_name: 'Ana', last_name: 'Perez',
});

test('createAccount exige cada campo obligatorio sin llamar al servicio', async () => {
  for (const field of Object.keys(accountBody())) {
    const body = accountBody();
    delete body[field];
    const h = harness([]);
    await h.controller.createAccount({ body }, h.res);
    assert.equal(h.res.statusCode, 400, field);
    assert.equal(h.serviceCalls.length, 0);
    assert.equal(h.calls.length, 0);
    assert.equal(h.audits.length, 0);
  }
});

test('createAccount rechaza alias de mas de 60 caracteres', async () => {
  const h = harness([]);
  await h.controller.createAccount({ body: { ...accountBody(), alias: 'a'.repeat(61) } }, h.res);
  assert.equal(h.res.statusCode, 400);
  assert.match(h.res.body.error, /alias/);
  assert.equal(h.serviceCalls.length, 0);
  assert.equal(h.calls.length, 0);
});

test('createAccount propaga el status y error del servicio sin auditar exito', async () => {
  const h = harness([], { createParticipantAccount: async () => ({ ok: false, status: 409, error: 'Codigo duplicado' }) });
  await h.controller.createAccount({ body: accountBody() }, h.res);
  assert.equal(h.res.statusCode, 409);
  assert.equal(h.res.body.error, 'Codigo duplicado');
  assert.equal(h.serviceCalls.length, 1);
  assert.equal(h.audits.length, 0);
});

test('createAccount devuelve credenciales, codigo y warnings sin cache y audita el alta', async () => {
  const result = {
    ok: true, user: { id: 'u1' }, membership: { id: 'm1' }, profile: { first_name: 'Ana' },
    initialPassword: 'Temporal-123', delegationCode: '#001', warnings: ['Aviso del servicio'],
  };
  const h = harness([], { createParticipantAccount: async () => result });
  const actor = { id: 'admin-membership', eventId: 'event', role: 'ADMIN_MUN' };
  await h.controller.createAccount({ body: { ...accountBody(), alias: '  Ana  ' }, auth: { userId: 'admin-user', currentMembership: actor } }, h.res);
  assert.equal(h.res.statusCode, 200);
  assert.equal(h.res.headers['cache-control'], 'no-store');
  assert.equal(h.res.body.initial_password, result.initialPassword);
  assert.equal(h.res.body.delegation_code, '#001');
  assert.deepEqual(h.res.body.warnings, result.warnings);
  assert.equal(h.res.body.membership.id, 'm1');
  assert.equal(h.serviceCalls.length, 1);
  assert.equal(h.serviceCalls[0].args[0].alias, 'Ana');
  assert.equal(h.serviceCalls[0].args[0].participant_code, 'COD001');
  assert.equal(h.serviceCalls[0].args[1], 'admin-user');
  assert.equal(h.calls.length, 0);
  assert.equal(h.audits.length, 1);
  const audit = h.audits[0];
  assert.equal(audit.actionType, 'CREATE_ACCOUNT');
  assert.equal(audit.entityId, 'm1');
  assert.equal(audit.targetMembershipId, 'm1');
  assert.equal(audit.targetUserId, 'u1');
  assert.equal(audit.eventId, 'event');
  assert.equal(audit.outcome, 'SUCCESS');
  assert.equal(audit.membership, actor);
  assert.equal(audit.actorUserId, 'admin-user');
});

const freeElsewhere = async () => ({ error: null, conflict: null });

for (const assignment of [{ code: '#002', error: null }, { code: null, error: 'RPC no disponible' }]) {
  test(`createMembership devuelve 200 con codigo ${assignment.code} y warnings correspondientes`, async () => {
    const h = harness([
      { data: { id: 'event' } }, { data: { id: 'u1' } }, { data: null }, { data: { id: 'm1' } },
    ], { assignDelegationCode: async () => assignment, findCodeUsedByAnotherPerson: freeElsewhere });
    await h.controller.createMembership({ body: { ...accountBody(), user_id: 'u1' } }, h.res);
    assert.equal(h.res.statusCode, 200);
    assert.equal(h.res.body.membership.delegation_code, assignment.code);
    assert.equal(h.res.body.warnings.length, assignment.error ? 1 : 0);
    if (assignment.error) assert.match(h.res.body.warnings[0], /no se pudo asignar/);
    assert.deepEqual(h.serviceCalls.filter(call => call.name === 'assignDelegationCode'), [{ name: 'assignDelegationCode', args: ['m1'] }]);
    assert.equal(h.audits[0].actionType, 'CREATE_MEMBERSHIP');
  });
}

test('updateParticipant rechaza alias largo antes de consultar', async () => {
  const h = harness([]);
  await h.controller.updateParticipant({ params: { membershipId: 'm1' }, body: { alias: 'a'.repeat(61) } }, h.res);
  assert.equal(h.res.statusCode, 400);
  assert.match(h.res.body.error, /alias/);
  assert.equal(h.calls.length, 0);
  assert.equal(h.audits.length, 0);
});

test('updateParticipant acepta alias de 60 caracteres y recorta espacios', async () => {
  const alias = 'a'.repeat(60);
  const h = harness([{ data: { id: 'm1', event_id: 'event' } }, { data: null }]);
  await h.controller.updateParticipant({ params: { membershipId: 'm1' }, body: { alias: `  ${alias}  ` } }, h.res);
  assert.equal(h.res.statusCode, 200);
  assert.equal(h.calls[1].table, 'profiles');
  assert.equal(h.calls[1].steps.find(step => step[0] === 'update')[1].alias, alias);
  assert.deepEqual(h.calls[1].steps.find(step => step[0] === 'eq'), ['eq', 'event_membership_id', 'm1']);
  assert.equal(h.audits[0].actionType, 'UPDATE_PARTICIPANT');
});

test('listParticipants delega q recortado, paginacion y filtros y devuelve el body intacto', async () => {
  const body = { participants: [{ id: 'm1' }], pagination: { page: 2, limit: 10, total: 11, total_pages: 2 } };
  const h = harness([() => assert.fail('No debe ejecutar la consulta sin busqueda')], {
    searchParticipants: async () => ({ body }),
  });
  await h.controller.listParticipants({ query: {
    event_id: 'event', q: '  Ana Pérez  ', page: '2', limit: '10',
    committee_id: 'c1', role: 'PARTICIPANT', status: 'ACTIVE',
  } }, h.res);
  assert.equal(h.res.statusCode, 200);
  assert.equal(h.res.body, body);
  assert.deepEqual(JSON.parse(JSON.stringify(h.searchCalls)), [[{
    eventId: 'event', q: 'Ana Pérez', page: 2, limit: 10,
    filters: { committeeId: 'c1', role: 'PARTICIPANT', status: 'ACTIVE' },
  }]]);
});

test('listParticipants devuelve 400 con el error del servicio de busqueda', async () => {
  const h = harness([() => assert.fail('No debe ejecutar la consulta sin busqueda')], {
    searchParticipants: async () => ({ error: 'No se pudieron consultar los perfiles' }),
  });
  await h.controller.listParticipants({ query: { event_id: 'event', q: 'Ana' } }, h.res);
  assert.equal(h.res.statusCode, 400);
  assert.equal(h.res.body.error, 'No se pudieron consultar los perfiles');
  assert.deepEqual(JSON.parse(JSON.stringify(h.searchCalls)), [[{
    eventId: 'event', q: 'Ana', page: 1, limit: 20,
    filters: { committeeId: null, role: null, status: null },
  }]]);
});

test('listParticipants sin q o con espacios no llama al servicio de busqueda', async () => {
  for (const query of [{ event_id: 'event' }, { event_id: 'event', q: '   ' }]) {
    const h = harness([{ data: [{ id: 'm1' }], count: 1 }, { data: [{ event_membership_id: 'm1', first_name: 'Ana' }] }]);
    await h.controller.listParticipants({ query }, h.res);
    assert.equal(h.res.statusCode, 200);
    assert.equal(h.searchCalls.length, 0);
    assert.equal(h.res.body.participants[0].profile.first_name, 'Ana');
    assert.equal(h.res.body.pagination.total, 1);
    assert.deepEqual(h.calls[0].steps.find(step => step[0] === 'range'), ['range', 0, 19]);
  }
});

test('updateParticipant rechaza un comite archivado igual que la ruta dedicada', async () => {
  const h = harness([
    { data: { id: 'm1', event_id: 'event' } },
    { data: { id: 'archived', event_id: 'event', status: 'ARCHIVED' } },
  ]);
  await h.controller.updateParticipant({ params: { membershipId: 'm1' }, body: { committee_id: 'archived' } }, h.res);
  assert.equal(h.res.statusCode, 400);
  assert.equal(h.res.body.error, 'El comite esta archivado');
  assert.equal(h.calls.length, 2);
  assert.equal(h.audits.length, 0);
  assert.equal(h.calls.some(call => call.steps.some(step => step[0] === 'update')), false);
});


test('updateParticipant valida el enum y prohibe asignar roles admin antes de escribir', async () => {
  for (const role of [null, 2, {}, '', 'ADMIN', 'moderator', 'MODERADOR', 'ADMIN_TECH', 'ADMIN_MUN']) {
    const h = harness([]);
    await h.controller.updateParticipant({ params: { membershipId: 'm1' }, body: { role } }, h.res);
    assert.equal(h.res.statusCode, ['ADMIN_TECH', 'ADMIN_MUN'].includes(role) ? 403 : 400);
    assert.equal(h.calls.length, 0);
    assert.equal(h.audits.length, 0);
  }
});

test('updateParticipant no cambia el rol de un administrador por la ruta general', async () => {
  for (const role of ['ADMIN_TECH', 'ADMIN_MUN']) {
    const h = harness([{ data: { id: 'm1', event_id: 'event', role } }]);
    await h.controller.updateParticipant({ params: { membershipId: 'm1' }, body: { role: 'PARTICIPANT', first_name: 'Ana' } }, h.res);
    assert.equal(h.res.statusCode, 403);
    assert.equal(h.calls.length, 1);
    assert.equal(h.audits.length, 0);
  }
});

test('updateParticipant permite los dos roles operativos sin modificar perfiles', async () => {
  for (const role of ['PARTICIPANT', 'MODERATOR']) {
    const h = harness([{ data: { id: 'm1', event_id: 'event', user_id: 'u1', role: 'PARTICIPANT' } }, { data: { id: 'm1' } }]);
    await h.controller.updateParticipant({ params: { membershipId: 'm1' }, body: { role } }, h.res);
    assert.equal(h.res.statusCode, 200);
    assert.equal(h.calls[1].steps.find(s => s[0] === 'update')[1].role, role);
    assert.equal(h.calls.length, 2);
    assert.equal(h.audits[0].targetMembershipId, 'm1');
    assert.equal(h.audits[0].targetUserId, 'u1');
  }
});


test('acciones sobre participantes auditan actor y ambos identificadores del afectado', async () => {
  const actor = { id: 'admin', userId: 'admin-user', role: 'ADMIN_MUN' };
  for (const [method, body, account_status, extra] of [
    ['updateParticipant', { first_name: 'Ana' }, 'ACTIVE', [{}]],
    ['suspendParticipant', { reason: 'Motivo' }, 'ACTIVE', [{ data: { id: 'm1' } }]],
    ['reactivateParticipant', { reason: 'Motivo' }, 'SUSPENDED', [{ data: { id: 'm1' } }]],
    ['resetParticipantPassword', {}, 'PENDING_ACTIVATION', [{}]],
  ]) {
    const h = harness([{ data: { id: 'm1', user_id: 'u1', event_id: 'event', account_status } }, ...extra]);
    await h.controller[method]({ params: { membershipId: 'm1' }, body, auth: { userId: actor.userId, currentMembership: actor } }, h.res);
    assert.equal(h.res.statusCode, 200, method);
    assert.equal(h.audits.length, 1);
    assert.equal(h.audits[0].membership, actor, method);
    assert.equal(h.audits[0].targetMembershipId, 'm1', method);
    assert.equal(h.audits[0].targetUserId, 'u1', method);
    assert.match(h.calls[0].steps.find(s => s[0] === 'select')[1], /user_id/);
  }
});

test('createMembership audita actor y usuario de la membership creada', async () => {
  const h = harness([{ data: { id: 'event' } }, { data: { id: 'u1' } }, { data: null }, { data: { id: 'm1' } }], { assignDelegationCode: async () => ({ code: '#001' }), findCodeUsedByAnotherPerson: freeElsewhere });
  const actor = { id: 'admin', role: 'ADMIN_MUN' };
  await h.controller.createMembership({ body: { ...accountBody(), user_id: 'u1' }, auth: { currentMembership: actor } }, h.res);
  assert.equal(h.res.statusCode, 200);
  assert.equal(h.audits[0].membership, actor);
  assert.equal(h.audits[0].targetMembershipId, 'm1');
  assert.equal(h.audits[0].targetUserId, 'u1');
});

test('todas las auditorias administrativas conservan la membership del actor', () => {
  const source = fs.readFileSync(__dirname + '/admin.controller.ts', 'utf8');
  const audits = [...source.matchAll(/await logAudit\(\{([\s\S]*?)\n    \}\);/g)];
  assert.ok(audits.length >= 11);
  for (const [, body] of audits) assert.match(body, /membership: req\.auth\?\.currentMembership/);
});

test('createMembership responde 409 si el codigo ya existe en el evento y no inserta', async () => {
  const h = harness([{ data: { id: 'event' } }, { data: { id: 'u1' } }, { data: { id: 'otra' } }]);
  await h.controller.createMembership({ body: { ...accountBody(), user_id: 'u1' } }, h.res);
  assert.equal(h.res.statusCode, 409);
  assert.match(h.res.body.error, /ya existe en este evento/);
  assert.equal(h.calls.some(call => call.steps.some(step => step[0] === 'insert')), false);
  assert.equal(h.serviceCalls.length, 0);
});

test('createMembership vincula a la misma persona en otro evento, pasando su user_id a la comprobacion', async () => {
  const h = harness([{ data: { id: 'event' } }, { data: { id: 'u1' } }, { data: null }, { data: { id: 'm1' } }], {
    findCodeUsedByAnotherPerson: async () => ({ error: null, conflict: null }),
    assignDelegationCode: async () => ({ code: '#003' }),
  });
  await h.controller.createMembership({ body: { ...accountBody(), user_id: 'u1' } }, h.res);
  assert.equal(h.res.statusCode, 200);
  const check = h.serviceCalls.find(call => call.name === 'findCodeUsedByAnotherPerson');
  assert.deepEqual(JSON.parse(JSON.stringify(check.args)), [{ participantCode: 'COD001', eventId: 'event', userId: 'u1' }]);
});

test('createMembership responde 409 si el codigo es de otra persona en otro evento y no inserta', async () => {
  const h = harness([{ data: { id: 'event' } }, { data: { id: 'u1' } }, { data: null }], {
    findCodeUsedByAnotherPerson: async () => ({ error: null, conflict: 'participant_code ya lo usa otra persona en otro evento.' }),
  });
  await h.controller.createMembership({ body: { ...accountBody(), user_id: 'u1' } }, h.res);
  assert.equal(h.res.statusCode, 409);
  assert.match(h.res.body.error, /otra persona/);
  assert.equal(h.calls.some(call => call.steps.some(step => step[0] === 'insert')), false);
  assert.equal(h.audits.length, 0);
});

test('createMembership responde 500 si falla la comprobacion del codigo en otros eventos', async () => {
  const h = harness([{ data: { id: 'event' } }, { data: { id: 'u1' } }, { data: null }], {
    findCodeUsedByAnotherPerson: async () => ({ error: 'fallo', conflict: null }),
  });
  await h.controller.createMembership({ body: { ...accountBody(), user_id: 'u1' } }, h.res);
  assert.equal(h.res.statusCode, 500);
  assert.equal(h.calls.some(call => call.steps.some(step => step[0] === 'insert')), false);
});

for (const scenario of [
  { name: 'inexistente', committee: null, status: 404, error: /no encontrado/ },
  { name: 'de otro evento', committee: { id: 'c1', event_id: 'otro', status: 'ACTIVE' }, status: 400, error: /no pertenece/ },
  { name: 'archivado', committee: { id: 'c1', event_id: 'event', status: 'ARCHIVED' }, status: 400, error: /archivado/ },
]) {
  test(`createMembership rechaza un comite ${scenario.name} antes de consultar el codigo (Q01-H1)`, async () => {
    const h = harness([{ data: { id: 'event' } }, { data: { id: 'u1' } }, { data: scenario.committee }]);
    await h.controller.createMembership({ body: { ...accountBody(), user_id: 'u1', committee_id: 'c1' } }, h.res);
    assert.equal(h.res.statusCode, scenario.status);
    assert.match(h.res.body.error, scenario.error);
    assert.equal(h.calls.length, 3);
    assert.equal(h.calls[2].table, 'committees');
    assert.equal(h.calls.some(call => call.steps.some(step => step[0] === 'insert')), false);
  });
}

test('createMembership acepta un comite activo del mismo evento', async () => {
  const h = harness([
    { data: { id: 'event' } }, { data: { id: 'u1' } }, { data: { id: 'c1', event_id: 'event', status: 'ACTIVE' } },
    { data: null }, { data: { id: 'm1' } },
  ], { findCodeUsedByAnotherPerson: freeElsewhere, assignDelegationCode: async () => ({ code: '#004' }) });
  await h.controller.createMembership({ body: { ...accountBody(), user_id: 'u1', committee_id: 'c1' } }, h.res);
  assert.equal(h.res.statusCode, 200);
  assert.equal(h.calls[4].steps[0][1].committee_id, 'c1');
});

test('events-by-code ya no devuelve el rol de las membresias pendientes', async () => {
  const h = harness([{ data: [{
    id: 'm1', participant_code: 'COD001', account_status: 'PENDING_ACTIVATION', role: 'ADMIN_MUN', event_id: 'event',
    events: { id: 'event', name: 'Evento', slug: 'evento', status: 'ACTIVE', deleted_at: null },
  }] }]);
  await h.controller.getEventsByParticipantCode({ params: { participant_code: 'COD001' } }, h.res);
  assert.equal(h.res.statusCode, 200);
  const [item] = JSON.parse(JSON.stringify(h.res.body.events));
  assert.equal(item.event.id, 'event');
  assert.equal('role' in item, false);
  assert.equal('membership_id' in item, false);
  assert.deepEqual(Object.keys(item.event).sort(), ['id', 'name']);
});

test('events-by-code no filtra el mensaje de error de la base (Q01-H2)', async () => {
  for (const [status, expected] of [[429, 429], [500, 503]]) {
    const h = harness([{ data: null, status, error: { message: 'detalle interno de la base' } }]);
    await h.controller.getEventsByParticipantCode({ params: { participant_code: 'COD001' } }, h.res);
    assert.equal(h.res.statusCode, expected);
    assert.doesNotMatch(JSON.stringify(h.res.body), /detalle interno/);
  }
});

test('restablecer contraseña marca la respuesta como no cacheable en cada rama (Q02-8)', async () => {
  const pendingRow = { id: 'm1', event_id: 'event', user_id: 'u1', account_status: 'PENDING_ACTIVATION', participant_code: 'C1' };
  const activeRow = { ...pendingRow, account_status: 'ACTIVE' };
  for (const results of [
    [{ data: pendingRow }, { data: null }],
    [{ data: activeRow }, { data: [activeRow], count: 1 }, { data: { supabase_auth_user_id: 'auth1' } }],
    [{ data: { ...pendingRow, account_status: 'SUSPENDED' } }],
    [{ data: null }],
  ]) {
    const h = harness(results);
    h.supabaseAuthUpdates = [];
    await h.controller.resetParticipantPassword({ params: { membershipId: 'm1' } }, h.res);
    assert.equal(h.res.headers['cache-control'], 'no-store', `estado ${h.res.statusCode}`);
  }
});

test('no suspende una cuenta que nunca se activó y explica qué hacer (reactivación sin salida)', async () => {
  const h = harness([{ data: { id: 'm1', event_id: 'event', user_id: 'u1', account_status: 'PENDING_ACTIVATION' } }]);
  await h.controller.suspendParticipant({ params: { membershipId: 'm1' }, body: { reason: 'motivo' } }, h.res);
  assert.equal(h.res.statusCode, 400);
  assert.match(h.res.body.error, /no se ha activado/);
  assert.match(h.res.body.error, /Restablece su contraseña inicial/);
  assert.equal(h.calls.length, 1);
  assert.equal(h.audits.length, 0);
});

const suspensionRows = (status) => ({ data: { id: 'm1', event_id: 'event', user_id: 'u1', account_status: status } });

test('suspender banea al usuario en Auth cuando no le queda otra membresia activa', async () => {
  const h = harness([suspensionRows('ACTIVE'), { data: { id: 'm1' } }, { data: [] }, { data: { supabase_auth_user_id: 'auth1' } }]);
  await h.controller.suspendParticipant({ params: { membershipId: 'm1' }, body: { reason: 'motivo' } }, h.res);
  assert.equal(h.res.statusCode, 200);
  assert.deepEqual(JSON.parse(JSON.stringify(h.authUpdates)), [{ id: 'auth1', attrs: { ban_duration: '876000h' } }]);
});

test('suspender no banea si el usuario conserva otra membresia activa', async () => {
  const h = harness([suspensionRows('ACTIVE'), { data: { id: 'm1' } }, { data: [{ id: 'm2' }] }]);
  await h.controller.suspendParticipant({ params: { membershipId: 'm1' }, body: { reason: 'motivo' } }, h.res);
  assert.equal(h.res.statusCode, 200);
  assert.equal(h.authUpdates.length, 0);
});

test('reactivar quita el baneo del usuario en Auth', async () => {
  const h = harness([suspensionRows('SUSPENDED'), { data: { id: 'm1' } }, { data: { supabase_auth_user_id: 'auth1' } }]);
  await h.controller.reactivateParticipant({ params: { membershipId: 'm1' }, body: { reason: 'motivo' } }, h.res);
  assert.equal(h.res.statusCode, 200);
  assert.deepEqual(JSON.parse(JSON.stringify(h.authUpdates)), [{ id: 'auth1', attrs: { ban_duration: 'none' } }]);
});

const eventTech = (eventId = 'event') => ({ id: `tech-${eventId}`, eventId, role: 'ADMIN_TECH', accountStatus: 'ACTIVE' });
const eventAdmin = { id: 'admin', eventId: 'event', role: 'ADMIN_MUN', accountStatus: 'ACTIVE' };

test('solo el técnico activo del evento puede dar alta o vincular un ADMIN_TECH', async () => {
  const body = { ...accountBody(), user_id: 'u1', role: 'ADMIN_TECH' };
  for (const currentMembership of [eventAdmin, eventTech('otro'), { ...eventTech(), accountStatus: 'SUSPENDED' }]) {
    for (const endpoint of ['createAccount', 'createMembership']) {
      const h = harness([]);
      await h.controller[endpoint]({ body, auth: { currentMembership } }, h.res);
      assert.equal(h.res.statusCode, 403, endpoint);
      assert.equal(h.calls.length + h.serviceCalls.length + h.audits.length, 0);
    }
  }

  const actor = { currentMembership: eventTech() };
  const account = harness([], {
    createParticipantAccount: async input => ({
      ok: true, user: { id: 'u1' }, membership: { id: 'm1', role: input.role },
      profile: {}, initialPassword: 'temporal',
    }),
  });
  await account.controller.createAccount({ body, auth: actor }, account.res);
  assert.equal(account.res.statusCode, 200);
  assert.equal(account.serviceCalls[0].args[0].role, 'ADMIN_TECH');

  const link = harness([{ data: { id: 'event' } }, { data: { id: 'u1' } }, { data: null }, { data: { id: 'm1' } }], {
    assignDelegationCode: async () => ({ code: '#001' }), findCodeUsedByAnotherPerson: freeElsewhere,
  });
  await link.controller.createMembership({ body, auth: actor }, link.res);
  assert.equal(link.res.statusCode, 200);
  assert.equal(link.calls[3].steps.find(step => step[0] === 'insert')[1].role, 'ADMIN_TECH');
});

test('restablecer una contraseña de Auth exige alcance sobre toda la identidad', async () => {
  const ordinary = { id: 'm1', event_id: 'event', user_id: 'u1', account_status: 'ACTIVE', participant_code: 'C1', role: 'MODERATOR' };
  const scenarios = [
    { actor: eventAdmin, scopes: [ordinary], expected: 200 },
    { actor: eventAdmin, scopes: [{ ...ordinary, role: 'ADMIN_TECH' }], expected: 403 },
    { actor: eventAdmin, scopes: [{ ...ordinary, role: 'ADMIN_MUN' }], expected: 403 },
    { actor: eventAdmin, scopes: [ordinary, { event_id: 'otro', role: 'PARTICIPANT' }], expected: 403 },
    { actor: eventTech(), scopes: [ordinary, { event_id: 'otro', role: 'ADMIN_MUN' }], expected: 403 },
    { actor: eventTech(), other: eventTech('otro'), scopes: [ordinary, { event_id: 'otro', role: 'ADMIN_MUN' }], expected: 200 },
    { actor: eventTech(), scopes: [{ ...ordinary, role: 'ADMIN_TECH' }], expected: 200 },
    { actor: eventAdmin, scopes: null, expected: 500 },
    { actor: eventTech(), scopes: [ordinary], count: 2, expected: 500 },
  ];
  for (const { actor, other, scopes, count, expected } of scenarios) {
    const target = scopes?.[0] ?? ordinary;
    const h = harness([
      { data: target },
      { data: scopes, count: count ?? scopes?.length, error: scopes ? null : { message: 'offline' } },
      { data: { supabase_auth_user_id: 'auth1' } },
    ]);
    await h.controller.resetParticipantPassword({
      params: { membershipId: 'm1' }, auth: { currentMembership: actor, memberships: other ? [actor, other] : [actor] },
    }, h.res);
    assert.equal(h.res.statusCode, expected);
    assert.equal(h.authUpdates.length, expected === 200 ? 1 : 0);
    assert.equal(h.audits.length, expected === 200 ? 1 : 0);
    assert.ok(h.calls[1].steps.some(step => step[0] === 'eq' && step[1] === 'user_id' && step[2] === 'u1'));
    assert.ok(h.calls[1].steps.some(step => step[0] === 'is' && step[1] === 'deleted_at' && step[2] === null));
  }
});

test('ADMIN_MUN no puede regenerar la credencial inicial de otra cuenta administrativa', async () => {
  const h = harness([{ data: { id: 'm1', user_id: 'u1', event_id: 'event', role: 'ADMIN_TECH', account_status: 'PENDING_ACTIVATION' } }, {}]);
  await h.controller.resetParticipantPassword({ params: { membershipId: 'm1' }, auth: { currentMembership: eventAdmin } }, h.res);
  assert.equal(h.res.statusCode, 403);
  assert.equal(h.calls.length, 1);
  assert.equal(h.audits.length + h.authUpdates.length, 0);
});
