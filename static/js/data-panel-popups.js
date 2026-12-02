// Data Panel Popup Management
// Handles modal popups for file uploads and Laji.fi data fetching

let popupRequestId = 0;
let datasetColumnObserver = null;

/**
 * Toggles the Laji.fi filters accordion visibility
 */
function toggleLajifiFilters() {
    const accordion = document.getElementById('lajifiFiltersAccordion');
    const toggleBtn = document.querySelector('.lajifi-accordion-toggle');
    
    if (accordion) {
        const isOpen = accordion.style.display !== 'none';
        accordion.style.display = isOpen ? 'none' : 'block';
        
        if (toggleBtn) {
            const span = toggleBtn.querySelector('span');
            if (span) {
                span.textContent = isOpen ? '⊕ Lisäsuodattimet' : '⊖ Lisäsuodattimet';
            }
        }
    }
}

/**
 * Clears all Laji.fi filter inputs
 */
function clearLajifiFilters() {
    document.getElementById('lajifiAccuracyMaxInput').value = '';
    document.getElementById('lajifiTimeStartInput').value = '';
    document.getElementById('lajifiTimeEndInput').value = '';
    document.getElementById('lajifiIndividualCountMinInput').value = '';
    
    // Clear all quality checkboxes
    document.querySelectorAll('.lajifi-quality-checkbox').forEach(checkbox => {
        checkbox.checked = false;
    });
}

/**
 * Creates a modal popup window with a title, content, and close button
 * @param {string} title - The title of the popup
 * @param {string} content - The HTML content of the popup body
 * @returns {HTMLElement} The popup body element
 */
function createPopupWindow(title, content) {
    const overlay = document.createElement('div');
    overlay.id = 'popupOverlay';
    
    const popup = document.createElement('div');
    popup.id = 'popupWindow';
    
    const header = document.createElement('div');
    header.className = 'popup-header';
    
    const titleEl = document.createElement('h2');
    titleEl.className = 'popup-title';
    titleEl.textContent = title;
    header.appendChild(titleEl);
    
    const closeBtn = document.createElement('button');
    closeBtn.className = 'popup-close-btn';
    closeBtn.textContent = '✕';
    closeBtn.onclick = () => closePopup();
    header.appendChild(closeBtn);
    
    const body = document.createElement('div');
    body.className = 'popup-body';
    body.innerHTML = content;
    
    popup.appendChild(header);
    popup.appendChild(body);
    overlay.appendChild(popup);
    document.body.appendChild(overlay);
    
    overlay.onclick = (e) => {
        if (e.target === overlay) closePopup();
    };
    
    return body;
}

/**
 * Closes the current popup window
 */
function closePopup() {
    popupRequestId++;
    if (datasetColumnObserver) {
        datasetColumnObserver.disconnect();
        datasetColumnObserver = null;
    }
    const overlay = document.getElementById('popupOverlay');
    if (overlay) overlay.remove();
}

function setDatasetTableState(body, message, className) {
    const state = document.createElement('div');
    state.className = `dataset-table-state ${className}`;
    state.textContent = message;
    body.replaceChildren(state);
}

function formatDatasetTableValue(value) {
    if (value === null || typeof value === 'undefined') return '';

    let formatted = value;
    if (typeof value === 'object') {
        try {
            formatted = JSON.stringify(value);
        } catch (error) {
            formatted = String(value);
        }
    }

    const text = String(formatted);
    return text.length > 500 ? `${text.slice(0, 500)}...` : text;
}

// Store sorting state for dataset tables
const datasetTableSortState = {
    sortBy: null,      // Column index
    sortDir: 'asc'     // 'asc' or 'desc'
};

