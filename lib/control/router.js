'use strict';

/**
 * lib/control/router.js
 * ══════════════════════════════════════════════════════
 * Re-export shim — canonical implementation lives at lib/control/router/control-router.js
 *
 * This file exists for backward compatibility with existing imports:
 *   require('../control/router')
 *
 * Per PURPCLAW_DRIVER_SDK_SPEC.md, the canonical package shape is:
 *   lib/control/router/
 *     ├── control-router.js
 *     ├── capability-resolver.js
 *     └── fallback-policy.js
 *
 * Always import from this shim; never from the deeper files directly.
 */

module.exports = require('./router/control-router');
