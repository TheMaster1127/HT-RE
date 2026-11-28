// bin-debug-friendly Real Native TUI Bridge (xterm.js + PTY + Mapper + Heap Dump + Stack Strings + Sandboxed Strace)

let tuiTerm = null;
let tuiFitAddon = null;
let tuiPollInterval = null;
let tuiInputQueue = [];
let tuiSendingInput = false;
let dbgResizersBound = false;

let terminalFontSize = parseInt(localStorage.getItem('htre_dbg_font_size') || '14', 10);
if (isNaN(terminalFontSize)) terminalFontSize = 14;

let mapPollInterval = null;
let heapPollInterval = null;
let tracePollInterval = null;

function applyDebugFontSizes() {
    document.documentElement.style.setProperty('--dbg-font', `${terminalFontSize}px`);
    const btnFont = Math.max(11, Math.min(20, Math.round(terminalFontSize * 0.92)));
    document.documentElement.style.setProperty('--dbg-btn-font', `${btnFont}px`);

    if (tuiTerm) {
        tuiTerm.options.fontSize = terminalFontSize;
        fitAndResizeTui();
    }
}

function initDbgResizers() {
    if (dbgResizersBound) return;
    dbgResizersBound = true;

    document.querySelectorAll('.dbg-v-resizer').forEach(resizer => {
        resizer.addEventListener('mousedown', (e) => {
            e.preventDefault();
            const prevEl = document.getElementById(resizer.dataset.prev);
            const nextEl = document.getElementById(resizer.dataset.next);
            if (!prevEl || !nextEl) return;

            resizer.classList.add('active');
            document.body.style.cursor = 'ew-resize';
            const startX = e.clientX;
            const startW1 = prevEl.offsetWidth;
            const startW2 = nextEl.offsetWidth;

            const doDrag = (m) => {
                const delta = m.clientX - startX;
                const w1 = startW1 + delta;
                const w2 = startW2 - delta;
                if (w1 > 100 && w2 > 100) {
                    prevEl.style.flex = `0 0 ${w1}px`;
                    nextEl.style.flex = `0 0 ${w2}px`;
                }
            };
            const stopDrag = () => {
                resizer.classList.remove('active');
                document.body.style.cursor = 'default';
                document.removeEventListener('mousemove', doDrag);
                document.removeEventListener('mouseup', stopDrag);
            };
            document.addEventListener('mousemove', doDrag);
            document.addEventListener('mouseup', stopDrag);
        });
    });

    document.querySelectorAll('.dbg-h-resizer').forEach(resizer => {
        resizer.addEventListener('mousedown', (e) => {
            e.preventDefault();
            const prevEl = document.getElementById(resizer.dataset.prev);
            const nextEl = document.getElementById(resizer.dataset.next);
            if (!prevEl || !nextEl) return;

            resizer.classList.add('active');
            document.body.style.cursor = 'ns-resize';
            const startY = e.clientY;
            const startH1 = prevEl.offsetHeight;
            const startH2 = nextEl.offsetHeight;

            const doDrag = (m) => {
                const delta = m.clientY - startY;
                const h1 = startH1 + delta;
                const h2 = startH2 - delta;
                if (h1 > 80 && h2 > 80) {
                    prevEl.style.flex = `0 0 ${h1}px`;
                    nextEl.style.flex = `0 0 ${h2}px`;
                }
            };
            const stopDrag = () => {
                resizer.classList.remove('active');
                document.body.style.cursor = 'default';
                document.removeEventListener('mousemove', doDrag);
                document.removeEventListener('mouseup', stopDrag);
            };
            document.addEventListener('mousemove', doDrag);
            document.addEventListener('mouseup', stopDrag);
        });
    });
}

function showDebugUI() {
    updateTabs('debug');
    applyDebugFontSizes();
    initDbgResizers();
    initTuiTerminal();
    setTimeout(fitAndResizeTui, 50);
    refreshDebugRunsList();
}

