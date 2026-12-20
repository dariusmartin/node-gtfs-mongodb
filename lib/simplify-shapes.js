const DEFAULT_SHAPE_SIMPLIFY_TOLERANCE_METERS = 1;
const METERS_PER_DEGREE = 111320;
const MIN_COS_LAT = 1e-6;

let turf;

const loadTurf = () => {
  if (turf) {
    return turf;
  }

  try {
    turf = require('@turf/turf');
    return turf;
  } catch (error) {
    throw new Error('Shape simplification requires @turf/turf as a peer dependency. Install @turf/turf, or set shapeSimplifyToleranceMeters to 0 to import original shape points.');
  }
};

const resolveShapeSimplifyToleranceMeters = (config = {}, agency = {}) => {
  const rawValue = agency.shapeSimplifyToleranceMeters ?? config.shapeSimplifyToleranceMeters ?? DEFAULT_SHAPE_SIMPLIFY_TOLERANCE_METERS;
  const tolerance = Number(rawValue);

  if (!Number.isFinite(tolerance) || tolerance < 0) {
    throw new Error('shapeSimplifyToleranceMeters must be a finite number greater than or equal to 0.');
  }

  return tolerance;
};

const compareShapePoints = (pointA, pointB) => {
  const sequenceA = Number.isFinite(pointA.shape_pt_sequence) ? pointA.shape_pt_sequence : 0;
  const sequenceB = Number.isFinite(pointB.shape_pt_sequence) ? pointB.shape_pt_sequence : 0;
  return sequenceA - sequenceB;
};

const sortShapePoints = points => {
  return points.slice().sort(compareShapePoints);
};

const projectShapePoints = points => {
  let latitudeSum = 0;

  for (const point of points) {
    latitudeSum += point.shape_pt_lat;
  }

  const meanLatitude = latitudeSum / points.length;
  const cosLat = Math.cos(meanLatitude * Math.PI / 180);
  const metersPerDegreeLon = METERS_PER_DEGREE * (Math.abs(cosLat) < MIN_COS_LAT ? MIN_COS_LAT : cosLat);
  const originLon = points[0].shape_pt_lon;
  const originLat = points[0].shape_pt_lat;

  return points.map(point => ([
    (point.shape_pt_lon - originLon) * metersPerDegreeLon,
    (point.shape_pt_lat - originLat) * METERS_PER_DEGREE
  ]));
};

const mapSimplifiedPoints = (orderedPoints, projectedPoints, simplifiedCoordinates) => {
  const indexByCoordinate = new Map();

  for (let index = 0; index < projectedPoints.length; index++) {
    indexByCoordinate.set(projectedPoints[index], index);
  }

  const keptPoints = [];
  let previousIndex = -1;

  for (const coordinate of simplifiedCoordinates) {
    let index = indexByCoordinate.get(coordinate);

    if (index === undefined) {
      index = projectedPoints.findIndex((candidate, candidateIndex) => (
        candidateIndex > previousIndex &&
        candidate[0] === coordinate[0] &&
        candidate[1] === coordinate[1]
      ));
    }

    if (index === undefined || index < 0 || index <= previousIndex) {
      return null;
    }

    keptPoints.push(orderedPoints[index]);
    previousIndex = index;
  }

  return keptPoints;
};

const ensureEndpoints = (orderedPoints, keptPoints) => {
  if (keptPoints.length === 0) {
    return orderedPoints.slice();
  }

  const result = keptPoints.slice();

  if (result[0] !== orderedPoints[0]) {
    result.unshift(orderedPoints[0]);
  }

  if (result[result.length - 1] !== orderedPoints[orderedPoints.length - 1]) {
    result.push(orderedPoints[orderedPoints.length - 1]);
  }

  return result;
};

const isValidSimplifiedShape = (orderedPoints, keptPoints) => {
  if (orderedPoints.length === 0) {
    return keptPoints.length === 0;
  }

  if (keptPoints.length === 0 || keptPoints.length > orderedPoints.length) {
    return false;
  }

  if (keptPoints[0] !== orderedPoints[0] || keptPoints[keptPoints.length - 1] !== orderedPoints[orderedPoints.length - 1]) {
    return false;
  }

  const originalPoints = new Set(orderedPoints);

  for (const point of keptPoints) {
    if (!originalPoints.has(point)) {
      return false;
    }
  }

  return true;
};

/*
 * Simplify one GTFS shape with Douglas-Peucker.
 * toleranceMeters <= 0 keeps every original point, still sorted by sequence.
 * Original coordinates, shape_id and shape_dist_traveled are preserved.
 */
const simplifyShapePoints = (points, toleranceMeters) => {
  if (!Array.isArray(points) || points.length === 0) {
    return [];
  }

  const orderedPoints = sortShapePoints(points);

  if (toleranceMeters <= 0 || orderedPoints.length <= 2) {
    return orderedPoints;
  }

  const turfLib = loadTurf();
  const projectedPoints = projectShapePoints(orderedPoints);

  try {
    const simplified = turfLib.simplify(turfLib.lineString(projectedPoints), {
      tolerance: toleranceMeters,
      highQuality: true,
      mutate: true
    });

    const keptPoints = mapSimplifiedPoints(orderedPoints, projectedPoints, simplified.geometry.coordinates);

    if (!keptPoints) {
      return orderedPoints;
    }

    const completedPoints = ensureEndpoints(orderedPoints, keptPoints);

    if (!isValidSimplifiedShape(orderedPoints, completedPoints)) {
      return orderedPoints;
    }

    return completedPoints;
  } catch (error) {
    return orderedPoints;
  }
};

module.exports = {
  DEFAULT_SHAPE_SIMPLIFY_TOLERANCE_METERS,
  loadTurf,
  resolveShapeSimplifyToleranceMeters,
  simplifyShapePoints,
  sortShapePoints
};
