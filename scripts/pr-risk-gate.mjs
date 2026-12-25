import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import process from 'node:process';

export const DEFAULT_CONFIG = {
  highRiskPatterns: [
    '^\\.github/workflows/',
    '^\\.github/pr-risk-config\\.json$',
    '^scripts/pr-(risk-gate|ai-review)\\.mjs$',
    '(^|/)(auth|security|billing|payments?|migrations?|proxy|rbac|acl|oauth|secrets?)([./_-]|$)',
    '^server/',
    '^scripts/publish',
    '^(AGENTS|CLAUDE|RULEBOOK)\\.md$',
    '^package-lock\\.json$',
  ],
  mediumRiskPatterns: [
    '^package\\.json$',
    '^scripts/',
    '^src/',
  ],
  codePathPatterns: [
    '^src/',
    '^server/',
    '^scripts/',
    '^tools/[^/]+/(src|server|shared)/',
  ],
  testPathPatterns: [
    '(^|/)tests?/',
    '(^|/)__tests__/',
    '\\.(test|spec)\\.[cm]?[jt]sx?$',
  ],
  uiPathPatterns: [
    '\\.(tsx|jsx|vue|svelte|css|scss|html)$',
    '(^|/)(components|pages|views|styles|public|assets)/',
  ],
  excludeFromAiDiff: [
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    '*.snap',
    'dist/**',
    'build/**',
    '*.png',
    '*.jpg',
    '*.jpeg',
    '*.webp',
    '*.mp4',
    '*.svg',
  ],
  maxCodeLines: 500,
};

export const SECRET_PATTERNS = [
  { name: 'private-key', re: /-----BEGIN (RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  { name: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9_]{30,}\b/ },
  { name: 'github-pat', re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: 'openai-key', re: /\bsk-(proj-)?[A-Za-z0-9_-]{32,}\b/ },
  { name: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{32,}\b/ },
  { name: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35,}\b/ },
];

