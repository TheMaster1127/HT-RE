import os
import sys
import pty
import fcntl
import termios
import struct
import subprocess
import threading
import queue
import re
import shlex
import shutil
import tempfile
import time
import base64
from datetime import datetime
from pathlib import Path

from backend.utils import run_cmd, validate

# Resolve bin-debug-friendly directory cleanly across bundled, installed, and repo locations
_HERE = os.path.dirname(os.path.abspath(__file__))
_BDF_CANDIDATES = [
    os.path.join(_HERE, "bdf"),
    "/opt/bin-debug-friendly",
    os.path.expanduser("~/.local/share/bin-debug-friendly"),
    os.path.abspath(os.path.join(_HERE, "..", "..", "bin-debug-friendly")),
    os.path.expanduser("~/GitHub_Projects/bin-debug-friendly"),
]
BDF_DIR = next((p for p in _BDF_CANDIDATES if os.path.isdir(os.path.join(p, "src"))), None)
if BDF_DIR and BDF_DIR not in sys.path:
    sys.path.insert(0, BDF_DIR)

if BDF_DIR:
    from src.elf_utils import parse_elf
    from src.gdb_session import GdbSession
    from src.mapper import run_execution_mapper
    from src.sandbox import SandboxEnv, detect_host_arch, find_qemu_binary, needs_qemu
    import heap_dump as bdf_heap_dump
    import stack_strings as bdf_stack_strings
else:
    GdbSession = None

RUNS_DIR = os.path.abspath(".htre_debug_runs")
os.makedirs(RUNS_DIR, exist_ok=True)

tui_sessions = {}
map_jobs = {}
heap_jobs = {}
trace_sessions = {}


def _parse_stdin_lines(raw_text):
    if raw_text is None:
        return []
    s = str(raw_text)
    if s == "":
        return []
    normalized = s.replace("\\r\\n", "\n").replace("\\n", "\n")
    return normalized.split("\n")


def _make_interactive_stdin_handler(job, prequeued_lines):
    def handler(proactive=False):
        if prequeued_lines:
            return prequeued_lines.pop(0)

        job['waiting_for_stdin'] = True
        job['stdin_proactive'] = bool(proactive)
        try:
            val = job['stdin_reply_q'].get(timeout=300)
            return val
        except queue.Empty:
            return None
        finally:
            job['waiting_for_stdin'] = False

    return handler


def _get_bdf_main_cmd():
    if BDF_DIR:
        main_py = os.path.join(BDF_DIR, "main.py")
        if os.path.isfile(main_py):
            return [sys.executable, main_py]
    which_bdf = shutil.which("bin-debug-friendly")
    if which_bdf:
        return [which_bdf]
    raise RuntimeError(
        "bin-debug-friendly not found! Copy it to backend/bdf/ or install it with ./install.sh."
    )


# --- NATIVE PTY TUI CONTROLLER ---
def handle_tui_start(data):
    binary_path = data.get('binary_path', '')
    if not validate(binary_path):
        return {'error': 'Invalid binary path.'}

    handle_tui_stop(data)

    try:
        base_cmd = _get_bdf_main_cmd()
    except RuntimeError as e:
        return {'error': str(e)}

    start_at_main = bool(data.get('start_at_main', False))
    use_sandbox = bool(data.get('sandbox', True))
    record_enabled = bool(data.get('record', False))
    target_args_raw = (data.get('target_args') or '').strip()
    cols = max(40, int(data.get('cols') or 130))
    rows = max(15, int(data.get('rows') or 38))

    cmd = list(base_cmd) + [os.path.abspath(binary_path)]
    if start_at_main:
        cmd.append("-m")
    if record_enabled:
        cmd.append("--record")
    if not use_sandbox:
        cmd.append("--no-sandbox")
    if target_args_raw:
        cmd.extend(["-A", target_args_raw])

    try:
        master_fd, slave_fd = pty.openpty()

        winsize = struct.pack("HHHH", rows, cols, 0, 0)
        fcntl.ioctl(master_fd, termios.TIOCSWINSZ, winsize)

        env = os.environ.copy()
        env["TERM"] = "xterm-256color"
        env["COLUMNS"] = str(cols)
        env["LINES"] = str(rows)

        proc = subprocess.Popen(
            cmd,
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            close_fds=True,
            env=env,
            cwd=RUNS_DIR,
        )
        os.close(slave_fd)

        fl = fcntl.fcntl(master_fd, fcntl.F_GETFL)
        fcntl.fcntl(master_fd, fcntl.F_SETFL, fl | os.O_NONBLOCK)

        out_queue = queue.Queue()

        def pty_reader():
            while proc.poll() is None:
                try:
                    chunk = os.read(master_fd, 4096)
                    if not chunk:
                        break
                    out_queue.put(chunk.decode('utf-8', errors='replace'))
                except (BlockingIOError, InterruptedError):
                    time.sleep(0.015)
                except Exception:
                    break

            try:
                while True:
                    chunk = os.read(master_fd, 4096)
                    if not chunk:
                        break
                    out_queue.put(chunk.decode('utf-8', errors='replace'))
            except Exception:
                pass

        threading.Thread(target=pty_reader, daemon=True).start()

        tui_sessions[binary_path] = {
            'proc': proc,
            'master_fd': master_fd,
            'out_queue': out_queue,
            'start_time': time.time(),
        }

        if not use_sandbox:
            time.sleep(0.1)
            try:
                os.write(master_fd, b"\nyes\nI know\n")
            except Exception:
                pass

        return {'status': 'started'}

    except Exception as e:
        return {'error': f'Failed to spawn PTY: {str(e)}'}


