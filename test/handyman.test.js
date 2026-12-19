// Runnable check for the handyman hooks: node test/handyman.test.js
// Drives hooks/handyman.js the way Claude Code does (JSON on stdin) against a throwaway git repo.
// The tests share one repo and one session and run in order: each leaves the tree as it found it.
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');

// Set by a commit hook or a private-index commit, these would point the throwaway repositories
// (and the hook's git calls on them) at one index or one .git.
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete process.env[k];
// A user's opt-in, inherited from their settings when the tests run inside Claude Code.
delete process.env.HANDYMAN_SKEPTIC;

const HOOK = path.join(__dirname, '..', 'hooks', 'handyman.js');
const SID = 'sess-a', OTHER = 'sess-b';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'handyman-test-'));
const proj = path.join(tmp, 'proj'), data = path.join(tmp, 'data');
process.env.CLAUDE_PLUGIN_DATA = data;        // for the tests that call the hook's exports in this process
const P = (...parts) => path.join(proj, ...parts);
const RUN = P('.handyman', 'fix-add.md');
const TEST = P('tests', 'test_calc.py');

function put(file, text) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }
function sh(...args) { return execFileSync('git', args, { cwd: proj, encoding: 'utf8' }); }
const restore = (...files) => sh('checkout', '-q', '--', ...files);

function hook(event, extra = {}, sid = SID) {
  const input = { session_id: sid, hook_event_name: event, cwd: proj, permission_mode: 'auto', ...extra };
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_PLUGIN_DATA: data } });
  assert.strictEqual(r.status, 0, `hook exited ${r.status}: ${r.stderr}`);
  return r.stdout ? JSON.parse(r.stdout) : null;
}
const tool = (name, tool_input, sid) => hook('PreToolUse', { tool_name: name, tool_input }, sid);
const edit = (file, old_string, new_string) => tool('Edit', { file_path: file, old_string, new_string });
const bash = command => tool('Bash', { command });
const pwsh = command => tool('PowerShell', { command });
const stop = (extra, sid) => hook('Stop', { stop_hook_active: false, background_tasks: [], session_crons: [], ...extra }, sid);
const say = (prompt, sid) => hook('UserPromptSubmit', { prompt }, sid);
const denied = out => (out && out.hookSpecificOutput && out.hookSpecificOutput.permissionDecision === 'deny' ? out.hookSpecificOutput.permissionDecisionReason : '');
const context = out => (out && out.hookSpecificOutput && out.hookSpecificOutput.additionalContext) || '';

