// Metro config for running apps/mobile inside an npm-workspaces monorepo.
// Standard Expo monorepo recipe: https://docs.expo.dev/guides/monorepos/
const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');

const projectRoot = __dirname;
const monorepoRoot = path.resolve(projectRoot, '../..');

const config = getDefaultConfig(projectRoot);

config.watchFolders = [monorepoRoot];
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
  path.resolve(monorepoRoot, 'node_modules'),
];

// Lets Metro honor @cloudvision/shared's package.json "exports" map, which
// is how the mobile app reaches its RN-safe subpaths (@cloudvision/shared/messaging
// etc.) without pulling in the Node-only barrel (session-token/password/encryption
// use node:crypto, which Metro cannot bundle).
config.resolver.unstable_enablePackageExports = true;

module.exports = config;
