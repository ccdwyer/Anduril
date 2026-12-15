// Not in onlyBuiltDependencies, so the verifier's restore must never run it.
require("node:fs").writeFileSync(
  require("node:path").join(__dirname, "status.js"),
  'exports.blockedScript = "Blocked script ran";\n',
);