function switchDbgSubTab(tabName, el) {
    document.querySelectorAll('.dbg-subtab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.dbg-subpanel').forEach(p => p.classList.remove('active'));
    if (el) el.classList.add('active');
    const panel = document.getElementById(`dbg-sub-${tabName}`);
    if (panel) panel.classList.add('active');

    if (tabName === 'live') {
        setTimeout(() => {
            fitAndResizeTui();
            if (tuiTerm) tuiTerm.focus();
        }, 40);
    } else if (tabName === 'strings') {
        refreshDebugRunsList();
    }
}

function changeTerminalFontSize(delta) {
    terminalFontSize = Math.max(9, Math.min(28, terminalFontSize + delta));
    localStorage.setItem('htre_dbg_font_size', terminalFontSize.toString());
    applyDebugFontSizes();
}

function toggleSandboxWarning(checkbox) {
    if (!checkbox.checked) {
        const confirmed = confirm(
            "⚠️ DANGER / CRITICAL WARNING:\n\n" +
            "You are disabling the Bubblewrap sandbox (--no-sandbox)!\n" +
            "The target binary will execute directly on your host CPU with full access to:\n" +
            "  - Your /home files, SSH keys, and tokens\n" +
            "  - Your local network and internet\n\n" +
            "Only disable if you fully trust this binary."
        );
        if (!confirmed) {
            checkbox.checked = true;
        }
    }
}

function exportDebugState() {
    return {
        useSandbox: document.getElementById('dbg-use-sandbox')?.checked ?? true,
        record: document.getElementById('dbg-chk-record')?.checked ?? false,
        targetArgs: document.getElementById('dbg-target-args')?.value || '',
        terminalFontSize: terminalFontSize
    };
}

function importDebugState(state) {
    if (document.getElementById('dbg-use-sandbox')) {
        document.getElementById('dbg-use-sandbox').checked = state ? state.useSandbox : true;
    }
    if (document.getElementById('dbg-chk-record')) {
        document.getElementById('dbg-chk-record').checked = state ? state.record : false;
    }
    if (document.getElementById('dbg-target-args') && state && state.targetArgs !== undefined) {
        document.getElementById('dbg-target-args').value = state.targetArgs;
    }
    if (state && state.terminalFontSize) {
        terminalFontSize = state.terminalFontSize;
        applyDebugFontSizes();
    }
}

// --- XTERM.JS NATIVE TUI TERMINAL ---
function initTuiTerminal() {
    if (tuiTerm) return;
    const container = document.getElementById('dbg-xterm-container');
    if (!container) return;

    if (typeof Terminal === 'undefined') {
        container.innerHTML = `<pre id="dbg-tui-fallback" style="color:#0f0; font-family:monospace; margin:0; padding:8px; height:100%; overflow:auto; white-space:pre-wrap;">[xterm.js CDN unreachable - text fallback active]\nClick Launch Debugger above to start bin-debug-friendly.</pre>`;
        return;
    }

    tuiTerm = new Terminal({
        cursorBlink: true,
        fontSize: terminalFontSize,
        fontFamily: "'Fira Code', 'Courier New', monospace",
        scrollback: 5000,
        convertEol: false,
        theme: {
            background: '#000000',
            foreground: '#e0e0e0',
            cursor: '#00ff00',
            selectionBackground: 'rgba(255, 102, 0, 0.35)',
            green: '#00cc00',
            brightGreen: '#00ff00',
            yellow: '#ffeb73',
            cyan: '#00cccc',
            red: '#ff4444'
        }
    });

    if (typeof FitAddon !== 'undefined') {
        tuiFitAddon = new FitAddon.FitAddon();
        tuiTerm.loadAddon(tuiFitAddon);
    }

    tuiTerm.open(container);
    fitAndResizeTui();

    tuiTerm.writeln('\x1b[33m[*] bin-debug-friendly Native TUI Ready.\x1b[0m');
    tuiTerm.writeln('Click \x1b[92m▶ Launch Debugger\x1b[0m or \x1b[33m🎯 Launch (main)\x1b[0m above to attach inside Bubblewrap.');
    tuiTerm.writeln('Inside the terminal you can type normally (`view`, `view max`, `s`, `n`, `c`, `0x1313`, `call fn`, `q`).\r\n');

    tuiTerm.onData(data => {
        if (!binaryPath || !tuiPollInterval) return;
        tuiQueueInput(data);
    });
}