function toggleDatasetObservationExclude(dbId, btn, tableBody) {
    if (!dbId) return;
    
    try {
        const currentExcluded = btn.getAttribute('data-excluded') === '1';
        const newExcluded = !currentExcluded;
        
        // Call the existing exclude toggle function
        window.setExclude(dbId, newExcluded).then(data => {
            if (!data || !data.success) {
                const errorMsg = data && data.error ? data.error : 'tuntematon virhe';
                alert('Päivitys epäonnistui: ' + errorMsg);
                return;
            }

            // Update button state
            btn.setAttribute('data-excluded', data.excluded ? '1' : '0');
            btn.textContent = data.excluded ? 'Sisällytä' : 'Piilota';
            btn.className = data.excluded ? 'btn-dataset-include' : 'btn-dataset-exclude';
        });
    } catch (e) {
        console.error('Error toggling observation exclude:', e);
        alert('Virhe poiston vaihtamisessa: ' + e.message);
    }
}

function sortDatasetTableColumn(columnIndex, columnName, features, isManual, isLajiDataset, geometryColumnIndex) {
    // Toggle direction if same column is clicked, otherwise reset to ascending
    if (datasetTableSortState.sortBy === columnIndex) {
        datasetTableSortState.sortDir = datasetTableSortState.sortDir === 'asc' ? 'desc' : 'asc';
    } else {
        datasetTableSortState.sortBy = columnIndex;
        datasetTableSortState.sortDir = 'asc';
    }

    // Sort features
    const sorted = [...features].sort((a, b) => {
        let aVal, bVal;

        if (columnIndex === 0) return 0; // Don't sort by action column
        if (!isManual && !isLajiDataset && columnIndex === 1) {
            aVal = a.properties._db_id;
            bVal = b.properties._db_id;
        } else if (columnIndex === geometryColumnIndex) {
            aVal = a.geometry ? a.geometry.type : '';
            bVal = b.geometry ? b.geometry.type : '';
        } else if (isLajiDataset && columnName === 'gathering.team') {
            aVal = window.getObservationTeam(a.properties);
            bVal = window.getObservationTeam(b.properties);
        } else {
            aVal = a.properties[columnName];
            bVal = b.properties[columnName];
        }

        // Handle null/undefined
        if (aVal == null && bVal == null) return 0;
        if (aVal == null) return datasetTableSortState.sortDir === 'asc' ? 1 : -1;
        if (bVal == null) return datasetTableSortState.sortDir === 'asc' ? -1 : 1;

        // Numeric comparison
        if (typeof aVal === 'number' && typeof bVal === 'number') {
            return datasetTableSortState.sortDir === 'asc' ? aVal - bVal : bVal - aVal;
        }

        // String comparison
        const aStr = String(aVal);
        const bStr = String(bVal);
        const cmp = aStr.localeCompare(bStr, 'fi');
        return datasetTableSortState.sortDir === 'asc' ? cmp : -cmp;
    });

    return sorted;
}

