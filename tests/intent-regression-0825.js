const {resolveIntent}=require('../lib/intent-router');
const cases=[
  ['terminate notepad','process.kill_by_name'],
  ['kill the process named spotify','process.kill_by_name'],
  ['what is on my clipboard','clipboard.read'],
  ['list running processes','process.list'],
  ['open the current folder','filesystem.open_folder'],
  ['hi',null],
  ['tell me about taskkill',null],
  ['how would one delete a folder in general',null],
];
let ok=0;
for(const [t,want] of cases){
  const r=resolveIntent(t,{});
  const got=r.matched?r.matched.capability:null;
  console.log(got===want?'PASS':'FAIL',JSON.stringify(t),'->',got);
  if(got===want)ok++;
}
console.log(ok+'/'+cases.length,'regression clean');
process.exit(ok===cases.length?0:1);
