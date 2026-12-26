
'use strict';
const os = require('os');
console.log('BEFORE patch:', os.homedir());
// Patch
const cache = require.cache;
const osKey = require.resolve('os');
const fakeOs = { homedir: () => '/FAKE_HOME', tmpdir: () => os.tmpdir() };
cache[osKey] = { id: osKey, filename: osKey, loaded: true, exports: fakeOs };
// Clear any already-captured closure in os module
const os2 = require('os');
console.log('AFTER patch via require:', os2.homedir());
// Does the patched os.homedir() work?
console.log('os.homedir() directly:', os.homedir());
console.log('require(os).homedir():', require('os').homedir());