function fitAndResizeTui() {
    if (!tuiTerm || !tuiFitAddon) return;
    const panel = document.getElementById('debugPanel');
    const subLive = document.getElementById('dbg-sub-live');
    if (!panel || panel.style.display === 'none' || !subLive || !subLive.classList.contains('active')) return;

    try {
        tuiFitAddon.fit();
        if (tuiPollInterval && binaryPath) {
            fetch(`${API}/debug/tui_resize`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    binary_path: binaryPath,
                    cols: tuiTerm.cols,
                    rows: tuiTerm.rows
                })
            }).catch(() => {});
        }
    } catch (e) {}
}

window.addEventListener('resize', () => {
    if (typeof currentTab !== 'undefined' && currentTab === 'debug') {
        fitAndResizeTui();
    }
});

async function startNativeTui(startAtMain = false) {
    if (!binaryPath) return alert("Please load a binary first.");
    initTuiTerminal();
    fitAndResizeTui();

    const useSandbox = document.getElementById('dbg-use-sandbox')?.checked ?? true;
    const recordEnabled = document.getElementById('dbg-chk-record')?.checked ?? false;
    const targetArgs = document.getElementById('dbg-target-args')?.value || '';
    const cols = tuiTerm ? tuiTerm.cols : 130;
    const rows = tuiTerm ? tuiTerm.rows : 38;

    const statusBadge = document.getElementById('dbg-tui-status-badge');
    if (statusBadge) {
        statusBadge.innerText = 'Starting...';
        statusBadge.style.color = '#ffeb73';
    }

    if (tuiTerm) {
        tuiTerm.reset();
        tuiTerm.writeln(`\x1b[36m[*] Launching bin-debug-friendly (${useSandbox ? 'Bubblewrap' : 'Host'}, target=${startAtMain ? 'main' : '_start'})...\x1b[0m`);
    }

    try {
        const res = await fetch(`${API}/debug/tui_start`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                binary_path: binaryPath,
                start_at_main: startAtMain,
                sandbox: useSandbox,
                record: recordEnabled,
                target_args: targetArgs,
                cols: cols,
                rows: rows
            })
        });
        const data = await res.json();
        if (data.error) {
            if (tuiTerm) tuiTerm.writeln(`\x1b[31m[!] Error: ${data.error}\x1b[0m`);
            if (statusBadge) {
                statusBadge.innerText = 'Error';
                statusBadge.style.color = '#ff4444';
            }
            return;
        }

        if (statusBadge) {
            statusBadge.innerText = useSandbox ? 'Running (Bubblewrap)' : 'Running (Host)';
            statusBadge.style.color = '#00ff00';
        }

        if (tuiPollInterval) clearInterval(tuiPollInterval);
        tuiPollInterval = setInterval(pollNativeTui, 50);

        if (tuiTerm) tuiTerm.focus();
    } catch (e) {
        if (tuiTerm) tuiTerm.writeln(`\x1b[31m[!] Network error: ${e.message}\x1b[0m`);
    }
}

