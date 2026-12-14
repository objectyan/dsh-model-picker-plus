// 更新检查的契约测试：三态、双源、TTL、冷却、在途去重、RPC 信封。
import { parseVersion, compareVersions, resolveUpdatePayload, createUpdateChecker, registerUpdateRpc, RPC_NAMESPACE } from '../usage-host.js';

let failed = 0;
const check = (label, ok, detail) => {
  if (ok) { console.log('  PASS', label); return; }
  failed++;
  console.log('  FAIL', label, detail === undefined ? '' : '—', typeof detail === 'string' ? detail : JSON.stringify(detail));
};

console.log('== version parsing ==');
check('parses a plain version', JSON.stringify(parseVersion('0.7.4')) === JSON.stringify({ major: 0, minor: 7, patch: 4, pre: '' }));
check('parses a v-prefixed prerelease', parseVersion('v1.2.3-alpha.1')?.pre === 'alpha.1');
check('rejects garbage', parseVersion('latest') === null);
check('newer patch wins', compareVersions('0.7.5', '0.7.4') === 1);
check('equal versions tie', compareVersions('0.7.4', '0.7.4') === 0);
check('prerelease sorts below the release', compareVersions('0.7.4-alpha.1', '0.7.4') === -1);
check('unparsable comparison stays unknown', compareVersions('0.7.4', 'nope') === null);

console.log('== tri-state payload ==');
check('newer tag means update', resolveUpdatePayload('0.7.4', 'v0.7.5').hasUpdate === true);
check('same tag means up to date', resolveUpdatePayload('0.7.4', '0.7.4').hasUpdate === false);
check('unparsable tag stays unknown, never latest', resolveUpdatePayload('0.7.4', 'nope').hasUpdate === null);
check('unknown carries a reason', resolveUpdatePayload('0.7.4', 'nope').reason === 'latest-unparsable');

console.log('== checker: dual source ==');
const jsonResponse = (tag) => ({ ok: true, json: async () => ({ tag_name: tag }), headers: { get: () => null } });
const redirectResponse = (tag) => ({ ok: false, headers: { get: () => `https://github.com/objectyan/dsh-model-picker-plus/releases/tag/${tag}` } });
const failingFetch = async () => { throw new Error('offline'); };
{
  let calls = 0;
  const checker = createUpdateChecker({ currentVersion: '0.7.4', fetch: async (url) => { calls++; return jsonResponse('v0.7.5'); } });
  const result = await checker.check();
  check('api source is used first', result.source === 'api' && calls === 1);
  check('api source resolves the update', result.hasUpdate === true && result.latestTag === 'v0.7.5');
  const cached = await checker.check();
  check('ttl cache avoids a second fetch', cached.cached === true && calls === 1);
}
{
  const urls = [];
  const checker = createUpdateChecker({ currentVersion: '0.7.4', fetch: async (url) => { urls.push(url); return urls.length === 1 ? { ok: false, headers: { get: () => null }, json: async () => ({}) } : redirectResponse('v0.7.6'); } });
  const result = await checker.check();
  check('api failure falls back to the redirect source', result.source === 'redirect' && urls.length === 2);
  check('fallback source still resolves', result.hasUpdate === true && result.latestTag === 'v0.7.6');
}
{
  const checker = createUpdateChecker({ currentVersion: '0.7.4', fetch: failingFetch });
  const result = await checker.check({ manual: true });
  check('both sources failing is unknown, not up to date', result.hasUpdate === null && result.source === null);
  const throttled = await checker.check({ manual: true });
  check('manual cooldown reports throttled', throttled.throttled === true);
}
{
  let resolveFetch;
  const fetchOnce = () => new Promise((resolve) => { resolveFetch = () => resolve(jsonResponse('v0.7.5')); });
  let calls = 0;
  const checker = createUpdateChecker({ currentVersion: '0.7.4', fetch: async () => { calls++; return fetchOnce(); } });
  const first = checker.check();
  const second = checker.check();
  resolveFetch();
  const [a, b] = await Promise.all([first, second]);
  check('in-flight checks share one request', calls === 1 && a.latestTag === b.latestTag);
}

console.log('== update rpc ==');
{
  let registered = null;
  const connection = { fetch: { register: (entry) => { registered = entry; } } };
  const updater = createUpdateChecker({ currentVersion: '0.7.4', fetch: async () => jsonResponse('v0.7.5') });
  check('registers the endpoint', registerUpdateRpc(connection, updater) === true && registered?.path === `/api/${RPC_NAMESPACE}/update`);
  const send = (body, headers = { 'content-type': 'application/json' }) => registered.fetch(new Request('http://127.0.0.1/api', { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) }));
  const ok = await (await send({ type: 'client-request', rpcId: 'r1', method: `${RPC_NAMESPACE}/update`, payload: {} })).json();
  check('answers with the same rpc id', ok.rpcId === 'r1' && ok.type === 'server-response');
  check('answers with the tri-state value', ok.result?.ok === true && typeof ok.result.value.hasUpdate === 'boolean');
  const wrongType = await send({}, { 'content-type': 'text/plain' });
  check('rejects a non-json content type', wrongType.status === 415);
  const badField = await (await send({ type: 'client-request', rpcId: 'r2', method: `${RPC_NAMESPACE}/update`, payload: { nope: 1 } })).json();
  check('rejects unknown payload fields', badField.result?.ok === false && badField.result.error.code === 'BAD_REQUEST');
}

if (failed) { console.log(`\n${failed} CHECK(S) FAILED`); process.exit(1); }
console.log('\nALL CHECKS PASSED');
