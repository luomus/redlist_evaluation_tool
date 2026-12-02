"""Observation and taxon data API endpoints."""
import csv
import io
import json
import math
import shutil
from datetime import datetime
from functools import partial
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import BadZipFile, ZipFile
from xml.etree.ElementTree import ParseError
import fiona
from fiona.errors import FionaError
from flask import Blueprint, jsonify, request, make_response, current_app
from openpyxl import load_workbook
from openpyxl.utils.exceptions import InvalidFileException
import xlrd
from pyproj import CRS, Transformer
from pyproj.exceptions import ProjError
from sqlalchemy import text, insert
from shapely.errors import GEOSException
from shapely.geometry import Point, shape
from shapely import get_coordinates, wkt as shapely_wkt
from shapely.ops import transform
from models import Observation
from data_loaders.database import Session
from utils.audit import record_audit_event
from utils.helpers import generate_id, guess_delimeter
from utils.taxon_service import get_or_create_taxon
from auth.decorators import login_required
from auth.taxon_access import has_taxon_access, taxon_access_denied as taxon_access_denied
from models import Taxon
from config import USE_AUTHENTICATION

bp = Blueprint('api_observations', __name__, url_prefix='/api')

WKT_COLUMNS = ['wgs84 wkt', 'wkt', 'geometry', 'wgs84wkt', 'geometry_wkt', 'geom', 'geom_wkt', 'footprintwkt']
LAT_COLUMNS = ['lat', 'latitude', 'y', 'decimallatitude']
LON_COLUMNS = ['lon', 'lng', 'longitude', 'x', 'decimallongitude']
SKIP_CSV_KEYS = LAT_COLUMNS + LON_COLUMNS + WKT_COLUMNS
UPLOAD_CRS = {'EPSG:4326', 'EPSG:3067', 'EPSG:2393'}
FINLAND_BOUNDS = (19.0, 59.4, 31.6, 70.1)


def _convert_import_geometry(geometry, transformer):
    if geometry.is_empty:
        raise ValueError("Empty geometry")
    for x, y in get_coordinates(geometry):
        if not math.isfinite(x) or not math.isfinite(y):
            raise ValueError("Non-finite coordinates")
    geometry = transform(partial(transformer.transform, errcheck=True), geometry)
    for x, y in get_coordinates(geometry):
        if not math.isfinite(x) or not math.isfinite(y) or not -180 <= x <= 180 or not -90 <= y <= 90:
            raise ValueError("Coordinates outside WGS84 bounds")
    return geometry


def _outside_finland(geometry):
    minx, miny, maxx, maxy = geometry.bounds
    west, south, east, north = FINLAND_BOUNDS
    return minx < west or miny < south or maxx > east or maxy > north


def _save_uploaded_features(mx_id, dataset_id, dataset_name, features, event_type, details):
    with Session() as db:
        taxon = db.query(Taxon).filter_by(mx_id=mx_id).first()
        if not taxon:
            return False
        current_time = datetime.utcnow()
        observations = []
        for feature in features:
            geom = shape(feature['geometry']).wkt
            properties = feature.get('properties') or {}
            observations.append({
                'taxon_id': taxon.id,
                'dataset_id': str(dataset_id),
                'dataset_name': dataset_name,
                'dataset_url': '',
                'created_at': current_time,
                'properties': properties,
                'excluded': is_zero_observation(properties),
                'geometry': f'SRID=4326;{geom}',
            })
        try:
            for i in range(0, len(observations), 1000):
                db.execute(insert(Observation), observations[i:i + 1000])
            record_audit_event(
                db, taxon_id=taxon.id, event_type=event_type,
                dataset_id=str(dataset_id), dataset_name=dataset_name, details=details,
            )
            db.commit()
        except Exception:
            db.rollback()
            raise
    return True


def _observation_ids_authorized(db, ids):
    if not USE_AUTHENTICATION:
        return True

    taxa = (
        db.query(Taxon.mx_id)
        .join(Observation, Observation.taxon_id == Taxon.id)
        .filter(Observation.id.in_(ids))
        .distinct()
        .all()
    )
    for taxon in taxa:
        if not has_taxon_access(taxon.mx_id):
            return False
    return True


def is_zero_observation(properties):
    count = properties.get('unit.interpretations.individualCount')
    if isinstance(count, bool) or not isinstance(count, (int, float, str)):
        return False
    try:
        count = float(count)
    except (ValueError, OverflowError):
        return False
    return math.isfinite(count) and count < 1


@bp.route('/taxons/<string:mx_id>', methods=['GET'])
@login_required
def get_taxon(mx_id):
    """Return taxon metadata by MX identifier, creating/refreshing it from the laji.fi API if needed."""
    if not has_taxon_access(mx_id):
        return taxon_access_denied()
    with Session() as db:
        taxon = get_or_create_taxon(db, mx_id)
        if not taxon:
            return jsonify({"success": False, "error": "Taxon not found"}), 404
        return jsonify({
            "success": True,
            "taxon": {
                "id": taxon.id,
                "mx_id": taxon.mx_id,
                "name": taxon.name,
                "category": taxon.category,
                "elio_ryhma": taxon.elio_ryhma,
            }
        })


