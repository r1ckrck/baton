"""SPIKE, not the product. Runs a command in a pseudo-terminal off-screen, keeps a rendered screen
(pyte), and takes commands from a FIFO: `keys <python literal>` types, `dump <name>` writes the
screen to <dir>/screen-<name>.txt, `quit` ends. The latest screen is also written every 5 s.
Usage: python tui.py <dir> <cols> <rows> -- <command...>
"""
import ast, os, sys, time, select
import pexpect, pyte

d, cols, rows = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
cmd = sys.argv[sys.argv.index('--') + 1:]
fifo = os.path.join(d, 'ctl')
if not os.path.exists(fifo):
    os.mkfifo(fifo)
screen = pyte.Screen(cols, rows)
stream = pyte.ByteStream(screen)
child = pexpect.spawn(cmd[0], cmd[1:], dimensions=(rows, cols), env=os.environ.copy())
ctl = os.open(fifo, os.O_RDONLY | os.O_NONBLOCK)
pending = b''
last = 0.0

def dump(name):
    with open(os.path.join(d, f'screen-{name}.txt'), 'w') as f:
        f.write(f'# {time.strftime("%H:%M:%S")}\n' + '\n'.join(line.rstrip() for line in screen.display) + '\n')

while child.isalive():
    r, _, _ = select.select([child.child_fd, ctl], [], [], 1.0)
    if child.child_fd in r:
        try:
            stream.feed(os.read(child.child_fd, 65536))
        except OSError:
            break
    if ctl in r:
        data = os.read(ctl, 65536)
        if not data:
            os.close(ctl)
            ctl = os.open(fifo, os.O_RDONLY | os.O_NONBLOCK)
        pending += data
        while b'\n' in pending:
            line, pending = pending.split(b'\n', 1)
            verb, _, arg = line.decode().partition(' ')
            if verb == 'keys':
                try:
                    child.send(ast.literal_eval(arg))
                except (SyntaxError, ValueError) as err:
                    print(f'bad keys {arg!r}: {err}', flush=True)
            elif verb == 'dump':
                dump(arg)
            elif verb == 'quit':
                child.terminate(force=True)
    if time.time() - last > 5:
        dump('latest')
        last = time.time()
dump('final')