async function stopNativeTui() {
    if (!binaryPath) return;
    if (tuiPollInterval) {
        clearInterval(tuiPollInterval);
        tuiPollInterval = null;
    }

    await fetch(`${API}/debug/tui_stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ binary_path: binaryPath })
    }).catch(() => {});

    const statusBadge = document.getElementById('dbg-tui-status-badge');
    if (statusBadge) {
        statusBadge.innerText = 'Offline';
        statusBadge.style.color = '#888';
    }
    if (tuiTerm) {
        tuiTerm.writeln('\r\n\x1b[31m[-] Debugger session terminated.\x1b[0m');
    }
    refreshDebugRunsList();
}

function tuiQueueInput(text) {
    tuiInputQueue.push(text);
    if (!tuiSendingInput) flushTuiInputQueue();
}

async function flushTuiInputQueue() {
    if (tuiSendingInput || tuiInputQueue.length === 0) return;
    tuiSendingInput = true;

    while (tuiInputQueue.length > 0) {
        const chunk = tuiInputQueue.shift();
        try {
            await fetch(`${API}/debug/tui_input`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ binary_path: binaryPath, text: chunk })
            });
        } catch (e) {}
    }

    tuiSendingInput = false;
}

function tuiSend(cmdText) {
    if (!binaryPath || !tuiPollInterval) {
        alert("Launch the debugger first!");
        return;
    }
    tuiQueueInput(cmdText);
    if (tuiTerm) tuiTerm.focus();
}

function tuiSubmitInput() {
    const inp = document.getElementById('dbg-tui-input');
    if (!inp) return;
    const val = inp.value;
    inp.value = '';
    tuiSend(val + '\n');
}

async function pollNativeTui() {
    if (!binaryPath) return;
    try {
        const res = await fetch(`${API}/debug/tui_poll`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ binary_path: binaryPath })
        });
        const data = await res.json();

        if (data.output) {
            if (tuiTerm) {
                tuiTerm.write(data.output);
            } else {
                const fb = document.getElementById('dbg-tui-fallback');
                if (fb) {
                    const clean = data.output.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
                    fb.textContent += clean;
                    fb.scrollTop = fb.scrollHeight;
                }
            }
        }

        if (!data.running && tuiPollInterval) {
            clearInterval(tuiPollInterval);
            tuiPollInterval = null;
            const statusBadge = document.getElementById('dbg-tui-status-badge');
            if (statusBadge) {
                statusBadge.innerText = 'Exited';
                statusBadge.style.color = '#ff4444';
            }
            if (tuiTerm) {
                tuiTerm.writeln('\r\n\x1b[33m[*] Process exited.\x1b[0m');
            }
            refreshDebugRunsList();
        }
    } catch (e) {}
}

// --- SUB-TAB 2: EXECUTION MAPPER (--map) WITH LIVE STDIN INTERACTION ---
async function runExecutionMapperUI() {
    if (!binaryPath) return alert("Load a binary first.");

    const funcSpec = document.getElementById('map-func-spec')?.value || '';
    const startMain = document.getElementById('map-start-main')?.checked ?? false;
    const dumpSyscalls = document.getElementById('map-dump-syscalls')?.checked ?? false;
    const useSandbox = document.getElementById('dbg-use-sandbox')?.checked ?? true;
    const targetArgs = document.getElementById('dbg-target-args')?.value || '';
    const stdinInput = document.getElementById('map-stdin-val')?.value || '';

    const statusEl = document.getElementById('map-status-line');
    const btn = document.getElementById('btn-run-mapper');
    if (statusEl) statusEl.innerText = "Starting autonomous execution mapper in background...";
    if (btn) btn.disabled = true;

    try {
        const res = await fetch(`${API}/debug/map`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                binary_path: binaryPath,
                func_spec: funcSpec,
                start_at_main: startMain,
                dump_stack_syscalls: dumpSyscalls,
                sandbox: useSandbox,
                target_args: targetArgs,
                stdin_input: stdinInput
            })
        });
        const data = await res.json();
        if (data.error) {
            if (statusEl) statusEl.innerText = `[!] Error: ${data.error}`;
            if (btn) btn.disabled = false;
            return;
        }

        if (mapPollInterval) clearInterval(mapPollInterval);
        mapPollInterval = setInterval(pollMapperProgress, 400);
    } catch (e) {
        if (statusEl) statusEl.innerText = `[!] Network error: ${e.message}`;
        if (btn) btn.disabled = false;
    }
}

async function pollMapperProgress() {
    if (!binaryPath) return;
    try {
        const res = await fetch(`${API}/debug/map_poll`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ binary_path: binaryPath })
        });
        const data = await res.json();
        const statusEl = document.getElementById('map-status-line');
        const btn = document.getElementById('btn-run-mapper');
        const modal = document.getElementById('map-stdin-modal');

        if (modal) {
            modal.style.display = data.waiting_for_stdin ? 'flex' : 'none';
            if (data.waiting_for_stdin) {
                const rep = document.getElementById('map-stdin-reply');
                if (rep && document.activeElement !== rep) rep.focus();
            }
        }

        if (data.done) {
            clearInterval(mapPollInterval);
            mapPollInterval = null;
            if (modal) modal.style.display = 'none';
            if (btn) btn.disabled = false;

            if (data.error) {
                if (statusEl) statusEl.innerText = `[!] Mapping failed: ${data.error}`;
                return;
            }

            if (data.result) {
                if (statusEl) statusEl.innerText = `[+] Mapping completed! Saved to ${data.result.run_dir}`;
                const sumBox = document.getElementById('map-summary-out');
                const sysBox = document.getElementById('map-syscalls-out');
                const trcBox = document.getElementById('map-trace-out');
                if (sumBox) sumBox.innerText = data.result.summary || 'Summary empty';
                if (sysBox) sysBox.innerText = data.result.syscalls || 'No syscalls captured';
                if (trcBox) trcBox.innerText = data.result.full_trace || 'Trace empty';
            }
            refreshDebugRunsList();
        }
    } catch (e) {}
}

async function submitMapperStdin(cancel = false) {
    const replyInput = document.getElementById('map-stdin-reply');
    const text = cancel ? null : (replyInput ? replyInput.value : '');
    if (replyInput) replyInput.value = '';

    await fetch(`${API}/debug/map_input`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ binary_path: binaryPath, text: text, cancel: cancel })
    }).catch(() => {});
}

// --- SUB-TAB 3: LIFECYCLE HEAP DUMPER WITH INTERACTIVE STDIN ---
async function runHeapDumpUI() {
    if (!binaryPath) return alert("Load a binary first.");

    const inputVal = document.getElementById('heap-stdin-val')?.value || '';
    const minLen = parseInt(document.getElementById('heap-min-len')?.value || '4', 10);
    const useSandbox = document.getElementById('dbg-use-sandbox')?.checked ?? true;
    const targetArgs = document.getElementById('dbg-target-args')?.value || '';

    const statusEl = document.getElementById('heap-status-line');
    const btn = document.getElementById('btn-run-heap');
    if (statusEl) statusEl.innerText = "Running lifecycle heap dumper...";
    if (btn) btn.disabled = true;

    try {
        const res = await fetch(`${API}/debug/heap_dump`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                binary_path: binaryPath,
                stdin_input: inputVal,
                min_len: minLen,
                sandbox: useSandbox,
                target_args: targetArgs
            })
        });
        const data = await res.json();
        if (data.error) {
            if (statusEl) statusEl.innerText = `[!] Error: ${data.error}`;
            if (btn) btn.disabled = false;
            return;
        }

        if (heapPollInterval) clearInterval(heapPollInterval);
        heapPollInterval = setInterval(pollHeapProgress, 400);
    } catch (e) {
        if (statusEl) statusEl.innerText = `[!] Network error: ${e.message}`;
        if (btn) btn.disabled = false;
    }
}

async function pollHeapProgress() {
    if (!binaryPath) return;
    try {
        const res = await fetch(`${API}/debug/heap_poll`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ binary_path: binaryPath })
        });
        const data = await res.json();
        const statusEl = document.getElementById('heap-status-line');
        const btn = document.getElementById('btn-run-heap');
        const modal = document.getElementById('heap-stdin-modal');

        if (modal) {
            modal.style.display = data.waiting_for_stdin ? 'flex' : 'none';
            const msgEl = document.getElementById('heap-stdin-msg');
            if (msgEl) msgEl.innerText = `Target waiting for stdin input #${data.read_count || 1}:`;
            if (data.waiting_for_stdin) {
                const rep = document.getElementById('heap-stdin-reply');
                if (rep && document.activeElement !== rep) rep.focus();
            }
        }

        if (data.done) {
            clearInterval(heapPollInterval);
            heapPollInterval = null;
            if (modal) modal.style.display = 'none';
            if (btn) btn.disabled = false;

            if (data.error) {
                if (statusEl) statusEl.innerText = `[!] Heap dump: ${data.error}`;
                return;
            }

            if (data.result) {
                if (statusEl) statusEl.innerText = `[+] Captured ${data.result.snapshots} heap state(s) (${data.result.total_bytes} bytes). Output -> ${data.result.out_dir}`;
                const strBox = document.getElementById('heap-strings-out');
                const outBox = document.getElementById('heap-stdout-out');

                if (strBox) {
                    let html = `<div style="color:#ffeb73; margin-bottom:6px;">Unique heap & pointer strings (${data.result.total_strings} total):</div>`;
                    (data.result.strings || []).forEach(item => {
                        html += `<div><span style="color:#ff4444;">${item.addr}</span> <span style="color:#55aaff;">[${item.tag}]</span> <span style="color:#00ff00;">${escapeHTML(item.string)}</span></div>`;
                    });
                    strBox.innerHTML = html;
                }
                if (outBox) {
                    outBox.innerText = data.result.stdout || '[no stdout]';
                }
            }
            refreshDebugRunsList();
        }
    } catch (e) {}
}

