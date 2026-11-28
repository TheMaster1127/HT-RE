#!/usr/bin/env python3
# Copyright (C) 2026 bin-debug-friendly contributors
# License: GNU GPLv3 (https://www.gnu.org/licenses/gpl-3.0.html)
"""
stack_strings.py — Extracts, reconstructs, and deduplicates all dynamic strings
that ever materialized on the stack, heap dumps, or dereferenced registers.
"""

import argparse
import ast
import re
import sys
from pathlib import Path

HEX_ROW_RE = re.compile(
    r"0x[0-9a-fA-F]+:\s+((?:[0-9a-fA-F]{4}\s*){1,8})"
)
EVENT_HEADER_RE = re.compile(
    r"^\[(EVENT\s+#\d+|STEP\s+\d+)\]\s+(?:TIME=([^\s|]+))?.*?(?:(?:FUNC|LOCATION)\s*[:=]\s*(\S+))?",
    re.IGNORECASE,
)
DEREF_LINE_RE = re.compile(r"DEREF\s*:\s*(.+)$", re.IGNORECASE)
DEREF_TOKEN_RE = re.compile(r"([A-Za-z0-9]+)\s*->\s*('(?:\\.|[^'\\])*'|\"(?:\\.|[^\"\\])*\")")
HEAP_STR_LINE_RE = re.compile(r"^(0x[0-9a-fA-F]+)\s+\[([^\]]+)\]\s{1,2}(.+)$")
ANSI_STRIP_RE = re.compile(r"\x1b\[[0-9;]*m")


def find_trace_file(target: Path) -> Path:
    if target.is_file():
        return target
    if target.is_dir():
        for candidate in ("full_recording.txt", "full_trace.txt", "heap.strings.txt", "heap.bin"):
            p = target / candidate
            if p.is_file():
                return p
        txts = sorted(target.glob("*.txt"))
        if txts:
            return txts[0]
        bins = sorted(target.glob("*.bin"))
        if bins:
            return bins[0]
    sys.exit(f"[!] Error: cannot find trace or dump file in '{target}'")


def is_raw_binary_file(file_path: Path) -> bool:
    if file_path.suffix.lower() == ".bin":
        return True
    try:
        sample = file_path.open("rb").read(4096)
        return b"\x00" in sample
    except OSError:
        return False


def is_heap_strings_file(file_path: Path) -> bool:
    if file_path.name == "heap.strings.txt":
        return True
    try:
        with file_path.open("r", encoding="utf-8", errors="replace") as fh:
            for _ in range(10):
                line = fh.readline()
                if not line:
                    break
                if HEAP_STR_LINE_RE.match(line.rstrip("\r\n")):
                    return True
    except OSError:
        pass
    return False


def parse_heap_strings_file(file_path: Path) -> list[tuple[str, str, str]]:
    entries: list[tuple[str, str, str]] = []
    with file_path.open("r", encoding="utf-8", errors="replace") as fh:
        for line in fh:
            m = HEAP_STR_LINE_RE.match(line.rstrip("\r\n"))
            if m:
                addr_str = m.group(1)
                tag = m.group(2).strip()
                val = m.group(3)
                entries.append((addr_str, tag, val))
    return entries


def parse_trace_data(file_path: Path) -> tuple[list[dict], dict[str, dict]]:
    snapshots: list[dict] = []
    current_meta = {"event": "INIT", "time": "", "loc": ""}
    current_bytes = bytearray()
    current_derefs: list[tuple[str, str, dict]] = []
    deref_strings: dict[str, dict] = {}
    in_stack_block = False

    def flush_snapshot() -> None:
        if current_bytes or current_derefs:
            snapshots.append({
                "meta": dict(current_meta),
                "data": bytes(current_bytes),
                "derefs": list(current_derefs),
            })
            current_bytes.clear()
            current_derefs.clear()

    with file_path.open("r", encoding="utf-8", errors="replace") as fh:
        for line in fh:
            plain = ANSI_STRIP_RE.sub("", line).strip()

            m_ev = EVENT_HEADER_RE.match(plain)
            if m_ev:
                flush_snapshot()
                current_meta["event"] = m_ev.group(1) or "?"
                current_meta["time"] = m_ev.group(2) or ""
                current_meta["loc"] = m_ev.group(3) or ""
                in_stack_block = False
                continue

            m_deref = DEREF_LINE_RE.search(plain)
            if m_deref:
                for reg_name, raw_repr in DEREF_TOKEN_RE.findall(m_deref.group(1)):
                    try:
                        val = ast.literal_eval(raw_repr)
                    except Exception:
                        val = raw_repr.strip("'\"")
                    if val:
                        dmeta = {
                            "event": current_meta["event"],
                            "time": current_meta["time"],
                            "loc": f"{current_meta['loc']} ({reg_name.upper()} deref)",
                        }
                        current_derefs.append((val, reg_name, dmeta))
                        if val not in deref_strings:
                            deref_strings[val] = dmeta
                continue

            if (
                "STACK_ON_ENTRY" in plain
                or "FULL ACTIVE STACK" in plain
                or "STACK CHANGED" in plain
                or "STACK:" in plain
            ):
                in_stack_block = True
                continue

            if in_stack_block and plain.startswith(("-", "REGISTERS:", "[REGISTERS", "DISASSEMBLY:")):
                in_stack_block = False
                continue

            m_row = HEX_ROW_RE.search(plain)
            if m_row:
                hex_groups = m_row.group(1).replace(" ", "")
                try:
                    row_bytes = bytes.fromhex(hex_groups)
                    current_bytes.extend(row_bytes)
                except ValueError:
                    pass

    flush_snapshot()
    return snapshots, deref_strings


