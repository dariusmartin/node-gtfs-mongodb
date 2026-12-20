/* eslint-env mocha */

const should = require('should');

const {
  DEFAULT_SHAPE_SIMPLIFY_TOLERANCE_METERS,
  resolveShapeSimplifyToleranceMeters,
  simplifyShapePoints
} = require('../../lib/simplify-shapes');

const point = (sequence, lat, lon, dist) => ({
  shape_id: 'shape-1',
  shape_pt_sequence: sequence,
  shape_pt_lat: lat,
  shape_pt_lon: lon,
  shape_dist_traveled: dist,
  loc: [lon, lat]
});

describe('lib/simplify-shapes.js', () => {
  it('defaults to a 1 meter tolerance', () => {
    DEFAULT_SHAPE_SIMPLIFY_TOLERANCE_METERS.should.equal(1);
    resolveShapeSimplifyToleranceMeters({}).should.equal(1);
  });

  it('lets an agency override the import tolerance', () => {
    resolveShapeSimplifyToleranceMeters(
      { shapeSimplifyToleranceMeters: 1 },
      { shapeSimplifyToleranceMeters: 5 }
    ).should.equal(5);
  });

  it('rejects a negative or invalid tolerance', () => {
    (() => resolveShapeSimplifyToleranceMeters({ shapeSimplifyToleranceMeters: -1 })).should.throw();
    (() => resolveShapeSimplifyToleranceMeters({ shapeSimplifyToleranceMeters: 'far' })).should.throw();
  });

  it('keeps every point when tolerance is 0, after sorting by sequence', () => {
    const points = [
      point(3, 48.858, 2.352, 30),
      point(1, 48.856, 2.350, 0),
      point(2, 48.857, 2.351, 15)
    ];

    const simplified = simplifyShapePoints(points, 0);

    simplified.map(item => item.shape_pt_sequence).should.deepEqual([1, 2, 3]);
    simplified.should.have.length(3);
  });

  it('drops nearly colinear interior points at 1 meter and keeps endpoints', () => {
    const points = [
      point(1, 48.856600, 2.352200, 0),
      point(2, 48.856601, 2.352201, 1),
      point(3, 48.857500, 2.353000, 140)
    ];

    const simplified = simplifyShapePoints(points, 1);

    simplified.should.have.length(2);
    simplified[0].shape_pt_sequence.should.equal(1);
    simplified[1].shape_pt_sequence.should.equal(3);
    simplified[0].shape_dist_traveled.should.equal(0);
    simplified[1].shape_dist_traveled.should.equal(140);
    simplified[0].shape_pt_lat.should.equal(48.856600);
    simplified[1].shape_pt_lon.should.equal(2.353000);
  });

  it('keeps a sharp corner that exceeds the meter tolerance', () => {
    const points = [
      point(1, 48.856600, 2.352200),
      point(2, 48.857600, 2.352200),
      point(3, 48.857600, 2.353400)
    ];

    const simplified = simplifyShapePoints(points, 1);

    simplified.should.have.length(3);
    simplified.map(item => item.shape_pt_sequence).should.deepEqual([1, 2, 3]);
  });

  it('returns the original points when a shape has two points or fewer', () => {
    const points = [
      point(1, 48.8566, 2.3522),
      point(2, 48.8575, 2.3530)
    ];

    simplifyShapePoints(points, 1).should.have.length(2);
    simplifyShapePoints([points[0]], 1).should.have.length(1);
  });
});
