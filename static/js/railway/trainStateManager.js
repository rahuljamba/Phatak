/**
 * Platform-Independent Live Train State Manager
 *
 * Orchestrates Kalman Filtering, Railway Track Snapping, Route Matching, and
 * normalized train telemetry state across updates.
 * Ready for reuse in Web Admin Portal and future Mobile Apps.
 */

import { updateTrainPosition, DEFAULT_KALMAN_CONFIG } from './kalmanFilter.js';
import { matchTrainToRoute } from './trackMatcher.js';
import { compassDirectionFromBearing } from './geoUtils.js';

export class TrainStateManager {
  constructor(config = {}) {
    this.config = { ...DEFAULT_KALMAN_CONFIG, ...config };
    this.states = new Map();
    this.trails = new Map();
    this.maxTrailLength = 40;
  }

  reset() {
    this.states.clear();
    this.trails.clear();
  }

  getState(trainNumber) {
    return this.states.get(trainNumber) || null;
  }

  getAllNormalizedTrains() {
    const list = [];
    for (const entry of this.states.values()) {
      if (entry.normalized) {
        list.push(entry.normalized);
      }
    }
    return list;
  }

  /**
   * Processes one raw train update through Kalman Filter + Track Snapping + Route Matching.
   *
   * @param {Object} rawTrain
   * @param {number} timestampSec
   * @param {Array} cityTrackSegments
   */
  processTrainUpdate(rawTrain, timestampSec, cityTrackSegments = []) {
    const trainId = String(rawTrain.train_number || rawTrain.trainNumber || rawTrain.id);
    const prevEntry = this.states.get(trainId);
    const prevKalman = prevEntry ? prevEntry.kalman : null;

    // Prefer dedicated train route tracks when available, falling back to city railway tracks
    const routeTrackSegments =
      Array.isArray(rawTrain.route_coordinates) && rawTrain.route_coordinates.length >= 2
        ? [{ id: `route-${trainId}`, name: rawTrain.route_name || 'Active Train Route', coords: rawTrain.route_coordinates }]
        : [];

    const candidateTracks = routeTrackSegments.length > 0 ? routeTrackSegments : cityTrackSegments;

    const rawLocation = rawTrain.gps_delayed
      ? { gpsDelayed: true }
      : {
          latitude: rawTrain.raw_latitude,
          longitude: rawTrain.raw_longitude,
          accuracy: rawTrain.gps_accuracy_meters ?? 25,
          speedKmh: rawTrain.raw_speed_kmh,
          headingDeg: rawTrain.heading_deg,
        };

    const nextKalman = updateTrainPosition(
      rawLocation,
      timestampSec,
      prevKalman,
      candidateTracks,
      this.config
    );

    if (!nextKalman) {
      return null;
    }

    // Keep visual train position strictly sticky on nearest track polyline geometry
    const displayPos =
      nextKalman.trackMatch?.rawProjectedLocation ||
      nextKalman.trackLocation ||
      nextKalman.filteredLocation;

    // Speed smoothing: blend Kalman velocity with reported speed if track velocity was just initialized
    const speedKmh =
      nextKalman.updatesCount <= 1 && typeof rawTrain.raw_speed_kmh === 'number'
        ? rawTrain.raw_speed_kmh
        : nextKalman.speedKmh;

    const routeMatch = matchTrainToRoute(
      displayPos,
      rawTrain.route_stations || [],
      speedKmh,
      rawTrain.current_station,
      rawTrain.next_station
    );

    // Maintain recent filtered path trail
    const trail = this.trails.get(trainId) || [];
    if (displayPos) {
      const lastPt = trail[trail.length - 1];
      if (!lastPt || lastPt[0] !== displayPos.longitude || lastPt[1] !== displayPos.latitude) {
        trail.push([displayPos.longitude, displayPos.latitude]);
        if (trail.length > this.maxTrailLength) trail.shift();
      }
      this.trails.set(trainId, trail);
    }

    const bearingDeg = Math.round(nextKalman.bearingDeg || rawTrain.heading_deg || 0);
    const compassDir = compassDirectionFromBearing(bearingDeg);

    // Build user-friendly status & fallback indicator
    let telemetryAlert = null;
    if (nextKalman.trackMatch?.locationUncertain) {
      telemetryAlert = 'Location uncertain';
    } else if (nextKalman.isPredicted && nextKalman.gpsQualityStatus === 'delayed') {
      telemetryAlert = 'Showing last known location';
    } else if (nextKalman.gpsQualityStatus === 'low_accuracy') {
      telemetryAlert = 'Location accuracy is low';
    }

    const normalized = {
      trainNumber: trainId,
      trainName: rawTrain.train_name || rawTrain.trainName || `Train ${trainId}`,
      trainType: rawTrain.train_type || 'Express',
      rawLocation:
        rawLocation.latitude != null
          ? { latitude: rawLocation.latitude, longitude: rawLocation.longitude }
          : null,
      filteredLocation: nextKalman.filteredLocation,
      trackLocation: displayPos,
      gpsAccuracyMeters: rawTrain.gps_accuracy_meters ?? 25,
      speedKmh: Math.round(speedKmh * 10) / 10,
      bearingDeg,
      directionLabel: `${compassDir} (${bearingDeg}°)`,
      currentStation: routeMatch.nearestStation || rawTrain.current_station,
      nextStation: routeMatch.nextStation || rawTrain.next_station,
      distanceToNextKm: routeMatch.distanceToNextKm,
      etaNextStationMin: routeMatch.etaNextStationMin,
      progressPercent: routeMatch.progressPercent,
      routeName: rawTrain.route_name || nextKalman.trackMatch?.segmentName || 'Northern Railway Corridor',
      routeStatus: rawTrain.route_status || 'On Time',
      routeStations: rawTrain.route_stations || [],
      routeCoordinates: rawTrain.route_coordinates || [],
      trailCoordinates: [...trail],
      trackDistanceMeters: nextKalman.trackMatch?.distanceToTrackMeters,
      isOnTrack: Boolean(nextKalman.trackMatch?.isOnTrack),
      locationUncertain: Boolean(nextKalman.trackMatch?.locationUncertain),
      telemetryAlert,
      kalmanMetrics: {
        noiseReductionMeters: nextKalman.noiseReductionMeters,
        measurementWeight: nextKalman.measurementWeight,
        outlierRejectCount: nextKalman.outlierRejectCount,
        outlierAction: nextKalman.outlierAction,
        outlierReason: nextKalman.outlierReason,
        isPredicted: nextKalman.isPredicted,
        updatesCount: nextKalman.updatesCount,
      },
      lastUpdatedAt: rawTrain.timestamp || new Date(timestampSec * 1000).toISOString(),
      source: rawTrain.source || 'NTES/Simulator',
    };

    this.states.set(trainId, {
      kalman: nextKalman,
      normalized,
    });

    return normalized;
  }

  /**
   * Batch processes all live trains in a city view.
   */
  processBatch(rawTrains = [], timestampSec = Date.now() / 1000, cityTrackSegments = []) {
    const activeIds = new Set();
    const results = [];

    for (const raw of rawTrains) {
      const normalized = this.processTrainUpdate(raw, timestampSec, cityTrackSegments);
      if (normalized) {
        activeIds.add(normalized.trainNumber);
        results.push(normalized);
      }
    }

    // Remove trains that left the selected city corridor
    for (const existingId of Array.from(this.states.keys())) {
      if (!activeIds.has(existingId)) {
        this.states.delete(existingId);
        this.trails.delete(existingId);
      }
    }

    return results;
  }
}
