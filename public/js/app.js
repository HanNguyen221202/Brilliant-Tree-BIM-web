let viewer3D = null;
let viewer2D = null;
let apsDoc = null;
let projectData = null;

// Bidirectional UniqueId <-> dbId lookup maps
const uniqueIdToDbId = new Map();
const dbIdToElement = new Map();

let isHeatmapOn = false;
let isStructuralFocusOn = false;
let activeCategory = 'ALL';
let isSyncingSelection = false;
let currentLayout = '3d';

document.addEventListener('DOMContentLoaded', async () => {
    bindUiEvents();
    await loadProjectData();
    await initApsViewers();
});

// 1. Load Unified JSON Data exported from Revit API (Tab 4)
async function loadProjectData() {
    try {
        const res = await fetch('/api/data');
        if (!res.ok) throw new Error('Failed to load project_data.json');
        projectData = await res.json();

        renderKpiCards();
        renderCategoryChips();
        renderCharts();
        updateCostEstimator();
    } catch (err) {
        console.error('[Data Error]', err);
    }
}

// 2. Initialize APS Viewer (3D Primary + 2D Secondary for Split-Screen)
async function initApsViewers() {
    const cfg = await fetch('/api/config').then(r => r.json());

    const options = {
        env: 'AutodeskProduction2',
        api: 'streamingV2',
        getAccessToken: async (cb) => {
            const t = await fetch('/api/auth/token').then(r => r.json());
            cb(t.access_token, t.expires_in);
        }
    };

    Autodesk.Viewing.Initializer(options, () => {
        // Primary 3D Viewer
        viewer3D = new Autodesk.Viewing.GuiViewer3D(document.getElementById('viewer3d'), {
            extensions: ['Autodesk.DocumentBrowser']
        });
        viewer3D.start();
        viewer3D.setTheme('light-theme');

        // Secondary 2D Viewer (for Split-Screen Hypermodeling)
        viewer2D = new Autodesk.Viewing.GuiViewer3D(document.getElementById('viewer2d'));
        viewer2D.start();
        viewer2D.setTheme('light-theme');

        // Selection Listeners (3D <-> 2D Sync + Element Inspector)
        viewer3D.addEventListener(Autodesk.Viewing.SELECTION_CHANGED_EVENT, (ev) => {
            const dbId = ev.dbIdArray && ev.dbIdArray.length > 0 ? ev.dbIdArray[0] : null;
            updateInspector(dbId);

            if (!isSyncingSelection && dbId && currentLayout === 'split' && viewer2D.model) {
                isSyncingSelection = true;
                viewer2D.select([dbId]);
                isSyncingSelection = false;
            }
        });

        viewer2D.addEventListener(Autodesk.Viewing.SELECTION_CHANGED_EVENT, (ev) => {
            const dbId = ev.dbIdArray && ev.dbIdArray.length > 0 ? ev.dbIdArray[0] : null;
            if (!dbId) return;

            updateInspector(dbId);

            if (!isSyncingSelection && viewer3D.model) {
                isSyncingSelection = true;
                viewer3D.select([dbId]);
                viewer3D.isolate([dbId]);
                viewer3D.fitToView([dbId]);
                isSyncingSelection = false;
            }
        });

        // Load Cloud Document
        Autodesk.Viewing.Document.load(`urn:${cfg.urn}`, (doc) => {
            apsDoc = doc;
            buildViewBrowser(doc);

            const default3D = doc.getRoot().getDefaultGeometry();
            loadNodeInto3D(default3D);
        }, (errCode) => {
            console.error('APS Document Load Error:', errCode);
        });
    });
}

function loadNodeInto3D(node) {
    if (!node || !viewer3D) return;
    document.getElementById('lblActive3dView').textContent = getDisplayViewName(node);

    viewer3D.loadDocumentNode(apsDoc, node).then(() => {
        viewer3D.addEventListener(Autodesk.Viewing.GEOMETRY_LOADED_EVENT, on3DGeometryLoaded, { once: true });
    });
}

