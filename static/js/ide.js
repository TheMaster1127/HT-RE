// Code IDE Core: Nested File Tree, Folder Targeting, Drag & Drop, 7 Layout Modes, Resizers, Autocomplete, Import/Export

let ideTree = [];
let ideActiveTabs = [];
let ideCurrentActiveId = null;
let ideSelectedFolderId = null;
let ideSplitMode = 'tabs';
let idePaneStates = {};
let ideZIndexCounter = 10;
let ideRowPaneWidth = 500;
let ideColPaneHeight = 360;
let ideSidebarWidth = 260;
let ideCompiledHeight = 165;
let ideOutputHeight = 155;
let ideOutputFontSize = parseInt(localStorage.getItem('htre_ide_output_font') || '13', 10);
if (isNaN(ideOutputFontSize)) ideOutputFontSize = 13;

window.ideActiveEditors = {};

let ideInitialized = false;
let ideInitPromise = null;
let ideCompleterRegistered = false;
let ideControlsBound = false;
let ideTypingTimer = null;
let ideDraggedSidebarId = null;
let ideDraggedPaneId = null;
let ideActiveFloatingDrag = null;

const ideGenId = () => 'id_' + Math.random().toString(36).substr(2, 9);

function applyIdeOutputFontSize() {
    document.documentElement.style.setProperty('--ide-output-font-size', `${ideOutputFontSize}px`);
}

function changeIdeOutputFontSize(delta) {
    ideOutputFontSize = Math.max(9, Math.min(32, ideOutputFontSize + delta));
    localStorage.setItem('htre_ide_output_font', ideOutputFontSize.toString());
    applyIdeOutputFontSize();
}

function ideGetDefaultTree() {
    const firstId = ideGenId();
    return {
        tree: [
            {
                id: firstId,
                type: 'file',
                name: 'main.c',
                lang: 'c',
                compiler: 'gcc',
                content: typeof cDefault !== 'undefined' ? cDefault : ''
            }
        ],
        firstId: firstId
    };
}

async function initIdeEditor() {
    applyIdeOutputFontSize();

    if (ideInitialized) {
        if (typeof populateCompilersDropdown === 'function') populateCompilersDropdown();
        if (typeof renderCompiledBinaries === 'function') renderCompiledBinaries();
        ideSyncToolbarToActiveFile();
        ideUpdateTargetFolderUI();
        requestAnimationFrame(() => {
            for (const key in window.ideActiveEditors) {
                window.ideActiveEditors[key].renderer.updateFull(true);
                window.ideActiveEditors[key].resize(true);
            }
        });
        return;
    }

    if (ideInitPromise) return ideInitPromise;

    ideInitPromise = (async () => {
        await ideLoadAllSettings();
        ideSetupCustomCompleter();

        let savedTree = await ideDbGet(IDE_STORE_DATA, 'tree');
        let savedState = (await ideDbGet(IDE_STORE_DATA, 'ui_state')) || {};

        if (!savedTree || !Array.isArray(savedTree) || savedTree.length === 0) {
            const legacyRaw = localStorage.getItem('htre_ide_files');
            if (legacyRaw) {
                try {
                    const legacyFiles = JSON.parse(legacyRaw);
                    if (Array.isArray(legacyFiles) && legacyFiles.length > 0) {
                        savedTree = legacyFiles.map(lf => ({
                            id: ideGenId(),
                            type: 'file',
                            name: lf.name || 'main.c',
                            lang: lf.lang || ideGuessLangFromName(lf.name || 'main.c', 'c'),
                            compiler: lf.compiler || 'gcc',
                            content: lf.content || ''
                        }));
                        const legIdx = parseInt(localStorage.getItem('htre_active_ide_file') || '0', 10);
                        const activeNode = savedTree[legIdx] || savedTree[0];
                        savedState = {
                            activeTabs: savedTree.map(n => n.id),
                            currentActiveId: activeNode ? activeNode.id : null,
                            splitMode: 'tabs',
                            paneStates: {}
                        };
                    }
                } catch (e) {}
            }
        }

        if (!savedTree || !Array.isArray(savedTree) || savedTree.length === 0) {
            const def = ideGetDefaultTree();
            ideTree = def.tree;
            ideActiveTabs = [def.firstId];
            ideCurrentActiveId = def.firstId;
            await ideSaveTree();
            await ideSaveUIState();
        } else {
            ideTree = savedTree;
            ideActiveTabs = Array.isArray(savedState.activeTabs) ? savedState.activeTabs.filter(id => !!ideFindNode(id)) : [];
            ideCurrentActiveId = (savedState.currentActiveId && ideFindNode(savedState.currentActiveId))
                ? savedState.currentActiveId
                : (ideActiveTabs[0] || null);
            ideSplitMode = savedState.splitMode || 'tabs';
            idePaneStates = savedState.paneStates || {};
            ideRowPaneWidth = savedState.rowPaneWidth || 500;
            ideColPaneHeight = savedState.colPaneHeight || 360;
            ideSidebarWidth = savedState.sidebarWidth || 260;
            ideCompiledHeight = savedState.compiledHeight || 165;
            ideOutputHeight = savedState.outputHeight || 155;
        }

        const sidebarEl = document.getElementById('ide-sidebar');
        const compiledEl = document.getElementById('ide-compiled-section');
        const outputEl = document.getElementById('ide-output-section');
        const splitSel = document.getElementById('ide-split-mode-select');

        if (sidebarEl && ideSidebarWidth) sidebarEl.style.width = ideSidebarWidth + 'px';
        if (compiledEl && ideCompiledHeight) compiledEl.style.height = ideCompiledHeight + 'px';
        if (outputEl && ideOutputHeight) outputEl.style.height = ideOutputHeight + 'px';
        if (splitSel) splitSel.value = ideSplitMode;

        ideBindControlsOnce();
        ideUpdateLayoutControls();

        if (typeof populateCompilersDropdown === 'function') populateCompilersDropdown();
        ideRenderTree();
        ideRenderEditors();
        ideSyncToolbarToActiveFile();
        ideUpdateTargetFolderUI();
        if (typeof renderCompiledBinaries === 'function') renderCompiledBinaries();

        ideInitialized = true;
    })();

    return ideInitPromise;
}

