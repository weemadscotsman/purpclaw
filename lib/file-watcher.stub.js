'use strict';
module.exports = {
  createFileWatcher: () => ({ close: function() {} }),
  makeReloadCallbacks: function() { return {}; },
  rebuildSkillRegistry: function() {},
  rebuildBOM: function() {},
  clearRequireCache: function() {},
};
