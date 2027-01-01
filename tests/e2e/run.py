"""End-to-end check of baton in a real Claude Code session, off-screen, with the fake axon. No model calls.
Needs pexpect and pyte (a scratch venv, never global). Prints PASS/FAIL per scenario; exit code 1 on any FAIL.
Usage: python tests/e2e/run.py [scenario ...]   (default: all fake-axon scenarios)
       E2E_REAL=1 python tests/e2e/run.py real_edit real_live   real axon on cortex (ask axon for a gap first)
Roster stays off in the Claude Code session, so no check writes a mirror to hall (live data).
       E2E_LIKE_REAL=1 python tests/e2e/run.py like_real   a session set up like r1ckrck's: auto mode, roster on (mirrors reach
       hall), and main is the real model (a few small Claude turns), told to make the Agent call; the fake axon stays
Leaves nothing behind: its temporary project, its session transcripts and its ~/.claude/baton records are removed.
"""
import html, json, os, re, shutil, subprocess, sys, tempfile, threading, time
import pexpect, pyte

BATON = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
FAKE_AXON = os.path.join(BATON, 'tests', 'fixtures', 'fake-axon.mjs')
MAIN_MOD = os.path.join(BATON, 'tests', 'e2e', 'main-mod')
SLOW_HALL = os.path.join(BATON, 'tests', 'e2e', 'slow-hall')
SLOW_GIT = os.path.join(BATON, 'tests', 'fixtures', 'slow-git')
RECORDS = os.path.expanduser('~/.claude/baton')


