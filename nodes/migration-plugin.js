'use strict';

const { DESCRIPTOR } = require('../lib/migration.js');

// PRM-MIG-1: the descriptor is published as a runtime plugin of type redkern-migration-descriptor
// (MIG-ARCH-1); there is no separate HTTP route.
module.exports = function (RED) {
  RED.plugins.registerPlugin('redkern-prom-migration', {
    type: 'redkern-migration-descriptor',
    descriptor: DESCRIPTOR
  });
};