@bp.route('/observations/<string:mx_id>', methods=['GET'])
@login_required
def get_observations(mx_id):
    """Return paginated observations for a taxon."""
    if not has_taxon_access(mx_id):
        return taxon_access_denied()
    try:
        page = request.args.get('page', 1, type=int)
        per_page = min(int(request.args.get('per_page', 1000)), 1000)
        dataset_id = request.args.get('dataset_id')

        with Session() as db:
            taxon = db.query(Taxon).filter_by(mx_id=mx_id).first()
            if not taxon:
                return jsonify({"success": False, "error": "Taxon not found"}), 404

            offset = (page - 1) * per_page
            dataset_filter = " AND dataset_id = :dataset_id" if dataset_id else ""
            query = text("""
                SELECT
                    id, dataset_id, dataset_name, dataset_url, created_at, excluded, properties,
                    ST_AsGeoJSON(geometry) as geometry_json,
                    ROW_NUMBER() OVER (PARTITION BY dataset_id ORDER BY id) as dataset_position,
                    CASE WHEN original_geometry IS NOT NULL
                              AND NOT ST_Equals(geometry, original_geometry)
                         THEN true ELSE false END as has_modified_geometry,
                    COUNT(*) OVER() as total_count
                FROM observations
                WHERE taxon_id = :taxon_id{dataset_filter}
                ORDER BY id
                LIMIT :limit OFFSET :offset
            """.format(dataset_filter=dataset_filter))
            query_params = {'taxon_id': taxon.id, 'limit': per_page, 'offset': offset}
            if dataset_id:
                query_params['dataset_id'] = dataset_id
            results = db.execute(query, query_params).fetchall()

        if not results:
            return jsonify({
                "type": "FeatureCollection",
                "features": [],
                "mx_id": mx_id,
                "pagination": {"page": page, "per_page": per_page, "total": 0, "pages": 0}
            })

        total = results[0].total_count
        features = []
        for row in results:
            props = dict(row.properties or {})
            props['_db_id'] = row.id
            props['_dataset_id'] = row.dataset_id
            props['_has_modified_geometry'] = row.has_modified_geometry
            props['excluded'] = row.excluded
            if row.dataset_id == 'manual-map-observations':
                props['manual.pointNumber'] = row.dataset_position
                geometry = json.loads(row.geometry_json) if row.geometry_json else None
                if geometry and geometry.get('type') == 'Point':
                    props['manual.latitude'] = geometry['coordinates'][1]
                    props['manual.longitude'] = geometry['coordinates'][0]
            features.append({
                "type": "Feature",
                "properties": props,
                "geometry": json.loads(row.geometry_json) if row.geometry_json else None
            })

        total_pages = (total + per_page - 1) // per_page
        return jsonify({
            "type": "FeatureCollection",
            "features": features,
            "dataset_name": results[0].dataset_name if hasattr(results[0], 'dataset_name') else None,
            "mx_id": mx_id,
            "pagination": {"page": page, "per_page": per_page, "total": total, "pages": total_pages}
        })
    except Exception as e:
        print(f"Failed to get observations: {str(e)}", exc_info=True)
        return jsonify({"success": False, "error": str(e)}), 500