def handle_tui_input(data):
    binary_path = data.get('binary_path', '')
    sess = tui_sessions.get(binary_path)
    if not sess or sess['proc'].poll() is not None:
        return {'error': 'Session not running'}

    text = data.get('text', '')
    raw_bytes = data.get('raw', None)

    try:
        payload = bytes.fromhex(raw_bytes) if raw_bytes is not None else text.encode('utf-8')
        os.write(sess['master_fd'], payload)
        return {'status': 'ok'}
    except Exception as e:
        return {'error': str(e)}


def handle_tui_poll(data):
    binary_path = data.get('binary_path', '')
    sess = tui_sessions.get(binary_path)
    if not sess:
        return {'running': False, 'output': ''}

    chunks = []
    try:
        while True:
            chunks.append(sess['out_queue'].get_nowait())
    except queue.Empty:
        pass

    running = (sess['proc'].poll() is None)
    return {'running': running, 'output': ''.join(chunks)}


def handle_tui_resize(data):
    binary_path = data.get('binary_path', '')
    sess = tui_sessions.get(binary_path)
    if not sess or sess['proc'].poll() is not None:
        return {'status': 'ignored'}

    cols = max(30, int(data.get('cols') or 130))
    rows = max(10, int(data.get('rows') or 38))
    try:
        winsize = struct.pack("HHHH", rows, cols, 0, 0)
        fcntl.ioctl(sess['master_fd'], termios.TIOCSWINSZ, winsize)
        return {'status': 'ok'}
    except Exception as e:
        return {'error': str(e)}


def handle_tui_stop(data):
    binary_path = data.get('binary_path', '')
    sess = tui_sessions.pop(binary_path, None)
    if sess:
        try:
            sess['proc'].terminate()
            sess['proc'].wait(timeout=1.0)
        except Exception:
            try:
                sess['proc'].kill()
            except Exception:
                pass
        try:
            os.close(sess['master_fd'])
        except Exception:
            pass
    return {'status': 'stopped'}


