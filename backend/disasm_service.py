import os
import re
import struct
from backend.utils import run_cmd, get_objdump_cmd


def parse_elf_details(filepath):
    try:
        file_size = os.path.getsize(filepath)
        with open(filepath, 'rb') as f:
            if f.read(4) != b'\x7fELF':
                return None
            ei_class = f.read(1)[0]
            ei_data = f.read(1)[0]
            endian = '<' if ei_data == 1 else '>'

            f.seek(18)
            e_machine = struct.unpack(endian + 'H', f.read(2))[0]

            f.seek(24)
            if ei_class == 1:
                e_entry = struct.unpack(endian + 'I', f.read(4))[0]
                e_phoff = struct.unpack(endian + 'I', f.read(4))[0]
                f.seek(42)
                e_phentsize = struct.unpack(endian + 'H', f.read(2))[0]
                e_phnum = struct.unpack(endian + 'H', f.read(2))[0]
            elif ei_class == 2:
                e_entry = struct.unpack(endian + 'Q', f.read(8))[0]
                e_phoff = struct.unpack(endian + 'Q', f.read(8))[0]
                f.seek(54)
                e_phentsize = struct.unpack(endian + 'H', f.read(2))[0]
                e_phnum = struct.unpack(endian + 'H', f.read(2))[0]
            else:
                return None

            segments = []
            if e_phoff > 0 and e_phnum > 0 and e_phentsize > 0:
                for i in range(e_phnum):
                    pos = e_phoff + i * e_phentsize
                    if pos + e_phentsize > file_size:
                        break
                    f.seek(pos)
                    if ei_class == 1:
                        p_type = struct.unpack(endian + 'I', f.read(4))[0]
                        p_offset = struct.unpack(endian + 'I', f.read(4))[0]
                        p_vaddr = struct.unpack(endian + 'I', f.read(4))[0]
                        f.read(4)
                        p_filesz = struct.unpack(endian + 'I', f.read(4))[0]
                        f.read(4)
                        p_flags = struct.unpack(endian + 'I', f.read(4))[0]
                    else:
                        p_type = struct.unpack(endian + 'I', f.read(4))[0]
                        p_flags = struct.unpack(endian + 'I', f.read(4))[0]
                        p_offset = struct.unpack(endian + 'Q', f.read(8))[0]
                        p_vaddr = struct.unpack(endian + 'Q', f.read(8))[0]
                        f.read(8)
                        p_filesz = struct.unpack(endian + 'Q', f.read(8))[0]

                    if p_type == 1:
                        segments.append((p_offset, p_filesz, p_vaddr, p_flags))

            return {
                'ei_class': ei_class,
                'e_machine': e_machine,
                'e_entry': e_entry,
                'e_phoff': e_phoff,
                'e_phentsize': e_phentsize,
                'e_phnum': e_phnum,
                'segments': segments,
                'file_size': file_size
            }
    except Exception:
        return None


def parse_elf_headers(filepath):
    details = parse_elf_details(filepath)
    if not details or not details['segments']:
        return None
    return [(off, fsz, va) for off, fsz, va, _ in details['segments']]


def get_elf_header_size(filepath):
    details = parse_elf_details(filepath)
    if not details:
        return 0
    ei_class = details['ei_class']
    base_ehdr = 64 if ei_class == 2 else 52
    e_phoff = details['e_phoff']
    e_phentsize = details['e_phentsize']
    e_phnum = details['e_phnum']
    file_size = details['file_size']

    if e_phoff > 0 and e_phnum > 0 and e_phentsize > 0:
        header_size = e_phoff + (e_phnum * e_phentsize)
        if header_size >= file_size or e_phoff >= 0x10000:
            header_size = base_ehdr
    else:
        header_size = base_ehdr

    e_entry = details['e_entry']
    if e_entry > 0 and details['segments']:
        for p_offset, p_filesz, p_vaddr, _ in details['segments']:
            if p_vaddr <= e_entry < p_vaddr + p_filesz:
                entry_offset = p_offset + (e_entry - p_vaddr)
                if 0 < entry_offset < header_size:
                    header_size = entry_offset
                break

    return header_size