@bp.route('/observations', methods=['POST'])
@login_required
def save_observations():
    """Save a batch of GeoJSON features as observations for a taxon."""
    try:
        data = request.json
        mx_id = data.get('mx_id')
        dataset_id = data.get('dataset_id')
        dataset_name = data.get('dataset_name')
        dataset_url = data.get('dataset_url', '')
        features = data.get('features', [])

        if not mx_id:
            return jsonify({"success": False, "error": "mx_id is required"}), 400
        if not has_taxon_access(mx_id):
            return taxon_access_denied()
        if not features:
            return jsonify({"success": False, "error": "No features provided"}), 400

        with Session() as db:
            taxon = db.query(Taxon).filter_by(mx_id=mx_id).first()
            if not taxon:
                return jsonify({"success": False, "error": "Taxon not found"}), 404

            current_time = datetime.utcnow()
            chunk_size = 1000
            total_inserted = 0
            try:
                for i in range(0, len(features), chunk_size):
                    chunk = features[i:i + chunk_size]
                    rows = []
                    for feature in chunk:
                        geom = None
                        if feature.get('geometry'):
                            geom = shape(feature['geometry']).wkt
                        properties = feature.get('properties') or {}
                        rows.append({
                            'taxon_id': taxon.id,
                            'dataset_id': dataset_id,
                            'dataset_name': dataset_name,
                            'dataset_url': dataset_url,
                            'created_at': current_time,
                            'properties': properties,
                            'excluded': is_zero_observation(properties),
                            'geometry': (f'SRID=4326;{geom}' if geom else None)
                        })
                    if rows:
                        db.execute(insert(Observation), rows)
                        total_inserted += len(rows)
                record_audit_event(
                    db,
                    taxon_id=taxon.id,
                    event_type='dataset_imported',
                    dataset_id=dataset_id,
                    dataset_name=dataset_name,
                )
                db.commit()
                return jsonify({"success": True, "count": total_inserted})
            except Exception as e:
                db.rollback()
                raise e
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@bp.route('/taxons/<string:mx_id>/observations/point', methods=['POST'])
@login_required
def add_point_observation(mx_id):
    """Add a manually placed point observation."""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"success": False, "error": "A JSON object is required"}), 400
    lat = data.get('lat')
    lng = data.get('lng')
    if (isinstance(lat, bool) or isinstance(lng, bool)
            or not isinstance(lat, (int, float)) or not isinstance(lng, (int, float))
            or not -90 <= lat <= 90 or not -180 <= lng <= 180):
        return jsonify({"success": False, "error": "Invalid coordinates"}), 400
    if not has_taxon_access(mx_id):
        return taxon_access_denied()

    try:
        with Session() as db:
            taxon = db.query(Taxon).filter_by(mx_id=mx_id).first()
            if not taxon:
                return jsonify({"success": False, "error": "Taxon not found"}), 404

            dataset_id = 'manual-map-observations'
            dataset_name = 'Kartalle lisätyt havainnot'
            properties = {}
            locality = data.get('locality', '')
            if not isinstance(locality, str) or len(locality) > 255:
                return jsonify({"success": False, "error": "Paikan nimi saa olla enintään 255 merkkiä"}), 400
            if locality.strip():
                properties['gathering.locality'] = locality.strip()
            observation = Observation(
                taxon_id=taxon.id,
                dataset_id=dataset_id,
                dataset_name=dataset_name,
                dataset_url='',
                properties=properties,
                geometry=f'SRID=4326;POINT({lng} {lat})',
            )
            db.add(observation)
            record_audit_event(
                db,
                taxon_id=taxon.id,
                event_type='point_added',
                dataset_id=dataset_id,
                dataset_name=dataset_name,
            )
            db.commit()
        return jsonify({"success": True}), 201
    except Exception:
        current_app.logger.exception("Failed to add point observation")
        return jsonify({"success": False, "error": "Failed to add point observation"}), 500


@bp.route('/taxons/<string:mx_id>/observations/<int:observation_id>', methods=['PATCH', 'DELETE'])
@login_required
def manage_manual_point_observation(mx_id, observation_id):
    """Update a manual point's locality or delete the point."""
    if not has_taxon_access(mx_id):
        return taxon_access_denied()
    try:
        with Session() as db:
            taxon = db.query(Taxon).filter_by(mx_id=mx_id).first()
            if not taxon:
                return jsonify({"success": False, "error": "Taxon not found"}), 404

            observation = db.query(Observation).filter_by(
                id=observation_id,
                taxon_id=taxon.id,
                dataset_id='manual-map-observations',
            ).first()
            if not observation:
                return jsonify({"success": False, "error": "Manually added observation not found"}), 404

            if request.method == 'DELETE':
                db.delete(observation)
                record_audit_event(
                    db,
                    taxon_id=taxon.id,
                    event_type='point_deleted',
                    dataset_id=observation.dataset_id,
                    dataset_name=observation.dataset_name,
                )
                db.commit()
                return jsonify({"success": True})

            data = request.get_json(silent=True)
            if not isinstance(data, dict):
                return jsonify({"success": False, "error": "A JSON object is required"}), 400
            locality = data.get('locality', '')
            if not isinstance(locality, str) or len(locality) > 255:
                return jsonify({"success": False, "error": "Paikan nimi saa olla enintään 255 merkkiä"}), 400
            properties = dict(observation.properties or {})
            if locality.strip():
                properties['gathering.locality'] = locality.strip()
            else:
                properties.pop('gathering.locality', None)
            observation.properties = properties
            db.commit()
            return jsonify({"success": True})
    except Exception:
        current_app.logger.exception("Failed to manage manually added observation")
        return jsonify({"success": False, "error": "Failed to manage manually added observation"}), 500


