// Vision check smoke test: classify the middle frame of a few YouTube videos with the
// Workers AI vision model, exactly as the Worker does. Confirms the input format, accepts
// Meta's licence for the account on first use, and prints each verdict.
//   node evals/vision-smoke.mjs <videoId> [<videoId> ...]
// Needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (Workers AI).
import { restRunner } from '../worker/src/aigeo.js';
import { checkFrames, frameUrl, VISION_MODEL } from '../worker/src/vision.js';

const ids = process.argv.slice(2).filter((s) => /^[\w-]{11}$/.test(s));
if (!ids.length) { console.error('usage: node evals/vision-smoke.mjs <videoId> ...'); process.exit(2); }
const base = restRunner({ accountId: process.env.CLOUDFLARE_ACCOUNT_ID, apiToken: process.env.CLOUDFLARE_API_TOKEN });
const raw = new Map();
const run = async (model, input) => {
  const out = await base(model, input);
  if (input.image) raw.set(input.image.length, out?.response ?? out);
  return out;
};
const model = process.env.VISION_MODEL || VISION_MODEL;
const { verdicts, stats } = await checkFrames(ids, { run, model });
const name = { 2: 'place', 1: 'close-up', 0: 'text/graphic', '-1': 'no frame' };
const lines = [`## Vision smoke test (${model})`, '', '| Video | Frame | Verdict |', '|---|---|---|'];
for (const id of ids) lines.push(`| [${id}](https://youtube.com/shorts/${id}) | [mq2](${frameUrl(id)}) | ${verdicts.has(id) ? name[verdicts.get(id)] : 'unchecked (call failed)'} |`);
lines.push('', '```', JSON.stringify(stats), ...[...raw.values()].map((r) => JSON.stringify(r).slice(0, 300)), '```');
console.log(lines.join('\n'));
if (stats.failed === ids.length) process.exit(1);
