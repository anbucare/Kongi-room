// 저장 API 시험 (T-03-084): /api/backup·/api/feedback 의 쓰기 횟수 제한,
// 막힌 방문자는 잃는 것 없이 다른 길(파일 내보내기·메일 앱·나중에 다시)로 안내되는지, 코드 불러오기와 큰 기록 저장은 그대로인지 본다.
const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const MIN = 60 * 1000;
const OLD_SITE = 'https://anbucare.github.io';
let n = 0;

// 세는 칸은 서버 메모리에 있으므로 시험마다 새로 불러온다
async function fresh() {
  const worker = (await import(path.join(root, 'deploy/workers-kv/worker.js') + '?limits=' + (++n))).default;
  const store = new Map();
  const env = { SITE: { async put(k, v) { store.set(k, v); }, async get(k) { return store.has(k) ? store.get(k) : null; } }, SITE_VERSION: 'v1' };
  const post = (p, body, headers) => {
    const text = JSON.stringify(body);
    return worker.fetch(new Request('https://k.example' + p, { method: 'POST', body: text, headers: { 'content-length': String(Buffer.byteLength(text)), ...headers } }), env);
  };
  return { store, post, raw: (req) => worker.fetch(req, env), get: (p) => worker.fetch(new Request('https://k.example' + p), env) };
}
const SNAP = { app: 'kongi-room', v: 1, data: { album: '[]' } };
const NOTE = { text: '좋아요', kind: 'love' };
const count = (statuses, s) => statuses.filter((x) => x === s).length;

test('연달아 옮기기 코드 10번·의견 5번까지, 그 뒤 6분·12분에 하나씩, 둘은 따로 셈', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-28T00:00:00Z') });
  try {
    const { post } = await fresh();
    for (const [p, body, burst, refill] of [['/api/backup', SNAP, 10, 6 * MIN], ['/api/feedback', NOTE, 5, 12 * MIN]]) {
      const statuses = [];
      for (let i = 0; i < 100; i++) statuses.push((await post(p, body)).status);
      assert.deepEqual([count(statuses, 200), count(statuses, 429)], [burst, 100 - burst], p);
      mock.timers.tick(refill - 1000);
      assert.equal((await post(p, body)).status, 429, p);
      mock.timers.tick(1000);
      assert.deepEqual([(await post(p, body)).status, (await post(p, body)).status], [200, 429], p);
    }
  } finally { mock.timers.reset(); }
});

test('24시간 내내 요청이 와도 쓰기는 하루 375번까지 (배포할 여유를 남김)', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-28T00:00:00Z') });
  try {
    const { store, post } = await fresh();
    for (let t = 0; t < 24 * 60; t++) {
      for (let i = 0; i < 12; i++) { await post('/api/backup', SNAP); await post('/api/feedback', NOTE); }
      mock.timers.tick(MIN);
    }
    assert.ok(store.size > 360 && store.size <= 375, 'KV 쓰기 ' + store.size);
  } finally { mock.timers.reset(); }
});

test('잘못된 요청도 셈: 큰 글을 끝없이 읽게 만들지 못하도록', async () => {
  const { store, post } = await fresh();
  const statuses = [];
  for (let i = 0; i < 30; i++) statuses.push((await post('/api/backup', { data: 'a'.repeat(100001) })).status);
  assert.deepEqual([count(statuses, 400), count(statuses, 429), store.size], [10, 20, 0]);
});

