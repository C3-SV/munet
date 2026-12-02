const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

test('busca en el siguiente lote de membresias activas del evento', async () => {
  const rows = Array.from({ length: 501 }, (_, i) => ({ id: String(i), name: i === 500 ? 'Mexico' : 'Otro' }));
  const calls = [];
  const client = { from() {
    const filters = [];
    let start = 0, end = 79;
    const builder = {
      select() { return this; },
      eq(key, value) { filters.push([key, value]); return this; },
      is() { return this; }, neq() { return this; }, order() { return this; },
      limit(value) { end = value - 1; return this; },
      range(a, b) { start = a; end = b; return this; },
      then(resolve) { calls.push(filters); resolve({ data: rows.slice(start, end + 1), error: null }); },
    };
    return builder;
  } };
  const source = ts.transpileModule(fs.readFileSync(require('node:path').join(__dirname, 'dm.service.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(source, { module, exports: module.exports, require(name) {
    if (name === '../lib/supabase') return { supabaseAdmin: client };
    if (name === '../utils/dm.utils') return { DM_MEMBERSHIP_SELECT: '', mapDmParticipant: row => ({ ...row, committee: '', role: '' }) };
    if (name === '../utils/posts.utils') return { normalize: value => (value ?? '').toLowerCase() };
    return {};
  } });
  const result = await module.exports.searchDmParticipants({ eventId: 'event', membership: { id: 'self' }, query: 'mexico' });
  assert.equal(result.body.participants[0]?.id, '500');
  assert.equal(calls.length, 2);
  assert.ok(calls.every(filters => filters.some(([key, value]) => key === 'event_id' && value === 'event')));
});
