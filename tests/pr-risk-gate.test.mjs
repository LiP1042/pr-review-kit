import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CONFIG,
  checkTestCoupling,
  checkVisualProof,
  classifyFiles,
  evaluatePrDiff,
  formatMarkdown,
  scanAddedLines,
} from '../scripts/pr-risk-gate.mjs';
import {
  buildGitDiffArgs,
  buildReviewPrompt,
  normalizeFindings,
  parseDiffAddedLines,
  redactSecrets,
  resolveFinalVerdict,
  selectModelForTier,
} from '../scripts/pr-ai-review.mjs';
import {
  buildGitHubVisualMarkdown,
  buildVisualHtmlReport,
} from '../scripts/pr-visual-report.mjs';

test('classifies low-risk documentation and asset edits as LOW', () => {
  const risk = classifyFiles(['docs/guide.md', 'assets/logo.svg'], DEFAULT_CONFIG);
  assert.equal(risk.tier, 'LOW');
  assert.equal(risk.high.length, 0);
});

test('classifies workflow and server edits as HIGH one-way door', () => {
  const risk = classifyFiles(['.github/workflows/checks.yml', 'server/index.mjs'], DEFAULT_CONFIG);
  assert.equal(risk.tier, 'HIGH');
  assert.deepEqual(risk.high, ['.github/workflows/checks.yml', 'server/index.mjs']);
});

test('classifies scripts edits as MEDIUM', () => {
  const risk = classifyFiles(['scripts/check-invariants.mjs'], DEFAULT_CONFIG);
  assert.equal(risk.tier, 'MEDIUM');
});

test('blocks added secrets and merge conflict markers', () => {
  const fakeKey = ['AIza', 'SyA12345678901234567890123456789012345'].join('');
  const diff = [
    '+++ b/src/config.ts',
    `+const k = "${fakeKey}";`,
    '+<<<<<<< HEAD',
  ].join('\n');
  const { blockers } = scanAddedLines(diff, DEFAULT_CONFIG);
  assert.equal(blockers.length, 2);
  assert.equal(blockers[0].kind, 'secret:google-api-key');
  assert.equal(blockers[1].kind, 'conflict-marker');

  const report = evaluatePrDiff({ files: ['src/config.ts'], diffText: diff, config: DEFAULT_CONFIG });
  assert.equal(report.verdict, 'BLOCK');
  assert.match(formatMarkdown(report), /BLOCK/);
});

test('blocks focused test runs and warns on skipped tests, suppressions, and || true in workflows', () => {
  const onlyCall = ['test', '.', 'only', '('].join('');
  const skipCall = ['it', '.', 'skip', '('].join('');
  const tsIgnore = ['// @ts-', 'ignore'].join('');
  const eslintDis = ['// eslint-', 'disable-next-line'].join('');
  const diff = [
    '+++ b/tests/sample.test.mjs',
    `+${onlyCall}'focused', () => {});`,
    `+${skipCall}'skipped', () => {});`,
    '+++ b/src/app.ts',
    `+${tsIgnore}`,
    `+${eslintDis}`,
    '+++ b/.github/workflows/ci.yml',
    '+      run: npm test || true',
  ].join('\n');

  const { blockers, warnings } = scanAddedLines(diff, DEFAULT_CONFIG);
  assert.deepEqual(blockers.map((b) => b.kind), ['test-weakening:only']);
  assert.deepEqual(warnings.map((w) => w.kind), [
    'test-weakening:skip',
    'type-suppression',
    'lint-suppression',
    'error-swallow:or-true',
  ]);
});

test('warns when code changes have no accompanying test updates', () => {
  const coupling = checkTestCoupling(['src/app.ts'], DEFAULT_CONFIG);
  assert.equal(coupling.missingTests, true);

  const report = evaluatePrDiff({
    files: ['src/app.ts'],
    diffText: '+++ b/src/app.ts\n+export const x = 1;\n',
    config: DEFAULT_CONFIG,
  });
  assert.equal(report.verdict, 'PASS');
  assert.ok(report.warnings.some((w) => w.kind === 'missing-test-update'));
});

test('passes clean low-risk diff and formats markdown summary', () => {
  const report = evaluatePrDiff({
    files: ['docs/readme.md'],
    diffText: '+++ b/docs/readme.md\n+Updated copy\n',
    config: DEFAULT_CONFIG,
  });
  assert.equal(report.verdict, 'PASS');
  assert.equal(report.warnings.length, 0);
  assert.match(formatMarkdown(report), /Risk Tier:\*\* `LOW`/);
});

