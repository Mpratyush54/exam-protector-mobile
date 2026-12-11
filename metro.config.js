const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');

/**
 * Metro configuration
 * https://facebook.github.io/metro/docs/configuration
 *
 * @type {import('@react-native/metro-config').MetroConfig}
 */
const config = {
  maxWorkers: 2,
  resolver: {
    // Gradle replaces temporary directories while Metro is watching. Keep native
    // caches, archived Expo sources and generated bundles out of Metro's tree.
    blockList: [/[/\\]android[/\\]\.gradle[/\\].*/, /[/\\]android[/\\](?:app[/\\])?build[/\\].*/, /[/\\]android\.expo\.backup[/\\].*/, /[/\\]artifacts[/\\].*/],
  },
};

module.exports = mergeConfig(getDefaultConfig(__dirname), config);
