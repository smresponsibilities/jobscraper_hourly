import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

// COHORT-01: pairing key is the canonical requisition, not the bare
// externalJobId. Two tenants sharing id 42 previously paired as one job and
// cancelled each other's outcomes. URLs are canonicalized (host lowercased,
// hash and tracking parameters dropped) so verified aliases pair.

function canonicalUrlKey(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    for (const p of [...u.searchParams.keys()]) {
      if (/^utm_/i.test(p) || ['gh_src', 'ref', 'source'].includes(p.toLowerCase())) u.searchParams.delete(p);
    }
    let s = u.toString();
    if (s.endsWith('/') && u.pathname !== '/') s = s.slice(0, -1);
    return s.toLowerCase();
  } catch {
    return String(url || '').trim().toLowerCase().replace(/\/+$/, '');
  }
}

function rowKey(row) {
  const url = row?.job?.url;
  if (url) return canonicalUrlKey(url);
  const id = row?.job?.externalJobId;
  if (id) return `id:${id}`;
  throw new Error('Result row without url or externalJobId');
}

function cohort(report) {
  const rows = new Map();
  for (const row of report.results) {
    const key = rowKey(row);
    if (rows.has(key)) throw new Error(`Duplicate requisition in cohort: ${key}`);
    rows.set(key, row);
  }
  if (!rows.size) throw new Error('Empty cohort');
  return rows;
}

function manifestKeys(report) {
  // Manifest entries: {identityKey?, url?, externalJobId?, disposition?}.
  const entries = report?.manifest?.requisitions;
  if (!Array.isArray(entries)) return null;
  return entries.map(e => ({
    url: e?.url ? canonicalUrlKey(e.url) : null,
    externalJobId: e?.externalJobId != null ? String(e.externalJobId) : null,
    disposition: e?.disposition ?? null,
  }));
}

function manifestProfileRevision(report) {
  return typeof report?.manifest?.profileRevision === 'string' ? report.manifest.profileRevision : null;
}

export function compare(before, after) {
  const mode = report => {
    const names = (report.criteria || []).map(c => c.name);
    if (names.some(n => n.includes('receiptVerifiedRate'))) return 'live';
    if (names.some(n => n.includes('readyToSubmitRate'))) return 'dry-run';
    throw new Error('Unknown report mode');
  };
  if (mode(before) !== mode(after)) throw new Error('Different run modes');
  const a = cohort(before), b = cohort(after);

  // COHORT-01: both reports must account for the same immutable manifest. An
  // absent, extra, substituted or duplicate requisition is invalid input.
  // The manifest check runs before the cohort-equality check so a missing or
  // extra requisition names itself instead of a generic size mismatch.
  const ma = manifestKeys(before);
  const mb = manifestKeys(after);
  let manifestVerified = false;
  let denominator = a.size;
  if (ma || mb) {
    if (!ma || !mb) throw new Error('Manifest present on only one report; comparison invalid');
    if (ma.length !== mb.length) throw new Error('Different manifests; comparison invalid');
    // COHORT-01 revision pinning: runs made against different profile/résumé
    // revisions are different provenance and must not be paired. A revision on
    // one side only is also invalid (half-pinned provenance).
    const revA = manifestProfileRevision(before);
    const revB = manifestProfileRevision(after);
    if (revA !== revB) throw new Error(revA && revB ? `Different profile revisions (${revA} vs ${revB}); comparison invalid` : 'Profile revision present on only one manifest; comparison invalid');
    const claim = (entries, rows, label) => {
      const used = new Map();
      for (const entry of entries) {
        const match = [...rows.keys()].find(k => {
          if (entry.url && k === entry.url) return true;
          if (!entry.url && entry.externalJobId && k === `id:${entry.externalJobId}`) return true;
          return false;
        });
        if (match) {
          if (used.has(match)) throw new Error(`Duplicate manifest entry for ${match}`);
          used.set(match, entry);
        } else if (!entry.disposition) {
          throw new Error(`Manifest requisition missing from ${label} results and has no disposition: ${entry.url || entry.externalJobId}`);
        }
      }
      for (const k of rows.keys()) {
        if (!used.has(k) && !entries.some(e => e.disposition && ((e.url && e.url === k) || (!e.url && e.externalJobId && `id:${e.externalJobId}` === k)))) {
          throw new Error(`Result row not present in manifest: ${k}`);
        }
      }
      return used;
    };
    claim(ma, a, 'baseline');
    claim(mb, b, 'candidate');
    manifestVerified = true;
    denominator = ma.length;
  }
  if (a.size !== b.size || [...a.keys()].some(k => !b.has(k))) throw new Error('Different cohorts; comparison invalid');

  const losses = [], gains = [];
  for (const [key, old] of a) {
    const next = b.get(key);
    for (const field of ['readyToSubmit','receiptVerified']) {
      if (typeof old[field] !== 'boolean' || typeof next[field] !== 'boolean') throw new Error('Missing outcome: '+field);
      if (old[field] !== next[field]) (old[field] ? losses : gains).push({key,field});
    }
  }
  return { compared:a.size, denominator, manifestVerified, losses, gains };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [before, after] = process.argv.slice(2);
    if (!before || !after) throw new Error('Expected baseline.json candidate.json from the same mode and frozen cohort');
    const read = file => JSON.parse(fs.readFileSync(file,'utf8'));
    const result = compare(read(before),read(after));
    console.log(JSON.stringify(result,null,2));
    process.exitCode = result.losses.length ? 1 : 0;
  } catch (error) { console.error(error.message); process.exitCode = 2; }
}