function ideSetupCustomCompleter() {
    if (ideCompleterRegistered) return;
    try {
        const langTools = ace.require("ace/ext/language_tools");
        if (!langTools) return;

        const customCompleter = {
            getCompletions: function(editor, session, pos, prefix, callback) {
                if (!ideCurrentSettings.enableAutocomplete) return callback(null, []);

                const completers = editor.completers || [];
                if (!ideCurrentSettings.autocompleteLocal) {
                    editor.completers = [customCompleter];
                } else if (!completers.includes(langTools.textCompleter)) {
                    editor.completers = [customCompleter, langTools.textCompleter];
                }

                if (!ideCurrentSettings.autocompleteKeywords) return callback(null, []);

                const modeId = (session.getMode() && session.getMode().$id) ? session.getMode().$id.split('/').pop() : 'text';
                const langKey = modeId === 'c_cpp' ? 'c_cpp' : (modeId === 'golang' ? 'golang' : modeId);
                let words = [];
                if (typeof draftCompletions !== 'undefined' && draftCompletions && draftCompletions[langKey]) {
                    words = draftCompletions[langKey];
                }
                callback(null, words.map(word => ({ caption: word, value: word, meta: "keyword" })));
            }
        };
        langTools.addCompleter(customCompleter);
        ideCompleterRegistered = true;
    } catch (e) {
        console.warn("Ace language_tools unavailable:", e);
    }
}

async function ideSaveTree() {
    await ideDbSet(IDE_STORE_DATA, 'tree', ideTree);
}

async function ideSaveUIState() {
    await ideDbSet(IDE_STORE_DATA, 'ui_state', {
        activeTabs: ideActiveTabs,
        currentActiveId: ideCurrentActiveId,
        splitMode: ideSplitMode,
        paneStates: idePaneStates,
        rowPaneWidth: ideRowPaneWidth,
        colPaneHeight: ideColPaneHeight,
        sidebarWidth: ideSidebarWidth,
        compiledHeight: ideCompiledHeight,
        outputHeight: ideOutputHeight
    });
}

function ideFindNode(id, nodes = ideTree) {
    if (!id) return null;
    for (const node of nodes) {
        if (node.id === id) return node;
        if (node.type === 'folder') {
            const found = ideFindNode(id, node.children || []);
            if (found) return found;
        }
    }
    return null;
}

function ideFindParentArray(id, nodes = ideTree) {
    for (let i = 0; i < nodes.length; i++) {
        if (nodes[i].id === id) return nodes;
        if (nodes[i].type === 'folder') {
            const found = ideFindParentArray(id, nodes[i].children || []);
            if (found) return found;
        }
    }
    return null;
}

function ideFindParentFolder(id, nodes = ideTree, parentFolder = null) {
    for (const node of nodes) {
        if (node.id === id) return parentFolder;
        if (node.type === 'folder') {
            const found = ideFindParentFolder(id, node.children || [], node);
            if (found) return found;
        }
    }
    return null;
}

function ideGetFullPath(targetId, nodes = ideTree, currentPath = "") {
    for (const node of nodes) {
        const nodePath = currentPath + "/" + node.name;
        if (node.id === targetId) return nodePath;
        if (node.type === 'folder') {
            const found = ideGetFullPath(targetId, node.children || [], nodePath);
            if (found) return found;
        }
    }
    return null;
}

function ideCollectAllFiles(nodes = ideTree, prefix = "") {
    let out = [];
    for (const node of nodes) {
        const rel = prefix ? `${prefix}/${node.name}` : node.name;
        if (node.type === 'file') {
            const liveEditor = window.ideActiveEditors[node.id];
            const content = liveEditor ? liveEditor.getValue() : (node.content || '');
            out.push({ path: rel, content: content });
        } else if (node.type === 'folder') {
            out = out.concat(ideCollectAllFiles(node.children || [], rel));
        }
    }
    return out;
}

function ideIsDuplicateName(name, parentArray, excludeId = null) {
    return parentArray.some(n => n.name.toLowerCase() === name.toLowerCase() && n.id !== excludeId);
}

function ideIsDescendant(parentId, childId) {
    if (parentId === childId) return true;
    const parentNode = ideFindNode(parentId);
    if (!parentNode || parentNode.type !== 'folder') return false;
    let found = false;
    const check = (nodes) => {
        for (const n of nodes) {
            if (n.id === childId) { found = true; return; }
            if (n.type === 'folder') check(n.children || []);
        }
    };
    check(parentNode.children || []);
    return found;
}

function ideGuessLangFromName(filename, fallbackLang = null) {
    const ext = (filename && filename.includes('.')) ? filename.split('.').pop().toLowerCase() : '';
    if (ext === 'c' || ext === 'h') return 'c';
    if (ext === 'cpp' || ext === 'cc' || ext === 'cxx' || ext === 'hpp') return 'cpp';
    if (ext === 'asm' || ext === 's' || ext === 'inc') return 'asm';
    if (ext) return 'other';
    return fallbackLang || 'c';
}

function ideGetAceModePath(filename, langFallback = 'c') {
    const hasExt = filename && filename.includes('.');
    const ext = hasExt ? filename.split('.').pop().toLowerCase() : '';
    const explicitMap = {
        'c': 'ace/mode/c_cpp',
        'h': 'ace/mode/c_cpp',
        'cpp': 'ace/mode/c_cpp',
        'cc': 'ace/mode/c_cpp',
        'cxx': 'ace/mode/c_cpp',
        'hpp': 'ace/mode/c_cpp',
        'asm': 'ace/mode/assembly_x86',
        's': 'ace/mode/assembly_x86',
        'inc': 'ace/mode/assembly_x86',
        'js': 'ace/mode/javascript',
        'mjs': 'ace/mode/javascript',
        'ts': 'ace/mode/typescript',
        'py': 'ace/mode/python',
        'html': 'ace/mode/html',
        'css': 'ace/mode/css',
        'json': 'ace/mode/json',
        'md': 'ace/mode/markdown',
        'rs': 'ace/mode/rust',
        'go': 'ace/mode/golang',
        'sh': 'ace/mode/sh',
        'bash': 'ace/mode/sh',
        'txt': 'ace/mode/text'
    };

    if (ext && explicitMap[ext]) {
        return explicitMap[ext];
    }

    if (hasExt) {
        try {
            const modelist = ace.require("ace/ext/modelist");
            if (modelist) {
                const detected = modelist.getModeForPath(filename);
                if (detected && detected.mode && detected.mode !== 'ace/mode/text') {
                    return detected.mode;
                }
            }
        } catch (e) {}
    }

    if (langFallback === 'c' || langFallback === 'cpp') return 'ace/mode/c_cpp';
    if (langFallback === 'asm') return 'ace/mode/assembly_x86';
    return 'ace/mode/text';
}

function ideUpdateTargetFolderUI() {
    const bar = document.getElementById('ide-target-folder-bar');
    if (!bar) return;

    const folder = ideSelectedFolderId ? ideFindNode(ideSelectedFolderId) : null;
    if (folder && folder.type === 'folder') {
        const full = ideGetFullPath(folder.id) || `/${folder.name}`;
        bar.innerText = `Target: ${full} (click to reset to Root)`;
        bar.classList.add('in-folder');
    } else {
        ideSelectedFolderId = null;
        bar.innerText = 'Target: Root (/)';
        bar.classList.remove('in-folder');
    }
}