async function submitHeapStdin(cancel = false) {
    const replyInput = document.getElementById('heap-stdin-reply');
    const text = cancel ? null : (replyInput ? replyInput.value : '');
    if (replyInput) replyInput.value = '';

    await fetch(`${API}/debug/heap_input`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ binary_path: binaryPath, text: text, cancel: cancel })
    }).catch(() => {});
}

// --- SUB-TAB 4: DYNAMIC STACK & REG STRINGS ---
async function refreshDebugRunsList() {
    const sel = document.getElementById('ss-run-select');
    if (!sel) return;
    try {
        const res = await fetch(`${API}/debug/runs`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ binary_path: binaryPath })
        });
        const data = await res.json();
        sel.innerHTML = '';
        if (!data.runs || data.runs.length === 0) {
            const opt = document.createElement('option');
            opt.value = '';
            opt.innerText = 'No recordings or mapped runs yet';
            sel.appendChild(opt);
            return;
        }

        data.runs.forEach(r => {
            const opt = document.createElement('option');
            opt.value = r.path;
            opt.innerText = `[${r.kind.toUpperCase()}] ${r.name}`;
            sel.appendChild(opt);
        });
    } catch (e) {}
}

async function runStackStringsUI() {
    const runDir = document.getElementById('ss-run-select')?.value;
    if (!runDir) return alert("Select a run/recording folder first.");

    const minLen = parseInt(document.getElementById('ss-min-len')?.value || '4', 10);
    const collapse = document.getElementById('ss-collapse')?.checked ?? true;
    const statusEl = document.getElementById('ss-status-line');
    const outBox = document.getElementById('ss-strings-out');

    if (statusEl) statusEl.innerText = "Extracting chronological stack & register strings...";

    try {
        const res = await fetch(`${API}/debug/stack_strings`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                run_dir: runDir,
                min_len: minLen,
                collapse: collapse,
                annotated: true,
                sort_alpha: false
            })
        });
        const data = await res.json();
        if (data.error) {
            if (statusEl) statusEl.innerText = `[!] Error: ${data.error}`;
            return;
        }

        if (statusEl) statusEl.innerText = `[+] Extracted ${data.items.length} strings (${data.total_bytes} bytes).`;
        if (outBox) {
            let html = `<div style="color:#ffeb73; margin-bottom:8px;">=== STRINGS FOUND ===</div>`;
            (data.items || []).forEach(item => {
                const locStr = item.loc ? ` @ ${item.loc}` : '';
                html += `<div><span style="color:#888;">[${escapeHTML(item.event)}${escapeHTML(locStr)}]</span> <span style="color:#00ff00; font-weight:bold;">${escapeHTML(item.string)}</span></div>`;
            });
            outBox.innerHTML = html;
        }
    } catch (e) {
        if (statusEl) statusEl.innerText = `[!] Network error: ${e.message}`;
    }
}

