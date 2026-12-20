/* eslint-env mocha */
/* eslint-disable max-nested-callbacks */

const path = require('path');
const fs = require('fs');

const { parse } = require('csv-parse');
const mongoose = require('mongoose');
const should = require('should');
const unzipper = require('unzipper');

const config = require('../config.json');
const gtfs = require('../..');
const models = require('../../models/models');

const agenciesFixturesUrl = [{
  agency_key: 'caltrain',
  url: 'http://data.trilliumtransit.com/gtfs/caltrain-ca-us/caltrain-ca-us.zip'
}];

const agenciesFixturesLocal = [{
  agency_key: 'caltrain',
  path: path.join(__dirname, '../fixture/caltrain_20160406.zip')
}];

describe('lib/import.js', function () {
  const extractZipFile = async (zipPath, outputPath) => {
    await fs.createReadStream(zipPath)
      .pipe(unzipper.Extract({ path: outputPath }))
      .promise();
  };

  before(async () => {
    await mongoose.connect(config.mongoUrl);
  });

  after(async () => {
    await mongoose.connection.db.dropDatabase();
    await mongoose.connection.close();
  });

  this.timeout(10000);
  describe('Download and import from different GTFS sources', () => {
    it('should be able to download and import from HTTP', async () => {
      await mongoose.connection.db.dropDatabase();
      config.agencies = agenciesFixturesUrl;
      await gtfs.import(config);
    });

    it('should be able to download and import from local filesystem', async () => {
      await mongoose.connection.db.dropDatabase();
      config.agencies = agenciesFixturesLocal;
      await gtfs.import(config);
    });
  });

  describe('Verify data imported into database', () => {
    config.agencies = agenciesFixturesLocal;

    const countData = {};
    const temporaryDir = path.join(__dirname, '../fixture/tmp/');

    before(async () => {
      await extractZipFile(agenciesFixturesLocal[0].path, temporaryDir);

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

    for (const model of models) {
      it(`should import ${model.filenameBase === 'shapes' ? 'simplified' : 'the same number of'} ${model.filenameBase}`, async () => {
        const result = await model.model.collection.estimatedDocumentCount({});

        if (model.filenameBase === 'shapes') {
          result.should.be.above(0);
          result.should.be.below(countData[model.filenameBase]);
        } else {
          result.should.equal(countData[model.filenameBase]);
        }
      });
    }
  });
});