# --- EXECUTION MAPPER (--map) ---
def handle_debug_map(data):
    binary_path = data.get('binary_path', '')
    if not validate(binary_path):
        return {'error': 'Invalid binary path.'}
    if not BDF_DIR or GdbSession is None:
        return {'error': 'bin-debug-friendly modules not found.'}

    func_spec = (data.get('func_spec') or '').strip() or None
    start_at_main = bool(data.get('start_at_main', False))
    dump_stack_syscalls = bool(data.get('dump_stack_syscalls', False))
    use_sandbox = bool(data.get('sandbox', True))
    target_args_raw = (data.get('target_args') or '').strip()
    prequeued = _parse_stdin_lines(data.get('stdin_input', ''))

    try:
        target_args = shlex.split(target_args_raw) if target_args_raw else []
    except ValueError as e:
        return {'error': f'Invalid target args: {e}'}

    job = {
        'done': False,
        'error': None,
        'result': None,
        'waiting_for_stdin': False,
        'stdin_proactive': False,
        'stdin_reply_q': queue.Queue(),
    }
    map_jobs[binary_path] = job

    def worker():
        session = None
        try:
            elf = parse_elf(Path(binary_path).resolve())
            sandbox = SandboxEnv(enabled=use_sandbox)
            session = GdbSession(Path(binary_path).resolve(), elf, sandbox, target_args=target_args)
            session.stdin_prompt_handler = _make_interactive_stdin_handler(job, prequeued)
            session.start_gdb()

            out_dir = run_execution_mapper(
                session,
                func_spec=func_spec,
                dump_stack_syscalls=dump_stack_syscalls,
                start_at_main=start_at_main,
            )

            final_dir = Path(RUNS_DIR) / out_dir.name
            if out_dir.resolve() != final_dir.resolve():
                if final_dir.exists():
                    shutil.rmtree(final_dir, ignore_errors=True)
                shutil.move(str(out_dir), str(final_dir))

            summary_p = final_dir / "summary.txt"
            sys_p = final_dir / "syscalls_trace.txt"
            trace_p = final_dir / "full_trace.txt"

            job['result'] = {
                'run_dir': str(final_dir),
                'summary': summary_p.read_text(errors='replace') if summary_p.exists() else '',
                'syscalls': sys_p.read_text(errors='replace')[:150000] if sys_p.exists() else '',
                'full_trace': trace_p.read_text(errors='replace')[:150000] if trace_p.exists() else '',
            }
        except (Exception, SystemExit) as e:
            job['error'] = str(e)
        finally:
            job['waiting_for_stdin'] = False
            if session:
                try:
                    session.close()
                except Exception:
                    pass
            job['done'] = True

    threading.Thread(target=worker, daemon=True).start()
    return {'status': 'started'}


def handle_debug_map_poll(data):
    binary_path = data.get('binary_path', '')
    job = map_jobs.get(binary_path)
    if not job:
        return {'done': True, 'error': 'No mapper job active.'}
    return {
        'done': job['done'],
        'error': job['error'],
        'result': job['result'],
        'waiting_for_stdin': job.get('waiting_for_stdin', False),
    }


def handle_debug_map_input(data):
    binary_path = data.get('binary_path', '')
    job = map_jobs.get(binary_path)
    if not job or job['done']:
        return {'error': 'No active mapper job.'}
    if data.get('cancel'):
        job['stdin_reply_q'].put(None)
    else:
        job['stdin_reply_q'].put(data.get('text', ''))
    return {'status': 'ok'}


