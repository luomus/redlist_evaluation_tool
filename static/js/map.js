/* global L, createGeometryLayers, fetchAllObservationsGeneric, createSharedMap */

// MX_ID is injected by the Flask template as window.MX_ID
const datasetId = window.MX_ID;

if (!datasetId) {
    document.getElementById('status').textContent = 'Virhe: Taksonin tunnistetta ei löydy';
    throw new Error('No taxon MX_ID provided');
}

// Create shared map and helpers
const { map, geometryLayer, stats, updateStatus } = createSharedMap();

// Fetch project name for nicer UI messages
let projectName = `Laji ${datasetId}`;
(async () => {
    try {
        const resp = await fetch(`/api/taxons/${datasetId}`);
        if (resp.ok) {
            const json = await resp.json();
            if (json.success && json.taxon && json.taxon.name) {
                projectName = json.taxon.name;
            }
        }
    } catch (e) {
        // ignore
    }
})();

// Separate Leaflet layers per mode
const hullLayers = { max: null, min: null };

// Layer for grid cells
let gridLayer = null;

// Visual style per mode
const HULL_STYLES = {
    max: { color: '#ff7800', weight: 2, opacity: 0.9, fillColor: '#ff7800', fillOpacity: 0.12 },
    min: { color: '#3388ff', weight: 2, opacity: 0.9, fillColor: '#3388ff', fillOpacity: 0.12, dashArray: '6 4' }
};

// State tracking for whether calculations are up-to-date
const calculationState = {
    aooOutdated: false,
    eooOutdated: false
};

/**
 * Mark a calculation as outdated (needs recalculation)
 * @param {string} type - 'aoo' for occurrence area, 'eoo' for distribution areas, or 'all' for both
 */
window.markCalculationOutdated = function(type = 'all') {
    if (type === 'aoo' || type === 'all') {
        calculationState.aooOutdated = true;
        updateButtonState('aoo');
    }
    if (type === 'eoo' || type === 'all') {
        calculationState.eooOutdated = true;
        updateButtonState('eoo');
    }
};

/**
 * Clear the outdated flag for a calculation
 * @param {string} type - 'aoo' for occurrence area, 'eoo' for distribution areas, or 'all' for both
 */
window.clearCalculationOutdated = function(type = 'all') {
    if (type === 'aoo' || type === 'all') {
        calculationState.aooOutdated = false;
        updateButtonState('aoo');
    }
    if (type === 'eoo' || type === 'all') {
        calculationState.eooOutdated = false;
        updateButtonState('eoo');
    }
};

/**
 * Update button visual state based on outdated flag
 * @param {string} type - 'aoo' or 'eoo'
 */
function updateButtonState(type) {
    const buttonId = type === 'aoo' ? 'genBtn' : 'recalcBtn';
    const btn = document.getElementById(buttonId);
    if (!btn) return;

    const isOutdated = type === 'aoo' ? calculationState.aooOutdated : calculationState.eooOutdated;
    
    if (isOutdated) {
        btn.classList.add('outdated');
        btn.title = type === 'aoo' 
            ? 'Havaintojen muutosten jälkeen laskettu esiintymisalue ei ole enää ajankohtainen' 
            : 'Havaintojen muutosten jälkeen lasketut levinneisyysalueet eivät ole enää ajankohtaisia';
    } else {
        btn.classList.remove('outdated');
        btn.title = '';
    }
}

// Store all features (geometry + properties)
const allFeatures = [];


// Fetch and display one hull mode. Returns the response data or null.
async function fetchAndDisplayHull(mode) {
    const areaEl = document.getElementById(mode === 'max' ? 'areaMax' : 'areaMin');
    try {
        const response = await fetch(`/api/observations/${datasetId}/convex_hull?mode=${mode}`);
        if (!response.ok) {
            if (response.status === 404) {
                if (areaEl) areaEl.textContent = 'Ei laskettu';
                return null;
            }
            throw new Error(`HTTP error! status: ${response.status}`);
        }
        const data = await response.json();
        if (!data.success || !data.geometry) {
            if (areaEl) areaEl.textContent = 'N/A';
            return null;
        }
        // Remove old layer for this mode
        if (hullLayers[mode]) map.removeLayer(hullLayers[mode]);
        const coords = data.geometry.coordinates[0];
        const latLngs = coords.map(c => [c[1], c[0]]);
        hullLayers[mode] = L.polygon(latLngs, HULL_STYLES[mode]).addTo(map);
        hullLayers[mode].bindTooltip(
            mode === 'max' ? `Laaja EOO: ${formatAreaKm2(data.area_km2)} km²`
                           : `Suppea EOO: ${formatAreaKm2(data.area_km2)} km²`
        );
        if (areaEl) areaEl.textContent = `${formatAreaKm2(data.area_km2)} km²`;
        return data;
    } catch (error) {
        console.error(`Error fetching convex hull (${mode}):`, error);
        if (areaEl) areaEl.textContent = 'Virhe';
        return null;
    }
}