def extract_ascii_strings(data: bytes, min_len: int) -> list[str]:
    pattern = b"[\x20-\x7e]{" + str(min_len).encode() + b",}"
    matches = re.findall(pattern, data)
    return [m.decode("ascii", errors="replace") for m in matches]


def extract_ascii_strings_with_offsets(data: bytes, min_len: int) -> list[tuple[int, str]]:
    pattern = b"[\x20-\x7e]{" + str(min_len).encode() + b",}"
    return [
        (m.start(), m.group(0).decode("ascii", errors="replace"))
        for m in re.finditer(pattern, data)
    ]


def filter_redundant_prefixes(strings: list[str]) -> list[str]:
    if not strings:
        return []
    result: list[str] = []
    for i, s in enumerate(strings):
        is_sub = False
        for j, other in enumerate(strings):
            if i != j and s != other and s in other:
                is_sub = True
                break
        if not is_sub:
            result.append(s)
    return result or strings


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="stack_strings.py",
        description="Reconstruct dynamic stack/heap binary & extract unique runtime strings across time.",
    )
    parser.add_argument(
        "target",
        help="Path to trace/heapdump folder (record-*/ / *-mapped_*/ / *_heapdump/), trace file, or .bin dump",
    )
    parser.add_argument(
        "-n", "--min-len",
        type=int,
        default=4,
        help="Minimum string length to extract (default: 4)",
    )
    parser.add_argument(
        "-b", "--bin-out",
        default=None,
        help="Path to write concatenated binary file (default: <target>_all_stacks.bin)",
    )
    parser.add_argument(
        "-o", "--out",
        default=None,
        help="Path to write unique strings text file (default: <target>_stack_strings.txt)",
    )
    parser.add_argument(
        "-a", "--annotated",
        action="store_true",
        help="Show discovery timeline: [event @ location] for every first-seen string",
    )
    parser.add_argument(
        "-c", "--collapse",
        action="store_true",
        help="Collapse prefix build-ups (e.g. keep 'letmein123' and drop 'letm', 'letme')",
    )
    parser.add_argument(
        "-s", "--sort",
        action="store_true",
        help="Sort strings alphabetically instead of chronological discovery order",
    )
    parser.add_argument(
        "-q", "--quiet",
        action="store_true",
        help="Quiet mode: print only unique strings to stdout",
    )
    return parser