function loadNodeInto2D(node) {
    if (!node || !viewer2D) return;
    document.getElementById('lblActive2dView').textContent = getDisplayViewName(node);

    // Auto-open Split-Screen if user is currently in 3D-only mode
    if (currentLayout === '3d') {
        setViewportLayout('split');
    }

    viewer2D.loadDocumentNode(apsDoc, node);
}

function on3DGeometryLoaded() {
    if (!viewer3D.model || !projectData) return;

    // Map Revit UniqueId (ExternalId) -> APS Viewer dbId
    viewer3D.model.getExternalIdMapping((mapping) => {
        uniqueIdToDbId.clear();
        dbIdToElement.clear();

        for (const el of projectData.elements || []) {
            if (el.uniqueId && mapping[el.uniqueId] !== undefined) {
                const dbId = mapping[el.uniqueId];
                uniqueIdToDbId.set(el.uniqueId, dbId);
                dbIdToElement.set(dbId, el);
            }
        }

        if (isHeatmapOn) applyRebarHeatmap();
        if (activeCategory !== 'ALL') filterByCategory(activeCategory);
    });
}

// 3. Build Left Sidebar View & Sheet Tree
function getDisplayViewName(node) {
    const raw = node.name();
    const parentName = node.parent ? node.parent.name() : '';
    const isSheet = node.parent && (node.parent.data.type === 'sheet' || node.parent.data.role === 'sheet');
    if (isSheet && parentName && raw !== parentName) {
        return `${parentName} (${raw})`;
    }
    return raw;
}

function buildViewBrowser(doc) {
    const allNodes = doc.getRoot().search({ type: 'geometry' });
    document.getElementById('viewCountBadge').textContent = allNodes.length;

    const groups = {
        '3D Views': [],
        'Drawing Sheets': [],
        '2D Floor Plans & Sections': []
    };

    allNodes.forEach((node) => {
        const role = node.data.role;
        const isSheet = node.parent && (node.parent.data.type === 'sheet' || node.parent.data.role === 'sheet');

        if (role === '3d') groups['3D Views'].push(node);
        else if (isSheet) groups['Drawing Sheets'].push(node);
        else groups['2D Floor Plans & Sections'].push(node);
    });

    const container = document.getElementById('viewTreeContainer');
    container.innerHTML = '';

    Object.entries(groups).forEach(([groupTitle, nodes]) => {
        if (nodes.length === 0) return;

        const header = document.createElement('div');
        header.className = 'view-group-title';
        header.textContent = `${groupTitle} (${nodes.length})`;
        container.appendChild(header);

        nodes.forEach((node) => {
            const item = document.createElement('div');
            item.className = 'view-item';
            const label = getDisplayViewName(node);
            item.dataset.search = label.toLowerCase();

            const tagClass = groupTitle === '3D Views' ? 'tag-3d' : (groupTitle === 'Drawing Sheets' ? 'tag-sheet' : 'tag-2d');
            const tagText = groupTitle === '3D Views' ? '3D' : (groupTitle === 'Drawing Sheets' ? 'SHEET' : '2D');

            item.innerHTML = `<span class="view-tag ${tagClass}">${tagText}</span><span>${label}</span>`;
            item.addEventListener('click', () => {
                document.querySelectorAll('.view-item').forEach(el => el.classList.remove('active'));
                item.classList.add('active');

                if (window.innerWidth <= 960) {
                    document.getElementById('leftSidebar').classList.add('collapsed');
                }

                if (node.data.role === '3d') loadNodeInto3D(node);
                else loadNodeInto2D(node);
            });

            container.appendChild(item);
        });
    });

    // Search filter
    document.getElementById('txtSearchView').addEventListener('input', (e) => {
        const q = e.target.value.trim().toLowerCase();
        document.querySelectorAll('.view-item').forEach((el) => {
            el.style.display = el.dataset.search.includes(q) ? 'flex' : 'none';
        });
    });
}

