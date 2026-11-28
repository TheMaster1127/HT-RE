import os
import re
from backend.utils import validate, run_cmd, get_objdump_cmd, get_file_hash, load_decomp_cache
from backend.disasm_service import handle_nm, handle_disasm, handle_resolve_strings, handle_function_code

def handle_export(path, opts, cfg):
    if not validate(path):
        return {'error': 'Invalid binary'}

    export_data = {
        'binary_path': path,
        'options_used': opts
    }

    # Detect C vs C++ to dynamically name the JSON key
    out_file, _, _ = run_cmd(f'file "{path}"')
    out_ldd, _, _ = run_cmd(f'ldd "{path}"')
    out_d, _, _ = run_cmd(f'readelf -d "{path}"')
    is_cpp = "libstdc++" in out_d or "C++" in out_file

    if cfg.get('header'):
        out_ls, _, _ = run_cmd(f'ls -lh "{path}"')
        out_stat, _, _ = run_cmd(f'stat "{path}"')
        out_h, _, _ = run_cmd(f'readelf -h "{path}"')
        link_status = "Unknown"
        if "statically linked" in out_file:
            link_status = "Statically Linked"
        elif "dynamically linked" in out_file:
            link_status = "Dynamically Linked"
        
        export_data['file_permissions'] = out_ls.strip()
        export_data['file_stats'] = out_stat.strip()
        export_data['file_info'] = out_file.strip()
        export_data['linking'] = link_status
        export_data['ldd_output'] = out_ldd.strip()
        export_data['elf_header'] = out_h.strip()

    if cfg.get('sections'):
        out_sec, _, _ = run_cmd(f'readelf -S "{path}"')
        export_data['sections'] = out_sec.strip()

    # Get function names for lookup
    nm_data = handle_nm(path)
    name_map = {}
    for f in nm_data.get('functions', []):
        clean_addr = f['addr'].lstrip('0x').lstrip('0') or '0'
        name_map[clean_addr] = f['name']
        
    if cfg.get('found_strings'):
        disasm_res = handle_disasm(path, opts)
        disasm_out = disasm_res.get('output', '')
        resolved_data = handle_resolve_strings(path, disasm_out)
        export_data['found_strings'] = resolved_data.get('strings', [])

    requested_funcs_asm = cfg.get('functions_asm', [])
    if requested_funcs_asm:
        extracted = {}
        for addr in requested_funcs_asm:
            name = name_map.get(addr, "unknown_function")
            key = f"0x{addr} ({name})"
            res = handle_function_code(path, f"0x{addr}", opts)
            extracted[key] = res.get('output', f"// Failed to disassemble {addr}")
        export_data['disassembly'] = extracted

    requested_funcs_c = cfg.get('functions_c', [])
    if requested_funcs_c:
        # Pull directly from our blazing fast background cache instead of re-running Ghidra
        file_hash = get_file_hash(path)
        decomp_cache = load_decomp_cache(file_hash)
        
        c_results = {}
        
        for addr in requested_funcs_c:
            name = name_map.get(addr, "unknown_function")
            key = f"0x{addr} ({name})"
            if addr in decomp_cache:
                c_results[key] = decomp_cache[addr]
            else:
                c_results[key] = f"// [HT-RE] Code not found in cache for {addr}.\n// Please decompile this function in the web UI first, then re-export."
        
        # Dynamically set the JSON key based on the detected language
        lang_key = "decompiled_cpp" if is_cpp else "decompiled_c"
        export_data[lang_key] = c_results

    # Build the single concatenated Combined C/C++ source code if requested
    if cfg.get('combined_c'):
        file_hash = get_file_hash(path)
        decomp_cache = load_decomp_cache(file_hash)
        
        combined_text = f"// =========================================\n// COMBINED DECOMPILATION: {os.path.basename(path)}\n// =========================================\n\n"
        
        funcs = []
        has_main = False
        code_map = {}
        
        for addr, code in decomp_cache.items():
            if addr in ('BATCH_COMPLETE', 'COMBINED'):
                continue
            if code == "true" or 'WARNING: Control flow encountered bad instruction data' in code:
                continue
            
            name = name_map.get(addr, "unknown_function")
            if name == 'main': 
                has_main = True
            
            # Deduplicate by Code Content! (Fixes PIE absolute vs relative offset duplication)
            if code in code_map:
                # If we already have this code block, only overwrite it if the new one has a real symbol name
                if name != "unknown_function":
                    code_map[code] = {'addr': addr, 'name': name, 'code': code}
            else:
                code_map[code] = {'addr': addr, 'name': name, 'code': code}
                
        # Filter unique names, but allow multiple 'unknown_function's
        unique_names = set()
        for f in code_map.values():
            if f['name'] in unique_names and f['name'] != 'unknown_function':
                continue
            unique_names.add(f['name'])
            funcs.append(f)
            
        def sort_key(f):
            is_entry = f['name'] == 'main' or (not has_main and f['name'] == '_start')
            try:
                numeric_addr = int(f['addr'], 16)
            except Exception:
                numeric_addr = 0
            return (1 if is_entry else 0, numeric_addr)
            
        funcs.sort(key=sort_key)
        
        if not funcs:
            combined_text += "// No valid functions found. Please click '⚡ Decompile All' in the UI first."
        else:
            for f in funcs:
                combined_text += f"/* --- {f['name']} (0x{f['addr']}) --- */\n"
                combined_text += f"{f['code']}\n\n"
                
        export_data['combined_source'] = combined_text

    if cfg.get('hexdump'):
        hex_start = cfg.get('hex_from', '').strip()
        hex_end = cfg.get('hex_to', '').strip()
        xxd_cmd = f'xxd "{path}"'
        if hex_start or hex_end:
            try:
                s_val = int(hex_start, 16) if hex_start else 0
                e_val = int(hex_end, 16) if hex_end else 0
                if e_val and e_val > s_val:
                    length = e_val - s_val
                    xxd_cmd = f'xxd -s {s_val} -l {length} "{path}"'
                elif s_val:
                    xxd_cmd = f'xxd -s {s_val} "{path}"'
            except Exception:
                pass
            
        hex_out, _, _ = run_cmd(xxd_cmd)
        export_data['hexdump'] = hex_out.splitlines()

    if cfg.get('all_strings'):
        raw_strings, _, _ = run_cmd(f'strings "{path}"')
        export_data['all_strings'] = raw_strings.splitlines()
        
    if cfg.get('custom_binpatch'):
        bp_args = cfg.get('binpatch_args', '')
        bp_out, bp_err, _ = run_cmd(f'binpatch "{path}" {bp_args}')
        export_data['custom_binpatch_output'] = (bp_out + "\n" + bp_err).strip()

    return export_data
