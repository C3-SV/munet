const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

function load(fail) {
  let queries = 0;
  const module = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(__dirname + '/walls.service.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
  const query = new Proxy({}, { get(_, method) {
    if (method === 'then') return (resolve) => { queries += 1; resolve(fail() ? { data: null, error: { message: 'boom' } } : { data: [{ id: 'w', committee_id: null }], error: null }); };
    return () => query;
  } });
  vm.runInNewContext(code, { module, exports: module.exports, Date, Promise, require(name) {
    if (name === '../lib/supabase') return { supabaseAdmin: { from: () => query } };
    if (name === '../utils/rbac.utils') return {};
    if (name === '../utils/walls.utils') return {};
    return {};
  } });
  return { walls: module.exports, count: () => queries };
}

test('lecturas con cached comparten una consulta; sin cached leen en fresco', async () => {
  const h = load(() => false);
  await Promise.all([h.walls.loadWallsByEvent('e', { cached: true }), h.walls.loadWallsByEvent('e', { cached: true })]);
  assert.equal(h.count(), 1);
  await h.walls.loadWallsByEvent('e');
  assert.equal(h.count(), 2);
  await h.walls.loadWallsByEvent('otro', { cached: true });
  assert.equal(h.count(), 3);
});

test('un error no queda en la caché', async () => {
  let failing = true;
  const h = load(() => failing);
  await assert.rejects(h.walls.loadWallsByEvent('e', { cached: true }));
  failing = false;
  const walls = await h.walls.loadWallsByEvent('e', { cached: true });
  assert.equal(walls.length, 1);
});