// Fetch and display both hulls in parallel, optionally fit map to the max hull
async function fetchAndDisplayConvexHull(fitMap = true) {
    const [maxData] = await Promise.all([
        fetchAndDisplayHull('max'),
        fetchAndDisplayHull('min')
    ]);
    // Fit map to the wider (max) hull
    if (fitMap && hullLayers.max) {
        try {
            const bounds = hullLayers.max.getBounds();
            if (bounds && bounds.isValid()) map.fitBounds(bounds, { padding: [50, 50] });
        } catch (e) { /* ignore */ }
    }
    // Update timestamp from max hull result
    const calEl = document.getElementById('calculated_at');
    if (calEl && maxData && maxData.calculated_at) {
        calEl.textContent = formatIsoTimestamp(maxData.calculated_at);
    }
    // Bring observation layer to front so features stay clickable
    try {
        if (window.sharedGeometryLayer && typeof window.sharedGeometryLayer.bringToFront === 'function') {
            window.sharedGeometryLayer.bringToFront();
        }
    } catch (e) { /* ignore */ }
}

// Fetch and display grid from the backend
async function fetchAndDisplayGrid(fitMap = true) {
    try {
        const response = await fetch(`/api/observations/${datasetId}/grid`);
        if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
        const data = await response.json();

        if (gridLayer) {
            map.removeLayer(gridLayer);
            gridLayer = null;
        }

        const features = data.features || [];
        const polygons = [];

        // Keep grid under observation overlays so point/polygon clicks still work.
        if (!map.getPane('gridPane')) {
            map.createPane('gridPane');
            const gp = map.getPane('gridPane');
            gp.style.zIndex = 350;
        }

        for (const f of features) {
            if (!f.geometry) continue;
            try {
                const coords = f.geometry.coordinates[0];
                const latLngs = coords.map(c => [c[1], c[0]]);
                const poly = L.polygon(latLngs, {
                    pane: 'gridPane',
                    color: '#3388ff',
                    weight: 1,
                    opacity: 0.8,
                    fillColor: '#3388ff',
                    fillOpacity: 0.15
                });
                polygons.push(poly);
            } catch (e) {
                // skip invalid geometry
            }
        }

        if (polygons.length > 0) {
            gridLayer = L.featureGroup(polygons).addTo(map);
            window.sharedGridFeatures = features;

            if (fitMap) {
                try {
                    const bounds = gridLayer.getBounds();
                    if (bounds && bounds.isValid()) map.fitBounds(bounds, { padding: [50, 50] });
                } catch (e) {
                    // ignore
                }
            }
            document.getElementById('cellsCount').textContent = `${polygons.length}`;
            document.getElementById('aooArea').textContent = `${formatAreaKm2(polygons.length * 4)} km²`;
            
            // Update grid creation timestamp
            const aooTimeEl = document.getElementById('aoo_calculated_at');
            if (aooTimeEl && data.created_at) {
                aooTimeEl.textContent = formatIsoTimestamp(data.created_at);
            }
        } else {
            window.sharedGridFeatures = [];
            document.getElementById('cellsCount').textContent = '0';
            document.getElementById('aooArea').textContent = '0 km²';
        }
    } catch (error) {
        console.error('Error fetching grid:', error);
        updateStatus(`Virhe: ${error.message}`);
        document.getElementById('cellsCount').textContent = 'Virhe';
        document.getElementById('aooArea').textContent = 'Virhe';
    }
}

// Calculate/generate grid on the server
async function calculateGrid(fitMap = true) {
    try {
        updateStatus('Generoidaan esiintymisaluetta...');
        const genBtn = document.getElementById('genBtn');
        if (genBtn) {
            genBtn.disabled = true;
            genBtn.style.opacity = '0.6';
            genBtn.style.cursor = 'not-allowed';
        }

        const response = await fetch(`/api/observations/${datasetId}/grid`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' }
        });

        if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
        const data = await response.json();
        if (!data.success) throw new Error(data.error || 'Failed to generate grid');

        window.clearCalculationOutdated('aoo');
        updateStatus('Esiintymisalue luotu!');
        await fetchAndDisplayGrid(fitMap);
    } catch (error) {
        console.error('Error generating grid:', error);
        updateStatus(`Virhe: ${error.message}`);
    } finally {
        const genBtn = document.getElementById('genBtn');
        if (genBtn) {
            genBtn.disabled = false;
            genBtn.style.opacity = '';
            genBtn.style.cursor = '';
        }
    }
}

