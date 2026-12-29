'use strict';

const SG3Driver = require('../sg3_dimmer/driver');
const { sg3Listing } = require('../../lib/SG3Device');

// Smart Plug 3.0: the SG Smart 3.0 plugs of the 3.0 network whose keys the
// SG account kept, listed as the 3.0 dimmers are (drivers/sg3_dimmer), from
// the account alone: the pairing scan does not know a plug
// (lib/sg3/advert.js). The device is lib/SG3Device.js, as the dimmers': on
// and off only, without dim, set and read as a LEDDim Smart 3.0 (assumed,
// not tried with a device), and a socket in Homey. It may not carry Homey's
// link (lib/sgProducts.js): that goes through a LEDDim Smart 3.0 or a 2-pole
// 3.0 of the same home.
const LISTING = sg3Listing('sg3_plug');

class SG3PlugDriver extends SG3Driver {
  _pairing() {
    return SG3Driver.accountPairing(LISTING, 'Smart Plug 3.0');
  }
}

module.exports = SG3PlugDriver;
module.exports.LISTING = LISTING;
