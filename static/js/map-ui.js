/* global L */

// ─────────────────────────────────────────────────────────────────────────
// Map UI interactions: polygon selector, popups, multi-feature handling, basemap switching
// Depends on: map-geometry.js, map-dialogs.js, map-utils.js
// ─────────────────────────────────────────────────────────────────────────

/**
 * Polygon selector and bulk observation controls
 * Adds a small UI control to start polygon selection, finish/cancel drawing
 * and buttons to enable/disable all features at once. Does not require
 * external drawing libraries.
 */
function setupPolygonSelector(map, geometryLayer) {
    let selecting = false;
    let points = [];
    let markersLayer = L.layerGroup().addTo(map);
    let tempLine = L.polyline([], { color: '#3388ff', dashArray: '5,5' }).addTo(map);
    let selectionPolygon = null;
    let selectionPopup = null;
    let startMarker = null;

    const control = L.control({ position: 'topright' });
    control.onAdd = function() {
        const div = L.DomUtil.create('div', 'leaflet-bar polygon-selector-control');
        div.innerHTML = `
            <button id="polySelectBtn" title="Aloita aluevalinta">🔺 Valitse useita aluerajauksella</button>
            <button id="showZeroObservationsBtn" title="Sisällytä piilotetut havainnot, joiden lukumäärä on alle 1">näytä nollahavainnot</button>
        `;
        L.DomEvent.disableClickPropagation(div);
        return div;
    };
    control.addTo(map);

    // Start or cancel drawing
    function clearSelectionDrawing() {
        points = [];
        markersLayer.clearLayers();
        tempLine.setLatLngs([]);
        if (selectionPolygon) {
            map.removeLayer(selectionPolygon);
            selectionPolygon = null;
        }
        if (selectionPopup) {
            map.closePopup(selectionPopup);
            selectionPopup = null;
        }
        if (startMarker) {
            try { map.removeLayer(startMarker); } catch (e) {}
            startMarker = null;
        }
        selecting = false;
        window._polygonSelecting = false;
        const selBtn = document.getElementById('polySelectBtn');
        if (selBtn) selBtn.textContent = '🔺 Valitse useita aluerajauksella';
        map.off('click', onMapClick);
        map.off('dblclick', onMapDblClick);
        try { map.dragging.enable(); if (map.doubleClickZoom) map.doubleClickZoom.enable(); } catch (e) { /* ignore */ }
    }

    // Finish drawing and create selection polygon
    function finishDrawing() {
        if (points.length < 3) {
            window.mapDialogs.notify('Piirrä monikulmio, jossa on vähintään 3 pistettä.');
            return;
        }
        selectionPolygon = L.polygon(points, { color: '#f39c12', weight: 2, fillOpacity: 0.15 }).addTo(map);
        tempLine.setLatLngs([]);
        markersLayer.clearLayers();
        if (startMarker) {
            try { map.removeLayer(startMarker); } catch (e) {}
            startMarker = null;
        }
        selecting = false;
        window._polygonSelecting = false;
        const selBtn = document.getElementById('polySelectBtn');
        if (selBtn) selBtn.textContent = '🔺 Valitse useita aluerajauksella';
        map.off('click', onMapClick);
        map.off('dblclick', onMapDblClick);
        try { map.dragging.enable(); if (map.doubleClickZoom) map.doubleClickZoom.enable(); } catch (e) { /* ignore */ }

        // Show popup with actions
        const center = selectionPolygon.getBounds().getCenter();
        const popupHtml = `<div class="polygon-actions"><button id="disableSelected">Poista valitut käytöstä</button> <button id="enableSelected">Ota valitut käyttöön</button> <button id="convertSelectedPolygons">Muunna alueet pisteiksi</button> <button id="clearSelection">Tyhjennä valinta</button></div>`;
        selectionPopup = L.popup({ maxWidth: 260 }).setLatLng(center).setContent(popupHtml).openOn(map);

        // If the user closes the popup (clicks X or outside), remove the polygon
        map.once('popupclose', function(e) {
            try {
                if (e && e.popup === selectionPopup) {
                    if (selectionPolygon) {
                        map.removeLayer(selectionPolygon);
                        selectionPolygon = null;
                    }
                    selectionPopup = null;
                }
            } catch (err) { /* ignore */ }
        });

        // Attach handlers after popup opens
        setTimeout(() => {
            const disableBtn = document.getElementById('disableSelected');
            const enableBtn = document.getElementById('enableSelected');
            const convertBtn = document.getElementById('convertSelectedPolygons');
            const clearBtn = document.getElementById('clearSelection');
            if (disableBtn) disableBtn.addEventListener('click', () => applyExcludeToSelection(true));
            if (enableBtn) enableBtn.addEventListener('click', () => applyExcludeToSelection(false));
            if (convertBtn) convertBtn.addEventListener('click', convertSelectedPolygonsToPoints);
            if (clearBtn) clearBtn.addEventListener('click', () => { map.closePopup(); if (selectionPolygon) { map.removeLayer(selectionPolygon); selectionPolygon = null; } });
        }, 50);
    }

    // When drawing, click to add points. Clicking near the first point (or double-click) finishes automatically.
    function onMapClick(e) {
        // If click near first point and have 3+ points, finish
        if (points.length > 0) {
            const containerPoint = map.latLngToContainerPoint(e.latlng);
            const firstContainer = map.latLngToContainerPoint(points[0]);
            const dist = containerPoint.distanceTo(firstContainer);
            if (points.length >= 3 && dist < 10) {
                finishDrawing();
                return;
            }
        }

        // Normal add point behavior
        points.push(e.latlng);
        const mkStyle = { radius: 4, color: '#3388ff', fillColor: '#3388ff', fillOpacity: 1 };
        const mk = L.circleMarker(e.latlng, mkStyle).addTo(markersLayer);
        tempLine.addLatLng(e.latlng);

        // If this is the first point, add a standout start marker that is clickable to finish
        if (points.length === 1) {
            try {
                startMarker = L.circleMarker(e.latlng, { radius: 6, color: '#e67e22', fillColor: '#e67e22', fillOpacity: 0.9 }).addTo(map);
                startMarker.on('click', function() { if (points.length >= 3) finishDrawing(); });
                startMarker.bindTooltip('Klikkaa sulkeaksesi alueen', { permanent: false, direction: 'top' });
            } catch (e) {
                startMarker = null;
            }
        }
    }

    function onMapDblClick() {
        if (selecting && points.length >= 3) {
            finishDrawing();
        }
    }

    document.getElementById('polySelectBtn').addEventListener('click', () => {
        if (selecting) {
            // Cancel
            clearSelectionDrawing();
            return;
        }
        if (window._measuringDistance) {
            window.mapDialogs.notify('Lopeta etäisyysmittaus ensin.');
            return;
        }
        if (window._addingObservation) {
            window.mapDialogs.notify('Peruuta havaintopisteen lisääminen ensin.');
            return;
        }
        selecting = true;
        window._polygonSelecting = true;
        points = [];
        markersLayer.clearLayers();
        tempLine.setLatLngs([]);
        const selBtn = document.getElementById('polySelectBtn');
        if (selBtn) selBtn.textContent = '✖ Peruuta';
        map.on('click', onMapClick);
        map.on('dblclick', onMapDblClick);
        try { map.dragging.disable(); if (map.doubleClickZoom) map.doubleClickZoom.disable(); } catch (e) { /* ignore */ }
    });

    document.getElementById('showZeroObservationsBtn').addEventListener('click', async () => {
        const zeroObservationIds = new Set();
        geometryLayer.eachLayer(function(layer) {
            const properties = (layer.feature && layer.feature.properties) || layer.feature || {};
            const rawIndividualCount = properties['unit.interpretations.individualCount'];
            const individualCount = Number(rawIndividualCount);
            const id = properties._db_id || properties.db_id;
            const hasIndividualCount = (typeof rawIndividualCount === 'number' || typeof rawIndividualCount === 'string') && String(rawIndividualCount).trim() !== '';
            const isExcluded = properties.excluded === true || properties.excluded === '1' || properties.excluded === 1;
            if (id && isExcluded && hasIndividualCount && Number.isFinite(individualCount) && individualCount < 1) {
                zeroObservationIds.add(id);
            }
        });

        if (!zeroObservationIds.size) {
            window.mapDialogs.notify('Näytettäviä nollahavaintoja ei löytynyt.');
            return;
        }
        if (!await window.mapDialogs.confirm(`Haluatko sisällyttää ${zeroObservationIds.size} nollahavaintoa?`)) return;

        try {
            const result = await window.setExcludeBatch(Array.from(zeroObservationIds), false);
            window.mapDialogs.notify(`Sisällytetty ${result.processed} nollahavaintoa (${result.failed} epäonnistui).`);
        } catch (e) {
            console.error('Showing zero observations failed', e);
            window.mapDialogs.notify('Nollahavaintojen sisällyttäminen epäonnistui: ' + (e && e.message));
        }
    });

    function getLayersInSelection() {
        if (!selectionPolygon) return [];
        const polyPoints = selectionPolygon.getLatLngs()[0];
        const selected = [];
        geometryLayer.eachLayer(function(layer) {
            try {
                if (layer instanceof L.CircleMarker) {
                    if (window.pointInPolygon(layer.getLatLng(), polyPoints)) selected.push(layer);
                } else {
                    const latlngs = window.flattenLatLngs(layer.getLatLngs && layer.getLatLngs());
                    if (latlngs && latlngs.length) {
                        for (let i = 0; i < latlngs.length; i++) {
                            if (window.pointInPolygon(latlngs[i], polyPoints)) { selected.push(layer); break; }
                        }
                    }
                }
            } catch (e) {
                // ignore non-geo layers
            }
        });
        return selected;
    }

    async function applyExcludeToSelection(exclude) {
        const layers = getLayersInSelection();
        if (!layers.length) { window.mapDialogs.notify('Valinnan sisällä ei löytynyt havaintoja.'); return; }
        const dbIds = [];
        layers.forEach(l => {
            const props = (l.feature && l.feature.properties) || l.feature || {};
            const id = props && (props._db_id || props.db_id);
            if (id) dbIds.push(id);
        });
        if (!dbIds.length) { window.mapDialogs.notify('Valinnassa ei ole tietokantaan tallennettuja havaintoja.'); return; }

        if (!await window.mapDialogs.confirm(`Haluatko ${exclude ? 'piilottaa' : 'sisällyttää'} ${dbIds.length} havaintoa?`)) return;
        try {
            const res = await window.setExcludeBatch(dbIds, exclude);
            map.closePopup();
            if (selectionPolygon) { map.removeLayer(selectionPolygon); selectionPolygon = null; }
            window.mapDialogs.notify(`Käsitelty ${res.processed} havaintoa (${res.failed} epäonnistui).`);
        } catch (e) {
            console.error('Batch exclude encountered an error', e);
            window.mapDialogs.notify('Valinnan käsittely epäonnistui: ' + (e && e.message));
        }
    }

    async function convertSelectedPolygonsToPoints() {
        const polygonIds = new Set();
        getLayersInSelection().forEach(function(layer) {
            const props = (layer.feature && layer.feature.properties) || layer.feature || {};
            const id = props._db_id || props.db_id;
            const geometry = layer.feature && layer.feature.geometry;
            if (id && geometry && (geometry.type === 'Polygon' || geometry.type === 'MultiPolygon')) {
                polygonIds.add(id);
            }
        });

        if (!polygonIds.size) {
            window.mapDialogs.notify('Valinnan sisällä ei löytynyt aluemaisia havaintoja.');
            return;
        }
        const ids = Array.from(polygonIds);
        if (!await window.mapDialogs.confirm(`Haluatko muuntaa ${ids.length} suorakaidetta keskipisteiksi?`)) return;

        try {
            const response = await fetch('/api/observations/convert-polygons-to-points', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ids: ids })
            });
            const result = await response.json().catch(function() { return {}; });
            if (!response.ok || !result.success) {
                throw new Error(result.error || response.statusText);
            }

            map.closePopup();
            if (selectionPolygon) {
                map.removeLayer(selectionPolygon);
                selectionPolygon = null;
            }
            if (typeof window.reloadMapObservations === 'function') {
                await window.reloadMapObservations();
            }
            if (typeof window.markCalculationOutdated === 'function') {
                window.markCalculationOutdated('all');
            }
            window.mapDialogs.notify(`Muunnettu ${result.processed} suorakaidetta niiden keskipisteiksi.`);
        } catch (e) {
            console.error('Bulk polygon conversion failed', e);
            window.mapDialogs.notify('Polygonien muunto epäonnistui: ' + e.message);
        }
    }
}