// 4. Category Isolation & Structural Focus
function renderCategoryChips() {
    if (!projectData || !projectData.boqByCategory) return;
    const container = document.getElementById('categoryFilterList');
    container.innerHTML = '';

    const allChip = document.createElement('button');
    allChip.className = 'chip active';
    allChip.textContent = 'All Structure';
    allChip.addEventListener('click', () => filterByCategory('ALL', allChip));
    container.appendChild(allChip);

    projectData.boqByCategory.forEach((row) => {
        const chip = document.createElement('button');
        chip.className = 'chip';
        chip.textContent = `${row.Category} (${row.ElementCount})`;
        chip.addEventListener('click', () => filterByCategory(row.Category, chip));
        container.appendChild(chip);
    });
}

function filterByCategory(category, clickedChip = null) {
    activeCategory = category;
    if (clickedChip) {
        document.querySelectorAll('.chip').forEach(c => c.classList.remove('active'));
        clickedChip.classList.add('active');
    }

    if (!viewer3D || !viewer3D.model || !projectData) return;

    if (category === 'ALL') {
        viewer3D.isolate([]);
        viewer3D.fitToView();
        return;
    }

    const dbIds = [];
    for (const el of projectData.elements || []) {
        if (el.category === category && uniqueIdToDbId.has(el.uniqueId)) {
            dbIds.push(uniqueIdToDbId.get(el.uniqueId));
        }
    }

    if (dbIds.length > 0) {
        viewer3D.isolate(dbIds);
        viewer3D.fitToView(dbIds);
    }
}

function toggleStructuralFocus() {
    isStructuralFocusOn = !isStructuralFocusOn;
    const btn = document.getElementById('btnStructuralFocus');
    btn.classList.toggle('active', isStructuralFocusOn);

    if (!viewer3D || !viewer3D.model || !projectData) return;

    if (isStructuralFocusOn) {
        const structDbIds = Array.from(uniqueIdToDbId.values());
        viewer3D.setGhosting(true);
        viewer3D.isolate(structDbIds);
    } else {
        viewer3D.isolate([]);
    }
}

// 5. 3D Rebar Verification Heatmap (TCVN 5574:2018)
function toggleRebarHeatmap() {
    isHeatmapOn = !isHeatmapOn;
    document.getElementById('btnHeatmapToggle').classList.toggle('active', isHeatmapOn);
    document.getElementById('heatmapLegend').classList.toggle('hidden', !isHeatmapOn);

    if (isHeatmapOn) applyRebarHeatmap();
    else if (viewer3D && viewer3D.model) viewer3D.clearThemingColors(viewer3D.model);
}

function applyRebarHeatmap() {
    if (!viewer3D || !viewer3D.model || !projectData) return;

    viewer3D.clearThemingColors(viewer3D.model);
    viewer3D.setGhosting(true);

    const colors = {
        'Optimal': new THREE.Vector4(34 / 255, 197 / 255, 94 / 255, 0.88),
        'High Ratio': new THREE.Vector4(245 / 255, 158 / 255, 11 / 255, 0.90),
        'Failed': new THREE.Vector4(239 / 255, 68 / 255, 68 / 255, 0.92),
        'Not Modeled': new THREE.Vector4(148 / 255, 163 / 255, 184 / 255, 0.25)
    };

    for (const el of projectData.elements || []) {
        const dbId = uniqueIdToDbId.get(el.uniqueId);
        if (dbId === undefined) continue;

        const vec = colors[el.heatmapStatus] || colors['Not Modeled'];
        viewer3D.setThemingColor(dbId, vec, viewer3D.model, true);
    }

    // Update Legend Counters
    const st = projectData.rebarStats || {};
    document.getElementById('legOpt').textContent = st.OptimalCount || 0;
    document.getElementById('legHigh').textContent = st.HighRatioCount || 0;
    document.getElementById('legFail').textContent = st.FailedCount || 0;
    document.getElementById('legNone').textContent = st.NotModeledCount || 0;
}