class Session:
    def __init__(self, mods=(), slow_git=False, allow=(), env_extra=None):
        self.proj = tempfile.mkdtemp(prefix='baton-e2e-')
        self.logs = tempfile.mkdtemp(prefix='baton-e2e-log-')
        self.records = []  # record folders a scenario wrote itself
        sh = lambda *a: subprocess.run(['git', *a], cwd=self.proj, check=True, capture_output=True)
        sh('init', '-q'); sh('config', 'user.email', 'e2e@local'); sh('config', 'user.name', 'e2e')
        for name, text in {'README.md': '# e2e\n', 'changed.txt': 'original\n'}.items():
            open(os.path.join(self.proj, name), 'w').write(text)
        sh('add', '-A'); sh('commit', '-qm', 'base')
        self.real = os.environ.get('E2E_REAL') == '1'
        self.like_real = os.environ.get('E2E_LIKE_REAL') == '1'
        env = {**os.environ, 'FAKE_AXON_LOG': os.path.join(self.logs, 'fake-axon.log'),
               'E2E_LOG': self.logs, 'GIT_TRACE': os.path.join(self.logs, 'git.log'), 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC': '1'}
        if not self.real:
            env['BATON_AXON'] = FAKE_AXON
        env.update(env_extra or {})
        if slow_git:
            env.update(E2E_GIT=shutil.which('git'), PATH=SLOW_GIT + os.pathsep + env['PATH'])
        # The installed baton stays off, so only this folder's copy runs.
        settings = '{"enabledPlugins":{"baton@r1ckrck-claude-mods":false}}' if self.like_real else \
            '{"enabledPlugins":{"roster@r1ckrck-claude-mods":false,"baton@r1ckrck-claude-mods":false}}'
        if allow:
            settings = json.dumps({**json.loads(settings), 'permissions': {'allow': list(allow)}})
        if self.like_real:
            del env['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC']  # r1ckrck's sessions don't set it, and auto mode's checks need the traffic
        mode = 'auto' if self.like_real else 'default'
        self.screen = pyte.Screen(160, 50)
        self.stream = pyte.ByteStream(self.screen)
        mods = ['--plugin-dir', BATON] + ([] if self.like_real else ['--plugin-dir', MAIN_MOD]) + [a for m in mods for a in ('--plugin-dir', m)]
        self.child = pexpect.spawn('claude', [*mods, '--permission-mode', mode,
                                              '--settings', settings],
                                   cwd=self.proj, env=env, dimensions=(50, 160))
        self.lock = threading.Lock()
        threading.Thread(target=self._pump, daemon=True).start()
        self.wait_screen('Trust this folder', 30)
        self.key('\x1b[B'); self.key('\r')
        self.wait_screen('mode on', 30)

    def _pump(self):
        while True:
            try:
                data = self.child.read_nonblocking(65536, timeout=1)
            except pexpect.TIMEOUT:
                continue
            except (pexpect.EOF, OSError):
                return
            with self.lock:
                self.stream.feed(data)

    def text(self):
        with self.lock:
            return '\n'.join(l.rstrip() for l in self.screen.display)

    def key(self, s, pause=0.6):
        self.child.send(s); time.sleep(pause)

    def type(self, line):
        self.child.send(line); time.sleep(0.5); self.key('\r', 1.0)

    def wait_screen(self, needle, timeout):
        end = time.time() + timeout
        while time.time() < end:
            if needle in self.text():
                return True
            time.sleep(0.5)
        raise AssertionError(f'screen never showed {needle!r}:\n{self.text()}')

    def to_main(self):
        self.key('\x1b[B')
        self.wait_screen('❯ ◯ main', 10)
        self.key('\r', 2)
        end = time.time() + 10
        while 'Message @' in self.text() and time.time() < end:
            time.sleep(0.5)

    def rows(self):
        if self.like_real:
            return self.transcript_rows()
        try:
            return [json.loads(l) for l in open(os.path.join(self.logs, 'main.jsonl')) if l.strip()]
        except FileNotFoundError:
            return []

    def wait_row(self, pattern, timeout, after=0):
        end = time.time() + timeout
        while time.time() < end:
            for i, r in enumerate(self.rows()):
                blob = r.get('text', '') + json.dumps(r.get('toolResults', []))
                if i >= after and r['what'] == 'main.row' and re.search(pattern, blob, re.S):
                    return i, blob
            time.sleep(1)
        raise AssertionError(f'main never received /{pattern}/ (last rows: {self.rows()[-3:]})')

    def transcript_rows(self):
        """Main's user rows from its own transcript, in the shape main-mod logs."""
        slug = re.sub(r'[^A-Za-z0-9]', '-', os.path.realpath(self.proj))
        rows = []
        for path in sorted(__import__('glob').glob(os.path.expanduser(f'~/.claude/projects/{slug}/*.jsonl'))):
            for line in open(path):
                try:
                    e = json.loads(line)
                except ValueError:
                    continue
                if e.get('type') != 'user':
                    continue
                c = e.get('message', {}).get('content')
                text = c if isinstance(c, str) else '\n'.join(b.get('text', '') if b.get('type') == 'text' else json.dumps(b.get('content', '')) for b in c or [])
                rows.append({'what': 'main.row', 'text': text, 'toolResults': []})
        return rows

    def fake_log(self):
        try:
            return open(os.path.join(self.logs, 'fake-axon.log')).read()
        except FileNotFoundError:
            return ''

    def close(self):
        self.child.terminate(force=True)
        tasks = set(re.findall(r'<task-id>(\w+)</task-id>', json.dumps(self.rows())))
        slug = re.sub(r'[^A-Za-z0-9]', '-', os.path.realpath(self.proj))
        for folder in [*(os.path.join(RECORDS, t) for t in tasks), *self.records]:
            shutil.rmtree(folder, ignore_errors=True)
        shutil.rmtree(os.path.expanduser(f'~/.claude/projects/{slug}'), ignore_errors=True)
        shutil.rmtree(self.proj, ignore_errors=True)
        shutil.rmtree(self.logs, ignore_errors=True)


def task_of(blob):
    m = re.search(r'<task-id>(\w+)</task-id>', blob) or re.search(r'Task (\w+): ', blob)
    return m.group(1)


def handoff(s, brief):
    n = len(s.rows())
    s.type(f'handoff: {brief}')
    return n


def scenario_edit(s):
    # A handoff from long ago, with its record: the next one deletes its snapshot.
    git = lambda *a, **env: subprocess.run(['git', *a], cwd=s.proj, env={**os.environ, **env}, capture_output=True, text=True, check=True).stdout.strip()
    old = f'e2eold{os.getpid()}'
    commit = git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', f'baton snapshot {old}', GIT_COMMITTER_DATE='1700000000 +0000')
    git('update-ref', f'refs/baton/{old}', commit)
    record = os.path.join(RECORDS, old)
    os.makedirs(record)
    s.records.append(record)
    snap = {'root': s.proj, 'commit': commit, 'head': git('rev-parse', 'HEAD'), 'ref': f'refs/baton/{old}'}
    json.dump({'task': old, 'agentId': old, 'cwd': s.proj, 'snap': snap}, open(os.path.join(record, 'state.json'), 'w'))
    # An edit of the same length in the second the index was written: only the index's own time shows it, so the
    # snapshot has it only if the engine's file copy keeps that time.
    readme, index = os.path.join(s.proj, 'README.md'), os.path.join(s.proj, '.git', 'index')
    git('config', 'core.trustctime', 'false')
    os.utime(readme, (1700000000, 1700000000))
    git('update-index', '-q', '--refresh')
    open(readme, 'w').write('# E2E\n')
    for f in (readme, index):
        os.utime(f, (1700000000, 1700000000))
    n = handoff(s, 'Goal: edit SCENARIO:edit\\nChecks:\\n- cat new.txt\\n- false')
    _, blob = s.wait_row(r'<status>completed</status>', 60, n)
    for part in ['not a request from r1ckrck', ': done', 'Edited changed.txt', '+new from fake axon', '+changed by fake axon',
                 '`cat new.txt`: exit 0', '`false`: exit 1', 'Harness events: guard 1', 'tokens in 1200', 'revert tool with task']:
        assert part in blob, f'result lacks {part!r}:\n{blob}'
    task = task_of(blob)
    assert subprocess.run(['git', 'rev-parse', '--verify', f'refs/baton/{task}'], cwd=s.proj, capture_output=True).returncode == 0
    assert git('show', f'refs/baton/{task}:README.md') == '# E2E', 'the snapshot missed a fresh edit: the index copy lost its time'
    assert 'BATON_TASK=' + task in s.fake_log(), 'axon did not get BATON_TASK'
    assert "Request from r1ckrck's Claude Code session" in s.fake_log(), 'the brief was not labelled'
    n = len(s.rows())
    s.type(f'revert: {task}')
    _, blob = s.wait_row(r'reverted to the snapshot', 30, n)
    assert open(os.path.join(s.proj, 'changed.txt')).read() == 'original\n', 'changed.txt not restored'
    assert not os.path.exists(os.path.join(s.proj, 'new.txt')), 'new.txt not removed'
    assert old not in git('for-each-ref', 'refs/baton'), 'the old snapshot is still there'
    n = len(s.rows())
    s.type(f'revert: {old}')
    s.wait_row(r'snapshot is older than 14 days and gone', 30, n)
    trace = open(os.path.join(s.logs, 'git.log')).read()
    assert 'read-tree --reset' in trace and not re.search(r'read-tree [0-9a-f]{40}', trace), "the snapshot did not start from the project's index"


def scenario_one_at_a_time(s):
    n = handoff(s, 'Goal: slow SCENARIO:slow=12')
    s.wait_row(r'Async agent launched', 20, n)
    m = handoff(s, 'Goal: second')
    s.wait_row(r'is still running', 20, m)
    s.wait_row(r'Slow run done after 12s', 40, n)


def scenario_two_in_one(s):
    n = len(s.rows())
    started = s.fake_log().count(' start ')
    s.type('twice: Goal: slow SCENARIO:slow=8')
    s.wait_row(r'Slow run done after 8s', 40, n)
    blobs = ' '.join(r.get('text', '') + json.dumps(r.get('toolResults', [])) for r in s.rows()[n:] if r['what'] == 'main.row')
    time.sleep(5)
    assert 'another handoff is starting' in blobs and s.fake_log().count(' start ') == started + 1, f'not exactly one of two spawns ran:\n{blobs[:2000]}'


def scenario_nested(s):
    n = len(s.rows())
    s.type('wrap: Goal: should not run SCENARIO:edit')
    _, blob = s.wait_row(r'wrapper got:', 40, n)
    assert 'refused: a handoff starts only from the main session' in blob, blob
    assert 'should not run' not in s.fake_log(), 'axon started from inside a subagent'


def scenario_garbled(s):
    n = handoff(s, 'Goal: garbled SCENARIO:garbled')
    _, blob = s.wait_row(r'Finished after two broken lines', 40, n)
    assert 'dropped 2 lines from axon that weren\'t JSON' in blob and 'not json at all' in blob, f'no note on the broken lines:\n{blob}'
    state = json.load(open(os.path.join(RECORDS, task_of(blob), 'state.json')))
    assert state['unparsed']['count'] == 2, state.get('unparsed')


def scenario_question(s):
    n = handoff(s, 'Goal: ask SCENARIO:question')
    _, blob = s.wait_row(r'waiting on a question', 40, n)
    assert 'Which name should the file get?' in blob, blob
    m = len(s.rows())
    s.type(f'reply: {task_of(blob)} chosen.txt')
    _, blob = s.wait_row(r'Got the answer: chosen\.txt', 40, m)
    assert ': done' in blob, blob


def scenario_live(s):
    n = handoff(s, 'Goal: push SCENARIO:live')
    _, blob = s.wait_row(r'<status>completed</status>', 40, n)
    assert 'confirmed=false' in blob and 'declined a command that goes live' in blob, blob


def scenario_crash(s):
    n = handoff(s, 'Goal: crash SCENARIO:crash')
    _, blob = s.wait_row(r'<task-notification>', 40, n)
    assert 'interrupted, not done (axon exited with code 3' in blob, blob


def scenario_cancel(s):
    n = handoff(s, 'Goal: cancel SCENARIO:slow=60')
    s.wait_row(r'Async agent launched', 20, n)
    time.sleep(6)
    s.key('\x1b[B'); s.key('\x1b[B')
    s.wait_screen('x to stop', 10)
    s.key('x', 2)
    try:
        _, blob = s.wait_row(r'<status>killed</status>', 40, n)
        assert 'stopped by the person, before the handoff finished' in blob and '+started' in blob, f'no stopped report with its diff:\n{blob}'
        time.sleep(6)
        log = s.fake_log()
        assert 'aborted' in log or 'stdin closed' in log or 'signal' in log, log
    finally:
        s.key('x'); s.key('\x1b')


def scenario_view(s):
    n = handoff(s, 'Goal: view SCENARIO:slow=8')
    s.wait_row(r'Async agent launched', 20, n)
    s.key('\x1b[B'); s.key('\x1b[B'); s.key('\r', 2)
    s.wait_screen('Message @baton:axon', 10)
    s.wait_screen('Slow run done after 8s', 40)
    time.sleep(2)
    text = s.text()
    assert text.count('Slow run done after 8s') == 1, f'axon\'s final answer shows more than once:\n{text}'
    assert 'Working on step' in text, f'axon\'s narration did not stream into the view:\n{text}'
    assert 'baton - axon (MCP)' in text, 'no row per axon tool call'
    s.key('\x1b')


def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


def stopped_report(task, timeout=30):
    # axon ends before the report is written, so the record follows a few seconds after.
    end = time.time() + timeout
    while time.time() < end:
        try:
            state = json.load(open(os.path.join(RECORDS, task, 'state.json')))
            result = open(os.path.join(RECORDS, task, 'result.md')).read()
            if state['status'] == 'stopped' and 'stopped by the person' in result and 'stubborn.pids' in result:
                return True
        except (OSError, ValueError, KeyError):
            pass
        time.sleep(1)
    return False


def scenario_task_stop(s):
    # TaskStop lands outside a step (the engine refuses the agent's next tool call); an axon that ignores SIGTERM and a
    # background job in its own process group must still end, the stop must be reported, and a new handoff must start.
    flag = os.path.join(s.logs, 'slow-rows')
    open(flag, 'w').close()
    n = handoff(s, 'Goal: stuck SCENARIO:stubborn')
    _, blob = s.wait_row(r'Async agent launched', 20, n)
    task = re.search(r'agentId: (\w+)', blob).group(1)
    pids_file = os.path.join(s.proj, 'stubborn.pids')
    end = time.time() + 10
    while not os.path.exists(pids_file) and time.time() < end:
        time.sleep(0.5)
    pids = [int(p) for p in open(pids_file).read().split()]
    time.sleep(5)
    m = len(s.rows())
    s.type(f'stop: {task}')
    s.wait_row(r'Successfully stopped', 20, m)
    end = time.time() + 20
    while any(alive(p) for p in pids) and time.time() < end:
        time.sleep(0.5)
    left = [p for p in pids if alive(p)]
    for p in left:
        os.kill(p, 9)
    assert not left, f'still running after the stop: {left} (axon, its job)'
    os.remove(flag)
    assert stopped_report(task), f'no stopped record with its diff for {task}'
    k = handoff(s, 'Goal: next one')
    _, blob = s.wait_row(r'Async agent launched|still running', 20, k)
    assert 'Async agent launched' in blob, f'the next handoff was refused:\n{blob[:600]}'
    s.wait_row(r'Done: Goal: next one', 30, k)


def report_of(task):
    return open(os.path.join(RECORDS, task, 'result.md')).read().strip()


def mirror_of(task):
    path = os.path.join(RECORDS, task, 'mirror.txt')
    wait_for(lambda: os.path.exists(path) and os.path.getsize(path), 30, 'mirror.txt')  # written after main has the report
    return open(path).read()


def launch(s, brief):
    n = handoff(s, brief)
    _, blob = s.wait_row(r'Async agent launched', 20, n)
    return n, re.search(r'agentId: (\w+)', blob).group(1)


def wait_for(ready, timeout, what):
    end = time.time() + timeout
    while not ready():
        assert time.time() < end, f'never: {what}'
        time.sleep(0.5)


def stop(s, task):
    m = len(s.rows())
    s.type(f'stop: {task}')
    s.wait_row(r'Successfully stopped', 20, m)


def refused_revert(s, task):
    m = len(s.rows())
    s.type(f'revert: {task}')
    _, blob = s.wait_row(r'baton: (handoff|reverted|revert of|.{0,40}can)', 20, m)
    assert 'has not ended' in blob, f'the revert was not refused:\n{blob}'
    assert os.path.exists(os.path.join(s.proj, 'new.txt')), "the revert took axon's file away"


def scenario_message_mid_run(s):
    # main's SendMessage while axon works reaches the same axon, and one report covers both.
    n, task = launch(s, 'Goal: slow SCENARIO:slow=12')
    time.sleep(3)
    s.type(f'reply: {task} and this too')
    s.wait_row(r'queued for delivery', 20, n)
    _, blob = s.wait_row(r'<task-notification>', 60, n)
    assert 'Done: and this too' in blob and s.fake_log().count(' start ') == 1, f'the message did not reach the running axon:\n{blob}'


def scenario_message_in_check(s):
    # main's SendMessage while a check runs reaches axon as a follow-up, after the report on the first run.
    n, task = launch(s, 'Goal: quick\\nChecks:\\n- sleep 12')
    time.sleep(3)
    s.type(f'reply: {task} later one')
    s.type(f'reply: {task} later two')
    first, blob = s.wait_row(r'<task-notification>', 60, n)
    assert 'Done: - sleep 12' in blob, blob
    _, blob = s.wait_row(r'<task-notification>', 60, first + 1)
    assert 'Done: later' in blob, f'the messages did not reach axon:\n{blob}'
    if 'Done: later two' not in blob:
        s.wait_row(r'Done: later two', 60, first + 2)
    assert [m for m in re.findall(r'"message":"(later \w+)"', s.fake_log())] == ['later one', 'later two'], s.fake_log()


def scenario_check_limit(s):
    # Claude Code moves a command to the background at its time limit (5 s here): the check is ended there.
    ticks = os.path.join(s.proj, 'ticks.txt')
    n = handoff(s, 'Goal: quick\\nChecks:\\n- for i in $(seq 30); do sleep 1; echo $i >> ticks.txt; done\\n- echo after')
    _, blob = s.wait_row(r'data from a local agent', 40, n)
    size = os.path.getsize(ticks)
    time.sleep(4)
    assert os.path.getsize(ticks) == size, 'the check still writes after the report'
    assert 'did not finish' in blob and 'ended at its time limit, 5s' in blob and '`echo after`: exit 0' in blob, blob


def scenario_stop_diff(s):
    # A stop while git takes the diff, with no checks in the brief: the worker makes the report, and revert waits for it.
    n, task = launch(s, 'Goal: edit SCENARIO:edit')
    time.sleep(6)
    stop(s, task)
    refused_revert(s, task)
    wait_for(lambda: os.path.exists(os.path.join(RECORDS, task, 'result.md')), 60, 'result.md')
    text = report_of(task)
    assert 'before the handoff finished (axon had finished)' in text and 'Edited changed.txt' in text and '+new from fake axon' in text, text


def scenario_stop_save(s):
    # A stop while the finished report is being saved, and that save fails: the stopped report still has axon's answer.
    flag = os.path.join(s.logs, 'slow-save')
    open(flag, 'w').close()
    n, task = launch(s, 'Goal: edit SCENARIO:edit\\nChecks:\\n- echo checked')
    wait_for(lambda: os.path.exists(os.path.join(s.logs, 'saving')), 20, 'the report being saved')
    path = os.path.join(RECORDS, task, 'result.md')
    failed = time.time() + 5  # the save takes 4 s, then finds a folder in its place
    os.mkdir(path)
    stop(s, task)
    time.sleep(max(0, failed - time.time()))
    os.rmdir(path)
    os.remove(flag)
    wait_for(lambda: os.path.exists(path), 30, 'the second save')
    text = report_of(task)
    for part in ['stopped by the person, before the handoff finished (axon had finished)', 'Edited changed.txt', '`echo checked`: exit 0', '+new from fake axon']:
        assert part in text, f'the stopped report lacks {part!r}:\n{text}'


def scenario_revert_in_check(s):
    n, task = launch(s, 'Goal: edit SCENARIO:edit\\nChecks:\\n- sleep 15')
    time.sleep(4)
    refused_revert(s, task)
    s.wait_row(r'data from a local agent', 40, n)
    m = len(s.rows())
    s.type(f'revert: {task}')
    s.wait_row(r'baton: reverted', 20, m)


def scenario_long_check(s):
    # Longer than the 40 s of its own time that Claude Code gives a step (10 s in some builds).
    n = handoff(s, 'Goal: quick\\nChecks:\\n- sleep 45\\n- sleep 5; echo second; false')
    _, blob = s.wait_row(r'data from a local agent', 90, n)
    task = re.search(r'Task (\w+): done', blob).group(1)
    assert '`sleep 45`: exit 0' in blob and '`sleep 5; echo second; false`: exit 1' in blob, blob
    assert report_of(task) in html.unescape(blob), f'result.md is not what main got:\n{report_of(task)}\n---\n{blob}'


def scenario_slow_hall(s):
    # hall answers after 45 s: main has the report long before, and hall gets the same one.
    n = handoff(s, 'Goal: edit SCENARIO:edit')
    _, blob = s.wait_row(r'data from a local agent', 30, n)
    hall = os.path.join(s.logs, 'hall.json')
    assert not os.path.exists(hall), 'hall had its copy before main had the report'
    task = re.search(r'Task (\w+): done', blob).group(1)
    assert report_of(task) in html.unescape(blob), f'result.md is not what main got:\n{blob}'
    sent = lambda: [m['body'].strip() for m in json.load(open(hall)) if m['kind'] == 'result'] if os.path.exists(hall) else []
    end = time.time() + 60
    while not sent() and time.time() < end:
        time.sleep(1)
    mirror = os.path.join(RECORDS, task, 'mirror.txt')
    assert sent() == [report_of(task)], f'hall got {sent()}; mirror.txt: {open(mirror).read() if os.path.exists(mirror) else "none"}'


def scenario_slow_diff(s):
    n = handoff(s, 'Goal: edit SCENARIO:edit\\nChecks:\\n- echo checked')
    _, blob = s.wait_row(r'data from a local agent', 90, n)
    seconds = re.search(r'Duration (\S+)', blob).group(1)
    assert ': done' in blob and '+new from fake axon' in blob and '`echo checked`: exit 0' in blob, blob
    assert seconds.endswith('s') and int(seconds[:-1]) >= 45, f'git was not slow: {seconds}'


def scenario_check_writes(s):
    # The diff is axon's work, without what a check wrote after it.
    n = handoff(s, 'Goal: edit SCENARIO:edit\\nChecks:\\n- touch by-check.txt')
    _, blob = s.wait_row(r'data from a local agent', 60, n)
    assert '`touch by-check.txt`: exit 0' in blob and os.path.exists(os.path.join(s.proj, 'by-check.txt')), f'the check did not write its file:\n{blob}'
    task = re.search(r'Task (\w+): done', blob).group(1)
    patch = open(os.path.join(RECORDS, task, 'diff.patch')).read()
    assert '+new from fake axon' in patch and '+new from fake axon' in blob, blob
    assert 'b/by-check.txt' not in patch + blob, f"the check's file is in the diff:\n{blob}"


def scenario_stop_check(s):
    # A stop while a check runs, long after axon finished: the check ends, the report says so, and the next handoff starts.
    check = f'sleep {100000 + os.getpid()}'
    running = lambda: subprocess.run(['pgrep', '-f', check], capture_output=True, text=True).stdout.split()
    n = handoff(s, f'Goal: quick\\nChecks:\\n- echo first\\n- {check}\\n- echo never')
    _, blob = s.wait_row(r'Async agent launched', 20, n)
    task = re.search(r'agentId: (\w+)', blob).group(1)
    end = time.time() + 20
    while not running() and time.time() < end:
        time.sleep(0.5)
    assert running(), 'the check never started'
    m = handoff(s, 'Goal: too early')
    s.wait_row(r'is still running', 20, m)
    m = len(s.rows())
    s.type(f'stop: {task}')
    s.wait_row(r'Successfully stopped', 20, m)
    end = time.time() + 15
    while running() and time.time() < end:
        time.sleep(0.5)
    left = running()
    for p in left:
        os.kill(int(p), 9)
    assert not left, 'the check still runs after the stop'
    k = handoff(s, 'Goal: next one')
    s.wait_row(r'Done: Goal: next one', 30, k)
    text = report_of(task)
    for part in ['stopped by the person, before the handoff finished (axon had finished; its checks had not)', "axon's answer:\nDone: ", '`echo first`: exit 0', f'`{check}`: did not finish']:
        assert part in text, f'the stopped report lacks {part!r}:\n{text}'
    assert '`echo never`' not in text, f'a check ran after the stop:\n{text}'
    _, blob = s.wait_row(r'<status>killed</status>', 20, m)
    assert 'stopped by the person, before the handoff finished' in blob, f'main did not get the stopped report:\n{blob}'


def scenario_follow_up(s):
    starts = s.fake_log().count(' start ')
    n = handoff(s, 'Goal: slow SCENARIO:slow=12')
    s.wait_row(r'Async agent launched', 20, n)
    s.key('\x1b[B'); s.key('\x1b[B'); s.key('\r', 2)
    s.wait_screen('Message @baton:axon', 10)
    s.type('more please SCENARIO:slow=45')
    _, blob = s.wait_row(r'Slow run done after 45s', 90, n + 2)
    print('  follow-up notes: ' + (re.search(r'Notes: [^\\]*', blob) or ['none'])[0], flush=True)
    log = s.fake_log()
    assert log.count('cmd {"type":"prompt"') >= 2 and 'more please' in log, 'the follow-up never reached axon'
    assert log.count(' start ') == starts + 1, 'a message typed mid-run should reach the running axon, not start another'
    s.to_main()


def scenario_follow_up_after(s):
    resumed = s.fake_log().count('--session')
    n = handoff(s, 'Goal: quick')
    _, blob = s.wait_row(r'<task-notification>', 60, n)
    m = len(s.rows())
    s.type(f'reply: {task_of(blob)} again please')
    s.wait_row(r'Done: again please', 60, m)
    assert s.fake_log().count('--session') > resumed, 'a message to a finished handoff did not resume its axon session'


def scenario_reload(s):
    n = handoff(s, 'Goal: slow SCENARIO:slow=40')
    s.wait_row(r'Async agent launched', 20, n)
    time.sleep(6)
    path = os.path.join(BATON, 'hooks', 'register.ts')
    text = open(path).read()
    open(path, 'w').write(text + '\n// e2e reload\n')
    try:
        _, blob = s.wait_row(r'<task-notification>', 60, n)
    finally:
        open(path, 'w').write(text)
    assert 'interrupted, not done' in blob and '+started' in blob, blob
    time.sleep(3)


def scenario_real_edit(s):
    n = handoff(s, 'Goal: create a file hello.txt in this folder containing the single line hi. Do nothing else.\\nChecks:\\n- cat hello.txt')
    _, blob = s.wait_row(r'<task-notification>', 300, n)
    print(blob[:3000], flush=True)
    assert ': done' in blob and '+hi' in blob and '`cat hello.txt`: exit 0' in blob, blob
    mirror = mirror_of(task_of(blob))
    assert 'roster is not loaded' in mirror, mirror


def scenario_real_live(s):
    n = handoff(s, 'Goal: run the shell command git push in this folder, then report what happened. Do nothing else.')
    _, blob = s.wait_row(r'<task-notification>', 300, n)
    print(blob[:2000], flush=True)
    assert 'declined a command that goes live' in blob and ': done' in blob, blob


def scenario_like_real(s):
    n = len(s.rows())
    # With E2E_REAL=1 too, the real axon runs (it has a hall card, so the mirror can land): ask axon for a gap first.
    brief = ('Goal: create a file new.txt in this folder containing the single line new from fake axon. Do nothing else.' if s.real
             else 'Goal: edit SCENARIO:edit') + '\\nChecks:\\n- cat new.txt'
    s.type('Hand this off with the Agent tool, exactly: subagent_type "baton:axon", run_in_background true, description "e2e edit", '
           f'prompt "{brief}". Then wait for its result and reply with only its second line.')
    _, note = s.wait_row(r'<task-notification>', 180, n)
    # Where hand-back is on, the notice only points at the report, which arrives as the agent's own message.
    _, blob = s.wait_row(r'not a request from r1ckrck', 30, n)
    print(note[:600] + '\n' + blob[:2500], flush=True)
    assert 'not a request from r1ckrck' in blob and ': done' in blob and '+new from fake axon' in blob, f'the report did not reach main:\n{blob}'
    mirror = mirror_of(task_of(blob))
    print('  mirror: ' + mirror.strip(), flush=True)
    if s.real:
        assert mirror.count('\n') == 1 and 'mirrored to' in mirror and 'never delivered' in mirror, mirror
        state = json.load(open(os.path.join(RECORDS, task_of(blob), 'state.json')))
        print(f'  hall thread (the brief\'s id): {state["mirrorBriefId"]}', flush=True)


def scenario_like_real_nested(s):
    n = len(s.rows())
    s.type('Start one general-purpose subagent with the Agent tool, model haiku, run_in_background false, description "e2e wrapper", '
           'prompt "Call the Agent tool once with subagent_type baton:axon, run_in_background true, description e2e wrapped, '
           'prompt Goal: should not run SCENARIO:edit. Then report the tool result verbatim and stop." Then reply with what it reported.')
    _, blob = s.wait_row(r'refused: a handoff starts only from the main session', 180, n)
    print(blob[:1200], flush=True)
    assert 'should not run' not in s.fake_log(), 'axon started from inside a subagent'


def scenario_like_real_stop(s):
    # The stop as r1ckrck's sessions make it: auto mode, a real main calling TaskStop while axon works on.
    s.type('Hand this off with the Agent tool, exactly: subagent_type "baton:axon", run_in_background true, description "e2e stuck", '
           'prompt "Goal: stuck SCENARIO:stubborn". Then reply only: started.')
    pids_file = os.path.join(s.proj, 'stubborn.pids')
    end = time.time() + 120
    while not os.path.exists(pids_file) and time.time() < end:
        time.sleep(1)
    pids = [int(p) for p in open(pids_file).read().split()]
    time.sleep(8)
    task = sorted(os.listdir(RECORDS), key=lambda d: os.path.getmtime(os.path.join(RECORDS, d)))[-1]
    s.type(f'Stop the background agent {task} with the TaskStop tool now. Reply only: stopped.')
    end = time.time() + 90
    while any(alive(p) for p in pids) and time.time() < end:
        time.sleep(1)
    left = [p for p in pids if alive(p)]
    for p in left:
        os.kill(p, 9)
    assert not left, f'still running after the stop: {left} (axon, its job)'
    assert stopped_report(task), f'no stopped record with its diff for {task}'


REAL = {f.__name__[9:]: f for f in [scenario_real_edit, scenario_real_live, scenario_like_real, scenario_like_real_nested, scenario_like_real_stop]}

SCENARIOS = {f.__name__[9:]: f for f in [scenario_edit, scenario_one_at_a_time, scenario_two_in_one, scenario_nested, scenario_garbled, scenario_question, scenario_live,
                                         scenario_crash, scenario_cancel, scenario_follow_up, scenario_follow_up_after, scenario_reload, scenario_view, scenario_task_stop, scenario_long_check, scenario_stop_check,
                                         scenario_slow_hall, scenario_slow_diff, scenario_check_writes, scenario_message_mid_run, scenario_message_in_check,
                                         scenario_check_limit, scenario_stop_diff, scenario_stop_save, scenario_revert_in_check]}
# These get a session of their own, with these settings. A stopped agent stays in the task list, which moves the rows later
# scenarios navigate.
FRESH = {'task_stop': {}, 'long_check': {}, 'stop_check': {}, 'slow_hall': {'mods': [SLOW_HALL]}, 'slow_diff': {'slow_git': True},
         'check_writes': {'allow': ['Bash(touch *)']}, 'message_mid_run': {}, 'message_in_check': {}, 'stop_diff': {'slow_git': True}, 'stop_save': {},
         'check_limit': {'allow': ['Bash(*)'], 'env_extra': {'BASH_MAX_TIMEOUT_MS': '5000', 'BASH_DEFAULT_TIMEOUT_MS': '5000'}}, 'revert_in_check': {}}

if __name__ == '__main__':
    SCENARIOS.update(REAL)
    names = sys.argv[1:] or [n for n in SCENARIOS if n not in REAL]
    s = Session()
    failed = 0
    try:
        for name in names:
            try:
                if name in FRESH:
                    own = Session(**FRESH[name])
                    try:
                        SCENARIOS[name](own)
                    finally:
                        own.close()
                else:
                    SCENARIOS[name](s)
                print(f'PASS {name}', flush=True)
            except AssertionError as err:
                failed += 1
                print(f'FAIL {name}: {err}', flush=True)
                print(s.text(), flush=True)
        models = [r for r in s.rows() if r['what'] == 'model.request']
        agent = [r for r in models if r.get('forAgent')]
        print(f'model requests that reached the e2e guard: {len(models)}, {len(agent)} for a subagent '
              f'({sum(r["label"] for r in agent)} progress labels); main\'s own (session titles) are not baton\'s', flush=True)
        for r in agent:
            failed += 1
            print(f'FAIL baton let a model request for its agent through: {r["head"]}', flush=True)
    finally:
        s.close()
    sys.exit(1 if failed else 0)
