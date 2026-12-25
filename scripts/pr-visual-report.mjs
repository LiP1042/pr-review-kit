import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const IMAGE_RE = /\.(png|jpe?g|webp|gif|svg)$/i;
const SCREENSHOT_RE = /\.(png|jpe?g|webp|gif)$/i;
const MAX_IMAGE_BYTES = 1536 * 1024;
const MAX_IMAGES = 8;

const MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function parseNameStatus(raw) {
  const tokens = String(raw || '').split('\0').filter((t) => t.length > 0);
  const entries = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const code = tokens[i];
    if (!code) continue;
    const status = code[0];
    if (status === 'R' || status === 'C') {
      const oldPath = tokens[i + 1] || '';
      const newPath = tokens[i + 2] || '';
      i += 2;
      if (newPath) entries.push({ status, path: newPath, oldPath });
    } else {
      const filePath = tokens[i + 1] || '';
      i += 1;
      if (filePath) entries.push({ status, path: filePath });
    }
  }
  return entries;
}

export function extractImageChanges(entries) {
  return entries.filter((e) => IMAGE_RE.test(e.path)).slice(0, MAX_IMAGES);
}

export function buildMermaidImpactGraph(files) {
  const counts = new Map();
  for (const file of files) {
    const idx = file.indexOf('/');
    const area = idx >= 0 ? file.slice(0, idx) : '(root)';
    counts.set(area, (counts.get(area) || 0) + 1);
  }
  const areas = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 12);
  if (areas.length < 2 && files.length < 4) return '';
  const lines = [
    'flowchart LR',
    `  PR["PR Changes (${files.length} files)"]`,
  ];
  areas.forEach(([area, count], index) => {
    const safeLabel = area.replaceAll('"', "'");
    lines.push(`  PR --> A${index}["${safeLabel} (${count})"]`);
  });
  return lines.join('\n');
}

function rawImageUrl(repo, sha, filePath) {
  const encoded = filePath.split('/').map((seg) => encodeURIComponent(seg)).join('/');
  return `https://github.com/${repo}/blob/${sha}/${encoded}?raw=true`;
}

export function buildGitHubVisualMarkdown({ repo, baseSha, headSha, files, imageChanges, gate, runUrl }) {
  const tier = gate?.risk?.tier || 'LOW';
  const verdict = gate?.verdict || 'PASS';
  const codeLines = gate?.changedCodeLines ?? 0;
  const vp = gate?.visualProof;
  const visualStatus = vp?.missingVisualProof
    ? 'Missing'
    : vp?.hasVisualProof
      ? 'Present'
      : 'N/A';

  const parts = [
    '<table>',
    '<thead><tr><th>Risk Tier</th><th>Files</th><th>Non-Test Lines</th><th>Visual Proof</th><th>Mechanical Gate</th></tr></thead>',
    `<tbody><tr><td><code>${escapeHtml(tier)}</code></td><td>${files.length}</td><td>${codeLines}</td><td>${escapeHtml(visualStatus)}</td><td><strong>${escapeHtml(verdict)}</strong></td></tr></tbody>`,
    '</table>',
  ];

  if (imageChanges.length > 0 && repo && baseSha && headSha) {
    parts.push('');
    parts.push(`<details open><summary><strong>Visual Changes (${imageChanges.length} image(s))</strong></summary>`);
    parts.push('');
    parts.push('<table>');
    parts.push('<thead><tr><th>File</th><th>Before</th><th>After</th></tr></thead>');
    parts.push('<tbody>');
    for (const img of imageChanges) {
      const alt = escapeHtml(img.path);
      const beforePath = img.oldPath || img.path;
      const beforeCell = img.status === 'A'
        ? '<em>(new)</em>'
        : `<img width="380" alt="Before ${alt}" src="${escapeHtml(rawImageUrl(repo, baseSha, beforePath))}" />`;
      const afterCell = img.status === 'D'
        ? '<em>(deleted)</em>'
        : `<img width="380" alt="After ${alt}" src="${escapeHtml(rawImageUrl(repo, headSha, img.path))}" />`;
      parts.push(`<tr><td><code>${alt}</code></td><td>${beforeCell}</td><td>${afterCell}</td></tr>`);
    }
    parts.push('</tbody>');
    parts.push('</table>');
    parts.push('</details>');
  }

  const mermaid = buildMermaidImpactGraph(files);
  if (mermaid) {
    parts.push('');
    parts.push('<details><summary><strong>Module Impact Map</strong></summary>');
    parts.push('');
    parts.push('```mermaid');
    parts.push(mermaid);
    parts.push('```');
    parts.push('');
    parts.push('</details>');
  }

  if (runUrl) {
    parts.push('');
    parts.push(`📊 **Interactive HTML Visual Report:** Download \`pr-visual-report\` artifact from [this workflow run](${runUrl}).`);
  }

  return parts.join('\n');
}