test('앱이 저장할 수 있는 가장 큰 기록은 그대로 저장되고, 막힌 동안에도 받은 코드는 불러올 수 있음', async () => {
  const { post, get } = await fresh();
  // app.js recordAlbum 의 칸 전부, 메모·장소는 index.html 의 maxlength 만큼
  const html = read('index.html');
  const max = (id) => Number(new RegExp('id="' + id + '"[^>]*maxlength="(\\d+)"').exec(html)?.[1] || new RegExp('maxlength="(\\d+)"[^>]*id="' + id + '"').exec(html)[1]);
  const photo = {
    id: 1793000000000, dateStr: '2026.11.05', timeStr: '23:59', min: 180, demo: false, tod: 'night', rain: true, theme: 'christmas', pose: 'stretch', sprite: 'assets/cat_stretch.png',
    kongiMsg: '냥'.repeat(217), memo: '가'.repeat(max('polMemoInput')), no: 9999, lap: true, wakes: 99, place: '나'.repeat(max('polPlaceInput')), streak: true, note: '다'.repeat(217),
  };
  const data = { album: JSON.stringify(Array(50).fill(photo)), shelf: JSON.stringify(Array(40).fill({ id: 'treasure', icon: '🔔' })) };
  const res = await post('/api/backup', { ...SNAP, data });
  assert.equal(res.status, 200, JSON.stringify(data).length + '자');
  const { code } = await res.json();
  for (let i = 0; i < 20; i++) await post('/api/backup', SNAP);
  const back = await get('/api/backup/' + code);
  assert.equal(back.status, 200);
  assert.equal(back.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual((await back.json()).data, data);
});

test('10만 자를 넘으면 저장하지 않고, 길이를 미리 밝힌 큰 글은 읽지도 않음', async () => {
  const { store, post, raw } = await fresh();
  assert.equal((await post('/api/backup', { ...SNAP, data: { x: 'a'.repeat(100001) } })).status, 400);
  let wasRead = false;
  const big = { url: 'https://k.example/api/backup', method: 'POST', headers: new Headers({ 'content-length': '300001' }), text: async () => { wasRead = true; return JSON.stringify(SNAP); } };
  assert.equal((await raw(big)).status, 400);
  assert.equal(wasRead, false);
  assert.equal(store.size, 0);
});

test('옛 주소에서 온 기록은 받은 코드를 옛 주소가 읽을 수 있게 돌려줌', async () => {
  const { post } = await fresh();
  assert.equal((await post('/api/backup', SNAP, { origin: OLD_SITE })).headers.get('access-control-allow-origin'), OLD_SITE);
  assert.equal((await post('/api/backup', SNAP, { origin: 'https://other.example' })).headers.get('access-control-allow-origin'), null);
});

// index.html 머리의 첫 스크립트(옛 주소 → 새 주소 이동)를 가짜 브라우저에서 실행한다. fetch 가 없으면 답이 오지 않는 것으로 보고 기다림 시계를 바로 끝낸다
async function openPage(url, { saved = {}, fetch, language = 'ko-KR', agree = true } = {}) {
  const u = new URL(url), seen = { asked: [], moved: null, alerts: [], confirms: 0, cleaned: null, reloads: 0, languageReads: 0, waits: [] };
  const mem = new Map(Object.entries(saved));
  const code = /<script>([\s\S]*?)<\/script>/.exec(read('index.html'))[1];
  assert.ok(code.includes('api/backup'), '옛 주소 이동 스크립트가 첫 스크립트');
  vm.runInNewContext(code, {
    URLSearchParams, JSON, Date, clearTimeout() {}, setTimeout: (f, ms) => { seen.waits.push(ms); if (!fetch) f(); },
    location: { hostname: u.hostname, search: u.search, hash: u.hash, pathname: u.pathname, origin: u.origin, replace: (to) => { seen.moved = new URL(to); }, reload() { seen.reloads++; } },
    localStorage: { get length() { return mem.size; }, key: (i) => [...mem.keys()][i], getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) },
    document: { documentElement: { style: {} } }, navigator: { get language() { seen.languageReads++; return language; } }, history: { replaceState: (a, b, to) => { seen.cleaned = to; } },
    alert: (m) => seen.alerts.push(m), confirm: () => { seen.confirms++; return agree; },
    fetch: async (to, init = {}) => { seen.asked.push((init.method || 'GET') + ' ' + to); return fetch ? fetch() : new Promise(() => {}); },
  });
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  return { ...seen, mem };
}
const reply = (status, body) => async () => new Response(JSON.stringify(body), { status });
const NEW_SITE = 'https://kongi-room.anbu-pilot.workers.dev';

