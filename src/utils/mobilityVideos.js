import hipMobility from '../data/hipMobility.json';

const drillsById = new Map(hipMobility.map((drill) => [drill.id, drill]));

export function isSafeYouTubeUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
    if (url.hostname === 'youtu.be') return /^\/[A-Za-z0-9_-]{11}$/.test(url.pathname);
    return ['www.youtube.com', 'youtube.com'].includes(url.hostname)
      && url.pathname === '/watch'
      && /^[A-Za-z0-9_-]{11}$/.test(url.searchParams.get('v') || '');
  } catch {
    return false;
  }
}

// A name match or user-supplied URL never opts a strength exercise into video access.
export function getMobilityDrill(exercise) {
  if (!exercise || !['mobility', 'flexibility'].includes(String(exercise.type).toLowerCase())) return null;
  const drill = drillsById.get(exercise.id);
  return drill && isSafeYouTubeUrl(drill.videoUrl) ? drill : null;
}
