
const jsyaml = require("js-yaml");
console.log("js-yaml version:", jsyaml.VERSION);

// Safe load test
const input = "---\nname: test\ndescription: Hello world\n---\nbody";
try {
  const result = jsyaml.load(input);
  console.log("load result:", JSON.stringify(result));
} catch(e) {
  console.log("load error:", e.message);
}

// Safe load with nested
const nested = "---\nmetadata:\n  hermes:\n    tags: [ai, test]\n---\n";
try {
  const result2 = jsyaml.load(nested);
  console.log("nested result:", JSON.stringify(result2));
} catch(e) {
  console.log("nested error:", e.message);
}