// 6. Selected Element Inspector
function updateInspector(dbId) {
    const emptyEl = document.getElementById('inspectorEmpty');
    const bodyEl = document.getElementById('inspectorBody');
    const badgeEl = document.getElementById('inspStatusBadge');

    if (!dbId || !dbIdToElement.has(dbId)) {
        emptyEl.classList.remove('hidden');
        bodyEl.classList.add('hidden');
        badgeEl.className = 'status-badge neutral';
        badgeEl.textContent = dbId ? `dbId #${dbId}` : 'No Selection';
        return;
    }

    const el = dbIdToElement.get(dbId);
    emptyEl.classList.add('hidden');
    bodyEl.classList.remove('hidden');

    badgeEl.textContent = el.heatmapStatus || 'Verified';
    badgeEl.className = 'status-badge ' + (
        el.heatmapStatus === 'Optimal' ? 'optimal' :
            el.heatmapStatus === 'High Ratio' ? 'high' :
                el.heatmapStatus === 'Failed' ? 'failed' : 'neutral'
    );

    document.getElementById('inspName').textContent = `${el.typeName} (#${el.elementId})`;
    document.getElementById('inspCatLvl').textContent = `${el.category} • ${el.level}`;
    document.getElementById('inspConc').textContent = `${Number(el.concreteM3).toFixed(3)} m\u00B3`;
    document.getElementById('inspForm').textContent = `${Number(el.formworkM2).toFixed(2)} m\u00B2`;
    document.getElementById('inspRebarKg').textContent = `${Number(el.rebarCB400VKg).toFixed(1)} / ${Number(el.rebarCB240TKg).toFixed(1)} kg`;
    document.getElementById('inspTopSteel').textContent = `${Number(el.asReqTopMm2).toFixed(0)} / ${Number(el.asProvTopMm2).toFixed(0)} mm²`;
    document.getElementById('inspBotSteel').textContent = `${Number(el.asReqBotMm2).toFixed(0)} / ${Number(el.asProvBotMm2).toFixed(0)} mm²`;
    document.getElementById('inspRatio').textContent = `${Number(el.rebarRatioPct).toFixed(2)}% (${el.allowedRange || 'TCVN'})`;
    document.getElementById('inspNote').textContent = el.notes || 'Synced from Revit API.';
}

// 7. BI KPI Cards, Chart.js & Dynamic Cost Estimator
function renderKpiCards() {
    const t = projectData.boqTotals || {};
    document.getElementById('kpiConcrete').textContent = `${Number(t.TotalConcreteM3 || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })} m\u00B3`;
    document.getElementById('kpiFormwork').textContent = `${Number(t.TotalFormworkM2 || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })} m\u00B2`;
    document.getElementById('kpiCb400').textContent = `${Number(t.TotalCB400VKg || 0).toLocaleString('en-US', { minimumFractionDigits: 1 })} kg`;
    document.getElementById('kpiCb240').textContent = `${Number(t.TotalCB240TKg || 0).toLocaleString('en-US', { minimumFractionDigits: 1 })} kg`;
}

