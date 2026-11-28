import os
import re
import json
import subprocess
import tempfile
from backend.utils import validate, find_kuna_bin, find_ghidra_headless, run_cmd, save_decomp_cache
from backend.disasm_service import handle_nm


def _clean_hex_addr(addr_str):
    if addr_str is None:
        return ''
    s = str(addr_str).strip()
    s = re.sub(r'^0x0*', '', s, flags=re.IGNORECASE)
    return s or '0'


def _run_kuna_cmd(args, timeout=120):
    try:
        res = subprocess.run(args, capture_output=True, text=True, errors='ignore', timeout=timeout)
        return res.stdout, res.stderr, res.returncode
    except Exception as e:
        return "", str(e), 1


def _extract_code_from_func_obj(obj):
    if isinstance(obj, str):
        return obj.strip()
    if isinstance(obj, dict):
        for key in ('code', 'pseudocode', 'c', 'body', 'source', 'decompiled'):
            val = obj.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
    return ""


def _parse_kuna_single_json(stdout_text):
    if not stdout_text or not stdout_text.strip():
        return None
    try:
        data = json.loads(stdout_text)
    except Exception:
        return None

    if isinstance(data, dict):
        if data.get('error') and not data.get('functions'):
            return None
        funcs = data.get('functions')
        if isinstance(funcs, list) and len(funcs) > 0:
            code = _extract_code_from_func_obj(funcs[0])
            return code or None
        if isinstance(funcs, dict) and len(funcs) > 0:
            first_val = next(iter(funcs.values()))
            code = _extract_code_from_func_obj(first_val)
            return code or None
        direct = _extract_code_from_func_obj(data)
        if direct:
            return direct
    elif isinstance(data, list) and len(data) > 0:
        code = _extract_code_from_func_obj(data[0])
        return code or None

    return None


def _kuna_list_functions(kuna_bin, path):
    out, _, rc = _run_kuna_cmd([kuna_bin, "functions", path, "--json"], timeout=60)
    if rc != 0 or not out.strip():
        return []
    try:
        data = json.loads(out)
    except Exception:
        return []

    if isinstance(data, list):
        return data
    if isinstance(data, dict):
        for k in ('functions', 'items', 'symbols'):
            if isinstance(data.get(k), list):
                return data[k]
    return []


def _extract_addr_and_name(entry):
    if not isinstance(entry, dict):
        return "", ""
    addr_val = ""
    for k in ('address', 'addr', 'entry', 'entry_point', 'start', 'va'):
        if k in entry and entry[k] is not None:
            addr_val = str(entry[k]).strip()
            break
    name_val = ""
    for k in ('name', 'symbol', 'func_name'):
        if k in entry and isinstance(entry[k], str) and entry[k].strip():
            name_val = entry[k].strip()
            break
    return addr_val, name_val


def _try_kuna_decompile_single(kuna_bin, path, seek_target, name):
    # Build candidate lookup targets (handle raw offset, symbol name, and PIE image bases)
    targets = []
    targets.append((seek_target, True))

    if name and name not in ('unknown_function', 'Combined View'):
        targets.append((name, False))

    try:
        raw_int = int(seek_target, 16)
        kuna_funcs = _kuna_list_functions(kuna_bin, path)
        if kuna_funcs:
            # 1. Exact name match
            if name and name != 'unknown_function':
                for kf in kuna_funcs:
                    k_addr, k_name = _extract_addr_and_name(kf)
                    if k_name == name and k_addr:
                        targets.append((k_addr if k_addr.startswith('0x') else f'0x{k_addr}', True))
            # 2. Address / PIE base offset match (e.g. 0x100000 or 0x10000)
            for kf in kuna_funcs:
                k_addr, _ = _extract_addr_and_name(kf)
                if not k_addr:
                    continue
                try:
                    k_int = int(k_addr, 16) if isinstance(k_addr, str) else int(k_addr)
                    if k_int == raw_int or k_int == raw_int + 0x100000 or k_int == raw_int + 0x10000 or k_int == raw_int + 0x400000:
                        targets.append((hex(k_int), True))
                except Exception:
                    pass
    except Exception:
        pass

    seen = set()
    for tgt, is_addr in targets:
        key = (tgt, is_addr)
        if key in seen:
            continue
        seen.add(key)

        cmd_json = [kuna_bin, "decompile", path, tgt]
        if is_addr:
            cmd_json.append("--addr")
        cmd_json.append("--json")

        out, _, rc = _run_kuna_cmd(cmd_json, timeout=60)
        if rc == 0:
            code = _parse_kuna_single_json(out)
            if code:
                return code

        # Fallback to plain text output without --json if needed
        cmd_txt = [kuna_bin, "decompile", path, tgt]
        if is_addr:
            cmd_txt.append("--addr")
        out_txt, _, rc_txt = _run_kuna_cmd(cmd_txt, timeout=60)
        if rc_txt == 0 and out_txt.strip():
            trimmed = out_txt.strip()
            if not trimmed.lower().startswith("error:") and "(" in trimmed and "{" in trimmed:
                return trimmed

    return None