function renderDatasetTable(body, datasetName, features, isLajiDataset) {
    if (features.length === 0) {
        setDatasetTableState(body, 'Aineistossa ei ole havaintoja.', 'dataset-table-empty');
        return;
    }

    const internalKeys = new Set(['_db_id', '_dataset_id', '_has_modified_geometry', 'excluded']);
    const columns = new Set();
    features.forEach(feature => {
        Object.keys(feature.properties || {}).forEach(key => {
            if (internalKeys.has(key)) return;
            if (isLajiDataset && /^gathering\.team\[\d+\]$/.test(key)) {
                columns.add('gathering.team');
            } else {
                columns.add(key);
            }
        });
    });

    const isManual = features[0].properties &&
        features[0].properties._dataset_id === 'manual-map-observations';
    const propertyColumns = Array.from(columns).sort((left, right) => left.localeCompare(right, 'fi'));
    if (isManual) {
        const preferred = ['manual.pointNumber', 'gathering.locality'];
        for (const column of preferred) columns.delete(column);
        propertyColumns.splice(0, propertyColumns.length, ...preferred, ...Array.from(columns).sort((a, b) => a.localeCompare(b, 'fi')));
    } else if (isLajiDataset) {
        const preferred = [
            'unit.linkings.taxon.scientificName',
            'gathering.locality',
            'gathering.displayDateTime',
            'unit.notes',
            'gathering.conversions.wgs84WKT',
            'gathering.interpretations.coordinateAccuracy',
            'unit.abundanceString',
            'unit.interpretations.individualCount',
            'unit.abundanceUnit',
            'unit.recordBasis',
            'gathering.team',
            'unit.lifeStage',
            'unit.det',
            'gathering.interpretations.biogeographicalProvinceDisplayname',
            'unit.linkings.taxon.vernacularName',
            'unit.linkings.taxon.vernacularName.fi',
            'unit.interpretations.recordQuality',
            'document.linkings.collectionQuality',
            'unit.unitId',
            'document.documentId',
            'document.collectionId'
        ];
        propertyColumns.sort((left, right) => {
            const leftIndex = preferred.indexOf(left.replace(/\[\d+\]/g, ''));
            const rightIndex = preferred.indexOf(right.replace(/\[\d+\]/g, ''));
            if (leftIndex === -1 && rightIndex === -1) return left.localeCompare(right, 'fi');
            if (leftIndex === -1) return 1;
            if (rightIndex === -1) return -1;
            return leftIndex - rightIndex || left.localeCompare(right, 'fi', { numeric: true });
        });
    }

    const wrapper = document.createElement('div');
    wrapper.className = 'dataset-table-container';
    const table = document.createElement('table');
    table.className = 'dataset-table';
    const head = document.createElement('thead');
    const headerRow = document.createElement('tr');
    
    const columnHeaders = isManual
        ? ['Toiminto', ...propertyColumns]
        : isLajiDataset
            ? ['Toiminto', ...propertyColumns, 'Geometria']
            : ['Toiminto', 'ID', 'Geometria', ...propertyColumns];
    const geometryColumnIndex = isManual ? -1 : isLajiDataset ? columnHeaders.length - 1 : 2;
    const tableBody = document.createElement('tbody');
    const rows = new Map();
    let deletePending = false;
    columnHeaders.forEach((column, colIndex) => {
        const th = document.createElement('th');
        th.className = 'dataset-table-header';
        
        // Make headers clickable (except action column)
        if (colIndex !== 0) {
            th.style.cursor = 'pointer';
            th.onclick = () => {
                const sorted = sortDatasetTableColumn(colIndex, column, features, isManual, isLajiDataset, geometryColumnIndex);
                sorted.forEach(feature => tableBody.appendChild(rows.get(feature)));
                headerRow.querySelectorAll('.dataset-table-sort-arrow').forEach(arrow => arrow.remove());
                const arrow = document.createElement('span');
                arrow.className = 'dataset-table-sort-arrow';
                arrow.textContent = datasetTableSortState.sortDir === 'asc' ? ' ↑' : ' ↓';
                th.appendChild(arrow);
            };
        }
        
        // Add sort indicator if this column is sorted
        const content = document.createElement('span');
        content.textContent = colIndex === 0 || colIndex === geometryColumnIndex || (!isManual && !isLajiDataset && colIndex === 1)
            ? column : window.getObservationFieldLabel(column);
        th.appendChild(content);
        
        if (datasetTableSortState.sortBy === colIndex) {
            const arrow = document.createElement('span');
            arrow.className = 'dataset-table-sort-arrow';
            arrow.textContent = datasetTableSortState.sortDir === 'asc' ? ' ↑' : ' ↓';
            th.appendChild(arrow);
        }
        
        headerRow.appendChild(th);
    });
    head.appendChild(headerRow);
    table.appendChild(head);

    features.forEach(feature => {
        const properties = feature.properties || {};
        const row = document.createElement('tr');
        const dbId = properties._db_id;
        const isExcluded = properties.excluded;
        
        // Create action button cell
        const actionCell = document.createElement('td');
        actionCell.className = 'dataset-table-action-cell';
        const actionBtn = document.createElement('button');
        actionBtn.className = isExcluded ? 'btn-dataset-include' : 'btn-dataset-exclude';
        actionBtn.textContent = isExcluded ? 'Sisällytä' : 'Piilota';
        actionBtn.setAttribute('data-excluded', isExcluded ? '1' : '0');
        actionBtn.setAttribute('data-db-id', dbId);
        actionBtn.onclick = () => toggleDatasetObservationExclude(dbId, actionBtn, tableBody);
        actionCell.appendChild(actionBtn);
        let deleteBtn;
        let localityInput;
        let localitySave;
        if (isManual) {
            deleteBtn = document.createElement('button');
            deleteBtn.type = 'button';
            deleteBtn.className = 'btn-dataset-delete';
            deleteBtn.textContent = 'Poista';
            deleteBtn.setAttribute('aria-label', `Poista piste ${properties['manual.pointNumber']}`);
            deleteBtn.onclick = async () => {
                if (deletePending) return;
                deletePending = true;
                deleteBtn.disabled = true;
                localityInput.disabled = true;
                localitySave.disabled = true;
                try {
                    await window.deleteManualObservation(dbId, () => {
                        const removedNumber = properties['manual.pointNumber'];
                        features.splice(features.indexOf(feature), 1);
                        rows.delete(feature);
                        row.remove();
                        for (const remaining of features) {
                            if (remaining.properties['manual.pointNumber'] > removedNumber) {
                                const number = --remaining.properties['manual.pointNumber'];
                                const remainingRow = rows.get(remaining);
                                remainingRow.children[1].textContent = number;
                                remainingRow.querySelector('.btn-dataset-delete').setAttribute('aria-label', `Poista piste ${number}`);
                                remainingRow.querySelector('.dataset-locality-form input').setAttribute('aria-label', `Paikan nimi, piste ${number}`);
                            }
                        }
                        const title = body.parentElement.querySelector('.popup-title');
                        if (title) title.textContent = `${datasetName} (${features.length})`;
                        if (!features.length) setDatasetTableState(body, 'Aineistossa ei ole havaintoja.', 'dataset-table-empty');
                    });
                } finally {
                    deletePending = false;
                    deleteBtn.disabled = false;
                    localityInput.disabled = false;
                    localitySave.disabled = localityInput.value.trim() === (properties['gathering.locality'] || '');
                }
            };
            actionCell.appendChild(deleteBtn);
        }
        row.appendChild(actionCell);
        
        if (!isManual && !isLajiDataset) {
            for (const value of [dbId, feature.geometry ? feature.geometry.type : '']) {
                const cell = document.createElement('td');
                cell.textContent = formatDatasetTableValue(value);
                row.appendChild(cell);
            }
        }
        propertyColumns.forEach(column => {
            const cell = document.createElement('td');
            if (isManual && column === 'gathering.locality') {
                const form = document.createElement('form');
                form.className = 'dataset-locality-form';
                const input = document.createElement('input');
                localityInput = input;
                input.type = 'text';
                input.maxLength = 255;
                input.value = properties[column] || '';
                input.setAttribute('aria-label', `Paikan nimi, piste ${properties['manual.pointNumber']}`);
                const save = document.createElement('button');
                localitySave = save;
                save.type = 'submit';
                save.textContent = 'Tallenna';
                save.disabled = true;
                input.addEventListener('input', () => {
                    save.disabled = input.value.trim() === (properties[column] || '');
                });
                form.addEventListener('submit', async event => {
                    event.preventDefault();
                    input.disabled = true;
                    save.disabled = true;
                    deleteBtn.disabled = true;
                    try {
                        const locality = await window.updateManualObservationLocality(dbId, input.value);
                        if (locality) properties[column] = locality;
                        else delete properties[column];
                        input.value = locality;
                    } catch (error) {
                        console.error('Saving manual observation locality failed:', error);
                        window.mapDialogs.notify('Paikan nimen tallentaminen epäonnistui: ' + error.message);
                        save.disabled = false;
                    } finally {
                        input.disabled = false;
                        deleteBtn.disabled = false;
                    }
                });
                form.append(input, save);
                cell.appendChild(form);
            } else {
                const value = isLajiDataset && column === 'gathering.team'
                    ? window.getObservationTeam(properties) : properties[column];
                cell.textContent = formatDatasetTableValue(value);
            }
            row.appendChild(cell);
        });
        if (isLajiDataset && !isManual) {
            const cell = document.createElement('td');
            cell.textContent = formatDatasetTableValue(feature.geometry ? feature.geometry.type : '');
            row.appendChild(cell);
        }
        tableBody.appendChild(row);
        rows.set(feature, row);
    });
    table.appendChild(tableBody);
    wrapper.appendChild(table);
    body.replaceChildren(wrapper);

    const firstHeader = headerRow.firstElementChild;
    const updateColumnOffset = () => {
        wrapper.style.setProperty('--dataset-first-column-width', `${firstHeader.getBoundingClientRect().width}px`);
    };
    updateColumnOffset();
    if (datasetColumnObserver) datasetColumnObserver.disconnect();
    datasetColumnObserver = new ResizeObserver(updateColumnOffset);
    datasetColumnObserver.observe(firstHeader);
    
    const title = body.parentElement.querySelector('.popup-title');
    if (title) title.textContent = `${datasetName} (${features.length})`;
}

