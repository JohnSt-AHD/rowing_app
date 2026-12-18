/**
 * Geofence geometry helpers (circle + polygon zones).
 */

const EARTH_RADIUS_M = 6371000;

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

/** Haversine distance in metres. */
function distanceM(lat1, lon1, lat2, lon2) {
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(a));
}

function pointInCircle(lat, lon, centerLat, centerLon, radiusM) {
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    !Number.isFinite(centerLat) ||
    !Number.isFinite(centerLon) ||
    !Number.isFinite(radiusM) ||
    radiusM <= 0
  ) {
    return false;
  }
  return distanceM(lat, lon, centerLat, centerLon) <= radiusM;
}

/** Ray casting; ring is [[lat, lon], ...] with at least 3 points. */
function pointInPolygon(lat, lon, ring) {
  if (!Array.isArray(ring) || ring.length < 3) return false;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const pi = ring[i];
    const pj = ring[j];
    if (!Array.isArray(pi) || !Array.isArray(pj) || pi.length < 2 || pj.length < 2) {
      return false;
    }
    const yi = Number(pi[0]);
    const xi = Number(pi[1]);
    const yj = Number(pj[0]);
    const xj = Number(pj[1]);
    if (!Number.isFinite(yi) || !Number.isFinite(xi) || !Number.isFinite(yj) || !Number.isFinite(xj)) {
      return false;
    }
    const intersect =
      yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi + Number.EPSILON) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function parsePolygonCoords(raw) {
  if (!raw) return [];
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  const ring = [];
  for (const pt of value) {
    if (Array.isArray(pt) && pt.length >= 2) {
      const lat = Number(pt[0]);
      const lon = Number(pt[1]);
      if (Number.isFinite(lat) && Number.isFinite(lon)) ring.push([lat, lon]);
    } else if (pt && typeof pt === 'object') {
      const lat = Number(pt.lat ?? pt.latitude);
      const lon = Number(pt.lon ?? pt.longitude ?? pt.lng);
      if (Number.isFinite(lat) && Number.isFinite(lon)) ring.push([lat, lon]);
    }
  }
  return ring.length >= 3 ? ring : [];
}

function normalizePolygonInput(raw) {
  return parsePolygonCoords(raw);
}

function polygonCentroid(ring) {
  let latSum = 0;
  let lonSum = 0;
  for (const [lat, lon] of ring) {
    latSum += lat;
    lonSum += lon;
  }
  return { lat: latSum / ring.length, lon: lonSum / ring.length };
}

function polygonBoundingRadiusM(ring) {
  const c = polygonCentroid(ring);
  let maxR = 1;
  for (const [lat, lon] of ring) {
    maxR = Math.max(maxR, distanceM(c.lat, c.lon, lat, lon));
  }
  return maxR;
}

function pointInZoneGeometry(g, lat, lon) {
  if (!g || g.enabled === false) return false;
  if (g.shapeType === 'polygon') {
    return pointInPolygon(lat, lon, g.polygonCoords);
  }
  return pointInCircle(lat, lon, g.centerLat, g.centerLon, g.radiusM);
}

function pointInGeofence(g, lat, lon) {
  if (!g || g.enabled === false || normalizeGeofenceKind(g.kind) !== 'boat_park') {
    return false;
  }
  return pointInZoneGeometry(g, lat, lon);
}

/**
 * Session "restricted" zone at this point:
 * - boat_park: inside the park
 * - lake: outside the lake boundary
 */
function isSessionRestrictedAt(g, lat, lon) {
  if (!g || g.enabled === false) return false;
  const kind = normalizeGeofenceKind(g.kind);
  if (kind === 'hazard') return false;
  const inside = pointInZoneGeometry(g, lat, lon);
  if (kind === 'lake') return !inside;
  if (kind === 'boat_park') return inside;
  return false;
}

/** @param {Array<object>} geofences */
function findSessionRestrictionAt(lat, lon, geofences) {
  if (!Array.isArray(geofences)) return null;
  for (const g of geofences) {
    if (normalizeGeofenceKind(g.kind) !== 'lake') continue;
    if (isSessionRestrictedAt(g, lat, lon)) return g;
  }
  for (const g of geofences) {
    if (normalizeGeofenceKind(g.kind) !== 'boat_park') continue;
    if (isSessionRestrictedAt(g, lat, lon)) return g;
  }
  return null;
}

/** @param {Array<object>} geofences */
function findBoatParkAt(lat, lon, geofences) {
  return findSessionRestrictionAt(lat, lon, geofences);
}

/**
 * True when this point is in a zone that has capsize switched off
 * (inside a boat park, or outside a lake).
 */
function capsizeDisabledAt(lat, lon, geofences) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  const match = findSessionRestrictionAt(lat, lon, geofences);
  return Boolean(match && match.disableCapsize === true);
}

