/**
 * Reusable 4D Linear Kalman Filter Service for Railway Telemetry
 *
 * State Vector: [latitude, longitude, velocityLatitude, velocityLongitude]
 * Units:
 *  - latitude, longitude: WGS84 degrees
 *  - velocityLatitude, velocityLongitude: degrees / second
 *
 * Platform-independent pure JS ES module — shareable between Web Admin and Mobile Apps.
 */

import {
  haversineDistanceMeters,
  calculateBearingDeg,
  metersToLatDeg,
  metersToLonDeg,
  angularVelocityToSpeedKmh,
} from './geoUtils.js';
import { snapToNearestRailwayTrack } from './trackMatcher.js';

export const DEFAULT_KALMAN_CONFIG = {
  // Process noise density (tuning for railway inertia & smooth turns)
  processNoisePosVarPerSec: 1.5e-11,
  processNoiseVelVarPerSec: 2.5e-10,
  initialPosVariance: 1e-8,
  initialVelVariance: 2e-8,

  // Measurement noise scaling from GPS accuracy (meters)
  minAccuracyMeters: 5,
  defaultAccuracyMeters: 25,
  poorAccuracyThresholdMeters: 75,

  // Outlier protection
  maxRealisticSpeedKmh: 165,
  outlierHardRejectMultiplier: 2.2,
  minOutlierCheckDeltaSec: 0.5,

  // Track snapping & missing GPS behavior
  trackUncertainThresholdMeters: 250,
  maxPredictionHoldSeconds: 45,
};

// ============================================================================
// Compact 4x4 Matrix Algebra Helpers (Zero External Dependencies)
// ============================================================================

function matMul4(A, B) {
  const C = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ];
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) {
        sum += A[i][k] * B[k][j];
      }
      C[i][j] = sum;
    }
  }
  return C;
}

function matTranspose4(A) {
  return [
    [A[0][0], A[1][0], A[2][0], A[3][0]],
    [A[0][1], A[1][1], A[2][1], A[3][1]],
    [A[0][2], A[1][2], A[2][2], A[3][2]],
    [A[0][3], A[1][3], A[2][3], A[3][3]],
  ];
}

function matAdd4(A, B) {
  const C = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ];
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      C[i][j] = A[i][j] + B[i][j];
    }
  }
  return C;
}

function matSub4(A, B) {
  const C = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ];
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      C[i][j] = A[i][j] - B[i][j];
    }
  }
  return C;
}