test('옛 주소: 옮기기가 되면 코드와 함께, 막히거나 실패하거나 4초 안에 답이 없으면 "나중에" 표시와 함께 새 주소로 보냄. 기록이 없으면 그냥 보냄', async () => {
  const old = OLD_SITE + '/Kongi-room/?lang=en#top', saved = { streak: '{"n":41}' };
  const carry = async (opts) => (await openPage(old, opts)).moved.searchParams.get('carry');
  assert.equal(await carry({ saved, fetch: reply(200, { code: 'ABCD2345' }) }), 'ABCD2345');
  assert.equal(await carry({ saved, fetch: reply(429, { error: 'busy' }) }), 'later');
  assert.equal(await carry({ saved, fetch: async () => { throw new TypeError('Failed to fetch'); } }), 'later');
  const slow = await openPage(old, { saved });
  assert.deepEqual([slow.waits, slow.moved.searchParams.get('carry')], [[4000], 'later']);
  const empty = await openPage(old, { fetch: reply(200, {}) });
  assert.deepEqual([empty.asked, empty.moved.href], [[], NEW_SITE + '/?lang=en#top']);
});

test('새 주소: "나중에" 표시로 오면 방이 비어 있는 사람에게만 기록이 옛 주소에 그대로 있다고 알리고, 주소에서 표시를 지움', async () => {
  for (const [language, text] of [['ko-KR', /옛 주소의 기록을 지금은 옮기지 못했어요\. 기록은 옛 주소에 그대로/], ['de-DE', /still saved under the old address/]]) {
    const seen = await openPage(NEW_SITE + '/?carry=later&lang=en', { language });
    assert.equal(seen.alerts.length, 1);
    assert.match(seen.alerts[0], text);
    assert.deepEqual([seen.cleaned, seen.asked], ['/?lang=en', []]);
  }
  const moved = await openPage(NEW_SITE + '/?carry=later', { saved: { intimacy: '{"xp":900}' } });
  assert.deepEqual([moved.alerts, moved.cleaned], [[], '/'], '이미 옮겨 와 쓰는 사람에게는 알리지 않음 (옛 기록으로 덮어쓰게 부추기지 않도록)');
  const plain = await openPage(NEW_SITE + '/');
  assert.deepEqual([plain.alerts, plain.asked, plain.languageReads], [[], [], 0], '보통 방문에서는 아무것도 하지 않음');
});

test('새 주소: 코드와 함께 오면 기록을 가져옴. 이미 기록이 있으면 먼저 묻고, 아니라고 하면 그대로 둠', async () => {
  const snap = { app: 'kongi-room', data: { intimacy: '{"xp":480}' } }, url = NEW_SITE + '/?carry=ABCD2345';
  const first = await openPage(url, { fetch: reply(200, snap) });
  assert.deepEqual([first.asked, first.mem.get('intimacy'), first.confirms, first.reloads, first.cleaned], [['GET /api/backup/ABCD2345'], '{"xp":480}', 0, 1, '/']);
  const saved = { intimacy: '{"xp":900}' };
  const no = await openPage(url, { saved, fetch: reply(200, snap), agree: false });
  assert.deepEqual([no.mem.get('intimacy'), no.confirms, no.reloads], ['{"xp":900}', 1, 0]);
  assert.equal((await openPage(url, { saved, fetch: reply(200, snap) })).mem.get('intimacy'), '{"xp":480}');
});

test('앱: 코드 만들기가 막히면 파일 내보내기를 안내하고, 의견 보내기가 막히면 메일 앱을 연다', () => {
  const app = read('app.js'), i18n = read('i18n.js');
  assert.match(app, /fetch\('\/api\/backup',\{method:'POST'[\s\S]{0,400}?if\(!r\.ok\|\|!j\.code\)throw[\s\S]{0,600}?catch\(e\)\{toast\(t\('bk\.codeFail'\)/);
  assert.match(app, /fetch\('\/api\/feedback'[\s\S]{0,200}?if\(!r\.ok\)throw[\s\S]{0,400}?catch\(e\)\{const href=fbMailto\(\)/);
  const fail = [...i18n.matchAll(/'bk\.codeFail':'([^']+)'/g)].map((m) => m[1]);
  assert.equal(fail.length, 3);
  for (const [i, word] of ['파일로 내보내기', 'export a file', 'exportiere eine Datei'].entries()) assert.ok(fail[i].includes(word), fail[i]);
});