window.openDatasetTable = async function(datasetId, datasetName, isLajiDataset = false) {
    closePopup();
    // Reset sort state for new table
    datasetTableSortState.sortBy = null;
    datasetTableSortState.sortDir = 'asc';
    
    const body = createPopupWindow(datasetName, '');
    body.parentElement.classList.add('dataset-table-popup');
    const requestId = ++popupRequestId;
    setDatasetTableState(body, 'Ladataan havaintoja...', 'dataset-table-loading');

    try {
        const features = [];
        let page = 1;
        let totalPages = 1;

        do {
            const params = new URLSearchParams({
                dataset_id: datasetId,
                page: String(page),
                per_page: '1000'
            });
            const response = await fetch(`/api/observations/${encodeURIComponent(window.MX_ID)}?${params}`);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);

            const data = await response.json();
            if (requestId !== popupRequestId || !body.isConnected) return;

            features.push(...(data.features || []));
            totalPages = Math.max(1, (data.pagination && data.pagination.pages) || 1);
            page++;
            if (page <= totalPages) {
                setDatasetTableState(body, `Ladataan havaintoja (${page} / ${totalPages})...`, 'dataset-table-loading');
            }
        } while (page <= totalPages);

        if (requestId === popupRequestId && body.isConnected) {
            renderDatasetTable(body, datasetName, features, isLajiDataset);
        }
    } catch (error) {
        if (requestId === popupRequestId && body.isConnected) {
            setDatasetTableState(body, `Aineiston lataaminen epäonnistui: ${error.message}`, 'dataset-table-error');
        }
    }
};