function ideSyncToolbarToActiveFile() {
    const node = ideFindNode(ideCurrentActiveId);
    const badge = document.getElementById('ide-active-file-badge');
    if (!node || node.type !== 'file') {
        if (badge) badge.innerText = '';
        return;
    }

    const detectedLang = node.lang || ideGuessLangFromName(node.name, 'c');
    const langEl = document.getElementById('ide-lang');
    if (langEl) langEl.value = detectedLang;

    if (typeof populateCompilersDropdown === 'function') populateCompilersDropdown();
    const compEl = document.getElementById('ide-compiler');
    if (compEl) {
        const defaultComp = detectedLang === 'cpp' ? 'g++' : (detectedLang === 'asm' ? 'nasm' : 'gcc');
        const targetComp = node.compiler || defaultComp;
        if (Array.from(compEl.options).some(o => o.value === targetComp)) {
            compEl.value = targetComp;
        }
    }
    if (typeof checkCustomDeleteButton === 'function') checkCustomDeleteButton();

    const flagsWrapper = document.getElementById('ide-flags-wrapper');
    const simpleFlags = document.getElementById('ide-simple-options');
    if (flagsWrapper && simpleFlags) {
        if (detectedLang === 'c' || detectedLang === 'cpp') {
            flagsWrapper.style.display = 'block';
            simpleFlags.style.display = 'none';
        } else if (detectedLang === 'other') {
            flagsWrapper.style.display = 'none';
            simpleFlags.style.display = 'block';
        } else {
            flagsWrapper.style.display = 'none';
            simpleFlags.style.display = 'none';
        }
    }

    if (badge) {
        badge.innerText = `Target file: ${ideGetFullPath(node.id) || node.name}`;
    }
}

function ideEnsurePaneState(id, index = 0) {
    if (!idePaneStates[id]) {
        idePaneStates[id] = {
            x: 30 + (index * 24),
            y: 30 + (index * 24),
            w: 420,
            h: 300,
            z: ++ideZIndexCounter,
            flexW: null,
            flexH: null
        };
    } else if (typeof idePaneStates[id].z === 'undefined') {
        idePaneStates[id].z = ++ideZIndexCounter;
    }
}

function ideRenderTree(nodes = ideTree, parentElement = document.getElementById('ide-file-list')) {
    if (!parentElement) return;
    parentElement.innerHTML = '';

    nodes.forEach(node => {
        const li = document.createElement('li');
        li.dataset.id = node.id;
        li.draggable = true;
        li.title = ideGetFullPath(node.id) || node.name;

        li.addEventListener('dragstart', (e) => {
            ideDraggedSidebarId = node.id;
            e.dataTransfer.effectAllowed = 'move';
            setTimeout(() => { li.style.opacity = '0.5'; }, 0);
        });
        li.addEventListener('dragend', () => {
            li.style.opacity = '1';
            ideDraggedSidebarId = null;
        });
        li.addEventListener('dragover', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!ideDraggedSidebarId || ideDraggedSidebarId === node.id) return;
            if (ideIsDescendant(ideDraggedSidebarId, node.id)) return;
            if (node.type === 'folder') li.classList.add('drag-over-folder');
            else li.classList.add('drag-over');
        });
        li.addEventListener('dragleave', () => {
            li.classList.remove('drag-over', 'drag-over-folder');
        });
        li.addEventListener('drop', (e) => {
            e.preventDefault();
            e.stopPropagation();
            li.classList.remove('drag-over', 'drag-over-folder');

            if (!ideDraggedSidebarId || ideDraggedSidebarId === node.id) return;
            if (ideIsDescendant(ideDraggedSidebarId, node.id)) return;

            const oldParentArr = ideFindParentArray(ideDraggedSidebarId);
            if (!oldParentArr) return;
            const draggedIndex = oldParentArr.findIndex(n => n.id === ideDraggedSidebarId);
            const draggedNode = oldParentArr[draggedIndex];

            const newParentArr = (node.type === 'folder') ? node.children : ideFindParentArray(node.id);
            if (!newParentArr) return;

            if (oldParentArr !== newParentArr && ideIsDuplicateName(draggedNode.name, newParentArr)) {
                alert(`An item named "${draggedNode.name}" already exists in this folder.`);
                return;
            }

            oldParentArr.splice(draggedIndex, 1);
            if (node.type === 'folder') {
                node.children.push(draggedNode);
                node.isOpen = true;
                ideSelectedFolderId = node.id;
            } else {
                const targetIndex = newParentArr.findIndex(n => n.id === node.id);
                newParentArr.splice(targetIndex + 1, 0, draggedNode);
            }

            ideDraggedSidebarId = null;
            ideSaveTree();
            ideRenderTree();
            ideRenderEditors();
            ideSyncToolbarToActiveFile();
            ideUpdateTargetFolderUI();
        });

        const icon = document.createElement('span');
        icon.textContent = node.type === 'folder' ? (node.isOpen ? '📂' : '📁') : '📄';

        const titleSpan = document.createElement('span');
        titleSpan.className = 'ide-file-item-name';
        titleSpan.textContent = node.name;

        li.appendChild(icon);
        li.appendChild(titleSpan);

        if (node.id === ideCurrentActiveId && node.type === 'file') {
            li.classList.add('active');
        }
        if (node.type === 'folder' && node.id === ideSelectedFolderId) {
            li.classList.add('selected-folder');
        }

        const actionsDiv = document.createElement('div');
        actionsDiv.className = 'ide-file-item-actions';

        if (node.type === 'folder') {
            const addBtn = document.createElement('button');
            addBtn.textContent = '➕';
            addBtn.title = 'Add inside folder';
            addBtn.onclick = (e) => { e.stopPropagation(); ideHandleAddChild(node); };
            actionsDiv.appendChild(addBtn);
        }

        const renameBtn = document.createElement('button');
        renameBtn.textContent = '✏️';
        renameBtn.title = 'Rename';
        renameBtn.onclick = (e) => { e.stopPropagation(); ideHandleRename(node.id); };

        const deleteBtn = document.createElement('button');
        deleteBtn.textContent = '🗑️';
        deleteBtn.title = 'Delete';
        deleteBtn.onclick = (e) => { e.stopPropagation(); ideHandleDelete(node.id); };

        actionsDiv.appendChild(renameBtn);
        actionsDiv.appendChild(deleteBtn);
        li.appendChild(actionsDiv);

        li.onclick = (e) => {
            e.stopPropagation();
            if (node.type === 'folder') {
                node.isOpen = !node.isOpen;
                if (node.isOpen) {
                    ideSelectedFolderId = node.id;
                } else if (ideSelectedFolderId === node.id) {
                    ideSelectedFolderId = null;
                }
                ideSaveTree();
                ideRenderTree();
                ideUpdateTargetFolderUI();
            } else {
                const parentFolder = ideFindParentFolder(node.id);
                ideSelectedFolderId = parentFolder ? parentFolder.id : null;
                ideOpenFile(node.id);
                ideUpdateTargetFolderUI();
            }
        };

        parentElement.appendChild(li);

        if (node.type === 'folder') {
            const childrenUl = document.createElement('ul');
            childrenUl.className = `ide-folder-children ${node.isOpen ? 'open' : ''}`;
            ideRenderTree(node.children || [], childrenUl);
            parentElement.appendChild(childrenUl);
        }
    });
}