// Calculate both hull modes on the server in a single request, then display
async function calculateConvexHull(fitMap = true) {
    // Check if we have enough features for convex hull
    if (stats.total < 2) {
        const msg = `Liian vähän havaintoja: laskentaan tarvitaan vähintään 2, sinulla on ${stats.total}`;
        updateStatus(`Virhe: ${msg}`);
        document.getElementById('areaMax').textContent = 'Ei saatavilla';
        document.getElementById('areaMin').textContent = 'Ei saatavilla';
        return;
    }

    updateStatus('Levinneisyysalueen laskenta käynnissä...');
    document.getElementById('areaMax').textContent = 'Lasketaan...';
    document.getElementById('areaMin').textContent = 'Lasketaan...';
    document.getElementById('calculated_at').textContent = 'Lasketaan...';
    const recalcBtn = document.getElementById('recalcBtn');
    if (recalcBtn) {
        recalcBtn.disabled = true;
        recalcBtn.style.opacity = '0.6';
        recalcBtn.style.cursor = 'not-allowed';
    }
    try {
        // Single POST — server computes both modes in one SQL pass
        const res = await fetch(`/api/observations/${datasetId}/convex_hull`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({})
        });
        if (!res.ok) {
            if (res.status === 400) {
                throw new Error('Laskentaan tarvitaan vähintään 2 analyysiin sisällytettyä havaintoa');
            }
            throw new Error(`HTTP ${res.status}`);
        }
        const data = await res.json();
        if (!data.success) {
            // Check for insufficient features error from backend
            if (data.error && data.error.toLowerCase().includes('feature')) {
                throw new Error('Riittämätön määrä havaintoja laskentaan');
            }
            throw new Error(data.error || 'Laskenta epäonnistui');
        }
        window.clearCalculationOutdated('eoo');
        updateStatus('Levinneisyysalueen laskenta onnistui');
        await fetchAndDisplayConvexHull(fitMap);
    } catch (error) {
        console.error('Error calculating convex hull:', error);
        updateStatus(`Virhe: ${error.message}`);
        document.getElementById('areaMax').textContent = 'Virhe';
        document.getElementById('areaMin').textContent = 'Virhe';
    } finally {
        if (recalcBtn) {
            recalcBtn.disabled = false;
            recalcBtn.style.opacity = '';
            recalcBtn.style.cursor = '';
        }
    }
}

// Expose functions for the re-calculate button and external modules
window.createConvexHull = calculateConvexHull;
window.fetchAndDisplayConvexHull = fetchAndDisplayConvexHull;
window.createGrid = calculateGrid;
window.fetchAndDisplayGrid = fetchAndDisplayGrid;

// Collect all features before rendering for optimal performance
const allFeaturesToRender = [];

// Function to load and render observations on the map
function loadObservationsOnMap(fitMap = true) {
    // Use generic fetcher and then fetch hull from backend
    return fetchAllObservationsGeneric(datasetId,
        (feature) => {
            // Just collect features without drawing yet
            allFeaturesToRender.push(feature);
        },
        updateStatus,
        ({ datasetName, total }) => {
            // Now render all features at once
            const nameForStatus = projectName || datasetName || `Laji ${datasetId}`;
            updateStatus(`${nameForStatus}: Näytetään ${allFeaturesToRender.length} havaintoa...`);
            
            const layers = [];
            
            // Create all layers
            allFeaturesToRender.forEach(feature => {
                if (feature.geometry) {
                    allFeatures.push(feature); // Store complete feature with properties
                    try {
                        const layer = createGeometryLayers(feature.geometry, feature.properties || {});
                        if (layer) {
                            if (Array.isArray(layer)) layers.push(...layer);
                            else layers.push(layer);
                            stats.total++;
                        }
                    } catch (err) {
                        console.error('Error creating layer:', err);
                        stats.skipped++;
                    }
                } else {
                    stats.skipped++;
                }
            });
            
            // Add all layers to map in a single operation
            if (layers.length > 0) {
                layers.forEach(layer => geometryLayer.addLayer(layer));
            }
            
            stats.total = total || stats.total;
            
            // Fetch both overlays after observations are loaded.
            fetchAndDisplayGrid(false);
            fetchAndDisplayConvexHull(fitMap);

            const statusMessage = `${nameForStatus}: ${stats.total} havaintoa ladattu` +
                (stats.skipped > 0 ? ` | Skipattu: ${stats.skipped}` : '');

            updateStatus(statusMessage);
            
            // Update observation count in info-panel
            const countEl = document.getElementById('observationCount');
            if (countEl) {
                countEl.textContent = stats.total;
            }
            
            // Sync legend with actual feature exclusion state after all features are loaded
            if (typeof window.syncLegendWithFeatures === 'function') {
                try { window.syncLegendWithFeatures(); } catch (e) { console.warn('Legend sync failed:', e); }
            }
        }
    );
}