@bp.route('/taxons/<string:mx_id>/upload_csv', methods=['POST'])
@bp.route('/taxons/<string:mx_id>/upload_excel', methods=['POST'])
@login_required
def upload_csv(mx_id):
    """Upload CSV, TSV or Excel observations for the taxon."""
    if not has_taxon_access(mx_id):
        return taxon_access_denied()
    try:
        if 'file' not in request.files:
            return jsonify({"success": False, "error": "No file provided"}), 400
        f = request.files.get('file')
        if not f or f.filename == '':
            return jsonify({"success": False, "error": "Empty file"}), 400

        source_crs = request.form.get('crs')
        if source_crs not in UPLOAD_CRS:
            return jsonify({"success": False, "error": "Select a supported coordinate reference system"}), 400
        transformer = Transformer.from_crs(source_crs, 'EPSG:4326', always_xy=True)

        dataset_name = request.form.get('dataset_name') or request.form.get('dataset') or f.filename
        dataset_id = request.form.get('dataset_id') or str(generate_id())

        extension = Path(f.filename).suffix.lower()
        is_excel = extension in ('.xlsx', '.xls')
        if request.path.endswith('/upload_excel') and not is_excel:
            return jsonify({"success": False, "error": "Expected an .xlsx or .xls file"}), 400

        if is_excel:
            output = io.StringIO()
            writer = csv.writer(output)
            try:
                if extension == '.xlsx':
                    workbook = load_workbook(f.stream, read_only=True, data_only=True)
                    try:
                        if not workbook.worksheets:
                            raise ValueError("Workbook has no worksheets")
                        for values in workbook.worksheets[0].iter_rows(values_only=True):
                            writer.writerow(values)
                    finally:
                        workbook.close()
                else:
                    with xlrd.open_workbook(file_contents=f.read(), on_demand=True) as workbook:
                        if not workbook.nsheets:
                            raise ValueError("Workbook has no worksheets")
                        worksheet = workbook.sheet_by_index(0)
                        for row_index in range(worksheet.nrows):
                            values = []
                            for cell in worksheet.row(row_index):
                                value = cell.value
                                if cell.ctype == xlrd.XL_CELL_DATE:
                                    value = xlrd.xldate_as_datetime(value, workbook.datemode)
                                values.append(value)
                            writer.writerow(values)
            except (BadZipFile, InvalidFileException, ParseError, xlrd.XLRDError, ValueError, KeyError, OSError) as e:
                current_app.logger.warning("Invalid Excel upload: %s", e)
                return jsonify({"success": False, "error": f"Invalid Excel file: {e}"}), 400
            content = output.getvalue()
        else:
            content = f.stream.read().decode('utf-8', errors='replace')
        
        # Remove BOM if present
        if content.startswith('\ufeff'):
            content = content[1:]
        
        delimiter = ',' if is_excel else guess_delimeter(content)
        
        print(f"Detected CSV delimiter: {repr(delimiter)}")
        reader = csv.DictReader(io.StringIO(content), delimiter=delimiter)

        if reader.fieldnames:
            print(f"CSV columns found: {reader.fieldnames}")

        features = []
        row_num = 1
        parse_errors = []
        outside_finland_rows = []
        for row in reader:
            row_num += 1
            wkt_str = None
            wkt_col_name = None
            for k, v in (row or {}).items():
                if k is None or v is None:
                    continue
                if k.strip().lower() in WKT_COLUMNS and v:
                    wkt_str = v.strip()
                    wkt_col_name = k
                    break

            lat = lon = None
            for k, v in (row or {}).items():
                if k is None:
                    continue
                kl = k.strip().lower()
                if kl in LAT_COLUMNS and v:
                    lat = v
                if kl in LON_COLUMNS and v:
                    lon = v

            geom_obj = None
            wkt_error = None
            if wkt_str:
                try:
                    geom_obj = shapely_wkt.loads(wkt_str)
                except Exception as e:
                    wkt_error = str(e)
                    print(f"Row {row_num}: WKT parsing failed for column '{wkt_col_name}': {wkt_error}")

            if geom_obj is None:
                if wkt_str and wkt_error:
                    parse_errors.append(f"Row {row_num}: WKT parsing error: {wkt_error}")
                    continue
                
                try:
                    latf = float(lat) if lat is not None else None
                    lonf = float(lon) if lon is not None else None
                except (ValueError, TypeError) as e:
                    parse_errors.append(f"Row {row_num}: Invalid lat/lon values (lat={lat}, lon={lon})")
                    continue
                
                if latf is None or lonf is None:
                    parse_errors.append(f"Row {row_num}: Missing coordinates (lat={lat}, lon={lon})")
                    continue
                geom_obj = Point(lonf, latf)

            try:
                geom_obj = _convert_import_geometry(geom_obj, transformer)
            except (ProjError, ValueError, OverflowError) as e:
                parse_errors.append(f"Row {row_num}: Invalid coordinates for {source_crs}: {e}")
                continue
            feature_geometry = geom_obj.__geo_interface__

            if _outside_finland(geom_obj):
                outside_finland_rows.append(row_num)

            props = {k: v for k, v in (row or {}).items()
                     if k is not None and k.strip().lower() not in SKIP_CSV_KEYS}
            features.append({"type": "Feature", "properties": props, "geometry": feature_geometry})

        if not features:
            error_msg = f"No valid rows with coordinates found in {'Excel file' if is_excel else 'CSV'}"
            if reader.fieldnames:
                error_msg += f". Columns found: {', '.join(reader.fieldnames)}"
            if parse_errors:
                error_msg += f". First errors: {'; '.join(parse_errors[:3])}"
            print(f"CSV upload failed: {error_msg}")
            return jsonify({"success": False, "error": error_msg}), 400

        details = {
            'filename': f.filename,
            'source_crs': source_crs,
            'accepted_rows': len(features),
            'skipped_rows': len(parse_errors),
        }
        if not _save_uploaded_features(mx_id, dataset_id, dataset_name, features,
                                       'excel_imported' if is_excel else 'csv_imported', details):
            return jsonify({"success": False, "error": "Taxon not found"}), 404
        return jsonify({
            "success": True,
            "count": len(features),
            "dataset_id": str(dataset_id),
            "skipped_rows": len(parse_errors),
            "parse_errors": parse_errors[:3],
            "outside_finland_count": len(outside_finland_rows),
            "outside_finland_rows": outside_finland_rows[:3],
        })
    except Exception as e:
        current_app.logger.exception("Failed to upload observations")
        return jsonify({"success": False, "error": str(e)}), 500