function tierColor(tier) {
  if (tier === 'HIGH') return '#c62828';
  if (tier === 'MEDIUM') return '#b26a00';
  return '#2e7d32';
}

function verdictColor(verdict) {
  if (verdict === 'BLOCK') return '#c62828';
  if (verdict === 'ESCALATE') return '#b26a00';
  if (verdict === 'PASS') return '#2e7d32';
  return '#455a64';
}

function renderGalleryCard(item) {
  const label = escapeHtml(item.label || item.path || 'Visual');
  if (item.kind === 'screenshot') {
    return [
      '<figure class="card shot">',
      `<figcaption>${label}</figcaption>`,
      `<img alt="${label}" src="${escapeHtml(item.dataUri)}" />`,
      '</figure>',
    ].join('');
  }
  const before = item.beforeUri
    ? `<img alt="Before ${label}" src="${escapeHtml(item.beforeUri)}" />`
    : '<div class="empty">New asset</div>';
  const after = item.afterUri
    ? `<img alt="After ${label}" src="${escapeHtml(item.afterUri)}" />`
    : '<div class="empty">Deleted asset</div>';
  return [
    '<div class="card diff-card">',
    `<div class="card-title"><code>${label}</code></div>`,
    '<div class="pair">',
    `<div><div class="side-label">Before</div>${before}</div>`,
    `<div><div class="side-label">After</div>${after}</div>`,
    '</div>',
    '</div>',
  ].join('');
}

