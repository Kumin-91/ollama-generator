const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

// Expose schemas from an isolated in-memory copy of the pinned SDK. No files or app connections change.
const sdkPath = require.resolve('@lmstudio/sdk');
const copy = new Module(sdkPath, module);
copy.filename = sdkPath;
copy.paths = Module._nodeModulePaths(path.dirname(sdkPath));
copy._compile(fs.readFileSync(sdkPath, 'utf8') + '\nmodule.exports.__contracts = { processingUpdateSchema, plugins: createPluginsBackendInterface() };', sdkPath);
module.exports = copy.exports.__contracts;