# --- LIFECYCLE HEAP DUMPER ---
def handle_debug_heap_dump(data):
    binary_path = data.get('binary_path', '')
    if not validate(binary_path):
        return {'error': 'Invalid binary path.'}
    if not BDF_DIR or GdbSession is None:
        return {'error': 'bin-debug-friendly modules not found.'}

    prequeued = _parse_stdin_lines(data.get('stdin_input', ''))
    min_len = max(1, int(data.get('min_len') or 4))
    top_n = max(1, int(data.get('top_n') or 100))
    use_sandbox = bool(data.get('sandbox', True))
    target_args_raw = (data.get('target_args') or '').strip()

    try:
        target_args = shlex.split(target_args_raw) if target_args_raw else []
    except ValueError as e:
        return {'error': f'Invalid target args: {e}'}

    job = {
        'done': False,
        'error': None,
        'result': None,
        'waiting_for_stdin': False,
        'stdin_proactive': False,
        'stdin_reply_q': queue.Queue(),
        'read_count': 0,
    }
    heap_jobs[binary_path] = job

    def worker():
        session = None
        try:
            bin_p = Path(binary_path).resolve()
            elf = parse_elf(bin_p)
            sandbox = SandboxEnv(enabled=use_sandbox)
            session = GdbSession(bin_p, elf, sandbox, target_args=target_args)
            stdin_handler = _make_interactive_stdin_handler(job, prequeued)
            session.stdin_prompt_handler = stdin_handler

            session.start_gdb()
            session.advance_to_entry_point()

            bp_tags = bdf_heap_dump.install_post_stdin_traps(session)
            session.send('-interpreter-exec console "catch syscall read"')

            seen_strings = {}
            heap_chunks = []
            last_chunk = None

            safety = 0
            while not session.exited and len(heap_chunks) < bdf_heap_dump.MAX_HEAP_SNAPSHOTS and safety < 250:
                safety += 1
                stopped = session.run_or_continue(restart_if_exited=False)
                if session.exited or not stopped:
                    break
                reason = stopped.get("reason", "")

                if reason == "syscall-entry":
                    sc_name = stopped.get("syscall-name", "")
                    sc_num = stopped.get("syscall-number", "")
                    if sc_name == "read" or sc_num in ("0", "3", "63"):
                        regs = session.get_registers()
                        fd_reg = "rdi" if elf.arch == "x86_64" else ("ebx" if elf.arch == "i386" else "x0")
                        if regs.get(fd_reg, 0) == 0:
                            job['read_count'] += 1
                            tag = "pre-stdin" if job['read_count'] == 1 else f"pre-stdin-{job['read_count']}"
                            snap0 = bdf_heap_dump.snapshot_heap(session, tag, seen_strings, min_len)
                            if snap0 is not None and snap0 != last_chunk:
                                heap_chunks.append(snap0)
                                last_chunk = snap0
                            user_line = stdin_handler(proactive=True)
                            if user_line is None:
                                session.send("-break-delete")
                                break
                            session.write_target_stdin(user_line)
                    elif sc_name in ("exit", "exit_group") or sc_num in ("60", "231", "252", "93", "94"):
                        snap = bdf_heap_dump.snapshot_heap(session, "pre-exit", seen_strings, min_len)
                        if snap is not None and snap != last_chunk:
                            heap_chunks.append(snap)
                            last_chunk = snap
                        session.send("-break-delete")
                        session.run_or_continue(restart_if_exited=False)
                        break

                elif reason == "breakpoint-hit":
                    bkptno = str(stopped.get("bkptno", ""))
                    tag = bp_tags.get(bkptno, "post-stdin")
                    if bdf_heap_dump._caller_is_main_binary(session):
                        snap = bdf_heap_dump.snapshot_heap(session, tag, seen_strings, min_len)
                        if snap is not None and snap != last_chunk:
                            heap_chunks.append(snap)
                            last_chunk = snap

            if not session.exited:
                session.send("-break-delete")
                session.run_or_continue(restart_if_exited=False)

            if not heap_chunks and not seen_strings:
                job['error'] = "Target never allocated a [heap] mapping (no malloc/heap usage detected)."
                return

            ts = datetime.now().strftime("%d-%m-%Y_%H-%M-%S")
            out_dir = Path(RUNS_DIR) / f"{bin_p.name}_heapdump_{ts}"
            out_dir.mkdir(parents=True, exist_ok=True)

            combined_heap = b"".join(heap_chunks)
            (out_dir / "heap.bin").write_bytes(combined_heap)

            sorted_strings = sorted(seen_strings.items(), key=lambda kv: (-len(kv[0]), kv[1][0]))
            (out_dir / "heap.strings.txt").write_text(
                "".join(f"0x{addr:016x}  [{tag}]  {s}\n" for s, (addr, tag) in sorted_strings),
                encoding="utf-8",
            )

            session.pop_target_output()
            stdout = session.get_all_target_stdout() or ""
            (out_dir / "stdout.txt").write_text(stdout, encoding="utf-8")

            job['result'] = {
                'out_dir': str(out_dir),
                'snapshots': len(heap_chunks),
                'total_bytes': len(combined_heap),
                'stdout': stdout,
                'strings': [
                    {'addr': f"0x{addr:016x}", 'tag': tag, 'string': s}
                    for s, (addr, tag) in sorted_strings[:top_n]
                ],
                'total_strings': len(sorted_strings),
            }
        except (Exception, SystemExit) as e:
            job['error'] = str(e)
        finally:
            job['waiting_for_stdin'] = False
            if session:
                try:
                    session.close()
                except Exception:
                    pass
            job['done'] = True

    threading.Thread(target=worker, daemon=True).start()
    return {'status': 'started'}


def handle_debug_heap_poll(data):
    binary_path = data.get('binary_path', '')
    job = heap_jobs.get(binary_path)
    if not job:
        return {'done': True, 'error': 'No heap dump job active.'}
    return {
        'done': job['done'],
        'error': job['error'],
        'result': job['result'],
        'waiting_for_stdin': job.get('waiting_for_stdin', False),
        'read_count': job.get('read_count', 0),
    }


def handle_debug_heap_input(data):
    binary_path = data.get('binary_path', '')
    job = heap_jobs.get(binary_path)
    if not job or job['done']:
        return {'error': 'No active heap dump job.'}
    if data.get('cancel'):
        job['stdin_reply_q'].put(None)
    else:
        job['stdin_reply_q'].put(data.get('text', ''))
    return {'status': 'ok'}


