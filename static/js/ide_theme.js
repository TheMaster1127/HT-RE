// Handles Code IDE themes, syntax colors, editor preferences, and Anti-Brick IDE Zoom safety

const ideDefaultSettings = {
    fontSize: 14,
    appZoom: 1.0,
    autoPair: true,
    showPrintMargin: false,
    printMarginColumn: 80,
    keybindingMode: 'normal',

    enableSyntaxHighlighting: true,
    enableAutocomplete: true,
    autocompleteKeywords: true,
    autocompleteLocal: true,

    '--ide-modal-bg': '#1e1e1e',
    '--ide-modal-header-text': '#ffffff',
    '--ide-modal-border-color': '#333333',
    '--ide-modal-confirm-btn-bg': '#3d8b40',
    '--ide-modal-cancel-btn-bg': '#555555',
    '--ide-sidebar-bg': '#121212',
    '--ide-sidebar-header-text': '#e0e0e0',
    '--ide-sidebar-file-text': '#e0e0e0',
    '--ide-sidebar-file-hover-bg': '#1f1f1f',
    '--ide-sidebar-file-active-bg': '#005f87',
    '--ide-top-bar-bg': '#1a1a1a',
    '--ide-tab-inactive-bg': '#252525',
    '--ide-tab-active-bg': '#000000',
    '--ide-tab-hover-bg': '#3e3e3e',
    '--ide-btn-new-file-bg': '#0e639c',
    '--ide-btn-new-folder-bg': '#fe6619',

    '--ide-ace-background': '#050505',
    '--ide-ace-gutter-background': '#142414',
    '--ide-ace-gutter-text': '#cbcdc3',
    '--ide-ace-active-line': '#103010',
    '--ide-ace-color-keyword': '#8080e0',
    '--ide-ace-color-string': '#ffa0a0',
    '--ide-ace-color-comment': '#40d080',
    '--ide-ace-color-functions': '#80dfff',
    '--ide-ace-color-operators': '#40a0e0',
    '--ide-ace-color-types': '#569cd6',
    '--ide-ace-color-numbers': '#ae81ff'
};

let ideCurrentSettings = { ...ideDefaultSettings };
let ideCountdownInterval = null;

async function ideLoadAllSettings() {
    const saved = (await ideDbGet(IDE_STORE_SETTINGS, 'config')) || {};
    ideCurrentSettings = { ...ideDefaultSettings, ...saved };
    ideApplySettingsToDOM();
}

function ideApplySettingsToDOM() {
    const root = document.documentElement;
    for (const key in ideCurrentSettings) {
        if (key.startsWith('--ide-')) {
            root.style.setProperty(key, ideCurrentSettings[key]);
        }
    }

    // Critical: Do NOT set panel.style.zoom! CSS zoom on a parent element breaks Ace screenToTextCoordinates!
    const panel = document.getElementById('idePanel');
    if (panel) {
        panel.style.zoom = 'normal';
    }

    if (ideCurrentSettings.enableSyntaxHighlighting) {
        document.body.classList.remove('ide-syntax-disabled');
    } else {
        document.body.classList.add('ide-syntax-disabled');
    }

    if (window.ideActiveEditors) {
        for (const id in window.ideActiveEditors) {
            ideApplyEditorSettings(window.ideActiveEditors[id]);
            window.ideActiveEditors[id].renderer.updateFull(true);
            window.ideActiveEditors[id].resize(true);
        }
    }
}

function ideApplyEditorSettings(editor) {
    if (!editor) return;
    const effectiveFontSize = Math.round((ideCurrentSettings.fontSize || 14) * (ideCurrentSettings.appZoom || 1.0));
    editor.setOptions({
        fontSize: `${effectiveFontSize}px`,
        behavioursEnabled: ideCurrentSettings.autoPair,
        showPrintMargin: ideCurrentSettings.showPrintMargin,
        printMarginColumn: ideCurrentSettings.printMarginColumn || 80,
        enableBasicAutocompletion: ideCurrentSettings.enableAutocomplete,
        enableLiveAutocompletion: ideCurrentSettings.enableAutocomplete
    });

    const kb = ideCurrentSettings.keybindingMode || 'normal';
    editor.setKeyboardHandler(kb === 'normal' ? null : `ace/keyboard/${kb}`);
}

