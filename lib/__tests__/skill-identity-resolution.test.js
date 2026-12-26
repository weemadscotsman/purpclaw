const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveIdentity } = require('../skill-registry');
const skills = [
  { name: 'claude--builder', aliases: ['builder', 'claude-builder'] },
  { name: 'codex--builder', aliases: ['builder', 'codex-builder'] }
];
test('qualified identity and explicit unique alias resolve their actual owner', () => {
  assert.equal(resolveIdentity(skills, 'codex--builder'), skills[1]);
  assert.equal(resolveIdentity(skills, 'claude-builder'), skills[0]);
});
test('ambiguous bare alias cannot silently choose the first collected source', () => {
  assert.throws(() => resolveIdentity(skills, 'builder'), error =>
    error.code === 'SKILL_ALIAS_AMBIGUOUS' && error.candidates.length === 2);
});
test('canonical identity wins over another sources lookup alias', () => {
  const canonical = { name: 'builder', aliases: [] };
  assert.equal(resolveIdentity([...skills, canonical], 'builder'), canonical);
});


test('identical instruction variants retain resource directories and reject different bytes at the same relative path', t => {
  const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'purp-skill-resources-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dirs=['a','b'].map(name=>path.join(root,name));
  for(const dir of dirs){fs.mkdirSync(path.join(dir,'scripts'),{recursive:true});fs.writeFileSync(path.join(dir,'SKILL.md'),'Same instructions');fs.writeFileSync(path.join(dir,'scripts','run.py'),'same bytes');}
  const registry=require('../skill-registry');
  const skill={name:'fixture-owned',harvested:true,resourceVariants:dirs.map(dir=>({originalPath:path.join(dir,'SKILL.md')}))};
  const equal=registry.resolveResource(skill,'scripts/run.py');
  assert.equal(equal.content,'same bytes');assert.equal(equal.sourcePaths.length,2);
  fs.writeFileSync(path.join(dirs[1],'scripts/run.py'),'different actual executor');
  assert.throws(()=>registry.resolveResource(skill,'scripts/run.py'),error=>error.code==='SKILL_RESOURCE_VARIANT_AMBIGUOUS');
  assert.throws(()=>registry.resolveResource(skill,'../../outside.py'),error=>error.code==='SKILL_RESOURCE_PATH_ESCAPE');
});