def _extract_shapefile(archive_path, directory):
    with ZipFile(archive_path) as archive:
        members = {}
        shapefiles = []
        for member in archive.infolist():
            if member.is_dir():
                continue
            name = member.filename.casefold()
            if name in members:
                raise ValueError("ZIP contains duplicate filenames")
            members[name] = member
            if name.endswith('.shp'):
                shapefiles.append(name)
        if len(shapefiles) != 1:
            raise ValueError("ZIP must contain exactly one Shapefile")
        base = shapefiles[0][:-4]
        selected = []
        for suffix in ('.shp', '.shx', '.dbf', '.prj', '.cpg'):
            member = members.get(base + suffix)
            if member:
                selected.append((suffix, member))
            elif suffix in ('.shp', '.shx', '.dbf'):
                raise ValueError(f"Shapefile is missing {suffix}")
        size = sum(member.file_size for _, member in selected)
        if size > (current_app.config.get('MAX_CONTENT_LENGTH') or 100 * 1024 * 1024):
            raise ValueError("Uncompressed Shapefile is too large")
        for suffix, member in selected:
            with archive.open(member) as source, (directory / ('layer' + suffix)).open('wb') as target:
                shutil.copyfileobj(source, target)
    return directory / 'layer.shp'


def _geojson_features(path):
    with path.open(encoding='utf-8-sig') as file:
        data = json.load(file)
    if not isinstance(data, dict):
        raise ValueError("Invalid GeoJSON object")
    if data.get('type') == 'FeatureCollection':
        features = data.get('features')
        if not isinstance(features, list):
            raise ValueError("Invalid GeoJSON feature collection")
        return features
    if data.get('type') == 'Feature':
        return [data]
    if data.get('type') in ('Point', 'MultiPoint', 'LineString', 'MultiLineString',
                            'Polygon', 'MultiPolygon', 'GeometryCollection'):
        return [{'type': 'Feature', 'geometry': data, 'properties': {}}]
    raise ValueError("Invalid GeoJSON type")


@bp.route('/taxons/<string:mx_id>/upload_gis', methods=['POST'])
@login_required
def upload_gis(mx_id):
    """Upload spatial layers using their CRS metadata, or a CRS selected for missing metadata."""
    if not has_taxon_access(mx_id):
        return taxon_access_denied()
    f = request.files.get('file')
    if not f or not f.filename:
        return jsonify({"success": False, "error": "No file provided"}), 400
    extension = Path(f.filename).suffix.lower()
    drivers = {'.gpkg': 'GPKG', '.geojson': 'GeoJSON', '.json': 'GeoJSON', '.zip': 'ESRI Shapefile'}
    if extension not in drivers:
        return jsonify({"success": False, "error": "Unsupported GIS file format"}), 400
    try:
        layer_crs = json.loads(request.form.get('layer_crs', '{}'))
        if not isinstance(layer_crs, dict):
            raise ValueError("Invalid layer CRS selections")
        for value in layer_crs.values():
            if not isinstance(value, str) or value not in UPLOAD_CRS:
                raise ValueError("Invalid layer CRS selection")

        with TemporaryDirectory() as temp_dir:
            directory = Path(temp_dir)
            path = directory / ('upload' + extension)
            f.save(path)
            if extension == '.zip':
                path = _extract_shapefile(path, directory)
            driver = drivers[extension]
            geojson_features = _geojson_features(path) if driver == 'GeoJSON' else None
            layers = fiona.listlayers(path)
            spatial_layers = []
            missing_crs = []
            transformers = {}
            source_crs = {}
            for layer in layers:
                with fiona.open(path, layer=layer, enabled_drivers=[driver]) as source:
                    if source.driver != driver:
                        raise ValueError("File content does not match the selected format")
                    if source.schema['geometry'] in (None, 'None'):
                        continue
                    spatial_layers.append(layer)
                    crs = None
                    transformer = None
                    if source.crs_wkt:
                        try:
                            candidate = CRS.from_wkt(source.crs_wkt)
                            if (candidate.is_geographic or candidate.is_projected) and not candidate.name.lower().startswith('undefined '):
                                transformer = Transformer.from_crs(candidate, 'EPSG:4326', always_xy=True)
                                crs = candidate
                        except ProjError:
                            pass
                    if crs is None:
                        if layer not in layer_crs:
                            missing_crs.append(layer)
                            continue
                        crs = CRS.from_user_input(layer_crs[layer])
                        transformer = Transformer.from_crs(crs, 'EPSG:4326', always_xy=True)
                    transformers[layer] = transformer
                    source_crs[layer] = crs.to_string()
            if not spatial_layers:
                raise ValueError("File contains no spatial layers")
            if missing_crs:
                return jsonify({
                    "success": False,
                    "error": "Coordinate reference system missing or unusable",
                    "missing_crs_layers": missing_crs,
                }), 400

            features = []
            parse_errors = []
            outside_finland_rows = []
            for layer in spatial_layers:
                with fiona.open(path, layer=layer, enabled_drivers=[driver]) as source:
                    layer_features = geojson_features if geojson_features is not None else source
                    for index, feature in enumerate(layer_features, start=1):
                        label = f"{layer}: {index}"
                        try:
                            if not hasattr(feature, 'get') or (geojson_features is not None and feature.get('type') != 'Feature'):
                                raise ValueError("Invalid feature")
                            feature_geometry = feature.get('geometry')
                            if feature_geometry is None:
                                raise ValueError("Missing geometry")
                            geometry = _convert_import_geometry(shape(feature_geometry), transformers[layer])
                            raw_properties = feature.get('properties')
                            if raw_properties is not None and not hasattr(raw_properties, 'items'):
                                raise ValueError("Invalid feature properties")
                            properties = dict(raw_properties or {})
                            json.dumps(properties, allow_nan=False)
                        except (GEOSException, ProjError, ValueError, TypeError, OverflowError) as e:
                            parse_errors.append(f"{label}: {e}")
                            continue
                        if _outside_finland(geometry):
                            outside_finland_rows.append(label)
                        features.append({
                            'geometry': geometry.__geo_interface__,
                            'properties': properties,
                        })
        if not features:
            message = "No valid spatial features found"
            if parse_errors:
                message += f". First errors: {'; '.join(parse_errors[:3])}"
            return jsonify({"success": False, "error": message}), 400

        dataset_name = request.form.get('dataset_name') or request.form.get('dataset') or f.filename
        dataset_id = request.form.get('dataset_id') or str(generate_id())
        details = {
            'filename': f.filename,
            'source_crs': source_crs,
            'accepted_rows': len(features),
            'skipped_rows': len(parse_errors),
        }
        try:
            if not _save_uploaded_features(mx_id, dataset_id, dataset_name, features, 'gis_imported', details):
                return jsonify({"success": False, "error": "Taxon not found"}), 404
        except Exception:
            current_app.logger.exception("Failed to save GIS observations")
            return jsonify({"success": False, "error": "Failed to save GIS observations"}), 500
        return jsonify({
            "success": True,
            "count": len(features),
            "dataset_id": str(dataset_id),
            "skipped_rows": len(parse_errors),
            "parse_errors": parse_errors[:3],
            "outside_finland_count": len(outside_finland_rows),
            "outside_finland_rows": outside_finland_rows[:3],
        })
    except (BadZipFile, FionaError, ValueError, RuntimeError, OSError) as e:
        current_app.logger.warning("Invalid GIS upload: %s", e)
        return jsonify({"success": False, "error": f"Invalid GIS file: {e}"}), 400
    except Exception:
        current_app.logger.exception("Failed to upload GIS observations")
        return jsonify({"success": False, "error": "Failed to upload GIS observations"}), 500


