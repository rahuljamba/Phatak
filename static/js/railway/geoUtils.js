/**
 * Platform-independent Geospatial Math Utilities
 * Designed for reuse across Web Admin Dashboard and future Mobile Clients.
 */

export const EARTH_RADIUS_METERS = 6371000;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const METERS_PER_LAT_DEG = 111139.0;

/**
 * Computes great-circle Haversine distance between two WGS84 coordinates in meters.
 * @param {number} lat1
 * @param {number} lon1
 * @param {number} lat2
 * @param {number} lon2
 * @returns {number}
 */
export function haversineDistanceMeters(lat1, lon1, lat2, lon2) {
  const dLat = (lat2 - lat1) * DEG_TO_RAD;
  const dLon = (lon2 - lon1) * DEG_TO_RAD;
  const rLat1 = lat1 * DEG_TO_RAD;
  const rLat2 = lat2 * DEG_TO_RAD;

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(rLat1) * Math.cos(rLat2) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_METERS * c;
}

/**
 * Calculates initial forward azimuth bearing in degrees [0, 360) from point 1 to point 2.
 * @param {number} lat1
 * @param {number} lon1
 * @param {number} lat2
 * @param {number} lon2
 * @returns {number}
 */
export function calculateBearingDeg(lat1, lon1, lat2, lon2) {
  if (Math.abs(lat1 - lat2) < 1e-9 && Math.abs(lon1 - lon2) < 1e-9) {
    return 0;
  }
  const phi1 = lat1 * DEG_TO_RAD;
  const phi2 = lat2 * DEG_TO_RAD;
  const dLambda = (lon2 - lon1) * DEG_TO_RAD;

  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x =
    Math.cos(phi1) * Math.sin(phi2) -
    Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);

  const theta = Math.atan2(y, x);
  return ((theta * RAD_TO_DEG) + 360) % 360;
}

/**
 * Converts numeric bearing in degrees to a 8-point cardinal compass label.
 * @param {number} bearingDeg
 * @returns {string}
 */
export function compassDirectionFromBearing(bearingDeg) {
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const norm = ((bearingDeg % 360) + 360) % 360;
  const idx = Math.round(norm / 45) % 8;
  return dirs[idx];
}

/**
 * Converts meters to approximate latitude degrees.
 * @param {number} meters
 * @returns {number}
 */
export function metersToLatDeg(meters) {
  return meters / METERS_PER_LAT_DEG;
}

/**
 * Converts meters to approximate longitude degrees at a given reference latitude.
 * @param {number} meters
 * @param {number} refLat
 * @returns {number}
 */
export function metersToLonDeg(meters, refLat) {
  const cosLat = Math.max(0.1, Math.cos(refLat * DEG_TO_RAD));
  return meters / (METERS_PER_LAT_DEG * cosLat);
}

/**
 * Converts Kalman angular velocity components (deg/sec) to ground speed in km/h.
 * @param {number} vLatDegPerSec
 * @param {number} vLonDegPerSec
 * @param {number} refLat
 * @returns {number}
 */
export function angularVelocityToSpeedKmh(vLatDegPerSec, vLonDegPerSec, refLat) {
  const cosLat = Math.max(0.1, Math.cos(refLat * DEG_TO_RAD));
  const vNorthMps = vLatDegPerSec * METERS_PER_LAT_DEG;
  const vEastMps = vLonDegPerSec * METERS_PER_LAT_DEG * cosLat;
  const speedMps = Math.hypot(vNorthMps, vEastMps);
  return speedMps * 3.6;
}

/**
 * Projects a WGS84 point onto a line segment AB using local equirectangular scaling.
 * Returns projected coordinates, clamping factor t in [0, 1], distance in meters, and segment bearing.
 * @param {number} lat
 * @param {number} lon
 * @param {number} aLat
 * @param {number} aLon
 * @param {number} bLat
 * @param {number} bLon
 */
export function projectPointOntoSegment(lat, lon, aLat, aLon, bLat, bLon) {
  const cosLat = Math.max(0.1, Math.cos(aLat * DEG_TO_RAD));
  const ax = 0;
  const ay = 0;
  const bx = (bLon - aLon) * METERS_PER_LAT_DEG * cosLat;
  const by = (bLat - aLat) * METERS_PER_LAT_DEG;
  const px = (lon - aLon) * METERS_PER_LAT_DEG * cosLat;
  const py = (lat - aLat) * METERS_PER_LAT_DEG;

  const abx = bx - ax;
  const aby = by - ay;
  const abLenSq = abx * abx + aby * aby;

  let t = 0;
  if (abLenSq > 1e-6) {
    t = ((px - ax) * abx + (py - ay) * aby) / abLenSq;
    t = Math.max(0, Math.min(1, t));
  }

  const projLat = aLat + t * (bLat - aLat);
  const projLon = aLon + t * (bLon - aLon);
  const distanceMeters = haversineDistanceMeters(lat, lon, projLat, projLon);
  const segmentBearingDeg = calculateBearingDeg(aLat, aLon, bLat, bLon);

  return {
    latitude: projLat,
    longitude: projLon,
    t,
    distanceMeters,
    segmentBearingDeg,
    segmentLengthMeters: Math.sqrt(abLenSq),
  };
}

/**
 * Smallest angular difference between two bearings in degrees [0, 180].
 * @param {number} aDeg
 * @param {number} bDeg
 * @returns {number}
 */
export function angularDifferenceDeg(aDeg, bDeg) {
  const diff = Math.abs((((aDeg - bDeg) % 360) + 540) % 360 - 180);
  return diff;
}
