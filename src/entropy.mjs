/**
 * Optional semantic entropy for plan samples.
 * Uses k short samples at temperature>0, clusters by normalized text similarity.
 * No external API calls; provider-agnostic.
 */

function normalize(text) {
  return String(text || '').toLowerCase()
    .replace(/```[\s\S]*?```/g, '')
    .replace(/[^\w\s]/g, '')
    .split(/\s+/)
    .filter(Boolean)
    .sort()
    .join(' ');
}

function similarity(a, b) {
  const sa = new Set(a.split(' '));
  const sb = new Set(b.split(' '));
  if (!sa.size || !sb.size) return 0;
  const inter = [...sa].filter(x => sb.has(x)).length;
  return inter / (sa.size + sb.size - inter); // Jaccard
}

/** Shannon entropy over clusters (nats). */
export function semanticEntropy(samples, threshold = 0.6) {
  if (!samples.length) return 0;
  const clusters = [];
  for (const text of samples) {
    const norm = normalize(text);
    let placed = false;
    for (const c of clusters) {
      if (similarity(norm, c.rep) >= threshold) {
        c.count++;
        placed = true;
        break;
      }
    }
    if (!placed) clusters.push({ rep: norm, count: 1 });
  }
  const n = samples.length;
  return -clusters.reduce((h, c) => h + (c.count / n) * Math.log(c.count / n), 0);
}