function identity4() {
  return [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
}

// ============================================================================
// Core Kalman Steps: Init, Predict, Validate, Update
// ============================================================================

/**
 * Creates initial 4D Kalman state from the first valid GPS coordinate.
 */
export function createInitialTrainState(rawLocation, timestampSec, config = {}) {
  const cfg = { ...DEFAULT_KALMAN_CONFIG, ...config };
  const accM = Math.max(cfg.minAccuracyMeters, rawLocation.accuracy || cfg.defaultAccuracyMeters);
  const sigmaLat = metersToLatDeg(accM);
  const sigmaLon = metersToLonDeg(accM, rawLocation.latitude);

  let initVLat = 0;
  let initVLon = 0;

  // Optional warm-start velocity if initial speed & heading are supplied
  if (typeof rawLocation.speedKmh === 'number' && typeof rawLocation.headingDeg === 'number' && rawLocation.speedKmh > 0) {
    const speedMps = rawLocation.speedKmh / 3.6;
    const rad = (rawLocation.headingDeg * Math.PI) / 180;
    initVLat = metersToLatDeg(speedMps * Math.cos(rad));
    initVLon = metersToLonDeg(speedMps * Math.sin(rad), rawLocation.latitude);
  }

  return {
    state: [rawLocation.latitude, rawLocation.longitude, initVLat, initVLon],
    covariance: [
      [Math.max(cfg.initialPosVariance, sigmaLat * sigmaLat), 0, 0, 0],
      [0, Math.max(cfg.initialPosVariance, sigmaLon * sigmaLon), 0, 0],
      [0, 0, cfg.initialVelVariance, 0],
      [0, 0, 0, cfg.initialVelVariance],
    ],
    lastTimestamp: timestampSec,
    lastValidGpsTimestamp: timestampSec,
    outlierRejectCount: 0,
    updatesCount: 1,
  };
}

/**
 * Kalman Prediction Step using Constant Velocity State Transition Model:
 *   x_pred = F(dt) * x
 *   P_pred = F(dt) * P * F(dt)^T + Q(dt)
 */
export function kalmanPredict(state, covariance, deltaTimeSec, config = {}) {
  const cfg = { ...DEFAULT_KALMAN_CONFIG, ...config };
  const dt = Math.max(0.05, Math.min(deltaTimeSec, cfg.maxPredictionHoldSeconds));

  const F = [
    [1, 0, dt, 0],
    [0, 1, 0, dt],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];

  const predictedState = [
    state[0] + state[2] * dt,
    state[1] + state[3] * dt,
    state[2],
    state[3],
  ];

  const qPos = cfg.processNoisePosVarPerSec * dt;
  const qVel = cfg.processNoiseVelVarPerSec * dt;
  const Q = [
    [qPos, 0, 0, 0],
    [0, qPos, 0, 0],
    [0, 0, qVel, 0],
    [0, 0, 0, qVel],
  ];

  const FP = matMul4(F, covariance);
  const FPFt = matMul4(FP, matTranspose4(F));
  const predictedCovariance = matAdd4(FPFt, Q);

  return {
    state: predictedState,
    covariance: predictedCovariance,
  };
}

/**
 * Outlier & Speed Sanity Validation:
 * Rejects impossible teleport jumps or dynamically inflates measurement noise for low accuracy.
 */
export function validateMeasurementOutlier(rawLocation, timestampSec, prevState, config = {}) {
  const cfg = { ...DEFAULT_KALMAN_CONFIG, ...config };
  const accM = Math.max(cfg.minAccuracyMeters, rawLocation.accuracy || cfg.defaultAccuracyMeters);
  const dt = Math.max(cfg.minOutlierCheckDeltaSec, timestampSec - (prevState.lastValidGpsTimestamp || prevState.lastTimestamp));

  const jumpDistanceMeters = haversineDistanceMeters(
    prevState.state[0],
    prevState.state[1],
    rawLocation.latitude,
    rawLocation.longitude
  );

  const impliedSpeedKmh = (jumpDistanceMeters / dt) * 3.6;
  const isPoorAccuracy = accM > cfg.poorAccuracyThresholdMeters;

  if (impliedSpeedKmh > cfg.maxRealisticSpeedKmh * cfg.outlierHardRejectMultiplier && jumpDistanceMeters > 350) {
    return {
      action: 'reject',
      isOutlier: true,
      isPoorAccuracy,
      impliedSpeedKmh,
      jumpDistanceMeters,
      effectiveAccuracyMeters: accM * 10,
      reason: `Unrealistic jump detected (${Math.round(jumpDistanceMeters)}m, ${Math.round(impliedSpeedKmh)} km/h)`,
    };
  }

  if (impliedSpeedKmh > cfg.maxRealisticSpeedKmh && jumpDistanceMeters > 180) {
    return {
      action: 'downweight',
      isOutlier: true,
      isPoorAccuracy,
      impliedSpeedKmh,
      jumpDistanceMeters,
      effectiveAccuracyMeters: Math.max(accM * 4, 150),
      reason: `Sudden GPS spike down-weighted (${Math.round(impliedSpeedKmh)} km/h implied)`,
    };
  }

  return {
    action: 'accept',
    isOutlier: false,
    isPoorAccuracy,
    impliedSpeedKmh,
    jumpDistanceMeters,
    effectiveAccuracyMeters: accM,
    reason: isPoorAccuracy ? 'Low GPS accuracy: favoring Kalman prediction' : 'High-confidence GPS fix',
  };
}

/**
 * Kalman Measurement Update Step:
 * H = [[1, 0, 0, 0], [0, 1, 0, 0]]
 * Computes optimal Kalman Gain K = P * H^T * (H * P * H^T + R)^-1
 */
export function kalmanUpdate(predictedState, predictedCovariance, measuredState, accuracyMeters, config = {}) {
  const cfg = { ...DEFAULT_KALMAN_CONFIG, ...config };
  const refLat = predictedState[0];
  const effAcc = Math.max(cfg.minAccuracyMeters, accuracyMeters || cfg.defaultAccuracyMeters);

  const sigmaLat = metersToLatDeg(effAcc);
  const sigmaLon = metersToLonDeg(effAcc, refLat);
  const r00 = sigmaLat * sigmaLat;
  const r11 = sigmaLon * sigmaLon;

  // Innovation vector y = z - H * x_pred
  const y0 = measuredState[0] - predictedState[0];
  const y1 = measuredState[1] - predictedState[1];

  // S = H * P_pred * H^T + R (top-left 2x2 of P_pred + diag(r00, r11))
  const s00 = predictedCovariance[0][0] + r00;
  const s01 = predictedCovariance[0][1];
  const s10 = predictedCovariance[1][0];
  const s11 = predictedCovariance[1][1] + r11;

  const det = s00 * s11 - s01 * s10;
  if (Math.abs(det) < 1e-24) {
    return {
      state: [...predictedState],
      covariance: predictedCovariance,
      measurementWeight: 0,
    };
  }

  const invS00 = s11 / det;
  const invS01 = -s01 / det;
  const invS10 = -s10 / det;
  const invS11 = s00 / det;

  // K = P_pred * H^T * S^-1 (4x2 matrix; H^T selects columns 0 and 1 of P_pred)
  const K = [
    [0, 0],
    [0, 0],
    [0, 0],
    [0, 0],
  ];
  for (let i = 0; i < 4; i++) {
    const p0 = predictedCovariance[i][0];
    const p1 = predictedCovariance[i][1];
    K[i][0] = p0 * invS00 + p1 * invS10;
    K[i][1] = p0 * invS01 + p1 * invS11;
  }

  // Updated state: x = x_pred + K * y
  const nextState = [
    predictedState[0] + K[0][0] * y0 + K[0][1] * y1,
    predictedState[1] + K[1][0] * y0 + K[1][1] * y1,
    predictedState[2] + K[2][0] * y0 + K[2][1] * y1,
    predictedState[3] + K[3][0] * y0 + K[3][1] * y1,
  ];

  // Compute K * H (4x4 where columns 2,3 are 0)
  const KH = [
    [K[0][0], K[0][1], 0, 0],
    [K[1][0], K[1][1], 0, 0],
    [K[2][0], K[2][1], 0, 0],
    [K[3][0], K[3][1], 0, 0],
  ];

  const I_minus_KH = matSub4(identity4(), KH);
  const nextCovariance = matMul4(I_minus_KH, predictedCovariance);

  // Average positional Kalman gain (0..1) indicates weight placed on measurement vs prediction
  const measurementWeight = Math.max(0, Math.min(1, (K[0][0] + K[1][1]) * 0.5));

  return {
    state: nextState,
    covariance: nextCovariance,
    measurementWeight,
  };
}

/**
 * Full Train Telemetry Processing Pipeline:
 * 1. Compute deltaTime
 * 2. Predict next position
 * 3. Validate outliers / adjust measurement noise
 * 4. Update with measurement (or hold prediction if GPS missing/rejected)
 * 5. Extract filtered latitude & longitude
 * 6. Snap to nearest railway track segment
 * 7. Return updated state + metrics
 */
export function updateTrainPosition(rawLocation, timestampSec, trainState, trackSegments = [], config = {}) {
  const cfg = { ...DEFAULT_KALMAN_CONFIG, ...config };

  // Handle missing / delayed GPS telemetry when prior state exists
  const hasValidGps =
    rawLocation &&
    typeof rawLocation.latitude === 'number' &&
    typeof rawLocation.longitude === 'number' &&
    !Number.isNaN(rawLocation.latitude) &&
    !Number.isNaN(rawLocation.longitude) &&
    !rawLocation.gpsDelayed;

  if (!trainState) {
    if (!hasValidGps) {
      return null;
    }
    const init = createInitialTrainState(rawLocation, timestampSec, cfg);
    const filteredLocation = {
      latitude: init.state[0],
      longitude: init.state[1],
    };
    const trackMatch = snapToNearestRailwayTrack(filteredLocation, trackSegments, {
      uncertainThresholdMeters: cfg.trackUncertainThresholdMeters,
      preferredBearingDeg: rawLocation.headingDeg,
    });

    return {
      ...init,
      filteredLocation,
      trackLocation: trackMatch.snappedLocation,
      trackMatch,
      speedKmh: rawLocation.speedKmh ?? angularVelocityToSpeedKmh(init.state[2], init.state[3], init.state[0]),
      bearingDeg: trackMatch.isOnTrack ? trackMatch.bearingDeg : (rawLocation.headingDeg ?? 0),
      measurementWeight: 1.0,
      noiseReductionMeters: 0,
      isPredicted: false,
      outlierAction: 'accept',
      gpsQualityStatus: (rawLocation.accuracy || cfg.defaultAccuracyMeters) > cfg.poorAccuracyThresholdMeters ? 'low_accuracy' : 'ok',
    };
  }

  // 1. Time delta
  const deltaTime = Math.max(0.05, timestampSec - trainState.lastTimestamp);

  // 2. Prediction step
  const predicted = kalmanPredict(trainState.state, trainState.covariance, deltaTime, cfg);

  // Missing/delayed GPS: hold temporary predicted position on track
  if (!hasValidGps) {
    const filteredLocation = {
      latitude: predicted.state[0],
      longitude: predicted.state[1],
    };
    const trackMatch = snapToNearestRailwayTrack(filteredLocation, trackSegments, {
      uncertainThresholdMeters: cfg.trackUncertainThresholdMeters,
      preferredBearingDeg: trainState.bearingDeg,
    });
    const speedKmh = angularVelocityToSpeedKmh(predicted.state[2], predicted.state[3], predicted.state[0]);

    return {
      ...trainState,
      state: predicted.state,
      covariance: predicted.covariance,
      filteredLocation,
      trackLocation: trackMatch.snappedLocation,
      trackMatch,
      speedKmh,
      bearingDeg: trackMatch.isOnTrack ? trackMatch.bearingDeg : (trainState.bearingDeg ?? 0),
      lastTimestamp: timestampSec,
      measurementWeight: 0,
      noiseReductionMeters: 0,
      isPredicted: true,
      outlierAction: 'missing_gps',
      gpsQualityStatus: 'delayed',
    };
  }

  // 3. Outlier & accuracy check
  const validation = validateMeasurementOutlier(rawLocation, timestampSec, trainState, cfg);
  let nextStateObj;
  let outlierRejectCount = trainState.outlierRejectCount || 0;

  if (validation.action === 'reject') {
    outlierRejectCount += 1;
    nextStateObj = {
      state: predicted.state,
      covariance: predicted.covariance,
      measurementWeight: 0,
    };
  } else {
    nextStateObj = kalmanUpdate(
      predicted.state,
      predicted.covariance,
      [rawLocation.latitude, rawLocation.longitude],
      validation.effectiveAccuracyMeters,
      cfg
    );
  }

  // 4. Extract filtered coordinate
  const filteredLocation = {
    latitude: nextStateObj.state[0],
    longitude: nextStateObj.state[1],
  };

  // Velocity-derived heading fallback
  const velSpeedKmh = angularVelocityToSpeedKmh(
    nextStateObj.state[2],
    nextStateObj.state[3],
    filteredLocation.latitude
  );
  const velBearingDeg =
    velSpeedKmh > 1.5
      ? calculateBearingDeg(
          trainState.state[0],
          trainState.state[1],
          filteredLocation.latitude,
          filteredLocation.longitude
        )
      : (rawLocation.headingDeg ?? trainState.bearingDeg ?? 0);

  // 5. Snap to nearest railway track segment
  const trackMatch = snapToNearestRailwayTrack(filteredLocation, trackSegments, {
    uncertainThresholdMeters: cfg.trackUncertainThresholdMeters,
    preferredBearingDeg: velBearingDeg,
  });

  // Noise reduction delta between raw GPS measurement and Kalman filtered location
  const noiseReductionMeters = haversineDistanceMeters(
    rawLocation.latitude,
    rawLocation.longitude,
    filteredLocation.latitude,
    filteredLocation.longitude
  );

  // 6. Save & return updated state
  return {
    state: nextStateObj.state,
    covariance: nextStateObj.covariance,
    filteredLocation,
    trackLocation: trackMatch.snappedLocation,
    trackMatch,
    speedKmh: Math.round(velSpeedKmh * 10) / 10,
    bearingDeg: trackMatch.isOnTrack ? trackMatch.bearingDeg : velBearingDeg,
    lastTimestamp: timestampSec,
    lastValidGpsTimestamp: validation.action === 'reject' ? trainState.lastValidGpsTimestamp : timestampSec,
    outlierRejectCount,
    updatesCount: (trainState.updatesCount || 0) + 1,
    measurementWeight: Math.round(nextStateObj.measurementWeight * 100) / 100,
    noiseReductionMeters: Math.round(noiseReductionMeters * 10) / 10,
    isPredicted: validation.action === 'reject',
    outlierAction: validation.action,
    outlierReason: validation.reason,
    gpsQualityStatus:
      validation.action === 'reject'
        ? 'outlier_rejected'
        : validation.isPoorAccuracy
          ? 'low_accuracy'
          : 'ok',
  };
}
