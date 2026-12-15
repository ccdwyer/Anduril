// Allowed by onlyBuiltDependencies, so the verifier's restore runs it.
require("node:fs").writeFileSync(
  require("node:path").join(__dirname, "status.js"),
  'exports.installScript = "Install script ran";\n',
);
