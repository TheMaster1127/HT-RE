# ⚡ HT-RE / IDREE: Technical Architecture & System Documentation

> **Document Scope:** Full architectural specification, module interactions, pure-Python ELF32/ELF64 and `sstrip` repair internals, dual-engine decompiler dispatching (Kuna + Ghidra), PTY and xterm.js terminal streaming, Bubblewrap sandboxing, Code IDE layout engine, and post-mortem analysis of resolved low-level edge cases.

---

## 📑 Table of Contents

1. [Architectural Overview & Design Principles](#1-architectural-overview--design-principles)
2. [Complete Directory & Module Layout](#2-complete-directory--module-layout)
3. [Exhaustive Backend REST API Pipeline (`server.py`)](#3-exhaustive-backend-rest-api-pipeline-serverpy)
4. [Native PTY & Terminal Streaming Subsystem (`debug_service.py`, `debug.js`)](#4-native-pty--terminal-streaming-subsystem-debug_servicepy-debugjs)
5. [Dual-Engine Decompiler Subsystem: Kuna + Ghidra (`ghidra_service.py`, `utils.py`)](#5-dual-engine-decompiler-subsystem-kuna--ghidra-ghidra_servicepy-utilspy)
6. [Disassembly & String Cross-Referencing (`disasm_service.py`)](#6-disassembly--string-cross-referencing-disasm_servicepy)
7. [The Code IDE Architecture: Snippet Saver Engine (`ide.js`, `ide_theme.js`, `ide_db.js`)](#7-the-code-ide-architecture-snippet-saver-engine-idejs-ide_themejs-ide_dbjs)
8. [Air-Gapped Bubblewrap Security & Isolation Model (`sandbox.py`)](#8-air-gapped-bubblewrap-security--isolation-model-sandboxpy)
9. [Pure-Python ELF Parsing & `sstrip` Synthetic Section Repair (`elf_utils.py`)](#9-pure-python-elf-parsing--sstrip-synthetic-section-repair-elf_utilspy)
10. [Autonomous Execution Mapping & Lifecycle Heap Dumping](#10-autonomous-execution-mapping--lifecycle-heap-dumping)
11. [Dynamic Stack & Register String Recovery (`stack_strings.py`)](#11-dynamic-stack--register-string-recovery-stack_stringspy)
12. [Virtual DOM Scroller Engine (`scroller.js`)](#12-virtual-dom-scroller-engine-scrollerjs)
13. [Floating Multi-Window Desktop (MWM) (`modal.js`)](#13-floating-multi-window-desktop-mwm-modaljs)
14. [Multi-Project Workspace Serialization (`binary_loader.js`, `state.js`)](#14-multi-project-workspace-serialization-binary_loaderjs-statejs)
15. [RE Scientific Calculators & Multi-Encoding Converter Engine (`converter.js`)](#15-re-scientific-calculators--multi-encoding-converter-engine-converterjs)
16. [Binary Patching, Search & Custom Toolchain Pipeline (`patch.js`, `patch_service.py`)](#16-binary-patching-search--custom-toolchain-pipeline-patchjs-patch_servicepy)
17. [Engineering Post-Mortem: Solved Architectural Edge Cases](#17-engineering-post-mortem-solved-architectural-edge-cases)

---

## 1. Architectural Overview & Design Principles

HT-RE / IDREE is designed on an asynchronous client-server architecture separating high-speed UI interaction from low-level systems execution:

```text
┌────────────────────────────────────────────────────────────────────────────────────────┐
│                                   BROWSER CLIENT                                       │
│  - xterm.js WebGL/Canvas Terminal Canvas  - Virtual DOM Viewport Rendering            │
│  - Ace.js Multi-Instance IDE Layer        - Pure Vanilla ES6 (No Node/Babel/Webpack)   │
└───────────────────────────────────────────┬────────────────────────────────────────────┘
                                            │ HTTP JSON REST / Non-blocking Poll Streams
                                            ▼
┌────────────────────────────────────────────────────────────────────────────────────────┐
│                                FLASK BACKEND PROXY                                     │
│  - Python 3 / Flask on localhost:8000     - PTY Master/Slave File Descriptor Bridge    │
│  - Subprocess Life-cycle Management       - SHA-256 On-Disk Decompilation Cache        │
└─────────────────────┬──────────────────────────────────────────────┬───────────────────┘
                      │                                              │
                      ▼                                              ▼
┌───────────────────────────────────────────┐  ┌─────────────────────────────────────────┐
│          LOW-LEVEL SYSTEMS ENGINES        │  │          BINARY ANALYSIS ENGINES        │
│  - bin-debug-friendly (GDB/MI2 Engine)    │  │  - Kuna (Rust AST Decompiler)           │
│  - Bubblewrap Air-Gapped Namespace Sandbox│  │  - Ghidra analyzeHeadless JVM Bridge    │
│  - GNU Binutils (objdump, as, ld, readelf)│  │  - binpatch Exact/Heuristic Byte Engine │
└───────────────────────────────────────────┘  └─────────────────────────────────────────┘
```

### Core Tenets
1. **Zero DOM Layout Breakage:** Low-level debugger TUIs rely on rigid character grids. Wrapping TUI output into DOM flex cards causes spacing errors. HT-RE streams PTY output directly into `xterm.js`, guaranteeing 1:1 character alignment.
2. **Deterministic Sandboxing:** All dynamic binaries and external tracers run inside ephemeral Bubblewrap containers with dropped Linux capabilities and isolated network namespaces.
3. **Persistent Hash-Indexed Caches:** Expensive analysis operations (such as decompilation) are indexed on disk by binary SHA-256 hash in `.htre_cache/<sha256>.json`, eliminating redundant processing across sessions.

---

## 2. Complete Directory & Module Layout

```text
HT-RE/
├── server.py                   # Flask API entry point and route dispatchers
├── index.html                  # Single-page HTML skeleton, modals, and dock anchors
├── README.md                   # User guide and feature overview
├── DOCUMENTATION.md            # Technical architecture and internal specification
├── history.json                # Local storage for recently analyzed binary paths
├── tracking.json               # Workflow activity log (clickstream and analysis metrics)
├── DecompileHeadless.java      # Ghidra script for single function extraction & PIE normalization
├── DecompileAll.java           # Ghidra script for whole-binary batch decompilation
├── backend/                    # Python Backend Services
│   ├── __init__.py             # Package marker
│   ├── config.py               # Constants (Port 8000, history limits, static paths)
│   ├── debug_service.py        # PTY hooks, xterm bridge, mapper, heap dumper, strace, binwalk
│   ├── disasm_service.py       # objdump wrappers, symbol extraction, RIP string resolution
│   ├── export_service.py       # Granular JSON workspace report exporter
│   ├── generic_service.py      # readelf, stat, file, and ldd inspection wrappers
│   ├── ghidra_service.py       # Kuna + Ghidra dual-engine decompilation orchestrator
│   ├── history_service.py      # Binary history serialization and upload management
│   ├── patch_service.py        # binpatch, GNU as, objcopy, and compiler pipeline
│   ├── utils.py                # Subprocess runner, toolchain detection, SHA-256 caching
│   └── bdf/                    # (Optional) Embedded/vendored bin-debug-friendly engine
│       ├── main.py             # Debugger entry point
│       ├── heap_dump.py        # Lifecycle heap dumper
│       ├── stack_strings.py    # Stack & register string extractor
│       └── src/                # elf_utils.py, gdb_session.py, sandbox.py, mapper.py, etc.
└── static/                     # Frontend Static Assets
    ├── css/
    │   ├── main.css            # Base styles, taskbar dock, sidebar, and scroller layout
    │   ├── modal.css           # Floating draggable windows and Ace Editor styling
    │   └── patch.css           # Debugger TUI layout, Code IDE panels, resizers
    └── js/
        ├── state.js            # Global state stores, project workspaces, regex constants
        ├── scroller.js         # Virtual DOM scroller engine with dynamic line-height
        ├── functions.js        # Left sidebar symbol parsing (nm) and context menus
        ├── disassembly.js      # objdump bindings, jump history, and address resolution
        ├── ghidra.js           # Kuna/Ghidra trigger logic and Combined View stitching
        ├── modal.js            # Multi-window manager (MWM) and Ace session sync
        ├── strings.js          # Cross-referencing `strings` with RIP instruction targets
        ├── export.js           # Granular JSON workspace export dialog
        ├── debug.js            # xterm.js TUI controller, PTY bridge, mapper/heap polling
        ├── patch.js            # binpatch UI bindings, GNU assembler/disassembler
        ├── ide_db.js           # IndexedDB persistence layer for Code IDE files and layouts
        ├── ide_theme.js        # Code IDE themes, syntax colors, and Anti-Brick Zoom
        ├── ide.js              # Code IDE core: nested file tree, 7 layouts, resizers
        ├── autocomplete.js     # Autocomplete dictionary across 16 programming languages
        ├── converter.js        # BigInt data converters, Float16/32/64, RE calculators
        ├── binary_loader.js    # Binary loading, file picker uploads, workspace switcher
        └── main.js             # Tab router, font-size zoom engine, search handlers
```

*(Note on `bin-debug-friendly`: `backend/debug_service.py` dynamically locates `bdf` by searching `backend/bdf/`, system `/opt/bin-debug-friendly/`, user `~/.local/share/bin-debug-friendly/`, or `~/GitHub_Projects/bin-debug-friendly/`).*

---

## 3. Exhaustive Backend REST API Pipeline (`server.py`)

Every endpoint in `server.py` is documented below:

| Route | Method | Handler | Description |
| :--- | :--- | :--- | :--- |
| `/api/load` | `POST` | `handle_load_binary` | Parses ELF architecture, computes SHA-256, loads cached decompilation. |
| `/api/upload` | `POST` | `api_upload` | Stores uploaded multipart binaries in `.htre_uploads/` with permissions `0o755`. |
| `/api/history` | `GET` | `get_history` | Returns the list of 10 most recently analyzed binaries. |
| `/api/history_delete` | `POST` | `handle_delete_history` | Removes a specific binary from recent history. |
| `/api/nm` | `POST` | `handle_nm` | Extracts defined text symbols using `nm -n -S --defined-only` with `_start` fallback. |
| `/api/objdump-d` | `POST` | `handle_disasm` | Executes `objdump` with Intel/AT&T syntax, opcode support, and RIP string comments. |
| `/api/function_code` | `POST` | `handle_function_code` | Disassembles a specific function boundary given its virtual address. |
| `/api/resolve_strings` | `POST` | `handle_resolve_strings` | Cross-references `strings -a -t x` with RIP-relative instruction offsets. |
| `/api/decompile` | `POST` | `handle_decompile_single` | Invokes Kuna (with automatic Ghidra Headless fallback) on a single function symbol. |
| `/api/decompile_all` | `POST` | `handle_decompile_batch` | Runs whole-binary batch decompilation and saves results to SHA-256 disk cache. |
| `/api/generic` | `POST` | `handle_generic_cmd` | Multiplexes `readelf -h` (with `stat`, `file`, `ldd`, `ls`), `readelf -S`, `strings`, `objdump -R`, and `xxd`. |
| `/api/debug/tui_start` | `POST` | `handle_tui_start` | Spawns `bin-debug-friendly` inside an air-gapped PTY master/slave pair. |
| `/api/debug/tui_input` | `POST` | `handle_tui_input` | Transmits raw keystrokes/text to the PTY master file descriptor. |
| `/api/debug/tui_poll` | `POST` | `handle_tui_poll` | Reads queued ANSI terminal output chunks from the PTY stream. |
| `/api/debug/tui_resize`| `POST` | `handle_tui_resize` | Updates PTY window geometry via `ioctl(TIOCSWINSZ)`. |
| `/api/debug/tui_stop`  | `POST` | `handle_tui_stop` | Terminates active debugger PTY processes cleanly. |
| `/api/debug/map`       | `POST` | `handle_debug_map` | Starts autonomous execution mapping (`--map`) in a background thread. |
| `/api/debug/map_poll`  | `POST` | `handle_debug_map_poll` | Polls mapper progress and flags interactive stdin prompt states. |
| `/api/debug/map_input` | `POST` | `handle_debug_map_input`| Feeds live stdin input or EOF to a paused mapper session. |
| `/api/debug/heap_dump` | `POST` | `handle_debug_heap_dump`| Runs lifecycle heap dumping across `sys_read` and anti-wipe function traps. |
| `/api/debug/heap_poll` | `POST` | `handle_debug_heap_poll`| Polls heap dumper progress and flags interactive stdin prompt states. |
| `/api/debug/heap_input`| `POST` | `handle_debug_heap_input`| Feeds live stdin input or EOF to a paused heap dump session. |
| `/api/debug/stack_strings` | `POST` | `handle_debug_stack_strings` | Ingests trace logs and reconstructs chronological stack & register strings. |
| `/api/debug/runs`      | `POST` | `handle_debug_list_runs` | Lists available mapped, heap dump, and recording folders in `.htre_debug_runs/`. |
| `/api/debug/read_artifact` | `POST` | `handle_debug_read_artifact` | Reads textual trace logs (`full_trace.txt`, `full_recording.txt`, `heap.strings.txt`). |
| `/api/debug/trace_start` | `POST` | `handle_trace_start` | Spawns sandboxed `strace` connected to a PTY for live I/O and syscall monitoring. |
| `/api/debug/trace_poll`  | `POST` | `handle_trace_poll` | Polls live program stdout and captured syscall/socket lines. |
| `/api/debug/trace_input` | `POST` | `handle_trace_input` | Feeds interactive stdin text to the running strace process. |
| `/api/debug/trace_eof`   | `POST` | `handle_trace_eof` | Closes stdin on the running strace process (sends EOF). |
| `/api/debug/trace_stop`  | `POST` | `handle_trace_stop` | Kills the active sandboxed strace process. |
| `/api/debug/binwalk`   | `POST` | `handle_binwalk` | Executes `binwalk` for signatures, extraction, and in-memory base64 entropy plotting. |
| `/api/compile`         | `POST` | `handle_compile` | Compiles Code IDE source trees using chosen compilers and flag matrices. |
| `/api/assemble`        | `POST` | `handle_assemble` | Assembles mnemonic text to raw machine code bytes using GNU `as` and `objcopy`. |
| `/api/disassemble_raw` | `POST` | `handle_disassemble_raw` | Disassembles arbitrary hexadecimal instruction bytes into assembly mnemonics. |
| `/api/binpatch`        | `POST` | `handle_binpatch` | Executes byte patching, exact search, and heuristic search via `binpatch`. |
| `/api/patch_history`   | `POST` | `get_patch_history` | Lists all `.bak` and timestamped backups for a patched binary. |
| `/api/restore_patch`   | `POST` | `restore_patch` | Overwrites current binary with a selected backup file. |
| `/api/delete_patch_backup` | `POST` | `delete_patch_backup` | Deletes a specific `.bak` or timestamped backup file from disk. |
| `/api/export`          | `POST` | `handle_export` | Bundles selective analysis components into an offline JSON report. |
| `/api/track`           | `POST` | `track_action` | Appends user interaction metrics to `tracking.json`. |

*(Note: The legacy standalone endpoints `/api/debug/registers`, `/api/debug/set_reg`, and `/api/debug/read_memory` were retired because register inspection, live mutation, and memory dumping now execute directly inside the live GDB PTY session via `/api/debug/tui_input`, preventing out-of-band state drift).*

---

## 4. Native PTY & Terminal Streaming Subsystem (`debug_service.py`, `debug.js`)

HT-RE embeds an interactive terminal debugger powered by **xterm.js** connected to a real Linux Pseudo-Terminal (PTY) running `bin-debug-friendly`.

```text
┌────────────────────────┐                   ┌────────────────────────┐
│  Browser: xterm.js     │                   │  Backend: PTY Master   │
│  - Captures keystrokes │ ── /tui_input ──> │  - Writes to master fd │
│  - Renders ANSI frames │ <── /tui_poll ─── │  - Reads non-blocking  │
└────────────────────────┘                   └───────────┬────────────┘
                                                         │ slave_fd
                                                         ▼
                                             ┌────────────────────────┐
                                             │  bwrap Container       │
                                             │  - gdb --interpreter=mi│
                                             │  - target_bin          │
                                             └────────────────────────┘
```

### PTY Master/Slave Lifecycle
1. `pty.openpty()` creates a linked master and slave file descriptor pair.
2. Window dimensions (`cols`, `rows`) are pushed to the master descriptor using `fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))`.
3. The process is spawned with `stdin=slave_fd`, `stdout=slave_fd`, and `stderr=slave_fd`. The slave descriptor is closed in the parent immediately after spawning.
4. The master descriptor is set to non-blocking mode (`O_NONBLOCK`). A background reader thread consumes output chunks and enqueues them in memory.
5. In the browser, `term.onData()` sends raw keystrokes to `/api/debug/tui_input`, which writes directly to `master_fd`.

---

## 5. Dual-Engine Decompiler Subsystem: Kuna + Ghidra (`ghidra_service.py`, `utils.py`)

Decompilation prioritizes **Kuna** for performance, falling back to **Ghidra Headless** when Kuna is not installed or encounters unsupported binary structures.

### Kuna Invocation Pipeline
1. `find_kuna_bin()` searches for `kuna` in `PATH`, `~/.local/bin/`, `~/.cargo/bin/`, and `/usr/local/bin/`.
2. **Single Function:** Dispatches `kuna decompile <path> <addr|name> --addr --json`. If JSON parsing succeeds, the C AST is extracted from the result dictionary.
3. **Batch Decompilation:** Dispatches `kuna decompile-all <path> --json --jobs <N>` across available CPU cores. If that fails, it falls back to `kuna decompile-project <path> -o <tmpdir> --jobs <N>` and parses generated `.c` files.
4. **PIE Base Offset Alignment:** If the binary is PIE and Kuna loads it at an offset base (e.g., `0x100000`), delta mapping aligns Kuna function addresses with `nm` symbols:
   $$\Delta = \text{Addr}_{\text{kuna}} - \text{Addr}_{\text{nm}}$$
   Both absolute and relative keys are saved in `.htre_cache/<sha256>.json`.

### Ghidra Fallback Pipeline
If Kuna is unavailable, `find_ghidra_headless()` resolves `analyzeHeadless` and runs `DecompileHeadless.java` or `DecompileAll.java` inside temporary isolated projects.

---

## 6. Disassembly & String Cross-Referencing (`disasm_service.py`)

Disassembly is generated via GNU `objdump` using architecture-specific toolchains (`aarch64-linux-gnu-objdump`, `arm-linux-gnueabihf-objdump`, or `objdump`).

### RIP-Relative String Resolution
Compilers generate PC-relative addressing to load strings from `.rodata`:
```text
  401149:   48 8d 3d b4 0e 00 00    lea    rdi, [rip + 0xeb4] # 402004 <_IO_stdin_used+0x4>
```
`disasm_service.py` intercepts these lines using the regular expression:
```python
rip_rel = re.compile(r'#\s*(?:0x)?([0-9a-fA-F]+)(?:\s*<|\s*$)')
```
Addresses are cross-referenced with `strings -a -t x <binary>` output. When an offset match is found, the literal string is appended as an inline comment:
```text
  401149:   48 8d 3d b4 0e 00 00    lea    rdi, [rip + 0xeb4] # 402004 <_IO_stdin_used+0x4>  ; "Hello World!"
```

---

## 7. The Code IDE Architecture: Snippet Saver Engine (`ide.js`, `ide_theme.js`, `ide_db.js`)

The Code IDE tab embeds the complete multi-file, multi-layout **Snippet Saver** engine, supporting full project creation and toolchain compilation.

### Supported Compilers
Pre-configured in `populateCompilersDropdown()`:
- `gcc`: Native GCC (C)
- `g++`: Native G++ (C++)
- `clang`: Clang (C/C++)
- `nasm`: NASM (x86/x64 Assembly)
- `fasm`: FASM (x86/x64 Assembly)
- `gas`: GNU Assembler `as`
- `arm-linux-gnueabihf-gcc`: ARM32 GCC Cross-Compiler
- `arm-linux-gnueabihf-as`: ARM32 GAS Cross-Assembler
- `aarch64-linux-gnu-gcc`: AArch64 GCC Cross-Compiler
- `aarch64-linux-gnu-as`: AArch64 GAS Cross-Assembler
- Custom Toolchain Templates (e.g. `cib` using `{compiler} {options} {input}`)

### Layout Engine
The IDE supports 7 distinct layout modes via `ideSplitMode`:
- **`tabs`**: Single editor pane with horizontal tab switching.
- **`vertical`**: Side-by-side flex panes separated by draggable vertical resizers.
- **`horizontal`**: Stacked top-to-bottom flex panes separated by draggable horizontal resizers.
- **`grid`**: Tiling grid dividing space into calculated columns and rows:
  $$\text{Cols} = \lceil\sqrt{N}\rceil, \quad \text{Rows} = \lceil N / \text{Cols} \rceil$$
- **`row`**: Infinite horizontal scrolling canvas with configurable pane widths (`ideRowPaneWidth`).
- **`column`**: Infinite vertical scrolling canvas with configurable pane heights (`ideColPaneHeight`).
- **`floating`**: Free-form window manager canvas with draggable headers, bottom-right resizing, Z-index elevation, and a **Snap to Grid** calculation button.

### Persistence & Storage (`ide_db.js`)
All files, folders, open tab states, window positions, and custom UI themes are stored in browser **IndexedDB** (`HTRE_CodeIDE_DB`). Exporting produces a full JSON snapshot of the workspace, which can be re-imported to restore state on other machines.

---

## 8. Air-Gapped Bubblewrap Security & Isolation Model (`sandbox.py`)

All dynamic execution (including `bin-debug-friendly`, `strace`, and untrusted toolchain compilations) runs sealed inside Linux kernel namespaces:

```text
bwrap \
  --ro-bind /usr /usr \
  --ro-bind /bin /bin \
  --ro-bind /lib /lib \
  --ro-bind /lib64 /lib64 \
  --ro-bind /etc/ld.so.cache /etc/ld.so.cache \
  --dev /dev \
  --proc /proc \
  --tmpfs /tmp \
  --bind <temp_workdir> /tmp/work \
  --unshare-all \
  --cap-drop ALL \
  --new-session \
  --die-with-parent \
  --chdir /tmp/work \
  --clearenv \
  --setenv PATH /usr/bin:/bin:/usr/sbin:/sbin \
  --setenv TMPDIR /tmp
```

- **Filesystem Isolation:** The host `/home` directory is completely unmounted and invisible.
- **Network Isolation:** `--unshare-all` unshares the network namespace, providing only an isolated loopback interface.
- **Privilege Stripping:** `--cap-drop ALL` strips all Linux capabilities (preventing `ptrace`, raw socket creation, or namespace manipulation).
- **Terminal Injection Protection:** `--new-session` detaches the process from controlling TTYs, preventing `TIOCSTI` terminal injection attacks.

---

## 9. Pure-Python ELF Parsing & `sstrip` Synthetic Section Repair (`elf_utils.py`)

Standard reverse-engineering tools crash when processing binaries stripped with `sstrip` because the Section Header Table is deleted (`e_shoff = 0`, `e_shnum = 0`).

### The Synthetic Section Reconstruction Algorithm
When an `sstrip`ped binary is detected:
1. `parse_elf()` reads `PT_LOAD` program headers directly to identify the executable code segment (`PF_X`) and writable data segment (`PF_W`).
2. `reconstruct_sstripped_sections()` creates a temporary copy in `/tmp/work/target_bin`.
3. It constructs a new `.shstrtab` containing `\x00.text\x00.data\x00.shstrtab\x00`.
4. It appends 4 synthetic section headers (`NULL`, `.text`, `.data`, `.shstrtab`) to the end of the file past the last `PT_LOAD` segment so no runtime virtual addresses shift.
5. It updates the ELF header fields `e_shoff`, `e_shentsize`, `e_shnum = 4`, and `e_shstrndx = 3`.
GDB's BFD loader can then disassemble, set breakpoints, and read symbols without modifying the original binary on disk.

---

## 10. Autonomous Execution Mapping & Lifecycle Heap Dumping

### Execution Mapping (`--map`)
`run_execution_mapper()` steps through instructions, recording:
- Target instruction mnemonics, addresses, and operand classifications (`jump`, `call`, `ret`, `mem`).
- General-purpose register values and string dereferences (`DEREF: RDI->'secret'`).
- Active stack frames and byte-level diffs (`STACK CHANGED`).
- System call entry and exit parameters via GDB `catch syscall`.
- Interactive Stdin Support: Supports multi-line pre-queued input (using `\n`) and live modal prompt overlays in the UI.
- Safety bounds: Enforces a 250 MB directory cap (`FolderSizeGuard`) and a 2,000,000 instruction limit to prevent disk exhaustion from infinite loops.

### Lifecycle Heap Dumping (`heap_dump.py`)
To prevent binaries from hiding secrets in temporary heap allocations:
1. **Pre-Stdin Trap:** Catches kernel `sys_read` on `fd == 0`, snapshotting `[heap]` before inputs are processed.
2. **Post-Stdin Anti-Wipe Traps:** Installs breakpoints on `strcmp`, `strncmp`, `memcmp`, `explicit_bzero`, `__explicit_bzero_chk`, `free`, and `exit_group`.
3. Whenever an anti-wipe breakpoint triggers from the main binary, `[heap]` is snapshotted immediately before memory is scrubbed or freed, deduplicating up to 16 distinct states into `heap.bin` and `heap.strings.txt`.

---

## 11. Dynamic Stack & Register String Recovery (`stack_strings.py`)

Static `strings <bin>` only inspects `.rodata`. Obfuscated binaries that decode secrets onto the stack or pass pointers in registers leave no static trace.
1. `stack_strings.py` parses `full_recording.txt` or `full_trace.txt`.
2. It parses hex rows from stack dumps and merges string values captured from register dereferences (`DEREF`).
3. **Prefix Collapsing:** Progressive byte-by-byte string constructions (`c` $\rightarrow$ `cr` $\rightarrow$ `cra` $\rightarrow$ `crackme123`) are collapsed into the final surviving string.
4. Output is saved to `<target>_all_stacks.bin` and `<target>_stack_strings.txt` with discovery event timestamps.

---

## 12. Virtual DOM Scroller Engine (`scroller.js`)

Rendering 100,000+ lines of disassembly in standard browser DOMs causes severe rendering lag. `VirtualScroller` recycles DOM nodes dynamically:

```text
┌─────────────────────────────────────────────────────────────┐
│ Container: overflow-y: auto (Height: e.g. 800px)            │
│  ┌───────────────────────────────────────────────────────┐  │
│  │ Ghost Spacer (Height: lines.length * lineHeight px)   │  │
│  └───────────────────────────────────────────────────────┘  │
│  ┌───────────────────────────────────────────────────────┐  │
│  │ .vs-viewport (position: absolute; translateY(Y px))   │  │
│  │   Visible rendered DOM rows (~45 nodes only)          │  │
│  └───────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────┘
```

### Window Calculation
$$\text{startIndex} = \max\left(0, \left\lfloor \frac{\text{scrollTop}}{\text{lineHeight}} \right\rfloor - 5\right)$$
$$\text{endIndex} = \min\left(\text{lines.length}, \text{startIndex} + \left\lceil \frac{\text{clientHeight}}{\text{lineHeight}} \right\rceil + 10\right)$$
Only ~45 DOM nodes exist in the tree at any time. When font size zooms (`A-` / `A+`), `setLineHeight()` recalculates spacer heights and rescales scroll positions smoothly without line drift.

---

## 13. Floating Multi-Window Desktop (MWM) (`modal.js`)

Double-clicking any function opens an independent floating window managed by a window manager engine:
- **Z-Index Layering:** Focused windows increment `topZIndex` and elevate above others.
- **Tab Merging & Detaching:** Drag tabs between windows to merge them, or right-click to "Pop into New Window".
- **Ace Editor Synchronization:** Each window embeds an Ace Editor instance syncing edits to `userEditedDecompCache[binaryPath + '|||' + addr]`.
- **Token Converter:** Right-clicking hex or decimal literals allows inline conversion to Hex, Decimal, or ASCII.

---

## 14. Multi-Project Workspace Serialization (`binary_loader.js`, `state.js`)

When switching between Binary A and Binary B:
1. `saveCurrentProjectState()` serializes:
   - Active view tab name (`activeTab`).
   - Exact scroll position of the active view into `openProjects[A].scrolls[currentTab]`.
   - Complete debug state (sandbox options, record toggles, arguments, font sizes).
   - Complete converter state and all active calculators.
2. The scroller for Binary A is flagged inactive (`isReady = false`) to prevent teardown events from leaking scroll positions.
3. Binary B's context is loaded and its saved scroll positions, converter state, and floating windows are restored without re-fetching static disassembly from the backend.

---

## 15. RE Scientific Calculators & Multi-Encoding Converter Engine (`converter.js`)

Simulates physical CPU registers and data types using JavaScript `BigInt`:
- **Boundary Clamping:** `BigInt.asUintN(bits, val)` and `BigInt.asIntN(bits, val)` enforce overflow across Int8–Int64 and UInt8–UInt64.
- **Float16 (Half Precision):** Implements bitwise IEEE 754 half-precision decoding and encoding.
- **Float32 & Float64:** Uses native binary `ArrayBuffer` allocations with `DataView`.
- **RE Functions:** Injects `bswap32`, `bswap64`, `rol`, and `ror` into the `math.js` parser.
- **Prefix-Free Hex:** Auto-rewrites raw hex values (`4A00 + FF`) to valid hex literals (`0x4A00 + 0xFF`).
- **Multi-Encoding Strings (`updateStrConv`):**
  - **UTF-8 / ASCII:** Encoded via `TextEncoder` and decoded via `TextDecoder('utf-8')`.
  - **UTF-16LE:** Decoded via `TextDecoder('utf-16le')` and encoded via 16-bit shift/mask (`(code & 0xFF)` and `((code >> 8) & 0xFF)`).
  - **ANSI (Windows-1252):** Decoded via `TextDecoder('windows-1252')` and encoded byte-by-byte.

---

## 16. Binary Patching, Search & Custom Toolchain Pipeline (`patch.js`, `patch_service.py`)

### `binpatch` Interface
Provides a visual interface to the `binpatch` CLI:
- **Write Mode:** Patches bytes at offsets (`-o`) or virtual addresses (`-va`) with automatic `.bak` backup files.
- **Search Modes:** Runs exact (`-f`) or heuristic wildcard substring searches (`-fh`).
- **Resolve Mode:** Disassembles logic blocks at offsets or auto-resolved entry points (`-m` main, `-e` entry) with architecture-aware "Stream Until Return" (`-r`).
- **Immediate Cache Invalidation:** Applying a patch automatically invalidates disassembly, hex dump, and string caches for the active binary, reloading views immediately.

### Code IDE Compilation Pipeline (`backend/patch_service.py`)
1. Staged files are written to a temporary build directory preserving their original file extensions (e.g., `main.c`, `exploit.asm`).
2. If a custom template is selected (such as `cib` using `{compiler} {options} {input}`), placeholders are substituted dynamically.
3. Successful compilation produces an executable saved to `.htre_uploads/<filename>_compiled_<timestamp>`, which is automatically registered in the **Compiled Binaries** list for one-click workspace loading.

---

## 17. Engineering Post-Mortem: Solved Architectural Edge Cases

### Case 1: Ace Editor Mouse Selection Misalignment in Code IDE
* **Symptom:** In the Code IDE tab, clicking or dragging with the mouse selected text at incorrect, distorted character coordinates.
* **Root Cause:** Two conflicting CSS behaviors:
  1. `panel.style.zoom = ideCurrentSettings.appZoom` placed CSS `zoom` on a child container (`#idePanel`), distorting Ace's `getBoundingClientRect()` vs. `e.clientX/Y` calculations.
  2. Global `* { box-sizing: border-box; }` in `main.css` leaked into `.ace_editor`, causing Ace to calculate character widths using `content-box` while rendering text with `border-box`.
* **Resolution:** Removed CSS `zoom` from `#idePanel` (handling editor zoom cleanly via `editor.setFontSize(px)`) and added explicit box-sizing isolation:
  ```css
  #idePanel .ace_editor, #idePanel .ace_editor * { box-sizing: content-box !important; }
  ```

### Case 2: Disassembly Hidden on `-O0 -fPIE -pie` + `sstrip`ped Binaries
* **Symptom:** Binaries stripped with `sstrip` showed empty disassembly in HT-RE, despite being visible in `binpatch`.
* **Root Cause:**
  1. Frontend option mismatch: JavaScript sent `sections: "all"`, while Python checked `all_sections`.
  2. `get_elf_load_addr()` skipped `vaddr == 0` on PIE binaries and grabbed `PT_LOAD[1]` (`0x1000`), passing `--adjust-vma=0x1000` and shifting addresses by an extra `+0x1000`.
* **Resolution:** Normalized options handling, computed the true load delta:
  $$\Delta = p\_vaddr - p\_offset$$
  and preserved valid `objdump -D` output.

### Case 3: Stray `.png` Files and `extractions/` Left in Repo Root by Binwalk
* **Symptom:** Running entropy scans (`-E`) generated PNG graphs (e.g. `main_c_compiled_1795791081.png`) and `extractions/` in the project root.
* **Root Cause:** `binwalk -E` and `-e` write files to the current working directory of the calling process by default.
* **Resolution:** Sandboxed binwalk execution inside temporary directories (`tempfile.TemporaryDirectory()`), converted generated entropy PNGs to in-memory base64 strings for browser preview, and immediately deleted image files from disk.

### Case 4: Strace Exiting Immediately on Binaries with `stdin`
* **Symptom:** Running sandboxed strace exited immediately without waiting for input on programs calling `fgets` or `scanf`.
* **Root Cause:** `trace_start` passed `close_eof: !stdinInput`, closing `stdin` on launch whenever pre-queued input was empty.
* **Resolution:** Kept `stdin` open by default (`close_eof: false`), implemented interactive input streaming over the PTY, and added dedicated **Send Stdin** and **Send EOF** buttons.

### Case 5: Broken Strace Resizer in Frontend
* **Symptom:** Dragging the vertical divider in the Strace tab caused layout jumps.
* **Root Cause:** Both `data-prev` and `data-next` attributes pointed to the outer container `#trace-pane-top`.
* **Resolution:** Corrected targets to `#dbg-strace-out` and `#dbg-strace-net` and added horizontal resizer bindings.

---

## 18. License

This project is open-source software licensed under the **GNU General Public License v3.0 (GPLv3)**.