// Function to reload observations after new data has been uploaded/imported
async function reloadMapObservations(fitMap = true) {
    updateStatus('Päivitetään karttanäkymä...');
    
    // Reset dataset layers and counts before loading new data
    if (window.datasetLayers) {
        for (const dsId in window.datasetLayers) {
            window.datasetLayers[dsId].count = 0;
            // Clear all layers from this dataset's group
            if (window.datasetLayers[dsId].group) {
                window.datasetLayers[dsId].group.clearLayers();
            }
            // Update count display if it exists
            const safe = 'ds-' + String(dsId || '').replace(/[^a-z0-9_-]/ig, '_');
            const countEl = document.getElementById('legend-count-' + safe);
            if (countEl) countEl.textContent = '0';
        }
    }
    
    // Clear existing geometry layer
    geometryLayer.clearLayers();
    
    // Reset stats and feature arrays
    allFeatures.length = 0;
    allFeaturesToRender.length = 0;
    stats.total = 0;
    stats.skipped = 0;
    const countEl = document.getElementById('observationCount');
    if (countEl) countEl.textContent = '0';
    
    // Clear convex hull layers
    if (hullLayers.max) {
        map.removeLayer(hullLayers.max);
        hullLayers.max = null;
    }
    if (hullLayers.min) {
        map.removeLayer(hullLayers.min);
        hullLayers.min = null;
    }
    
    // Clear grid layer
    if (gridLayer) {
        map.removeLayer(gridLayer);
        gridLayer = null;
    }
    
    // Reload observations
    await loadObservationsOnMap(fitMap);
}

window.reloadMapObservations = reloadMapObservations;

const addPointBtn = document.getElementById('addPointBtn');
let pointPlacementPending = false;

function stopAddingObservation() {
    window._addingObservation = false;
    addPointBtn.textContent = 'Lisää havaintopiste kartalle';
    addPointBtn.setAttribute('aria-pressed', 'false');
    map.getContainer().style.cursor = '';
}

addPointBtn.addEventListener('click', function() {
    if (window._addingObservation) {
        stopAddingObservation();
        return;
    }
    if (window._polygonSelecting || window._conversionActiveObs || window._measuringDistance) {
        window.mapDialogs.notify('Viimeistele tai peruuta keskeneräinen karttatoiminto ensin.');
        return;
    }
    window._addingObservation = true;
    addPointBtn.textContent = 'Peruuta havaintopisteen lisääminen';
    addPointBtn.setAttribute('aria-pressed', 'true');
    map.closePopup();
    map.getContainer().style.cursor = 'crosshair';
});

window.addObservationAt = async function(latlng) {
    if (!window._addingObservation || pointPlacementPending) return;
    pointPlacementPending = true;
    addPointBtn.disabled = true;
    const point = latlng.wrap();
    let saved = false;
    try {
        const confirmed = await window.mapDialogs.confirm(
            `Lisätäänkö havaintopiste sijaintiin ${point.lat.toFixed(5)}, ${point.lng.toFixed(5)}?`
        );
        if (!confirmed) return;

        const response = await fetch(`/api/taxons/${encodeURIComponent(datasetId)}/observations/point`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ lat: point.lat, lng: point.lng })
        });
        const result = await response.json();
        if (!response.ok || !result.success) {
            throw new Error(result.error || response.statusText);
        }
        saved = true;
        stopAddingObservation();
        window.markCalculationOutdated('all');
        await reloadMapObservations(false);
        await window.refreshDatasetLegend();
        await window.loadTaxonHistory(true);
    } catch (error) {
        console.error('Adding observation point failed:', error);
        const message = saved
            ? 'Havaintopiste tallennettiin, mutta näkymän päivitys epäonnistui. Päivitä sivu.'
            : 'Havaintopisteen lisääminen epäonnistui: ' + error.message;
        window.mapDialogs.notify(message);
    } finally {
        pointPlacementPending = false;
        addPointBtn.disabled = false;
    }
};

map.on('click', function(e) {
    if (window._addingObservation) window.addObservationAt(e.latlng);
});

// Start loading data when page loads
loadObservationsOnMap();

// ============================================================================
// MAP VIEW DATA MANAGEMENT - Download/Upload functionality
// ============================================================================