function renderCharts() {
    const levels = projectData.boqByLevel || [];
    const labels = levels.map(r => r.Level);
    const concData = levels.map(r => r.ConcreteVolumeM3);
    const rebarTons = levels.map(r => Number((r.TotalRebarKg / 1000).toFixed(2)));

    new Chart(document.getElementById('chartByLevel'), {
        type: 'bar',
        data: {
            labels,
            datasets: [
                {
                    label: 'Concrete B30 (m³)',
                    data: concData,
                    backgroundColor: '#0284c7',
                    borderRadius: 4
                },
                {
                    label: 'Total Rebar (Tons)',
                    data: rebarTons,
                    backgroundColor: '#f59e0b',
                    borderRadius: 4
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { position: 'bottom', labels: { boxWidth: 10, font: { size: 11 } } } },
            scales: {
                x: { ticks: { font: { size: 10 } }, grid: { display: false } },
                y: { ticks: { font: { size: 10 } } }
            }
        }
    });

    const st = projectData.rebarStats || {};
    new Chart(document.getElementById('chartRebarStatus'), {
        type: 'doughnut',
        data: {
            labels: ['Optimal (TCVN)', 'High Ratio', 'Failed', 'Not Modeled'],
            datasets: [{
                data: [st.OptimalCount || 0, st.HighRatioCount || 0, st.FailedCount || 0, st.NotModeledCount || 0],
                backgroundColor: ['#22c55e', '#f59e0b', '#ef4444', '#cbd5e1'],
                borderWidth: 1
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            cutout: '62%',
            plugins: { legend: { position: 'right', labels: { boxWidth: 10, font: { size: 11 } } } }
        }
    });
}

function updateCostEstimator() {
    if (!projectData || !projectData.boqTotals) return;
    const t = projectData.boqTotals;

    const pConc = Number(document.getElementById('priceConc').value) || 0;
    const pForm = Number(document.getElementById('priceForm').value) || 0;
    const pCb400 = Number(document.getElementById('priceCb400').value) || 0;
    const pCb240 = Number(document.getElementById('priceCb240').value) || 0;

    const totalVnd =
        (t.TotalConcreteM3 || 0) * pConc +
        (t.TotalFormworkM2 || 0) * pForm +
        (t.TotalCB400VKg || 0) * pCb400 +
        (t.TotalCB240TKg || 0) * pCb240;

    document.getElementById('lblTotalCost').textContent = `${Math.round(totalVnd).toLocaleString('vi-VN')} VND`;
}

// 8. Layout Switching, Sidebar Toggles & Mobile QR Modal
function setViewportLayout(mode) {
    currentLayout = mode;
    const area = document.getElementById('viewportArea');
    area.classList.remove('layout-3d', 'layout-split', 'layout-2d');
    area.classList.add(`layout-${mode}`);

    document.getElementById('pane2d').classList.toggle('hidden', mode === '3d');
    document.getElementById('syncIndicator').classList.toggle('hidden', mode !== 'split');

    document.querySelectorAll('.seg-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.layout === mode);
    });

    // Resize APS Viewers smoothly after CSS Grid reflow
    setTimeout(() => {
        if (viewer3D) viewer3D.resize();
        if (viewer2D) viewer2D.resize();
    }, 60);
}

function bindUiEvents() {
    document.querySelectorAll('.seg-btn').forEach(btn => {
        btn.addEventListener('click', () => setViewportLayout(btn.dataset.layout));
    });

    document.getElementById('btnStructuralFocus').addEventListener('click', toggleStructuralFocus);
    document.getElementById('btnHeatmapToggle').addEventListener('click', toggleRebarHeatmap);

    document.getElementById('btnShowAll').addEventListener('click', () => {
        const firstChip = document.querySelector('#categoryFilterList .chip');
        filterByCategory('ALL', firstChip);
    });

    document.getElementById('btnToggleLeft').addEventListener('click', () => {
        const left = document.getElementById('leftSidebar');
        const right = document.getElementById('rightSidebar');
        left.classList.toggle('collapsed');
        if (window.innerWidth <= 960 && !left.classList.contains('collapsed')) {
            right.classList.add('collapsed');
        }
        setTimeout(() => { viewer3D?.resize(); viewer2D?.resize(); }, 60);
    });

    document.getElementById('btnToggleRight').addEventListener('click', () => {
        const left = document.getElementById('leftSidebar');
        const right = document.getElementById('rightSidebar');
        right.classList.toggle('collapsed');
        if (window.innerWidth <= 960 && !right.classList.contains('collapsed')) {
            left.classList.add('collapsed');
        }
        setTimeout(() => { viewer3D?.resize(); viewer2D?.resize(); }, 60);
    });

    ['priceConc', 'priceForm', 'priceCb400', 'priceCb240'].forEach(id => {
        document.getElementById(id).addEventListener('input', updateCostEstimator);
    });

    // QR Code Modal
    document.getElementById('btnQrModal').addEventListener('click', () => {
        const url = window.location.href;
        document.getElementById('qrUrlText').textContent = url;
        const box = document.getElementById('qrcodeBox');
        box.innerHTML = '';
        new QRCode(box, { text: url, width: 180, height: 180 });
        document.getElementById('qrModal').classList.remove('hidden');
    });

    document.getElementById('btnCloseQr').addEventListener('click', () => {
        document.getElementById('qrModal').classList.add('hidden');
    });

    // Collapse sidebars automatically on small mobile screens
    if (window.innerWidth <= 960) {
        document.getElementById('leftSidebar').classList.add('collapsed');
        document.getElementById('rightSidebar').classList.add('collapsed');
    }
}