/**
 * Reusable Railway Track Snapping & Route Matching Service
 *
 * Keeps train coordinates strictly locked onto valid railway polyline geometry,
 * computes forward track orientation, flags off-track uncertain locations, and
 * resolves nearest/next station along the route.
 */

import {
  haversineDistanceMeters,
  projectPointOntoSegment,
  angularDifferenceDeg,
  calculateBearingDeg,
} from './geoUtils.js';

export const DEFAULT_TRACK_MATCH_OPTIONS = {
  uncertainThresholdMeters: 250,
  preferredBearingDeg: null,
};

/**
 * Snaps a WGS84 coordinate to the closest point across all loaded railway track polylines.
 *
 * @param {{latitude: number, longitude: number}} location
 * @param {Array<{id: string, name?: string, coords: Array<[number, number]>}>} trackSegments
 * @param {Object} options
 */
export function snapToNearestRailwayTrack(location, trackSegments = [], options = {}) {
  const opts = { ...DEFAULT_TRACK_MATCH_OPTIONS, ...options };

  if (!location || !Array.isArray(trackSegments) || trackSegments.length === 0) {
    return {
      snappedLocation: location ? { ...location } : null,
      distanceToTrackMeters: null,
      bearingDeg: opts.preferredBearingDeg ?? 0,
      segmentId: null,
      segmentName: 'Track geometry unavailable',
      segmentIndex: -1,
      t: 0,
      isOnTrack: false,
      locationUncertain: true,
      statusMessage: 'Train route data unavailable',
    };
  }

  let best = null;

  for (let sIdx = 0; sIdx < trackSegments.length; sIdx++) {
    const track = trackSegments[sIdx];
    const coords = track.coords || track.coordinates || [];
    if (coords.length < 2) continue;

    for (let i = 0; i < coords.length - 1; i++) {
      const a = coords[i];
      const b = coords[i + 1];
      const aLat = Array.isArray(a) ? a[0] : a.latitude;
      const aLon = Array.isArray(a) ? a[1] : a.longitude;
      const bLat = Array.isArray(b) ? b[0] : b.latitude;
      const bLon = Array.isArray(b) ? b[1] : b.longitude;

      const proj = projectPointOntoSegment(
        location.latitude,
        location.longitude,
        aLat,
        aLon,
        bLat,
        bLon
      );

      if (!best || proj.distanceMeters < best.distanceMeters) {
        best = {
          ...proj,
          segmentId: track.id || `track-${sIdx}`,
          segmentName: track.name || 'Railway Line',
          segmentIndex: i,
        };
      }
    }
  }

  if (!best) {
    return {
      snappedLocation: { ...location },
      distanceToTrackMeters: null,
      bearingDeg: opts.preferredBearingDeg ?? 0,
      segmentId: null,
      segmentName: 'Track geometry unavailable',
      segmentIndex: -1,
      t: 0,
      isOnTrack: false,
      locationUncertain: true,
      statusMessage: 'Train route data unavailable',
    };
  }

  // Align segment bearing with the train's actual direction of movement
  let alignedBearing = best.segmentBearingDeg;
  if (typeof opts.preferredBearingDeg === 'number' && !Number.isNaN(opts.preferredBearingDeg)) {
    const forwardDiff = angularDifferenceDeg(best.segmentBearingDeg, opts.preferredBearingDeg);
    const reverseBearing = (best.segmentBearingDeg + 180) % 360;
    const reverseDiff = angularDifferenceDeg(reverseBearing, opts.preferredBearingDeg);
    if (reverseDiff < forwardDiff) {
      alignedBearing = reverseBearing;
    }
  }

  const distRounded = Math.round(best.distanceMeters * 10) / 10;
  const locationUncertain = best.distanceMeters > opts.uncertainThresholdMeters;

  return {
    snappedLocation: locationUncertain
      ? { latitude: location.latitude, longitude: location.longitude }
      : { latitude: best.latitude, longitude: best.longitude },
    rawProjectedLocation: { latitude: best.latitude, longitude: best.longitude },
    distanceToTrackMeters: distRounded,
    bearingDeg: Math.round(alignedBearing * 10) / 10,
    segmentId: best.segmentId,
    segmentName: best.segmentName,
    segmentIndex: best.segmentIndex,
    t: Math.round(best.t * 1000) / 1000,
    isOnTrack: !locationUncertain,
    locationUncertain,
    statusMessage: locationUncertain ? 'Location uncertain' : 'Locked on railway track',
  };
}