async function viewSelectedRecordingLog() {
    const runDir = document.getElementById('ss-run-select')?.value;
    if (!runDir) return alert("Select a run folder first.");
    const outBox = document.getElementById('ss-log-out');

    let fn = 'full_recording.txt';
    if (runDir.includes('-mapped_')) fn = 'full_trace.txt';
    else if (runDir.includes('_heapdump_')) fn = 'heap.strings.txt';

    try {
        const res = await fetch(`${API}/debug/read_artifact`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ run_dir: runDir, filename: fn })
        });
        const data = await res.json();
        if (data.error) {
            if (outBox) outBox.innerText = `Error: ${data.error}`;
        } else if (outBox) {
            outBox.innerText = data.content || '[file empty]';
        }
    } catch (e) {
        if (outBox) outBox.innerText = `Network error: ${e.message}`;
    }
}

// --- SUB-TAB 5: LIVE STREAMING BUBBLEWRAP STRACE WITH STDIN & EOF ---
async function startLiveTraceUI() {
    if (!binaryPath) return alert("Please load a binary first.");

    const useSandbox = document.getElementById('dbg-use-sandbox')?.checked ?? true;
    const traceSyscalls = document.getElementById('dbg-chk-syscalls')?.checked ?? true;
    const traceNetwork = document.getElementById('dbg-chk-network')?.checked ?? true;
    const targetArgs = document.getElementById('dbg-target-args')?.value || '';
    const stdinInput = document.getElementById('trace-stdin-val')?.value || '';

    const statusLbl = document.getElementById('dbg-trace-status-lbl');
    const btn = document.getElementById('btn-run-trace');
    if (statusLbl) {
        statusLbl.innerText = 'Starting...';
        statusLbl.style.color = '#ffeb73';
    }
    if (btn) btn.disabled = true;

    const straceBox = document.getElementById('dbg-strace-out');
    const netBox = document.getElementById('dbg-strace-net');
    if (straceBox) straceBox.innerText = `[*] Starting sandboxed trace (${useSandbox ? 'Bubblewrap' : 'HOST'})...\n`;
    if (netBox) netBox.innerText = "[*] Intercepted socket traffic...\n";

    try {
        const res = await fetch(`${API}/debug/trace_start`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                binary_path: binaryPath,
                sandbox: useSandbox,
                trace_syscalls: traceSyscalls,
                trace_network: traceNetwork,
                target_args: targetArgs,
                stdin_input: stdinInput,
                close_eof: false
            })
        });
        const data = await res.json();
        if (data.error) {
            if (straceBox) straceBox.innerText += `[!] Error: ${data.error}\n`;
            if (statusLbl) {
                statusLbl.innerText = 'Error';
                statusLbl.style.color = '#ff4444';
            }
            if (btn) btn.disabled = false;
            return;
        }

        if (statusLbl) {
            statusLbl.innerText = data.mode || 'Running';
            statusLbl.style.color = '#00ff00';
        }

        if (tracePollInterval) clearInterval(tracePollInterval);
        tracePollInterval = setInterval(pollLiveTrace, 80);
    } catch (e) {
        if (straceBox) straceBox.innerText += `[!] Network error: ${e.message}\n`;
        if (btn) btn.disabled = false;
    }
}