@bp.route('/taxons/<string:mx_id>/download_csv', methods=['GET'])
@login_required
def download_csv(mx_id):
    """Download observations for a taxon as CSV."""
    if not has_taxon_access(mx_id):
        return taxon_access_denied()
    try:
        with Session() as db:
            taxon = db.query(Taxon).filter_by(mx_id=mx_id).first()
            if not taxon:
                return jsonify({"success": False, "error": "Taxon not found"}), 404

            dataset_id = request.args.get('dataset_id')
            params = {'taxon_id': taxon.id}
            if dataset_id:
                query_sql = text("""
                    SELECT id, dataset_id, dataset_name, properties, ST_AsText(geometry) as geometry_wkt
                    FROM observations WHERE taxon_id = :taxon_id AND dataset_id = :dataset_id ORDER BY id
                """)
                params['dataset_id'] = dataset_id
            else:
                query_sql = text("""
                    SELECT id, dataset_id, dataset_name, properties, ST_AsText(geometry) as geometry_wkt
                    FROM observations WHERE taxon_id = :taxon_id ORDER BY id
                """)

            observations = db.execute(query_sql, params).fetchall()

        if not observations:
            return jsonify({"success": False, "error": "No observations found"}), 400

        all_property_keys = set()
        for obs in observations:
            props = obs.properties or {}
            if isinstance(props, dict):
                all_property_keys.update(props.keys())

        property_keys = sorted(all_property_keys)
        output = io.StringIO()
        writer = csv.DictWriter(output, fieldnames=['wkt'] + property_keys)
        writer.writeheader()
        for obs in observations:
            row = {'wkt': obs.geometry_wkt or ''}
            props = obs.properties or {}
            if isinstance(props, dict):
                for key in property_keys:
                    row[key] = props.get(key, '')
            writer.writerow(row)

        csv_content = output.getvalue()
        output.close()
        timestamp = datetime.utcnow().strftime('%Y%m%d_%H%M%S')
        safe_mx = mx_id.replace('.', '_')
        filename = f"{safe_mx}_{timestamp}.csv"
        response = make_response(csv_content)
        response.headers['Content-Disposition'] = f'attachment; filename={filename}'
        response.headers['Content-Type'] = 'text/csv'
        return response
    except Exception as e:
        print(f"Failed to download CSV: {str(e)}", exc_info=True)
        return jsonify({"success": False, "error": str(e)}), 500


