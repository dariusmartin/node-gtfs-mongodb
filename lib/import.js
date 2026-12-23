/* eslint-disable no-use-extend-native/no-use-extend-native */

const os = require('os');
const path = require('path');
const { execFile } = require('node:child_process');

const _ = require('lodash');
const fs = require('fs-extra');
const { parse } = require('csv-parse');
const { ZipArchive } = require('archiver');
const unzipper = require('unzipper');

const stripBomStream = require('strip-bom-stream');
const untildify = require('untildify');
const Promise = require('bluebird');

const models = require('../models/models');
const logUtils = require('./log-utils');
const utils = require('./utils');
const {
  loadTurf,
  resolveShapeSimplifyToleranceMeters,
  simplifyShapePoints
} = require('./simplify-shapes');

// Replica sets default to majority since MongoDB 5. Acknowledge the primary
// only, so a large GTFS delete or insert does not wait on a secondary.
const withPrimaryWriteConcern = () => ({ writeConcern: { w: 1 } });

const downloadFiles = async task => {
  task.log(`Downloading GTFS from ${task.agency_url}`);

  task.path = `${task.downloadDir}/${task.agency_key}-gtfs.zip`;

  const response = await fetch(task.agency_url, { method: 'GET', headers: task.agency_headers || {} });

  if (response.status !== 200) {
    throw new Error('Couldn’t download files');
  }

  const buffer = Buffer.from(await response.arrayBuffer());

  await fs.writeFile(task.path, buffer);
  task.log('Download successful');
};

const getTextFiles = async folderPath => {
  const files = await fs.readdir(folderPath);
  return files.filter(filename => filename.slice(-3) === 'txt');
};

const extractZipFile = async (gtfsPath, downloadDir) => {
  await fs.createReadStream(gtfsPath)
    .pipe(unzipper.Extract({ path: downloadDir }))
    .promise();
};

const readFiles = async task => {
  const gtfsPath = untildify(task.path);
  task.log(`Importing GTFS from ${task.path}\r`);
  if (path.extname(gtfsPath) === '.zip') {
    try {
      await extractZipFile(gtfsPath, task.downloadDir);
      const textFiles = await getTextFiles(task.downloadDir);

      // If no .txt files in this directory, check for subdirectories and copy them here
      if (textFiles.length === 0) {
        const files = await fs.readdir(task.downloadDir);
        const folders = files.map(filename => path.join(task.downloadDir, filename)).filter(source => fs.lstatSync(source).isDirectory());

        if (folders.length > 1) {
          throw new Error(`More than one subfolder found in zip file at ${task.path}. Ensure that .txt files are in the top level of the zip file, or in a single subdirectory.`);
        } else if (folders.length === 0) {
          throw new Error(`No .txt files found in ${task.path}. Ensure that .txt files are in the top level of the zip file, or in a single subdirectory.`);
        }

        const subfolderName = folders[0];
        const directoryTextFiles = await getTextFiles(subfolderName);

        if (directoryTextFiles.length === 0) {
          throw new Error(`No .txt files found in ${task.path}. Ensure that .txt files are in the top level of the zip file, or in a single subdirectory.`);
        }

        await Promise.all(directoryTextFiles.map(async fileName => fs.rename(path.join(subfolderName, fileName), path.join(task.downloadDir, fileName))));
      }
    } catch (error) {
      task.error(error);
      throw new Error(`Unable to unzip file ${task.path}`);
    }
  } else {
    // Local file is unzipped, just copy it from there.
    await fs.copy(gtfsPath, task.downloadDir);
  }
};

const removeAgencyIds = async task => {
  const agenciesToKeep = task.agency_ids;

  const filepath = path.join(task.downloadDir, 'agency.txt');

  if (!fs.existsSync(filepath))
    return;

  // Remove old archive

  await fs.remove(task.path);

  // Step 1 : Read the file, filter out the agencies we want to keep, and write it back

  const data = await fs.readFile(filepath, 'utf8');

  const lines = data.split('\n');
  const header = lines.shift();
  const agencyIdColIndex = header.split(',').findIndex(col => col.includes('agency_id'));

  if (agencyIdColIndex === -1) {
    throw new Error('agency_id column not found in agency.txt');
  }

  const filteredLines = lines.filter(line => {
    const agencyId = line.split(',')[agencyIdColIndex];
    return agenciesToKeep.find(toKeepId => agencyId.includes(toKeepId))
  });

  await fs.writeFile(filepath, [header, ...filteredLines].join('\n'));

  // Step 2 : Archive all files that are inside the folder

  const output = fs.createWriteStream(task.path);
  const archive = new ZipArchive();

  archive.pipe(output);

  archive.directory(task.downloadDir, false);

  await archive.finalize();

  await utils.waitAsync(1000);

  // Step 3 : gtfsclean cmd

  const res = await new Promise((resolve, reject) => {
    execFile('gtfsclean', ['-DO', '-o', path.join(task.downloadDir, 'gtfs-out'), task.path], (error, stdout, stderr) => {
      if (error) return reject(error);
      if (stderr) return reject(stderr);
      resolve(stdout);
    });
  });

  task.log(res);

  // Step 4 : Change task.downloadDir to the new folder

  task.downloadDir = `${task.downloadDir}/gtfs-out`;

  task.log(`Filtered agency.txt to keep only ${agenciesToKeep.length} ${utils.pluralize('agency', agenciesToKeep.length)}`);
}