def _map_pie_aliases(results, nm_name_to_addr, kuna_entries):
    # Compute PIE delta if nm addresses differ from Kuna's loaded ImageBase
    deltas = []
    for abs_int, name in kuna_entries:
        if name and name in nm_name_to_addr:
            nm_int = nm_name_to_addr[name]
            if abs_int >= nm_int:
                deltas.append(abs_int - nm_int)

    common_delta = 0
    if deltas:
        common_delta = max(set(deltas), key=deltas.count)
    else:
        # Heuristic if stripped: check if all addresses appear shifted by 0x100000
        if kuna_entries and all(a >= 0x100000 for a, _ in kuna_entries) and not any(a >= 0x400000 for a, _ in kuna_entries):
            common_delta = 0x100000

    if common_delta > 0:
        extra = {}
        for abs_int, _ in kuna_entries:
            abs_key = _clean_hex_addr(hex(abs_int))
            if abs_key in results and abs_int >= common_delta:
                rel_key = _clean_hex_addr(hex(abs_int - common_delta))
                if rel_key not in results:
                    extra[rel_key] = results[abs_key]
        results.update(extra)


def _try_kuna_decompile_batch(kuna_bin, path):
    nm_data = handle_nm(path)
    nm_name_to_addr = {}
    for f in nm_data.get('functions', []):
        try:
            nm_name_to_addr[f['name']] = int(f['addr'], 16)
        except Exception:
            pass

    jobs = str(min(8, max(2, os.cpu_count() or 4)))
    results = {}
    kuna_entries = []

    # 1. Primary path: `kuna decompile-all <path> --json --jobs <N>`
    out, _, rc = _run_kuna_cmd([kuna_bin, "decompile-all", path, "--json", "--jobs", jobs], timeout=300)
    if rc == 0 and out.strip():
        try:
            data = json.loads(out)
            funcs = data.get('functions') if isinstance(data, dict) else data
            if isinstance(funcs, list):
                for item in funcs:
                    code = _extract_code_from_func_obj(item)
                    if not code:
                        continue
                    addr_val, name_val = _extract_addr_and_name(item)
                    if addr_val:
                        try:
                            addr_int = int(addr_val, 16) if isinstance(addr_val, str) else int(addr_val)
                            clean_abs = _clean_hex_addr(hex(addr_int))
                            results[clean_abs] = code
                            kuna_entries.append((addr_int, name_val))
                        except Exception:
                            pass
                    if name_val and name_val in nm_name_to_addr:
                        results[_clean_hex_addr(hex(nm_name_to_addr[name_val]))] = code
            elif isinstance(funcs, dict):
                for k, v in funcs.items():
                    code = _extract_code_from_func_obj(v)
                    if not code:
                        continue
                    name_val = v.get('name', '') if isinstance(v, dict) else ''
                    try:
                        addr_int = int(k, 16)
                        clean_abs = _clean_hex_addr(hex(addr_int))
                        results[clean_abs] = code
                        kuna_entries.append((addr_int, name_val))
                    except Exception:
                        if k in nm_name_to_addr:
                            results[_clean_hex_addr(hex(nm_name_to_addr[k]))] = code
        except Exception:
            pass

    # 2. Secondary Kuna path if decompile-all didn't populate: `kuna decompile-project`
    if not results:
        with tempfile.TemporaryDirectory() as tmpdir:
            out_dir = os.path.join(tmpdir, "kuna_proj")
            _, _, rc_proj = _run_kuna_cmd(
                [kuna_bin, "decompile-project", path, "-o", out_dir, "--jobs", jobs],
                timeout=300
            )
            if rc_proj == 0 and os.path.exists(out_dir):
                c_files = []
                for root, _, files in os.walk(out_dir):
                    for fn in files:
                        if fn.endswith('.c'):
                            c_files.append(os.path.join(root, fn))
                for cf in c_files:
                    try:
                        with open(cf, 'r', errors='ignore') as f:
                            text = f.read()
                        # Check for per-function files or address markers
                        m_fn = re.match(r'^(?:sub_)?([0-9a-fA-F]+)\.c$', os.path.basename(cf))
                        if m_fn and text.strip():
                            addr_int = int(m_fn.group(1), 16)
                            results[_clean_hex_addr(hex(addr_int))] = text.strip()
                            kuna_entries.append((addr_int, ''))
                            continue

                        # Parse combined .c output annotated with address comments
                        blocks = re.split(r'(?=^/\*.*?(?:0x[0-9a-fA-F]+).*?\*/)', text, flags=re.MULTILINE)
                        for b in blocks:
                            m_addr = re.search(r'0x([0-9a-fA-F]+)', b.splitlines()[0] if b else '')
                            if m_addr and b.strip():
                                addr_int = int(m_addr.group(1), 16)
                                results[_clean_hex_addr(hex(addr_int))] = b.strip()
                                kuna_entries.append((addr_int, ''))
                    except Exception:
                        pass

    if not results:
        return None

    _map_pie_aliases(results, nm_name_to_addr, kuna_entries)
    results['BATCH_COMPLETE'] = "true"
    return results