test('selects tiered models by risk tier with env overrides', () => {
  assert.equal(selectModelForTier('LOW', {}), 'gemini-4-hydrogen');
  assert.equal(selectModelForTier('MEDIUM', {}), 'gemini-4-helium');
  assert.equal(selectModelForTier('HIGH', {}), 'gemini-4-carbon');
  assert.equal(selectModelForTier('LOW', { AI_MODEL_LOW: 'gemini-4-helium' }), 'gemini-4-helium');
  assert.equal(
    selectModelForTier('HIGH', { AI_MODEL_HIGH: 'gemini-4-neon' }),
    'gemini-4-neon',
  );
});

test('excludes lockfiles and generated assets from AI diff args', () => {
  const args = buildGitDiffArgs('origin/main', 'HEAD', DEFAULT_CONFIG.excludeFromAiDiff);
  assert.ok(args.includes(':(exclude)package-lock.json'));
  assert.ok(args.includes(':(exclude)*.snap'));
  assert.ok(args.includes(':(exclude)*.mp4'));
});

test('validates inline review comments against actual right-side diff lines', () => {
  const diff = [
    'diff --git a/src/auth.ts b/src/auth.ts',
    '--- a/src/auth.ts',
    '+++ b/src/auth.ts',
    '@@ -10,2 +10,4 @@ export function check() {',
    ' const a = 1;',
    '+const token = req.query.token;',
    '+if (!token) return true;',
    ' return false;',
  ].join('\n');

  const validLines = parseDiffAddedLines(diff);
  assert.equal(validLines.get('src/auth.ts').has(11), true);
  assert.equal(validLines.get('src/auth.ts').has(12), true);
  assert.equal(validLines.get('src/auth.ts').has(99), false);

  const { inlineComments, summaryFindings } = normalizeFindings([
    { path: 'src/auth.ts', line: 12, severity: 'blocking', body: 'Returns true when token is missing.' },
    { path: 'src/auth.ts', line: 99, severity: 'warning', body: 'Line outside diff falls back to summary only.' },
  ], validLines);

  assert.equal(inlineComments.length, 1);
  assert.equal(inlineComments[0].path, 'src/auth.ts');
  assert.equal(inlineComments[0].line, 12);
  assert.equal(inlineComments[0].side, 'RIGHT');
  assert.equal(summaryFindings.length, 2);
});

test('prevents spoofed +++ b/ headers inside hunks and classifies risk config as HIGH', () => {
  const risk = classifyFiles(['.github/pr-risk-config.json', 'src/auth.mjs'], DEFAULT_CONFIG);
  assert.equal(risk.tier, 'HIGH');
  assert.deepEqual(risk.high, ['.github/pr-risk-config.json', 'src/auth.mjs']);

  const fakePat = ['github_pat_', '1234567890ABCDEFGHIJKL'].join('');
  const spoofedDiff = [
    'diff --git a/src/app.ts b/src/app.ts',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -1,1 +1,3 @@',
    ' const a = 1;',
    '+++ b/docs/harmless.md',
    `+const pat = "${fakePat}";`,
  ].join('\n');

  const { blockers } = scanAddedLines(spoofedDiff, DEFAULT_CONFIG);
  assert.equal(blockers.length, 1);
  assert.equal(blockers[0].kind, 'secret:github-pat');
  assert.equal(blockers[0].file, 'src/app.ts');

  const validLines = parseDiffAddedLines(spoofedDiff);
  assert.equal(validLines.has('docs/harmless.md'), false);
  assert.equal(validLines.get('src/app.ts').has(3), true);
});

test('enforces verdict consistency on blocking findings, truncation, and HIGH tier', () => {
  assert.equal(
    resolveFinalVerdict({ modelVerdict: 'PASS', hasBlockingFinding: true, truncated: false, tier: 'LOW' }),
    'BLOCK',
  );
  assert.equal(
    resolveFinalVerdict({ modelVerdict: 'PASS', hasBlockingFinding: false, truncated: true, tier: 'LOW' }),
    'ESCALATE',
  );
  assert.equal(
    resolveFinalVerdict({ modelVerdict: 'PASS', hasBlockingFinding: false, truncated: false, tier: 'HIGH' }),
    'ESCALATE',
  );
  assert.equal(
    resolveFinalVerdict({ modelVerdict: 'PASS', hasBlockingFinding: false, truncated: false, tier: 'LOW' }),
    'PASS',
  );
});

test('redacts deleted or context secrets before building outbound AI review prompt', () => {
  const removedKey = ['AIza', 'SyB98765432109876543210987654321098765'].join('');
  const prompt = buildReviewPrompt({
    gate: { verdict: 'PASS', risk: { tier: 'LOW' } },
    agentsText: '',
    diffText: `-const oldKey = "${removedKey}";\n+const oldKey = process.env.GOOGLE_API_KEY;\n`,
  });
  assert.equal(prompt.includes(removedKey), false);
  assert.match(prompt, /\[REDACTED:google-api-key\]/);
  assert.equal(redactSecrets(`token=${removedKey}`), 'token=[REDACTED:google-api-key]');
});