const DELETE_BATCH_SIZE = 50000;

const removeData = async task => {
  // Delete in batches so a large feed cannot keep one Mongo socket busy
  // longer than the GTFS socketTimeoutMS (10 minutes on the API).
  task.log('Removing existing data');

  for (const model of models) {
    const collection = model.model.collection;
    let deletedCount = 0;

    while (true) {
      const docs = await collection.find(
        { agency_key: task.agency_key },
        { projection: { _id: 1 }, limit: DELETE_BATCH_SIZE }
      ).toArray();

      if (docs.length === 0) {
        break;
      }

      const result = await collection.deleteMany(
        { _id: { $in: docs.map(doc => doc._id) } },
        withPrimaryWriteConcern()
      );

      deletedCount += result.deletedCount;
    }

    if (deletedCount > 0) {
      task.log(`Removed ${deletedCount} existing ${model.filenameBase} records`);
    }
  }
};

const INSERT_CHUNK_SIZE = 10000;

const insertLines = async (lines, model) => {
  if (lines.length === 0) {
    return 0;
  }

  await model.collection.insertMany(lines, {
    ordered: true,
    writeConcern: { w: 1 }
  });

  return lines.length;
};

const createGtfsParser = (filepath, task) => {
  const parser = parse({
    columns: true,
    relax_quotes: true,
    trim: true,
    skip_empty_lines: true,
    ...task.csvOptions
  });

  const input = fs.createReadStream(filepath);
  input.pipe(stripBomStream()).pipe(parser);

  return { input, parser };
};

const importStandardFile = async (task, model, filepath) => {
  const { input, parser } = createGtfsParser(filepath, task);
  const lines = [];
  let lineCount = 0;

  try {
    for await (const record of parser) {
      const line = formatLine(record, task, parser.info.lines);

      if (line.loc) {
        task.agency_bounds = utils.extendBounds(task.agency_bounds, line.loc);
      }

      lines.push(line);

      if (lines.length >= INSERT_CHUNK_SIZE) {
        const chunk = lines.splice(0, lines.length);
        lineCount += await insertLines(chunk, model.model);
        task.log(`Importing - ${model.filenameBase}.txt - ${lineCount} lines imported\r`, true);
      }
    }

    if (lines.length > 0) {
      lineCount += await insertLines(lines, model.model);
    }

    task.log(`Importing - ${model.filenameBase}.txt - ${lineCount} lines imported\r`, true);
  } finally {
    input.destroy();
    parser.destroy();
  }
};

const flushInsertBuffer = async (task, model, lines, lineCount) => {
  if (lines.length === 0) {
    return lineCount;
  }

  const nextCount = lineCount + await insertLines(lines.splice(0, lines.length), model.model);
  task.log(`Importing - ${model.filenameBase}.txt - ${nextCount} lines imported\r`, true);
  return nextCount;
};

const shapesFileIsGrouped = async (filepath, task) => {
  const { input, parser } = createGtfsParser(filepath, task);
  const seenShapeIds = new Set();
  let previousShapeId = null;

  try {
    for await (const record of parser) {
      if (!record.shape_id) {
        continue;
      }

      const shapeId = String(record.shape_id);

      if (previousShapeId !== null && shapeId !== previousShapeId && seenShapeIds.has(shapeId)) {
        return false;
      }

      seenShapeIds.add(shapeId);
      previousShapeId = shapeId;
    }

    return true;
  } finally {
    input.destroy();
    parser.destroy();
  }
};

const queueSimplifiedShape = async (task, model, points, insertBuffer, counters) => {
  counters.originalCount += points.length;
  const simplifiedPoints = simplifyShapePoints(points, task.shapeSimplifyToleranceMeters);

  for (const point of simplifiedPoints) {
    insertBuffer.push(point);

    if (insertBuffer.length >= INSERT_CHUNK_SIZE) {
      counters.lineCount = await flushInsertBuffer(task, model, insertBuffer, counters.lineCount);
    }
  }
};