function setupDistanceMeasurement(map) {
    let measuring = false;
    let points = [];
    let measurementLine = null;
    const markers = L.layerGroup().addTo(map);

    const control = L.control({ position: 'topright' });
    control.onAdd = function() {
        const div = L.DomUtil.create('div', 'leaflet-bar distance-measure-control');
        div.innerHTML = `
            <div class="distance-measure-buttons">
                <button type="button" id="distanceMeasureBtn" aria-pressed="false">📏 Mittaa etäisyyttä</button>
                <button type="button" id="clearDistanceMeasureBtn" title="Poista mittaus" hidden>Tyhjennä</button>
            </div>
            <div id="distanceMeasureStatus" hidden></div>
        `;
        L.DomEvent.disableClickPropagation(div);
        L.DomEvent.disableScrollPropagation(div);
        return div;
    };
    control.addTo(map);

    const button = document.getElementById('distanceMeasureBtn');
    const clearButton = document.getElementById('clearDistanceMeasureBtn');
    const status = document.getElementById('distanceMeasureStatus');

    function formatDistance(meters) {
        if (meters >= 1000) return `${(meters / 1000).toFixed(2)} km`;
        return `${Math.round(meters)} m`;
    }

    function updateMeasurement() {
        let distance = 0;
        for (let i = 1; i < points.length; i++) {
            distance += points[i - 1].distanceTo(points[i]);
        }
        status.textContent = points.length < 2
            ? 'Klikkaa kartalle mittauksen aloituspiste.'
            : `Matka: ${formatDistance(distance)}`;
    }

    function addPoint(e) {
        if (e.originalEvent && e.originalEvent.detail > 1) return;
        points.push(e.latlng);
        clearButton.hidden = false;
        L.circleMarker(e.latlng, {
            radius: 4,
            color: '#064e3b',
            fillColor: '#34d399',
            fillOpacity: 1
        }).addTo(markers);

        if (measurementLine) {
            measurementLine.setLatLngs(points);
        } else {
            measurementLine = L.polyline(points, {
                color: '#059669',
                weight: 3,
                dashArray: '6, 6',
                interactive: false
            }).addTo(map);
        }
        updateMeasurement();
    }

    function clearMeasurement() {
        points = [];
        markers.clearLayers();
        clearButton.hidden = true;
        if (measurementLine) {
            map.removeLayer(measurementLine);
            measurementLine = null;
        }
    }

    function stopMeasurement() {
        measuring = false;
        window._measuringDistance = false;
        map.off('click', addPoint);
        map.off('dblclick', stopMeasurement);
        map.dragging.enable();
        if (map.doubleClickZoom) map.doubleClickZoom.enable();
        map.getContainer().style.cursor = '';
        button.textContent = '📏 Mittaa etäisyyttä';
        button.setAttribute('aria-pressed', 'false');
        status.hidden = points.length === 0;
    }

    clearButton.addEventListener('click', function() {
        clearMeasurement();
        status.hidden = !measuring;
        if (measuring) updateMeasurement();
    });

    button.addEventListener('click', function() {
        if (measuring) {
            stopMeasurement();
            return;
        }
        if (window._polygonSelecting || window._addingObservation || window._conversionActiveObs) {
            window.mapDialogs.notify('Viimeistele tai peruuta keskeneräinen karttatoiminto ensin.');
            return;
        }

        clearMeasurement();
        measuring = true;
        window._measuringDistance = true;
        map.closePopup();
        map.dragging.disable();
        if (map.doubleClickZoom) map.doubleClickZoom.disable();
        map.getContainer().style.cursor = 'crosshair';
        button.textContent = 'Lopeta mittaus';
        button.setAttribute('aria-pressed', 'true');
        status.hidden = false;
        updateMeasurement();
        map.on('click', addPoint);
        map.on('dblclick', stopMeasurement);
    });
}