# --- DYNAMIC STACK & REGISTER STRINGS ---
def handle_debug_stack_strings(data):
    if not BDF_DIR:
        return {'error': 'bin-debug-friendly modules not found.'}

    run_path_str = (data.get('run_dir') or '').strip()
    if not run_path_str or not os.path.exists(run_path_str):
        return {'error': 'Please select a valid recording, mapped, or heapdump run folder.'}

    min_len = max(1, int(data.get('min_len') or 4))
    collapse = bool(data.get('collapse', True))
    annotated = bool(data.get('annotated', True))
    sort_alpha = bool(data.get('sort_alpha', False))

    target_path = Path(run_path_str).resolve()

    heap_str_file = target_path / "heap.strings.txt"
    if heap_str_file.is_file():
        items = []
        raw_lines = heap_str_file.read_text(encoding="utf-8", errors="replace").splitlines()
        for ln in raw_lines:
            m = re.match(r"^(0x[0-9a-fA-F]+)\s+\[([^\]]+)\]\s+(.*)$", ln)
            if m:
                s_txt = m.group(3)
                if len(s_txt) >= min_len:
                    items.append({'event': m.group(2), 'loc': m.group(1), 'string': s_txt})
        if sort_alpha:
            items.sort(key=lambda x: x['string'].lower())
        return {
            'trace_file': str(heap_str_file),
            'bin_out': str(target_path / "heap.bin"),
            'txt_out': str(heap_str_file),
            'total_bytes': (target_path / "heap.bin").stat().st_size if (target_path / "heap.bin").exists() else 0,
            'snapshots': 1,
            'deref_count': 0,
            'items': items,
        }

    trace_file = None
    for cand in ("full_recording.txt", "full_trace.txt"):
        p = target_path / cand if target_path.is_dir() else target_path
        if p.is_file():
            trace_file = p
            break
    if not trace_file and target_path.is_dir():
        txts = sorted(target_path.glob("*.txt"))
        if txts:
            trace_file = txts[0]

    if not trace_file or not trace_file.is_file():
        return {'error': f'No trace file found in {target_path.name}'}

    snapshots, deref_strings = bdf_stack_strings.parse_trace_data(trace_file)
    if not snapshots and not deref_strings:
        return {'error': 'No stack snapshots or register dereferences found in this trace.'}

    combined_binary = bytearray()
    first_seen = {}

    for snap in snapshots:
        chunk = snap['data']
        combined_binary.extend(chunk)
        for s in bdf_stack_strings.extract_ascii_strings(chunk, min_len):
            if s not in first_seen:
                first_seen[s] = {
                    'event': snap['meta']['event'],
                    'time': snap['meta']['time'],
                    'loc': snap['meta']['loc'],
                }

    deref_count = 0
    for s, meta in deref_strings.items():
        if len(s) >= min_len:
            combined_binary.extend(s.encode('ascii', errors='replace') + b'\x00')
            deref_count += 1
            if s not in first_seen:
                first_seen[s] = meta

    raw_strings = list(first_seen.keys())
    final_strings = bdf_stack_strings.filter_redundant_prefixes(raw_strings) if collapse else raw_strings
    if sort_alpha:
        final_strings.sort()

    save_dir = target_path if target_path.is_dir() else target_path.parent
    base_name = target_path.name if target_path.is_dir() else target_path.stem
    bin_out = save_dir / f"{base_name}_all_stacks.bin"
    txt_out = save_dir / f"{base_name}_stack_strings.txt"
    bin_out.write_bytes(combined_binary)

    items = []
    out_lines = []
    for s in final_strings:
        meta = first_seen.get(s, {})
        ev = meta.get('event', '?')
        loc = meta.get('loc', '')
        items.append({'event': ev, 'loc': loc, 'string': s})
        if annotated:
            loc_str = f" @ {loc}" if loc else ""
            out_lines.append(f"[{ev}{loc_str}] {s}")
        else:
            out_lines.append(s)

    txt_out.write_text("\n".join(out_lines) + "\n", encoding="utf-8")

    return {
        'trace_file': str(trace_file),
        'bin_out': str(bin_out),
        'txt_out': str(txt_out),
        'total_bytes': len(combined_binary),
        'snapshots': len(snapshots),
        'deref_count': deref_count,
        'items': items,
    }