def file_offset_to_vaddr(filepath, offset):
    segments = parse_elf_headers(filepath)
    if segments:
        for p_offset, p_filesz, p_vaddr in segments:
            if p_offset <= offset < p_offset + p_filesz:
                return p_vaddr + (offset - p_offset)
    load_addr = get_elf_load_addr(filepath)
    return load_addr + offset


def resolve_strings(disasm_text, binary_path):
    s_out, _, _ = run_cmd(f'strings -a -t x "{binary_path}"')
    str_map = {
        int(p.strip().split(maxsplit=1)[0], 16): p.strip().split(maxsplit=1)[1]
        for p in s_out.splitlines()
        if len(p.strip().split(maxsplit=1)) == 2
    }
    new_lines = []
    # Matches both `# 402004 <_IO_stdin_used+0x4>` and sstripped `# 0x2011`
    rip_rel = re.compile(r'#\s*(?:0x)?([0-9a-fA-F]+)(?:\s*<|\s*$)')
    for line in disasm_text.splitlines():
        m = rip_rel.search(line)
        if m:
            try:
                addr = int(m.group(1), 16)
                resolved = str_map.get(addr) or str_map.get(addr - 0x400000)
                if resolved:
                    line += f'  ; "{resolved}"'
            except Exception:
                pass
        new_lines.append(line)
    return '\n'.join(new_lines)


def get_elf_load_addr(path):
    details = parse_elf_details(path)
    if details and details['segments']:
        e_entry = details['e_entry']
        segments = details['segments']

        if e_entry > 0:
            for p_offset, p_filesz, p_vaddr, _ in segments:
                if p_vaddr <= e_entry < p_vaddr + p_filesz:
                    delta = p_vaddr - p_offset
                    return delta if delta >= 0 else 0

        for p_offset, p_filesz, p_vaddr, p_flags in segments:
            if p_flags & 1:
                delta = p_vaddr - p_offset
                return delta if delta >= 0 else 0

        p_offset, _, p_vaddr, _ = segments[0]
        delta = p_vaddr - p_offset
        return delta if delta >= 0 else 0

    out, _, _ = run_cmd(f'readelf -l "{path}"')
    lines = out.splitlines()
    for i, line in enumerate(lines):
        if 'LOAD' in line:
            parts = line.split()
            hex_tokens = [p for p in parts if p.startswith('0x')]
            if len(hex_tokens) >= 2:
                try:
                    offset = int(hex_tokens[0], 16)
                    vaddr = int(hex_tokens[1], 16)
                    delta = vaddr - offset
                    return delta if delta >= 0 else 0
                except Exception:
                    pass
            if i + 1 < len(lines):
                next_tokens = [p for p in lines[i + 1].split() if p.startswith('0x')]
                if len(next_tokens) >= 2:
                    try:
                        offset = int(hex_tokens[0], 16) if hex_tokens else 0
                        vaddr = int(next_tokens[0], 16)
                        delta = vaddr - offset
                        return delta if delta >= 0 else 0
                    except Exception:
                        pass

    out_h, _, _ = run_cmd(f'readelf -h "{path}"')
    m = re.search(r'Entry point address:\s+(0x[0-9a-fA-F]+)', out_h)
    if m:
        entry = int(m.group(1), 16)
        if entry >= 0x10000:
            return entry - (entry % 0x10000)
    return 0


def get_elf_entry(path):
    out_h, _, _ = run_cmd(f'readelf -h "{path}"')
    m = re.search(r'Entry point address:\s+(0x[0-9a-fA-F]+)', out_h)
    if m:
        return m.group(1)
    return ""


