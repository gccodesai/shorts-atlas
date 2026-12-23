import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseVerdict, checkFrames, frameUrl } from '../worker/src/vision.js';
import { runVision } from '../worker/src/index.js';

test('model output -> place 2, close-up 1, text or graphics 0', () => {
  assert.equal(parseVerdict({ response: '{"kind":"place","text_heavy":false}' }), 2);
  assert.equal(parseVerdict({ response: 'Sure! {"kind": "closeup", "text_heavy": false}' }), 1);
  assert.equal(parseVerdict({ response: '{"kind":"place","text_heavy":true}' }), 0, 'text over footage');
  assert.equal(parseVerdict({ response: '{"kind":"graphic"}' }), 0);
  assert.equal(parseVerdict({ response: { kind: 'place', text_heavy: false } }), 2, 'already-parsed JSON');
  assert.equal(parseVerdict({ response: 'This frame is a graphic with a quote.' }), 0, 'words, no JSON');
  assert.equal(parseVerdict({ response: 'I cannot tell.' }), null);
  assert.equal(parseVerdict(null), null);
});

const jpeg = () => new Response(new Uint8Array(5000), { status: 200 });

test('frames: the middle auto-generated frame, licence agreed once, no frame = never retried', async () => {
  const calls = [];
  let agreed = false;
  const run = async (model, input) => {
    calls.push(input);
    if (input.prompt === 'agree') { agreed = true; return { response: 'ok' }; }
    if (!agreed) throw new Error('5016: Prior to using this model, you must submit the prompt agree');
    assert.equal(typeof input.image, 'string', 'base64 image');
    return { response: input.image.length ? '{"kind":"place","text_heavy":false}' : '' };
  };
  const fetched = [];
  const fetchImpl = async (url) => { fetched.push(url); return url.includes('gone') ? new Response('', { status: 404 }) : jpeg(); };
  const { verdicts, stats } = await checkFrames(['aaaaaaaaaaa', 'gonexxxxxxx', 'aaaaaaaaaab'], { run, fetchImpl });
  assert.equal(verdicts.get('aaaaaaaaaaa'), 2);
  assert.equal(verdicts.get('gonexxxxxxx'), -1);
  assert.equal(calls.filter((c) => c.prompt === 'agree').length, 1);
  assert.ok(fetched.includes(frameUrl('aaaaaaaaaaa')) && frameUrl('x').endsWith('/mq2.jpg'));
  assert.equal(verdicts.get('aaaaaaaaaab'), 2, 'parallel call waits for the same agreement');
  assert.equal(stats.place, 2);
});

test('a failed model call leaves the Short unchecked, to try again later', async () => {
  const { verdicts, stats } = await checkFrames(['bbbbbbbbbbb'], { run: async () => { throw new Error('capacity'); }, fetchImpl: async () => jpeg() });
  assert.equal(verdicts.size, 0);
  assert.equal(stats.failed, 1);
});

test('the vision job checks a few unchecked fair Shorts and stores the verdicts', async () => {
  const store = new Map();
  const kv = { get: async (k) => (store.has(k) ? JSON.parse(store.get(k)) : null), put: async (k, v) => { store.set(k, v); } };
  // one cached theme map with three fair Shorts and one that names its place
  const results = [
    { id: 'aaaaaaaaaaa', title: 'night walk', place: { lat: 35.6, lon: 139.7, precision: 'exact' } },
    { id: 'bbbbbbbbbbb', title: 'rain', place: { lat: 48.8, lon: 2.3, precision: 'exact' } },
    { id: 'ccccccccccc', title: 'Tokyo at night', place: { lat: 35.6, lon: 139.7, precision: 'exact' } },
  ];
  const { searchKey } = await import('../worker/src/store.js');
  const { validateQuery } = await import('../worker/src/guardrails.js');
  const v = validateQuery('night walks');
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v.key + '\n')))].map((b) => b.toString(16).padStart(2, '0')).join('');
  store.set(searchKey(hash), JSON.stringify({ results }));
  store.set('trending:v1', JSON.stringify([{ q: 'night walks', n: 3, placed: 3, updatedAt: new Date().toISOString() }]));
  store.set('vision:v1', JSON.stringify({ since: new Date().toISOString(), v: { bbbbbbbbbbb: 0 } }));
  const seen = [];
  const run = async (m, input) => { seen.push(input); return { response: '{"kind":"graphic"}' }; };
  const stats = await runVision({}, { kv, aiRun: run, fetch: async () => jpeg() });
  assert.equal(stats.tried, 1, 'only the unchecked, fair one');
  assert.deepEqual(JSON.parse(store.get('vision:v1')).v, { bbbbbbbbbbb: 0, aaaaaaaaaaa: 0 });
});

test("frame verdicts are forgotten after 30 days (YouTube's limit for stored data)", async () => {
  const { readVerdicts, writeVerdicts } = await import('../worker/src/vision.js');
  const store = new Map();
  const puts = [];
  const kv = { get: async (k) => (store.has(k) ? JSON.parse(store.get(k)) : null), put: async (k, v, o) => { puts.push(o); store.set(k, v); } };
  const day = 86400000;
  const t0 = Date.parse('2026-12-01T00:00:00Z');
  await writeVerdicts(kv, { aaaaaaaaaaa: 2 }, t0);
  assert.deepEqual(await readVerdicts(kv, t0 + 10 * day), { aaaaaaaaaaa: 2 });
  await writeVerdicts(kv, { aaaaaaaaaaa: 2, bbbbbbbbbbb: 1 }, t0 + 10 * day);
  assert.ok(puts[1].expirationTtl <= 20 * 86400, 'the list still expires 30 days after it was started');
  assert.deepEqual(await readVerdicts(kv, t0 + 30 * day), {}, 'starts over');
  assert.deepEqual(await readVerdicts(kv, t0 + 10 * day, ), { aaaaaaaaaaa: 2, bbbbbbbbbbb: 1 });
});