def handle_debug_list_runs(data):
    binary_path = data.get('binary_path', '')
    bin_name = os.path.basename(binary_path) if binary_path else ''
    runs = []
    if os.path.exists(RUNS_DIR):
        for name in sorted(os.listdir(RUNS_DIR), reverse=True):
            full = os.path.join(RUNS_DIR, name)
            if not os.path.isdir(full):
                continue
            if name.startswith("binwalk_"):
                continue
            if bin_name and bin_name not in name:
                continue
            kind = 'mapped' if '-mapped_' in name else ('heapdump' if '_heapdump_' in name else ('record' if name.startswith('record-') else 'run'))
            runs.append({'name': name, 'path': full, 'kind': kind})
    return {'runs': runs[:30]}


def handle_debug_read_artifact(data):
    run_dir = (data.get('run_dir') or '').strip()
    filename = os.path.basename((data.get('filename') or '').strip())
    if not run_dir or not filename:
        return {'error': 'Missing run directory or filename.'}
    target = os.path.abspath(os.path.join(run_dir, filename))
    if not target.startswith(os.path.abspath(RUNS_DIR)) or not os.path.isfile(target):
        return {'error': 'Artifact file not found.'}
    with open(target, 'r', errors='replace') as f:
        content = f.read(200000)
    return {'content': content, 'path': target}


# --- LIVE STREAMING BUBBLEWRAP STRACE ---
_NET_PATTERN = re.compile(r'\b(socket|connect|sendto|recvfrom|bind|listen|accept|send|recv|getpeername|getsockname)\b', re.IGNORECASE)