const CONFLICT_OPEN_RE = /^\+<{7} /;
const CONFLICT_CLOSE_RE = /^\+>{7} /;
const TEST_ONLY_RE = /^\+.*\b(?:test|it|describe)(?:\.only|\s*\[\s*['"]only['"]\s*\])\s*\(/;
const TEST_SKIP_RE = /^\+.*\b(?:test|it|describe)(?:\.skip|\s*\[\s*['"]skip['"]\s*\])\s*\(/;
const TS_SUPPRESS_RE = /^\+.*\/\/\s*@ts-(?:ignore|expect-error)\b/;
const ESLINT_DISABLE_RE = /^\+.*(?:\/\/|\/\*)\s*eslint-disable(?:-next-line|-line)?\b/;
const SHELL_SWALLOW_RE = /^\+.*\|\|\s*true(?:\s|$|;|#)/;
const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function compilePatterns(list) {
  return (list || []).map((p) => (p instanceof RegExp ? p : new RegExp(p, 'i')));
}

function mergeConfig(raw) {
  return {
    ...DEFAULT_CONFIG,
    ...raw,
    highRiskPatterns: Array.from(new Set([
      '^\\.github/workflows/',
      '^\\.github/pr-risk-config\\.json$',
      '^scripts/pr-(risk-gate|ai-review)\\.mjs$',
      ...(raw.highRiskPatterns ?? DEFAULT_CONFIG.highRiskPatterns),
    ])),
    mediumRiskPatterns: raw.mediumRiskPatterns ?? DEFAULT_CONFIG.mediumRiskPatterns,
    codePathPatterns: raw.codePathPatterns ?? DEFAULT_CONFIG.codePathPatterns,
    testPathPatterns: raw.testPathPatterns ?? DEFAULT_CONFIG.testPathPatterns,
    uiPathPatterns: raw.uiPathPatterns ?? DEFAULT_CONFIG.uiPathPatterns,
    excludeFromAiDiff: raw.excludeFromAiDiff ?? DEFAULT_CONFIG.excludeFromAiDiff,
    maxCodeLines: typeof raw.maxCodeLines === 'number' ? raw.maxCodeLines : DEFAULT_CONFIG.maxCodeLines,
  };
}

export function loadConfig(configPath, trustedBaseRef = '') {
  if (configPath && trustedBaseRef) {
    let exists = false;
    try {
      execFileSync('git', ['cat-file', '-e', `${trustedBaseRef}:${configPath}`], {
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      exists = true;
    } catch {
      exists = false;
    }
    if (!exists) {
      return { ...DEFAULT_CONFIG };
    }
    const content = execFileSync('git', ['show', `${trustedBaseRef}:${configPath}`], {
      encoding: 'utf8',
    });
    return mergeConfig(JSON.parse(content));
  }
  if (!configPath || !fs.existsSync(configPath)) {
    return { ...DEFAULT_CONFIG };
  }
  return mergeConfig(JSON.parse(fs.readFileSync(configPath, 'utf8')));
}

export function classifyFiles(files, config = DEFAULT_CONFIG) {
  const highRes = compilePatterns(config.highRiskPatterns);
  const mediumRes = compilePatterns(config.mediumRiskPatterns);
  const high = [];
  const medium = [];
  for (const file of files) {
    if (highRes.some((re) => re.test(file))) {
      high.push(file);
    } else if (mediumRes.some((re) => re.test(file))) {
      medium.push(file);
    }
  }
  const tier = high.length > 0 ? 'HIGH' : medium.length > 0 || files.length > 15 ? 'MEDIUM' : 'LOW';
  const door = tier === 'HIGH'
    ? 'One-Way Door (Owner Review Required)'
    : tier === 'MEDIUM'
      ? 'Caution (2nd-Model Review Required)'
      : 'Two-Way Door (Auto-Ready Candidate)';
  return { tier, door, high, medium, totalFiles: files.length };
}

function isTestFile(file, testRes) {
  return testRes.some((re) => re.test(file));
}

function isWorkflowFile(file) {
  return /^\.github\/workflows\//.test(file);
}

function isNoiseFile(file) {
  return /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/.test(file)
    || /\.(snap|png|jpe?g|webp|mp4|svg)$/i.test(file);
}

function unquoteGitPath(rawPath) {
  if (rawPath.startsWith('"') && rawPath.endsWith('"')) {
    try {
      return JSON.parse(rawPath);
    } catch {
      return rawPath.slice(1, -1);
    }
  }
  return rawPath;
}

export function scanAddedLines(diffText, config = DEFAULT_CONFIG) {
  const testRes = compilePatterns(config.testPathPatterns);
  const blockers = [];
  const warnings = [];
  let currentFile = '(unknown)';
  let prevFile = '(unknown)';
  let changedCodeLines = 0;
  let remainingOld = 0;
  let remainingNew = 0;
  let inHunk = false;

  for (const line of diffText.split('\n')) {
    let isContentLine = false;
    if (!inHunk) {
      if (line.startsWith('--- a/')) {
        prevFile = unquoteGitPath(line.slice(6));
        continue;
      }
      if (line.startsWith('--- "a/')) {
        prevFile = unquoteGitPath(`"${line.slice(7)}`);
        continue;
      }
      if (line.startsWith('+++ b/')) {
        currentFile = unquoteGitPath(line.slice(6));
        continue;
      }
      if (line.startsWith('+++ "b/')) {
        currentFile = unquoteGitPath(`"${line.slice(7)}`);
        continue;
      }
      if (line.startsWith('+++ /dev/null')) {
        currentFile = prevFile;
        continue;
      }
      const hunk = line.match(HUNK_RE);
      if (hunk) {
        remainingOld = hunk[2] === undefined ? 1 : Number.parseInt(hunk[2], 10);
        remainingNew = hunk[4] === undefined ? 1 : Number.parseInt(hunk[4], 10);
        inHunk = remainingOld > 0 || remainingNew > 0;
        continue;
      }
      if (!line.startsWith('+') || line.startsWith('+++')) continue;
      isContentLine = true;
    } else {
      if (line.startsWith('\\ No newline at end of file')) continue;
      if (line.startsWith('+')) {
        remainingNew -= 1;
        isContentLine = true;
      } else if (line.startsWith('-')) {
        remainingOld -= 1;
        isContentLine = true;
      } else if (line.startsWith(' ')) {
        remainingOld -= 1;
        remainingNew -= 1;
        isContentLine = true;
      } else {
        inHunk = false;
        if (line.startsWith('+++ b/')) {
          currentFile = unquoteGitPath(line.slice(6));
        }
        continue;
      }
      if (remainingOld <= 0 && remainingNew <= 0) {
        inHunk = false;
      }
    }

    if (isContentLine && (line.startsWith('+') || line.startsWith('-'))) {
      if (!isNoiseFile(currentFile) && !isTestFile(currentFile, testRes)) {
        changedCodeLines += 1;
      }
    }
    if (!isContentLine || !line.startsWith('+')) continue;

    if (CONFLICT_OPEN_RE.test(line) || CONFLICT_CLOSE_RE.test(line)) {
      blockers.push({ kind: 'conflict-marker', file: currentFile });
    }
    for (const pat of SECRET_PATTERNS) {
      if (pat.re.test(line)) {
        blockers.push({ kind: `secret:${pat.name}`, file: currentFile });
      }
    }

    const inTest = isTestFile(currentFile, testRes);
    const inWorkflow = isWorkflowFile(currentFile);
    if (inTest && TEST_ONLY_RE.test(line)) {
      blockers.push({ kind: 'test-weakening:only', file: currentFile });
    }
    if (inTest && TEST_SKIP_RE.test(line)) {
      warnings.push({ kind: 'test-weakening:skip', file: currentFile });
    }
    if (TS_SUPPRESS_RE.test(line)) {
      warnings.push({ kind: 'type-suppression', file: currentFile });
    }
    if (ESLINT_DISABLE_RE.test(line)) {
      warnings.push({ kind: 'lint-suppression', file: currentFile });
    }
    if ((inWorkflow || inTest) && SHELL_SWALLOW_RE.test(line)) {
      warnings.push({ kind: 'error-swallow:or-true', file: currentFile });
    }
  }

  return { blockers, warnings, changedCodeLines };
}

export function checkTestCoupling(files, config = DEFAULT_CONFIG) {
  const codeRes = compilePatterns(config.codePathPatterns);
  const testRes = compilePatterns(config.testPathPatterns);
  const touchedCode = files.filter((f) => codeRes.some((re) => re.test(f)) && !isTestFile(f, testRes));
  const touchedTests = files.filter((f) => isTestFile(f, testRes));
  return {
    touchedCodeCount: touchedCode.length,
    touchedTestCount: touchedTests.length,
    missingTests: touchedCode.length > 0 && touchedTests.length === 0,
  };
}

export function checkVisualProof(files, prBody = '', config = DEFAULT_CONFIG) {
  const uiRes = compilePatterns(config.uiPathPatterns);
  const testRes = compilePatterns(config.testPathPatterns);
  const touchedUi = files.filter((f) => uiRes.some((re) => re.test(f)) && !isTestFile(f, testRes));
  const hasCommittedVisual = files.some((f) => /\.(png|jpe?g|webp|gif|svg)$/i.test(f));
  const hasBodyVisual = /!\[[^\]]*\]\([^)]+\)|<img\b|<video\b|```mermaid|https?:\/\/\S+\.(?:png|jpe?g|webp|gif|svg)\b/i.test(String(prBody || ''));
  return {
    touchedUiCount: touchedUi.length,
    hasVisualProof: hasCommittedVisual || hasBodyVisual,
    missingVisualProof: touchedUi.length > 0 && !(hasCommittedVisual || hasBodyVisual),
  };
}

export function evaluatePrDiff({ files, diffText, config = DEFAULT_CONFIG, prBody = '' }) {
  const risk = classifyFiles(files, config);
  const { blockers, warnings, changedCodeLines } = scanAddedLines(diffText, config);
  const testCoupling = checkTestCoupling(files, config);
  const visualProof = checkVisualProof(files, prBody, config);

  if (testCoupling.missingTests) {
    warnings.push({
      kind: 'missing-test-update',
      file: `${testCoupling.touchedCodeCount} code file(s) changed without test changes`,
    });
  }
  if (visualProof.missingVisualProof) {
    warnings.push({
      kind: 'missing-visual-proof',
      file: `${visualProof.touchedUiCount} UI/visual file(s) changed without screenshot, image, or Mermaid diagram in PR body`,
    });
  }
  if (changedCodeLines > (config.maxCodeLines ?? 500)) {
    warnings.push({
      kind: 'large-pr',
      file: `${changedCodeLines} non-test code lines changed (budget: ${config.maxCodeLines ?? 500})`,
    });
  }

  const verdict = blockers.length > 0 ? 'BLOCK' : 'PASS';
  return { verdict, risk, blockers, warnings, changedCodeLines, testCoupling, visualProof };
}

export function formatMarkdown(report) {
  const lines = [
    `### Mechanical PR Risk Gate: **${report.verdict}**`,
    `- **Risk Tier:** \`${report.risk.tier}\` — ${report.risk.door}`,
    `- **Changed Files:** ${report.risk.totalFiles} (${report.changedCodeLines ?? 0} non-test code lines)`,
  ];
  if (report.risk.high.length > 0) {
    lines.push(`- **High-Risk Paths:** ${report.risk.high.map((f) => `\`${f}\``).join(', ')}`);
  }
  if (report.blockers.length > 0) {
    lines.push('- **Mechanical Blockers:**');
    for (const b of report.blockers) {
      lines.push(`  - \`${b.kind}\` in \`${b.file}\``);
    }
  } else {
    lines.push('- **Mechanical Checks:** 0 secrets, 0 conflict markers, 0 `.only()` blocks');
  }
  if (report.warnings && report.warnings.length > 0) {
    lines.push('- **Mechanical Warnings:**');
    for (const w of report.warnings) {
      lines.push(`  - \`${w.kind}\` — ${w.file}`);
    }
  }
  return lines.join('\n');
}

function runCli(argv) {
  let base = 'origin/main';
  let head = 'HEAD';
  let mode = 'json';
  let configPath = '.github/pr-risk-config.json';
  let trustBaseConfig = false;
  let prBodyFile = '';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--base' && argv[i + 1]) {
      base = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--head' && argv[i + 1]) {
      head = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--config' && argv[i + 1]) {
      configPath = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--pr-body-file' && argv[i + 1]) {
      prBodyFile = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--trust-base-config') {
      trustBaseConfig = true;
    } else if (argv[i] === '--markdown') {
      mode = 'markdown';
    } else if (argv[i] === '--json') {
      mode = 'json';
    }
  }
  const prBody = prBodyFile && fs.existsSync(prBodyFile)
    ? fs.readFileSync(prBodyFile, 'utf8')
    : process.env.PR_BODY || '';
  const config = loadConfig(configPath, trustBaseConfig ? base : '');
  const range = `${base}...${head}`;
  const filesRaw = execFileSync('git', ['-c', 'core.quotepath=false', 'diff', '-z', '--name-only', range], { encoding: 'utf8' });
  const files = filesRaw.split('\0').filter(Boolean);
  const diffText = execFileSync('git', ['-c', 'core.quotepath=false', 'diff', '--unified=0', range], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  const report = evaluatePrDiff({ files, diffText, config, prBody });
  process.stdout.write(`${mode === 'markdown' ? formatMarkdown(report) : JSON.stringify(report, null, 2)}\n`);
  if (report.verdict !== 'PASS') process.exit(1);
}

const isEntrypoint = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));
if (isEntrypoint) {
  runCli(process.argv.slice(2));
}