function ideCreateFileNode(name) {
    const lang = ideGuessLangFromName(name, 'c');
    const compiler = lang === 'cpp' ? 'g++' : (lang === 'asm' ? 'nasm' : 'gcc');
    let content = '';
    if (lang === 'cpp' && typeof cppDefault !== 'undefined') content = cppDefault;
    else if (lang === 'asm' && typeof nasmDefault !== 'undefined') content = nasmDefault;
    else if (lang === 'c' && typeof cDefault !== 'undefined') content = cDefault;

    return {
        id: ideGenId(),
        type: 'file',
        name: name,
        lang: lang,
        compiler: compiler,
        content: content
    };
}

function ideGetTargetFolder() {
    if (!ideSelectedFolderId) return null;
    const f = ideFindNode(ideSelectedFolderId);
    return (f && f.type === 'folder') ? f : null;
}

function createNewIdeFile() {
    const targetFolder = ideGetTargetFolder();
    const locLabel = targetFolder ? (ideGetFullPath(targetFolder.id) || targetFolder.name) : 'root';
    const fName = prompt(`New file name in ${locLabel} (e.g. main.c, exploit.asm, helper.h):`, "newfile.c");
    if (!fName || !fName.trim()) return;
    const cleanName = fName.trim();

    const targetArr = targetFolder ? targetFolder.children : ideTree;
    if (ideIsDuplicateName(cleanName, targetArr)) {
        return alert(`A file named "${cleanName}" already exists in ${locLabel}.`);
    }

    if (typeof trackAction === 'function') trackAction("IDE_CREATE_FILE", { name: cleanName, folder: locLabel });
    const newNode = ideCreateFileNode(cleanName);
    targetArr.push(newNode);
    if (targetFolder) targetFolder.isOpen = true;

    ideSaveTree();
    ideOpenFile(newNode.id);
    ideUpdateTargetFolderUI();
}

function createNewIdeFolder() {
    const targetFolder = ideGetTargetFolder();
    const locLabel = targetFolder ? (ideGetFullPath(targetFolder.id) || targetFolder.name) : 'root';
    const name = prompt(`New folder name in ${locLabel}:`);
    if (!name || !name.trim()) return;
    const cleanName = name.trim();

    const targetArr = targetFolder ? targetFolder.children : ideTree;
    if (ideIsDuplicateName(cleanName, targetArr)) {
        return alert(`A folder named "${cleanName}" already exists in ${locLabel}.`);
    }

    if (typeof trackAction === 'function') trackAction("IDE_CREATE_FOLDER", { name: cleanName, folder: locLabel });
    const newFolder = { id: ideGenId(), type: 'folder', name: cleanName, isOpen: true, children: [] };
    targetArr.push(newFolder);
    if (targetFolder) targetFolder.isOpen = true;
    ideSelectedFolderId = newFolder.id;

    ideSaveTree();
    ideRenderTree();
    ideUpdateTargetFolderUI();
}

function ideHandleAddChild(folderNode) {
    const type = confirm('Click OK for a new File, Cancel for a new Folder.') ? 'file' : 'folder';
    const name = prompt(`Enter ${type} name inside ${folderNode.name}:`);
    if (!name || !name.trim()) return;
    const cleanName = name.trim();

    if (ideIsDuplicateName(cleanName, folderNode.children)) {
        alert(`A ${type} named "${cleanName}" already exists in this folder.`);
        return;
    }

    let newNode;
    if (type === 'folder') {
        newNode = { id: ideGenId(), type: 'folder', name: cleanName, isOpen: true, children: [] };
        ideSelectedFolderId = newNode.id;
    } else {
        newNode = ideCreateFileNode(cleanName);
        ideSelectedFolderId = folderNode.id;
    }

    folderNode.children.push(newNode);
    folderNode.isOpen = true;
    ideSaveTree();
    ideRenderTree();
    ideUpdateTargetFolderUI();
    if (type === 'file') {
        ideOpenFile(newNode.id);
    }
}

function ideHandleRename(id) {
    const node = ideFindNode(id);
    const parentArr = ideFindParentArray(id);
    if (!node || !parentArr) return;
    const newName = prompt('Enter new name:', node.name);
    if (!newName || !newName.trim()) return;
    const cleanName = newName.trim();

    if (ideIsDuplicateName(cleanName, parentArr, id)) {
        alert(`An item named "${cleanName}" already exists in this location.`);
        return;
    }
    node.name = cleanName;
    if (node.type === 'file') {
        node.lang = ideGuessLangFromName(cleanName, node.lang || 'c');
    }
    ideSaveTree();
    ideRenderTree();
    ideRenderEditors();
    ideSyncToolbarToActiveFile();
    ideUpdateTargetFolderUI();
    if (typeof trackAction === 'function') trackAction("IDE_RENAME_FILE", { new_name: cleanName });
}

function ideCloseTabRecursive(node) {
    if (node.type === 'file') {
        const idx = ideActiveTabs.indexOf(node.id);
        if (idx > -1) {
            ideActiveTabs.splice(idx, 1);
            delete idePaneStates[node.id];
            delete window.ideActiveEditors[node.id];
            if (ideCurrentActiveId === node.id) {
                ideCurrentActiveId = ideActiveTabs.length > 0 ? ideActiveTabs[ideActiveTabs.length - 1] : null;
            }
        }
    } else if (node.type === 'folder') {
        if (ideSelectedFolderId === node.id) ideSelectedFolderId = null;
        (node.children || []).forEach(ideCloseTabRecursive);
    }
}