def handle_trace_start(data):
    binary_path = data.get('binary_path', '')
    if not validate(binary_path):
        return {'error': 'Invalid binary path.'}

    handle_trace_stop(data)

    use_sandbox = bool(data.get('sandbox', True))
    trace_syscalls = bool(data.get('trace_syscalls', True))
    trace_network = bool(data.get('trace_network', True))
    target_args_raw = (data.get('target_args') or '').strip()
    prequeued = _parse_stdin_lines(data.get('stdin_input', ''))
    close_after_prequeue = bool(data.get('close_eof', False))

    try:
        target_args = shlex.split(target_args_raw) if target_args_raw else []
    except ValueError as e:
        return {'error': f'Invalid target args: {e}'}

    tmp_dir_obj = tempfile.TemporaryDirectory(prefix="bdf_trace_")
    tmp_path = Path(tmp_dir_obj.name)
    local_bin = tmp_path / "target_bin"
    shutil.copy2(binary_path, local_bin)
    os.chmod(local_bin, 0o755)
    bin_arg = "/tmp/work/target_bin" if use_sandbox else str(local_bin)

    is_cross = False
    target_arch = "x86_64"
    if BDF_DIR:
        try:
            elf = parse_elf(Path(binary_path).resolve())
            target_arch = elf.arch
            is_cross = needs_qemu(detect_host_arch(), elf.arch)
        except Exception:
            pass

    strace_log_host = tmp_path / "strace.log"
    if is_cross and BDF_DIR:
        qemu_bin = find_qemu_binary(target_arch)
        if not qemu_bin:
            tmp_dir_obj.cleanup()
            return {'error': f'Cross-arch target ({target_arch}) requires qemu-{target_arch}.'}
        inner_cmd = [qemu_bin, "-strace", bin_arg] + target_args
        mode_label = f"QEMU ({target_arch}) inside {'Bubblewrap' if use_sandbox else 'HOST'}"
    else:
        strace_bin = shutil.which("strace")
        if not strace_bin:
            tmp_dir_obj.cleanup()
            return {'error': 'strace is not installed on this system.'}
        strace_log_in_cmd = "/tmp/work/strace.log" if use_sandbox else str(strace_log_host)
        inner_cmd = [strace_bin, "-f", "-x", "-o", strace_log_in_cmd]
        if trace_network and not trace_syscalls:
            inner_cmd.extend(["-e", "trace=network"])
        inner_cmd.append(bin_arg)
        inner_cmd.extend(target_args)
        mode_label = f"Native strace inside {'Bubblewrap' if use_sandbox else 'HOST'}"

    if use_sandbox and BDF_DIR:
        try:
            sandbox = SandboxEnv(enabled=True)
            full_cmd = sandbox.build_bwrap_prefix(tmp_path) + inner_cmd
        except (Exception, SystemExit) as e:
            tmp_dir_obj.cleanup()
            return {'error': f'Bubblewrap sandbox error: {str(e)}'}
    else:
        full_cmd = inner_cmd

    try:
        master_fd, slave_fd = pty.openpty()
        if is_cross:
            proc = subprocess.Popen(
                full_cmd,
                stdin=subprocess.PIPE,
                stdout=slave_fd,
                stderr=subprocess.PIPE,
                close_fds=True,
            )
        else:
            proc = subprocess.Popen(
                full_cmd,
                stdin=subprocess.PIPE,
                stdout=slave_fd,
                stderr=slave_fd,
                close_fds=True,
            )
        os.close(slave_fd)

        fl = fcntl.fcntl(master_fd, fcntl.F_GETFL)
        fcntl.fcntl(master_fd, fcntl.F_SETFL, fl | os.O_NONBLOCK)
    except Exception as e:
        tmp_dir_obj.cleanup()
        return {'error': f'Failed to launch strace: {str(e)}'}

    stdout_q = queue.Queue()
    trace_q = queue.Queue()
    net_q = queue.Queue()

    def pty_stdout_reader():
        try:
            while True:
                if proc.poll() is not None:
                    try:
                        chunk = os.read(master_fd, 4096)
                        if not chunk:
                            break
                        stdout_q.put(chunk.decode('utf-8', errors='replace'))
                        continue
                    except Exception:
                        break
                try:
                    chunk = os.read(master_fd, 4096)
                    if not chunk:
                        break
                    stdout_q.put(chunk.decode('utf-8', errors='replace'))
                except (BlockingIOError, InterruptedError):
                    time.sleep(0.02)
                except OSError:
                    break
        finally:
            try:
                os.close(master_fd)
            except Exception:
                pass

    def strace_tail_reader():
        if is_cross and proc.stderr:
            try:
                for line in iter(proc.stderr.readline, b''):
                    if not line:
                        break
                    clean_l = line.decode('utf-8', errors='replace').strip()
                    if not clean_l:
                        continue
                    if trace_syscalls:
                        trace_q.put(clean_l)
                    if _NET_PATTERN.search(clean_l):
                        net_q.put(clean_l)
            except Exception:
                pass
        else:
            pos = 0
            partial = ""
            while True:
                exited = proc.poll() is not None
                if strace_log_host.exists():
                    try:
                        with strace_log_host.open('r', encoding='utf-8', errors='replace') as fh:
                            fh.seek(pos)
                            chunk = fh.read()
                            pos = fh.tell()
                        if chunk:
                            buf = partial + chunk
                            lines = buf.splitlines(keepends=True)
                            partial = ""
                            for ln in lines:
                                if not ln.endswith('\n') and not exited:
                                    partial = ln
                                    break
                                clean_l = ln.strip()
                                if not clean_l:
                                    continue
                                if trace_syscalls:
                                    trace_q.put(clean_l)
                                if _NET_PATTERN.search(clean_l):
                                    net_q.put(clean_l)
                    except Exception:
                        pass
                if exited:
                    if partial.strip():
                        if trace_syscalls:
                            trace_q.put(partial.strip())
                        if _NET_PATTERN.search(partial):
                            net_q.put(partial.strip())
                    break
                time.sleep(0.03)

    threading.Thread(target=pty_stdout_reader, daemon=True).start()
    threading.Thread(target=strace_tail_reader, daemon=True).start()

    if prequeued:
        try:
            payload = ("\n".join(prequeued) + "\n").encode('utf-8')
            proc.stdin.write(payload)
            proc.stdin.flush()
        except Exception:
            pass
    if close_after_prequeue:
        try:
            proc.stdin.close()
        except Exception:
            pass

    trace_sessions[binary_path] = {
        'proc': proc,
        'tmp_dir_obj': tmp_dir_obj,
        'stdout_q': stdout_q,
        'trace_q': trace_q,
        'net_q': net_q,
        'eof_sent': close_after_prequeue,
        'start_time': time.time(),
    }

    return {'status': 'started', 'mode': mode_label}


def handle_trace_poll(data):
    binary_path = data.get('binary_path', '')
    sess = trace_sessions.get(binary_path)
    if not sess:
        return {'running': False, 'stdout': '', 'trace_lines': [], 'net_lines': []}

    if sess['proc'].poll() is None and (time.time() - sess['start_time']) > 60.0:
        try:
            sess['proc'].kill()
        except Exception:
            pass

    out_chunks = []
    try:
        while True:
            out_chunks.append(sess['stdout_q'].get_nowait())
    except queue.Empty:
        pass

    trace_lines = []
    try:
        while True:
            trace_lines.append(sess['trace_q'].get_nowait())
    except queue.Empty:
        pass

    net_lines = []
    try:
        while True:
            net_lines.append(sess['net_q'].get_nowait())
    except queue.Empty:
        pass

    running = (sess['proc'].poll() is None)
    if not running and not out_chunks and not trace_lines and not net_lines:
        sess = trace_sessions.pop(binary_path, None)
        if sess:
            try:
                sess['tmp_dir_obj'].cleanup()
            except Exception:
                pass

    return {
        'running': running,
        'stdout': ''.join(out_chunks),
        'trace_lines': trace_lines,
        'net_lines': net_lines,
    }


