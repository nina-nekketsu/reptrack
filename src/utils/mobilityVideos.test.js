import catalog from '../data/hipMobility.json';
import { getMobilityDrill, isSafeYouTubeUrl } from './mobilityVideos';

test('catalog has unique stable IDs, valid video URLs and explicit doses', () => {
  expect(new Set(catalog.map((drill) => drill.id)).size).toBe(catalog.length);
  catalog.forEach((drill) => {
    expect(drill.id).toMatch(/^mob-/);
    expect(isSafeYouTubeUrl(drill.videoUrl)).toBe(true);
    expect(drill.dose).toBeTruthy();
    expect(drill.cue).toBeTruthy();
    expect(drill.prescribedSets).toBeGreaterThan(0);
    if (drill.timed) {
      expect(drill.prescribedReps).toBe(1);
      expect(drill.logging).toContain('Seconds are not reps');
    }
  });
});

test('requires both an allowlisted ID and mobility/flexibility type', () => {
  const drill = catalog[0];
  expect(getMobilityDrill(drill)).toEqual(drill);
  expect(getMobilityDrill({ ...drill, type: 'Strength' })).toBeNull();
  expect(getMobilityDrill({ ...drill, type: undefined })).toBeNull();
  expect(getMobilityDrill({ ...drill, id: 'random' })).toBeNull();
  expect(getMobilityDrill(null)).toBeNull();
  expect(getMobilityDrill({ ...drill, videoUrl: 'javascript:alert(1)' }).videoUrl).toBe(drill.videoUrl);
});

test.each([
  'javascript:alert(1)', 'http://youtu.be/qq_Z7sAmVrA',
  'https://youtu.be.evil.test/qq_Z7sAmVrA', 'https://evil.test/watch?v=qq_Z7sAmVrA',
  'https://user:pass@youtu.be/qq_Z7sAmVrA', 'https://www.youtube.com/redirect?q=evil',
  'https://youtu.be/invalid', 'https://youtu.be:8080/qq_Z7sAmVrA',
])('rejects unsafe or non-video destination %s', (value) => {
  expect(isSafeYouTubeUrl(value)).toBe(false);
});

test('supported pancake stretch resolves to its own timed drill and video', () => {
  const drill = getMobilityDrill({ id: 'mob-pancake-supported', type: 'Mobility' });
  expect(drill.videoUrl).toBe('https://youtu.be/xRlMDBUYKL0');
  expect(drill.timed).toBe(true);
  expect(drill.cue).toMatch(/flat back/);
});