function ideHandleDelete(id) {
    if (!confirm('Are you sure you want to delete this item?')) return;
    const parentArr = ideFindParentArray(id);
    if (!parentArr) return;
    const idx = parentArr.findIndex(n => n.id === id);
    if (idx > -1) {
        ideCloseTabRecursive(parentArr[idx]);
        parentArr.splice(idx, 1);
        ideSaveTree();
        ideSaveUIState();
        ideRenderTree();
        ideRenderEditors();
        ideSyncToolbarToActiveFile();
        ideUpdateTargetFolderUI();
    }
}

function ideOpenFile(id) {
    if (!ideActiveTabs.includes(id)) {
        ideActiveTabs.push(id);
        ideEnsurePaneState(id, ideActiveTabs.length);
    }
    ideCurrentActiveId = id;
    if (idePaneStates[id]) idePaneStates[id].z = ++ideZIndexCounter;

    ideSaveUIState();
    ideRenderTree();
    ideRenderEditors();
    ideSyncToolbarToActiveFile();

    const node = ideFindNode(id);
    if (node && typeof trackAction === 'function') trackAction("IDE_SWITCH_FILE", { file: node.name });
}

function ideCloseTab(id) {
    const idx = ideActiveTabs.indexOf(id);
    if (idx > -1) {
        if (window.ideActiveEditors[id]) {
            const node = ideFindNode(id);
            if (node) node.content = window.ideActiveEditors[id].getValue();
        }
        ideActiveTabs.splice(idx, 1);
        delete idePaneStates[id];
        delete window.ideActiveEditors[id];
        if (ideCurrentActiveId === id) {
            ideCurrentActiveId = ideActiveTabs.length > 0 ? ideActiveTabs[ideActiveTabs.length - 1] : null;
        }
        ideSaveTree();
        ideSaveUIState();
        ideRenderTree();
        ideRenderEditors();
        ideSyncToolbarToActiveFile();
    }
}

function ideHandleDragStart(e, id) {
    ideDraggedPaneId = id;
    e.dataTransfer.effectAllowed = 'move';
}

function ideHandleDragOver(e) {
    e.preventDefault();
    e.currentTarget.classList.add('drag-over');
}

function ideHandleDragLeave(e) {
    e.currentTarget.classList.remove('drag-over');
}

function ideHandleDrop(e, targetId) {
    e.preventDefault();
    e.currentTarget.classList.remove('drag-over');
    if (!ideDraggedPaneId || ideDraggedPaneId === targetId) return;

    const idx1 = ideActiveTabs.indexOf(ideDraggedPaneId);
    const idx2 = ideActiveTabs.indexOf(targetId);
    if (idx1 > -1 && idx2 > -1) {
        [ideActiveTabs[idx1], ideActiveTabs[idx2]] = [ideActiveTabs[idx2], ideActiveTabs[idx1]];
        ideSaveUIState();
        ideRenderEditors();
    }
    ideDraggedPaneId = null;
}

function ideUpdateLayoutControls() {
    const snapBtn = document.getElementById('ide-snap-grid-btn');
    const sizeBtn = document.getElementById('ide-set-size-btn');
    if (!snapBtn || !sizeBtn) return;

    snapBtn.style.display = ideSplitMode === 'floating' ? 'inline-block' : 'none';
    sizeBtn.style.display = (ideSplitMode === 'row' || ideSplitMode === 'column') ? 'inline-block' : 'none';

    if (ideSplitMode === 'row') sizeBtn.textContent = 'Set Width';
    else if (ideSplitMode === 'column') sizeBtn.textContent = 'Set Height';
}

