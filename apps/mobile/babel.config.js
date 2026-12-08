module.exports = function (api) {
  api.cache(true);
  return {
    presets: ['babel-preset-expo'],
    // react-native-reanimated v4 moved its babel transform into
    // react-native-worklets — required for the Android back-gesture /
    // list-item animations used across the tab screens.
    plugins: ['react-native-worklets/plugin'],
  };
};