function economyIntervalSecFromInput(input) {
  const unified = Number(input?.economyIntervalSec ?? input?.economy_interval_sec);
  if (Number.isFinite(unified) && unified >= 1) return Math.max(1, unified);
  const gps = Number(input?.economyGpsIntervalSec ?? input?.economy_gps_interval_sec);
  const upload = Number(input?.economyUploadIntervalSec ?? input?.economy_upload_interval_sec);
  if (Number.isFinite(gps) && gps >= 1 && Number.isFinite(upload) && upload >= 1) {
    return Math.max(1, Math.max(gps, upload));
  }
  if (Number.isFinite(gps) && gps >= 1) return Math.max(1, gps);
  if (Number.isFinite(upload) && upload >= 1) return Math.max(1, upload);
  return 30;
}

function normalizeGeofence(row) {
  const shapeType =
    String(row.shape_type ?? row.shapeType ?? 'circle').toLowerCase() === 'polygon'
      ? 'polygon'
      : 'circle';
  const polygonCoords =
    shapeType === 'polygon' ? parsePolygonCoords(row.polygon_coords ?? row.polygonCoords) : [];
  const economyIntervalSec = economyIntervalSecFromInput(row);
  const sessionDwellSec = sessionDwellSecFromInput(row);
  return {
    id: row.id,
    name: row.name,
    kind: normalizeGeofenceKind(row.kind, 'boat_park'),
    shapeType,
    centerLat: Number(row.center_lat ?? row.centerLat),
    centerLon: Number(row.center_lon ?? row.centerLon),
    radiusM: Number(row.radius_m ?? row.radiusM),
    polygonCoords,
    enabled: row.enabled !== false,
    economyIntervalSec,
    economyGpsIntervalSec: economyIntervalSec,
    economyUploadIntervalSec: economyIntervalSec,
    disableCapsize: row.disable_capsize !== false && row.disableCapsize !== false,
    /** Drop GPS/telemetry while inside (server + phone). */
    suppressRecording:
      row.suppress_recording === true || row.suppressRecording === true,
    /** End session after dwell inside zone. */
    autoStopOnEnter: row.auto_stop_on_enter === true || row.autoStopOnEnter === true,
    /** Start session after dwell outside zone (armed standby). */
    autoStartOnExit: row.auto_start_on_exit === true || row.autoStartOnExit === true,
    sessionDwellSec,
    /** Phone notification when entering this zone (native + WebView). */
    notifyOnEnter: row.notify_on_enter === true || row.notifyOnEnter === true,
    entryNotifyMessage:
      row.entry_notify_message != null
        ? String(row.entry_notify_message)
        : row.entryNotifyMessage != null
          ? String(row.entryNotifyMessage)
          : '',
    createdAt: row.created_at ?? row.createdAt ?? null,
    updatedAt: row.updated_at ?? row.updatedAt ?? null,
  };
}

function sessionDwellSecFromInput(input) {
  const v = Number(input?.sessionDwellSec ?? input?.session_dwell_sec);
  if (Number.isFinite(v) && v >= 5) return Math.min(600, Math.max(5, Math.round(v)));
  return 45;
}

function boolFromInput(input, camel, snake, defaultTrue = false) {
  if (input == null) return defaultTrue;
  if (Object.prototype.hasOwnProperty.call(input, camel)) {
    return input[camel] === true;
  }
  if (Object.prototype.hasOwnProperty.call(input, snake)) {
    return input[snake] === true;
  }
  return defaultTrue;
}

function entryNotifyMessageFor(g) {
  const custom = String(g?.entryNotifyMessage ?? g?.entry_notify_message ?? '').trim();
  if (custom) return custom;
  const name = String(g?.name ?? 'zone').trim() || 'zone';
  return `Please check course, ${name} ahead`;
}

/** First enabled zone with notifyOnEnter at this point (any kind). */
function findNotifyZoneAt(lat, lon, geofences) {
  if (!Array.isArray(geofences)) return null;
  for (const g of geofences) {
    if (!g || g.notifyOnEnter !== true) continue;
    if (pointInZoneGeometry(g, lat, lon)) return g;
  }
  return null;
}

/** Find a session-restriction zone that suppresses recording at this point. */
function findSuppressRecordingAt(lat, lon, geofences) {
  const match = findSessionRestrictionAt(lat, lon, geofences);
  if (match && match.suppressRecording === true) return match;
  return null;
}

/** Enabled zones that arm standby auto-start (mirrors geofence-standby.ts). */
function hasAutoStartZones(geofences) {
  if (!Array.isArray(geofences) || !geofences.length) return false;
  return geofences.some((g) => g && g.enabled !== false && g.autoStartOnExit === true);
}

/**
 * Restricted zone that blocks auto-start until allowed
 * (inside boat park, or outside lake) when autoStartOnExit is set.
 * Empty org / no auto-start zones → null (not blocked; caller must no-op start).
 */
function findAutoStartBlockingAt(lat, lon, geofences) {
  if (!Array.isArray(geofences) || !geofences.length) return null;
  const match = findSessionRestrictionAt(lat, lon, geofences);
  if (match && match.autoStartOnExit === true) return match;
  return null;
}