/**
 * Function to create a popup content from properties
 * opts: optional object; opts.showConvertBtn = true adds a "Convert to point" button (for polygons)
 */
function createPopupContent(properties, opts) {
    let content = '<div class="popup-content">';
    
    // Extract common important fields
    const scientificName = properties['unit.linkings.taxon.scientificName'];
    const locality = properties['gathering.locality'];
    const date = properties['gathering.displayDateTime'];
    const individualCount = properties['unit.interpretations.individualCount'];
    const recordQuality = properties['unit.interpretations.recordQuality'];
    const recordBasis = properties['unit.recordBasis'];
    const unitID = properties['unit.unitId'];
    const coordinateAccuracy = properties['gathering.interpretations.coordinateAccuracy'];
    const collectionID = properties['document.collectionId']
    const team = (() => {
        const props = properties || {};
        // Collect keys like 'gathering.team[0]', 'gathering.team[1]', ...
        const keys = Object.keys(props).filter(k => /^gathering\.team\[\d+\]$/.test(k));
        if (keys.length) {
            return keys
                .map(k => props[k])
                .filter(v => v !== undefined && v !== null && String(v).trim() !== '')
                .join(', ');
        }
        // Fallbacks: single indexed key, or plain 'gathering.team'
        return props['gathering.team[0]'] || props['gathering.team'] || null;
    })();

    if (scientificName) {
        content += `<strong>${window.getObservationFieldLabel('unit.linkings.taxon.scientificName')}:</strong> ${scientificName}<br>`;
    }
    if (locality) {
        const safeLocality = escapePopupHtml(locality);
        content += `<strong>${window.getObservationFieldLabel('gathering.locality')}:</strong> ${safeLocality}<br>`;
    }
    if (date) {
        content += `<strong>${window.getObservationFieldLabel('gathering.displayDateTime')}:</strong> ${date}<br>`;
    }
    if (individualCount) {
        content += `<strong>${window.getObservationFieldLabel('unit.interpretations.individualCount')}:</strong> ${individualCount}<br>`;
    }
    if (recordQuality) {
        content += `<strong>${window.getObservationFieldLabel('unit.interpretations.recordQuality')}:</strong> ${recordQuality}<br>`;
    }
    if (recordBasis) {
        content += `<strong>${window.getObservationFieldLabel('unit.recordBasis')}:</strong> ${recordBasis}<br>`;
    }
    if (unitID) {
        // Make Unit ID a link to a unit page (opens in a new tab)
        content += `<strong>${window.getObservationFieldLabel('unit.unitId')}:</strong> <a href="${unitID}" target="_blank" rel="noopener noreferrer">${unitID}</a><br>`;
    }
    if (team) {
        content += `<strong>${window.getObservationFieldLabel('gathering.team')}:</strong> ${team}<br>`;
    }
    if (coordinateAccuracy) {
        content += `<strong>${window.getObservationFieldLabel('gathering.interpretations.coordinateAccuracy')}:</strong> ${coordinateAccuracy} m<br>`;
    }
    if (collectionID) {
        // Make Collection ID a link to a collection page (opens in a new tab)
        content += `<strong>${window.getObservationFieldLabel('document.collectionId')}:</strong> <a href="${collectionID}" target="_blank" rel="noopener noreferrer">${collectionID}</a><br>`;
    }
    
    // Add Enable / Include button if this feature references a DB record
    // Resolve latest properties from the live layer (if available) to ensure button shows current state
    let resolvedProps = properties || {};
    const dbId = resolvedProps && (resolvedProps['_db_id'] || resolvedProps['db_id']);
    if (dbId && window.sharedGeometryLayer && typeof window.sharedGeometryLayer.eachLayer === 'function') {
        try {
            window.sharedGeometryLayer.eachLayer(function(layer) {
                try {
                    const p = (layer.feature && layer.feature.properties) || layer.feature || {};
                    const layerDbId = p && (p._db_id || p.db_id);
                    if (layerDbId && String(layerDbId) === String(dbId)) {
                        resolvedProps = p;
                    }
                } catch (e) { /* ignore */ }
            });
        } catch (e) { /* ignore */ }
    }
    const isExcluded = resolvedProps && (resolvedProps.excluded === true || resolvedProps.excluded === '1' || resolvedProps.excluded === 1);
    if (dbId) {
        const btnLabel = isExcluded ? 'Sisällytä' : 'Piilota';
        const dataExcluded = isExcluded ? '1' : '0';
        content += `<div class="popup-actions"><button class="exclude-btn" data-db-id="${dbId}" data-excluded="${dataExcluded}" onclick="window.toggleExclude(${dbId}, this)">${btnLabel}</button>`;
        if (resolvedProps._dataset_id === 'manual-map-observations') {
            const localityValue = escapePopupHtml(resolvedProps['gathering.locality'] || '');
            content += ` <button class="delete-manual-point-btn" onclick="window.deleteManualObservation(${dbId}); return false;">Poista lisätty havainto</button>`;
            content += `<div class="manual-observation-label"><label for="manual-locality-${dbId}">Paikan nimi</label><input id="manual-locality-${dbId}" maxlength="255" value="${localityValue}"><button onclick="window.saveManualObservationLocality(${dbId}, this); return false;">Tallenna</button></div>`;
        }
        if (opts && opts.showConvertBtn) {
            content += ` <button class="convert-to-point-btn" onclick="window.startPolygonToPointConversion(${dbId}); return false;">Muunna pisteeksi</button>`;
        }
        if (opts && opts.showMoveBtn && parseFloat(resolvedProps['gathering.interpretations.coordinateAccuracy']) >= 10) {
            content += ` <button class="move-point-btn" onclick="window.startPointMoveConversion(${dbId}); return false;">Siirrä pistettä</button>`;
        }
        if (resolvedProps._has_modified_geometry) {
            content += ` <button class="restore-geometry-btn" onclick="window.restoreOriginalGeometry(${dbId}); return false;">Palauta alkuperäinen geometria</button>`;
        }
        content += `</div>`;
    }

    content += '</div>';
    return content;
}

