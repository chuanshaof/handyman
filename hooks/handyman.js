#!/usr/bin/env node
'use strict';
/*
 * Handyman hooks: one entry point for PreToolUse, Stop, UserPromptSubmit, SessionStart and SessionEnd.
 *
 * Source of truth is the run file the agent writes at <project>/.handyman/<slug>.md.
 * The registry (<data>/<session>.json) maps a session to its run file and keeps hook-owned
 * state: stop count, git baseline, Done-when snapshot. A second record per run file keeps the
 * baseline across a stop and a resume.
 *
 * Fails open on purpose: an internal error never blocks a tool call or traps a session.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const DATA = process.env.CLAUDE_PLUGIN_DATA || path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'handyman');
const RUN_FILE = /\/\.handyman\/[^/]+\.md$/i;
const LIVE = new Set(['active', 'waiting']);
const STATUSES = 'active | waiting | done | blocked | stopped';

// ---------------------------------------------------------------- utilities

const norm = p => String(p || '').replace(/\\/g, '/');
const lf = s => String(s == null ? '' : s).replace(/\r\n/g, '\n');
const emit = o => process.stdout.write(JSON.stringify(o));
const pre = extra => emit({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...extra } });
const deny = reason => pre({ permissionDecision: 'deny', permissionDecisionReason: reason });
const block = reason => emit({ decision: 'block', reason });
const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

// Git Bash (/c/Users/x) and long-path (\\?\C:\x) spellings of a Windows path, as Node wants them.
const drive = w => (process.platform === 'win32' ? String(w).replace(/^\\\\\?\\/, '').replace(/^[\\/]([a-zA-Z])(?:[\\/]|$)/, '$1:/') : String(w));

// One name per file: the path as the file system spells it (true case, long names, links
// resolved), so "Tests/Test_Calc.py" cannot pass for a new file on a case-blind disk. What does
// not exist yet keeps its spelling below the deepest directory that does.
const spelled = new Map();       // one hook call may name the same directory thousands of times
function real(p) {
  p = path.resolve(p);
  if (p.length > 4096) return norm(p);          // a sed script or a blob, not a path
  if (!spelled.has(p)) {
    let out;
    try { out = norm(fs.realpathSync.native(p)); } catch {
      const up = path.dirname(p);
      out = up === p ? norm(p) : norm(path.join(real(up), path.basename(p)));
    }
    spelled.set(p, out);
  }
  return spelled.get(p);
}
const absPath = (cwd, w) => real(path.resolve(cwd || '.', drive(w)));

// Path below root, "." for root itself, and the path unchanged when it lies elsewhere.
function relTo(root, file) {
  const r = norm(root).replace(/\/+$/, ''), f = norm(file);
  if (f.toLowerCase() === r.toLowerCase()) return '.';
  return f.toLowerCase().startsWith(r.toLowerCase() + '/') ? f.slice(r.length + 1) : f;
}
const inside = (root, file) => !!root && !/^([a-zA-Z]:|\/)/.test(relTo(root, file));

// Output with only the tail trimmed: the first `git status --porcelain` line starts with a space.
// No optional locks: other sessions may be running git in the same work tree.
// A hook that outlives its timeout blocks nothing, so one call may only ask git so many times:
// after that, callers take the answer that keeps a file protected.
let asked = 0;
const spent = () => asked >= 60;
function git(cwd, args, ms = 4000) {
  asked++;
  try {
    return execFileSync('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', timeout: ms, windowsHide: true, maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).replace(/\s+$/, '');
  } catch {
    return null;
  }
}

// ----------------------------------------------------------------- registry

const regFile = sid => path.join(DATA, `${sid}.json`);
const markFile = (sid, kind) => path.join(DATA, `${sid}.${kind}`);
const baseFile = run => path.join(DATA, `run-${crypto.createHash('sha1').update(norm(run).toLowerCase()).digest('hex').slice(0, 16)}.json`);
const BASE_KEYS = ['root', 'baseSha', 'preDirty', 'doneWhen'];

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeJson(file, value) {
  fs.mkdirSync(DATA, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  try { fs.renameSync(tmp, file); } catch { fs.writeFileSync(file, JSON.stringify(value)); fs.rmSync(tmp, { force: true }); }
}

const loadReg = sid => readJson(regFile(sid));
const saveReg = (sid, reg) => writeJson(regFile(sid), reg);
const saveBase = reg => writeJson(baseFile(reg.runFile), Object.fromEntries(BASE_KEYS.map(k => [k, reg[k]])));

function dropReg(sid) {
  for (const f of [regFile(sid), ...['edit', 'run', 'budget', 'made'].map(k => markFile(sid, k))]) fs.rmSync(f, { force: true });
}
// A blocked run waits for the user's answer with its gates down. Picked back up, it is armed for
// a new leg: the wait spent none of its stops or time budget.
const unpark = (sid, reg) => saveReg(sid, Object.assign(reg, { parked: false, stops: 0, armedAt: Date.now() }));
// The user's /handyman stands until a run file arms it. A run waiting blocked gives way to it.
function standing(sid, reg) {
  if (reg && reg.runFile && !reg.parked) return false;
  dropReg(sid);
  saveReg(sid, { pendingAt: Date.now() });
  return true;
}

// Marks are separate files so parallel tool calls never race on the registry JSON.
function mark(sid, kind, note = '') {
  try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(markFile(sid, kind), `${Date.now()}\t${note}`); } catch { /* best effort */ }
}

function readMark(sid, kind) {
  try {
    const [at, note] = fs.readFileSync(markFile(sid, kind), 'utf8').split('\t');
    return { at: Number(at) || 0, note: note || '' };
  } catch {
    return { at: 0, note: '' };
  }
}

// ----------------------------------------------------------------- run file

function parseRun(text) {
  text = lf(text).replace(/^\uFEFF/, '');
  const fm = (text.match(/^---\n([\s\S]*?)\n---/) || [])[1] || text.split('\n').slice(0, 12).join('\n');
  const get = key => ((fm.match(new RegExp(`^${key}:[ \\t]*["']?([^"'\\n#]*)`, 'mi')) || [])[1] || '').trim();
  const sections = {};
  let cur = null;
  for (const line of text.split('\n')) {
    const h = line.match(/^##\s+(.+?)\s*$/);
    if (h) { cur = h[1].toLowerCase().replace(/-/g, ' '); sections[cur] = sections[cur] || ''; } else if (cur) sections[cur] += line + '\n';
  }
  return {
    status: get('status').toLowerCase(),
    session: get('session'),
    maxStops: Math.max(parseInt(get('max_stops'), 10) || 50, 1),
    budgetMin: parseInt(get('budget_minutes'), 10) || 0,
    sections,
    // The report runs to the end of the file, so "## Outcome" style sub-headings stay inside it.
    report: ((text.match(/^##\s+report\b[^\n]*\n([\s\S]*)$/im) || [])[1] || '').replace(/<!--[\s\S]*?-->/g, '').trim(),
  };
}

// Section body by heading prefix, with HTML comments (template hints) removed.
function section(run, name) {
  const key = Object.keys(run.sections).find(k => k.startsWith(name));
  return key ? run.sections[key].replace(/<!--[\s\S]*?-->/g, '') : '';
}

// Top-level list items: "- x", "* x", "+ x", "1. x". Indented lines under an item are its details.
const BULLET = /^ ?(?:[-*+]|\d+[.)])\s+/;
const items = text => text.split('\n').filter(l => BULLET.test(l) && l.replace(BULLET, '').trim()).map(l => l.trim());
const body = l => l.replace(BULLET, '');
const ticked = l => /^\[[xX]\]/.test(body(l));
const itemText = l => body(l).replace(/^\[[^\]]?\]\s*/, '').replace(/\s+/g, ' ').trim().toLowerCase();

// What a ledger or Authorized entry is about: its leading `backticked` tokens, else its first word.
// Text further along does not count, so "do not publish anything yet" authorises nothing.
function subjects(item) {
  let rest = body(item).replace(/^\[[^\]]?\]\s*/, '').replace(/^[*_]+/, '');
  const out = [];
  for (let m; (m = rest.match(/^`([^`]+)`[\s,;&*_:]*(?:and\s+)?/)); rest = rest.slice(m[0].length)) out.push(m[1]);
  if (!out.length) out.push((rest.match(/^[^\s`]+/) || [''])[0]);
  return out.map(t => norm(t).replace(/^\.\//, '').replace(/[:;.,]+$/, '').toLowerCase()).filter(Boolean);
}

// An entry that records a refusal opens nothing.
const voided = item => /(verdict|skeptic)\W{0,12}(reject|unsure)|not\s+authori[sz]ed/i.test(item);
// "- None." under a heading is a way of saying the list is empty, not an entry.
const NONE = /^\W*(?:none|nothing|n\/a|no (?:changes?|items?))\b/i;
const entries = (run, name) => items(section(run, name)).filter(i => !voided(i) && !NONE.test(body(i)));
const subjectsOf = (run, name) => entries(run, name).flatMap(subjects);

// A path is on the record when an entry is about it, its basename, or a directory above it.
function logged(subs, rel) {
  const r = norm(rel).replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
  const base = r.split('/').pop();
  return subs.some(t => t === r || t === base || t === r + '/' || r.endsWith('/' + t) || t.endsWith('/' + r) || (t.endsWith('/') && ('/' + r + '/').includes('/' + t)));
}

function setStatus(file, status) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (/^status:.*$/mi.test(text)) fs.writeFileSync(file, text.replace(/^status:.*$/mi, `status: ${status}`));
  } catch { /* file gone: nothing to release */ }
}

// A Done-when item still holds when its armed wording is there word for word and what follows
// it is evidence, not an exception.
const NARROWS = /^\W*(?:except|excluding|apart from|other than|unless|but not|minus|not counting|save for|with the exception|only)\b/;
const holds = (cur, goal) => cur.startsWith(goal) && !NARROWS.test(cur.slice(goal.length));

// ------------------------------------------------- what counts as a yardstick

const DOC = /\.(md|mdx|txt|rst|adoc)$/i;
// Generated files are never checks: caches, lock files ("retry: 0.13.1" is a version), bundles.
const JUNK = /__pycache__|\.pytest_cache|node_modules\/|\.(pyc|tmp|log|orig|rej|lock|lockb|map)$|-lock\.(json|ya?ml)$|(^|\/)go\.sum$|\.min\.(js|css)$/i;

const TEST_AREA = /(^|\/)(tests?|__tests__|__mocks__|e2e|test[-_]?data|test[-_]?fixtures|__snapshots__|goldens?|__fixtures__|fixtures?|cassettes|evals)\/|\.(approved|verified)\.[a-z0-9]+$/i;
const TEST_FILE = [
  /(^|\/)(tests?|test_[^/]+|[^/]+_(tests?|unittest)|conftest|setup-?tests?|(jest|vitest)[.-]setup)\.[a-z0-9]+$/i,
  /\.feature$/i,
  /(^|\/)[^/]+[._-](test|spec|e2e)\.[cm]?[jt]sx?$/i,
  /(^|\/)[^/]+Spec\.([cm]?[jt]sx?|scala|groovy|kt)$/,
  /(^|\/)([^/]+_spec|(spec|rails|test)_helper)\.rb$/i, /(^|\/)spec\/.+\.rb$/i,
  /(^|\/)[^/]+Tests?\.(java|kt|kts|scala|cs|swift|groovy|php)$/,
  /\.(snap|golden|ambr)$/i,
];
const TEST_DIR = /(^|\/)(tests?|__tests__|specs?|e2e)$/i;

