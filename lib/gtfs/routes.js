const _ = require('lodash');

const utils = require('../utils');

const Route = require('../../models/gtfs/route');
const StopTime = require('../../models/gtfs/stop-time');
const Trip = require('../../models/gtfs/trip');

const getRouteIdsByStopId = async query => {
  const tripIds = await StopTime.find({
    stop_id: query.stop_id
  }, utils.defaultProjection, { timeout: true })
    .distinct('trip_id');

  return Trip.find({}, utils.defaultProjection, { timeout: true })
    .distinct('route_id')
    .where('trip_id').in(tripIds);
};

/*
 * Returns an array of routes that match the query parameters. A `stop_id`
 * parameter may be passed to find all routes that contain that stop.
 */
exports.getRoutes = async (query = {}, projection = utils.defaultProjection, options = { lean: true, timeout: true }) => {
  const routeQuery = _.omit(query, 'stop_id');

  if (query.stop_id !== undefined) {
    const routeIds = await getRouteIdsByStopId(query);
    routeQuery.route_id = { $in: routeIds };
  }

  return Route.find(routeQuery, projection, options);
};