def main() -> None:
    parser = build_parser()
    args = parser.parse_args()

    target_path = Path(args.target).resolve()
    trace_file = find_trace_file(target_path)

    combined_binary = bytearray()
    first_seen: dict[str, dict] = {}
    deref_count = 0
    seen_deref_keys: set[str] = set()
    snapshot_count = 0
    total_derefs_parsed = 0
    source_label = trace_file.name

    # Mode 1: Raw binary file (heap.bin, *.stack.bin, or any binary dump)
    if is_raw_binary_file(trace_file):
        if not args.quiet:
            print(f"[*] Reading binary dump -> {trace_file}")
        raw_bin = trace_file.read_bytes()
        combined_binary.extend(raw_bin)
        snapshot_count = 1
        for off, s in extract_ascii_strings_with_offsets(raw_bin, args.min_len):
            if s not in first_seen:
                first_seen[s] = {"event": "BIN", "time": "", "loc": f"0x{off:x}"}

    # Mode 2: Heap dump folder or heap.strings.txt
    elif is_heap_strings_file(trace_file):
        if not args.quiet:
            print(f"[*] Reading heap dump -> {trace_file.parent if target_path.is_dir() else trace_file}")
        heap_bin_path = trace_file.parent / "heap.bin"
        has_heap_bin = heap_bin_path.is_file()
        if has_heap_bin:
            raw_bin = heap_bin_path.read_bytes()
            combined_binary.extend(raw_bin)
        else:
            raw_bin = b""

        entries = parse_heap_strings_file(trace_file)
        snapshot_count = len(entries)
        for addr_str, tag, s in entries:
            is_reg = tag.endswith("/reg")
            if is_reg:
                total_derefs_parsed += 1
            if len(s) >= args.min_len:
                if (is_reg or not has_heap_bin) and s not in seen_deref_keys:
                    seen_deref_keys.add(s)
                    combined_binary.extend(s.encode("ascii", errors="replace") + b"\x00")
                    if is_reg:
                        deref_count += 1
                if s not in first_seen:
                    first_seen[s] = {"event": tag, "time": "", "loc": addr_str}

        if has_heap_bin and raw_bin:
            for off, s in extract_ascii_strings_with_offsets(raw_bin, args.min_len):
                if s not in first_seen:
                    first_seen[s] = {"event": "heap.bin", "time": "", "loc": f"0x{off:x}"}

    # Mode 3: Standard --record / --map trace log
    else:
        if not args.quiet:
            print(f"[*] Reading trace -> {trace_file}")

        snapshots, deref_strings = parse_trace_data(trace_file)
        if not snapshots and not deref_strings:
            sys.exit("[!] No stack data, heap data, or register dereferences found in file.")

        snapshot_count = len(snapshots)
        total_derefs_parsed = len(deref_strings)

        for snap in snapshots:
            chunk = snap["data"]
            if chunk:
                combined_binary.extend(chunk)
                for s in extract_ascii_strings(chunk, args.min_len):
                    if s not in first_seen:
                        first_seen[s] = {
                            "event": snap["meta"]["event"],
                            "time": snap["meta"]["time"],
                            "loc": snap["meta"]["loc"],
                        }

            for s, _reg_name, meta in snap.get("derefs", []):
                if len(s) >= args.min_len:
                    if s not in seen_deref_keys:
                        seen_deref_keys.add(s)
                        combined_binary.extend(s.encode("ascii", errors="replace") + b"\x00")
                        deref_count += 1
                    if s not in first_seen:
                        first_seen[s] = meta

    if not first_seen and not combined_binary:
        sys.exit("[!] No strings or binary data extracted.")

    raw_strings = list(first_seen.keys())
    final_strings = filter_redundant_prefixes(raw_strings) if args.collapse else raw_strings

    if args.sort:
        final_strings.sort()

    base_name = target_path.name if target_path.is_dir() else target_path.stem
    bin_out_path = Path(args.bin_out) if args.bin_out else Path.cwd() / f"{base_name}_all_stacks.bin"
    txt_out_path = Path(args.out) if args.out else Path.cwd() / f"{base_name}_stack_strings.txt"

    bin_out_path.write_bytes(combined_binary)

    with txt_out_path.open("w", encoding="utf-8") as fh:
        fh.write(f"=== STRINGS EXTRACTED FROM {source_label} ===\n")
        fh.write(f"TOTAL_BINARY_BYTES: {len(combined_binary):,} bytes\n")
        fh.write(f"SNAPSHOTS_PARSED  : {snapshot_count}\n")
        fh.write(f"REGISTER_DEREFS   : {total_derefs_parsed} strings\n")
        fh.write(f"UNIQUE_STRINGS    : {len(final_strings)} (min_len={args.min_len})\n")
        fh.write("=" * 72 + "\n\n")

        for s in final_strings:
            meta = first_seen.get(s, {})
            if args.annotated:
                loc_str = f" @ {meta['loc']}" if meta.get("loc") else ""
                fh.write(f"[{meta.get('event', '?')}{loc_str}] {s}\n")
            else:
                fh.write(f"{s}\n")

    if args.quiet:
        for s in final_strings:
            if args.annotated:
                meta = first_seen.get(s, {})
                loc_str = f" @ {meta['loc']}" if meta.get("loc") else ""
                print(f"[{meta.get('event', '?')}{loc_str}] {s}")
            else:
                print(s)
    else:
        print(f"[+] Reconstructed binary saved : {bin_out_path} ({len(combined_binary):,} bytes)")
        print(f"[+] Unique strings saved       : {txt_out_path} ({len(final_strings)} strings, incl. {deref_count} register derefs)")
        print("-" * 72)
        print("=== UNIQUE STRINGS FOUND (STACK, HEAP & DEREF REGISTERS) ===")
        for s in final_strings[:50]:
            meta = first_seen.get(s, {})
            loc_str = f" @ {meta['loc']}" if meta.get("loc") else ""
            if args.annotated:
                print(f"  [{meta.get('event', '?'):<12}{loc_str:<32}] {s}")
            else:
                print(f"  {s}")
        if len(final_strings) > 50:
            print(f"  ... ({len(final_strings) - 50} more in {txt_out_path.name}) ...")


if __name__ == "__main__":
    main()