function escapePopupHtml(value) {
    return String(value).replace(/[&<>"']/g, character => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;'
    })[character]);
}

window.saveManualObservationLocality = async function(observationId, button) {
    const input = button.parentElement.querySelector('input');
    try {
        await window.updateManualObservationLocality(observationId, input.value);
        window.mapDialogs.notify('Paikan nimi tallennettiin.');
    } catch (error) {
        console.error('Saving manual observation locality failed:', error);
        window.mapDialogs.notify('Paikan nimen tallentaminen epäonnistui: ' + error.message);
    }
};

window.deleteManualObservation = async function(observationId, onDeleted) {
    if (!await window.mapDialogs.confirm('Haluatko poistaa tämän kartalle lisätyn havainnon?')) return;
    let deleted = false;
    try {
        const response = await fetch(`/api/taxons/${encodeURIComponent(window.MX_ID)}/observations/${observationId}`, {
            method: 'DELETE'
        });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || response.statusText);
        deleted = true;
        if (typeof window.markCalculationOutdated === 'function') window.markCalculationOutdated('all');
        if (onDeleted) onDeleted();
        if (window.sharedMap) window.sharedMap.closePopup();
        if (typeof window.reloadMapObservations === 'function') await window.reloadMapObservations(false);
        const manualDataset = window.datasetLayers && window.datasetLayers['manual-map-observations'];
        if (manualDataset && manualDataset.count === 0) {
            delete window.datasetLayers['manual-map-observations'];
        }
        if (typeof window.refreshDatasetLegend === 'function') await window.refreshDatasetLegend();
        if (typeof window.loadTaxonHistory === 'function') await window.loadTaxonHistory(true);
        window.mapDialogs.notify('Havainto poistettiin.');
    } catch (error) {
        console.error('Deleting manual observation failed:', error);
        window.mapDialogs.notify(deleted
            ? 'Havainto poistettiin, mutta näkymän päivitys epäonnistui. Päivitä sivu.'
            : 'Havainnon poistaminen epäonnistui: ' + error.message);
    }
};

