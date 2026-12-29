'use strict';

const SG3Driver = require('../sg3_dimmer/driver');
const { sg3Listing } = require('../../lib/SG3Device');

// LEDDim Smart Pill 3.0: the SG Smart 3.0 Pills (LEDDim Smart Pill 3.0 and
// Pill Micro 3.0, and the two Smart Pill ON-OFF Micro 3.0) of the 3.0 network
// whose keys the SG account kept, listed as the 3.0 dimmers are
// (drivers/sg3_dimmer), from the account alone: the pairing scan does not
// know a Pill (lib/sg3/advert.js). The device is lib/SG3Device.js, as the
// dimmers': set and read as a LEDDim Smart 3.0 (assumed, not tried with a
// device), the two that are on and off only without dim. None of them may
// carry Homey's link (lib/sgProducts.js): that goes through a LEDDim Smart
// 3.0 or a 2-pole 3.0 of the same home.
const LISTING = sg3Listing('sg3_pill');

class SG3PillDriver extends SG3Driver {
  _pairing() {
    return SG3Driver.accountPairing(LISTING, 'LEDDim Smart Pill 3.0');
  }
}

module.exports = SG3PillDriver;
module.exports.LISTING = LISTING;