const importShapesFile = async (task, model, filepath) => {
  const groupedByShapeId = await shapesFileIsGrouped(filepath, task);

  if (!groupedByShapeId) {
    task.log('shapes.txt is not grouped by shape_id; buffering every shape before simplification');
  }

  const { input, parser } = createGtfsParser(filepath, task);
  const shapes = new Map();
  const insertBuffer = [];
  const counters = { originalCount: 0, lineCount: 0 };
  let currentShapeId = null;
  let currentPoints = [];

  try {
    for await (const record of parser) {
      const line = formatLine(record, task, parser.info.lines);

      if (!line.shape_id) {
        throw new Error(`Missing shape_id in shapes.txt on line ${parser.info.lines}`);
      }

      if (line.loc) {
        task.agency_bounds = utils.extendBounds(task.agency_bounds, line.loc);
      }

      const shapeId = String(line.shape_id);

      if (groupedByShapeId) {
        if (currentShapeId !== null && shapeId !== currentShapeId) {
          await queueSimplifiedShape(task, model, currentPoints, insertBuffer, counters);
          currentPoints = [];
        }

        currentShapeId = shapeId;
        currentPoints.push(line);
      } else {
        if (!shapes.has(shapeId)) {
          shapes.set(shapeId, []);
        }

        shapes.get(shapeId).push(line);
      }
    }

    if (groupedByShapeId) {
      if (currentPoints.length > 0) {
        await queueSimplifiedShape(task, model, currentPoints, insertBuffer, counters);
      }
    } else {
      for (const [shapeId, points] of shapes) {
        await queueSimplifiedShape(task, model, points, insertBuffer, counters);
        shapes.delete(shapeId);
      }
    }

    counters.lineCount = await flushInsertBuffer(task, model, insertBuffer, counters.lineCount);

    if (task.shapeSimplifyToleranceMeters > 0) {
      task.log(`Importing - shapes.txt - ${counters.lineCount} lines imported after simplifying ${counters.originalCount} points at ${task.shapeSimplifyToleranceMeters} m\r`, true);
    } else {
      task.log(`Importing - shapes.txt - ${counters.lineCount} lines imported\r`, true);
    }
  } finally {
    input.destroy();
    parser.destroy();
  }
};

const formatLine = (line, task, lineNumber) => {
  // Remove null values
  for (const key in line) {
    if (line[key] === null) {
      delete line[key];
    }
  }

  // Add agency_key
  line.agency_key = task.agency_key;

  // Add created_at
  line.created_at = task.created_at;

  // Convert fields that should be int
  const integerFields = [
    'monday',
    'tuesday',
    'wednesday',
    'thursday',
    'friday',
    'saturday',
    'sunday',
    'start_date',
    'end_date',
    'date',
    'exception_type',
    'shape_pt_sequence',
    'payment_method',
    'transfers',
    'transfer_duration',
    'feed_start_date',
    'feed_end_date',
    'headway_secs',
    'exact_times',
    'route_type',
    'direction_id',
    'location_type',
    'wheelchair_boarding',
    'stop_sequence',
    'pickup_type',
    'drop_off_type',
    'use_stop_sequence',
    'transfer_type',
    'min_transfer_time',
    'wheelchair_accessible',
    'bikes_allowed',
    'timepoint',
    'timetable_sequence',
    'include_exceptions',
    'show_trip_continuation'
  ];

  integerFields.forEach(fieldName => {
    if (line[fieldName]) {
      line[fieldName] = Number.parseInt(line[fieldName], 10);
    } else {
      delete line[fieldName];
    }
  });

  // Convert fields that should be float
  const floatFields = [
    'price',
    'shape_dist_traveled',
    'shape_pt_lat',
    'shape_pt_lon',
    'stop_lat',
    'stop_lon'
  ];

  floatFields.forEach(fieldName => {
    if (line[fieldName]) {
      line[fieldName] = Number.parseFloat(line[fieldName]);
    } else {
      delete line[fieldName];
    }
  });

  // Check for valid coordinates
  const latitudeFields = [
    'shape_pt_lat',
    'stop_lat'
  ];

  for (const fieldName of latitudeFields) {
    if (line[fieldName] !== undefined) {
      if (line[fieldName] < -90 || line[fieldName] > 90) {
        throw new Error(`Invalid latitude in ${fieldName} on ${lineNumber}`);
      }
    }
  }

  const longitudeFields = [
    'shape_pt_lon',
    'stop_lon'
  ];

  for (const fieldName of longitudeFields) {
    if (line[fieldName] !== undefined) {
      if (line[fieldName] < -180 || line[fieldName] > 180) {
        throw new Error(`Invalid longitude in ${fieldName} on ${lineNumber}`);
      }
    }
  }

  // Convert to midnight timestamp
  const timestampFormat = [
    'start_time',
    'end_time',
    'arrival_time',
    'departure_time'
  ];

  for (const fieldName of timestampFormat) {
    if (line[fieldName]) {
      line[`${fieldName}stamp`] = utils.calculateHourTimestamp(line[fieldName]);
    }
  }

  // Make lat/lon array for stops
  if (line.stop_lat && line.stop_lon) {
    line.loc = [
      line.stop_lon,
      line.stop_lat
    ];

    // If coordinates are not specified, use [0,0]
    if (Number.isNaN(line.loc[0])) {
      line.loc[0] = 0;
    }

    if (Number.isNaN(line.loc[1])) {
      line.loc[1] = 0;
    }
  }

  // Make lat/long for shapes
  if (line.shape_pt_lat && line.shape_pt_lon) {
    line.loc = [line.shape_pt_lon, line.shape_pt_lat];
  }

  return line;
};