/**
 * Returns appropriate popup opts based on the layer's geometry type
 */
function getPopupOpts(layer) {
    if (layer instanceof L.CircleMarker) return { showMoveBtn: true };
    if (layer instanceof L.Polygon) return { showConvertBtn: true };
    return {};
}

/**
 * Create popup content for multiple overlapping features
 */
function createMultiFeaturePopup(features) {
    let content = '<div class="multi-feature-popup">';
    content += `<div class="popup-header"><strong>${features.length} havaintoa tässä sijainnissa</strong></div>`;
    content += `<div class="multi-feature-actions"><button onclick="window.applyMultiFeatureExclude(true)">Piilota kaikki analyysista</button> <button onclick="window.applyMultiFeatureExclude(false)">Sisällytä kaikki analyysiin</button> <button onclick="window.convertMultiFeaturePolygonsToPoints()">Muunna polygonit pisteiksi</button></div>`;

    features.forEach((layer, index) => {
        const props = layer.feature.properties || {};
        const scientificName = props['unit.linkings.taxon.scientificName'] || 'Tuntematon laji';
        const date = props['gathering.displayDateTime'] || 'Ei päivämäärää';
        const dbId = props['_db_id'] || props['db_id'];
        const isExcluded = props && (props.excluded === true || props.excluded === '1' || props.excluded === 1);
        
        const excludedClass = isExcluded ? 'excluded-feature' : '';
        
        content += `<div class="feature-item ${excludedClass}" data-feature-index="${index}">`;
        content += `<div class="feature-summary" onclick="window.toggleFeatureDetails(${index}, this)">`;
        content += `<span class="feature-number">${index + 1}.</span> `;
        content += `<span class="feature-name">${scientificName}</span>`;
        content += `<span class="feature-date"> - ${date}</span>`;
        content += `<span class="expand-icon">▼</span>`;
        content += `</div>`;
        
        content += `<div class="feature-details" id="feature-details-${index}" style="display:none;">`;
        content += createPopupContent(props, getPopupOpts(layer)).replace('<div class="popup-content">', '').replace('</div>', '');
        content += `</div>`;
        
        content += `</div>`;
    });
    
    content += '</div>';
    
    // Store features globally for detail toggle
    window._currentMultiFeatures = features;
    
    return content;
}

