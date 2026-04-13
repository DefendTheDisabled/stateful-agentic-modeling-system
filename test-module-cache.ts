import { samsDebug } from './src/core/debug.js';
import * as config from './src/plugin/config.js';
import * as index from './src/plugin/index.js';

console.log("From top-level:", samsDebug.enabled);
config.createDefaultSamsConfig("test.json"); // Just to use it
index.initializePlugin({ projectPath: process.cwd() });
console.log("After initializePlugin:", samsDebug.enabled);
