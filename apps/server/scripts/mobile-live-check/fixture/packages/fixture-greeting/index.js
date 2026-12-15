// The live check's patch (patches/fixture-greeting+1.0.0.patch) changes this greeting.
exports.greeting = "Unpatched greeting";
exports.installScript = require("./status.js").installScript;
