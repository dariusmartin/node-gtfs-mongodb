/* eslint-env mocha */
/* eslint-disable max-nested-callbacks */

const path = require('path');
const fs = require('fs-extra');

const { parse } = require('csv-parse');
const mongoose = require('mongoose');
const should = require('should');
const unzipper = require('unzipper');

const config = require('../config.json');
const gtfs = require('../..');
const models = require('../../models/models');

// Setup fixtures
const agenciesFixtures = [{
  agency_key: 'caltrain',
  path: path.join(__dirname, '../fixture/caltrain_20160406.zip')
}];

const agencyKey = agenciesFixtures[0].agency_key;

config.agencies = agenciesFixtures;

describe('lib/export.js', function () {
  const extractZipFile = async (zipPath, outputPath) => {
    await fs.createReadStream(zipPath)
      .pipe(unzipper.Extract({ path: outputPath }))
      .promise();
  };

  before(async () => {
    await mongoose.connect(config.mongoUrl);
    await mongoose.connection.db.dropDatabase();
    await gtfs.import(config);
  });

  after(async () => {
    await mongoose.connection.db.dropDatabase();
    await mongoose.connection.close();
  });

  this.timeout(10000);
  describe('Export GTFS', () => {
    it('should be able to export GTFS', async () => {
      config.agencies = agenciesFixtures;
      await gtfs.export(config);
    });
  });

  describe('Verify data exported', () => {
    config.agencies = agenciesFixtures;

    const countData = {};
    const temporaryDir = path.join(__dirname, '../fixture/tmp/');

    before(async () => {
      await extractZipFile(agenciesFixtures[0].path, temporaryDir);

      await Promise.all(models.map(model => {
        const filePath = path.join(temporaryDir, `${model.filenameBase}.txt`);

        // GTFS has optional files
        if (!fs.existsSync(filePath)) {
          countData[model.filenameBase] = 0;
          return false;
        }

        const parser = parse({
          columns: true,
          relax_quotes: true,
          trim: true
        }, (err, data) => {
          if (err) {
            throw new Error(err);
          }

          countData[model.filenameBase] = data.length;
        });

        return fs.createReadStream(filePath)
          .pipe(parser)
          .on('error', err => {
            countData[model.collection] = 0;
            throw new Error(err);
          });
      }));

      await mongoose.connection.db.dropDatabase();
      await gtfs.import(config);
    });

    after(async () => {
      await fs.remove(path.join(process.cwd(), 'gtfs-export', agencyKey));
    });

    for (const model of models) {
      it(`should export ${model.filenameBase === 'shapes' ? 'simplified' : 'the same number of'} ${model.filenameBase}`, done => {
        const filePath = path.join(process.cwd(), 'gtfs-export', agencyKey, `${model.filenameBase}.txt`);

        // GTFS has optional files
        if (!fs.existsSync(filePath)) {
          const result = 0;
          result.should.equal(countData[model.filenameBase]);
          return done();
        }

        const parser = parse({
          columns: true,
          relax_quotes: true,
          trim: true
        }, (err, data) => {
          if (err) {
            throw new Error(err);
          }

          should.not.exist(err);

          if (model.filenameBase === 'shapes') {
            data.length.should.be.above(0);
            data.length.should.be.below(countData[model.filenameBase]);
          } else {
            data.length.should.equal(countData[model.filenameBase]);
          }
          done();
        });

        return fs.createReadStream(filePath)
          .pipe(parser)
          .on('error', err => {
            should.not.exist(err);
          });
      });
    }
  });
});
