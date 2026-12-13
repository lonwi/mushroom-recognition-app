import appConfig from '../../app.json';

test('android does not back up settings or the diagnostic log', () => {
  expect(appConfig.expo.android.allowBackup).toBe(false);
});

test('android build does not request the microphone', () => {
  expect(appConfig.expo.android.blockedPermissions).toEqual(['android.permission.RECORD_AUDIO']);

  const camera = appConfig.expo.plugins.find(
    (plugin) => Array.isArray(plugin) && plugin[0] === 'expo-camera',
  );
  const picker = appConfig.expo.plugins.find(
    (plugin) => Array.isArray(plugin) && plugin[0] === 'expo-image-picker',
  );

  expect(camera).toEqual(['expo-camera', { recordAudioAndroid: false }]);
  expect(picker).toEqual(['expo-image-picker', { microphonePermission: false }]);
});