/**
 * Matches a snapped train position against ordered route stations to determine:
 * - Current / nearest station
 * - Next upcoming station
 * - Distance & ETA to next station
 * - Route completion percentage
 */
export function matchTrainToRoute(snappedLocation, routeStations = [], speedKmh = 60, fallbackCurrent = null, fallbackNext = null) {
  if (!snappedLocation || !Array.isArray(routeStations) || routeStations.length === 0) {
    return {
      nearestStation: fallbackCurrent || 'Unknown',
      nextStation: fallbackNext || 'Unknown',
      distanceToNextKm: null,
      etaNextStationMin: null,
      progressPercent: 0,
    };
  }

  let nearestIdx = 0;
  let nearestDist = Infinity;

  for (let i = 0; i < routeStations.length; i++) {
    const st = routeStations[i];
    const d = haversineDistanceMeters(
      snappedLocation.latitude,
      snappedLocation.longitude,
      st.latitude,
      st.longitude
    );
    if (d < nearestDist) {
      nearestDist = d;
      nearestIdx = i;
    }
  }

  const nearestSt = routeStations[nearestIdx];
  // Choose next station ahead along the ordered route array
  let nextIdx = nearestIdx < routeStations.length - 1 ? nearestIdx + 1 : nearestIdx;

  // If train has already passed nearestSt toward nextIdx, keep nextIdx; otherwise if approaching nearestSt > 400m away, nearestSt may be next
  if (nearestIdx > 0 && nearestIdx < routeStations.length - 1) {
    const nextStCandidate = routeStations[nearestIdx + 1];
    const distToNext = haversineDistanceMeters(
      snappedLocation.latitude,
      snappedLocation.longitude,
      nextStCandidate.latitude,
      nextStCandidate.longitude
    );
    const segLen = haversineDistanceMeters(
      nearestSt.latitude,
      nearestSt.longitude,
      nextStCandidate.latitude,
      nextStCandidate.longitude
    );
    if (distToNext > segLen && nearestDist > 400) {
      nextIdx = nearestIdx;
    }
  }

  const nextSt = routeStations[nextIdx];
  const distToNextMeters = haversineDistanceMeters(
    snappedLocation.latitude,
    snappedLocation.longitude,
    nextSt.latitude,
    nextSt.longitude
  );

  const distKm = Math.round((distToNextMeters / 1000) * 100) / 100;
  const effectiveSpeed = Math.max(20, speedKmh || 55);
  const etaMin = Math.max(0, Math.round((distKm / effectiveSpeed) * 60));
  const progressPercent =
    routeStations.length > 1
      ? Math.round((nearestIdx / (routeStations.length - 1)) * 100)
      : 100;

  return {
    nearestStation: `${nearestSt.name} (${nearestSt.code})`,
    nearestStationCode: nearestSt.code,
    nearestDistanceKm: Math.round((nearestDist / 1000) * 100) / 100,
    nextStation: `${nextSt.name} (${nextSt.code})`,
    nextStationCode: nextSt.code,
    distanceToNextKm: distKm,
    etaNextStationMin: etaMin,
    progressPercent,
    routeBearingDeg:
      nextIdx !== nearestIdx
        ? calculateBearingDeg(nearestSt.latitude, nearestSt.longitude, nextSt.latitude, nextSt.longitude)
        : 0,
  };
}