export function buildVisualHtmlReport({ title, prNumber, repo, baseSha, headSha, gate, ai, files, galleryItems = [] }) {
  const tier = gate?.risk?.tier || 'LOW';
  const gateVerdict = gate?.verdict || 'PASS';
  const aiVerdict = ai?.verdict || 'DELEGATED';
  const aiProvider = ai?.provider || 'mechanical-only';
  const codeLines = gate?.changedCodeLines ?? 0;
  const budget = 500;
  const pct = Math.min(100, Math.round((codeLines / budget) * 100));
  const blockers = Array.isArray(gate?.blockers) ? gate.blockers : [];
  const warnings = Array.isArray(gate?.warnings) ? gate.warnings : [];
  const findings = Array.isArray(ai?.findings) ? ai.findings : [];
  const visualProof = gate?.visualProof || { touchedUiCount: 0, hasVisualProof: false, missingVisualProof: false };

  const galleryHtml = galleryItems.length > 0
    ? galleryItems.map(renderGalleryCard).join('\n')
    : '<div class="empty">No changed image assets or captured screenshots attached to this PR.</div>';

  const blockersHtml = blockers.length > 0
    ? blockers.map((b) => `<li class="bad"><code>${escapeHtml(b.kind)}</code> — <code>${escapeHtml(b.file)}</code></li>`).join('')
    : '<li class="ok">0 mechanical blockers</li>';

  const warningsHtml = warnings.length > 0
    ? warnings.map((w) => `<li class="warn"><code>${escapeHtml(w.kind)}</code> — ${escapeHtml(w.file)}</li>`).join('')
    : '<li class="ok">0 mechanical warnings</li>';

  const findingsHtml = findings.length > 0
    ? findings.map((f) => `<li>${escapeHtml(f)}</li>`).join('')
    : '<li class="ok">No findings reported.</li>';

  const filesHtml = files.map((f) => {
    const isHigh = (gate?.risk?.high || []).includes(f);
    const isMedium = (gate?.risk?.medium || []).includes(f);
    const badge = isHigh ? 'HIGH' : isMedium ? 'MEDIUM' : 'LOW';
    return `<tr><td><code>${escapeHtml(f)}</code></td><td><span class="pill" style="background:${tierColor(badge)}">${badge}</span></td></tr>`;
  }).join('');

  const heading = prNumber ? `PR #${escapeHtml(prNumber)}: ${escapeHtml(title || 'Pull Request')}` : escapeHtml(title || 'Pull Request Report');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${heading}</title>
<style>
:root{--bg:#f6f7f9;--card:#fff;--fg:#182026;--muted:#5c6b73;--border:#dde2e7;--track:#e6eaef}
@media (prefers-color-scheme:dark){:root{--bg:#111418;--card:#1b2026;--fg:#edf1f5;--muted:#9aa5b1;--border:#2c3440;--track:#262d36}}
*{box-sizing:border-box}
body{margin:0;padding:24px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--fg);line-height:1.45}
.wrap{max-width:1120px;margin:0 auto}
header{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:20px 24px;margin-bottom:16px}
.meta{color:var(--muted);font-size:13px;margin-top:6px}
.badges{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}
.pill{display:inline-block;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:700;color:#fff;letter-spacing:.02em}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-bottom:16px}
.kpi{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:14px 16px}
.kpi .label{font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
.kpi .val{font-size:22px;font-weight:700;margin-top:4px}
.bar{height:8px;background:var(--track);border-radius:999px;overflow:hidden;margin-top:8px}
.bar>span{display:block;height:100%;background:${codeLines > budget ? '#c62828' : '#2e7d32'}}
section{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:18px 22px;margin-bottom:16px}
h1{margin:0;font-size:22px}
h2{margin:0 0 12px;font-size:16px}
.gallery{display:grid;grid-template-columns:1fr;gap:14px}
.card{border:1px solid var(--border);border-radius:10px;padding:12px;background:var(--bg)}
.card-title{margin-bottom:10px;font-size:13px}
.pair{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px}
.side-label{font-size:11px;font-weight:700;color:var(--muted);text-transform:uppercase;margin-bottom:6px}
img{max-width:100%;height:auto;border-radius:6px;border:1px solid var(--border);background:#fff}
figcaption{font-size:13px;font-weight:600;margin-bottom:8px}
.empty{color:var(--muted);font-style:italic;padding:12px;border:1px dashed var(--border);border-radius:8px;text-align:center}
ul{margin:0;padding-left:20px}
li{margin:4px 0}
li.ok{color:#2e7d32}
li.warn{color:#b26a00}
li.bad{color:#c62828}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--border)}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
</style>
</head>
<body>
<div class="wrap">
<header>
<h1>${heading}</h1>
<div class="meta">${escapeHtml(repo || 'repository')} &middot; <code>${escapeHtml((baseSha || '').slice(0, 7))}</code> &rarr; <code>${escapeHtml((headSha || '').slice(0, 7))}</code></div>
<div class="badges">
<span class="pill" style="background:${tierColor(tier)}">RISK: ${escapeHtml(tier)}</span>
<span class="pill" style="background:${verdictColor(gateVerdict)}">GATE: ${escapeHtml(gateVerdict)}</span>
<span class="pill" style="background:${verdictColor(aiVerdict)}">AI: ${escapeHtml(aiVerdict)} (${escapeHtml(aiProvider)})</span>
</div>
</header>
<div class="kpis">
<div class="kpi"><div class="label">Changed Files</div><div class="val">${files.length}</div></div>
<div class="kpi"><div class="label">Non-Test Lines</div><div class="val">${codeLines}</div><div class="bar"><span style="width:${pct}%"></span></div></div>
<div class="kpi"><div class="label">Visual Proof</div><div class="val">${visualProof.missingVisualProof ? 'Missing' : visualProof.hasVisualProof ? 'Present' : 'N/A'}</div></div>
<div class="kpi"><div class="label">Blockers / Warnings</div><div class="val">${blockers.length} / ${warnings.length}</div></div>
</div>
<section>
<h2>Visual Gallery</h2>
<div class="gallery">${galleryHtml}</div>
</section>
<section>
<h2>Mechanical Checks</h2>
<ul>${blockersHtml}${warningsHtml}</ul>
</section>
<section>
<h2>2nd-Model Review Summary</h2>
<p>${escapeHtml(ai?.summary || 'No AI review summary provided.')}</p>
<ul>${findingsHtml}</ul>
</section>
<section>
<h2>Changed Files (${files.length})</h2>
<table><thead><tr><th>Path</th><th>Tier</th></tr></thead><tbody>${filesHtml}</tbody></table>
</section>
</div>
</body>
</html>
`;
}

function readGitBlobDataUri(sha, filePath) {
  if (!sha || !filePath) return '';
  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME_MAP[ext];
  if (!mime) return '';
  try {
    const buf = execFileSync('git', ['show', `${sha}:${filePath}`], {
      maxBuffer: MAX_IMAGE_BYTES + 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (buf.length > MAX_IMAGE_BYTES) return '';
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return '';
  }
}

function collectScreenshots(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  const items = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (items.length >= MAX_IMAGES) break;
    if (!SCREENSHOT_RE.test(name)) continue;
    const full = path.join(dir, name);
    try {
      const stat = fs.statSync(full);
      if (!stat.isFile() || stat.size > MAX_IMAGE_BYTES) continue;
      const ext = path.extname(name).toLowerCase();
      const mime = MIME_MAP[ext];
      const buf = fs.readFileSync(full);
      items.push({ kind: 'screenshot', label: name, dataUri: `data:${mime};base64,${buf.toString('base64')}` });
    } catch {
      continue;
    }
  }
  return items;
}

function runCli(argv) {
  let gatePath = '';
  let aiPath = '';
  let baseSha = 'origin/main';
  let headSha = 'HEAD';
  let repo = process.env.REPO_NAME || '';
  let prNumber = process.env.PR_NUMBER || '';
  let title = process.env.PR_TITLE || 'Pull Request';
  let screenshotsDir = process.env.SCREENSHOTS_DIR || '';
  let runUrl = process.env.RUN_URL || '';
  let htmlOut = '/tmp/pr-visual-report.html';
  let mdOut = '/tmp/pr-visual.md';

  for (let i = 0; i < argv.length; i += 1) {
    const val = argv[i + 1];
    if (argv[i] === '--gate' && val) { gatePath = val; i += 1; }
    else if (argv[i] === '--ai' && val) { aiPath = val; i += 1; }
    else if (argv[i] === '--base' && val) { baseSha = val; i += 1; }
    else if (argv[i] === '--head' && val) { headSha = val; i += 1; }
    else if (argv[i] === '--repo' && val) { repo = val; i += 1; }
    else if (argv[i] === '--pr-number' && val) { prNumber = val; i += 1; }
    else if (argv[i] === '--pr-title' && val) { title = val; i += 1; }
    else if (argv[i] === '--screenshots-dir' && val) { screenshotsDir = val; i += 1; }
    else if (argv[i] === '--run-url' && val) { runUrl = val; i += 1; }
    else if (argv[i] === '--html-out' && val) { htmlOut = val; i += 1; }
    else if (argv[i] === '--md-out' && val) { mdOut = val; i += 1; }
  }

  const gate = gatePath && fs.existsSync(gatePath) ? JSON.parse(fs.readFileSync(gatePath, 'utf8')) : { verdict: 'PASS', risk: { tier: 'LOW', high: [], medium: [] }, blockers: [], warnings: [], changedCodeLines: 0 };
  const ai = aiPath && fs.existsSync(aiPath) ? JSON.parse(fs.readFileSync(aiPath, 'utf8')) : { verdict: 'DELEGATED', provider: 'mechanical-only', summary: '', findings: [] };

  const rawStatus = execFileSync('git', ['-c', 'core.quotepath=false', 'diff', '-z', '--name-status', `${baseSha}...${headSha}`], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  const entries = parseNameStatus(rawStatus);
  const files = entries.map((e) => e.path);
  const imageChanges = extractImageChanges(entries);

  const galleryItems = imageChanges.map((img) => ({
    kind: 'diff',
    path: img.path,
    beforeUri: img.status === 'A' ? '' : readGitBlobDataUri(baseSha, img.oldPath || img.path),
    afterUri: img.status === 'D' ? '' : readGitBlobDataUri(headSha, img.path),
  }));
  galleryItems.push(...collectScreenshots(screenshotsDir));

  const html = buildVisualHtmlReport({ title, prNumber, repo, baseSha, headSha, gate, ai, files, galleryItems });
  const md = buildGitHubVisualMarkdown({ repo, baseSha, headSha, files, imageChanges, gate, runUrl });

  fs.writeFileSync(htmlOut, html, 'utf8');
  fs.writeFileSync(mdOut, `${md}\n`, 'utf8');
}

const isEntrypoint = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));
if (isEntrypoint) {
  runCli(process.argv.slice(2));
}
