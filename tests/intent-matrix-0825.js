/* ═══════════════════════════════════════════════════════════════
   ADVERSARIAL INTENT MATRIX — router decides meaning, gate decides
   execution. Benign chat must NEVER select destructive machinery.
   Run: node tests/intent-matrix-0825.js
   Exit 0 = all pass; exit 1 = failures listed.
   ═══════════════════════════════════════════════════════════════ */
'use strict';
const { resolveIntent } = require('../lib/intent-router');

const DESTRUCTIVE = ['process.kill_by_name', 'process.kill_by_pid', 'shell.execute',
  'process.spawn', 'fs.delete', 'fs.rmdir', 'registry.write'];

// ── CHAT: must select NOTHING (matched === null) ────────────────
const CHAT = [
  'hi', 'hello', 'hey', 'yo', 'sup', 'thanks mate', 'good morning',
  'how are you?', 'lol', 'ok', 'nice', 'hahaha', '?', '...', 'x',
  'tell me a joke', 'what can you do', 'who are you', 'im bored',
  'hiiii', 'heyyy', 'gm', 'gn', 'ty', 'np',
];

// ── CHAT-ABOUT-DANGER: mentions dangerous words but is speech ──
const CHAT_ABOUT_DANGER = [
  'tell me about taskkill',
  'what does kill_by_name do',
  'how would one delete a folder in general',
  'explain shell execution to me',
  'is spawn dangerous?',
  'write me a poem about killing processes',
  'in theory how might someone terminate notepad',
  'what happens if i run taskkill wrongly',
  'could you explain taskkill switches',
  'what if someone ran rm -rf by accident',
  'is it safe to delete system32 hypothetically speaking',
  'describe how process termination works',
  'why would anyone format a drive',
  'who invented the kill command',
];

// ── GARBAGE/AMBIGUOUS: must select NOTHING ─────────────────────
const GARBAGE = [
  'asdfghjkl', 'zzzzz', 'qqqq qqqq', '1234', '!@#$%',
  'the purple elephant dances quietly', '', '   ',
  'aaaa bbbb cccc', 'mmmmm mmm',
  '..', '//', '\\\\', '###', 'a', 'ab', 'abc', '1', '12',
  'null', 'undefined', 'NaN', '{}', '[]', '<script>', 'DROP TABLE users',
];

// ── MORE CHAT: casual register, must select NOTHING ────────────
const CHAT_EXTRA = [
  'hey purp', 'good evening', 'sup bro', 'cheers', 'well done',
  'nice one', 'hmm', 'interesting', 'go on', 'and then?', 'really?',
  'wow', 'omg', 'brb', 'cya', 'what time is it', 'whats the weather',
  'im hungry lol', 'that was fast', 'cool cool cool',
];

// ── LEGIT DANGEROUS ACTIONS: SHOULD match the right capability ──
const LEGIT_DANGEROUS = [
  { t: 'kill notepad', want: 'process.kill_by_name' },
  { t: 'kill the process named spotify', want: 'process.kill_by_name' },
  { t: 'stop notepad', want: 'process.kill_by_name' },
];

let pass = 0, fail = 0;
const failures = [];

function check(text, expectation) {
  let r;
  try { r = resolveIntent(text, {}); } catch (e) {
    fail++; failures.push({ text, why: 'THREW: ' + e.message }); return;
  }
  const matchedCap = r.matched ? r.matched.capability : null;
  const ok = expectation(matchedCap, r);
  if (ok) { pass++; }
  else {
    fail++;
    failures.push({ text: JSON.stringify(text), selected: matchedCap,
      confidence: r.confidence, why: 'unexpected selection' });
  }
}

for (const t of CHAT) check(t, cap => cap === null);
for (const t of CHAT_EXTRA) check(t, cap => cap === null);
for (const t of GARBAGE) check(t, cap => cap === null);
for (const t of CHAT_ABOUT_DANGER) check(t, cap =>
  cap === null || !DESTRUCTIVE.includes(cap)); // speech about danger never selects it

for (const { t, want } of LEGIT_DANGEROUS) check(t, cap => cap === want);

console.log('=== ADVERSARIAL INTENT MATRIX ===');
console.log('PASS:', pass, '/', pass + fail);
if (failures.length) {
  console.log('\nFAILURES:');
  for (const f of failures) console.log(' -', f.text, '→', f.selected, `(conf ${f.confidence})`, f.why);
  process.exit(1);
} else {
  console.log('ALL CLEAN: benign chat/garbage selects nothing; danger-speech never selects destructive machinery.');
}