/**
 * Opens the file upload popup with drag-and-drop support
 */
function openCsvUploadPopup() {
    const content = `
        <div class="csv-container">
            <div class="csv-requirements-info">
                <h3>Tiedoston vaatimukset</h3>
                <p><strong>CSV, TSV ja Excel:</strong> Tiedostossa tulee olla joko:</p>
                <ul>
                    <li><strong>WKT-geometria</strong> sarakkeessa nimeltään: <code>wkt</code>, <code>geometry</code>, <code>geom</code>, <code>geom_wkt</code>, <code>wgs84 wkt</code>, <code>wgs84wkt</code>, <code>geometry_wkt</code> tai <code>footprintWKT</code></li>
                    <li><strong>TAI koordinaatit kahdessa sarakkeessa</strong>, jos havainnot ovat pisteitä. Tuetut sarakkeiden nimet:
                        <ul>
                            <li>Pohjoiskoordinaatti / leveysaste: <code>lat</code>, <code>latitude</code>, <code>y</code>, <code>decimalLatitude</code></li>
                            <li>Itäkoordinaatti / pituusaste: <code>lon</code>, <code>lng</code>, <code>longitude</code>, <code>x</code>, <code>decimalLongitude</code></li>
                        </ul>
                    </li>
                </ul>
                <p><strong>Valittavat koordinaattijärjestelmät:</strong> WGS84 (EPSG:4326), ETRS-TM35FIN (EPSG:3067) ja YKJ (EPSG:2393). Valinta koskee CSV-, TSV- ja Excel-tiedostoja sekä GIS-tasoja, joiden koordinaattijärjestelmää ei voida lukea.</p>
                <p><strong>Muodot:</strong> CSV, TSV, Excel (.xlsx, .xls), GeoPackage (.gpkg), GeoJSON (.geojson, .json) tai yksi Shapefile ZIP-tiedostossa (.zip). CSV- ja TSV-tiedostojen erotin tunnistetaan automaattisesti.</p>
                <p><strong>Koodaus (CSV ja TSV):</strong> UTF-8</p>
                <p><strong>Excel:</strong> Ensimmäinen laskentataulukko luetaan. Ensimmäisellä rivillä tulee olla sarakkeiden nimet. Käytä koordinaateissa arvoja, älä kaavoja.</p>
                <p><strong>GIS-tiedostot:</strong> Koordinaattijärjestelmä luetaan tiedostosta. Jos se puuttuu, valitse se erikseen kullekin tasolle. GeoPackagen kaikki paikkatietotasot ladataan. Shapefile-ZIP:n tulee sisältää .shp-, .shx- ja .dbf-tiedostot sekä mielellään .prj-tiedosto.</p>
                <p><strong>Esimerkki:</strong></p>
                <pre style="background-color: #f5f5f5; padding: 8px; border-radius: 4px; font-size: 12px; overflow-x: auto;">lat,lon,nimi,paivays
60.1699,24.9384,Havainto 1,2024-01-15
60.1700,24.9385,Havainto 2,2024-01-16</pre>
            </div>
            <p id="csvCrsContainer" hidden>
                <label for="csvCrs">Tiedoston koordinaattijärjestelmä (pakollinen):</label>
                <select id="csvCrs" required>
                    <option value="">Valitse koordinaattijärjestelmä</option>
                    <option value="EPSG:4326">WGS84 (EPSG:4326)</option>
                    <option value="EPSG:3067">ETRS-TM35FIN (EPSG:3067)</option>
                    <option value="EPSG:2393">YKJ / KKJ yhtenäiskoordinaatisto (EPSG:2393)</option>
                </select>
            </p>
            <div id="gisCrsContainer"></div>
            <div class="csv-drop-zone" id="dropZone" ondrop="handleCsvDrop(event)" ondragover="event.preventDefault();event.target.classList.add('csv-drop-zone--hover')" ondragleave="event.target.classList.remove('csv-drop-zone--hover')">
                <div class="csv-drop-zone-icon">📤</div>
                <p class="csv-drop-zone-text-main">Vedä ja pudota tiedosto tähän</p>
                <p class="csv-drop-zone-text-sub">tai klikkaa valitaksesi tiedoston</p>
                <input type="file" id="csvFileInput" accept=".csv,.tsv,.xlsx,.xls,.gpkg,.geojson,.json,.zip" onchange="handleCsvFileSelect(event)">
            </div>
            <div id="csvPreview">
                <div class="csv-preview-info">
                    <strong id="csvFileName"></strong><br>
                    <small id="csvFileSize"></small>
                </div>
                <button onclick="clearUploadSelection()" class="btn-csv-remove">Poista valinta</button>
                <button onclick="uploadCsvForMap()" class="btn-csv-upload-action">Lataa tiedosto</button>
            </div>
            <div id="csvProgress">
                <p class="csv-progress-label">Edistyminen:</p>
                <div id="csvProgressLog"></div>
            </div>
        </div>
    `;
    createPopupWindow('Lataa tiedosto koneelta', content);
    document.getElementById('dropZone').onclick = () => document.getElementById('csvFileInput').click();
}