// Helper to escape HTML
function escapeHtml(text) {
    if (!text) return '';
    const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' };
    return text.replace(/[&<>"']/g, c => map[c]);
}

// ============================================================================
// DATA PANEL POPUP FUNCTIONS
// (See data-panel-popups.js for popup management functions)
// ============================================================================

// Helper to show error messages
function showMapError(message) {
    const el = document.getElementById('mapError');
    if (el) {
        el.textContent = message;
        el.style.display = 'block';
        setTimeout(() => { el.style.display = 'none'; }, 4000);
    }
}

// Apply VIRVA filters - sets predefined filter values and adds VIRVA-specific parameters
function applyVirvaFilters() {
    // Set UI filter values (these will be added to URL by fetchDataForMap)
    const timeStartInput = document.getElementById('lajifiTimeStartInput');
    const timeEndInput = document.getElementById('lajifiTimeEndInput');
    const accuracyMaxInput = document.getElementById('lajifiAccuracyMaxInput');
    const individualCountMinInput = document.getElementById('lajifiIndividualCountMinInput');
    
    if (timeStartInput) timeStartInput.value = '1990-01-01';
    if (timeEndInput) timeEndInput.value = '';
    if (accuracyMaxInput) accuracyMaxInput.value = '1000';
    if (individualCountMinInput) individualCountMinInput.value = '0';
    
    // Set VIRVA quality filter checkboxes
    // VIRVA defaults: PROFESSIONAL: EXPERT_VERIFIED,COMMUNITY_VERIFIED,NEUTRAL,UNCERTAIN
    //                 HOBBYIST: EXPERT_VERIFIED,COMMUNITY_VERIFIED,NEUTRAL
    //                 AMATEUR: EXPERT_VERIFIED,COMMUNITY_VERIFIED
    const virvaQualitySelection = {
        'PROFESSIONAL': ['EXPERT_VERIFIED', 'COMMUNITY_VERIFIED', 'NEUTRAL', 'UNCERTAIN'],
        'HOBBYIST': ['EXPERT_VERIFIED', 'COMMUNITY_VERIFIED', 'NEUTRAL'],
        'AMATEUR': ['EXPERT_VERIFIED', 'COMMUNITY_VERIFIED']
    };
    
    // First uncheck all quality checkboxes
    document.querySelectorAll('.lajifi-quality-checkbox').forEach(checkbox => {
        checkbox.checked = false;
    });
    
    // Then check the VIRVA selection
    Object.entries(virvaQualitySelection).forEach(([level, values]) => {
        values.forEach(value => {
            const checkbox = document.querySelector(
                `.lajifi-quality-checkbox[data-level="${level}"][value="${value}"]`
            );
            if (checkbox) checkbox.checked = true;
        });
    });
    
    // Get current URL and parse it
    let url = (document.getElementById('lajifiUrlInput') || {}).value || '';
    
    if (!url.trim()) {
        const progressDiv = document.getElementById('lajifiProgress');
        const progressLog = document.getElementById('lajifiProgressLog');
        if (progressDiv) {
            progressDiv.style.display = 'block';
            progressDiv.classList.add('lajifi-progress-error');
        }
        if (progressLog) {
            progressLog.innerHTML = '';
            addProgressLog('Virhe: Syötä URL-osoite', 'error', progressLog);
        }
        return;
    }
    
    // Remove existing VIRVA parameters that will be overridden
    try {
        const urlObj = new URL(url);
        urlObj.searchParams.delete('time');
        urlObj.searchParams.delete('individualCountMin');
        urlObj.searchParams.delete('coordinateAccuracyMax');
        urlObj.searchParams.delete('collectionAndRecordQuality');
        url = urlObj.toString();
    } catch (err) {
        console.warn('Error parsing URL for VIRVA filter cleanup:', err);
    }
    
    // Update URL input to show what will be used
    const urlInput = document.getElementById('lajifiUrlInput');
    if (urlInput) urlInput.value = url;
    
    // Show success message that filters have been applied
    const progressDiv = document.getElementById('lajifiProgress');
    const progressLog = document.getElementById('lajifiProgressLog');
    if (progressDiv) {
        progressDiv.style.display = 'block';
        progressDiv.classList.remove('lajifi-progress-error');
    }
    if (progressLog) {
        progressLog.innerHTML = '';
        addProgressLog('✓ VIRVA-rajaukset asetettu. Klikkaa "Hae aineistoa" -nappia haun aloittamiseksi.', 'success', progressLog);
    }
}


// Fetch data from Laji.fi URL
async function fetchDataForMap() {
    let url = (document.getElementById('lajifiUrlInput') || {}).value || '';
    if (!url.trim()) { 
        const progressDiv = document.getElementById('lajifiProgress');
        const progressLog = document.getElementById('lajifiProgressLog');
        if (progressDiv) {
            progressDiv.style.display = 'block';
            progressDiv.classList.add('lajifi-progress-error');
        }
        if (progressLog) {
            progressLog.innerHTML = '';
            addProgressLog('Virhe: Syötä URL-osoite', 'error', progressLog);
        }
        return; 
    }

    // Append coordinateAccuracyMax parameter if set
    const accuracyMaxInput = document.getElementById('lajifiAccuracyMaxInput');
    if (accuracyMaxInput && accuracyMaxInput.value) {
        const accuracyMax = parseInt(accuracyMaxInput.value, 10);
        if (!isNaN(accuracyMax) && accuracyMax >= 0) {
            const separator = url.includes('?') ? '&' : '?';
            url += separator + 'coordinateAccuracyMax=' + accuracyMax;
        }
    }

    // Append time parameter if set (using HTML5 date input which returns YYYY-MM-DD format)
    const timeStartInput = document.getElementById('lajifiTimeStartInput');
    const timeEndInput = document.getElementById('lajifiTimeEndInput');
    const startDate = timeStartInput ? timeStartInput.value : '';
    const endDate = timeEndInput ? timeEndInput.value : '';
    
    if (startDate || endDate) {
        // Check if URL already has a time parameter
        const urlObj = new URL(url);
        const existingTimeParam = urlObj.searchParams.get('time');
        
        if (existingTimeParam) {
            // Show warning that filter will override URL dates
            const progressLog = document.getElementById('lajifiProgressLog');
            if (progressLog) {
                addProgressLog('Varoitus: Kaksi asetettua päivämääräfiltteriä. Myös liitetyssä URL-osoitteessa on päivämäärärajaus, joita ei huomioida.', 'warning', progressLog);
            }
            // Remove existing time parameter
            urlObj.searchParams.delete('time');
            url = urlObj.toString();
        }
        
        // Append new time parameter from filter
        const separator = url.includes('?') ? '&' : '?';
        if (startDate && endDate) {
            url += separator + 'time=' + encodeURIComponent(startDate + '/' + endDate);
        } else if (startDate) {
            url += separator + 'time=' + encodeURIComponent(startDate + '/');
        } else {
            url += separator + 'time=' + encodeURIComponent('/' + endDate);
        }
    }

    // Append collectionAndRecordQuality parameter if any checkboxes are checked
    const qualityCheckboxes = document.querySelectorAll('.lajifi-quality-checkbox:checked');
    if (qualityCheckboxes.length > 0) {
        const qualityLevels = {};
        
        // Group selected values by level
        qualityCheckboxes.forEach(checkbox => {
            const level = checkbox.getAttribute('data-level');
            const value = checkbox.value;
            if (!qualityLevels[level]) {
                qualityLevels[level] = [];
            }
            qualityLevels[level].push(value);
        });
        
        // Build the collectionAndRecordQuality parameter
        const qualityParts = [];
        ['PROFESSIONAL', 'HOBBYIST', 'AMATEUR'].forEach(level => {
            if (qualityLevels[level] && qualityLevels[level].length > 0) {
                qualityParts.push(level + ':' + qualityLevels[level].join(','));
            }
        });
        
        if (qualityParts.length > 0) {
            const separator = url.includes('?') ? '&' : '?';
            url += separator + 'collectionAndRecordQuality=' + encodeURIComponent(qualityParts.join(';'));
        }
    }

    const progressDiv = document.getElementById('lajifiProgress');
    const progressLog = document.getElementById('lajifiProgressLog');
    if (progressDiv) {
        progressDiv.style.display = 'block';
        progressDiv.classList.remove('lajifi-progress-error');
    }
    if (progressLog) progressLog.innerHTML = '';

    // Clear any previous error state
    window.currentFetchedData = null;
    const saveSectionBtn = document.querySelector('.btn-lajifi-save');
    if (saveSectionBtn) saveSectionBtn.disabled = false;

    try {
        const individualCountMinInput = document.getElementById('lajifiIndividualCountMinInput');
        const countUrl = new URL(url);
        if (individualCountMinInput && individualCountMinInput.value) {
            const individualCountMin = parseInt(individualCountMinInput.value, 10);
            if (!isNaN(individualCountMin) && individualCountMin >= 0) {
                countUrl.searchParams.set('individualCountMin', individualCountMin);
            }
        }
        if (!countUrl.searchParams.has('individualCountMin')) {
            countUrl.searchParams.set('individualCountMin', '1');
        }
        url = countUrl.toString();
        await window.parseUrl(url, progressLog);
        const saveSection = document.getElementById('lajifiSaveSection');
        if (saveSection) saveSection.style.display = 'block';
    } catch (err) {
        // Mark progress section as error state
        if (progressDiv) progressDiv.classList.add('lajifi-progress-error');
        // Disable save button on error
        if (saveSectionBtn) saveSectionBtn.disabled = true;
        // Clear fetched data to prevent saving
        window.currentFetchedData = null;
        // Add error message directly to progress log
        if (progressLog) {
            addProgressLog('Virhe: ' + err.message, 'error', progressLog);
        }
    }
}

// Generate unique ID for dataset
function generateMapDatasetId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2);
}