/**
 * Setup handler for detecting and displaying multiple overlapping features
 */
function setupMultiFeatureHandler(map, geometryLayer) {
    // Returns true if the click point hits the given layer
    function layerContainsClick(layer, clickLatLng, pixelRadius) {
        try {
            if (layer instanceof L.CircleMarker) {
                const clickPoint = map.latLngToContainerPoint(clickLatLng);
                const layerPoint = map.latLngToContainerPoint(layer.getLatLng());
                return clickPoint.distanceTo(layerPoint) < pixelRadius;
            }
            // Check L.Polygon before L.Polyline because Polygon extends Polyline
            if (layer instanceof L.Polygon) {
                const rings = layer.getLatLngs();
                const outerRing = window.flattenLatLngs(rings.length ? rings[0] : rings);
                if (outerRing.length > 0 && window.pointInPolygon(clickLatLng, outerRing)) return true;
                const clickPoint = map.latLngToContainerPoint(clickLatLng);
                const pts = outerRing.map(ll => map.latLngToContainerPoint(ll));
                for (let i = 0; i < pts.length; i++) {
                    if (window.distToSegment(clickPoint, pts[i], pts[(i + 1) % pts.length]) <= layer.options.weight / 2) return true;
                }
                return false;
            }
            if (layer instanceof L.Polyline) {
                const clickPoint = map.latLngToContainerPoint(clickLatLng);
                const pts = window.flattenLatLngs(layer.getLatLngs()).map(ll => map.latLngToContainerPoint(ll));
                for (let i = 0; i < pts.length - 1; i++) {
                    if (window.distToSegment(clickPoint, pts[i], pts[i + 1]) < pixelRadius) return true;
                }
            }
        } catch (e) { /* ignore */ }
        return false;
    }

    geometryLayer.on('click', function(e) {
        if (window._addingObservation) {
            window.addObservationAt(e.latlng);
            L.DomEvent.stopPropagation(e);
            return;
        }
        const clickLatLng = e.latlng;
        const pixelRadius = 10; // pixels

        const nearbyFeatures = [];
        geometryLayer.eachLayer(function(layer) {
            if (!layer.feature) return;
            if (layerContainsClick(layer, clickLatLng, pixelRadius)) {
                nearbyFeatures.push(layer);
            }
        });

        if (nearbyFeatures.length > 1) {
            const popupContent = createMultiFeaturePopup(nearbyFeatures);
            L.popup()
                .setLatLng(clickLatLng)
                .setContent(popupContent)
                .openOn(map);
        } else if (nearbyFeatures.length === 1) {
            const layer = nearbyFeatures[0];
            const popupContent = createPopupContent(layer.feature.properties || {}, getPopupOpts(layer));
            L.popup()
                .setLatLng(clickLatLng)
                .setContent(popupContent)
                .openOn(map);
        }

        L.DomEvent.stopPropagation(e);
    });
}