@bp.route('/taxons/<string:mx_id>/datasets', methods=['GET'])
@login_required
def get_datasets(mx_id):
    """List datasets for a taxon grouped by dataset_id."""
    if not has_taxon_access(mx_id):
        return taxon_access_denied()
    try:
        with Session() as db:
            taxon = db.query(Taxon).filter_by(mx_id=mx_id).first()
            if not taxon:
                return jsonify({"success": False, "error": "Taxon not found"}), 404

            result = db.execute(text("""
                SELECT dataset_id, dataset_name, dataset_url,
                    COUNT(*) as count, MIN(created_at) as created_at
                FROM observations
                WHERE taxon_id = :taxon_id
                GROUP BY dataset_id, dataset_name, dataset_url
                ORDER BY MIN(created_at) DESC
            """), {'taxon_id': taxon.id}).fetchall()

            datasets = [{
                "dataset_id": r.dataset_id,
                "dataset_name": r.dataset_name,
                "dataset_url": r.dataset_url,
                "count": r.count,
                "created_at": r.created_at.isoformat() if r.created_at else None
            } for r in result]

            return jsonify({"success": True, "datasets": datasets})
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@bp.route('/taxons/<string:mx_id>/datasets/<string:dataset_id>', methods=['DELETE'])
@login_required
def delete_dataset(mx_id, dataset_id):
    """Delete all observations belonging to a dataset."""
    if not has_taxon_access(mx_id):
        return taxon_access_denied()
    try:
        with Session() as db:
            taxon = db.query(Taxon).filter_by(mx_id=mx_id).first()
            if not taxon:
                return jsonify({"success": False, "error": "Taxon not found"}), 404

            dataset = db.execute(text("""
                SELECT dataset_name FROM observations
                WHERE taxon_id = :taxon_id AND dataset_id = :dataset_id
                LIMIT 1
            """), {'taxon_id': taxon.id, 'dataset_id': dataset_id}).first()
            result = db.execute(
                text("DELETE FROM observations WHERE taxon_id = :taxon_id AND dataset_id = :dataset_id"),
                {'taxon_id': taxon.id, 'dataset_id': dataset_id}
            )
            if result.rowcount:
                record_audit_event(
                    db,
                    taxon_id=taxon.id,
                    event_type='dataset_deleted',
                    dataset_id=dataset_id,
                    dataset_name=dataset.dataset_name if dataset else None,
                )
            db.commit()
            return jsonify({"success": True, "deleted": result.rowcount})
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@bp.route('/observations/exclude', methods=['POST'])
@login_required
def set_observations_excluded():
    """Batch-set the excluded flag on observations by DB id."""
    try:
        data = request.get_json() or {}
        ids = data.get('ids') or []
        excluded = bool(data.get('excluded', True))
        if not ids or not isinstance(ids, list):
            return jsonify({"success": False, "error": "ids must be a non-empty list"}), 400
        try:
            ids = [int(i) for i in ids]
        except Exception:
            return jsonify({"success": False, "error": "ids must be a list of integers"}), 400

        with Session() as db:
            try:
                if not _observation_ids_authorized(db, ids):
                    return taxon_access_denied()
                result = db.execute(text("""
                    WITH updated AS (
                        UPDATE observations
                        SET properties = jsonb_set(properties, '{excluded}', to_jsonb(CAST(:excluded AS boolean)), true),
                            excluded = CAST(:excluded AS boolean)
                        WHERE id = ANY(:ids)
                        RETURNING id, taxon_id
                    )
                    SELECT id, taxon_id FROM updated
                """), {'excluded': bool(excluded), 'ids': ids})
                updated = [row[0] for row in result.fetchall()]
                db.commit()
                return jsonify({"success": True, "processed": len(updated),
                                "failed": len(ids) - len(updated), "updated_ids": updated})
            except Exception as e:
                db.rollback()
                raise e
    except Exception as e:
        print(f"Failed to set observations excluded: {str(e)}", exc_info=True)
        return jsonify({"success": False, "error": str(e)}), 500


@bp.route('/observations/convert-polygons-to-points', methods=['POST'])
@login_required
def convert_observations_to_points():
    """Convert selected polygon observations to interior points."""
    try:
        data = request.get_json() or {}
        ids = data.get('ids') or []
        if not ids or not isinstance(ids, list):
            return jsonify({"success": False, "error": "ids must be a non-empty list"}), 400
        try:
            ids = [int(i) for i in ids]
        except Exception:
            return jsonify({"success": False, "error": "ids must be a list of integers"}), 400

        with Session() as db:
            if not _observation_ids_authorized(db, ids):
                return taxon_access_denied()
            result = db.execute(text("""
                WITH updated AS (
                    UPDATE observations
                    SET original_geometry = COALESCE(original_geometry, geometry),
                        geometry = ST_PointOnSurface(geometry)
                    WHERE id = ANY(:ids)
                      AND GeometryType(geometry) IN ('POLYGON', 'MULTIPOLYGON')
                    RETURNING id, taxon_id
                )
                SELECT id FROM updated
            """), {'ids': ids})
            updated = [row[0] for row in result.fetchall()]
            db.commit()
            return jsonify({
                "success": True,
                "processed": len(updated),
                "skipped": len(ids) - len(updated),
                "updated_ids": updated,
            })
    except Exception as e:
        print(f"Failed to convert polygons to points: {str(e)}", exc_info=True)
        return jsonify({"success": False, "error": str(e)}), 500

