import { expect, it } from 'vitest';
import { imageFor, original, readSetting, wallpapers } from '../components/wallpaper/preferences';

it('restores each Sigma background by id', () => {
  for (const choice of wallpapers) {
    expect(imageFor(readSetting(JSON.stringify({choice})))).toBe('/assets/wallpapers/' + choice + '.webp');
  }
});
it('restores the default when a saved image is missing or invalid', () => {
  for (const saved of [null, '{', 'null', '{"choice":"custom","custom":"https://example.com/x"}', '{"choice":"unknown"}']) {
    expect(readSetting(saved)).toEqual(original);
  }
});
it('preserves the uploaded image when switching to a built-in wallpaper', () => {
  const custom = 'data:image/jpeg;base64,YWJj';
  const saved = readSetting(JSON.stringify({choice:'rainy-garage',custom}));
  expect(saved.custom).toBe(custom);
  expect(imageFor({...saved,choice:'custom'})).toBe(custom);
  expect(imageFor({...saved,choice:'default'})).toBeNull();
});