def handle_decompile_single(path, addr, name, file_hash):
    if not validate(path):
        return {'error': 'Invalid binary path.'}

    seek_target = addr if str(addr).startswith('0x') else f'0x{addr}'
    clean_addr = _clean_hex_addr(seek_target)

    # 1. Try Kuna first (Rust-based fast decompiler)
    kuna_bin = find_kuna_bin()
    if kuna_bin:
        kuna_code = _try_kuna_decompile_single(kuna_bin, path, seek_target, name)
        if kuna_code:
            save_decomp_cache(file_hash, {clean_addr: kuna_code})
            return {'output': kuna_code, 'backend': 'kuna'}

    # 2. Automatic fallback to Ghidra Headless
    script_path = os.path.abspath("DecompileHeadless.java")
    ghidra_bin = find_ghidra_headless()

    if ghidra_bin and os.path.exists(script_path):
        with tempfile.TemporaryDirectory() as tmpdir:
            script_dir = os.path.dirname(script_path)
            cmd = f'"{ghidra_bin}" "{tmpdir}" temp_proj -import "{path}" -scriptPath "{script_dir}" -postScript DecompileHeadless.java "{seek_target}" -deleteProject'
            out, _, _ = run_cmd(cmd)

            if "=== GHIDRA_C_START ===" in out:
                raw_c = out.split("=== GHIDRA_C_START ===")[1].split("=== GHIDRA_C_END ===")[0]
                clean_lines = [
                    re.sub(r'^.*?INFO\s+DecompileHeadless\.java>\s*', '', l)
                    for l in raw_c.splitlines()
                    if '(GhidraScript)' not in l and not l.strip().startswith(('INFO ', 'WARN '))
                ]
                c_code = '\n'.join(clean_lines).strip()
                save_decomp_cache(file_hash, {clean_addr: c_code})
                return {'output': c_code, 'backend': 'ghidra'}

            return {'output': f"// Decompilation error for {name} ({seek_target})."}

    if not kuna_bin:
        return {'output': "// Neither Kuna nor Ghidra analyzeHeadless was found on this system."}
    return {'output': f"// Kuna failed to decompile {name} ({seek_target}) and Ghidra fallback is not installed."}


def handle_decompile_batch(path, file_hash):
    if not validate(path):
        return {'error': 'Invalid binary path.'}

    # 1. Try Kuna first
    kuna_bin = find_kuna_bin()
    if kuna_bin:
        print("[*] Starting Batch Kuna Decompilation...")
        kuna_results = _try_kuna_decompile_batch(kuna_bin, path)
        if kuna_results and len(kuna_results) > 1:
            save_decomp_cache(file_hash, kuna_results)
            print(f"[+] Batch Decompiled {len(kuna_results)-1} mappings successfully with Kuna!")
            return {'functions': kuna_results, 'backend': 'kuna'}
        print("[!] Kuna batch returned no functions or failed; falling back to Ghidra...")

    # 2. Automatic fallback to Ghidra Headless
    script_path = os.path.abspath("DecompileAll.java")
    ghidra_bin = find_ghidra_headless()

    if ghidra_bin and os.path.exists(script_path):
        print("[*] Starting Batch Ghidra Decompilation...")
        with tempfile.TemporaryDirectory() as tmpdir:
            script_dir = os.path.dirname(script_path)
            cmd = f'"{ghidra_bin}" "{tmpdir}" temp_proj -import "{path}" -scriptPath "{script_dir}" -postScript DecompileAll.java -deleteProject'
            out, _, _ = run_cmd(cmd)

            results = {}
            pattern = re.compile(r'=== FUNC_START:([0-9a-fA-F]+):([0-9a-fA-F]*):([^\s=]+) ===\s*(.*?)\s*=== FUNC_END ===', re.DOTALL)
            for match in pattern.finditer(out):
                abs_addr = match.group(1).lstrip('0') or '0'
                rel_addr = match.group(2).lstrip('0') or '0'
                code_raw = match.group(4).strip()
                clean_lines = [
                    re.sub(r'^.*?INFO\s+DecompileAll\.java>\s*', '', l)
                    for l in code_raw.splitlines()
                    if '(GhidraScript)' not in l and not l.strip().startswith(('INFO ', 'WARN '))
                ]
                c_code = '\n'.join(clean_lines).strip()
                results[abs_addr] = c_code
                if rel_addr:
                    results[rel_addr] = c_code

            if results:
                results['BATCH_COMPLETE'] = "true"
                save_decomp_cache(file_hash, results)
                print(f"[+] Batch Decompiled {len(results)-1} mappings successfully with Ghidra!")
                return {'functions': results, 'backend': 'ghidra'}

    return {'error': 'Decompilation failed (both Kuna and Ghidra unavailable or failed).'}