/**
 * Restricted zone that should auto-stop after dwell when autoStopOnEnter is set.
 * Empty org → null (no auto-stop). Pause-only (suppress, no auto-stop) → null.
 */
function findAutoStopZoneAt(lat, lon, geofences) {
  if (!Array.isArray(geofences) || !geofences.length) return null;
  const match = findSessionRestrictionAt(lat, lon, geofences);
  if (match && match.autoStopOnEnter === true) return match;
  return null;
}

/** Standby should auto-start: at least one auto-start zone, and not blocked. */
function shouldAutoStartAt(lat, lon, geofences) {
  if (!hasAutoStartZones(geofences)) return false;
  return findAutoStartBlockingAt(lat, lon, geofences) == null;
}

/** Session should auto-stop after dwell at this point. */
function shouldAutoStopAt(lat, lon, geofences) {
  return findAutoStopZoneAt(lat, lon, geofences) != null;
}

/** Traccar WKT `area` string for RowSafe / traccar-overlay consumers. */
function toTraccarArea(g) {
  if (!g || g.enabled === false) return null;
  if (g.shapeType === 'polygon') {
    const ring = g.polygonCoords;
    if (!Array.isArray(ring) || ring.length < 3) return null;
    const pts = ring
      .map((pt) => {
        const lat = Number(pt[0]);
        const lon = Number(pt[1]);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
        return `${lat} ${lon}`;
      })
      .filter(Boolean);
    if (pts.length < 3) return null;
    return `POLYGON ((${pts.join(', ')}))`;
  }
  const lat = Number(g.centerLat);
  const lon = Number(g.centerLon);
  const radiusM = Number(g.radiusM);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(radiusM) || radiusM <= 0) {
    return null;
  }
  return `CIRCLE (${lat} ${lon}, ${radiusM})`;
}

/** Traccar-compatible geofence object ({ id, name, area }) for live maps. */
function toTraccarGeofence(g) {
  const norm = g && g.shapeType != null ? g : normalizeGeofence(g);
  const area = toTraccarArea(norm);
  if (!area) return null;
  const kind = normalizeGeofenceKind(norm.kind);
  return {
    id: norm.id,
    name: norm.name,
    area,
    attributes: {
      kind,
      notifyOnEnter: norm.notifyOnEnter === true,
      entryNotifyMessage: norm.entryNotifyMessage || '',
    },
  };
}

/** Normalize geofence kind to boat_park | hazard | lake | lane_* | turnaround. */
function normalizeGeofenceKind(input, fallback = 'boat_park') {
  const k = String(input ?? fallback ?? 'boat_park').trim().toLowerCase();
  if (k === 'hazard') return 'hazard';
  if (k === 'lake' || k === 'water') return 'lake';
  if (k === 'lane_up' || k === 'up_lane') return 'lane_up';
  if (k === 'lane_down' || k === 'down_lane') return 'lane_down';
  if (k === 'lane_nogo' || k === 'nogo' || k === 'no_go' || k === 'channel_nogo') {
    return 'lane_nogo';
  }
  if (k === 'turnaround' || k === 'weather_buoy') return 'turnaround';
  return 'boat_park';
}

/** Enabled hazard / channel no-go zones containing this point. */
function findHazardZonesAt(lat, lon, geofences) {
  if (!Array.isArray(geofences)) return [];
  const out = [];
  for (const g of geofences) {
    if (!g || g.enabled === false) continue;
    const kind = normalizeGeofenceKind(g.kind);
    if (kind !== 'hazard' && kind !== 'lane_nogo') continue;
    if (pointInZoneGeometry(g, lat, lon)) out.push(g);
  }
  return out;
}

/** Map CrewSight geofences to Traccar snapshot shape (skips disabled / invalid geometry). */
function listTraccarGeofences(geofences) {
  if (!Array.isArray(geofences)) return [];
  const out = [];
  for (const g of geofences) {
    const t = toTraccarGeofence(g);
    if (t) out.push(t);
  }
  return out;
}

module.exports = {
  distanceM,
  pointInCircle,
  pointInPolygon,
  parsePolygonCoords,
  normalizePolygonInput,
  polygonCentroid,
  polygonBoundingRadiusM,
  pointInZoneGeometry,
  pointInGeofence,
  isSessionRestrictedAt,
  findSessionRestrictionAt,
  findBoatParkAt,
  capsizeDisabledAt,
  findNotifyZoneAt,
  findHazardZonesAt,
  entryNotifyMessageFor,
  findSuppressRecordingAt,
  hasAutoStartZones,
  findAutoStartBlockingAt,
  findAutoStopZoneAt,
  shouldAutoStartAt,
  shouldAutoStopAt,
  normalizeGeofence,
  normalizeGeofenceKind,
  economyIntervalSecFromInput,
  sessionDwellSecFromInput,
  boolFromInput,
  toTraccarArea,
  toTraccarGeofence,
  listTraccarGeofences,
};