async function pollLiveTrace() {
    if (!binaryPath) return;
    try {
        const res = await fetch(`${API}/debug/trace_poll`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ binary_path: binaryPath })
        });
        const data = await res.json();
        const straceBox = document.getElementById('dbg-strace-out');
        const netBox = document.getElementById('dbg-strace-net');

        if (data.stdout && straceBox) {
            straceBox.innerText += data.stdout;
            straceBox.scrollTop = straceBox.scrollHeight;
        }
        if (data.trace_lines && data.trace_lines.length > 0 && straceBox) {
            straceBox.innerText += data.trace_lines.join('\n') + '\n';
            straceBox.scrollTop = straceBox.scrollHeight;
        }
        if (data.net_lines && data.net_lines.length > 0 && netBox) {
            netBox.innerText += data.net_lines.join('\n') + '\n';
            netBox.scrollTop = netBox.scrollHeight;
        }

        if (!data.running && tracePollInterval) {
            clearInterval(tracePollInterval);
            tracePollInterval = null;
            const statusLbl = document.getElementById('dbg-trace-status-lbl');
            const btn = document.getElementById('btn-run-trace');
            if (btn) btn.disabled = false;
            if (statusLbl) {
                statusLbl.innerText = 'Exited';
                statusLbl.style.color = '#888';
            }
            if (straceBox) straceBox.innerText += '\n[+] Trace completed.\n';
        }
    } catch (e) {}
}