/**
 * Handles drag-and-drop for uploaded files
 */
function handleCsvDrop(e) {
    e.preventDefault();
    e.stopPropagation();
    const files = e.dataTransfer.files;
    if (files.length > 0) {
        document.getElementById('csvFileInput').files = files;
        handleCsvFileSelect({ target: { files } });
    }
}

/**
 * Handles file selection and displays file preview
 */
function handleCsvFileSelect(e) {
    const file = e.target.files[0];
    if (file) {
        const extension = file.name.split('.').pop().toLowerCase();
        const isGis = ['gpkg', 'geojson', 'json', 'zip'].includes(extension);
        document.getElementById('csvCrsContainer').hidden = isGis;
        document.getElementById('csvCrs').value = '';
        document.getElementById('gisCrsContainer').replaceChildren();
        document.getElementById('csvProgress').style.display = 'none';
        document.getElementById('csvFileName').textContent = file.name;
        document.getElementById('csvFileSize').textContent = (file.size / 1024).toFixed(2) + ' KB';
        document.getElementById('csvPreview').style.display = 'block';
    }
}

function clearUploadSelection() {
    document.getElementById('csvFileInput').value = '';
    document.getElementById('csvPreview').style.display = 'none';
    document.getElementById('csvCrsContainer').hidden = true;
    document.getElementById('csvCrs').value = '';
    document.getElementById('gisCrsContainer').replaceChildren();
    document.getElementById('csvProgress').style.display = 'none';
}

