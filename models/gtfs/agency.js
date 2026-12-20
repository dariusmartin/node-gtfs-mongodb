const mongoose = require('mongoose');

const Agency = mongoose.model('Agency', new mongoose.Schema({
  created_at: {
    type: Date,
    default: Date.now,
    required: true
  },
  agency_key: {
    type: String,
    required: true,
    index: true
  },
  agency_id: String,
  agency_name: {
    type: String,
    required: true
  },
  agency_url: {
    type: String,
    required: true
  },
  agency_timezone: {
    type: String,
    required: true
  },
  agency_lang: String,
  agency_phone: String,
  agency_fare_url: String,
  agency_email: String,
  agency_bounds: {
    sw: {
      type: Array
    },
    ne: {
      type: Array
    }
  },
  agency_center: {
    type: [Number]
  }
}));

module.exports = Agency;
