// Self-healing sweep for Shorts covers. queue.js calls sweep() at the start of EVERY tick (the workflow file is untouched).
//
//   node thumb_sweep.js          re-sets the cover where it is missing
//   node thumb_sweep.js --dry    prints what it would do, calls thumbnails.set never
//
// For queue items posted in the last SWEEP_DAYS (default 3) that have a videoId and a
// portrait `cover`: if processing has succeeded and snippet.thumbnails.shortsAspectRatio
// is absent, the Short is showing YouTube's auto frame, so call thumbnails.set again and
// verify. Read-only on queue.json (it is never written). Max SWEEP_MAX_SETS (2) sets per run.
// Quota: videos.list = 1 unit (one batched call for all candidates), thumbnails.set = 50,
// so a worst-case tick is 101 units of the 10,000/day default.
// Never fails the run: every problem is a ::warning:: and exit code stays 0.

import './net.js';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {loadEnv, getAccessToken, coverShape, setShortThumbnail, confirmShortsThumb} from './lib.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DRY = process.argv.includes('--dry');
const DAYS = Number(process.env.SWEEP_DAYS || 3);
const MAX_SETS = Number(process.env.SWEEP_MAX_SETS || 2);   // 2 per tick keeps the run inside the job's 5 min limit and ~100 quota units

export async function sweep() {
  const items = JSON.parse(readFileSync(join(HERE, 'queue.json'), 'utf8'));
  const cutoff = Date.now() - DAYS * 86400000;
  const cands = items.filter((it) =>
    it.videoId && it.posted && Date.parse(it.posted) >= cutoff && /^https?:\/\//i.test(it.cover || ''));
  console.log(`thumb sweep${DRY ? ' (dry)' : ''}: ${cands.length} item(s) posted in the last ${DAYS} day(s) with a videoId and cover`);
  if (!cands.length) return;

  const env = loadEnv();
  const token = await getAccessToken(env);
  const r = await fetch(
    `https://www.googleapis.com/youtube/v3/videos?part=snippet,processingDetails&id=${cands.map((c) => c.videoId).join(',')}`,
    {headers: {Authorization: `Bearer ${token}`}}
  );
  if (!r.ok) { console.log(`::warning::thumb sweep: videos.list ${r.status} ${(await r.text()).slice(0, 160)}`); return; }
  const byId = new Map(((await r.json()).items || []).map((v) => [v.id, v]));

  let sets = 0;
  for (const it of cands) {
    const v = byId.get(it.videoId);
    const tag = `${it.videoId} "${(it.title || '').slice(0, 40)}"`;
    if (!v) { console.log(`  skip ${tag}: not returned by videos.list`); continue; }
    if (v.snippet?.thumbnails?.shortsAspectRatio) { console.log(`  ok   ${tag}: shortsAspectRatio present`); continue; }
    const ps = v.processingDetails?.processingStatus;
    if (ps !== 'succeeded') { console.log(`  skip ${tag}: processing ${ps}`); continue; }
    if (sets >= MAX_SETS) { console.log(`  skip ${tag}: SWEEP_MAX_SETS (${MAX_SETS}) reached`); continue; }
    const shape = await coverShape(it.cover);
    if (!shape.ok || !shape.portrait) { console.log(`  skip ${tag}: cover not a usable portrait (${shape.note})`); continue; }
    if (DRY) { console.log(`  WOULD set ${tag}: processed, no shortsAspectRatio, cover ${shape.note}`); sets++; continue; }
    sets++;
    const t = await setShortThumbnail({token, videoId: it.videoId, videoBytes: null, cover: it.cover});
    if (!t.ok) { console.log(`::warning::shorts thumbnail NOT confirmed ${it.videoId} (sweep set failed: ${t.skipped})`); continue; }
    const url = await confirmShortsThumb(token, it.videoId, {everyMs: 5000, maxMs: 20000});
    console.log(url ? `shorts thumbnail APPLIED ${it.videoId} ${url} (sweep)`
                    : `::warning::shorts thumbnail NOT confirmed ${it.videoId} (sweep: set ok, no shortsAspectRatio yet; next tick re-checks)`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) sweep().catch((e) => console.log(`::warning::thumb sweep error: ${e.message}`));
