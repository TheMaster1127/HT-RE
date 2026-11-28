async function loadFoundStrings(forceReload = false) {
    if (typeof saveCurrentTabScroll === 'function') {
        saveCurrentTabScroll();
    }
    updateTabs('foundStrings');
    const container = document.getElementById('output');
    if (!binaryPath || !container) return;

    const cacheKey = binaryPath + '|||foundStrings';
    const savedScroll = tabScrollPositions[cacheKey] || (openProjects[binaryPath] && openProjects[binaryPath].scrolls && openProjects[binaryPath].scrolls['foundStrings']) || 0;

    if (!forceReload && tabDataCache[cacheKey]) {
        mainScroller = null;
        container.innerHTML = tabDataCache[cacheKey].html;
        container.scrollTop = savedScroll;
        return;
    }

    container.innerHTML = '<div style="padding:10px;">Analyzing...</div>';

    const optArch = document.getElementById('opt-arch') ? document.getElementById('opt-arch').value : 'x86-64';
    const resDisasm = await fetch(`${API}/objdump-d`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({binary_path: binaryPath, options: {arch: optArch, all_sections: true}})
    });
    const dataDisasm = await resDisasm.json();
    const resStrings = await fetch(`${API}/resolve_strings`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({binary_path: binaryPath, disassembly: dataDisasm.output || ''})
    });
    const dataStrings = await resStrings.json();

    const html = (dataStrings.strings || []).map(s => {
        const safeStr = escapeHTML(s.string);
        return `
        <div class="found-string-row">
            <div class="string-text" title="${safeStr}" onclick="updateTabs('disasm'); loadDisasm().then(()=>jumpTo('${s.addr}', false))">"${safeStr}"</div>
            <div class="string-addr" onclick="updateTabs('disasm'); loadDisasm().then(()=>jumpTo('${s.addr}', false))">${s.addr}</div>
            <button class="copy-btn" onclick="navigator.clipboard.writeText('${s.string.replace(/'/g, "\\'")}')">Copy</button>
        </div>`;
    }).join('');

    mainScroller = null;
    const finalHtml = `<div id="fsList" style="padding: 10px;">${html || '<div style="color:#888;">No referenced strings found.</div>'}</div>`;
    tabDataCache[cacheKey] = { html: finalHtml };
    container.innerHTML = finalHtml;
    container.scrollTop = savedScroll;
}

function filterFoundStrings(term) {
    const isCaseSensitive = document.getElementById('searchCaseSensitive').checked;
    const searchTxt = isCaseSensitive ? term : term.toLowerCase();

    document.querySelectorAll('.found-string-row').forEach(row => {
        const textNode = row.querySelector('.string-text').innerText;
        const text = isCaseSensitive ? textNode : textNode.toLowerCase();
        row.style.display = text.includes(searchTxt) ? 'grid' : 'none';
    });
}