const importFiles = async task => {
  for (const model of models) {
    if (task.exclude && _.includes(task.exclude, model.filenameBase)) {
      task.log(`Skipping - ${model.filenameBase}.txt\r`);
      continue;
    }

    const filepath = path.join(task.downloadDir, `${model.filenameBase}.txt`);

    if (!fs.existsSync(filepath)) {
      if (!model.nonstandard) {
        task.log(`Importing - ${model.filenameBase}.txt - No file found\r`);
      }

      continue;
    }

    task.log(`Importing - ${model.filenameBase}.txt\r`);

    if (model.filenameBase === 'shapes') {
      await importShapesFile(task, model, filepath);
    } else {
      await importStandardFile(task, model, filepath);
    }
  }
};

const postProcess = async task => {
  task.log('Post Processing data');

  const agencyModel = _.find(models, { filenameBase: 'agency' });
  const agencyCenter = utils.boundsCenter(task.agency_bounds);

  if (agencyCenter) {
    await agencyModel.model.collection.updateMany({
      agency_key: task.agency_key
    }, {
      $set: {
        agency_bounds: task.agency_bounds,
        agency_center: agencyCenter
      }
    }, withPrimaryWriteConcern());
  }
};

const ensureIndexes = config => {
  return Promise.all(models.map(model => {
    if (config.dataExpireAfterSeconds === undefined) {
      // Remove any TTL expiration index and ignore errors
      model.model.collection.dropIndex({ created_at: 1 }).catch(() => null);
    } else {
      // Set TTL expiration index if specified in configs
      model.model.schema.index({ created_at: 1 }, { expireAfterSeconds: config.dataExpireAfterSeconds });
    }

    return model.model.ensureIndexes();
  }));
};

module.exports = async config => {
  const log = logUtils.log(config);
  const logError = logUtils.logError(config);

  const agencyCount = config.agencies.length;
  log(`Starting GTFS import for ${agencyCount} ${utils.pluralize('file', agencyCount)}`);

  await Promise.mapSeries(config.agencies, async agency => {
    if (!agency.agency_key) {
      throw new Error('No Agency Key provided.');
    }

    if (!agency.url && !agency.path) {
      throw new Error('No Agency URL or path provided.');
    }

    const downloadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gtfs-'));

    try {
      const task = {
        exclude: agency.exclude,
        agency_key: agency.agency_key,
        agency_url: agency.url,
        agency_headers: agency.headers || false,
        agency_ids: agency.keepOnlyAgencies || [],
        downloadDir,
        path: agency.path,
        skipDelete: config.skipDelete,
        csvOptions: config.csvOptions || {},
        shapeSimplifyToleranceMeters: resolveShapeSimplifyToleranceMeters(config, agency),
        log: (message, overwrite) => {
          log(`${task.agency_key}: ${message}`, overwrite);
        },
        error: message => {
          logError(message);
        },
        created_at: new Date()
      };

      if (task.agency_url) {
        await downloadFiles(task);
      }

      await readFiles(task);

      if (task.agency_ids?.length > 0)
        await removeAgencyIds(task);

      const shapesPath = path.join(task.downloadDir, 'shapes.txt');
      const shapesExcluded = task.exclude && _.includes(task.exclude, 'shapes');

      if (task.shapeSimplifyToleranceMeters > 0 && !shapesExcluded && fs.existsSync(shapesPath)) {
        loadTurf();
        task.log(`Simplifying shapes with a ${task.shapeSimplifyToleranceMeters} m tolerance`);
      }

      // Override using --skipDelete command line argument or `skipDelete` in config.json
      if (task.skipDelete === true) {
        task.log('Skipping deletion of existing data');
      } else {
        await removeData(task);
      }

      await importFiles(task);
      await postProcess(task);
      await ensureIndexes(config);

      task.log('Completed GTFS import');
    } finally {
      await fs.rm(downloadDir, { recursive: true, force: true });
    }
  });

  log(`Completed GTFS import for ${agencyCount} ${utils.pluralize('file', agencyCount)}\n`);
};