function ideRenderEditors() {
    const tabsContainer = document.getElementById('ide-tabs-container');
    const wrapper = document.getElementById('ide-editor-wrapper');
    if (!tabsContainer || !wrapper) return;

    tabsContainer.innerHTML = '';

    for (const [id, editor] of Object.entries(window.ideActiveEditors)) {
        const node = ideFindNode(id);
        if (node) node.content = editor.getValue();
    }
    ideSaveTree();

    wrapper.innerHTML = '';
    wrapper.className = `ide-editor-wrapper layout-${ideSplitMode}`;
    wrapper.style.gridTemplateColumns = '';
    window.ideActiveEditors = {};

    ideActiveTabs = ideActiveTabs.filter(id => !!ideFindNode(id));

    if (ideActiveTabs.length === 0) {
        wrapper.innerHTML = '<div style="display:grid; place-items:center; width:100%; color:#555;">No file open. Click a file on the left or create a New File.</div>';
        return;
    }

    if (!ideCurrentActiveId || !ideFindNode(ideCurrentActiveId)) {
        ideCurrentActiveId = ideActiveTabs[0];
    }

    const idsToRender = ideSplitMode === 'tabs'
        ? (ideCurrentActiveId ? [ideCurrentActiveId] : [ideActiveTabs[0]])
        : ideActiveTabs;

    ideActiveTabs.forEach((id, i) => ideEnsurePaneState(id, i));

    ideActiveTabs.forEach(id => {
        const node = ideFindNode(id);
        if (!node) return;
        const tab = document.createElement('div');
        tab.className = `ide-tab ${id === ideCurrentActiveId ? 'active' : ''}`;
        tab.title = ideGetFullPath(id) || node.name;
        tab.innerHTML = `<span>${escapeHTML(node.name)}</span><span class="ide-tab-close-x">×</span>`;

        tab.draggable = true;
        tab.addEventListener('dragstart', (e) => ideHandleDragStart(e, id));
        tab.addEventListener('dragover', ideHandleDragOver);
        tab.addEventListener('dragleave', ideHandleDragLeave);
        tab.addEventListener('drop', (e) => ideHandleDrop(e, id));

        tab.onclick = () => {
            ideCurrentActiveId = id;
            const parentFolder = ideFindParentFolder(id);
            ideSelectedFolderId = parentFolder ? parentFolder.id : null;
            if (idePaneStates[id]) idePaneStates[id].z = ++ideZIndexCounter;
            ideSaveUIState();
            ideRenderEditors();
            ideRenderTree();
            ideSyncToolbarToActiveFile();
            ideUpdateTargetFolderUI();
        };
        tab.querySelector('.ide-tab-close-x').onclick = (e) => {
            e.stopPropagation();
            ideCloseTab(id);
        };
        tabsContainer.appendChild(tab);
    });

    if (ideSplitMode === 'floating') {
        const posMap = new Set();
        idsToRender.forEach(id => {
            const s = idePaneStates[id];
            let posKey = `${s.x},${s.y}`;
            while (posMap.has(posKey)) {
                s.x += 20;
                s.y += 20;
                posKey = `${s.x},${s.y}`;
            }
            posMap.add(posKey);
        });
    }

    idsToRender.forEach((id, index) => {
        const node = ideFindNode(id);
        if (!node) return;

        const pane = document.createElement('div');
        pane.className = 'ide-editor-pane';

        if (ideSplitMode === 'row') pane.classList.add('row-pane');
        else if (ideSplitMode === 'column') pane.classList.add('column-pane');
        else if (ideSplitMode === 'floating') pane.classList.add('floating-pane');
        else pane.classList.add('flex-pane');

        if (ideSplitMode === 'horizontal' && idePaneStates[id].flexH) {
            pane.style.flex = `0 0 ${idePaneStates[id].flexH}px`;
        }
        if (ideSplitMode === 'vertical' && idePaneStates[id].flexW) {
            pane.style.flex = `0 0 ${idePaneStates[id].flexW}px`;
        }
        if (ideSplitMode === 'row') pane.style.flex = `0 0 ${ideRowPaneWidth}px`;
        if (ideSplitMode === 'column') pane.style.flex = `0 0 ${ideColPaneHeight}px`;

        let headerHtml = '';
        if (ideSplitMode !== 'tabs') {
            headerHtml = `
                <div class="ide-editor-header" ${ideSplitMode !== 'floating' ? 'draggable="true"' : ''} data-id="${id}" title="${escapeHTML(ideGetFullPath(id) || node.name)}">
                    <span style="pointer-events:none;">${escapeHTML(node.name)}</span>
                    <span class="ide-editor-header-close" data-close-id="${id}">×</span>
                </div>`;
        }

        pane.innerHTML = `${headerHtml}<div class="ide-ace-container" id="ide-ace-${id}"></div>`;
        wrapper.appendChild(pane);

        const header = pane.querySelector('.ide-editor-header');
        if (header) {
            const closeX = header.querySelector('.ide-editor-header-close');
            if (closeX) {
                closeX.onclick = (e) => {
                    e.stopPropagation();
                    ideCloseTab(id);
                };
            }
        }

        if (ideSplitMode === 'floating') {
            pane.style.left = idePaneStates[id].x + 'px';
            pane.style.top = idePaneStates[id].y + 'px';
            pane.style.width = idePaneStates[id].w + 'px';
            pane.style.height = idePaneStates[id].h + 'px';
            pane.style.zIndex = idePaneStates[id].z;

            if (header) {
                header.onmousedown = (e) => {
                    if (e.target.classList.contains('ide-editor-header-close')) return;
                    ideEnsurePaneState(id);
                    idePaneStates[id].z = ++ideZIndexCounter;
                    pane.style.zIndex = idePaneStates[id].z;
                    ideCurrentActiveId = id;
                    ideRenderTree();
                    ideSyncToolbarToActiveFile();

                    ideActiveFloatingDrag = {
                        id: id,
                        pane: pane,
                        offsetX: e.clientX - pane.offsetLeft,
                        offsetY: e.clientY - pane.offsetTop
                    };
                    document.body.style.cursor = 'grabbing';
                };
            }

            pane.addEventListener('mousedown', () => {
                ideEnsurePaneState(id);
                idePaneStates[id].z = ++ideZIndexCounter;
                pane.style.zIndex = idePaneStates[id].z;
                if (ideCurrentActiveId !== id) {
                    ideCurrentActiveId = id;
                    ideRenderTree();
                    ideSyncToolbarToActiveFile();
                }
            });

            pane.addEventListener('mouseup', () => {
                if (ideSplitMode === 'floating') {
                    ideEnsurePaneState(id);
                    if (pane.offsetWidth !== idePaneStates[id].w || pane.offsetHeight !== idePaneStates[id].h) {
                        idePaneStates[id].w = pane.offsetWidth;
                        idePaneStates[id].h = pane.offsetHeight;
                        if (window.ideActiveEditors[id]) {
                            window.ideActiveEditors[id].renderer.updateFull(true);
                            window.ideActiveEditors[id].resize(true);
                        }
                        ideSaveUIState();
                    }
                }
            });
        } else if (ideSplitMode !== 'tabs' && header) {
            header.addEventListener('dragstart', (e) => ideHandleDragStart(e, id));
            header.addEventListener('dragover', ideHandleDragOver);
            header.addEventListener('dragleave', ideHandleDragLeave);
            header.addEventListener('drop', (e) => ideHandleDrop(e, id));
        }

        const editor = ace.edit(`ide-ace-${id}`);
        editor.setTheme("ace/theme/monokai");
        editor.session.setMode(ideGetAceModePath(node.name, node.lang || 'c'));
        editor.setValue(node.content || '', -1);
        ideApplyEditorSettings(editor);

        // Immediate measurement update to guarantee 100% pixel-perfect selection
        editor.renderer.updateFull(true);
        editor.resize(true);

        // Ctrl+Enter (or Cmd+Enter) triggers Compile immediately
        editor.commands.addCommand({
            name: 'ideCompileShortcut',
            bindKey: { win: 'Ctrl-Enter', mac: 'Command-Enter' },
            exec: () => {
                if (typeof compileCodeOnly === 'function') compileCodeOnly();
            }
        });

        editor.on('focus', () => {
            if (ideCurrentActiveId !== id) {
                ideCurrentActiveId = id;
                ideRenderTree();
                ideSyncToolbarToActiveFile();
            }
        });

        editor.on('change', () => {
            node.content = editor.getValue();
            clearTimeout(ideTypingTimer);
            ideTypingTimer = setTimeout(() => {
                ideSaveTree();
                if (typeof trackAction === 'function') {
                    trackAction("IDE_TYPING", { file: node.name, length: editor.getValue().length });
                }
            }, 800);
        });

        editor.on("copy", (text) => {
            if (typeof trackAction === 'function') trackAction("IDE_COPY", { text: text, length: text.length });
        });
        editor.on("paste", (text) => {
            if (typeof trackAction === 'function') trackAction("IDE_PASTE", { text: text, length: text.length });
        });

        window.ideActiveEditors[id] = editor;

        if ((ideSplitMode === 'vertical' || ideSplitMode === 'horizontal') && index < idsToRender.length - 1) {
            const resizer = document.createElement('div');
            const isVert = ideSplitMode === 'vertical';
            resizer.className = `ide-pane-resizer ${isVert ? 'ide-resizer-v' : 'ide-resizer-h'}`;

            resizer.onmousedown = (e) => {
                e.preventDefault();
                const prevPane = resizer.previousElementSibling;
                const nextPane = resizer.nextElementSibling;
                const nextId = idsToRender[index + 1];

                const startPos = isVert ? e.clientX : e.clientY;
                const startSizePrev = isVert ? prevPane.offsetWidth : prevPane.offsetHeight;
                const startSizeNext = isVert ? nextPane.offsetWidth : nextPane.offsetHeight;

                const doDrag = (m) => {
                    const delta = (isVert ? m.clientX : m.clientY) - startPos;
                    const newPrev = startSizePrev + delta;
                    const newNext = startSizeNext - delta;
                    if (newPrev > 60 && newNext > 60) {
                        prevPane.style.flex = `0 0 ${newPrev}px`;
                        nextPane.style.flex = `0 0 ${newNext}px`;
                        for (const k in window.ideActiveEditors) {
                            window.ideActiveEditors[k].renderer.updateFull(true);
                            window.ideActiveEditors[k].resize(true);
                        }
                    }
                };
                const stopDrag = () => {
                    document.removeEventListener('mousemove', doDrag);
                    document.removeEventListener('mouseup', stopDrag);
                    ideEnsurePaneState(id);
                    ideEnsurePaneState(nextId);
                    if (isVert) {
                        idePaneStates[id].flexW = prevPane.offsetWidth;
                        idePaneStates[nextId].flexW = nextPane.offsetWidth;
                    } else {
                        idePaneStates[id].flexH = prevPane.offsetHeight;
                        idePaneStates[nextId].flexH = nextPane.offsetHeight;
                    }
                    ideSaveUIState();
                };
                document.addEventListener('mousemove', doDrag);
                document.addEventListener('mouseup', stopDrag);
            };
            wrapper.appendChild(resizer);
        }
    });

    if (ideSplitMode === 'grid') {
        const count = idsToRender.length;
        if (count <= 1) wrapper.style.gridTemplateColumns = '1fr';
        else if (count === 2) wrapper.style.gridTemplateColumns = '1fr 1fr';
        else {
            const cols = Math.ceil(Math.sqrt(count));
            wrapper.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
        }
    }

    requestAnimationFrame(() => {
        for (const k in window.ideActiveEditors) {
            window.ideActiveEditors[k].renderer.updateFull(true);
            window.ideActiveEditors[k].resize(true);
        }
    });
}