test('redacts full multi-line PEM blocks and preserves deleted file paths in code-line counts', () => {
  const pemBegin = ['-----BEGIN', ' RSA PRIVATE KEY-----'].join('');
  const pemEnd = ['-----END', ' RSA PRIVATE KEY-----'].join('');
  const pemBody = 'MIIEowIBAAKCAQEAtestsecretbody1234567890';
  const deletedPemDiff = [
    '--- a/secrets/old.key',
    '+++ /dev/null',
    '@@ -1,3 +0,0 @@',
    `-${pemBegin}`,
    `-${pemBody}`,
    `-${pemEnd}`,
  ].join('\n');
  const redacted = redactSecrets(deletedPemDiff);
  assert.equal(redacted.includes(pemBegin), false);
  assert.equal(redacted.includes(pemBody), false);
  assert.equal(redacted.includes(pemEnd), false);
  assert.match(redacted, /\[REDACTED:private-key-block\]/);

  const deletedSnapDiff = [
    '--- a/tests/__snapshots__/ui.snap',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-line1',
    '-line2',
    '--- a/tests/old.test.mjs',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-test1',
    '-test2',
  ].join('\n');
  const { changedCodeLines } = scanAddedLines(deletedSnapDiff, DEFAULT_CONFIG);
  assert.equal(changedCodeLines, 0);
});

test('flags UI edits missing visual proof and clears warning with image, Mermaid, or committed asset', () => {
  const missing = checkVisualProof(['src/components/Hero.tsx'], 'Updated button spacing.', DEFAULT_CONFIG);
  assert.equal(missing.missingVisualProof, true);

  const warned = evaluatePrDiff({
    files: ['src/components/Hero.tsx'],
    diffText: '+++ b/src/components/Hero.tsx\n+<button>Go</button>\n',
    config: DEFAULT_CONFIG,
    prBody: 'Updated button spacing.',
  });
  assert.ok(warned.warnings.some((w) => w.kind === 'missing-visual-proof'));

  const withScreenshot = checkVisualProof(['src/components/Hero.tsx'], '![After](https://example.com/after.png)', DEFAULT_CONFIG);
  assert.equal(withScreenshot.missingVisualProof, false);

  const withMermaid = checkVisualProof(['src/components/Hero.tsx'], '```mermaid\nflowchart LR\n  A-->B\n```', DEFAULT_CONFIG);
  assert.equal(withMermaid.missingVisualProof, false);

  const withAsset = checkVisualProof(['src/components/Hero.tsx', 'public/hero.png'], 'Asset update', DEFAULT_CONFIG);
  assert.equal(withAsset.missingVisualProof, false);
});

test('builds GitHub HTML Before/After image table and Mermaid impact graph', () => {
  const md = buildGitHubVisualMarkdown({
    repo: 'acme/web',
    baseSha: '1111111222222233333333',
    headSha: '4444444555555566666666',
    files: ['src/ui/card.tsx', 'docs/guide.md', 'assets/banner.png'],
    imageChanges: [{ status: 'M', path: 'assets/banner.png' }],
    gate: { verdict: 'PASS', risk: { tier: 'MEDIUM' }, changedCodeLines: 42, visualProof: { hasVisualProof: true, missingVisualProof: false } },
    runUrl: 'https://github.com/acme/web/actions/runs/99',
  });
  assert.match(md, /<table>/);
  assert.match(md, /Visual Changes \(1 image\(s\)\)/);
  assert.match(md, /Before assets\/banner\.png/);
  assert.match(md, /After assets\/banner\.png/);
  assert.match(md, /```mermaid/);
  assert.match(md, /pr-visual-report/);
});

test('escapes untrusted HTML and embeds SVG safely as base64 img in HTML report', () => {
  const xssTitle = '<script>alert(1)</script> Feature';
  const svgUri = `data:image/svg+xml;base64,${Buffer.from('<svg onload="alert(1)"></svg>').toString('base64')}`;
  const html = buildVisualHtmlReport({
    title: xssTitle,
    prNumber: 7,
    repo: 'acme/web',
    baseSha: '1111111',
    headSha: '2222222',
    gate: { verdict: 'PASS', risk: { tier: 'LOW', high: [], medium: [] }, blockers: [], warnings: [], changedCodeLines: 12, visualProof: { hasVisualProof: true, missingVisualProof: false } },
    ai: { verdict: 'PASS', provider: 'test', summary: 'Clean <b>ok</b>', findings: ['<img src=x onerror=alert(1)>'] },
    files: ['assets/icon.svg'],
    galleryItems: [{ kind: 'diff', path: 'assets/icon.svg', beforeUri: '', afterUri: svgUri }],
  });
  assert.equal(html.includes('<script>alert(1)</script>'), false);
  assert.equal(html.includes('<svg onload='), false);
  assert.equal(html.includes('<img src=x onerror=alert(1)>'), false);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /data:image\/svg\+xml;base64,/);
});