def handle_nm(path):
    out, _, _ = run_cmd(f'nm -n -S --defined-only "{path}"')
    funcs = []
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 3:
            try:
                func_type_index = next((i for i, p in enumerate(parts) if len(p) == 1 and p.upper() == 'T'), -1)
                if func_type_index > 0 and func_type_index + 1 < len(parts):
                    addr, name = '0x' + parts[0], parts[func_type_index + 1]
                    funcs.append({'addr': addr, 'name': name})
            except Exception:
                pass

    if not funcs:
        entry = get_elf_entry(path)
        if entry and entry != '0x0':
            funcs.append({'addr': entry, 'name': '_start'})

    return {'functions': funcs}


def handle_resolve_strings(binary_path, disasm_text):
    s_out, _, _ = run_cmd(f'strings -a -t x "{binary_path}"')
    str_map = {
        int(p.strip().split(maxsplit=1)[0], 16): p.strip().split(maxsplit=1)[1]
        for p in s_out.splitlines()
        if len(p.strip().split(maxsplit=1)) == 2
    }
    rip_rel = re.compile(r'^\s*([0-9a-fA-F]+):.*#\s*(?:0x)?([0-9a-fA-F]+)')
    results = []
    for line in disasm_text.splitlines():
        m = rip_rel.search(line)
        if m:
            instr, target = m.group(1), int(m.group(2), 16)
            resolved = str_map.get(target) or str_map.get(target - 0x400000)
            if resolved:
                results.append({'string': resolved, 'addr': instr})
    return {'strings': results}


def _normalize_disasm_options(opt):
    all_sections = opt.get('all_sections') if 'all_sections' in opt else (opt.get('sections', 'all') == 'all')
    show_raw = opt.get('show_raw') if 'show_raw' in opt else bool(opt.get('raw'))
    raw_binary = opt.get('raw_binary') if 'raw_binary' in opt else bool(opt.get('raw_bin'))
    return bool(all_sections), bool(show_raw), bool(raw_binary)


def _parse_hex_addr(s):
    s = re.sub(r'^0x', '', (s or '').strip(), flags=re.IGNORECASE)
    if not s:
        return None
    try:
        return int(s, 16)
    except ValueError:
        return None


def _resolve_arch_settings(path, opt, raw_binary):
    arch_val = opt.get('arch', 'x86-64')
    arch_map = {
        'x86': 'i386',
        'i386': 'i386',
        'x86-32': 'i386',
        'x86-64': 'i386:x86-64',
        'arm': 'arm',
        'aarch64': 'aarch64',
    }
    m_arch = arch_map.get(arch_val, 'i386:x86-64')
    cmd_arch = 'x86-64' if arch_val in ('x86', 'i386', 'x86-32') else arch_val

    if not raw_binary:
        details = parse_elf_details(path)
        if details:
            e_machine = details.get('e_machine')
            if e_machine == 3:  # EM_386
                m_arch = 'i386'
                cmd_arch = 'x86-64'
            elif e_machine == 62:  # EM_X86_64
                m_arch = 'i386:x86-64'
                cmd_arch = 'x86-64'
            elif e_machine == 40:  # EM_ARM
                m_arch = 'arm'
                cmd_arch = 'arm'
            elif e_machine == 183:  # EM_AARCH64
                m_arch = 'aarch64'
                cmd_arch = 'aarch64'

    syntax = opt.get('syntax', 'intel')
    syntax_flag = f"-M {syntax}" if m_arch.startswith('i386') else ""
    objdump_bin = get_objdump_cmd(cmd_arch)
    return m_arch, syntax_flag, objdump_bin