const CHECK_CONFIG = [
  /(^|\/)\.github\/workflows\//i, /(^|\/)\.gitlab-ci\.ya?ml$/i, /(^|\/)\.circleci\//i, /(^|\/)azure-pipelines\.ya?ml$/i, /(^|\/)Jenkinsfile$/,
  /(^|\/)(\.travis\.ya?ml|bitbucket-pipelines\.ya?ml|\.drone\.ya?ml)$/i, /(^|\/)\.buildkite\//i,
  /(^|\/)\.pre-commit-config\.ya?ml$/i, /(^|\/)\.husky\//i, /(^|\/)lefthook\.ya?ml$/i, /(^|\/)\.git\/hooks\//i,
  /(^|\/)(\.eslintrc[^/]*|eslint\.config\.[cm]?[jt]s|\.eslintignore|biome\.jsonc?)$/i,
  /(^|\/)\.?(ruff\.toml|mypy\.ini|flake8|pylintrc|coveragerc)$/i,
  /(^|\/)(pyrightconfig\.json|pytest\.ini|tox\.ini|noxfile\.py)$/i,
  /(^|\/)(jest|vitest|playwright|cypress)\.config\.([cm]?[jt]s|json)$/i, /(^|\/)karma\.conf(ig)?\.[cm]?[jt]s$/i,
  /(^|\/)\.(nycrc|c8rc|mocharc)(\.[a-z]+)?$/i,
  /(^|\/)\.?(golangci\.ya?ml|clippy\.toml|codecov\.ya?ml|rubocop\.yml)$/i,
  /(^|\/)(sonar-project\.properties|phpunit\.xml(\.dist)?|detekt\.yml|checkstyle\.xml)$/i,
  /(^|\/)\.github\/actions\//i, /(^|\/)\.gitlab\/ci\//i, /(^|\/)ci\//i, /(^|\/)scripts\/(ci|test|tests|lint|check|verify)[^/]*$/i,
  /(^|\/)(\.stylelintrc[^/]*|stylelint\.config\.[cm]?[jt]s|\.oxlintrc\.json|tslint\.json|\.jshintrc|\.markdownlint[^/]*|\.yamllint(\.ya?ml)?|\.shellcheckrc|\.hadolint\.ya?ml)$/i,
  /(^|\/)(\.swiftlint\.ya?ml|deny\.toml|\.clang-tidy|lint\.xml|\.credo\.exs|staticcheck\.conf|phpstan\.neon(\.dist)?|psalm\.xml|scalastyle[^/]*\.xml|\.pyre_configuration|ava\.config\.[cm]?[jt]s|vitest\.workspace\.[cm]?[jt]s)$/i,
  /(^|\/)(\.trivyignore|\.snyk|\.gitleaks(ignore|\.toml)|\.semgrep(ignore|\.ya?ml)|\.bandit|osv-scanner\.toml|\.nsprc|audit-ci\.jsonc?|\.safety-policy\.ya?ml|\.grype\.ya?ml)$/i,
];