@bp.route('/observation/<int:obs_id>/exclude', methods=['POST'])
@login_required
def set_observation_excluded(obs_id):
    """Set excluded flag on a single observation."""
    try:
        data = request.get_json() or {}
        excluded = bool(data.get('excluded', True))
        with Session() as db:
            obs = db.query(Observation).get(obs_id)
            if not obs:
                return jsonify({"success": False, "error": "Observation not found"}), 404
            if not has_taxon_access(obs.taxon.mx_id):
                return taxon_access_denied()
            props = dict(obs.properties or {})
            props['excluded'] = excluded
            obs.properties = props
            obs.excluded = excluded
            db.add(obs)
            db.commit()
            return jsonify({"success": True, "excluded": excluded})
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@bp.route('/observation/<int:obs_id>/geometry', methods=['PATCH'])
@login_required
def update_observation_geometry(obs_id):
    """Replace the geometry of a single observation."""
    try:
        data = request.get_json() or {}
        geometry = data.get('geometry')
        if not geometry or not isinstance(geometry, dict):
            return jsonify({"success": False, "error": "geometry required"}), 400
        try:
            geom_shape = shape(geometry)
            wkt_str = f'SRID=4326;{geom_shape.wkt}'
        except Exception as e:
            return jsonify({"success": False, "error": f"Invalid geometry: {str(e)}"}), 400

        with Session() as db:
            obs = db.query(Observation).get(obs_id)
            if not obs:
                return jsonify({"success": False, "error": "Observation not found"}), 404
            if not has_taxon_access(obs.taxon.mx_id):
                return taxon_access_denied()
            # Retain the source location once. Assigning the current geometry
            # before replacing it works for point moves and polygon conversions.
            if obs.original_geometry is None:
                obs.original_geometry = obs.geometry
            obs.geometry = wkt_str
            db.add(obs)
            db.commit()
            return jsonify({"success": True, "obs_id": obs_id})
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500

@bp.route('/observation/<int:obs_id>/restore-original-geometry', methods=['POST'])
@login_required
def restore_observation_original_geometry(obs_id):
    """Restore an observation's source geometry after a user edit."""
    try:
        with Session() as db:
            obs = db.query(Observation).get(obs_id)
            if not obs:
                return jsonify({"success": False, "error": "Observation not found"}), 404
            if not has_taxon_access(obs.taxon.mx_id):
                return taxon_access_denied()
            result = db.execute(text("""
                UPDATE observations
                SET geometry = original_geometry
                WHERE id = :obs_id
                  AND original_geometry IS NOT NULL
                  AND NOT ST_Equals(geometry, original_geometry)
                RETURNING id
            """), {'obs_id': obs_id})
            restored = result.scalar() is not None
            db.commit()
            return jsonify({"success": True, "obs_id": obs_id, "restored": restored})
    except Exception as e:
        print(f"Failed to restore observation geometry: {str(e)}", exc_info=True)
        return jsonify({"success": False, "error": str(e)}), 500


@bp.route('/taxons/<string:mx_id>/history', methods=['GET'])
@login_required
def get_taxon_history(mx_id):
    """Return a paginated, UI-safe history for a species."""
    if not has_taxon_access(mx_id):
        return taxon_access_denied()
    try:
        page = max(request.args.get('page', 1, type=int), 1)
        per_page = min(max(request.args.get('per_page', 50, type=int), 1), 100)
        event_type = request.args.get('event_type')
        dataset_id = request.args.get('dataset_id')

        from models import AuditEvent

        with Session() as db:
            taxon = db.query(Taxon).filter_by(mx_id=mx_id).first()
            if not taxon:
                return jsonify({"success": False, "error": "Taxon not found"}), 404

            query = db.query(AuditEvent).filter_by(taxon_id=taxon.id)
            if event_type:
                query = query.filter_by(event_type=event_type)
            if dataset_id:
                query = query.filter_by(dataset_id=dataset_id)
            total = query.count()
            events = query.order_by(AuditEvent.occurred_at.desc(), AuditEvent.id.desc()).offset(
                (page - 1) * per_page
            ).limit(per_page).all()

            return jsonify({
                "success": True,
                "events": [{
                    "id": event.id,
                    "event_type": event.event_type,
                    "occurred_at": event.occurred_at.isoformat(),
                    "actor_name": event.actor_name,
                    "dataset_id": event.dataset_id,
                    "dataset_name": event.dataset_name,
                    "details": event.details,
                } for event in events],
                "pagination": {
                    "page": page,
                    "per_page": per_page,
                    "total": total,
                    "pages": (total + per_page - 1) // per_page,
                },
            })
    except Exception as e:
        print(f"Failed to get taxon history: {str(e)}", exc_info=True)
        return jsonify({"success": False, "error": str(e)}), 500