def handle_disasm(path, opt):
    all_sections, show_raw, raw_binary = _normalize_disasm_options(opt)
    m_arch, syntax_flag, objdump_bin = _resolve_arch_settings(path, opt, raw_binary)
    raw_flag = '--show-raw-insn' if show_raw else '--no-show-raw-insn'

    start_addr_str = str(opt.get('start_addr', '') or '').strip()
    stop_addr_str = str(opt.get('stop_addr', '') or '').strip()
    is_va = opt.get('is_va', True)
    auto_detect = opt.get('auto_detect', True)

    user_start_val = _parse_hex_addr(start_addr_str)
    user_stop_val = _parse_hex_addr(stop_addr_str)

    def build_range_flags(apply_auto_detect):
        flags = ""
        s_val = user_start_val
        s_is_va = is_va

        if s_val is None and apply_auto_detect:
            header_size = get_elf_header_size(path)
            if header_size > 0:
                s_val = header_size
                s_is_va = False

        if s_val is not None:
            if not s_is_va:
                s_val = file_offset_to_vaddr(path, s_val)
            flags += f" --start-address={hex(s_val)}"

        if user_stop_val is not None:
            e_val = user_stop_val
            if not is_va:
                e_val = file_offset_to_vaddr(path, e_val)
            flags += f" --stop-address={hex(e_val)}"

        return flags

    if raw_binary:
        load_addr = get_elf_load_addr(path)
        adjust_flag = f"--adjust-vma={hex(load_addr)}" if load_addr else ""
        bin_range_flags = build_range_flags(apply_auto_detect=auto_detect)
        cmd = f'{objdump_bin} -D -b binary -m {m_arch} {adjust_flag} {syntax_flag} {raw_flag} {bin_range_flags} -w "{path}"'
        out, _, _ = run_cmd(cmd)
        return {'output': resolve_strings(out, path)}

    elf_range_flags = build_range_flags(apply_auto_detect=False)
    cmd = f'{objdump_bin} {"-D" if all_sections else "-d"} {syntax_flag} {raw_flag} {elf_range_flags} -w "{path}"'
    out, err, _ = run_cmd(cmd)

    has_disasm_lines = any(':\t' in l or re.match(r'^\s*[0-9a-fA-F]+:', l) for l in out.splitlines())
    if not has_disasm_lines:
        load_addr = get_elf_load_addr(path)
        adjust_flag = f"--adjust-vma={hex(load_addr)}" if load_addr else ""
        bin_range_flags = build_range_flags(apply_auto_detect=auto_detect)
        fallback_cmd = f'{objdump_bin} -D -b binary -m {m_arch} {adjust_flag} {syntax_flag} {raw_flag} {bin_range_flags} -w "{path}"'
        out, _, _ = run_cmd(fallback_cmd)

    return {'output': resolve_strings(out, path)}


def handle_function_code(path, start_addr, opt):
    all_sections, show_raw, raw_binary = _normalize_disasm_options(opt)
    m_arch, syntax_flag, objdump_bin = _resolve_arch_settings(path, opt, raw_binary)
    raw_flag = '--show-raw-insn' if show_raw else '--no-show-raw-insn'

    raw_str = str(start_addr or '').strip()
    clean = re.sub(r'^0x0*', '', raw_str, flags=re.IGNORECASE) or '0'
    start_addr_arg = raw_str if raw_str.lower().startswith('0x') else f'0x{clean}'

    code, in_func, out = [], False, ""
    if not raw_binary:
        cmd = f'{objdump_bin} {"-D" if all_sections else "-d"} {syntax_flag} {raw_flag} --start-address={start_addr_arg} -w "{path}"'
        out, _, _ = run_cmd(cmd)

        header_re = re.compile(rf'^0*{re.escape(clean)}\s+<[^>]+>:')
        for line in out.splitlines():
            if header_re.match(line):
                in_func = True
            if in_func:
                if len(code) > 1 and ">:" in line and not header_re.match(line):
                    break
                code.append(line)

    if not code:
        load_addr = get_elf_load_addr(path)
        adjust_flag = f"--adjust-vma={hex(load_addr)}" if load_addr else ""
        fallback_cmd = f'{objdump_bin} -D -b binary -m {m_arch} {adjust_flag} {syntax_flag} {raw_flag} --start-address={start_addr_arg} -w "{path}"'
        f_out, _, _ = run_cmd(fallback_cmd)
        lines = f_out.splitlines()
        addr_line_re = re.compile(rf'^\s*0*{re.escape(clean)}:')
        for l in lines:
            if addr_line_re.match(l) or in_func:
                in_func = True
                code.append(l)
                if len(code) > 250:
                    break
        if not code and lines:
            code = lines[:250]

    return {'output': resolve_strings('\n'.join(code) if code else out, path)}