async function sendTraceStdin(sendEof = false) {
    if (!binaryPath) return;
    const inp = document.getElementById('trace-stdin-val');
    const text = sendEof ? '' : (inp ? inp.value : '');
    if (inp && !sendEof) inp.value = '';

    if (sendEof) {
        await fetch(`${API}/debug/trace_eof`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ binary_path: binaryPath })
        }).catch(() => {});
        const box = document.getElementById('dbg-strace-out');
        if (box) box.innerText += '\n[sent EOF to target stdin]\n';
        return;
    }

    if (!text) return;
    const res = await fetch(`${API}/debug/trace_input`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ binary_path: binaryPath, text: text })
    });
    const data = await res.json();
    const box = document.getElementById('dbg-strace-out');
    if (box && data.echo) {
        box.innerText += data.echo;
        box.scrollTop = box.scrollHeight;
    }
}

async function stopLiveTraceUI() {
    if (!binaryPath) return;
    if (tracePollInterval) {
        clearInterval(tracePollInterval);
        tracePollInterval = null;
    }
    await fetch(`${API}/debug/trace_stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ binary_path: binaryPath })
    }).catch(() => {});

    const statusLbl = document.getElementById('dbg-trace-status-lbl');
    const btn = document.getElementById('btn-run-trace');
    if (btn) btn.disabled = false;
    if (statusLbl) {
        statusLbl.innerText = 'Stopped';
        statusLbl.style.color = '#ff4444';
    }
}

// --- BINWALK (With In-Memory Base64 Entropy Plot Display) ---
async function runBinwalk() {
    if (!binaryPath) return alert("Please load a binary first.");

    const extract = document.getElementById('dbg-bw-extract')?.checked ?? false;
    const entropy = document.getElementById('dbg-bw-entropy')?.checked ?? false;

    document.getElementById('dbg-bw-out').innerText = "Running binwalk signature scan...";
    const treeBox = document.getElementById('dbg-bw-tree');
    const imgBox = document.getElementById('dbg-bw-entropy-img');
    if (treeBox) treeBox.innerText = "";
    if (imgBox) {
        imgBox.innerHTML = "";
        imgBox.style.display = "none";
    }

    const res = await fetch(`${API}/debug/binwalk`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ binary_path: binaryPath, extract: extract, entropy: entropy })
    });
    const data = await res.json();

    if (data.error) {
        document.getElementById('dbg-bw-out').innerText = data.error;
        return;
    }

    document.getElementById('dbg-bw-out').innerText = data.output || "No headers or signatures identified.";
    if (treeBox) {
        if (extract && data.tree) treeBox.innerText = data.tree;
        else if (extract) treeBox.innerText = "No carved directories extracted.";
    }

    if (imgBox && data.entropy_png) {
        imgBox.innerHTML = `
            <div style="color:#ffeb73; font-weight:bold; font-size:0.85em; margin-bottom:4px;">📊 Entropy Plot Preview (In-Memory, Zero Disk Clutter):</div>
            <img src="data:image/png;base64,${data.entropy_png}" style="max-width:100%; height:auto; border:1px solid #333; border-radius:3px;">
        `;
        imgBox.style.display = "block";
    }
}
