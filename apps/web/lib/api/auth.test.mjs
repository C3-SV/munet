import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const ts = createRequire(import.meta.url)('typescript');
const body = readFileSync(new URL('./auth.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(body, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;

function loadAuth(fetch) {
    const module = { exports: {} };
    vm.runInNewContext(compiled, {
        module, exports: module.exports, fetch,
        require: () => ({ API_URL: 'https://api.test', buildApiUrl: (base, path) => base + path }),
    });
    return module.exports;
}

test('el cliente de acceso conserva 429 y 503 de un gateway que no devuelve JSON', async () => {
    for (const status of [429, 503, 504]) {
        const auth = loadAuth(async () => new Response('<html>gateway</html>', { status }));
        for (const operation of [
            () => auth.loginRequest({}),
            () => auth.activateAccountRequest({}),
            () => auth.validateActivationRequest('COD1'),
            () => auth.authContextRequest('token'),
        ]) {
            await assert.rejects(operation(), error =>
                error instanceof auth.AuthRequestError && error.status === status && /espera|intenta/i.test(error.message));
        }
    }
});

test('una desconexión durante el login se comunica como problema de conexión', async () => {
    const auth = loadAuth(async () => { throw new TypeError('Failed to fetch'); });
    await assert.rejects(auth.loginRequest({}), error =>
        error instanceof auth.AuthRequestError && error.status === 503 && /conexión/i.test(error.message));
});

test('una respuesta exitosa sin JSON se muestra como fallo temporal del servicio', async () => {
    const auth = loadAuth(async () => new Response('<html>gateway</html>', { status: 200 }));
    await assert.rejects(auth.loginRequest({}), error =>
        error instanceof auth.AuthRequestError && error.status === 503 && /intenta/i.test(error.message));
});