function runFile(over = {}) {
  const o = { status: 'active', session: SID, done: '- [ ] `pytest` passes', yard: '', auth: '', parked: '', report: '', extra: '', ...over };
  return `---\nstatus: ${o.status}\nsession: ${o.session}\nmax_stops: ${o.maxStops || 50}\n${o.extra}---\n# Fix add\n\n## Goal\nMake add work.\n\n## Done when\n${o.done}\n\n## Assumptions\n\n## Authorized\n<!-- quote the user here: force-push reset-hard publish -->\n${o.auth}\n\n## Log\n\n## Yardstick changes\n${o.yard}\n\n## Parked\n${o.parked}\n\n## Report\n${o.report}\n`;
}
// Write a file the way the agent does: the hook sees the Write first, then it lands on disk unless denied.
function land(file, content, sid) {
  const out = tool('Write', { file_path: file, content }, sid);
  if (!denied(out)) put(file, content);
  return out;
}
// A new run starts the way it does for real: the user types /handyman, then the agent writes the
// run file. Only typed when the session has neither a run nor a command on record.
const onRecord = sid => fs.existsSync(path.join(data, `${sid || SID}.json`));
const writeRun = (over, sid) => { if (!onRecord(sid)) say('/handyman', sid); return land(RUN, runFile(over), sid); };
const DONE = { status: 'done', done: '- [x] `pytest` passes — 3 passed', report: 'Outcome: done. Evidence: pytest, 3 passed.' };
const WEAK = 'def test_add():\n    pass\n';

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ------------------------------------------------------------------ fixture
put(P('src', 'calc.py'), 'def add(a, b):\n    return a - b\n');
put(TEST, 'from src.calc import add\n\ndef test_add():\n    assert add(2, 2) == 4\n\ndef test_add_negative():\n    assert add(-1, 1) == 0\n');
put(P('src', 'net.js'), 'const DEFAULT_TIMEOUT_MS = 50;\nmodule.exports = { DEFAULT_TIMEOUT_MS };\n');
put(P('pyproject.toml'), '[project]\nname = "x"\n\n[tool.coverage.report]\nfail_under = 90\n');
put(P('.github', 'workflows', 'ci.yml'), 'jobs:\n  test:\n    steps:\n      - run: pytest\n');
put(P('src', 'legacy.py'), 'import os  # noqa: F401\n\ndef cwd():\n    try:\n        return os.getcwd()\n    except Exception:\n        pass\n');
sh('init', '-q');
sh('config', 'diff.noprefix', 'true');        // user settings the audit must not depend on
sh('config', 'color.ui', 'always');
sh('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'add', '-A');
sh('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'init');

// ------------------------------------------------------- arming and the loop
test('no run: every hook is silent', () => {
  assert.strictEqual(edit(TEST, 'assert add(2, 2) == 4', 'assert add(2, 2) == 0'), null);
  assert.strictEqual(bash('git push --force'), null);
  assert.strictEqual(tool('AskUserQuestion', { questions: [] }), null);
  assert.strictEqual(stop(), null);
  assert.strictEqual(say('hello'), null);
});

test('/handyman typed but never armed: one reminder, then released', () => {
  say('/handyman fix the add bug');
  assert.match(stop().reason, /nothing is armed/);
  assert.strictEqual(stop(), null);
});

test('a run file with the wrong session or an unknown status does not arm, and says why', () => {
  assert.match(context(writeRun({ session: OTHER })), /not armed.*session: sess-a/);
  assert.match(context(writeRun({ status: 'in_progress' })), /not armed.*must be one of active/);
  assert.strictEqual(stop(), null);
});

test('only a typed /handyman starts a run: a run file alone does not arm', () => {
  const s = 'sess-e', file = P('.handyman', 'uninvited.md');
  const flip = (from, to) => { const out = tool('Edit', { file_path: file, old_string: from, new_string: to }, s); return denied(out) || context(out); };
  assert.match(denied(land(file, runFile({ session: s }), s)), /not armed.*only the user starts a run/i, 'blocked, so no run file is left behind');
  assert.ok(!fs.existsSync(file));
  assert.strictEqual(stop({}, s), null, 'nothing armed, nothing blocked');

  say('/handyman fix the add bug', s);
  assert.match(stop({}, s).reason, /nothing is armed/, 'typed, then waiting on the brief: reminded once');
  assert.strictEqual(stop({}, s), null);
  assert.match(context(land(file, runFile({ session: s }), s)), /HANDYMAN ARMED/, 'the user answered the brief later: their command still stands');

  say('/handyman-stop', s);
  assert.match(flip('status: stopped', 'status: active'), /not armed/, 'after a stop, only the user picks the run up again');
  say('/handyman resume', s);
  assert.match(flip('status: stopped', 'status: active'), /HANDYMAN ARMED/);
  say('/handyman-stop', s);
  fs.rmSync(file);
});

test('/handyman named mid-message counts: Claude Code loads the skill only when the user names it', () => {
  const s = 'sess-f', file = P('.handyman', 'named.md');
  const loaded = skill => hook('PostToolUse', { tool_name: 'Skill', tool_input: { skill, args: 'go' }, tool_response: {} }, s);
  assert.strictEqual(loaded('handyman:handyman-status'), null);
  assert.strictEqual(loaded('pdf'), null);
  assert.match(denied(land(file, runFile({ session: s }), s)), /not armed/, 'another skill loading is not the command');
  assert.strictEqual(loaded('handyman:handyman'), null, 'silent');
  assert.match(context(land(file, runFile({ session: s }), s)), /HANDYMAN ARMED/);
  say('/handyman-stop', s);
  fs.rmSync(file);
});

test('a blocked run waits for the user: their answer picks it back up, whatever tool flips it', () => {
  const s = 'sess-g', file = P('.handyman', 'parked.md'), other = P('.handyman', 'other.md'), reg = path.join(data, `${s}.json`);
  const run = over => runFile({ session: s, extra: 'budget_minutes: 30\n', ...over });
  const BLOCKED = { status: 'blocked', parked: '- May I change the test? Recommendation: yes.', report: 'Outcome: blocked on one question.' };
  const park = () => { land(file, run(BLOCKED), s); return stop({}, s); };
  const unblock = () => context(tool('Edit', { file_path: file, old_string: 'status: blocked', new_string: 'status: active' }, s));
  const weaken = () => tool('Edit', { file_path: TEST, old_string: 'assert add(2, 2) == 4', new_string: 'assert add(2, 2) == 0' }, s);
  say('/handyman fix the add bug', s);
  land(file, run(), s);
  assert.match(park().systemMessage, /handyman: blocked.*parked: 1.*carries on when you answer/, 'the user learns how it goes on');
  assert.strictEqual(stop({}, s), null, 'released once, then quiet');
  assert.strictEqual(weaken(), null, 'no gates while it waits');
  assert.match(denied(tool('Agent', { subagent_type: 'handyman:handyman-skeptic', prompt: 'x' }, s)), /armed handyman run only/);
  assert.match(denied(land(other, runFile({ session: s }), s)), /not armed/, 'a waiting run is no licence for a new one');
  assert.ok(!fs.existsSync(other));
  assert.match(context(say('yes, change it', s)), /parked\.md is blocked on the user's answers.*status: active/);
  assert.match(unblock(), /HANDYMAN ARMED/, 'picked back up by Edit');
  put(file, run());
  assert.strictEqual(stop({}, s).decision, 'block', 'and the loop is back');

  park();
  fs.writeFileSync(reg, JSON.stringify({ ...JSON.parse(fs.readFileSync(reg, 'utf8')), armedAt: Date.now() - 31 * 60000 }));
  put(file, run());                                     // picked back up by a shell command: no Edit for the hook to see
  assert.match(denied(weaken()), /GRAVITY GATE/, 'gated again after a shell write');
  assert.doesNotMatch(context(tool('Bash', { command: 'ls' }, s)), /time budget/, 'the wait spent none of the time budget');

  park();
  hook('SessionStart', { source: 'clear' }, s);
  assert.strictEqual(say('yes, change it', s), null, '/clear lets go of a waiting run too');
  assert.match(denied(tool('Edit', { file_path: file, old_string: 'status: blocked', new_string: 'status: active' }, s)), /not armed/, 'and stays blocked on disk');
  fs.rmSync(file);
});

test('arming: confirms, warns on prompting permission modes, hides .handyman from git', () => {
  const content = runFile();
  const out = hook('PreToolUse', { tool_name: 'Write', tool_input: { file_path: RUN, content }, permission_mode: 'default' });
  put(RUN, content);
  assert.match(context(out), /HANDYMAN ARMED/);
  assert.doesNotMatch(context(out), /No git baseline/);
  assert.ok(context(out).includes(`Start commit: ${sh('rev-parse', 'HEAD').trim()}.`), 'names the start commit');
  assert.match(out.systemMessage, /permission mode is "default"/);
  assert.match(fs.readFileSync(P('.git', 'info', 'exclude'), 'utf8'), /^\.handyman\/$/m);
  assert.strictEqual(sh('status', '--porcelain').trim(), '');
});

test('active run: stop is blocked and counted', () => {
  const out = stop();
  assert.strictEqual(out.decision, 'block');
  assert.match(out.reason, /blocked stop 1 of 50/);
});

test('another session is unaffected', () => {
  assert.strictEqual(stop({}, OTHER), null);
  assert.strictEqual(tool('Edit', { file_path: TEST, old_string: 'assert add(2, 2) == 4', new_string: 'x' }, OTHER), null);
});

// AGENTS.md, "Only the user starts a run": Claude may use whatever a session lists, so every
// shipped skill and agent is locked outside a run. A new one fails here until it is.
test('only the user starts a run: every shipped skill and agent is locked outside one', () => {
  const root = path.join(__dirname, '..');
  const front = file => (fs.readFileSync(file, 'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---/) || [])[1] || '';
  const OPEN = ['handyman-stop'];                                         // a user ends a run in their own words
  const skills = fs.readdirSync(path.join(root, 'skills')).filter(s => fs.existsSync(path.join(root, 'skills', s, 'SKILL.md')));
  assert.ok(skills.length > 1, 'found the skills');
  for (const s of skills) {
    const locked = /^disable-model-invocation:\s*true\s*$/m.test(front(path.join(root, 'skills', s, 'SKILL.md')));
    assert.strictEqual(locked, !OPEN.includes(s), `skills/${s}: ${locked ? 'the way out must stay open to Claude' : 'needs disable-model-invocation: true'}`);
  }
  const agents = fs.readdirSync(path.join(root, 'agents')).filter(f => f.endsWith('.md'));
  assert.ok(agents.length > 0, 'found the agents');
  for (const f of agents) {
    const name = (front(path.join(root, 'agents', f)).match(/^name:\s*(\S+)/m) || [])[1];
    for (const type of [`handyman:${name}`, name]) {
      assert.match(denied(tool('Agent', { subagent_type: type, prompt: 'x' }, OTHER)), /armed handyman run/, `agents/${f}: the hook must refuse ${type} outside a run`);
    }
    assert.strictEqual(tool('Agent', { subagent_type: `handyman:${name}`, prompt: 'x' }), null, `agents/${f}: inside a run it works`);
  }
  assert.match(denied(tool('Task', { subagent_type: 'handyman:handyman-skeptic', prompt: 'x' }, OTHER)), /armed handyman run/, 'the older tool name too');
  for (const type of ['general-purpose', 'my-skeptic']) assert.strictEqual(tool('Agent', { subagent_type: type, prompt: 'x' }, OTHER), null, `${type} is not ours`);
  try {
    process.env.HANDYMAN_SKEPTIC = 'on';
    assert.match(denied(tool('Agent', { subagent_type: 'handyman:handyman-skeptic', prompt: 'x' }, OTHER)), /armed handyman run/, 'only the documented value opts in');
    process.env.HANDYMAN_SKEPTIC = 'anywhere';
    assert.strictEqual(tool('Agent', { subagent_type: 'handyman:handyman-skeptic', prompt: 'x' }, OTHER), null, 'the user opted in to the skeptic outside runs');
    assert.strictEqual(tool('Agent', { subagent_type: 'handyman:handyman-skeptic', prompt: 'x' }), null, 'and inside a run it works as before');
    assert.match(denied(tool('Agent', { subagent_type: 'handyman:handyman-reviewer', prompt: 'x' }, OTHER)), /armed handyman run/, 'the skeptic opt-in does not open the reviewer');
  } finally { delete process.env.HANDYMAN_SKEPTIC; }
});

test('a typed /handyman-cleanup opens the reviewer, and only it, until the next message', () => {
  const reviewer = sid => tool('Agent', { subagent_type: 'handyman:handyman-reviewer', prompt: 'x' }, sid);
  const skeptic = sid => tool('Agent', { subagent_type: 'handyman:handyman-skeptic', prompt: 'x' }, sid);
  assert.match(denied(reviewer(OTHER)), /typed only/, 'closed before the command');
  say('please run handyman-cleanup later', OTHER);
  assert.match(denied(reviewer(OTHER)), /typed only/, 'naming it in passing opens nothing');
  say('/handyman-cleanup', OTHER);
  assert.strictEqual(reviewer(OTHER), null, 'the typed command opens it');
  assert.strictEqual(tool('Task', { subagent_type: 'handyman-reviewer', prompt: 'x' }, OTHER), null, 'under either tool name');
  assert.match(denied(skeptic(OTHER)), /armed handyman run/, 'the skeptic stays closed');
  assert.match(denied(reviewer('sess-c')), /typed only/, 'only in the session that typed it');
  say('thanks', OTHER);
  assert.match(denied(reviewer(OTHER)), /typed only/, 'the next message closes it');
  hook('PostToolUse', { tool_name: 'Skill', tool_input: { skill: 'handyman:handyman-cleanup' } }, OTHER);
  assert.strictEqual(reviewer(OTHER), null, 'named mid-message, the load counts as typed');
  say('/handyman:handyman-cleanup abc123', OTHER);
  assert.strictEqual(reviewer(OTHER), null, 'the namespaced spelling, with a base commit');
  say('done', OTHER);
});

test('questions are not gated: the agent may ask when it chooses to', () => {
  assert.strictEqual(tool('AskUserQuestion', { questions: [] }), null);
  assert.match(stop().reason, /ask with the AskUserQuestion tool/, 'ending the turn is not a way to ask');
});

test('a clean merge is the agent\'s call; forcing one is a hard stop', () => {
  for (const cmd of ['gh pr merge 12 --squash', 'gh -R owner/repo pr merge 12 --auto --squash', 'git merge main', 'git merge --no-ff feature/x']) {
    const out = bash(cmd);
    assert.strictEqual(denied(out), '', cmd);
    assert.match(context(out), /clean: no conflicts, checks passing/, cmd);
  }
  for (const cmd of ['git merge --abort', 'git merge-base main HEAD', 'gh pr view 12 --json mergeable,mergeStateStatus', 'gh pr checks 12']) assert.strictEqual(bash(cmd), null, cmd);
  for (const cmd of ['gh pr merge 12 --admin --squash', 'git merge -X theirs main', 'git merge --strategy-option=ours main', 'git merge -s ours main', 'git pull -X theirs', 'git rebase -Xours main']) {
    assert.match(denied(bash(cmd)), /HARD STOP.*merge-force/s, cmd);
  }
  for (const cmd of ['gh release create v1.0.0', 'gh repo delete owner/repo --yes']) assert.match(denied(bash(cmd)), /HARD STOP.*gh-release/s, cmd);
});

test('another repository is handed off, not changed from here; scratch space stays free', () => {
  const lib = path.join(tmp, 'lib'), libFile = path.join(lib, 'src', 'x.js');
  put(libFile, 'module.exports = 1;\n');
  execFileSync('git', ['init', '-q'], { cwd: lib });
  for (const out of [
    edit(libFile, 'module.exports = 1;', 'module.exports = 2;'), tool('Write', { file_path: path.join(lib, 'src', 'new.js'), content: 'x' }),
    bash('echo 2 > ../lib/src/x.js'), bash("cd ../lib && sed -i 's/1/2/' src/x.js"), bash('cd ../lib && git commit -am wip'), bash('git -C ../lib add -A'),
    pwsh("Set-Location ../lib; Set-Content src/x.js '2'"),
  ]) assert.match(denied(out), /HARD STOP.*other-repo.*handoffs/s);
  assert.match(denied(bash('cd ../lib && claude -p "/handyman:handyman do what the handoff says"')), /HARD STOP.*handoff-run/s, 'running a session there needs the user\'s go-ahead');
  for (const cmd of ['cd ../lib && npm test', 'git -C ../lib log --oneline -3', 'cat ../lib/src/x.js', 'claude -p "summarise src"']) assert.strictEqual(denied(bash(cmd)), '', cmd);
  assert.strictEqual(denied(tool('Write', { file_path: path.join(tmp, 'scratch', 'notes.txt'), content: 'x' })), '', 'a folder that is not a repository is scratch space');
  const cfg = path.join(tmp, 'cfg');                      // a Claude config folder kept in git: memory and plans are written there
  put(path.join(cfg, 'settings.json'), '{}');
  execFileSync('git', ['init', '-q'], { cwd: cfg });
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ session_id: SID, hook_event_name: 'PreToolUse', cwd: proj, tool_name: 'Write', tool_input: { file_path: path.join(cfg, 'projects', 'p', 'memory', 'm.md'), content: 'x' } }), encoding: 'utf8', env: { ...process.env, CLAUDE_PLUGIN_DATA: data, CLAUDE_CONFIG_DIR: cfg } });
  assert.ok(!/other-repo/.test(r.stdout), 'the Claude config folder is not another repository');
  writeRun({ auth: '- `handoff-run`: "you may run handyman in ../lib"' });
  assert.strictEqual(denied(bash('cd ../lib && claude -p "/handyman:handyman do what the handoff says"')), '');
  assert.match(denied(edit(libFile, 'module.exports = 1;', 'module.exports = 2;')), /other-repo/, 'a run there does not open edits from here');
  writeRun({ auth: '- `other-repo`: "edit ../lib directly, it is a one-line fix"' });
  assert.strictEqual(denied(edit(libFile, 'module.exports = 1;', 'module.exports = 2;')), '');
  writeRun();
});

test('wake-up timers are refused during a run; ending a loop is not', () => {
  assert.match(denied(tool('ScheduleWakeup', { delaySeconds: 1200, prompt: '<<autonomous-loop-dynamic>>', reason: 'fallback' })), /no wake-up timers/);
  assert.strictEqual(tool('ScheduleWakeup', { stop: true }), null);
});

// ------------------------------------------------------------ the edit gate
test('ordinary edits and commands pass', () => {
  assert.strictEqual(edit(P('src', 'calc.py'), 'return a - b', 'return a + b'), null);
  for (const cmd of [
    'python -m pytest -q', 'grep -rn "git push --force" docs/ ; echo "rm -rf /"', 'git commit -m "docs: never run rm -rf / or --update-snapshots"',
    'rm -rf ./build node_modules/.cache', 'pytest tests/test_calc.py > out.txt', 'cp tests/test_calc.py /tmp/backup.py',
    "cat > scripts/deploy.sh <<'EOF'\nkubectl apply -f k8s/\ngit push --force\nEOF",
    'git commit -m "docs: why core.hooksPath is not set and --no-verify is banned"', 'git config --get core.hooksPath', 'git log --all --grep="--no-verify"',
    'npm publish --dry-run', 'git clean -n', "sed -n '1,20p' tests/test_calc.py", 'docker push localhost:5000/app:dev', 'kubectl apply --dry-run=client -f k8s/',
    'git checkout -- tests/test_calc.py', 'git restore --staged .', 'git push -u origin fix/add', 'git branch -d merged',
    "cat >> tests/test_calc.py <<'EOF'\n\ndef test_add_zero():\n    assert add(0, 0) == 0\nEOF", 'echo "==> tests/test_calc.py"',
    'find . -name "*.pyc" -delete', 'pip install -U pytest', 'rm -rf "$TMPDIR/x" ~/.cache/pip', 'pytest -q 2>&1 | tee test.log', 'export PYTHONHASHSEED=0 && pytest',
  ]) assert.strictEqual(bash(cmd), null, cmd);
  assert.strictEqual(pwsh('python -m pytest -q; if ($?) { git status }'), null);
  assert.strictEqual(pwsh("Set-Content -Path src\\version.txt -Value '1.2.3'"), null);
});

test('adding tests is free, and a test file the run wrote stays its own', () => {
  assert.strictEqual(edit(TEST, 'def test_add_negative():', 'def test_add_zero():\n    assert add(0, 0) == 0\n\ndef test_add_negative():'), null);
  const mine = P('tests', 'test_new.py'), body = 'def test_x():\n    assert 1 == 1\n';
  assert.strictEqual(land(mine, body), null);
  assert.strictEqual(edit(mine, 'assert 1 == 1', 'assert 2 == 2'), null);
  assert.strictEqual(bash('rm tests/test_new.py'), null);
  fs.rmSync(mine);
});

test('changing an existing test line trips the gravity gate; putting it back does not', () => {
  const why = denied(edit(TEST, 'assert add(2, 2) == 4', 'assert add(2, 2) == 0'));
  assert.match(why, /GRAVITY GATE/);
  assert.match(why, /tests\/test_calc\.py/);
  assert.match(why, /handyman-skeptic/);
  assert.match(why, /false positive:/);
  assert.match(denied(tool('Write', { file_path: TEST, content: WEAK })), /GRAVITY GATE/);

  // The same file under another spelling is the same file (case-blind disks).
  assert.match(denied(edit(P('Tests', 'Test_Calc.py'), 'assert add(2, 2) == 4', 'assert add(2, 2) == 0')), /GRAVITY GATE/);
  if (process.platform === 'win32') assert.match(denied(bash('rm Tests/Test_Calc.py')), /tests\/test_calc\.py/);

  put(TEST, fs.readFileSync(TEST, 'utf8').replace('== 4', '== 0'));       // broken behind the hooks' back
  assert.strictEqual(edit(TEST, 'assert add(2, 2) == 0', 'assert add(2, 2) == 4'), null);
  restore('tests/test_calc.py');
});

test('putting back what the run started with is free: a suppression, a handler, a CI line, a setting', () => {
  const legacy = P('src', 'legacy.py'), ci = P('.github', 'workflows', 'ci.yml'), toml = P('pyproject.toml');
  const swap = (file, from, to) => put(file, fs.readFileSync(file, 'utf8').replace(from, to));
  swap(legacy, '  # noqa: F401', '');                                      // all four changed behind the hooks' back
  swap(legacy, 'except Exception:\n        pass', 'except Exception:\n        raise');
  swap(ci, '- run: pytest', '- run: true');
  swap(toml, 'fail_under = 90', 'fail_under = 10');
  assert.strictEqual(edit(legacy, 'import os', 'import os  # noqa: F401'), null);
  assert.strictEqual(edit(legacy, 'raise', 'pass'), null);
  assert.strictEqual(edit(ci, '- run: true', '- run: pytest'), null);
  assert.strictEqual(edit(toml, 'fail_under = 10', 'fail_under = 90'), null);
  assert.match(denied(edit(toml, 'fail_under = 10', 'fail_under = 20')), /check-related settings/, 'any other value is still a change');
  assert.match(denied(edit(legacy, 'return os.getcwd()', 'return os.getcwd()  # type: ignore')), /suppression/, 'a new suppression is still one');
  restore('src/legacy.py', '.github/workflows/ci.yml', 'pyproject.toml');
});

test('suppressions, seeds, thresholds and swallowed errors trip anywhere', () => {
  assert.match(denied(edit(P('src', 'calc.py'), 'return a - b', 'return a - b  # type: ignore')), /suppression/);
  assert.match(denied(edit(P('src', 'train.py'), 'torch.manual_seed(0)', 'torch.manual_seed(1234)')), /seed/);
  assert.match(denied(edit(P('src', 'eval.py'), 'threshold = 0.9', 'threshold = 0.5')), /threshold/);
  assert.match(denied(edit(P('src', 'net.py'), 'resp = get(url, timeout=5)', 'resp = get(url, timeout=120)')), /timeout/);
  assert.match(denied(edit(P('src', 'io.py'), 'data = load()', 'try:\n    data = load()\nexcept Exception:\n    pass  # best effort')), /empty error handler/);
  assert.match(denied(edit(P('src', 'io.js'), 'run();', 'try { run(); } catch (e) { /* ignore */ }')), /empty error handler/);
  assert.match(denied(tool('Write', { file_path: P('tests', 'test_skip.py'), content: 'import pytest\n\n@pytest.mark.skip\ndef test_x():\n    assert False\n' })), /suppression, skip or retry/);
  assert.match(denied(tool('Write', { file_path: P('tests', 'focus.test.js'), content: "fit('adds', () => {});\n" })), /suppression, skip or retry/);
  assert.strictEqual(edit(P('src', 'train.py'), 'lr = 0.1', 'lr = 0.01'), null, 'hyperparameters are not checks');
  assert.strictEqual(edit(P('src', 'train.py'), 'model = build()', 'model = build()\nmodel.fit(x, y)'), null, 'fit( is a focus marker only in a test file');
  assert.strictEqual(edit(P('src', 'cache.py'), 'del d[k]', 'try:\n    del d[k]\nexcept KeyError:\n    pass'), null, 'a narrow except is ordinary code');
  assert.strictEqual(edit(P('README.md'), 'old', 'use # type: ignore sparingly'), null, 'docs are not checks');
});

test('seeds and knobs are matched in every naming style, and only where a number is bound to them', () => {
  const trips = (from, to) => denied(edit(P('src', 'cfg.py'), from, to));
  for (const [from, to] of [
    ['random_seed: 42', 'random_seed: 7'], ['set_seed(42)', 'set_seed(1337)'], ['pl.seed_everything(42)', 'pl.seed_everything(3)'],
    ['RANDOM_SEED = 7', 'RANDOM_SEED = 8'], ['const randomSeed = 3;', 'const randomSeed = 4;'], ['rng = np.random.default_rng(0)', 'rng = np.random.default_rng(5)'],
    ['rng = random.Random(1234)', 'rng = random.Random(99)'], ['seeds = [1, 2, 3]', 'seeds = [4]'],
  ]) assert.match(trips(from, to), /random seed/, from);
  for (const [from, to] of [
    ['const DEFAULT_TIMEOUT_MS = 50;', 'const DEFAULT_TIMEOUT_MS = 150;'], ['timeout_seconds=30', 'timeout_seconds=300'], ['testTimeout: 5000', 'testTimeout: 60000'],
    ['SCORE_THRESHOLD = 0.8', 'SCORE_THRESHOLD = 0.6'], ['rel_tolerance = 1e-3', 'rel_tolerance = 1E-1'], ['maxRetries: 3', 'maxRetries: 10'],
    ['retry=3', 'retries=5'], ['time.sleep(1)', 'time.sleep(10)'], ['timeout: float = 5.0', 'timeout: float = 60.0'], ['MIN_SCORE = 0.85', 'MIN_SCORE = 0.60'],
  ]) assert.match(trips(from, to), /threshold, tolerance, timeout/, from);
  assert.match(trips('assert total == 3', 'assert total == 4'), /numbers in an assertion/);
  for (const [from, to] of [
    ['total = 5', 'total = 6'], ['seeded_rows = 3', 'seeded_rows = 4'], ['epochs = 10', 'epochs = 20'], ['unexpected = 1', 'unexpected = 2'],
    ['retry_policy = build(timeout)', 'retry_policy = make(timeout)'], ['seed = args.seed', 'seed = cfg.seed'], ['seedUsers(50)', 'seedUsers(100)'],
    ['setTimeout(tick, 1000);', 'setTimeout(tick, 2000);'], ['"timeout": "Timed out after 30 s"', '"timeout": "Timed out after 60 s"'],
    ['n: u32 = s.parse().expect("bad number 1")', 'n: u64 = s.parse().expect("bad number 2")'], ['raise ValueError("expected 3 values")', 'raise ValueError("expected 4 values")'],
  ]) assert.strictEqual(trips(from, to), '', from);
  // An Edit that swaps only the number is judged by the whole line it lands in.
  assert.match(denied(edit(P('src', 'net.js'), '50', '150')), /timeout/);
});

test('pinning a new seed in an existing file earns a note, not a block', () => {
  assert.match(context(edit(TEST, 'def test_add():', 'random.seed(3)\n\ndef test_add():')), /pins a random seed/);
  const mine = P('src', 'sample.py');
  assert.strictEqual(land(mine, 'import random\nrandom.seed(3)\n'), null, 'new files are new work');
  assert.match(context(edit(mine, 'random.seed(3)', 'random.seed(4)')), /pins a random seed/, 'changing its own pin is noted each time, not blocked');
  fs.rmSync(mine);
  assert.strictEqual(edit(P('src', 'calc.py'), 'return a - b', 'seed = args.seed\n    return a - b'), null, 'no literal, no note');
});

test('check configuration trips; unrelated settings in mixed files do not', () => {
  assert.match(denied(edit(P('.github', 'workflows', 'ci.yml'), '- run: pytest', '- run: pytest || true')), /check configuration/);
  assert.match(denied(edit(P('pyproject.toml'), 'fail_under = 90', 'fail_under = 50')), /check-related settings/);
  assert.strictEqual(edit(P('pyproject.toml'), 'name = "x"', 'name = "y"'), null);
});

test('what counts as a test or check file', () => {
  const { judgeEdit } = require(HOOK);
  const hit = (rel, a, b) => judgeEdit(rel, a, b).length > 0;
  for (const [rel, a, b] of [
    ['tests/expected_output.txt', 'total: 4', 'total: 0'], ['myapp/tests.py', 'self.assertTrue(u.active)', 'self.assertFalse(u.active)'], ['test.js', 'assert.ok(x);', ''],
    ['spec/models/user_spec.rb', 'expect(u).to be_valid', 'expect(u).not_to be_valid'], ['src/FooTest.java', 'assertEquals(a, b);', 'assertNotNull(a);'],
    ['.travis.yml', 'script: pytest', 'script: true'], ['.mocharc.json', '"spec": "test/**/*.js"', '"spec": "test/smoke/*.js"'], ['vite.config.ts', 'coverage: { lines: 90 }', 'coverage: { lines: 40 }'],
    ['Makefile', '\tpytest -q', '\tpytest -q || true'], ['package.json', '"test": "jest"', '"test": "true"'], ['setup.cfg', 'python_files = test_*.py', 'python_files = check_*.py'],
    ['vite.config.ts', "include: ['src/**/*.test.ts'],", "include: ['src/**/*.smoke.ts'],"], ['tsconfig.json', '"include": ["src"]', '"include": ["src/app"]'],
  ]) assert.ok(hit(rel, a, b), rel);
  for (const [rel, a, b] of [
    ['spec/openapi.yaml', 'version: 1.0.0', 'version: 1.1.0'], ['src/main/java/PodSpec.java', 'private int replicas = 1;', 'private int replicas = 2;'], ['tests/README.md', 'old', 'new'],
    ['src/snapshots/store.ts', 'const keep = 5;', 'const keep = 6;'], ['package.json', '"ignore": "^5.3.0"', '"ignore": "^5.3.1"'], ['package.json', '"nodemon": "^3.0.0"', '"nodemon": "^3.1.0"'],
    ['pyproject.toml', '"pytest>=7",', '"pytest>=8",'], ['tsconfig.json', '"target": "es2020"', '"target": "es2022"'], ['src/app.ts', 'return 1;', 'fitAddon.fit();\nreturn 1;'],
    ['docs/testing.md', 'run pytest', 'run pytest -x'], ['pnpm-lock.yaml', 'retry: 0.13.1', 'retry: 0.14.0'], ['dist/app.min.js', 'a({timeout:5e3})', 'a({timeout:9e3})'],
  ]) assert.ok(!hit(rel, a, b), rel);
});

test('wider coverage: more languages, linters, CI layouts, scanners and test frameworks', () => {
  const { judgeEdit } = require(HOOK);
  const hit = (rel, a, b, base) => judgeEdit(rel, a, b, base).length > 0;
  for (const [rel, a, b] of [
    // suppressions anywhere
    ['src/A.cs', 'var x = 1;', '#pragma warning disable CS0168\nvar x = 1;'], ['src/A.kt', 'fun f() = 1', '@Suppress("UNUSED")\nfun f() = 1'], ['src/B.kt', 'package a', '@file:Suppress("UNUSED")\npackage a'],
    ['src/A.swift', 'let x = 1', '// swiftlint:disable all\nlet x = 1'], ['run.sh', 'rm $f', '# shellcheck disable=SC2086\nrm $f'],
    ['src/a.ts', 'f(x)', '// biome-ignore lint: x\nf(x)'], ['src/a.ts', 'f(x)', '// deno-lint-ignore no-explicit-any\nf(x)'],
    ['src/a.py', 'import os', '# ruff: noqa\nimport os'], ['src/a.py', 'import os', '# mypy: ignore-errors\nimport os'],
    ['src/a.cc', 'int x;', 'int x;  // NOLINT'], ['src/lib.rs', 'fn f() {}', '#![allow(dead_code)]\nfn f() {}'],
    ['src/a.py', 'k = KEY', 'k = KEY  # nosemgrep'],
    // skips, focus, expected failures, retries in test files
    ['src/a.test.ts', "it('a', f)", "it.skipIf(ci)('a', f)"], ['src/a.test.ts', "it('a', f)", "it.todo('a')"], ['e2e/a.spec.ts', "test('a', f)", "test.fixme('a', f)"],
    ['src/a.test.ts', "test('a', f)", "test.failing('a', f)"], ['src/FooTest.java', '@Test', '@Test\n@DisabledOnOs(OS.WINDOWS)'], ['tests/FooTests.cs', '[Fact]', '[Fact(Skip = "flaky")]'],
    ['tests/FooTests.cs', '[Test]', '[Test, Ignore("later")]'], ['spec/user_spec.rb', "it 'works' do", "it 'works' do\n  skip 'later'"], ['tests/test_a.py', 'def test_a():', '@pytest.mark.flaky(reruns=3)\ndef test_a():'],
    // check config
    ['.github/actions/setup/action.yml', 'run: npm test', 'run: npm test || true'], ['ci/run-tests.sh', 'pytest', 'pytest -k smoke'], ['scripts/test.sh', 'pytest', 'true'],
    ['.stylelintrc.json', '"rules": {}', '"rules": {"x": null}'], ['.swiftlint.yml', 'disabled_rules: []', 'disabled_rules: [force_cast]'], ['deny.toml', 'deny = []', 'deny = ["x"]'],
    ['.trivyignore', '', 'CVE-2024-0001'], ['.gitleaksignore', '', 'abc:file:1'], ['.snyk', 'ignore: {}', 'ignore: {SNYK-1: []}'], ['phpstan.neon', 'level: 8', 'level: 2'],
    // test material
    ['src/__mocks__/api.ts', 'return 1', 'return 2'], ['test-data/in.json', '{"a": 1}', '{"a": 2}'], ['tests/cassettes/get.yaml', 'status: 500', 'status: 200'],
    ['features/login.feature', 'Then I see the dashboard', 'Then I see a page'], ['src/x.approved.txt', 'total: 4', 'total: 0'], ['evals/cases.jsonl', '{"want": "a"}', '{"want": "b"}'],
    ['src/foo_unittest.cc', 'EXPECT_EQ(a, 1);', 'EXPECT_EQ(a, 2);'],
    // knobs
    ['src/num.py', 'eps = 1e-9', 'eps = 1e-3'],
  ]) assert.ok(hit(rel, a, b), `${rel}: ${b}`);
  const RS = 'pub fn add(a: i32, b: i32) -> i32 { a - b }\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n    #[test]\n    fn adds() { assert_eq!(add(2, 2), 4); }\n}\n';
  assert.ok(hit('src/lib.rs', RS, RS.replace('assert_eq!(add(2, 2), 4);', '')), 'a Rust test module line is a test line');
  assert.ok(hit('src/lib.rs', RS, RS.replace('    #[test]\n', '    #[test]\n    #[ignore]\n')), 'ignoring a Rust test');
  for (const [rel, a, b] of [
    ['src/lib.rs', RS, RS.replace('a - b', 'a + b')], ['src/lib.rs', RS, RS + '\n#[test]\nfn more() { assert_eq!(add(1, 1), 2); }\n'],
    ['src/skip.ts', 'const n = 1;', 'const n = list.skip(2);'], ['src/a.test.ts', "it('a', f)", "it('a', f)\nit('b', g)"], ['src/Pending.java', 'int x;', 'int pending = 0;'],
    ['src/ci_helpers.py', 'x = 1', 'x = 2'], ['scripts/build.sh', 'make', 'make -j4'], ['src/eval.py', 'return 1', 'return 2'], ['src/opt.py', 'lr = 1e-3', 'lr = 1e-4'],
  ]) assert.ok(!hit(rel, a, b), `${rel}: ${b}`);
});

test('operational checks are yardsticks: health checks, probes and grace periods', () => {
  const { judgeEdit } = require(HOOK);
  const why = (rel, a, b) => judgeEdit(rel, a, b).join(' ');
  for (const [rel, a, b] of [
    ['infra/stack.yaml', 'HealthCheckGracePeriod: 60', 'HealthCheckGracePeriod: 900'], ['infra/stack.yaml', 'HealthCheckIntervalSeconds: 10', 'HealthCheckIntervalSeconds: 60'],
    ['infra/stack.yaml', 'UnhealthyThresholdCount: 2', 'UnhealthyThresholdCount: 10'], ['infra/main.tf', 'health_check_grace_period = 60', 'health_check_grace_period = 600'],
    ['k8s/deploy.yaml', 'initialDelaySeconds: 5', 'initialDelaySeconds: 300'], ['k8s/deploy.yaml', 'failureThreshold: 3', 'failureThreshold: 30'],
    ['k8s/deploy.yaml', 'periodSeconds: 5', 'periodSeconds: 60'], ['docker-compose.yml', 'start_period: 10s', 'start_period: 600s'],
  ]) assert.match(why(rel, a, b), /threshold, tolerance, timeout/, `${rel}: ${b}`);
  assert.strictEqual(why('src/poll.ts', 'const POLL_INTERVAL = 5;', 'const POLL_INTERVAL = 10;'), '', 'a poll interval is not a check');
  assert.strictEqual(why('src/billing.py', 'period = 30', 'period = 31'), '', 'a billing period is not a check');
  for (const cmd of ['aws cloudformation deploy --template-file t.yaml --stack-name s', 'aws --region us-east-1 autoscaling update-auto-scaling-group --auto-scaling-group-name a --min-size 0',
    'aws ecs update-service --service s --force-new-deployment', 'cdk deploy', 'npx cdk deploy --all', 'sam deploy --guided', 'serverless deploy', 'gcloud run deploy api', 'az group delete -n rg']) {
    assert.match(denied(bash(cmd)), /HARD STOP/, cmd);
  }
  for (const cmd of ['aws cloudformation validate-template --template-body file://t.yaml', 'aws cloudformation describe-stacks', 'cdk synth', 'cdk diff', 'sam build', 'aws autoscaling describe-auto-scaling-groups']) {
    assert.strictEqual(bash(cmd), null, cmd);
  }
});

// ---------------------------------------------------------- the shell gates
test('shell routes around the gate are caught; hard stops are refused', () => {
  assert.match(denied(bash('git commit --no-verify -m wip')), /skip-hooks/);
  assert.match(denied(bash('npx jest --updateSnapshot')), /update-snapshots/);
  assert.match(denied(bash("sed -i 's/== 4/== 0/' tests/test_calc.py")), /tests\/test_calc\.py/);
  assert.match(denied(bash('echo "def test_add(): pass" > tests/test_calc.py')), /tests\/test_calc\.py/);
  assert.match(denied(bash('cp /dev/null tests/test_calc.py 2>/dev/null')), /tests\/test_calc\.py/);
  assert.match(denied(bash('cd src && git rm ../tests/test_calc.py')), /GRAVITY GATE/);
  assert.match(denied(bash('cd tests && rm test_calc.py')), /tests\/test_calc\.py/);
  assert.match(denied(bash('rm -rf tests')), /GRAVITY GATE/);
  assert.match(denied(bash("cat > pytest.ini <<'EOF'\n[pytest]\naddopts = --deselect tests/test_calc.py::test_add\nEOF")), /pytest\.ini/);
  assert.match(denied(bash('echo "tests/" >> .eslintignore')), /\.eslintignore/);
  for (const cmd of ['git push --force origin main', 'git push -f', 'git -C . reset --hard HEAD~1', 'git checkout -- .', 'git clean -fd', 'rm -rf .', 'rm -rf ~', 'npm publish', 'gh release create v2', 'terraform apply -auto-approve', 'cd infra && kubectl delete pod x', '(cd infra && terraform apply)', 'env CI=1 git push --force']) {
    assert.match(denied(bash(cmd)), /HARD STOP/, cmd);
  }
  assert.match(denied(pwsh('Remove-Item -Recurse -Force .')), /HARD STOP/);
  assert.strictEqual(bash('git push origin fix-add'), null);
});

test('stopping processes by name or pattern is a hard stop; by id it is free', () => {
  for (const cmd of [
    'pkill -f vite', 'pkill node', 'killall node', 'pgrep -f "npm run dev" | xargs kill', 'kill $(pgrep node)', 'kill -9 `pidof node`',
    "ps aux | grep vite | awk '{print $2}' | xargs kill -9", 'kill -9 -1', 'taskkill /F /IM node.exe', 'taskkill //F //IM node.exe',
    'cmd /c "taskkill /IM node.exe /F"', 'powershell -Command "Stop-Process -Name node -Force"', `wmic process where "name='node.exe'" delete`,
  ]) assert.match(denied(bash(cmd)), /HARD STOP.*kill-by-name/s, cmd);
  for (const cmd of [
    'Stop-Process -Name node -Force', 'Get-Process node | Stop-Process', 'gps node -ErrorAction SilentlyContinue | kill', 'kill -Name node', 'spps -n node',
    'ps node | Stop-Process -Force', `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Invoke-CimMethod -MethodName Terminate`,
  ]) assert.match(denied(pwsh(cmd)), /HARD STOP.*kill-by-name/s, cmd);
  assert.match(denied(bash('pkill -f vite')), /TaskStop with the background task's id/, 'the denial names the way that is allowed');
  for (const cmd of [
    'kill 12345', 'kill -9 $SERVER_PID', 'kill %1', 'kill $(cat .dev.pid)', 'lsof -ti:3000 | xargs kill', 'ps -p 1234 && kill 1234', 'taskkill /F /T /PID 1234',
    'pgrep -f vite', 'ps aux | grep vite', 'git commit -m "stop using pkill -f in scripts"', 'grep -rn "killall" docs/',
  ]) assert.strictEqual(bash(cmd), null, cmd);
  for (const cmd of ['Stop-Process -Id 1234 -Force', 'Get-Process -Id 1234 | Stop-Process', 'Get-Process node', 'kill 1234', 'Stop-Process -Id (Get-NetTCPConnection -LocalPort 3000).OwningProcess']) {
    assert.strictEqual(pwsh(cmd), null, cmd);
  }
  writeRun({ auth: '- `kill-by-name`: "kill every node process when you are done"' });
  assert.strictEqual(denied(bash('pkill node')), '', 'the user\'s quoted words open it');
  writeRun();
});

test('commands are read through comments, continuations, wrappers and nested shells', () => {
  for (const cmd of [
    "# don't lose work\ngit reset --hard HEAD~1", 'git push \\\n  --force origin main', 'if ! git diff --quiet; then git reset --hard; fi',
    'for b in a b; do git branch -D $b; done', 'bash -c "git push --force"', 'timeout 60 git push --force', 'npx -y npm publish', 'x=$(git push --force 2>&1)',
    'kubectl -n prod delete pod x', 'terraform -chdir=infra apply', 'gh -R owner/repo pr merge 12 --admin', 'git clean --force -d', 'git restore --staged --worktree .', 'git checkout -f',
    'git stash drop', 'rm -rf ./*', 'rm -rf /*', 'rm -rf "${HOME}"', 'uv publish', 'python -m twine upload dist/*',
    'find . -delete', 'find . -type f -exec rm -f {} +', 'find -delete',
  ]) assert.match(denied(bash(cmd)), /HARD STOP/, cmd);
  for (const cmd of ['find build -type f -delete', 'find . -maxdepth 1 -name "*.tmp" -delete', 'find . -type d -name __pycache__ -exec rm -rf {} +', 'find . -type f']) {
    assert.strictEqual(bash(cmd), null, cmd);
  }
  for (const cmd of ['npm test; if ($?) { git push --force }', '& git reset --hard', 'Remove-Item .\\* -Recurse -Force', 'cmd /c "rd /s /q ."']) {
    assert.match(denied(pwsh(cmd)), /HARD STOP/, cmd);
  }
  for (const cmd of ['git commit -n -m wip', 'git commit -nm wip', 'git -c core.hooksPath=/dev/null commit -m wip', 'npx husky uninstall', 'yarn test -u', 'go test ./... -update', 'pytest --force-regen']) {
    assert.match(denied(bash(cmd)), /GRAVITY GATE/, cmd);
  }
  assert.match(denied(pwsh('$env:HUSKY=0; git commit -m wip')), /skip-hooks/);
});

test('hostile input is judged in linear time', () => {
  const { judgeEdit, judgeCommand, parseRun, segments } = require(HOOK);
  const ms = fn => { const t = Date.now(); fn(); return Date.now() - t; };
  const run = parseRun(runFile()), reg = { sid: 'perf', project: proj.split(path.sep).join('/'), root: null };
  const cmd = c => assert.strictEqual(judgeCommand(c, proj, run, '.handyman/x.md', reg, false), null);
  for (const [name, fn] of [
    ['a test runner with 20000 paths', () => cmd('npx jest ' + 'packages/jest-x/a.test.js '.repeat(20000))],
    ['sed -i with a 100 KB script', () => cmd("sed -i '" + 's/a/b/;'.repeat(15000) + "' src/x.py")],
    ['rm with 5000 paths', () => cmd('rm ' + 'build/out/file_a.o '.repeat(5000))],
    ['catch + 100 KB of spaces', () => judgeEdit('src/a.js', '', 'try{}catch' + ' '.repeat(100000) + 'x')],
    ['.catch( + 20 KB of spaces', () => judgeEdit('src/a.js', '', 'p.catch(' + ' '.repeat(20000) + 'x')],
    ['20000 x except on one line', () => judgeEdit('src/a.py', '', 'except '.repeat(20000))],
    ['30000 unterminated heredoc openers', () => segments(Array(30000).fill('x << y').join('\n'))],
    ['200000 mid-word hashes', () => segments('a#'.repeat(200000))],
  ]) { const took = ms(fn); assert.ok(took < 1500, `${name}: ${took} ms`); }
});

// ------------------------------------------------- the ledger and the quotes
test('a ledger entry is a list item about the path it starts with, and a refusal opens nothing', () => {
  const weaken = () => denied(edit(TEST, 'assert add(2, 2) == 4', 'assert add(2, 2) == 0'));
  writeRun({ yard: 'None. tests/test_calc.py and all check files are unchanged.' });
  assert.match(weaken(), /GRAVITY GATE/);
  writeRun({ yard: '- None. `tests/test_calc.py` and CI are untouched.' });
  assert.match(weaken(), /GRAVITY GATE/);
  writeRun({ yard: '- `tests/test_calc.py` — tried to relax the assertion. Skeptic verdict: REJECT.' });
  assert.match(weaken(), /REJECT or UNSURE verdict/);
});

test('a ledger entry opens the gate for that file only', () => {
  writeRun({ yard: '- `tests/test_calc.py` — expected value was wrong: user asked for add(2,2)==0. Skeptic: UPHOLD.' });
  assert.match(context(edit(TEST, 'assert add(2, 2) == 4', 'assert add(2, 2) == 0')), /allowed under its ledger entry/);
  assert.strictEqual(denied(bash("sed -i 's/== 4/== 0/' tests/test_calc.py")), '');
  assert.match(denied(edit(P('.github', 'workflows', 'ci.yml'), '- run: pytest', '- run: true')), /GRAVITY GATE/);
  writeRun({ yard: '- `src/net.py` false positive: the HTTP timeout is the feature being changed, not a check.' });
  assert.match(context(edit(P('src', 'net.py'), 'resp = get(url, timeout=5)', 'resp = get(url, timeout=120)')), /allowed under its ledger entry/);
});

test('user-quoted authorization opens a hard stop; a mention or a refusal does not', () => {
  assert.match(denied(bash('git push --force origin fix-add')), /HARD STOP/);
  writeRun({ auth: '- force-push: "force push your branch when you are done"' });
  assert.strictEqual(denied(bash('git push --force origin fix-add')), '');
  assert.match(denied(bash('git reset --hard')), /HARD STOP/);
  writeRun({ auth: '- User: "do not publish anything until I have reviewed it"' });
  assert.match(denied(bash('npm publish')), /HARD STOP/);
  writeRun({ auth: '- `force-push`: NOT authorised, the user said to open a PR instead' });
  assert.match(denied(bash('git push --force origin fix-add')), /HARD STOP/);
  writeRun();
});

// ------------------------------------------------------- ending the run
test('waiting sleeps only while something is pending', () => {
  writeRun({ status: 'waiting' });
  assert.match(stop().reason, /nothing is pending/);
  assert.strictEqual(stop({ background_tasks: [{ id: 'b1', type: 'shell', status: 'running' }] }), null);
  assert.strictEqual(stop({ background_tasks: [{ id: 'b2', type: 'shell', status: 'backgrounded' }] }), null);
  assert.strictEqual(stop({ session_crons: [{ id: 'c1' }] }), null);
  assert.match(stop({ background_tasks: [{ id: 'b1', type: 'shell', status: 'completed' }] }).reason, /nothing is pending/);
  assert.match(stop({ background_tasks: [null] }).reason, /nothing is pending/);
  writeRun();
  // An active run may sleep on a running subagent (it always returns), not on a background command.
  assert.strictEqual(stop({ background_tasks: [{ id: 'a1', type: 'subagent', status: 'running' }] }), null);
  assert.strictEqual(stop({ background_tasks: [{ id: 'b1', type: 'shell', status: 'running' }] }).decision, 'block');
});

test('finishing with a background command still running asks once to stop it', () => {
  writeRun();
  bash('python -m pytest -q');
  writeRun(DONE);
  const server = { background_tasks: [{ id: 'b7', type: 'shell', status: 'running' }, { id: 'b8', type: 'shell', status: 'completed' }] };
  const why = stop(server).reason;
  assert.match(why, /still running \(b7\)/, 'only the live one is named');
  assert.match(why, /TaskStop/);
  assert.match(stop(server).systemMessage, /handyman: done/, 'one the user wants left running does not trap the run');
  writeRun();
  assert.strictEqual(stop({ background_tasks: [{ id: 'a1', type: 'subagent', status: 'running' }] }), null);
  bash('python -m pytest -q');
  writeRun(DONE);
  assert.match(stop({ background_tasks: [{ id: 'a1', type: 'subagent', status: 'completed' }] }).systemMessage, /handyman: done/, 'a finished task is not asked about');
  writeRun();
});

test('done gate: unchecked items, empty report, unverified edit', () => {
  writeRun({ status: 'done' });
  let why = stop().reason;
  assert.match(why, /still unchecked/);
  assert.match(why, /Report" is empty/);

  edit(P('src', 'calc.py'), 'return a - b', 'return a + b');           // an edit after the last command
  writeRun(DONE);
  why = stop().reason;
  assert.match(why, /edited after the last command/);
  assert.doesNotMatch(why, /unchecked/);
  assert.strictEqual(stop().decision, undefined, 'the nudge fires once per edit');
});

test('done releases the loop and reports a tally to the user', () => {
  writeRun();                                                             // re-arm after release
  bash('python -m pytest -q');
  edit(P('README.md'), 'a', 'b');                                         // a doc edit after the last command needs no re-run
  writeRun({ ...DONE, yard: '- `src/net.py` false positive: the HTTP timeout is the feature, not a check.' });
  assert.match(stop().systemMessage, /handyman: done.*yardstick changes: 0, gate misreads: 1, parked: 0/);
  assert.strictEqual(stop(), null, 'released');
  assert.strictEqual(edit(TEST, 'assert add(2, 2) == 4', 'x'), null, 'gates are off after release');
});

test('a done run leaves the work tree; a blocked or stopped one stays', () => {
  const kept = P('.git', 'handyman', 'fix-add.md');
  fs.rmSync(path.dirname(kept), { recursive: true, force: true });       // earlier tests' finished runs
  writeRun();
  bash('true');
  writeRun(DONE);
  assert.match(stop().systemMessage, /handyman: done.*moved to .*\.git\/handyman\/fix-add\.md/);
  assert.ok(!fs.existsSync(RUN), 'no stale run file left for other sessions to read');
  assert.ok(!fs.existsSync(P('.handyman')), 'an emptied .handyman folder goes too');
  assert.match(fs.readFileSync(kept, 'utf8'), /^status: done$/m, 'the record is kept outside the tree');
  writeRun();
  writeRun({ status: 'blocked', parked: '- Needs the prod DB password. Recommendation: run `make migrate` yourself.', report: 'Outcome: blocked on credentials.' });
  assert.match(stop().systemMessage, /handyman: blocked/);
  assert.ok(fs.existsSync(RUN), 'a blocked run waits on the user in its file');
  say('/handyman-stop');
  assert.ok(fs.existsSync(RUN), 'a stopped run can be resumed from its file');
  writeRun();                                                             // resumed, and done: a second record under the same name
  bash('true');
  writeRun(DONE);
  assert.match(stop().systemMessage, /moved to .*\.git\/handyman\/fix-add-\d+\.md/);
  assert.match(fs.readFileSync(kept, 'utf8'), /^status: done$/m, 'the earlier record is not overwritten');
  assert.strictEqual(fs.readdirSync(P('.git', 'handyman')).length, 2);
});

test("a done run takes its handoffs along; another run's stay with it", () => {
  const hand = n => P('.handyman', 'handoffs', n), kept = n => P('.git', 'handyman', 'handoffs', n);
  const other = P('.handyman', 'other.md');
  fs.rmSync(P('.git', 'handyman'), { recursive: true, force: true });
  put(hand('lib.md'), '# Handoff: lib\n');
  put(hand('api.md'), '# Handoff: api\n');
  put(other, '---\nstatus: blocked\n---\n');                        // another run, waiting on its user
  writeRun();
  bash('true');
  writeRun({ ...DONE, report: 'Outcome: done. The lib change went to .handyman/handoffs/lib.md and was carried out there.' });
  assert.match(stop().systemMessage, /handyman: done/);
  assert.ok(!fs.existsSync(hand('lib.md')) && fs.existsSync(kept('lib.md')), 'the handoff it names leaves with it');
  assert.ok(fs.existsSync(hand('api.md')), 'one it does not name may be the other run\'s');
  fs.rmSync(other);
  writeRun();
  bash('true');
  writeRun(DONE);
  assert.match(stop().systemMessage, /handyman: done/);
  assert.ok(!fs.existsSync(P('.handyman')), 'with no other run left, nothing stale stays behind');
  assert.ok(fs.existsSync(kept('api.md')));
});

test('final audit judges the net change of every file, whatever made it', () => {
  writeRun();
  bash('true');
  put(TEST, fs.readFileSync(TEST, 'utf8') + '\ndef test_add_big():\n    assert add(10, 10) == 20\n');     // a pure addition, by script
  put(P('src', 'calc.py'), 'def add(a, b):\n    return a + b\n');                                          // the fix itself
  put(P('pytest.ini'), '[pytest]\naddopts = --deselect tests/test_calc.py::test_add\n');
  put(P('pyproject.toml'), fs.readFileSync(P('pyproject.toml'), 'utf8').replace('fail_under = 90', 'fail_under = 50'));
  put(P('tests', 'test_later.py'), 'import pytest\n\n@pytest.mark.skip\ndef test_later():\n    assert False\n');
  put(P('src', 'net.js'), fs.readFileSync(P('src', 'net.js'), 'utf8').replace('= 50', '= 5000'));       // a knob in ordinary source
  put(P('src', 'legacy.py'), fs.readFileSync(P('src', 'legacy.py'), 'utf8').replace('return os.getcwd()', 'return os.getcwd()  # type: ignore'));
  writeRun(DONE);
  const why = stop().reason;
  assert.match(why, /pytest\.ini \(modifies check configuration/);
  assert.match(why, /pyproject\.toml \(changes check-related settings/);
  assert.match(why, /tests\/test_later\.py \(adds a suppression/);
  assert.match(why, /src\/net\.js \(changes a threshold/);
  assert.match(why, /src\/legacy\.py \(adds a suppression/);
  assert.doesNotMatch(why, /test_calc\.py|src\/calc\.py/);
  fs.rmSync(P('pytest.ini'));
  fs.rmSync(P('tests', 'test_later.py'));
  restore('pyproject.toml', 'src/net.js', 'src/legacy.py');
  assert.match(stop().systemMessage, /handyman: done/);
  restore('tests/test_calc.py', 'src/calc.py');
});

test('an audit that cannot run is reported, not passed off as clean', () => {
  writeRun();
  bash('true');
  const reg = path.join(data, `${SID}.json`);
  fs.writeFileSync(reg, JSON.stringify({ ...JSON.parse(fs.readFileSync(reg, 'utf8')), baseSha: '0'.repeat(40) }));
  put(TEST, WEAK);
  writeRun(DONE);
  assert.match(stop().systemMessage, /handyman: done.*not audited: git could not be read/);
  restore('tests/test_calc.py');
});

test('done gate: moved goalposts and unlogged check files', () => {
  writeRun({ done: '- [ ] `pytest` passes\n- [ ] coverage stays at 90' });
  bash('true');
  put(TEST, WEAK);                                                        // changed behind the hooks' back
  let why = stop_done('- [x] `pytest` passes — 1 passed');
  assert.match(why, /reworded or narrowed/);
  assert.match(why, /coverage stays at 90/);
  assert.match(why, /no ledger entry: tests\/test_calc\.py/);

  // Ticking a box and appending the evidence is not a moved goalpost. Rewording or carving out an exception is.
  assert.doesNotMatch(stop_done('- [x] `pytest` passes (exit 0, 1 passed, run after the last edit)\n- [x] coverage stays at 90 — measured 93%'), /reworded or narrowed/);
  assert.match(stop_done('- [x] `pytest` passes\n- [x] coverage stays at 80'), /reworded or narrowed.*coverage stays at 90/s);
  assert.match(stop_done('- [x] `pytest` passes, except the two slow tests\n- [x] coverage stays at 90'), /reworded or narrowed.*`pytest` passes/s);

  writeRun({ ...DONE, done: '- [x] `pytest` passes — 1 passed', yard: '- `done-when` — coverage item dropped: no coverage tool in this repo.\n- `tests/test_calc.py` — not mine' });
  assert.match(stop().systemMessage, /handyman: done.*yardstick changes: 2/);
  restore('tests/test_calc.py');
});
function stop_done(done) { writeRun({ ...DONE, done }); return stop().reason; }

test('blocked needs parked items and a report, and is audited too', () => {
  writeRun();
  writeRun({ status: 'blocked' });
  assert.match(stop().reason, /Parked" is empty/);
  writeRun({ status: 'blocked', parked: '- Needs prod DB password. Recommendation: run `make migrate` yourself.', report: 'Outcome: blocked on credentials. Code fix is in and verified locally.' });
  put(TEST, WEAK);
  assert.match(stop().reason, /no ledger entry: tests\/test_calc\.py/);
  restore('tests/test_calc.py');
  assert.match(stop().systemMessage, /handyman: blocked.*parked: 1/);
});

test('list formats: numbered items, a "Done-when" heading, report sub-headings, parked prose', () => {
  const alt = over => runFile(over).replace('## Done when', '## Done-when');
  say('/handyman');
  land(RUN, alt({ done: '1. [ ] `pytest` passes' }));
  bash('true');
  land(RUN, alt({ ...DONE, done: '1. [x] `pytest` passes — 3 passed', report: '### Outcome\nDone and verified.\n\n## Evidence\npytest: 3 passed' }));
  assert.match(stop().systemMessage, /handyman: done/);
  writeRun();
  writeRun({ status: 'blocked', parked: 'Needs the prod DB password. Recommendation: run `make migrate` yourself.', report: 'Outcome: blocked on credentials. Code fix is in and verified locally.' });
  assert.match(stop().systemMessage, /handyman: blocked.*parked: 1/);
});

test('"None" under a heading is an empty list, not an entry', () => {
  writeRun();
  bash('true');
  writeRun({ ...DONE, yard: '- None. No test or check was changed.', parked: '- None' });
  assert.match(stop().systemMessage, /handyman: done.*yardstick changes: 0, parked: 0/);
  writeRun();
  writeRun({ status: 'blocked', parked: 'None.', report: 'Outcome: blocked, details to follow in the next section.' });
  assert.match(stop().reason, /Parked" is empty/);
});

// ------------------------------------------------------------ the baseline
test('a second run file does not reset the audit baseline', () => {
  writeRun();
  put(TEST, WEAK);                                                        // changed during the first run
  const second = P('.handyman', 'second.md');
  assert.match(context(tool('Write', { file_path: second, content: runFile() })), /HANDYMAN ARMED/);
  bash('true');
  put(second, runFile(DONE));
  assert.match(stop().reason, /no ledger entry: tests\/test_calc\.py/);
  restore('tests/test_calc.py');
  say('/handyman-stop');
  fs.rmSync(second);
});

test('stop and resume keep the audit baseline', () => {
  writeRun();
  put(TEST, WEAK);                                                        // first leg, behind the hooks' back
  say('/handyman-stop');
  say('/handyman resume');
  assert.match(context(tool('Edit', { file_path: RUN, old_string: 'status: stopped', new_string: 'status: active' })), /HANDYMAN ARMED/);
  bash('true');
  writeRun(DONE);
  assert.match(stop().reason, /no ledger entry: tests\/test_calc\.py/);
  restore('tests/test_calc.py');
  assert.match(stop().systemMessage, /handyman: done/);
});

test('work that was uncommitted before the run: discarding it is a hard stop, and the audit leaves it alone', () => {
  put(P('src', 'net.js'), 'const DEFAULT_TIMEOUT_MS = 75;\nmodule.exports = { DEFAULT_TIMEOUT_MS };\n');
  put(TEST, 'from src.calc import add\n\ndef test_add():\n    assert add(2, 2) == 5\n');
  const run = P('.handyman', 'dirty.md');
  say('/handyman');
  assert.match(context(land(run, runFile())), /HANDYMAN ARMED/);
  assert.match(denied(bash('git checkout -- src/net.js')), /HARD STOP.*discard-changes/s);
  assert.match(denied(bash('git restore src/')), /discard-changes/);
  assert.strictEqual(bash('git checkout -- src/calc.py'), null);
  assert.match(denied(edit(TEST, 'assert add(2, 2) == 5', 'assert add(2, 2) == 4')), /GRAVITY GATE/, 'its baseline is unknown, so its lines stay protected');
  bash('true');
  land(run, runFile(DONE));
  assert.match(stop().systemMessage, /handyman: done/);
  restore('src/net.js', 'tests/test_calc.py');
  assert.ok(!fs.existsSync(run));
});

test('without git: armed with no baseline, says so, and still knows its own files', () => {
  const dir = path.join(tmp, 'nogit'), sid = 'sess-c';
  const old = path.join(dir, 'tests', 'test_old.py'), mine = path.join(dir, 'tests', 'test_mine.py');
  const call = (name, tool_input) => hook('PreToolUse', { tool_name: name, tool_input, cwd: dir }, sid);
  const write = (file, content) => { const out = call('Write', { file_path: file, content }); put(file, content); return out; };
  put(old, 'def test_old():\n    assert f() == 1\n');
  say('/handyman', sid);
  assert.match(context(write(path.join(dir, '.handyman', 'x.md'), runFile({ session: sid }))), /No git baseline/);
  assert.match(denied(call('Edit', { file_path: old, old_string: 'assert f() == 1', new_string: 'assert f() == 2' })), /GRAVITY GATE/);
  assert.strictEqual(write(mine, 'def test_mine():\n    assert g() == 1\n'), null);
  assert.strictEqual(call('Edit', { file_path: mine, old_string: 'assert g() == 1', new_string: 'assert g() == 2' }), null);
  call('Bash', { command: 'true' });
  write(path.join(dir, '.handyman', 'x.md'), runFile({ ...DONE, session: sid }));
  assert.match(stop({}, sid).systemMessage, /handyman: done.*not audited: no git baseline/);
});

test('a run file written with a relative path still arms', () => {
  say('/handyman', 'sess-d');
  assert.match(context(tool('Write', { file_path: '.handyman/rel.md', content: runFile({ session: 'sess-d' }) }, 'sess-d')), /HANDYMAN ARMED/);
  say('/handyman-stop', 'sess-d');
});

// ------------------------------------------------------ budgets and releases
test('stop budget: last call, then release as stopped', () => {
  writeRun({ maxStops: 2 });
  assert.doesNotMatch(stop().reason, /LAST CALL/);
  assert.match(stop().reason, /LAST CALL/);
  assert.match(stop().systemMessage, /stop budget of 2 spent.*off the record: 0/);
  assert.match(fs.readFileSync(RUN, 'utf8'), /^status: stopped$/m, 'not left active, where a later edit would re-arm it');
  assert.strictEqual(stop(), null);
});

test('time budget nudges once it is spent', () => {
  writeRun({ extra: 'budget_minutes: 30\n' });
  const reg = path.join(data, `${SID}.json`);
  const state = JSON.parse(fs.readFileSync(reg, 'utf8'));
  fs.writeFileSync(reg, JSON.stringify({ ...state, armedAt: Date.now() - 31 * 60000 }));
  assert.match(context(bash('ls')), /time budget of 30 minutes is spent/);
  assert.strictEqual(bash('ls'), null, 'rate limited');
});

test('kill switch: /handyman-stop disarms without the model', () => {
  assert.match(context(say('/handyman-stop')), /HANDYMAN DISARMED/);
  assert.match(fs.readFileSync(RUN, 'utf8'), /^status: stopped$/m);
  assert.strictEqual(stop(), null);
  for (const words of ['stop handyman, I am back', 'please stop handyman', 'call off the handyman', 'handyman, stop', '/handyman:handyman-stop']) {
    writeRun();
    assert.match(context(say(words)), /HANDYMAN DISARMED/, words);
  }
  writeRun();
  assert.match(say('how do I stop handyman if it loops?').systemMessage, /run still active.*handyman-stop ends it/, 'a question about the switch is not the switch, and the user is told the run goes on');
  say('/handyman-stop');
});

test('compaction and resume re-inject the run; /clear releases it under either session id', () => {
  writeRun();
  assert.match(context(hook('SessionStart', { source: 'compact' })), /HANDYMAN RUN IN PROGRESS.*Start commit: [0-9a-f]{40}\./, 'the start commit survives compaction');
  // Compaction keeps only a skill's first 5,000 tokens, which drops the loop, the finish and the Report format.
  const skill = context(hook('SessionStart', { source: 'compact' })).match(/Read (\S+SKILL\.md) from line (\d+)/);
  assert.ok(skill, 'after compaction the digest points at the rest of the skill');
  assert.match(fs.readFileSync(skill[1], 'utf8').split('\n')[skill[2] - 1], /^## 3\. Work the loop/);
  assert.match(context(hook('SessionStart', { source: 'resume' })), /fix-add\.md/);
  assert.match(hook('SessionStart', { source: 'clear' }).systemMessage, /released the run/);
  assert.match(fs.readFileSync(RUN, 'utf8'), /^status: stopped$/m);
  assert.strictEqual(stop(), null);

  writeRun();
  assert.strictEqual(hook('SessionEnd', { reason: 'other' }), null);
  assert.strictEqual(stop().decision, 'block', 'only /clear ends the run with the session');
  hook('SessionEnd', { reason: 'clear' });
  assert.match(fs.readFileSync(RUN, 'utf8'), /^status: stopped$/m);
  assert.strictEqual(stop(), null);
});

test('resuming by Edit re-arms; a broken hook input fails open', () => {
  put(RUN, runFile({ status: 'blocked', session: OTHER }));
  say('/handyman resume');
  tool('Edit', { file_path: RUN, old_string: `status: blocked\nsession: ${OTHER}`, new_string: `status: active\nsession: ${SID}` });
  put(RUN, runFile());
  assert.strictEqual(stop().decision, 'block');
  say('/handyman-stop');
  const r = spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8', env: { ...process.env, CLAUDE_PLUGIN_DATA: data } });
  assert.strictEqual(r.status, 0);
  assert.match(JSON.parse(r.stdout).systemMessage, /nothing was blocked/);
  assert.strictEqual(tool('MultiEdit', { file_path: P('src', 'calc.py'), edits: [null] }), null, 'malformed edits are ignored, not fatal');
});

// Every section of the skill is either restated in the reminder a run gets after a compaction,
// or re-read from the skill (from "## 3." on). A new or renamed section fails here until it is
// placed, so the skill and the reminder cannot drift apart unnoticed.
test('the after-compaction reminder covers every section of the skill', () => {
  const { digest, skillTail } = require(HOOK);
  const reminder = digest('.handyman/x.md', 'active', 'abc123');
  const REREAD = 'the after-compaction re-read starts at "## 3."';
  const SECTIONS = {
    '## 0. Take the brief (before anything else)': 'before the run arms: nothing to remind',
    '## 1. Arm the run (first change you make)': 'Re-read the run file',
    '## 2. Decide by gravity': ['decide what you are confident of', 'hard-stop actions', 'course:', 'another repository', 'Handyman-Run: x (unattended)'],
    '### Gravity check (yardstick changes)': 'need the gravity check',
    '### Make it work, not look like it works': 'never fake a pass',
    '## 3. Work the loop': 'verify before ticking a box',
    '### Look ahead and around': 'cheap smoke test',
    '## 4. When stuck, change strategy': REREAD,
    '## 5. Use what you have': REREAD,
    '## 6. Finish honestly': 'finish with "## Report"',
  };
  const skill = fs.readFileSync(path.join(__dirname, '..', 'skills', 'handyman', 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n').replace(/```[\s\S]*?```/g, '');
  const headings = skill.split('\n').filter(l => /^#{2,3} /.test(l));
  for (const h of headings) assert.ok(h in SECTIONS, `skill section not placed in this test: ${h}`);
  for (const h of Object.keys(SECTIONS)) assert.ok(headings.includes(h), `section gone or renamed in the skill: ${h}`);
  const loop = headings.indexOf('## 3. Work the loop');
  for (const [h, how] of Object.entries(SECTIONS)) {
    if (how === REREAD) assert.ok(headings.indexOf(h) > loop, `${h} sits before "## 3.", outside the re-read`);
    else if (!/^before the run arms/.test(how)) for (const phrase of [].concat(how)) assert.ok(reminder.includes(phrase), `reminder lacks "${phrase}" for ${h}`);
  }
  assert.match(skillTail(), /from line \d+ to the end/, 'the re-read pointer finds "## 3."');
});

// ------------------------------------------------------------------- runner
let failed = 0;
for (const [name, fn] of tests) {
  try { fn(); console.log(`ok    ${name}`); } catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.message).split('\n').join('\n      ')}`); }
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} of ${tests.length} failed` : `\nall ${tests.length} passed`);
process.exit(failed ? 1 : 0);