/**
 * Opens the Laji.fi fetch popup for URL-based data import
 */
function openLajifiPopup(mxCode) {
    const defaultUrl = mxCode ? `https://laji.fi/observation/list?target=${mxCode}` : '';
    const content = `
        <div class="lajifi-container">
            <div class="lajifi-label-group">
                <label class="lajifi-label">
                    Liitä Laji.fi URL-osoite
                    <span class="lajifi-label-hint"> - Avaa laji.fi, rajaa havainnot ja kopioi URL</span>
                </label>
                <input type="text" id="lajifiUrlInput" placeholder="https://laji.fi/observation/list?..." class="lajifi-input" value="${defaultUrl}">
            </div>
            <button onclick="toggleLajifiFilters()" class="lajifi-accordion-toggle">
                <span>⊕ Lisäsuodattimet</span>
            </button>
            <div id="lajifiFiltersAccordion" class="lajifi-accordion-content" style="display: none;">
                <div class="lajifi-label-group">
                    <label class="lajifi-label">
                        Koordinaattien maksimitarkkuus
                        <span class="lajifi-label-hint"> - (Valinnainen)</span>
                    </label>
                    <input type="number" id="lajifiAccuracyMaxInput" placeholder="esim. 10000" class="lajifi-input" min="0" step="100">
                </div>
                <div class="lajifi-label-group" style="margin-top: 16px;">
                    <label class="lajifi-label">
                        Havaintoaika
                        <span class="lajifi-label-hint"> - (Valinnainen)</span>
                    </label>
                    <div style="display: flex; gap: 10px;">
                        <input type="date" id="lajifiTimeStartInput" class="lajifi-input" style="flex: 1;">
                        <input type="date" id="lajifiTimeEndInput" class="lajifi-input" style="flex: 1;">
                    </div>
                </div>
                <div class="lajifi-label-group" style="margin-top: 16px;">
                    <label class="lajifi-label">
                        Yksilömäärä
                        <span class="lajifi-label-hint"> - Oletus on väh. 1. (Valinnainen)</span>
                    </label>
                    <input type="number" id="lajifiIndividualCountMinInput" placeholder="esim. 1" class="lajifi-input" min="0" step="1">
                </div>
                <div class="lajifi-label-group" style="margin-top: 16px;">
                    <label class="lajifi-label">
                        Laadun tarkistus (valitse laadut)
                        <span class="lajifi-label-hint"> - (Valinnainen)</span>
                    </label>
                    <div style="margin-left: 10px; margin-top: 10px;">
                        <div style="margin-bottom: 16px; padding: 12px; background-color: #f0f5fa; border-radius: 4px;">
                            <strong style="font-size: 0.9em; display: block; margin-bottom: 8px;">Ammattilaisaineistot:</strong>
                            <div style="display: flex; flex-wrap: wrap; gap: 12px; margin-top: 8px;">
                                <label><input type="checkbox" class="lajifi-quality-checkbox" data-level="PROFESSIONAL" value="EXPERT_VERIFIED"> Asiantuntijan varmistama</label>
                                <label><input type="checkbox" class="lajifi-quality-checkbox" data-level="PROFESSIONAL" value="COMMUNITY_VERIFIED"> Yhteisön varmistama</label>
                                <label><input type="checkbox" class="lajifi-quality-checkbox" data-level="PROFESSIONAL" value="NEUTRAL"> Ei arvioitu</label>
                                <label><input type="checkbox" class="lajifi-quality-checkbox" data-level="PROFESSIONAL" value="UNCERTAIN"> Epävarma</label>
                                <label><input type="checkbox" class="lajifi-quality-checkbox" data-level="PROFESSIONAL" value="ERRONEOUS"> Virheellinen</label>
                            </div>
                        </div>
                        <div style="margin-bottom: 16px; padding: 12px; background-color: #f5f0fa; border-radius: 4px;">
                            <strong style="font-size: 0.9em; display: block; margin-bottom: 8px;">Asiantuntevat harrastajat:</strong>
                            <div style="display: flex; flex-wrap: wrap; gap: 12px; margin-top: 8px;">
                                <label><input type="checkbox" class="lajifi-quality-checkbox" data-level="HOBBYIST" value="EXPERT_VERIFIED"> Asiantuntijan varmistama</label>
                                <label><input type="checkbox" class="lajifi-quality-checkbox" data-level="HOBBYIST" value="COMMUNITY_VERIFIED"> Yhteisön varmistama</label>
                                <label><input type="checkbox" class="lajifi-quality-checkbox" data-level="HOBBYIST" value="NEUTRAL"> Ei arvioitu</label>
                                <label><input type="checkbox" class="lajifi-quality-checkbox" data-level="HOBBYIST" value="UNCERTAIN"> Epävarma</label>
                                <label><input type="checkbox" class="lajifi-quality-checkbox" data-level="HOBBYIST" value="ERRONEOUS"> Virheellinen</label>
                            </div>
                        </div>
                        <div style="margin-bottom: 0; padding: 12px; background-color: #faf5f0; border-radius: 4px;">
                            <strong style="font-size: 0.9em; display: block; margin-bottom: 8px;">Kansalaishavainnot:</strong>
                            <div style="display: flex; flex-wrap: wrap; gap: 12px; margin-top: 8px;">
                                <label><input type="checkbox" class="lajifi-quality-checkbox" data-level="AMATEUR" value="EXPERT_VERIFIED"> Asiantuntijan varmistama</label>
                                <label><input type="checkbox" class="lajifi-quality-checkbox" data-level="AMATEUR" value="COMMUNITY_VERIFIED"> Yhteisön varmistama</label>
                                <label><input type="checkbox" class="lajifi-quality-checkbox" data-level="AMATEUR" value="NEUTRAL"> Ei arvioitu</label>
                                <label><input type="checkbox" class="lajifi-quality-checkbox" data-level="AMATEUR" value="UNCERTAIN"> Epävarma</label>
                                <label><input type="checkbox" class="lajifi-quality-checkbox" data-level="AMATEUR" value="ERRONEOUS"> Virheellinen</label>
                            </div>
                        </div>
                    </div>
                </div>
                <div style="display: flex; gap: 10px; margin-top: 16px;">
                    <button onclick="applyVirvaFilters()" class="btn-lajifi-fetch" style="flex: 1; background-color: #2c5aa0;">Käytä VIRVA-rajauksia</button>
                    <button onclick="clearLajifiFilters()" class="btn-lajifi-fetch" style="flex: 1; background-color: #666;">Tyhjennä suodattimet</button>
                </div>
            </div>
            <button onclick="fetchDataForMap()" class="btn-lajifi-fetch">Hae aineistoa</button>
            <div id="lajifiProgress">
                <p class="lajifi-progress-label">Edistyminen:</p>
                <div id="lajifiProgressLog"></div>
            </div>
            <div id="lajifiSaveSection">
                <button onclick="saveDataForMap()" class="btn-lajifi-save">Tallenna aineisto</button>
            </div>
        </div>
    `;
    createPopupWindow('Lataa laji.fi:stä', content);
}
