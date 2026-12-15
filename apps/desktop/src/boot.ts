import { adoptAppEnvironment } from "@t3tools/contracts/appIdentity";

adoptAppEnvironment(process.env);
require("./compileCache.cjs");
require("./main.cjs");
