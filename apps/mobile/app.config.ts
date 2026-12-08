import type { ExpoConfig } from 'expo/config';

// EXPO_PUBLIC_* vars are inlined into the JS bundle by Expo at build time —
// this is the sanctioned channel for public, non-secret client config (API
// base URL, web portal base URL). No Meta identifier or application secret
// is ever read here or anywhere else in this app.
const config: ExpoConfig = {
  name: 'CloudVision',
  slug: 'cloudvision',
  version: '1.0.0',
  orientation: 'portrait',
  icon: './assets/icon.png',
  scheme: 'cloudvision',
  userInterfaceStyle: 'automatic',
  ios: {
    supportsTablet: true,
    bundleIdentifier: 'com.cloudvisionconsultancy.app',
  },
  android: {
    package: 'com.cloudvisionconsultancy.app',
    adaptiveIcon: {
      backgroundColor: '#E6F4FE',
      foregroundImage: './assets/android-icon-foreground.png',
      backgroundImage: './assets/android-icon-background.png',
      monochromeImage: './assets/android-icon-monochrome.png',
    },
    predictiveBackGestureEnabled: false,
  },
  web: {
    favicon: './assets/favicon.png',
    bundler: 'metro',
  },
  plugins: [
    'expo-router',
    'expo-secure-store',
    'expo-web-browser',
    ['expo-notifications', { color: '#1F6FEB' }],
    [
      'expo-splash-screen',
      {
        image: './assets/splash-icon.png',
        imageWidth: 160,
        resizeMode: 'contain',
        backgroundColor: '#0B1220',
      },
    ],
  ],
  experiments: {
    typedRoutes: true,
  },
  extra: {
    router: {},
    eas: {
      projectId: '9fb8f447-f3a3-43b8-bf6f-ea85d34e2728',
    },
  },
};

export default config;