function ideBindControlsOnce() {
    if (ideControlsBound) return;
    ideControlsBound = true;

    const idePanel = document.getElementById('idePanel');
    if (idePanel) {
        idePanel.addEventListener('keydown', (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.target.closest('.ace_editor')) {
                e.preventDefault();
                if (typeof compileCodeOnly === 'function') compileCodeOnly();
            }
        });
    }

    const targetBar = document.getElementById('ide-target-folder-bar');
    if (targetBar) {
        targetBar.onclick = () => {
            ideSelectedFolderId = null;
            ideRenderTree();
            ideUpdateTargetFolderUI();
        };
    }

    document.addEventListener('mousemove', (e) => {
        if (!ideActiveFloatingDrag) return;
        let x = e.clientX - ideActiveFloatingDrag.offsetX;
        let y = e.clientY - ideActiveFloatingDrag.offsetY;
        if (x < 0) x = 0;
        if (y < 0) y = 0;
        ideActiveFloatingDrag.pane.style.left = x + 'px';
        ideActiveFloatingDrag.pane.style.top = y + 'px';
    });

    document.addEventListener('mouseup', () => {
        if (ideActiveFloatingDrag) {
            const { id, pane } = ideActiveFloatingDrag;
            ideActiveFloatingDrag = null;
            document.body.style.cursor = 'default';
            if (idePaneStates[id]) {
                idePaneStates[id].x = pane.offsetLeft;
                idePaneStates[id].y = pane.offsetTop;
                ideSaveUIState();
            }
        }
    });

    const fileListEl = document.getElementById('ide-file-list');
    if (fileListEl) {
        fileListEl.addEventListener('click', (e) => {
            if (e.target === fileListEl) {
                ideSelectedFolderId = null;
                ideRenderTree();
                ideUpdateTargetFolderUI();
            }
        });
        fileListEl.addEventListener('dragover', (e) => { e.preventDefault(); });
        fileListEl.addEventListener('drop', (e) => {
            e.preventDefault();
            if (e.target.id === 'ide-file-list' && ideDraggedSidebarId) {
                const oldParentArr = ideFindParentArray(ideDraggedSidebarId);
                if (!oldParentArr) return;
                const draggedIndex = oldParentArr.findIndex(n => n.id === ideDraggedSidebarId);
                const draggedNode = oldParentArr[draggedIndex];

                if (oldParentArr !== ideTree && ideIsDuplicateName(draggedNode.name, ideTree)) {
                    alert(`An item named "${draggedNode.name}" already exists in the root directory.`);
                    return;
                }

                oldParentArr.splice(draggedIndex, 1);
                ideTree.push(draggedNode);
                ideDraggedSidebarId = null;
                ideSelectedFolderId = null;
                ideSaveTree();
                ideRenderTree();
                ideRenderEditors();
                ideSyncToolbarToActiveFile();
                ideUpdateTargetFolderUI();
            }
        });
    }

    const splitSel = document.getElementById('ide-split-mode-select');
    if (splitSel) {
        splitSel.addEventListener('change', (e) => {
            ideSplitMode = e.target.value;
            ideUpdateLayoutControls();
            ideSaveUIState();
            ideRenderEditors();
        });
    }

    const snapBtn = document.getElementById('ide-snap-grid-btn');
    if (snapBtn) {
        snapBtn.onclick = () => {
            if (ideActiveTabs.length === 0) return;
            const wrapper = document.getElementById('ide-editor-wrapper');
            const W = wrapper.offsetWidth;
            const H = wrapper.offsetHeight;
            const cols = Math.ceil(Math.sqrt(ideActiveTabs.length));
            const rows = Math.ceil(ideActiveTabs.length / cols);
            const pW = Math.max(200, Math.floor(W / cols) - 10);
            const pH = Math.max(150, Math.floor(H / rows) - 10);

            ideActiveTabs.forEach((id, i) => {
                const c = i % cols;
                const r = Math.floor(i / cols);
                ideEnsurePaneState(id);
                idePaneStates[id].x = c * (pW + 10) + 5;
                idePaneStates[id].y = r * (pH + 10) + 5;
                idePaneStates[id].w = pW;
                idePaneStates[id].h = pH;
                idePaneStates[id].z = ++ideZIndexCounter;
            });
            ideSaveUIState();
            ideRenderEditors();
        };
    }

    const sizeBtn = document.getElementById('ide-set-size-btn');
    if (sizeBtn) {
        sizeBtn.onclick = () => {
            if (ideSplitMode === 'row') {
                const val = prompt('Enter the desired pixel width for each pane (e.g. 500):', ideRowPaneWidth);
                if (val && !isNaN(val)) {
                    ideRowPaneWidth = Math.max(120, parseInt(val, 10));
                    ideSaveUIState();
                    ideRenderEditors();
                }
            } else if (ideSplitMode === 'column') {
                const val = prompt('Enter the desired pixel height for each pane (e.g. 360):', ideColPaneHeight);
                if (val && !isNaN(val)) {
                    ideColPaneHeight = Math.max(120, parseInt(val, 10));
                    ideSaveUIState();
                    ideRenderEditors();
                }
            }
        };
    }

    const toggleSidebar = () => {
        const sb = document.getElementById('ide-sidebar');
        const backdrop = document.getElementById('ide-sidebar-backdrop');
        if (!sb) return;
        sb.classList.toggle('ide-collapsed');
        const isCollapsed = sb.classList.contains('ide-collapsed');
        if (backdrop && window.innerWidth <= 768) {
            backdrop.style.display = isCollapsed ? 'none' : 'block';
        }
        setTimeout(() => {
            for (const k in window.ideActiveEditors) {
                window.ideActiveEditors[k].renderer.updateFull(true);
                window.ideActiveEditors[k].resize(true);
            }
        }, 280);
    };

    const toggleBtn = document.getElementById('ide-toggle-sidebar-btn');
    const closeBtn = document.getElementById('ide-sidebar-close-btn');
    const backdrop = document.getElementById('ide-sidebar-backdrop');
    if (toggleBtn) toggleBtn.onclick = toggleSidebar;
    if (closeBtn) closeBtn.onclick = toggleSidebar;
    if (backdrop) backdrop.onclick = toggleSidebar;

    const sbResizer = document.getElementById('ide-sidebar-resizer');
    const sbEl = document.getElementById('ide-sidebar');
    if (sbResizer && sbEl) {
        sbResizer.addEventListener('mousedown', (e) => {
            e.preventDefault();
            sbResizer.classList.add('active');
            document.body.style.cursor = 'ew-resize';
            const startX = e.clientX;
            const startW = sbEl.offsetWidth;

            const doDrag = (m) => {
                const delta = m.clientX - startX;
                const newW = Math.max(140, Math.min(window.innerWidth - 320, startW + delta));
                sbEl.style.width = newW + 'px';
                ideSidebarWidth = newW;
                for (const k in window.ideActiveEditors) {
                    window.ideActiveEditors[k].renderer.updateFull(true);
                    window.ideActiveEditors[k].resize(true);
                }
            };
            const stopDrag = () => {
                sbResizer.classList.remove('active');
                document.body.style.cursor = 'default';
                document.removeEventListener('mousemove', doDrag);
                document.removeEventListener('mouseup', stopDrag);
                ideSaveUIState();
            };
            document.addEventListener('mousemove', doDrag);
            document.addEventListener('mouseup', stopDrag);
        });
    }

    const compResizer = document.getElementById('ide-compiled-resizer');
    const compEl = document.getElementById('ide-compiled-section');
    if (compResizer && compEl) {
        compResizer.addEventListener('mousedown', (e) => {
            e.preventDefault();
            compResizer.classList.add('active');
            document.body.style.cursor = 'ns-resize';
            const startY = e.clientY;
            const startH = compEl.offsetHeight;

            const doDrag = (m) => {
                const delta = startY - m.clientY;
                const newH = Math.max(60, Math.min(550, startH + delta));
                compEl.style.height = newH + 'px';
                ideCompiledHeight = newH;
            };
            const stopDrag = () => {
                compResizer.classList.remove('active');
                document.body.style.cursor = 'default';
                document.removeEventListener('mousemove', doDrag);
                document.removeEventListener('mouseup', stopDrag);
                ideSaveUIState();
            };
            document.addEventListener('mousemove', doDrag);
            document.addEventListener('mouseup', stopDrag);
        });
    }

    const outResizer = document.getElementById('ide-output-resizer');
    const outEl = document.getElementById('ide-output-section');
    if (outResizer && outEl) {
        outResizer.addEventListener('mousedown', (e) => {
            e.preventDefault();
            outResizer.classList.add('active');
            document.body.style.cursor = 'ns-resize';
            const startY = e.clientY;
            const startH = outEl.offsetHeight;

            const doDrag = (m) => {
                const delta = startY - m.clientY;
                const newH = Math.max(75, Math.min(500, startH + delta));
                outEl.style.height = newH + 'px';
                ideOutputHeight = newH;
                for (const k in window.ideActiveEditors) {
                    window.ideActiveEditors[k].renderer.updateFull(true);
                    window.ideActiveEditors[k].resize(true);
                }
            };
            const stopDrag = () => {
                outResizer.classList.remove('active');
                document.body.style.cursor = 'default';
                document.removeEventListener('mousemove', doDrag);
                document.removeEventListener('mouseup', stopDrag);
                ideSaveUIState();
            };
            document.addEventListener('mousemove', doDrag);
            document.addEventListener('mouseup', stopDrag);
        });
    }

    const settingsBtn = document.getElementById('ide-settings-btn');
    if (settingsBtn) settingsBtn.onclick = ideOpenSettingsModal;

    const exportBtn = document.getElementById('ide-export-btn');
    if (exportBtn) {
        exportBtn.onclick = async () => {
            for (const [id, editor] of Object.entries(window.ideActiveEditors)) {
                const node = ideFindNode(id);
                if (node) node.content = editor.getValue();
            }
            await ideSaveTree();

            const data = {
                tree: await ideDbGet(IDE_STORE_DATA, 'tree'),
                uiState: await ideDbGet(IDE_STORE_DATA, 'ui_state'),
                settings: await ideDbGet(IDE_STORE_SETTINGS, 'config')
            };

            const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `htre_code_ide_${Date.now()}.json`;
            a.click();
            URL.revokeObjectURL(url);
        };
    }

    const importBtn = document.getElementById('ide-import-btn');
    const importInput = document.getElementById('ide-import-file-input');
    if (importBtn && importInput) {
        importBtn.onclick = () => importInput.click();
        importInput.onchange = (e) => {
            const file = e.target.files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = async (ev) => {
                try {
                    const data = JSON.parse(ev.target.result);
                    if (!data.tree || !Array.isArray(data.tree)) throw new Error("Invalid file format.");
                    if (confirm("Importing will overwrite ALL current Code IDE files, folders, layouts, and IDE themes. Continue?")) {
                        await ideDbSet(IDE_STORE_DATA, 'tree', data.tree);
                        if (data.uiState) await ideDbSet(IDE_STORE_DATA, 'ui_state', data.uiState);
                        if (data.settings) await ideDbSet(IDE_STORE_SETTINGS, 'config', data.settings);

                        ideInitialized = false;
                        ideInitPromise = null;
                        await initIdeEditor();
                        alert("Code IDE workspace imported successfully!");
                    }
                } catch (err) {
                    alert("Error parsing JSON: " + err.message);
                }
            };
            reader.readAsText(file);
            e.target.value = '';
        };
    }
}