// Save fetched data to database
async function saveDataForMap() {
    if (!window.currentFetchedData) {
        const progressDiv = document.getElementById('lajifiProgress');
        const progressLog = document.getElementById('lajifiProgressLog');
        if (progressDiv) {
            progressDiv.style.display = 'block';
            progressDiv.classList.add('lajifi-progress-error');
        }
        if (progressLog) {
            addProgressLog('Virhe: Ei tallennettavaa dataa. Hae data ensin.', 'error', progressLog);
        }
        return;
    }
    const currentApiUrl = window.currentFetchedUrl || '';

    try {
        const resp = await fetch('/api/observations', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                mx_id: datasetId,
                dataset_id: generateMapDatasetId(),
                dataset_name: `Laji.fi: ${new Date().toLocaleString()}`,
                dataset_url: currentApiUrl,
                features: window.currentFetchedData.features
            })
        });
        const result = await resp.json();
        if (result.success) {
            showMapError(`✓ Aineisto tallennettu! ${result.count} havaintoa.`);
            document.getElementById('lajifiUrlInput').value = '';
            const saveSection = document.getElementById('lajifiSaveSection');
            if (saveSection) saveSection.style.display = 'none';
            const progressDiv = document.getElementById('lajifiProgress');
            if (progressDiv) progressDiv.style.display = 'none';
            window.currentFetchedData = null;
            window.currentFetchedUrl = null;
            // Reload observations on the map without refreshing the page
            await reloadMapObservations();
            // Refresh legend after data changes
            if (typeof window.refreshDatasetLegend === 'function') {
                await window.refreshDatasetLegend();
            }
            setTimeout(() => closePopup(), 1500);
        } else {
            const progressDiv = document.getElementById('lajifiProgress');
            const progressLog = document.getElementById('lajifiProgressLog');
            if (progressDiv) {
                progressDiv.style.display = 'block';
                progressDiv.classList.add('lajifi-progress-error');
            }
            if (progressLog) addProgressLog('Virhe: Tallennus epäonnistui - ' + result.error, 'error', progressLog);
        }
    } catch (err) {
        console.error('Error saving data:', err);
        const progressDiv = document.getElementById('lajifiProgress');
        const progressLog = document.getElementById('lajifiProgressLog');
        if (progressDiv) {
            progressDiv.style.display = 'block';
            progressDiv.classList.add('lajifi-progress-error');
        }
        if (progressLog) addProgressLog('Virhe: Tallennus epäonnistui - ' + err.message, 'error', progressLog);
    }    // Refresh legend after data changes
    if (typeof window.refreshDatasetLegend === 'function') {
        await window.refreshDatasetLegend();
    }}