/**
 * Bulk exclude/include all features currently shown in the multi-feature popup
 */
window.applyMultiFeatureExclude = async function(exclude) {
    const features = window._currentMultiFeatures;
    if (!features || !features.length) return;
    const dbIds = [];
    features.forEach(function(layer) {
        const props = (layer.feature && layer.feature.properties) || {};
        const id = props._db_id || props.db_id;
        if (id) dbIds.push(id);
    });
    if (!dbIds.length) { window.mapDialogs.notify('Valituissa havainnoissa ei ole tietokantaan tallennettuja havaintoja.'); return; }
    if (!await window.mapDialogs.confirm(`Haluatko ${exclude ? 'piilottaa' : 'sisällyttää'} ${dbIds.length} havaintoa?`)) return;
    try {
        const res = await window.setExcludeBatch(dbIds, exclude);
        if (window.sharedMap) window.sharedMap.closePopup();
        window.mapDialogs.notify(`Käsitelty ${res.processed} havaintoa (${res.failed} epäonnistui).`);
    } catch (e) {
        console.error('Multi-feature exclude error', e);
        window.mapDialogs.notify('Käsittely epäonnistui: ' + (e && e.message));
    }
};

/**
 * Restore original geometry for an observation
 */
window.restoreOriginalGeometry = async function(obsId) {
    if (!await window.mapDialogs.confirm('Haluatko palauttaa havainnon alkuperäisen geometrian?')) return;
    try {
        const res = await fetch('/api/observation/' + obsId + '/restore-original-geometry', { method: 'POST' });
        const data = await res.json().catch(function() { return {}; });
        if (!res.ok || !data.success) throw new Error(data.error || res.statusText || 'request-failed');
        if (window.sharedMap) window.sharedMap.closePopup();
        if (data.restored && typeof window.reloadMapObservations === 'function') await window.reloadMapObservations();
        window.mapDialogs.notify(data.restored ? 'Alkuperäinen geometria palautettiin.' : 'Geometria oli jo alkuperäinen.');
    } catch (e) {
        console.error('Original geometry restore error', e);
        window.mapDialogs.notify('Alkuperäisen geometrian palautus epäonnistui: ' + (e && e.message));
    }
};

