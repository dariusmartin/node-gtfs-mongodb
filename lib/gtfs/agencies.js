const utils = require('../utils');

const Agency = require('../../models/gtfs/agency');

/*
 * Returns an array of all agencies that match the query parameters.
 */
exports.getAgencies = (query = {}, projection = utils.defaultProjection, options = { lean: true, timeout: true }) => {
  return Agency.find(query, projection, options);
};