// Upload tabular or spatial file
async function uploadCsvForMap() {
    const fileInput = document.getElementById('csvFileInput');
    const crsInput = document.getElementById('csvCrs');
    const progressDiv = document.getElementById('csvProgress');
    const progressLog = document.getElementById('csvProgressLog');
    const hasFile = fileInput && fileInput.files.length;
    const extension = hasFile ? fileInput.files[0].name.split('.').pop().toLowerCase() : '';
    const isGis = ['gpkg', 'geojson', 'json', 'zip'].includes(extension);
    const gisCrsInputs = document.querySelectorAll('#gisCrsContainer select');
    let missingCrs = !isGis && (!crsInput || !crsInput.value);
    for (const input of gisCrsInputs) {
        if (!input.value) missingCrs = true;
    }
    if (!hasFile || missingCrs) {
        if (progressDiv) {
            progressDiv.style.display = 'block';
            progressDiv.classList.add('csv-progress-error');
        }
        if (progressLog) {
            progressLog.innerHTML = '';
            const message = !hasFile
                ? 'Valitse tiedosto'
                : 'Valitse tiedoston koordinaattijärjestelmä';
            addProgressLog('Virhe: ' + message, 'error', progressLog);
        }
        return;
    }
    const form = new FormData();
    form.append('file', fileInput.files[0]);
    if (isGis) {
        const layerCrs = Object.create(null);
        for (const input of gisCrsInputs) layerCrs[input.dataset.layer] = input.value;
        form.append('layer_crs', JSON.stringify(layerCrs));
    } else {
        form.append('crs', crsInput.value);
    }

    if (progressDiv) {
        progressDiv.style.display = 'block';
        progressDiv.classList.remove('csv-progress-error');
    }
    if (progressLog) progressLog.innerHTML = '<div>Ladataan...</div>';

    try {
        const endpoint = isGis ? 'upload_gis' : (['xlsx', 'xls'].includes(extension) ? 'upload_excel' : 'upload_csv');
        const resp = await fetch(`/api/taxons/${datasetId}/${endpoint}`, {
            method: 'POST',
            body: form
        });
        const result = await resp.json();
        if (result.success) {
            if (progressLog) progressLog.innerHTML += `<div style="color:green;">✓ Ladattu ${result.count} havaintoa</div>`;
            if (progressLog) addProgressLog(`✓ Ladattu ${result.count} havaintoa`, 'success', progressLog);
            if (result.skipped_rows && progressLog) {
                addProgressLog(`Ohitettu ${result.skipped_rows} riviä tai kohdetta: ${result.parse_errors.join('; ')}`, 'error', progressLog);
            }
            if (result.outside_finland_count && progressLog) {
                addProgressLog(
                    `Varoitus: ${result.outside_finland_count} havainnon geometria on kokonaan tai osittain Suomen likimääräisen rajauslaatikon ulkopuolella (esimerkit: ${result.outside_finland_rows.join(', ')}). Tarkista koordinaattijärjestelmä. Havainnot on tallennettu; voit tarvittaessa poistaa aineiston ja ladata sen uudelleen.`,
                    'error', progressLog
                );
            }
            fileInput.value = '';
            crsInput.value = '';
            document.getElementById('gisCrsContainer').replaceChildren();
            document.getElementById('csvPreview').style.display = 'none';
            // Reload observations on the map without refreshing the page
            await reloadMapObservations();
            // Refresh legend after data changes
            if (typeof window.refreshDatasetLegend === 'function') {
                await window.refreshDatasetLegend();
            }
            if (!result.skipped_rows && !result.outside_finland_count) setTimeout(() => closePopup(), 1500);
        } else {
            if (progressDiv) progressDiv.classList.add('csv-progress-error');
            if (result.missing_crs_layers && result.missing_crs_layers.length) {
                const container = document.getElementById('gisCrsContainer');
                container.replaceChildren();
                result.missing_crs_layers.forEach((layer, index) => {
                    const row = document.createElement('p');
                    const label = document.createElement('label');
                    const select = crsInput.cloneNode(true);
                    select.id = `gisCrs-${index}`;
                    select.value = '';
                    select.dataset.layer = layer;
                    label.htmlFor = select.id;
                    label.textContent = `Valitse koordinaattijärjestelmä tasolle ${layer}: `;
                    row.append(label, select);
                    container.appendChild(row);
                });
                if (progressLog) addProgressLog('Valitse puuttuvat koordinaattijärjestelmät ja lataa tiedosto uudelleen.', 'error', progressLog);
            } else if (progressLog) addProgressLog('Virhe: ' + result.error, 'error', progressLog);
        }
    } catch (err) {
        console.error('Upload error:', err);
        if (progressDiv) progressDiv.classList.add('csv-progress-error');
        if (progressLog) addProgressLog('Virhe: Lähetys epäonnistui - ' + err.message, 'error', progressLog);
    }
}

// Delete dataset
async function deleteMapDataset(datasetIdStr) {
    if (!await window.mapDialogs.confirm('Haluatko varmasti poistaa tämän aineiston?')) return;

    try {
        const resp = await fetch(`/api/taxons/${datasetId}/datasets/${datasetIdStr}`, { method: 'DELETE' });
        const result = await resp.json();
        if (result.success) {
            showMapError('✓ Aineisto poistettu');
            
            // Remove dataset from window.datasetLayers to prevent it from reappearing in the legend
            if (window.datasetLayers && window.datasetLayers[datasetIdStr]) {
                delete window.datasetLayers[datasetIdStr];
            }
            
            // Reload observations on the map without refreshing the page
            await reloadMapObservations();
            // Refresh legend after deletion
            if (typeof window.refreshDatasetLegend === 'function') {
                await window.refreshDatasetLegend();
            }
        } else {
            showMapError('Poisto epäonnistui: ' + result.error);
        }
    } catch (err) {
        console.error('Error deleting dataset:', err);
        showMapError('Poisto epäonnistui');
    }
}