def handle_trace_input(data):
    binary_path = data.get('binary_path', '')
    sess = trace_sessions.get(binary_path)
    if not sess or sess['proc'].poll() is not None:
        return {'error': 'Trace process is not running.'}
    if sess.get('eof_sent'):
        return {'error': 'Stdin already closed (EOF).'}

    raw_text = data.get('text', '')
    lines = _parse_stdin_lines(raw_text)
    payload = ("\n".join(lines) + "\n") if lines else "\n"
    try:
        sess['proc'].stdin.write(payload.encode('utf-8'))
        sess['proc'].stdin.flush()
        return {'status': 'ok', 'echo': payload}
    except Exception as e:
        return {'error': str(e)}


def handle_trace_eof(data):
    binary_path = data.get('binary_path', '')
    sess = trace_sessions.get(binary_path)
    if not sess or sess['proc'].poll() is not None:
        return {'status': 'ignored'}
    try:
        sess['proc'].stdin.close()
        sess['eof_sent'] = True
    except Exception:
        pass
    return {'status': 'eof_sent'}


def handle_trace_stop(data):
    binary_path = data.get('binary_path', '')
    sess = trace_sessions.pop(binary_path, None)
    if sess:
        try:
            sess['proc'].terminate()
            sess['proc'].wait(timeout=1.0)
        except Exception:
            try:
                sess['proc'].kill()
            except Exception:
                pass
        try:
            sess['tmp_dir_obj'].cleanup()
        except Exception:
            pass
    return {'status': 'stopped'}


# --- BINWALK (Runs isolated outside repo root; NEVER leaves PNG files on disk!) ---
def handle_binwalk(data):
    binary_path = data.get('binary_path')
    extract = bool(data.get('extract', False))
    entropy = bool(data.get('entropy', False))

    if not validate(binary_path):
        return {'error': 'Invalid binary path.'}

    if not shutil.which("binwalk"):
        return {'error': 'binwalk utility not installed on system.'}

    base_name = os.path.basename(binary_path)
    args = []
    if extract:
        args.append('-e --matryoshka')
    if entropy:
        args.append('-E')

    def _run_bw_in_dir(work_dir):
        cmd = ['binwalk']
        if extract:
            cmd.extend(['-e', '--matryoshka'])
        if entropy:
            cmd.append('-E')
        cmd.append(os.path.abspath(binary_path))

        res = subprocess.run(cmd, cwd=work_dir, capture_output=True, text=True, errors='ignore')
        out_txt = (res.stdout + "\n" + res.stderr).strip()

        # Capture any generated entropy PNG in memory and IMMEDIATELY delete it from disk
        entropy_b64 = ""
        for root, _, files in os.walk(work_dir):
            for fn in files:
                if fn.lower().endswith('.png'):
                    png_p = os.path.join(root, fn)
                    try:
                        with open(png_p, 'rb') as pf:
                            entropy_b64 = base64.b64encode(pf.read()).decode('ascii')
                        os.remove(png_p)
                    except Exception:
                        pass

        tree_out = ""
        if extract:
            v3_dir = os.path.join(work_dir, "extractions")
            v2_dir = os.path.join(work_dir, f"_{base_name}.extracted")
            target_tree_dir = v3_dir if os.path.exists(v3_dir) else (v2_dir if os.path.exists(v2_dir) else work_dir)
            t_res = subprocess.run(['tree', '-a', target_tree_dir], capture_output=True, text=True, errors='ignore')
            tree_out = (t_res.stdout or "").strip()

        return {'output': out_txt, 'tree': tree_out, 'entropy_png': entropy_b64}

    if extract:
        ts = int(time.time())
        bw_dir = os.path.join(RUNS_DIR, f"binwalk_{base_name}_{ts}")
        os.makedirs(bw_dir, exist_ok=True)
        res_dict = _run_bw_in_dir(bw_dir)
        res_dict['extract_dir'] = bw_dir
        return res_dict
    else:
        with tempfile.TemporaryDirectory(prefix="htre_bw_") as tmpdir:
            return _run_bw_in_dir(tmpdir)