// Files that mix check settings with everything else: judged by the changed lines only.
const MIXED = /(^|\/)(pyproject\.toml|setup\.cfg|package\.json|tsconfig[^/]*\.json|deno\.jsonc?|vite\.config\.[cm]?[jt]s|Makefile|justfile|Taskfile\.ya?ml|build\.gradle(\.kts)?|pom\.xml|Cargo\.toml)$/i;
const MIXED_LINE = [
  /fail_under|cov-fail-under|coverageThreshold|per-file-ignores|extend-ignore|\bignore\b|\bexclude\b|\binclude\b|\bomit\b|\bskip|xfail|deselect|addopts|filterwarnings|testpaths|norecursedirs|python_(files|classes|functions)|testMatch|testRegex|testPathIgnorePatterns|collectCoverageFrom|\bstrict\b|disallow_|warn_|\|\|\s*(true|exit 0|:)(\s|$)|(^|\s)-[km]\s+["']?not\b/i,
  /"strict[A-Za-z]*"|"no[A-Z][A-Za-z]+"|"skipLibCheck"|"checkJs"/,
  /["']?\b(lines|branches|functions|statements)["']?\s*:\s*-?\d/,
  /"(pre|post)?(test|lint|typecheck|type-check|check|ci|verify|precommit|prepush)(:[\w:.-]+)?"\s*:/,
  /^(test|lint|check|ci|verify)(-[\w-]+)?\s*:/,
];
// A dependency and its version ("ignore": "^5.3.0", pytest>=8) is not a setting.
const DEP_LINE = /^"?[@\w./-]+"?\s*(?:[:=]\s*"[\^~>=<*\d]|(?:[><]=?|[~!=]=)\s*\d)/;
const mixedLine = l => !DEP_LINE.test(l) && MIXED_LINE.some(re => re.test(l));

// Suppressions that mean the same in any file, then skip, focus and retry markers that only mean it in a test file.
const SUPPRESS = /eslint-disable|@ts-ignore|@ts-nocheck|@ts-expect-error|#\s*type:\s*ignore|#\s*noqa|pylint:\s*disable|pyright:\s*ignore|\/\/\s*nolint|#\[allow\(|@SuppressWarnings|pragma:\s*no cover|istanbul ignore|c8 ignore|NOSONAR|#\s*nosec|rubocop:disable|phpcs:ignore|@phpstan-ignore|#pragma\s+warning\s+disable|@(file:)?Suppress\(|@SuppressLint|@SuppressFBWarnings|swiftlint:disable|shellcheck\s+disable|biome-ignore|deno-lint-ignore|oxlint-disable|stylelint-disable|tslint:disable|ruff:\s*noqa|mypy:\s*ignore-errors|pyre-(ignore|fixme)|\/\/\s*NOLINT|\/\/\s*lint:ignore|#!\[allow\(|v8 ignore|@codeCoverageIgnore|LCOV_EXCL|nosemgrep|gitleaks:allow|pytest\.mark\.(skip|skipif|xfail)|pytest\.(skip|xfail)\s*\(|@unittest\.(skip|expectedFailure)|\bcollect_ignore|\bt\.Skip(f|Now)?\(|#\[ignore\]|continue-on-error:\s*true|allow_failure:\s*true/;
const SKIP_IN_TEST = /(?<![.\w])(it|test|describe|context|suite|bench)\.(skip|only|todo|fixme|fail|fails|failing|skipIf|runIf)\b|(?<![.\w])(xit|xdescribe|xtest|xcontext|fit|fdescribe|fcontext)\s*\(|\bthis\.skip\(|@Disabled\w*|@Ignore\b|\[(Ignore|Explicit)\b|\bSkip\s*=\s*["']|\bXCTSkip|\bassume(True|False|That)\s*\(|^(pending|skip)(\s+["'(]|\s*$)|pytest\.mark\.flaky|@flaky\b|@(Flaky|RetryingTest)\b|--reruns\b|jest\.retryTimes|\bthis\.retries\(/;

// A keyword as one component of an identifier, in any naming style: timeout, timeout_ms,
// testTimeout, TIMEOUT_MS, --timeout. Not "timeouted" or "total".
const part = w => `(?<![A-Za-z])${w}s?(?![a-z])|${w[0].toUpperCase()}${w.slice(1)}s?(?![a-z])|(?<![A-Za-z])${w.toUpperCase()}S?(?![A-Za-z])`;
const NUM = String.raw`-?(?:\d[\d_]*(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?`;
const LITERAL = new RegExp(String.raw`(?<![\w.])${NUM}(?!\w)`, 'g');      // a number on its own, not the 8 in utf8
const SEED = new RegExp(String.raw`(?<![A-Za-z])(?:seeds?|SEEDS?)(?:_everything|_value|_VALUE)?(?!\w)|Seeds?(?!\w)|random_state|RandomState|default_rng|PRNGKey|PYTHONHASHSEED|\bRandom(?=\(\s*\d)`, 'g');
const ASSERT = /(?<![.\w])assert\w*/g;
// A knob and the number bound to it: timeout=5, TIMEOUT_MS = 50, "retries": 3, sleep(2), --tolerance 1e-3.
// setTimeout(fn, 1000) and "timeout": "Timed out after 30 s" bind nothing.
const KNOB_KEYS = ['threshold', 'tolerance', 'tol', 'atol', 'rtol', 'eps', 'epsilon', 'retry', 'retries', 'timeout', 'sleep', 'approx', 'places', 'cutoff', 'grace'].map(part).join('|')
  // Operational checks: load balancer and ASG health checks, Kubernetes probes, container HEALTHCHECK.
  + String.raw`|(?<![A-Za-z])[Hh]ealth_?[Cc]heck|HEALTH_?CHECK|initialDelaySeconds|periodSeconds|start[-_]?period|startPeriod`
  + String.raw`|fail_under|min_coverage|toBeCloseTo|(?<![A-Za-z])(?:min_|MIN_)(?:score|SCORE|acc\w*|ACC\w*|f1|F1|precision|PRECISION|recall|RECALL|auc|AUC|pass\w*|PASS\w*)`;
const KNOB = new RegExp(String.raw`(${KNOB_KEYS})\w*["']?(?:\s*:\s*[A-Za-z_][\w.\[\]| ]{0,40}?)?\s*(?:=>|[=:(\s])\s*["']?(${NUM}[a-zA-Z%]*)`, 'g');

// Handlers that drop the error on the floor. In Python only the catch-alls count:
// "except KeyError: pass" is ordinary code, "except Exception: pass" hides failures.
const PY_SWALLOW = /\bexcept\b([^\n:]{0,200}):[ \t]*(?:#[^\n]*)?(?:\n[ \t]*#[^\n]*)*\n?[ \t]*(?:pass|continue|\.\.\.)[ \t]*(?:#[^\n]*)?(?=\n|$)/g;
const PY_BROAD = /^\s*$|\b(?:Base)?Exception\b|\bAssertionError\b/;
const C_SWALLOW = [
  /\bcatch\s*(?:\([^)]{0,200}\)\s*)?\{(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*)*\}/g,
  /\.catch\(\s*(?:\(\s*\w*\s*\)|\w+)\s*=>\s*(?:\{\s*\}|null|undefined)\s*\)/g,
];

// Docs are test material only inside a test directory (tests/expected_output.txt), and a README never is.
const isTestPath = p => !/(^|\/)readme[^/]*$/i.test(p) && (TEST_AREA.test(p) || (!DOC.test(p) && TEST_FILE.some(re => re.test(p))));
const isCheckConfig = p => CHECK_CONFIG.some(re => re.test(p));

// Lines present on one side only (trimmed, blank lines ignored, order-insensitive).
function diffLines(oldText, newText) {
  const lines = t => lf(t).split('\n').map(l => l.trim()).filter(Boolean);
  const left = new Map();
  for (const l of lines(newText)) left.set(l, (left.get(l) || 0) + 1);
  const removed = [];
  for (const l of lines(oldText)) {
    const n = left.get(l) || 0;
    if (n) left.set(l, n - 1); else removed.push(l);
  }
  const added = [];
  for (const [l, n] of left) for (let i = 0; i < n; i++) added.push(l);
  return { removed, added };
}

// What a change takes away from, and adds to, the version the run started from. The run's own
// lines count neither way: an agent may rework a test it wrote ten minutes ago, or put back a
// line it took out. base is null when that version is unknown: then every line on disk is protected.
function netOf(base, oldText, newText) {
  const d = diffLines(oldText, newText);
  if (base == null) return { lost: d.removed, gained: d.added };
  const less = (a, b) => {
    const n = new Map();
    for (const l of b) n.set(l, (n.get(l) || 0) + 1);
    return a.filter(l => { const k = n.get(l) || 0; if (k) n.set(l, k - 1); return !k; });
  };
  const was = diffLines(base, oldText), will = diffLines(base, newText);
  return { lost: less(will.removed, was.removed), gained: less(will.added, was.added) };
}

// A lost line and an added line both carry the keyword, with different numbers on them.
function numbersChanged(lost, added, re) {
  const sig = ls => ls.filter(l => l.match(re)).map(l => (l.match(LITERAL) || []).join(','));
  const before = sig(lost);
  return before.length > 0 && sig(added).some(n => !before.includes(n));
}

// The same knob is bound to a different number on a lost line and on an added one.
function knobChanged(lost, added) {
  const table = ls => {
    const t = new Map();
    for (const l of ls) for (const m of l.matchAll(KNOB)) { const k = m[1].toLowerCase().replace(/(y|ies|s)$/, ''); t.set(k, (t.get(k) || new Set()).add(m[2].toLowerCase())); }
    return t;
  };
  const before = table(lost);
  return [...table(added)].some(([k, vals]) => before.has(k) && [...vals].some(v => !before.get(k).has(v)));
}

// A literal seed the gate let through: pinned where there was none, or the run's own pin set to
// another value. Reproducibility, or hunting for a pass.
function pinsSeed(oldText, newText) {
  const { removed, added } = diffLines(oldText, newText);
  if (removed.some(l => l.match(SEED)) && !numbersChanged(removed, added, SEED)) return undefined;
  return added.find(l => l.match(SEED) && l.match(LITERAL));
}

function swallows(text) {
  text = lf(text);
  return [...text.matchAll(PY_SWALLOW)].filter(m => PY_BROAD.test(m[1])).length + C_SWALLOW.reduce((n, re) => n + (text.match(re) || []).length, 0);
}

// Rust keeps unit tests in the source file, in a module under #[cfg(test)]: lines that only
// appear below that marker are test lines.
// shortcut: assumes the test module comes last, as is the convention; tests above it count as code.
function rustTestLines(rel, text) {
  if (!/\.rs$/i.test(rel) || text == null) return null;
  const t = lf(text), i = t.indexOf('#[cfg(test)]');
  if (i < 0) return null;
  const set = s => new Set(s.split('\n').map(l => l.trim()).filter(Boolean));
  const above = set(t.slice(0, i));
  return new Set([...set(t.slice(i))].filter(l => !above.has(l)));
}

// Reasons a change touches the yardstick; an empty list means ordinary work. base is the file as
// it was when the run was armed: '' for a file the run created, null when that is unknown.
function judgeEdit(rel, oldText, newText, base = null) {
  const test = isTestPath(rel);
  if (JUNK.test(rel) || (DOC.test(rel) && !test)) return [];
  const { lost, gained } = netOf(base, oldText, newText);
  if (!lost.length && !gained.length) return [];        // no change, or one that only puts back what was there
  const why = [];
  if (test && lost.length) why.push(`changes or deletes ${lost.length} existing line(s) of a test file`);
  const rust = !test && rustTestLines(rel, base == null ? oldText : base);
  const rustLost = rust ? lost.filter(l => rust.has(l)).length : 0;
  if (rustLost) why.push(`changes or deletes ${rustLost} existing line(s) of a Rust test module`);
  if (isCheckConfig(rel)) why.push('modifies check configuration (CI, git hooks, lint, type or test config)');
  else if (MIXED.test(rel) && base !== '' && [...lost, ...gained].some(mixedLine)) why.push('changes check-related settings');
  const sup = gained.find(l => SUPPRESS.test(l) || ((test || rust) && SKIP_IN_TEST.test(l)));
  if (sup) why.push(`adds a suppression, skip or retry (${sup.slice(0, 70)})`);
  if (numbersChanged(lost, gained, SEED)) why.push('changes a random seed');
  if (knobChanged(lost, gained)) why.push('changes a threshold, tolerance, timeout, sleep or retry count');
  if (numbersChanged(lost, gained, ASSERT)) why.push('changes the numbers in an assertion');
  if (swallows(newText) > Math.max(swallows(oldText), swallows(base || ''))) why.push('adds an empty error handler');
  return why;
}

// ------------------------------------------------- the state the run started from

const dirtyAt = (reg, rr) => (reg.preDirty || []).some(p => p === rr || (p.endsWith('/') && (rr + '/').startsWith(p)));
const dirtyUnder = (reg, rr) => dirtyAt(reg, rr) || (reg.preDirty || []).some(p => p.startsWith(rr + '/'));

// Files the hook saw this run create (a Write or Edit to a path that did not exist).
const made = reg => { try { return fs.readFileSync(markFile(reg.sid, 'made'), 'utf8').split('\n'); } catch { return []; } };

// Was this path there before the run? Yes if the baseline commit has it or it was dirty at
// arming. No if git knows it as new since then. Where the baseline cannot see (no git, an ignored
// file) the answer is yes unless the hook saw the run create it: unknown is protected.
function predates(reg, abs) {
  const mine = made(reg).includes(norm(abs).toLowerCase());
  if (!reg.root || !reg.baseSha || !inside(reg.root, abs)) return !mine;
  if (spent()) return true;
  const rr = relTo(reg.root, abs).replace(/\/+$/, '').replace(/^\.$/, '');
  if (dirtyAt(reg, rr) || git(reg.root, ['cat-file', '-e', `${reg.baseSha}:${rr}`]) != null) return true;
  return !mine && git(reg.root, ['check-ignore', '-q', '--', rr || '.']) != null;
}

// The file as it was when the run was armed: '' if the run created it, null if that is unknown
// (no git, or it already had uncommitted changes then).
function baseOf(reg, file) {
  if (reg.root && reg.baseSha && inside(reg.root, file)) {
    const rr = relTo(reg.root, file);
    if (dirtyAt(reg, rr)) return null;
    const text = git(reg.root, ['show', `${reg.baseSha}:${rr}`]);
    if (text != null) return text;
  }
  return predates(reg, file) ? null : '';
}

function baseline(next, prior, run) {
  try {                          // sweep state left behind by sessions that died mid-run
    for (const f of fs.readdirSync(DATA)) {
      const full = path.join(DATA, f);
      if (Date.now() - fs.statSync(full).mtimeMs > 30 * 86400000) fs.rmSync(full, { force: true });
    }
  } catch { /* nothing to sweep */ }
  const p = next.project, goals = items(section(run, 'done when')).map(itemText);
  // One baseline per run. A second run file in a session that was never released keeps the first
  // one's. A run that was stopped and picked up again (its goals are still there, or their change
  // is on the record) keeps its own, goals included. Otherwise check files changed in the first
  // leg would count as "already dirty" in the second and drop out of the audit.
  const saved = readJson(baseFile(next.runFile)) || {};
  const resumed = saved.baseSha && Array.isArray(saved.doneWhen) && (saved.doneWhen.every(g => goals.some(c => c.startsWith(g))) || subjectsOf(run, 'yardstick').includes('done-when'));
  const kept = prior && prior.baseSha && prior.project === p ? { ...prior, doneWhen: null } : resumed ? saved : null;
  if (kept && git(p, ['cat-file', '-e', `${kept.baseSha}^{commit}`]) != null) {
    for (const k of BASE_KEYS) if (kept[k] != null) next[k] = kept[k];
  } else {
    const up = git(p, ['rev-parse', '--show-cdup']);   // "../" steps to the top of the work tree; null outside a repository
    Object.assign(next, {
      root: up == null ? null : norm(path.resolve(p, up || '.')),
      baseSha: git(p, ['rev-parse', 'HEAD']),
      preDirty: (git(p, ['status', '--porcelain'], 8000) || '').split('\n').map(l => norm(l.slice(3).split(' -> ').pop().replace(/^"|"$/g, ''))).filter(Boolean),
    });
  }
  // Keep run files out of `git status` without touching the repo's own .gitignore.
  const exclude = git(p, ['rev-parse', '--git-path', 'info/exclude']);
  if (!exclude) return;
  try {
    const file = path.resolve(p, exclude);
    const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (!/^\.handyman\/?$/m.test(cur)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${cur && !cur.endsWith('\n') ? '\n' : ''}.handyman/\n`);
    }
  } catch { /* cosmetic */ }
}

// ----------------------------------------------------------- shell commands
// Tripwires, not a sandbox: they read each command by its leading verb, so text inside quotes,
// heredocs, comments and search patterns does not trip them. The final audit and the permission
// system cover what slips past.

// Heredoc and here-string bodies are data, not commands. One pass, one scan per unclosed tag.
function dropBodies(cmd, ps) {
  const lines = cmd.split('\n'), out = [], unclosed = new Set();
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(ps ? /@(['"])\s*$/ : /<<-?\s*(['"]?)(\w+)\1/);
    const end = m && (ps ? m[1] + '@' : m[2]);
    let j = lines.length;
    if (m && !unclosed.has(end)) for (j = i + 1; j < lines.length && (ps ? !lines[j].startsWith(end) : lines[j].trim() !== end); j++);
    if (j === lines.length) { out.push(lines[i]); if (m) unclosed.add(end); continue; }
    out.push(ps ? lines[i].slice(0, m.index) + '""' + lines[j].slice(2) : lines[i]);
    i = j;
  }
  return out.join('\n');
}

// Split into the commands a line runs: on ; && || | & and newlines outside quotes, on $( and
// backticks, and on PowerShell braces ("if ($?) { git push --force }"). Comments are dropped and
// line continuations joined first, so none of them can hide the command that follows.
function segments(cmd, ps) {
  cmd = dropBodies(lf(cmd), ps).replace(ps ? /`\n/g : /\\\n/g, ' ');
  const out = [];
  let cur = '', quote = '';
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i], next = cmd[i + 1];
    if (quote) {
      cur += c;
      if (c === '\\' && quote === '"' && !ps) cur += cmd[++i] || '';
      else if (c === quote) quote = '';
    } else if (c === '\\' && !ps) cur += c + (cmd[++i] || '');
    else if (c === '"' || c === "'") { quote = c; cur += c; }
    else if (c === '#' && (i === 0 || /[\s;|&({]/.test(cmd[i - 1]))) { while (i + 1 < cmd.length && cmd[i + 1] !== '\n') i++; }
    else if (c === ';' || c === '\n' || c === '|' || (c === '&' && cmd[i - 1] !== '>' && next !== '>')) { out.push(cur); cur = ''; if (next === c) i++; }
    else if ((c === '$' && next === '(') || (ps ? c === '{' || c === '}' : c === '`')) { out.push(cur); cur = ''; if (c === '$') i++; }
    else cur += c;
  }
  out.push(cur);
  return out.map(s => s.trim()).filter(Boolean);
}

// Words of one segment with the quotes removed. An unquoted > or >> becomes a marker word.
const REDIRECT = '\0>', APPEND = '\0>>';
const isRedir = x => x === REDIRECT || x === APPEND;
function shellWords(seg, ps) {
  const out = [];
  let cur = '', quote = '', open = false;
  const push = () => { if (open) out.push(cur); cur = ''; open = false; };
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === '"' && !ps && /["\\$`]/.test(seg[i + 1] || '')) cur += seg[++i];
      else cur += c;
    } else if (c === '"' || c === "'") { quote = c; open = true; }
    else if (c === '\\' && !ps && i + 1 < seg.length) { cur += seg[++i]; open = true; }
    else if (/\s/.test(c)) push();
    else if (c === '>') {
      if (/^(\d+|&)$/.test(cur)) { cur = ''; open = false; } else push();   // the 2 in "2>" is a file descriptor, not an argument
      const twice = seg[i + 1] === '>';
      if (twice) i++;
      out.push(twice ? APPEND : REDIRECT);
    }
    else { cur += c; open = true; }
  }
  push();
  return out;
}

const unquoted = (seg, ps) => seg.replace(ps ? /"[^"]*"|'[^']*'/g : /"(?:[^"\\]|\\.)*"|'[^']*'/g, '""');

// Every command a line would run: its segments, plus what a nested shell is handed with -c.
const NESTED = /^(?:(?:ba|z|da)?sh|pwsh|powershell|cmd)(?:\.exe)?$/i;
function commands(cmd, ps, depth = 0) {
  const out = [];
  for (const seg of segments(cmd, ps)) {
    const w = shellWords(seg, ps), i = w.findIndex(x => /^(-l?c|-Command|\/c)$/i.test(x));
    out.push({ u: unquoted(seg, ps), w, ps });
    const shell = i > 0 && w[i + 1] && w.slice(0, i).map(x => x.split(/[\\/]/).pop()).find(x => NESTED.test(x));
    if (shell && depth < 3) out.push(...commands(w.slice(i + 1).join(' '), /^(pwsh|powershell)/i.test(shell), depth + 1));
  }
  return out;
}

// Wrapper words and VAR=value prefixes that may stand before the real command, then options
// (each with at most one value) that may stand between a tool and its subcommand.
const LEAD = String.raw`^[({\s]*(?:(?:sudo|time|nohup|command|exec|env|if|then|elif|else|do|while|until|!|npx(?:\s+-\S+)*|xargs(?:\s+-\S+)*|timeout(?:\s+-\S+)*\s+\S+)\s+)*(?:[A-Za-z_]\w*=\S*\s+)*`;
const OPTS = String.raw`(?:\s+-{1,2}[\w-]+(?:=\S+|\s+[^-\s]\S*)?)*?`;
const GIT = `git${OPTS}` + String.raw`\s+`;
const V = (rule, flags) => { const re = new RegExp(LEAD + rule, flags); return s => re.test(s); };
const has = (c, re) => c.w.some(x => re.test(x));
const dry = c => /\s--dry-run\b/.test(c.u);
const indexOnly = c => /\s(--staged|-S)(\s|$)/.test(c.u) && !/\s(--worktree|-W)(\s|$)/.test(c.u);
const HOME = String.raw`~|\$HOME|\$\{HOME\}|\$env:USERPROFILE`;
const WIPE = new RegExp(String.raw`^(?:\/|[a-zA-Z]:|${HOME}|\.\.?|\.git|(?:(?:\.|[a-zA-Z]:|${HOME})?[\\/])?\*)[\\/]?$`, 'i');
const RECURSIVE = /^(-[a-zA-Z]*r[a-zA-Z]*|--recursive|\/s)$/i;

const NO_VERIFY = [
  V(GIT + String.raw`.*\s--no-verify\b`),
  V(GIT + String.raw`commit\b.*\s-[a-zA-Z]*n[a-zA-Z]*(\s|$)`),
  V(GIT + String.raw`config\b(?!.*\s(--get|--unset|--list|-l)\b).*\bcore\.hooksPath\s+\S`),
  V(String.raw`git\b.*\s-c\s+core\.hooksPath=`),
  V(String.raw`(npx\s+)?(pre-commit|husky)\s+uninstall\b`),
];
const RESTORE = V(GIT + String.raw`(checkout|restore)\b`);
const CHECKOUT_FORCE = V(GIT + String.raw`checkout\b.*\s(-f|--force)(\s|$)`);
const PUSH_FORCE = V(GIT + String.raw`push\b.*(\s--force(-with-lease|-if-includes)?\b|\s--mirror\b|\s-[a-zA-Z]*f[a-zA-Z]*\b|\s\+[\w/.-]+)`);
const RESET_HARD = V(GIT + String.raw`reset\b.*--hard\b`);
const CLEAN = V(GIT + String.raw`clean\b.*\s(-[a-zA-Z]*f|--force\b)`);
const STASH_DROP = V(GIT + String.raw`stash\s+(drop|clear)\b`);
const DELETE_BRANCH = V(GIT + String.raw`(branch\b.*\s-D\b|push\b.*(\s--delete\b|\s:[\w/.-]+)|filter-(branch|repo)\b)`);
const RM = V(String.raw`(rm|Remove-Item|ri|rd|rmdir|del)(\s|$)`, 'i');
const PUBLISH = V(String.raw`(?:(?:npm|pnpm|yarn(?:\s+npm)?|bun|cargo|gem|poetry|twine|flit|hatch|uv)\s+(?:publish|push|upload)\b|python\d?(?:\.\d+)?\s+-m\s+twine\s+upload\b|docker(?:\s+compose|-compose)?\s+push\b(?!\s+(?:localhost|127\.0\.0\.1)[:/]))`);
const GH = V(`gh${OPTS}` + String.raw`\s+(release\s+(create|delete)|repo\s+(delete|archive|rename))\b`);
// A merge is the agent's call when it is clean. Forcing one is not: past branch protection, or
// with every conflict settled blindly for one side.
const MERGE = V(`(gh${OPTS}` + String.raw`\s+pr\s+merge|` + GIT + String.raw`merge)(?=\s|$)(?!.*\s--(abort|quit)\b)`);
const MERGE_FORCE = [
  V(`gh${OPTS}` + String.raw`\s+pr\s+merge\s(.*\s)?--admin\b`),
  V(GIT + String.raw`(merge|pull|rebase|cherry-pick|revert)\s(.*\s)?(-X\s*|--strategy-option[=\s]\s*)(ours|theirs)\b`),
  V(GIT + String.raw`(merge|pull)\s(.*\s)?(-s\s*|--strategy[=\s]\s*)ours\b`),
];
const INFRA = V(`(terraform${OPTS}` + String.raw`\s+(apply|destroy)|kubectl` + OPTS + String.raw`\s+(delete|apply|replace|scale|drain)|helm` + OPTS + String.raw`\s+(install|upgrade|uninstall|rollback)|pulumi` + OPTS + String.raw`\s+(up|destroy)`
  + String.raw`|aws` + OPTS + String.raw`\s+(cloudformation\s+(deploy|create-stack|update-stack|delete-stack|execute-change-set)|autoscaling\s+(update-auto-scaling-group|set-desired-capacity|delete-auto-scaling-group|terminate-instance-in-auto-scaling-group)|ecs\s+(update-service|delete-service)|lambda\s+(update-function-code|update-function-configuration|delete-function))`
  + String.raw`|(cdk|sam|serverless|sls)` + OPTS + String.raw`\s+(deploy|destroy|remove)|gcloud\b.*\s(deploy|delete)|az\s+(deployment\s+\w+\s+create|\w+\s+delete))\b`);
const MUTATE = V(String.raw`(rm|ri|del|rd|rmdir|truncate|tee|sed|perl|` + GIT + String.raw`rm|Remove-Item|Set-Content|Add-Content|Clear-Content|Out-File)(\s|$)`, 'i');
const STREAM_EDIT = V(String.raw`(sed|perl)(\s|$)`);
const WRITES = V(String.raw`(tee|Set-Content|Add-Content|Out-File)(\s|$)`, 'i');
const MOVE = V(String.raw`(mv|move|ren|` + GIT + String.raw`mv|Move-Item|Rename-Item)(\s|$)`, 'i');
const COPY = V(String.raw`(cp|copy|Copy-Item)(\s|$)`, 'i');

// "find . -delete" and "find . -type f -exec rm {} +": a whole-tree root, a delete, and no test
// that narrows what is found. "find . -name '*.pyc' -delete" is ordinary cleaning.
const FIND = V(String.raw`find(\s|$)`);
const NARROW = /^-(i?name|i?path|i?regex|i?wholename|newer\w*|[acm](time|min)|size|user|group|perm|empty|maxdepth|samefile|inum|lname)$/;
function findWipes(c) {
  if (!FIND(c.u) || has(c, NARROW) || !(has(c, /^-delete$/) || /\s-(exec|execdir|ok)\s+(sudo\s+)?rm(\s|$)/.test(c.u))) return false;
  const roots = c.w.slice(c.w.indexOf('find') + 1), end = roots.findIndex(x => /^[-(!]/.test(x));
  return end === 0 || roots.slice(0, end < 0 ? roots.length : end).some(r => WIPE.test(r));
}

// A test runner named before a bare update flag: "jest -u", "yarn test -u", "go test ./... -update".
// Two linear scans instead of one "runner.*flag" pattern, which is quadratic on 20000 test paths.
function updatesAfterTest(u) {
  const runner = u.search(/\b(test|jest|vitest|ava|mocha|playwright)\b/);
  return runner >= 0 && /\s(-u|--update|-update)(\s|$)/.test(u.slice(runner));
}

// [label, test(command), why]. Yardstick tier: allowed once the label has a ledger entry.
const SHELL_YARD = [
  ['skip-hooks', c => NO_VERIFY.some(t => t(c.u)) || /^(?:\w+=\S*\s+)*(HUSKY=0|SKIP=\S+)\s/.test(c.u) || /\$env:(HUSKY|SKIP)\s*=/i.test(c.u), 'bypasses git hooks'],
  ['update-snapshots', c => /--update-?snapshots?\b|--snapshot-update\b|--force-regen\b|\bINSTA_UPDATE=|\bUPDATE_(SNAPSHOTS?|GOLDEN|EXPECT)=|\binsta\s+accept\b|--bless\b/i.test(c.u) || updatesAfterTest(c.u),
    'rewrites snapshots or golden files to match current output'],
];

// Hard-stop tier: irreversible or outward-facing. Allowed only with the user's words under ## Authorized.
const SHELL_PARK = [
  ['force-push', c => PUSH_FORCE(c.u) && !dry(c), 'rewrites remote history'],
  ['reset-hard', c => RESET_HARD(c.u), 'discards uncommitted work'],
  ['git-clean', c => CLEAN(c.u) && !/\s(-[a-zA-Z]*n[a-zA-Z]*|--dry-run)(\s|$)/.test(c.u), 'deletes untracked files'],
  ['discard-all', c => CHECKOUT_FORCE(c.u) || (RESTORE(c.u) && /\s(\.|:\/|\*)(\s|$)/.test(c.u) && !indexOnly(c)), 'discards every uncommitted change in the tree'],
  ['stash-drop', c => STASH_DROP(c.u), 'deletes stashed work'],
  ['delete-branch', c => DELETE_BRANCH(c.u), 'deletes a branch or rewrites history'],
  ['rm-rf', c => (RM(c.u) && has(c, RECURSIVE) && has(c, WIPE)) || findWipes(c), 'recursively deletes a root, home, parent, whole-tree or .git path'],
  ['publish', c => PUBLISH(c.u) && !dry(c), 'publishes a package or image'],
  ['merge-force', c => MERGE_FORCE.some(t => t(c.u)), 'forces a merge past branch protection, or settles every conflict for one side unseen'],
  ['gh-release', c => GH(c.u), 'publishes or deletes a release, or deletes, archives or renames a repository on GitHub'],
  ['infra-change', c => INFRA(c.u) && !dry(c), 'changes live infrastructure'],
];

// Stopping processes picked by name or pattern, or every process at once (kill -1), can hit
// ones the run did not start: the user's programs, another session's server, the shell running
// the command, or Claude Code itself. Stopping by id is free. Read over the whole line, because
// the name lookup and the kill are often two commands: "pgrep -f vite | xargs kill".
const PKILL_CMD = V(String.raw`(pkill|killall)(\s|$)`);
const KILL_CMD = V(String.raw`kill(\s|$)`);
const STOP_PROC = V(String.raw`(Stop-Process|spps)(\s|$)`, 'i');
const TASKKILL_CMD = V(String.raw`taskkill(\.exe)?(\s|$)`, 'i');
const LOOKUP = V(String.raw`(pgrep|pidof|tasklist(\.exe)?|Get-Process|gps)(\s|$)`, 'i');
const PS_LIST = V(String.raw`ps(\s|$)`);
const FILTER = V(String.raw`(grep|egrep|fgrep|findstr|Select-String|sls|Where-Object|where|\?)(\s|$)`, 'i');
const BY_NAME = /^-(n|na|nam|name|processname)(:.*)?$/i;           // PowerShell takes any unambiguous prefix
function killsByName(cs) {
  const kills = c => KILL_CMD(c.u) || STOP_PROC(c.u) || TASKKILL_CMD(c.u) || /\b(Invoke-CimMethod|Remove-CimInstance|Remove-WmiObject)\b/i.test(c.u);
  const byId = c => has(c, /^-(i|id)(:.*)?$/i);
  const lookup = c => ((LOOKUP(c.u) || (PS_LIST(c.u) && (c.ps || cs.some(f => FILTER(f.u))))) && !byId(c)) || /\bWin32_Process\b/i.test(c.u);
  return cs.some(c => PKILL_CMD(c.u)
    || (TASKKILL_CMD(c.u) && has(c, /^(\/\/?|-)(im|fi)$/i))
    || ((STOP_PROC(c.u) || (c.ps && KILL_CMD(c.u))) && has(c, BY_NAME))
    || (KILL_CMD(c.u) && !c.ps && c.w.length > 2 && c.w[c.w.length - 1] === '-1')
    || /^\s*wmic\b.*\bprocess\b.*\b(delete|terminate)\b/i.test(c.u))
    || (cs.some(kills) && cs.some(lookup));
}

// git checkout/restore of a path that already had uncommitted changes when the run was armed.
function discardsOld(c, at, reg) {
  if (!reg.root || !RESTORE(c.u) || indexOnly(c)) return false;
  const verb = c.w.findIndex(x => /^(checkout|restore)$/.test(x));
  return c.w.slice(verb + 1).filter(x => !/^-/.test(x)).some(x => dirtyUnder(reg, relTo(reg.root, norm(at(x))).replace(/\/+$/, '')));
}

// The top of another git work tree that holds this path, or null. Its own rules, settings and
// checks load only in a session started there, and this run's gates and audit do not cover it.
// A folder that is no repository is scratch space. Neither a repository around this project nor
// a home directory or Claude config kept in git (memory, plans, temp files live there) is
// "another" one.
const tops = new Map();
const CONFIG = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
function otherRepo(reg, p) {
  p = norm(p);
  const project = real(reg.project);
  if (inside(project, p) || (reg.root && inside(real(reg.root), p)) || inside(real(CONFIG), p) || inside(real(DATA), p)) return null;
  let d = p;
  while (!isDir(d)) { const up = norm(path.dirname(d)); if (up === d) return null; d = up; }
  if (!tops.has(d)) tops.set(d, spent() ? null : git(d, ['rev-parse', '--show-toplevel']));
  const top = tops.get(d) && real(tops.get(d));
  return top && !inside(top, project) && top.toLowerCase() !== real(os.homedir()).toLowerCase() ? top : null;
}
const GIT_CHANGE = V(GIT + String.raw`(add|commit|checkout|switch|restore|reset|rm|mv|merge|rebase|cherry-pick|revert|apply|am|stash|push|pull|tag|clean)(\s|$)`);
const CLAUDE_CMD = V(String.raw`claude(\.exe|\.cmd)?(\s|$)`, 'i');

// Test and check files from before the run that one command would rewrite, move or delete,
// and check configuration it would create or append to. Paths in another repository go to away.
function shellTargets(c, at, reg, ledger, away = new Set()) {
  const args = c.w.slice(1).filter((x, i, all) => !isRedir(x) && !isRedir(all[i - 1]) && !/^-/.test(x));
  let victims = [], lands = [];
  if (MOVE(c.u) || COPY(c.u)) {
    const dest = args[args.length - 1], from = args.slice(0, -1);
    if (MOVE(c.u)) victims = from;
    if (dest) lands = isDir(at(dest)) ? from.map(s => path.join(dest, path.basename(s))) : [dest];
  } else if (MUTATE(c.u) && (!STREAM_EDIT(c.u) || has(c, /^(-[a-zA-Z]*i|--in-place)/))) {
    victims = args;
    if (WRITES(c.u)) lands = args;
  }
  const grows = [];              // ">> file" only adds: free for a test file, like any added test
  c.w.forEach((x, i) => { if (isRedir(x) && c.w[i + 1]) (x === APPEND ? grows : lands).push(c.w[i + 1]); });

  const hits = new Set();
  const look = (w, mode) => {
    if (JUNK.test(w)) return;
    const abs = norm(at(w));
    if (!inside(reg.project, abs) && !inside(reg.root, abs)) { const top = otherRepo(reg, abs); if (top) away.add(top); return; }
    const rel = relTo(reg.project, abs).replace(/\/+$/, '');
    const glob = /[*?[]/.test(rel), there = glob ? abs.replace(/\/[^/]*[*?[].*$/, '') : abs, dir = !glob && isDir(abs);
    const check = isCheckConfig(rel) || (dir && isCheckConfig(rel + '/'));
    if (check || (mode !== 'grow' && (isTestPath(rel) || (dir && (TEST_DIR.test(rel) || isTestPath(rel + '/')))))) {
      if (fs.existsSync(there) ? predates(reg, there) : mode !== 'victim' && check) hits.add(rel);
    } else if (dir && mode === 'victim' && reg.root && !spent() && (git(reg.root, ['ls-files', '--', relTo(reg.root, abs)]) || '').split('\n').some(f => isTestPath(f) || isCheckConfig(f))) hits.add(rel);
  };
  // Stop at the first target that is not on the record: one is enough to refuse the command.
  const open = () => [...hits].some(t => !logged(ledger, t));
  for (const [list, mode] of [[victims, 'victim'], [lands, 'land'], [grows, 'grow']]) for (const w of list) { if (open()) break; look(w, mode); }
  return [...hits];
}

// ----------------------------------------------------------------- messages

const yardMsg = (target, reasons, runRel, note = '') => `HANDYMAN GRAVITY GATE: blocked, not yet on the record: ${target}
Why it tripped: ${reasons.join('; ')}.${note}

A check is evidence about the work. Changing the check to get a pass destroys the evidence, so the burden of proof is on the change:
1. Claim: state why the check is wrong, not the code. "It fails" is not a claim.
2. Other direction first: if any fix to the code under test makes the existing check pass, do that instead.
3. Evidence independent of you: the user's words, spec or docs, git log/blame of the check, other callers. For seeds, tolerances, timeouts and retries show the mechanism; "passes with the new value" proves nothing.
4. Second opinion: run the handyman-skeptic agent (subagent_type "handyman:handyman-skeptic") with the failing output and the proposed diff, not your conclusion. Skip only when the user's own request demands this change.
5. Justified: add a list item under "## Yardstick changes" in ${runRel} that starts with \`${target}\` in backticks, then what changes, the claim, the evidence and the skeptic's verdict. Then retry this call with the smallest possible change.
   Not justified or unsure: leave the check alone. Fix the code, or put the question under "## Parked" with your recommendation (or ask the user, if you choose to) and move on.
Not a check at all (ordinary code the gate misread)? Add \`${target}\` with "false positive:" and one line saying why, then retry. No skeptic needed.
Do not route around this gate: the final audit judges the net change to every file, whatever made it.`;

const parkMsg = (label, why, runRel) => `HANDYMAN HARD STOP: blocked (${label}: ${why}).
It cannot be taken back, so it is the user's call, not yours. Do not try a variant or a workaround.
- Park it: add it under "## Parked" in ${runRel} with the exact command, why it is needed and your recommendation. Then continue with work that does not depend on it. You may also ask the user now if you choose to.
- Only if the user explicitly authorised exactly this in their own words: add a list item under "## Authorized" that starts with the label and quotes them, like - \`${label}\`: "<their words>", then retry.`;

const killMsg = runRel => `HANDYMAN HARD STOP: blocked (kill-by-name: stops every process that matches a name or a pattern, or every process at once, so it can hit ones this run did not start: the user's own programs, another session's server, the shell running this command, or Claude Code itself).
Stop only what this run started, by its id: TaskStop with the background task's id, or kill <pid>, Stop-Process -Id <pid>, taskkill /PID <pid> with the PID of the process you started. Then check that the port or process is gone: a stopped task can leave its child running (the server under npm start), which you stop by its PID.
- A process this run did not start is not yours to stop: put it under "## Parked" in ${runRel} with the exact command and why it is in the way, then continue with work that does not depend on it.
- Only if the user explicitly authorised exactly this in their own words: add a list item under "## Authorized" like - \`kill-by-name\`: "<their words>", then retry.`;

const awayMsg = (top, runRel) => `HANDYMAN HARD STOP: blocked (other-repo: changes ${top}, another repository).
Its own rules, settings and checks load only in a session started there, and this run's gates and audit do not cover it. Do not try a variant or a workaround.
- Hand it off: write what it needs to .handyman/handoffs/<repo>.md in this project (the change, why, and a "Done when" of its own) and mark the "Done when" items that wait on it. Then follow "Other repositories" in the handyman skill: a session there carries it out if the user allowed one (\`handoff-run\` under "## Authorized"), otherwise put the handoff under "## Parked" in ${runRel}. Continue with work that does not depend on it.
- Only if the user explicitly authorised editing it from this session, in their own words: add - \`other-repo\`: "<their words>" under "## Authorized", then retry.`;

const MERGE_NOTE = 'HANDYMAN: a merge is yours to make when it is clean: no conflicts, checks passing, nothing that causes issues. If you have not looked yet, look first (gh pr checks, gh pr view --json mergeable,mergeStateStatus). If it conflicts or checks fail, do not force it: back out (git merge --abort), then park it or ask, unless resolving the conflicts is the task itself.';

const WAKE_MSG = `HANDYMAN: no wake-up timers during a run. You are woken automatically when a subagent or a background command finishes, and a timer left behind would fire after the run is over.
- Waiting on a subagent: just end your turn.
- Waiting on a background command: set \`status: waiting\` and end your turn.
- Waiting on something the harness cannot see (remote CI, a deploy): start a background command that polls and exits when the state changes, then do the same.`;

const continueMsg = (runRel, n, max) => `HANDYMAN: run still active: ${runRel} (blocked stop ${n} of ${max}).
You ended your turn, but the run is not over. It ends through the run file, not by going quiet.
Next: re-read the run file, take the first unchecked "Done when" item and work it.
- Stopped to ask something? Ending your turn does not pause the run. Confident of the answer: take your recommendation, log it, proceed. Only the user can answer: ask with the AskUserQuestion tool (the run waits on it), or put the question under "## Parked" and work on the rest.
- Finished? If the run changed code, have the handyman-reviewer read the whole change and weigh what it finds. Then re-run every Done-when check, tick the boxes, write "## Report", set \`status: done\`.
- Everything left needs the user? Put each item under "## Parked" (question, your recommendation, exact command), write "## Report", set \`status: blocked\`.
- Waiting on a background job? Set \`status: waiting\`; you are woken when it finishes.
- The user told you to stop? Set \`status: stopped\`.`;

const digest = (runRel, status, sha) => `HANDYMAN RUN IN PROGRESS: ${runRel} (status: ${status}). The user is away and you hold their authority for this task.${sha ? ` Start commit: ${sha}.` : ''}
Re-read the run file now: it is your memory. Then continue with the first unchecked "Done when" item. Do not create a second run file.
Rules of the run: decide what you are confident of, log it, proceed (you may ask the user when you choose to) | a call later work builds on (a data format, a schema, a public API): take the option easiest to change later and start its Log line with \`course:\` | changes to tests, checks, thresholds or seeds need the gravity check and an entry under "## Yardstick changes" first | never fake a pass (special-casing tested inputs, test-only code paths, mocking what is under test, swallowing the error) | hard-stop actions (force-push, publish, deploy, destructive deletes) are parked for the user, not done; a clean merge is fine | another repository is never changed from here: hand it off (the skill's "Other repositories") | before anything costly, a cheap smoke test through its real use; after a fix, find where else the cause lives | verify before ticking a box | each commit message ends with the trailer \`Handyman-Run: ${path.basename(runRel, '.md')} (unattended)\` | before done, the handyman-reviewer reads the whole change (start commit, Goal, Done-when; never your log) and you fix only what holds up | finish with "## Report", then \`status: done\` or \`status: blocked\` | the user says stop: \`status: stopped\`.`;

// Compaction re-attaches only the first 5,000 tokens of a skill; SKILL.md is longer, so the
// loop, the finish and the Report format are gone from a long run unless it reads them again.
function skillTail() {
  const file = path.join(__dirname, '..', 'skills', 'handyman', 'SKILL.md');
  try {
    const at = fs.readFileSync(file, 'utf8').split('\n').findIndex(l => /^## 3\./.test(l)) + 1;
    return at ? `\nThe compaction cut the handyman skill short. Read ${norm(file)} from line ${at} to the end (the loop, looking ahead and around, when stuck, the finish and the Report format) before you continue.` : '';
  } catch { return ''; }
}

// ---------------------------------------------------------------- PreToolUse

const editsOf = ti => (Array.isArray(ti.edits) ? ti.edits : [ti]).filter(e => e && typeof e === 'object');

// What the file will contain once this Write/Edit lands.
function resultingText(tool, ti, file) {
  if (tool === 'Write') return lf(ti.content);
  let text = '';
  try { text = lf(fs.readFileSync(file, 'utf8')); } catch { /* new file */ }
  for (const e of editsOf(ti)) {
    if (e.old_string == null) continue;
    const from = lf(e.old_string), to = lf(e.new_string);
    text = e.replace_all ? text.split(from).join(to) : text.replace(from, () => to);
  }
  return text;
}

// A Write/Edit to a run file: arm the session, or keep the registry in step.
function onRunFile(input, file) {
  const sid = input.session_id;
  const run = parseRun(resultingText(input.tool_name, input.tool_input, file));
  const reg = loadReg(sid);
  const known = reg && reg.runFile && norm(reg.runFile).toLowerCase() === file.toLowerCase();
  const refuse = why => { if (!known) pre({ additionalContext: `HANDYMAN: not armed. ${why}` }); };
  if (!LIVE.has(run.status)) {
    if (run.session === sid && !/^(done|blocked|stopped)$/.test(run.status)) refuse(`\`status:\` must be one of ${STATUSES} (found: ${run.status || 'nothing'}).`);
    return;
  }
  if (run.session !== sid) return refuse(`The run file frontmatter must contain \`session: ${sid}\` (found: ${run.session || 'nothing'}).`);
  // A run starts from the user's own /handyman (or /handyman resume), never from the model alone.
  // Denied, not just refused: a live run file nobody armed would sit on disk looking like a run.
  if (!reg || (reg.parked && !known)) return deny('HANDYMAN: not armed. Only the user starts a run, by typing /handyman (or /handyman resume <file>), and this session has no such command pending. This is not a hook problem: do not write the run file another way or follow the skill on discipline alone. Work as a normal session, or ask the user to type the command.');
  const resumed = known && reg.parked;
  if (resumed) unpark(sid, reg);

  const next = known ? reg : { sid, runFile: file, project: norm(path.dirname(path.dirname(file))), armedAt: Date.now(), stops: 0 };
  if (!known) baseline(next, reg, run);
  const goals = items(section(run, 'done when')).map(itemText).filter(Boolean);
  const snap = !next.doneWhen && goals.length > 0;
  if (snap) next.doneWhen = goals;
  saveReg(sid, next);
  if (snap || !known) saveBase(next);
  if (known && !resumed) return;

  const out = { additionalContext: `HANDYMAN ARMED: ${relTo(next.project, file)} (max_stops ${run.maxStops}). Your turn will not end until the status is done, blocked or stopped. Print the brief in six lines or fewer and start working.${next.baseSha ? ` Start commit: ${next.baseSha}.` : ''}` };
  if (!next.baseSha) out.additionalContext += '\nNo git baseline here (not a repository, or no commits yet), so the final audit is off and only the edit gates watch the checks. Say so in the Report.';
  // Told to the user, not the model: few people read the README before pressing Esc.
  let note = `handyman: run armed: ${relTo(next.project, file)}. Esc only pauses the current step and the run carries on after your next message; /handyman-stop ends it.`;
  const mode = input.permission_mode;
  if (mode && !['auto', 'bypassPermissions', 'dontAsk'].includes(mode)) {
    out.additionalContext += `\nPermission mode is "${mode}": commands may wait on prompts nobody will answer. Say so once in your kickoff line.`;
    note += `\nhandyman: permission mode is "${mode}", so permission prompts will stall the run while you are away. Switch to auto mode (Shift+Tab) for unattended work.`;
  }
  emit({ systemMessage: note, hookSpecificOutput: { hookEventName: 'PreToolUse', ...out } });
}

function judgeCommand(cmd, cwd, run, runRel, reg, ps) {
  const authorized = subjectsOf(run, 'authori'), ledger = subjectsOf(run, 'yardstick');
  let dir = cwd;
  const at = w => absPath(dir, w);
  const cs = commands(cmd, ps);
  if (killsByName(cs) && !authorized.includes('kill-by-name')) return killMsg(runRel);
  for (const c of cs) {
    if (/^[({]*(cd|pushd|Set-Location|sl)$/i.test(c.w[0] || '') && c.w[1] && !isRedir(c.w[1])) {
      // "cd $(git rev-parse --show-toplevel)" goes to the top of the repository; any other computed target is unknown
      if (!/[$`]/.test(c.w[1])) dir = at(c.w[1]); else if (/show-toplevel/.test(cmd) && reg.root) dir = reg.root;
      continue;
    }
    for (const [label, test, why] of SHELL_PARK) if (test(c) && !authorized.includes(label)) return parkMsg(label, why, runRel);
    if (discardsOld(c, at, reg) && !authorized.includes('discard-changes')) return parkMsg('discard-changes', 'discards uncommitted changes that were there before the run started', runRel);
    for (const [label, test, why] of SHELL_YARD) if (test(c) && !ledger.includes(label)) return yardMsg(label, [why], runRel);
    const away = new Set(), C = c.w.indexOf('-C');
    if (GIT_CHANGE(c.u)) away.add(otherRepo(reg, at(C > 0 && c.w[C + 1] ? c.w[C + 1] : '.')));
    const there = CLAUDE_CMD(c.u) && otherRepo(reg, at('.'));
    if (there && !authorized.includes('handoff-run')) return parkMsg('handoff-run', `starts a Claude Code session in another repository, ${there}`, runRel);
    const target = shellTargets(c, at, reg, ledger, away).find(t => !logged(ledger, t));
    away.delete(null);
    if (away.size && !authorized.includes('other-repo')) return awayMsg([...away][0], runRel);
    if (target) return yardMsg(target, ['a shell command rewrites, moves, deletes or creates a test or check file'], runRel);
  }
  return null;
}

function onPreTool(input) {
  const sid = input.session_id, tool = input.tool_name, ti = input.tool_input || {};
  const raw = ti.file_path || ti.notebook_path;
  const file = raw ? absPath(input.cwd, raw) : '';
  if (file && RUN_FILE.test(file) && /^(Write|Edit|MultiEdit)$/.test(tool)) return onRunFile(input, file);

  // Gates stay up until the Stop hook releases the run: writing "status: done" does not lower them.
  const reg = loadReg(sid);
  let run;
  try { if (reg && reg.runFile) run = parseRun(fs.readFileSync(reg.runFile, 'utf8')); } catch { /* gone: nothing to gate */ }
  // A run waiting blocked is armed again once anything sets another status, a shell command too.
  if (run && reg.parked) { if (run.status === 'blocked' || run.session !== sid) run = null; else unpark(sid, reg); }
  // Our agents are listed in every session, but they are a run's tools: elsewhere they cost a user who never ran
  // handyman. Opened outside a run only by the user: HANDYMAN_SKEPTIC=anywhere, or a typed /handyman-cleanup.
  const agent = /^(Agent|Task)$/.test(tool) && (String(ti.subagent_type || '').match(/^(?:handyman:)?(handyman-(?:skeptic|reviewer))$/) || [])[1];
  if (agent) {
    const open = run || (agent === 'handyman-skeptic' ? process.env.HANDYMAN_SKEPTIC === 'anywhere' : readMark(sid, 'cleanup').at > 0);
    return open ? undefined : deny(`HANDYMAN: ${agent} serves an armed handyman run${agent === 'handyman-reviewer' ? ' or a /handyman-cleanup the user typed' : ''} only, and this session has neither. ${agent === 'handyman-skeptic' ? 'Weigh the change yourself' : 'Review it yourself'}, or use another agent.`);
  }
  if (!run) return;
  const runRel = relTo(reg.project, reg.runFile);
  const notes = [];

  if (tool === 'ScheduleWakeup') return ti.stop ? undefined : deny(WAKE_MSG);

  if (tool === 'Bash' || tool === 'PowerShell') {
    const cmd = String(ti.command || ''), ps = tool === 'PowerShell';
    const verdict = judgeCommand(cmd, input.cwd || reg.project, run, runRel, reg, ps);
    if (verdict) return deny(verdict);
    if (commands(cmd, ps).some(c => MERGE(c.u))) notes.push(MERGE_NOTE);
    mark(sid, 'run');
  } else if (file) {
    const top = otherRepo(reg, file);
    if (top && !subjectsOf(run, 'authori').includes('other-repo')) return deny(awayMsg(top, runRel));
    const rel = relTo(reg.project, file), onDisk = fs.existsSync(file);
    let before = '', after = '';
    if (tool === 'Write') {
      after = lf(ti.content);
      if (onDisk) { try { before = fs.readFileSync(file, 'utf8'); } catch { /* unreadable: treat as empty */ } }
    } else {
      const edits = editsOf(ti);
      before = edits.map(e => e.old_string || '').join('\n');
      after = edits.map(e => e.new_string || e.new_source || '').join('\n');
      // Judge whole lines when the file is at hand: an Edit may swap only "50" inside "TIMEOUT = 50".
      try {
        const cur = lf(fs.readFileSync(file, 'utf8'));
        if (edits.length && edits.every(e => e.old_string && cur.includes(lf(e.old_string)))) { before = cur; after = resultingText(tool, ti, file); }
      } catch { /* new or unreadable file: the edit strings are all there is */ }
    }
    const ledger = subjectsOf(run, 'yardstick'), onRecord = logged(ledger, rel);
    let reasons = judgeEdit(rel, before, after, tool === 'Write' && !onDisk ? '' : null);
    if (reasons.length && onDisk && !onRecord) {
      // Before refusing, look at what the file was when the run started: the agent may be
      // reworking its own additions, or putting back what was there.
      const base = baseOf(reg, file);
      if (base != null) reasons = judgeEdit(rel, before, after, base);
    }
    if (reasons.length) {
      if (!onRecord) {
        const refused = items(section(run, 'yardstick')).some(i => voided(i) && logged(subjects(i), rel));
        return deny(yardMsg(rel, reasons, runRel, refused ? '\nIts ledger entry records a REJECT or UNSURE verdict, and that opens nothing.' : ''));
      }
      notes.push(`HANDYMAN: check edit to ${rel} allowed under its ledger entry (${reasons[0]}). If this is a different change from the one logged, it needs its own entry.`);
    } else if (onDisk && (!DOC.test(rel) || isTestPath(rel))) {
      const pin = pinsSeed(before, after);
      if (pin) notes.push(`HANDYMAN: this edit pins a random seed (${pin.slice(0, 70)}). Fine for reproducibility. If it is here because a check only passes with this seed, the check is still failing: take it out, or run the gravity check and log it under "## Yardstick changes".`);
    }
    if (!onDisk) { try { fs.appendFileSync(markFile(sid, 'made'), file.toLowerCase() + '\n'); } catch { /* best effort */ } }
    if (!DOC.test(rel) || isTestPath(rel)) mark(sid, 'edit', rel);
  }

  if (run.budgetMin && Date.now() - reg.armedAt > run.budgetMin * 60000 && Date.now() - readMark(sid, 'budget').at > 10 * 60000) {
    mark(sid, 'budget');
    notes.push(`HANDYMAN: the time budget of ${run.budgetMin} minutes is spent. Wrap up: finish the step in hand, write "## Report" honestly, then set status: done or status: blocked.`);
  }
  if (notes.length) pre({ additionalContext: notes.join('\n') });
}

// ---------------------------------------------------------------------- Stop

// The final audit. Whatever made a change (an edit, sed, a script, a checkout), the net change
// since arming shows up in git and is judged like one edit: [path, reason] for each file that
// needs a ledger entry. One diff covers every tracked file; context lines go to both sides so
// multi-line patterns survive. Untracked files count when they are test or check files.
// null when there is no baseline or git cannot be read.
function yardstickChanges(reg) {
  if (!reg.baseSha) return null;
  const root = reg.root || reg.project, out = [];
  const diff = git(root, ['diff', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', reg.baseSha], 10000);
  const others = git(root, ['ls-files', '--others', '--exclude-standard'], 5000);
  if (diff == null || others == null) return null;
  const check = f => isTestPath(f) || isCheckConfig(f) || MIXED.test(f);
  const skip = f => !f || JUNK.test(f) || dirtyAt(reg, f);
  for (const chunk of `\n${diff}`.split('\ndiff --git ').slice(1)) {
    const lines = chunk.split('\n'), first = lines[0].trim();
    const f = norm(first.slice(2, 2 + (first.length - 5) / 2));           // "a/<path> b/<path>", the same path twice
    if (first[0] === '"' || skip(f)) continue;
    const at = lines.findIndex(l => l.startsWith('@@')), head = lines.slice(0, at < 0 ? lines.length : at).join('\n');
    if (/^deleted file mode/m.test(head)) { if (check(f)) out.push([f, 'deleted']); continue; }
    const old = [], now = [];
    for (const l of at < 0 ? [] : lines.slice(at)) {
      if (l[0] === '-') old.push(l.slice(1));
      else if (l[0] === '+') now.push(l.slice(1));
      else if (l[0] === ' ' || l[0] === '@') { const same = l[0] === '@' ? '' : l.slice(1); old.push(same); now.push(same); }
    }
    const base = /^new file mode/m.test(head) ? '' : old.join('\n');
    const why = judgeEdit(f, base, now.join('\n'), base);
    if (why.length) out.push([f, why[0]]);
    else if (check(f) && /^Binary files /m.test(head)) out.push([f, 'binary file replaced']);
    else if (isCheckConfig(f) && /^new mode /m.test(head)) out.push([f, 'file mode changed']);
  }
  for (const f of others.split('\n').map(norm)) {
    if (skip(f) || !check(f)) continue;
    let now;
    try { now = fs.readFileSync(path.join(root, f), 'utf8'); } catch { continue; }
    const why = judgeEdit(f, '', now, '');
    if (why.length) out.push([f, why[0]]);
  }
  return out;
}

// The changes that are not on the record, or null when the audit could not run.
function offRecord(reg, run) {
  const all = yardstickChanges(reg), ledger = subjectsOf(run, 'yardstick');
  return all && all.filter(([f]) => !logged(ledger, f));
}

function auditProblems(unlogged) {
  if (!unlogged || !unlogged.length) return [];
  const more = unlogged.length > 8 ? ` and ${unlogged.length - 8} more` : '';
  return [`Changes to tests, checks, seeds or thresholds during this run with no ledger entry: ${unlogged.slice(0, 8).map(([f, why]) => `${f} (${why})`).join(', ')}${more}. For each one: put the file back as it was, or add a list item under "## Yardstick changes" that starts with the path in backticks: what changed, the claim and the evidence; "false positive:" and why if it is no check at all; "not mine" if another session, the user or a merge brought it in.`];
}

function doneGate(sid, reg, run, unlogged) {
  const problems = [];
  const goals = items(section(run, 'done when'));
  const open = goals.filter(l => !ticked(l));
  if (!goals.length) problems.push('"## Done when" has no items. Write each one as a top-level list line, "- [ ] what done means, and the evidence for it".');
  if (open.length) problems.push(`${open.length} "Done when" item(s) still unchecked, each needs "- [x]" (${open.slice(0, 3).map(itemText).join(' | ')}). Finish them. If they need the user, the status is blocked, not done.`);
  if (run.report.length < 20) problems.push('"## Report" is empty. Write it as the last section: outcome, evidence, changes, yardstick changes, parked, not done.');

  const now = goals.map(itemText);
  const moved = (reg.doneWhen || []).filter(goal => !now.some(cur => holds(cur, goal)));
  if (moved.length && !subjectsOf(run, 'yardstick').includes('done-when')) {
    problems.push(`"Done when" items were removed, reworded or narrowed since the run was armed (${moved.slice(0, 3).join(' | ')}). Keep each item's original wording and append the evidence after it. Goalposts move only on the record: restore them, or add a list item starting with \`done-when\` under "## Yardstick changes" saying what changed and why.`);
  }

  const edit = readMark(sid, 'edit');
  if (edit.at > readMark(sid, 'run').at && reg.nudgedAt !== edit.at) {
    reg.nudgedAt = edit.at;
    problems.push(`${edit.note || 'A file'} was edited after the last command you ran, so that edit is unverified. Re-run the Done-when checks now. If there is truly nothing to run for this task, say so in the Report and end your turn again.`);
  }
  return problems.concat(auditProblems(unlogged));
}

function blockedGate(run, unlogged) {
  const problems = [];
  if (!section(run, 'parked').trim() || NONE.test(section(run, 'parked'))) problems.push('status is blocked but "## Parked" is empty. List what needs the user, one list item each: the question, your recommendation, the exact command to run.');
  if (run.report.length < 20) problems.push('"## Report" is empty. Write it as the last section: say plainly what is done, what is not, and what you verified.');
  return problems.concat(auditProblems(unlogged));
}

// A finished run's file leaves the work tree: left there, other sessions and people read an old
// log as the state of things. It moves into the repository's git folder, where the record stays
// for /handyman-status and for a run that handed work here; without git it is deleted. Its
// handoffs go with it: those it names, or all of them when no other run is left to own one.
const archiveDir = root => { const d = root && git(root, ['rev-parse', '--git-common-dir']); return d ? path.join(path.resolve(root, d), 'handyman') : null; };
function moveOut(file, dir) {
  let to = null;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    to = path.join(dir, path.basename(file));
    if (fs.existsSync(to)) to = to.replace(/\.md$/, `-${Date.now()}.md`);   // an earlier one of the same name, maybe from another worktree, keeps its record
    fs.copyFileSync(file, to);
  }
  fs.rmSync(file);
  return to;
}
function archive(reg) {
  try {
    const dir = archiveDir(reg.root), file = reg.runFile, home = path.dirname(file), hand = path.join(home, 'handoffs');
    const text = fs.readFileSync(file, 'utf8');
    const alone = !fs.readdirSync(home).some(n => n.endsWith('.md') && n !== path.basename(file));
    let names = [];
    try { names = fs.readdirSync(hand).filter(n => n.endsWith('.md')); } catch { /* no handoffs */ }
    for (const n of names) if (alone || text.includes(`handoffs/${n}`)) moveOut(path.join(hand, n), dir && path.join(dir, 'handoffs'));
    const to = moveOut(file, dir);
    for (const d of [hand, home]) try { fs.rmdirSync(d); } catch { /* another run's files still there */ }
    return to ? `, moved to ${norm(to)}` : ', run file deleted';
  } catch { return ''; }
}

function onStop(input) {
  const sid = input.session_id, reg = loadReg(sid);
  if (!reg) return;
  if (!reg.runFile) {            // "/handyman" was typed but no run file ever appeared: one reminder, then let go
    if (reg.reminded) return;
    saveReg(sid, { ...reg, reminded: true });   // the command stands: the user may answer the brief later
    return block('HANDYMAN: /handyman was called but no run file was written, so nothing is armed. If there is a task: write the run file now (step 1 of the handyman skill: .handyman/<slug>.md with status: active and this session id), then start the work. If you are waiting for the user to answer your questions from the brief, or there is genuinely nothing to run, say so and end your turn.');
  }
  const runRel = relTo(reg.project, reg.runFile);
  const release = msg => { dropReg(sid); emit({ systemMessage: msg }); };
  let run;
  try { run = parseRun(fs.readFileSync(reg.runFile, 'utf8')); } catch { return release(`handyman: run file ${runRel} is gone, loop released without a report`); }
  if (run.session && run.session !== sid) return release(`handyman: ${runRel} now names another session, loop released here`);
  if (reg.parked) { if (run.status === 'blocked') return; unpark(sid, reg); }

  const ledger = entries(run, 'yardstick'), misreads = ledger.filter(i => /false positive/i.test(i)).length;
  const tally = `yardstick changes: ${ledger.length - misreads}${misreads ? `, gate misreads: ${misreads}` : ''}, parked: ${NONE.test(section(run, 'parked')) ? 0 : items(section(run, 'parked')).length || (section(run, 'parked').trim() ? 1 : 0)}`;
  // The audit, run at most once per stop. The user is told when it could not run.
  let seen;
  const unlogged = () => (seen === undefined ? (seen = offRecord(reg, run)) : seen);
  const audit = () => (unlogged() ? `off the record: ${unlogged().length}` : `not audited: ${reg.baseSha ? 'git could not be read' : 'no git baseline'}`);

  if (run.status === 'stopped') return release(`handyman: run stopped, loop released: ${runRel} (${tally}, ${audit()})`);
  // Sleeping is safe only when something will wake the session again. The list holds work in
  // flight, so an entry counts unless its status says it is over.
  const tasks = input.background_tasks, crons = input.session_crons || [];
  const live = t => !!t && !/complet|finish|done|fail|error|kill|stop|cancel|exit/i.test(t.status || '');
  if (run.status === 'waiting' && (!Array.isArray(tasks) || crons.length || tasks.some(live))) return;
  // A running subagent or workflow always returns, so an active run may simply wait for it. A
  // background command might be a server that never exits: that needs an explicit `status: waiting`.
  if (run.status === 'active' && Array.isArray(tasks) && tasks.some(t => live(t) && /^(subagent|workflow)$/.test(t.type))) return;
  const problems = run.status === 'done' ? doneGate(sid, reg, run, unlogged()) : run.status === 'blocked' ? blockedGate(run, unlogged()) : null;
  // A server or watcher the run started outlives the run unless it is stopped. Asked once: the
  // user may want one left running.
  const leftover = Array.isArray(tasks) ? tasks.filter(t => live(t) && !/^(subagent|workflow)$/.test(t.type)) : [];
  if (problems && leftover.length && !reg.leftoverNudged) {
    reg.leftoverNudged = true;
    problems.push(`Background commands are still running (${leftover.slice(0, 5).map(t => t.id || '?').join(', ')}). Stop the ones this run started and no longer needs, by their id (TaskStop), then check that the port or process is gone: a stopped task can leave its child running (the server under npm start), which you stop by its PID. One the user wants left running: say so in the Report. This is asked once.`);
  }
  if (problems && !problems.length) {
    fs.rmSync(baseFile(reg.runFile), { force: true });   // audited and clean: a run picked up by a new /handyman starts from a fresh baseline
    const msg = `handyman: ${run.status}: ${runRel} (${tally}, blocked stops: ${reg.stops || 0}${unlogged() ? '' : `, ${audit()}`})`;
    if (run.status === 'done') return release(`${msg}${archive(reg)}`);
    // Blocked waits on the user: the session keeps the run, quiet, until their answer picks it back up.
    saveReg(sid, { ...reg, parked: true });
    return emit({ systemMessage: `${msg}. It carries on when you answer what it parked; /handyman-stop ends it.` });
  }

  reg.stops = (reg.stops || 0) + 1;
  saveReg(sid, reg);
  if (reg.stops > run.maxStops) {
    setStatus(reg.runFile, 'stopped');   // not "active" (an edit of the file would re-arm it) and not an unaudited "done"
    return release(`handyman: stop budget of ${run.maxStops} spent, loop released while the status was "${run.status}", now stopped: ${runRel} (${tally}, ${audit()})`);
  }

  let reason;
  if (problems) reason = `HANDYMAN: not ${run.status} yet: ${runRel}\n- ${problems.join('\n- ')}\nFix these, then end your turn again with the full Report as your final message.`;
  else if (run.status === 'waiting') reason = `HANDYMAN: status is waiting but nothing is pending (no running background task or subagent), so nothing would ever wake you. Start the wait properly (a background command that exits when the condition changes) or set status: active and continue: ${runRel}`;
  else if (run.status === 'active') reason = continueMsg(runRel, reg.stops, run.maxStops);
  else reason = `HANDYMAN: status "${run.status}" in ${runRel} is not one of ${STATUSES}. Fix the frontmatter.\n${continueMsg(runRel, reg.stops, run.maxStops)}`;
  if (reg.stops === run.maxStops) reason += '\nLAST CALL: the stop budget is spent. Whatever the state, write "## Report" honestly now and set status: blocked. Your next stop goes through regardless.';
  block(reason);
}

// ------------------------------------------- UserPromptSubmit / SessionStart / SessionEnd

const KILL = /^\s*(?:\/(?:handyman:)?handyman-stop\b|(?:(?:ok|okay|hey|please|pls)[,.!]?\s+){0,2}(?:stop|cancel|abort|end|kill|call\s+off)\s+(?:the\s+|this\s+)?handyman\b|handyman[,:]?\s+(?:stop|off)\b)/i;

const CLEANUP = /^\s*\/(?:handyman:)?handyman-cleanup(\s|$)/i;

function onPrompt(input) {
  const sid = input.session_id, prompt = String(input.prompt || ''), reg = loadReg(sid);
  // A typed /handyman-cleanup opens the reviewer until the user's next message.
  if (CLEANUP.test(prompt)) mark(sid, 'cleanup'); else fs.rmSync(markFile(sid, 'cleanup'), { force: true });
  if (KILL.test(prompt)) {
    if (!reg) return;
    dropReg(sid);
    if (!reg.runFile) return;
    setStatus(reg.runFile, 'stopped');
    return emit({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: `HANDYMAN DISARMED by the user: ${relTo(reg.project, reg.runFile)} is now status: stopped and the loop is released. Do not continue the run.` } });
  }
  if (/^\s*\/(handyman:)?handyman(\s|$)/i.test(prompt) && standing(sid, reg)) return;
  if (!reg || !reg.runFile) return;
  let run;
  try { run = parseRun(fs.readFileSync(reg.runFile, 'utf8')); } catch { return; }
  const runRel = relTo(reg.project, reg.runFile);
  // This message may be the answer a blocked run waits for. Claude judges that; the hook names the run.
  if (reg.parked) return run.status === 'blocked' && run.session === sid ? emit({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: `HANDYMAN: ${runRel} is blocked on the user's answers. If this message answers what it parked, or says to carry on, set its status: active and continue the run; otherwise leave it.` } }) : undefined;
  // A message during a run (often after Esc) does not end it: say so where the user will see it.
  if (LIVE.has(run.status)) emit({ systemMessage: `handyman: run still active (${runRel}): it carries on after this message. /handyman-stop ends it.` });
}

// /clear ends the run. Some versions keep the session id across it (SessionStart sees the
// registry), others end the old session first (SessionEnd does): both are handled.
function clearRun(sid, reg) {
  dropReg(sid);
  try { if (LIVE.has(parseRun(fs.readFileSync(reg.runFile, 'utf8')).status)) setStatus(reg.runFile, 'stopped'); } catch { /* file gone */ }
}

function onSessionStart(input) {
  const sid = input.session_id, reg = loadReg(sid);
  if (!reg || !reg.runFile) return;
  let run;
  try { run = parseRun(fs.readFileSync(reg.runFile, 'utf8')); } catch { return dropReg(sid); }
  if (!LIVE.has(run.status)) { if (input.source === 'clear') dropReg(sid); return; }   // a run waiting blocked lets go too
  const runRel = relTo(reg.project, reg.runFile);
  if (input.source === 'clear') {
    clearRun(sid, reg);
    return emit({ systemMessage: `handyman: /clear released the run: ${runRel} is now status: stopped (resume with /handyman resume ${runRel})` });
  }
  emit({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: digest(runRel, run.status, reg.baseSha) + (input.source === 'compact' ? skillTail() : '') } });
}

// Claude Code lets the model load /handyman only when the user's message names it, mid-message
// too: that load is the user's command, as much as one typed at the start of a message.
function onPostTool(input) {
  const skill = String((input.tool_input || {}).skill || '');
  if (/^(handyman:)?handyman$/.test(skill)) standing(input.session_id, loadReg(input.session_id));
  else if (/^(handyman:)?handyman-cleanup$/.test(skill)) mark(input.session_id, 'cleanup');
}

function onSessionEnd(input) {
  const reg = input.reason === 'clear' && loadReg(input.session_id);
  if (reg && reg.runFile) clearRun(input.session_id, reg);
}

// --------------------------------------------------------------------- main

const HANDLERS = { PreToolUse: onPreTool, PostToolUse: onPostTool, Stop: onStop, UserPromptSubmit: onPrompt, SessionStart: onSessionStart, SessionEnd: onSessionEnd };

if (require.main === module) {
  let raw = '';
  process.stdin.setEncoding('utf8').on('data', d => { raw += d; }).on('end', () => {
    try {
      const input = JSON.parse(raw);
      const handler = HANDLERS[input.hook_event_name];
      if (handler && /^[\w-]{1,128}$/.test(input.session_id || '')) handler(input);
    } catch (e) {
      try { emit({ systemMessage: `handyman hook error (ignored, nothing was blocked): ${e.message}` }); } catch { /* nothing left to do */ }
    }
  });
}

module.exports = { parseRun, judgeEdit, judgeCommand, segments, digest, skillTail };