/**
 * Convert polygon observations currently shown in the multi-feature popup to points.
 */
window.convertMultiFeaturePolygonsToPoints = async function() {
    const features = window._currentMultiFeatures || [];
    const ids = [...new Set(features
        .filter(function(layer) { return layer instanceof L.Polygon; })
        .map(function(layer) {
            const props = (layer.feature && layer.feature.properties) || {};
            return props._db_id || props.db_id;
        })
        .filter(Boolean))];

    if (!ids.length) {
        window.mapDialogs.notify('Valituissa havainnoissa ei ole polygoneja.');
        return;
    }
    if (!await window.mapDialogs.confirm(`Haluatko muuntaa ${ids.length} polygonihavaintoa pisteiksi? Piste sijoitetaan polygonin sisälle.`)) return;

    try {
        const res = await fetch('/api/observations/convert-polygons-to-points', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: ids })
        });
        const data = await res.json().catch(function() { return {}; });
        if (!res.ok || !data.success) {
            throw new Error(data.error || res.statusText || 'request-failed');
        }

        if (window.sharedMap) window.sharedMap.closePopup();
        if (typeof window.reloadMapObservations === 'function') {
            await window.reloadMapObservations();
        }
        window.mapDialogs.notify(`Muunnettu ${data.processed} polygonihavaintoa pisteiksi.`);
    } catch (e) {
        console.error('Multi-feature polygon conversion error', e);
        window.mapDialogs.notify('Muunnos epäonnistui: ' + (e && e.message));
    }
};

/**
 * Toggle feature details in multi-feature popup
 */
window.toggleFeatureDetails = function(index, element) {
    const detailsDiv = document.getElementById(`feature-details-${index}`);
    const expandIcon = element.querySelector('.expand-icon');
    
    if (detailsDiv.style.display === 'none') {
        detailsDiv.style.display = 'block';
        expandIcon.textContent = '▲';
    } else {
        detailsDiv.style.display = 'none';
        expandIcon.textContent = '▼';
    }
};

/**
 * Function to switch basemap
 * References basemap definitions from map-config.js via window.basemaps
 */
window.switchBasemap = function(basemapKey) {
    if (!window.basemaps[basemapKey] || !window.sharedMap) return;
    
    const basemap = window.basemaps[basemapKey];
    
    // Remove existing tile layers
    window.sharedMap.eachLayer(function(layer) {
        if (layer instanceof L.TileLayer) {
            window.sharedMap.removeLayer(layer);
        }
    });
    
    // Add new tile layer
    basemap.tileLayers[0].addTo(window.sharedMap);
    window.currentBasemap = basemapKey;
    
    // Update UI
    document.querySelectorAll('[data-basemap-id]').forEach(el => {
        el.classList.toggle('active', el.getAttribute('data-basemap-id') === basemapKey);
    });
};
