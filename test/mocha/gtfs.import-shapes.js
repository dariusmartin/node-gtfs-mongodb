/* eslint-env mocha */

const os = require('os');
const path = require('path');

const fs = require('fs-extra');
const mongoose = require('mongoose');
const should = require('should');

const config = require('../config.json');
const gtfs = require('../..');
const Shape = require('../../models/gtfs/shape');

const writeFeed = async (directory, shapesCsv) => {
  await fs.outputFile(path.join(directory, 'agency.txt'), [
    'agency_name,agency_url,agency_timezone',
    'Test Agency,https://example.com,Europe/Paris'
  ].join('\n'));
  await fs.outputFile(path.join(directory, 'shapes.txt'), shapesCsv);
};

const groupedShapes = [
  'shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence,shape_dist_traveled',
  'A,48.856600,2.352200,1,0',
  'A,48.856601,2.352201,2,1',
  'A,48.857500,2.353000,3,140',
  'B,48.860000,2.340000,1,0',
  'B,48.861000,2.341000,2,150'
].join('\n');

const unsortedShapes = [
  'shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence,shape_dist_traveled',
  'A,48.856600,2.352200,1,0',
  'B,48.860000,2.340000,1,0',
  'A,48.856601,2.352201,2,1',
  'B,48.861000,2.341000,2,150',
  'A,48.857500,2.353000,3,140'
].join('\n');

describe('shape simplification during import', function () {
  this.timeout(20000);

  let downloadDir;

  before(async () => {
    await mongoose.connect(config.mongoUrl);
  });

  after(async () => {
    await mongoose.connection.db.dropDatabase();
    await mongoose.connection.close();
  });

  beforeEach(async () => {
    downloadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gtfs-shapes-'));
    await mongoose.connection.db.dropDatabase();
  });

  afterEach(async () => {
    await fs.remove(downloadDir);
  });

  const importFeed = async (shapesCsv, extraConfig = {}) => {
    await writeFeed(downloadDir, shapesCsv);
    await gtfs.import({
      ...config,
      agencies: [{
        agency_key: 'shape-test',
        path: downloadDir
      }],
      ...extraConfig
    });
  };

  it('simplifies grouped shapes at the default 1 meter tolerance', async () => {
    await importFeed(groupedShapes);

    const shapeA = await Shape.find({ agency_key: 'shape-test', shape_id: 'A' }).sort({ shape_pt_sequence: 1 }).lean();
    const shapeB = await Shape.find({ agency_key: 'shape-test', shape_id: 'B' }).sort({ shape_pt_sequence: 1 }).lean();

    shapeA.should.have.length(2);
    shapeA[0].shape_pt_sequence.should.equal(1);
    shapeA[1].shape_pt_sequence.should.equal(3);
    shapeA[0].shape_dist_traveled.should.equal(0);
    shapeA[1].shape_dist_traveled.should.equal(140);
    shapeB.should.have.length(2);
  });

  it('keeps original points when tolerance is 0', async () => {
    await importFeed(groupedShapes, { shapeSimplifyToleranceMeters: 0 });

    const count = await Shape.countDocuments({ agency_key: 'shape-test' });
    count.should.equal(5);
  });

  it('rebuilds unsorted shapes before simplifying them', async () => {
    await importFeed(unsortedShapes);

    const shapeA = await Shape.find({ agency_key: 'shape-test', shape_id: 'A' }).sort({ shape_pt_sequence: 1 }).lean();

    shapeA.should.have.length(2);
    shapeA[0].shape_pt_lat.should.equal(48.856600);
    shapeA[1].shape_pt_lat.should.equal(48.857500);
  });

  it('accepts a custom meter tolerance from the import config', async () => {
    await gtfs.import({
      ...config,
      shapeSimplifyToleranceMeters: 5,
      agencies: [{
        agency_key: 'caltrain',
        path: path.join(__dirname, '../fixture/caltrain_20160406.zip')
      }]
    });

    const count = await Shape.countDocuments({ agency_key: 'caltrain' });
    count.should.equal(899);
  });

  it('rejects an invalid tolerance before writing shapes', async () => {
    await writeFeed(downloadDir, groupedShapes);

    try {
      await gtfs.import({
        ...config,
        shapeSimplifyToleranceMeters: -2,
        agencies: [{
          agency_key: 'shape-test',
          path: downloadDir
        }]
      });
      should.fail('expected invalid tolerance to throw');
    } catch (error) {
      error.message.should.match(/shapeSimplifyToleranceMeters/);
    }

    const count = await Shape.countDocuments({ agency_key: 'shape-test' });
    count.should.equal(0);
  });
});