function changeIdeFontSize(delta) {
    ideCurrentSettings.fontSize = Math.max(8, Math.min(72, (ideCurrentSettings.fontSize || 14) + delta));
    ideApplySettingsToDOM();
    ideDbSet(IDE_STORE_SETTINGS, 'config', ideCurrentSettings).catch(() => {});
}

async function ideOpenSettingsModal() {
    const overlay = document.getElementById('ide-modal-overlay');
    if (!overlay) return;

    const uiKeys = Object.keys(ideCurrentSettings).filter(k => k.startsWith('--ide-') && !k.startsWith('--ide-ace'));
    const syntaxKeys = Object.keys(ideCurrentSettings).filter(k => k.startsWith('--ide-ace'));

    const modal = document.createElement('div');
    modal.className = 'ide-modal-box';
    modal.innerHTML = `
        <div id="ide-view-main" class="ide-settings-view active">
            <h3>Code IDE Settings</h3>
            <div class="ide-settings-layout">
                <div class="ide-settings-column">
                    <h4>Editor</h4>
                    <div class="ide-settings-row">
                        <label>Font Size:</label>
                        <input type="number" id="ide_set_fontSize" min="4" max="72" value="${ideCurrentSettings.fontSize}">
                    </div>
                    <div class="ide-settings-row">
                        <label>IDE Zoom Scale:</label>
                        <input type="number" step="0.1" min="0.5" max="3.0" id="ide_set_appZoom" value="${ideCurrentSettings.appZoom}">
                    </div>
                    <div class="ide-settings-row" style="margin-top:8px;">
                        <label><input type="checkbox" id="ide_set_autoPair" ${ideCurrentSettings.autoPair ? 'checked' : ''}> Auto-pair Brackets/Quotes</label>
                    </div>
                    <div class="ide-settings-row">
                        <label><input type="checkbox" id="ide_set_showPrintMargin" ${ideCurrentSettings.showPrintMargin ? 'checked' : ''}> Show Vertical Guide Line</label>
                    </div>
                    <div class="ide-settings-row" style="padding-left: 20px;">
                        <label>Guide Line Column:</label>
                        <input type="number" id="ide_set_printMarginColumn" value="${ideCurrentSettings.printMarginColumn}">
                    </div>

                    <h4 style="margin-top:10px;">Keybinding Mode</h4>
                    <div class="ide-settings-radio-group" id="ide_set_keybindingMode">
                        <label><input type="radio" name="ide_kb" value="normal" ${ideCurrentSettings.keybindingMode === 'normal' ? 'checked' : ''}> Normal (Ace)</label>
                        <label><input type="radio" name="ide_kb" value="vim" ${ideCurrentSettings.keybindingMode === 'vim' ? 'checked' : ''}> Vim</label>
                        <label><input type="radio" name="ide_kb" value="emacs" ${ideCurrentSettings.keybindingMode === 'emacs' ? 'checked' : ''}> Emacs</label>
                        <label><input type="radio" name="ide_kb" value="vscode" ${ideCurrentSettings.keybindingMode === 'vscode' ? 'checked' : ''}> VSCode</label>
                        <label><input type="radio" name="ide_kb" value="sublime" ${ideCurrentSettings.keybindingMode === 'sublime' ? 'checked' : ''}> Sublime</label>
                    </div>
                </div>

                <div class="ide-settings-column">
                    <h4>Theme & Appearance</h4>
                    <button id="ide-btn-show-ui" class="ide-modal-btn-confirm" style="margin-left:0; background-color: var(--ide-btn-new-file-bg); margin-bottom: 8px; padding:8px; border:none; color:#fff; border-radius:3px; cursor:pointer; font-weight:bold;">Customize IDE UI Theme</button>

                    <h4>Syntax Highlighting</h4>
                    <div class="ide-settings-row">
                        <label><input type="checkbox" id="ide_set_enableSyntaxHighlighting" ${ideCurrentSettings.enableSyntaxHighlighting ? 'checked' : ''}> Enable Syntax Highlighting</label>
                    </div>
                    <button id="ide-btn-show-syntax" class="ide-modal-btn-confirm" style="margin-left:0; background-color: var(--ide-btn-new-file-bg); margin-top: 4px; margin-bottom: 8px; padding:8px; border:none; color:#fff; border-radius:3px; cursor:pointer; font-weight:bold;">Customize Syntax Colors</button>

                    <h4 style="margin-top:5px;">Autocomplete</h4>
                    <div class="ide-settings-row">
                        <label><input type="checkbox" id="ide_set_enableAutocomplete" ${ideCurrentSettings.enableAutocomplete ? 'checked' : ''}> Enable Autocomplete</label>
                    </div>
                    <div class="ide-settings-row" style="padding-left: 20px; transition: opacity 0.2s;" id="ide_wrap_keywords">
                        <label><input type="checkbox" id="ide_set_autocompleteKeywords" ${ideCurrentSettings.autocompleteKeywords ? 'checked' : ''}> Language Keywords/Functions</label>
                    </div>
                    <div class="ide-settings-row" style="padding-left: 20px; transition: opacity 0.2s;" id="ide_wrap_local">
                        <label><input type="checkbox" id="ide_set_autocompleteLocal" ${ideCurrentSettings.autocompleteLocal ? 'checked' : ''}> Words from document</label>
                    </div>
                </div>
            </div>
            <div class="ide-modal-buttons" style="margin-top: 22px;">
                <button class="ide-modal-btn-cancel" id="ide-cancel-main-btn">Cancel</button>
                <button class="ide-modal-btn-confirm" id="ide-save-main-btn">Save</button>
            </div>
        </div>

        <div id="ide-view-ui" class="ide-settings-view">
            <h3>Customize IDE UI Theme</h3>
            <div class="ide-color-list-container">
                ${uiKeys.map(k => `
                    <div class="ide-settings-row">
                        <label>${k.replace('--ide-', '')}</label>
                        <input type="color" id="ide_set_${k}" value="${ideCurrentSettings[k]}">
                    </div>
                `).join('')}
            </div>
            <div class="ide-modal-buttons">
                <button class="ide-modal-btn-cancel" style="float:left;" id="ide-reset-ui-btn">Reset to Defaults</button>
                <button class="ide-modal-btn-cancel" id="ide-back-ui-btn">Back</button>
            </div>
        </div>

        <div id="ide-view-syntax" class="ide-settings-view">
            <h3>Customize Syntax Colors</h3>
            <div class="ide-color-list-container">
                ${syntaxKeys.map(k => `
                    <div class="ide-settings-row">
                        <label>${k.replace('--ide-ace-', '')}</label>
                        <input type="color" id="ide_set_${k}" value="${ideCurrentSettings[k]}">
                    </div>
                `).join('')}
            </div>
            <div class="ide-modal-buttons">
                <button class="ide-modal-btn-cancel" style="float:left;" id="ide-reset-syntax-btn">Reset to Defaults</button>
                <button class="ide-modal-btn-cancel" id="ide-back-syntax-btn">Back</button>
            </div>
        </div>
    `;

    const switchView = (id) => {
        modal.querySelectorAll('.ide-settings-view').forEach(v => v.classList.remove('active'));
        modal.querySelector('#' + id).classList.add('active');
    };

    modal.querySelector('#ide-btn-show-ui').onclick = () => switchView('ide-view-ui');
    modal.querySelector('#ide-btn-show-syntax').onclick = () => switchView('ide-view-syntax');
    modal.querySelector('#ide-back-ui-btn').onclick = () => switchView('ide-view-main');
    modal.querySelector('#ide-back-syntax-btn').onclick = () => switchView('ide-view-main');

    const masterAuto = modal.querySelector('#ide_set_enableAutocomplete');
    const childKeywords = modal.querySelector('#ide_set_autocompleteKeywords');
    const childLocal = modal.querySelector('#ide_set_autocompleteLocal');
    const wrapKeywords = modal.querySelector('#ide_wrap_keywords');
    const wrapLocal = modal.querySelector('#ide_wrap_local');

    const updateAutocompleteChildren = () => {
        const isEnabled = masterAuto.checked;
        childKeywords.disabled = !isEnabled;
        childLocal.disabled = !isEnabled;
        wrapKeywords.style.opacity = isEnabled ? '1' : '0.4';
        wrapLocal.style.opacity = isEnabled ? '1' : '0.4';
    };
    masterAuto.addEventListener('change', updateAutocompleteChildren);
    updateAutocompleteChildren();

    const closeModal = () => {
        if (overlay.contains(modal)) overlay.removeChild(modal);
        if (overlay.childElementCount === 0) overlay.classList.remove('visible');
    };

    modal.querySelector('#ide-cancel-main-btn').onclick = closeModal;

    const handleReset = (keysToReset) => {
        if (confirm("Reset these colors to default?")) {
            keysToReset.forEach(k => {
                const inp = modal.querySelector(`#ide_set_${CSS.escape(k)}`);
                if (inp) inp.value = ideDefaultSettings[k];
            });
        }
    };
    modal.querySelector('#ide-reset-ui-btn').onclick = () => handleReset(uiKeys);
    modal.querySelector('#ide-reset-syntax-btn').onclick = () => handleReset(syntaxKeys);

    modal.querySelector('#ide-save-main-btn').onclick = async () => {
        const pendingSettings = { ...ideCurrentSettings };

        pendingSettings.fontSize = parseInt(modal.querySelector('#ide_set_fontSize').value, 10) || 14;
        pendingSettings.appZoom = parseFloat(modal.querySelector('#ide_set_appZoom').value) || 1.0;
        pendingSettings.autoPair = modal.querySelector('#ide_set_autoPair').checked;
        pendingSettings.showPrintMargin = modal.querySelector('#ide_set_showPrintMargin').checked;
        pendingSettings.printMarginColumn = parseInt(modal.querySelector('#ide_set_printMarginColumn').value, 10) || 80;
        pendingSettings.keybindingMode = modal.querySelector('input[name="ide_kb"]:checked').value;

        pendingSettings.enableSyntaxHighlighting = modal.querySelector('#ide_set_enableSyntaxHighlighting').checked;
        pendingSettings.enableAutocomplete = masterAuto.checked;
        pendingSettings.autocompleteKeywords = childKeywords.checked;
        pendingSettings.autocompleteLocal = childLocal.checked;

        uiKeys.concat(syntaxKeys).forEach(k => {
            const inp = modal.querySelector(`#ide_set_${CSS.escape(k)}`);
            if (inp) pendingSettings[k] = inp.value;
        });

        const oldZoom = ideCurrentSettings.appZoom || 1.0;

        if (pendingSettings.appZoom !== oldZoom) {
            closeModal();
            ideCurrentSettings = { ...pendingSettings };
            ideApplySettingsToDOM();

            const safetyOverlay = document.getElementById('ide-safety-modal-overlay');
            const timerSpan = document.getElementById('ide-safety-timer');
            let timeLeft = 15;
            timerSpan.textContent = timeLeft;
            safetyOverlay.classList.add('visible');

            const clearTimers = () => {
                clearInterval(ideCountdownInterval);
                safetyOverlay.classList.remove('visible');
            };

            const revert = () => {
                clearTimers();
                ideCurrentSettings.appZoom = oldZoom;
                ideApplySettingsToDOM();
                ideOpenSettingsModal();
            };

            const commit = async () => {
                clearTimers();
                await ideDbSet(IDE_STORE_SETTINGS, 'config', ideCurrentSettings);
            };

            document.getElementById('ide-safety-revert-btn').onclick = revert;
            document.getElementById('ide-safety-keep-btn').onclick = commit;

            clearInterval(ideCountdownInterval);
            ideCountdownInterval = setInterval(() => {
                timeLeft--;
                timerSpan.textContent = timeLeft;
                if (timeLeft <= 0) revert();
            }, 1000);
        } else {
            ideCurrentSettings = { ...pendingSettings };
            await ideDbSet(IDE_STORE_SETTINGS, 'config', ideCurrentSettings);
            ideApplySettingsToDOM();
            closeModal();
        }
    };

    overlay.appendChild(modal);
    overlay.classList.add('visible');
}

window.ideApplyEditorSettings = ideApplyEditorSettings;
