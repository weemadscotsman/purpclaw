'use strict';

const fs = require('fs');
const path = require('path');

// Load schemas from disk once — they are static definitions.
const SCHEMA_DIR = path.resolve(__dirname);
let _envelopeSchema = null;
let _querySchema = null;

function loadEnvelopeSchema() {
  if (_envelopeSchema) return _envelopeSchema;
  try {
    _envelopeSchema = JSON.parse(fs.readFileSync(path.join(SCHEMA_DIR, 'memory-envelope.schema.json'), 'utf8'));
  } catch {
    _envelopeSchema = null;
  }
  return _envelopeSchema;
}

function loadQuerySchema() {
  if (_querySchema) return _querySchema;
  try {
    _querySchema = JSON.parse(fs.readFileSync(path.join(SCHEMA_DIR, 'query.schema.json'), 'utf8'));
  } catch {
    _querySchema = null;
  }
  return _querySchema;
}

/** Simple JSON Schema draft-07 validator (no external dep). */
class JsonSchemaValidator {
  constructor(schema) { this.schema = schema; }

  validate(instance, pointer = '') {
    const errors = [];
    this._validate(this.schema, instance, '', errors);
    return errors.length ? errors : null;
  }

  _validate(schema, instance, path, errors) {
    if (!schema || schema === true) return;
    if (schema === false) { errors.push({ path, message: 'not allowed' }); return; }
    const { type, enum: enumVals, const: constVal, properties, required, additionalProperties,
            items, minItems, maxItems, minimum, maximum, minimum: min2, maximum: max2,
            pattern, format, $ref } = schema;

    if ($ref) { /* Local refs only — resolve and recurse */ }

    if (enumVals) {
      if (!enumVals.includes(instance)) errors.push({ path, message: `must be one of ${enumVals.join(', ')}` });
      return;
    }
    if (constVal !== undefined) {
      if (instance !== constVal) errors.push({ path, message: `must be ${JSON.stringify(constVal)}` });
      return;
    }
    if (type) {
      const types = Array.isArray(type) ? type : [type];
      const instType = instance === null ? 'null' : Array.isArray(instance) ? 'array' : typeof instance;
      // JS doesn't distinguish integer vs number — accept number as integer
      const effectiveType = (type === 'integer' && instType === 'number') ? 'integer' : instType;
      if (!types.includes(effectiveType)) errors.push({ path, message: `expected ${type}, got ${instType}` });
    }
    if (properties && typeof instance === 'object' && instance !== null && !Array.isArray(instance)) {
      for (const req of (required || [])) {
        if (!(req in instance)) errors.push({ path, message: `missing required property '${req}'` });
      }
      for (const [k, v] of Object.entries(instance)) {
        if (properties[k]) this._validate(properties[k], v, `${path}/${k}`, errors);
        else if (additionalProperties === false) errors.push({ path: `${path}/${k}`, message: 'additional property not allowed' });
      }
    }
    if (items && Array.isArray(instance)) {
      if (minItems && instance.length < minItems) errors.push({ path, message: `minItems ${minItems}` });
      if (maxItems && instance.length > maxItems) errors.push({ path, message: `maxItems ${maxItems}` });
      instance.forEach((item, i) => this._validate(items, item, `${path}[${i}]`, errors));
    }
    if (minimum !== undefined && instance < minimum) errors.push({ path, message: `< ${minimum}` });
    if (max2 !== undefined && instance > max2) errors.push({ path, message: `> ${max2}` });
    if (min2 !== undefined && instance < min2) errors.push({ path, message: `< ${min2}` });
    if (max2 !== undefined && instance > max2) errors.push({ path, message: `> ${max2}` });
    if (minimum !== undefined && instance < minimum) errors.push({ path, message: `< ${minimum}` });
    if (pattern && typeof instance === 'string') {
      try { if (!new RegExp(pattern).test(instance)) errors.push({ path, message: `pattern mismatch: ${pattern}` }); }
      catch { /* invalid pattern in schema — skip */ }
    }
    if (format === 'date-time' && typeof instance === 'string') {
      if (isNaN(Date.parse(instance))) errors.push({ path, message: 'invalid ISO 8601 date-time' });
    }
  }
}

/** Generate a memoryId. */
function genMemoryId(prefix = 'mem') {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 9);
  return `${prefix}_${ts}_${rand}`;
}

/** Canonical layer list. */
const LAYERS = ['episodic', 'semantic', 'procedural', 'symbolic', 'temporal', 'counterfactual', 'affective'];

/** Validate a memory envelope. Returns null if valid, array of errors if not. */
function validateEnvelope(envelope) {
  const schema = loadEnvelopeSchema();
  if (!schema) return [{ path: '', message: 'schema not found' }];
  const validator = new JsonSchemaValidator(schema);
  const errs = validator.validate(envelope);
  if (errs) return errs;
  // Additional semantic checks
  if (!LAYERS.includes(envelope.layer)) return [{ path: 'layer', message: `unknown layer '${envelope.layer}'` }];
  if (envelope.content && typeof envelope.content.summary !== 'string') {
    return [{ path: 'content.summary', message: 'summary must be a string' }];
  }
  if (envelope.truth && (envelope.truth.confidence < 0 || envelope.truth.confidence > 1)) {
    return [{ path: 'truth.confidence', message: 'confidence must be 0–1' }];
  }
  return null;
}

/** Validate a query. Returns null if valid, array of errors if not. */
function validateQuery(query) {
  const schema = loadQuerySchema();
  if (!schema) return [{ path: '', message: 'query schema not found' }];
  const validator = new JsonSchemaValidator(schema);
  return validator.validate(query);
}

/** Build a full envelope from minimal fields (backwards-compat helper). */
function makeEnvelope({ layer, kind, content, scope = {}, lineage = {}, truth = {}, options = {} }) {
  const now = new Date().toISOString();
  return {
    memoryId: options.memoryId || genMemoryId(),
    layer: layer || 'episodic',
    kind: kind || 'tool_result',
    scope: {
      organisation: scope.organisation || 'purpclaw',
      project:     scope.project     || null,
      workspace:   scope.workspace   || 'canonical',
      agent:       scope.agent       || null,
      user:        scope.user        || 'operator',
      sessionId:   scope.sessionId   || lineage.sessionId || null,
      taskId:      scope.taskId      || lineage.taskId    || null,
      namespace:   scope.namespace   || null,
    },
    lineage: {
      sessionId: lineage.sessionId || scope.sessionId || null,
      taskId: lineage.taskId || scope.taskId || null,
      runId: lineage.runId || null,
      traceId: lineage.traceId || null,
      parentMemoryId: lineage.parentMemoryId || null,
    },
    content: {
      summary: content?.summary || content || '',
      details: content?.details || {},
      entities: content?.entities || [],
      tags: content?.tags || [],
    },
    truth: {
      status: truth.status || 'asserted',
      confidence: truth.confidence ?? 0.8,
      sourceType: truth.sourceType || 'agent_reasoning',
      sources: truth.sources || [],
      evidence: truth.evidence || [],
    },
    time: {
      createdAt: now,
      validFrom: options.validFrom || now,
      validUntil: null,
      supersedes: [],
    },
    policy: {
      sensitivity: options.sensitivity || 'internal',
      retention: options.retention || 'durable',
      mutable: options.mutable !== false,
      requiresApproval: options.requiresApproval || false,
    },
  };
}

module.exports = {
  LAYERS,
  genMemoryId,
  validateEnvelope,
  validateQuery,
  makeEnvelope,
  JsonSchemaValidator,
};
