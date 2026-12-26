'use strict';

// Dynamic handlers share the canonical MCP result boundary with registry tools.
// Preserve structured failure flags instead of converting objects to prose.
function normalizeDynamicSkillResult(value) {
  if (value == null || (typeof value === 'string' && !value.trim())) {
    return { ok: false, isError: true, error: 'EMPTY_SKILL_RESULT', content: [] };
  }
  if (typeof value !== 'object') {
    return { ok: true, content: [{ type: 'text', text: String(value).substring(0, 8000) }] };
  }
  const error = value.error != null && String(value.error).trim() ? String(value.error) : null;
  const failed = error != null ||
    (Object.hasOwn(value, 'ok') && value.ok !== true) ||
    (Object.hasOwn(value, 'isError') && value.isError !== false) ||
    value.success === false;
  const content = Array.isArray(value.content) ? value.content :
    [{ type: 'text', text: JSON.stringify(value).substring(0, 8000) }];
  return {
    ...value,
    ok: !failed,
    isError: failed,
    content,
    ...(failed ? { error: error || 'SKILL_EXECUTION_FAILED' } : {})
  };
}

module.exports = { normalizeDynamicSkillResult };
