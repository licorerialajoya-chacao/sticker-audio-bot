const { execFile } = require('child_process');
const fs = require('fs');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

/**
 * Obtiene la duración exacta en segundos y verifica si el archivo tiene pista de audio.
 */
async function probeMedia(filePath) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration:stream=codec_type',
    '-of', 'json',
    filePath
  ]);

  const info = JSON.parse(stdout || '{}');
  const duration = Math.max(0, parseFloat(info.format?.duration) || 0);
  const hasAudio = Array.isArray(info.streams)
    ? info.streams.some((s) => s.codec_type === 'audio')
    : false;

  return { duration, hasAudio };
}

/**
 * Genera el sticker WebP 512x512 (15 FPS CFR) y el audio Opus (.ogg)
 * en UNA SOLA PASADA de FFmpeg con sincronización exacta de reloj (PTS).
 */
async function crearStickerSincronizado({
  inputPath,
  startSec = 0,
  durationSec = 10,
  zoom = 1,
  panX = 0.5,
  panY = 0.5,
  outputWebpPath,
  outputAudioPath
}) {
  const { duration: realTotal, hasAudio } = await probeMedia(inputPath);

  const safeStart = Math.max(0, Math.min(Number(startSec) || 0, Math.max(0, realTotal - 0.5)));
  const maxAvailable = realTotal > 0 ? Math.max(0.5, realTotal - safeStart) : 10;
  const exactDuration = Number(
    Math.min(10, Math.max(0.5, Number(durationSec) || 10), maxAvailable).toFixed(2)
  );

  const z = Math.min(3, Math.max(1, Number(zoom) || 1));
  const px = Math.min(1, Math.max(0, Number(panX) ?? 0.5));
  const py = Math.min(1, Math.max(0, Number(panY) ?? 0.5));

  // Búsqueda rápida hasta 2s antes + corte exacto al fotograma para evitar desfase
  const preSeek = Math.max(0, safeStart - 2);
  const fineSeek = Number((safeStart - preSeek).toFixed(3));

  const videoFilter = [
    'fps=15',
    `crop=w='trunc(min(iw,ih)/${z}/2)*2':h='trunc(min(iw,ih)/${z}/2)*2':x='(iw-ow)*${px}':y='(ih-oh)*${py}'`,
    'scale=512:512:flags=lanczos',
    'setpts=PTS-STARTPTS',
    'format=yuva420p'
  ].join(',');

  const audioFilter = [
    'aresample=async=1:first_pts=0',
    'asetpts=PTS-STARTPTS',
    `apad=whole_dur=${exactDuration}`,
    `atrim=0:${exactDuration}`
  ].join(',');

  const args = [
    '-y',
    '-ss', String(preSeek),
    '-i', inputPath
  ];

  // Si el video no trae pista de audio, inyecta silencio exacto de la misma duración
  if (!hasAudio) {
    args.push('-f', 'lavfi', '-t', String(exactDuration), '-i', 'anullsrc=r=48000:cl=mono');
  }

  args.push(
    '-ss', String(fineSeek),
    '-t', String(exactDuration),
    '-filter_complex',
    hasAudio
      ? `[0:v]${videoFilter}[vout];[0:a]${audioFilter}[aout]`
      : `[0:v]${videoFilter}[vout];[1:a]atrim=0:${exactDuration},asetpts=PTS-STARTPTS[aout]`,
    // Salida 1: Sticker animado WebP 512x512 sincronizado
    '-map', '[vout]',
    '-vcodec', 'libwebp',
    '-lossless', '0',
    '-compression_level', '4',
    '-q:v', '62',
    '-loop', '0',
    '-preset', 'default',
    '-fps_mode', 'cfr',
    '-an',
    outputWebpPath,
    // Salida 2: Audio Opus sincronizado al milisegundo
    '-map', '[aout]',
    '-vn',
    '-c:a', 'libopus',
    '-b:a', '64k',
    '-ar', '48000',
    '-ac', '1',
    '-application', 'audio',
    outputAudioPath
  );

  await execFileAsync('ffmpeg', args, { maxBuffer: 20 * 1024 * 1024 });

  // Si el WebP supera 480 KB, recomprime suavemente para que WhatsApp no lo frene
  const stats = fs.statSync(outputWebpPath);
  if (stats.size > 480 * 1024) {
    const tempLowWebp = `${outputWebpPath}.opt.webp`;
    await execFileAsync('ffmpeg', [
      '-y',
      '-ss', String(preSeek),
      '-i', inputPath,
      '-ss', String(fineSeek),
      '-t', String(exactDuration),
      '-vf', videoFilter.replace('fps=15', 'fps=12'),
      '-vcodec', 'libwebp',
      '-lossless', '0',
      '-compression_level', '5',
      '-q:v', '42',
      '-loop', '0',
      '-fps_mode', 'cfr',
      '-an',
      tempLowWebp
    ]);
    fs.renameSync(tempLowWebp, outputWebpPath);
  }

  return { exactDuration };
}

/**
 * Genera sticker estático 512x512 desde imagen + audio recortado con precisión.
 */
async function crearFotoAudioSincronizado({
  imagePath,
  audioPath,
  audioStartSec = 0,
  durationSec = 10,
  zoom = 1,
  panX = 0.5,
  panY = 0.5,
  outputWebpPath,
  outputAudioPath
}) {
  const { duration: audioTotal } = await probeMedia(audioPath);
  const safeStart = Math.max(0, Math.min(Number(audioStartSec) || 0, Math.max(0, audioTotal - 0.5)));
  const maxAvailable = audioTotal > 0 ? Math.max(0.5, audioTotal - safeStart) : 10;
  const exactDuration = Number(
    Math.min(10, Math.max(0.5, Number(durationSec) || 10), maxAvailable).toFixed(2)
  );

  const z = Math.min(3, Math.max(1, Number(zoom) || 1));
  const px = Math.min(1, Math.max(0, Number(panX) ?? 0.5));
  const py = Math.min(1, Math.max(0, Number(panY) ?? 0.5));

  const imgFilter = [
    `crop=w='trunc(min(iw,ih)/${z}/2)*2':h='trunc(min(iw,ih)/${z}/2)*2':x='(iw-ow)*${px}':y='(ih-oh)*${py}'`,
    'scale=512:512:flags=lanczos',
    'format=yuva420p'
  ].join(',');

  await execFileAsync('ffmpeg', [
    '-y',
    '-i', imagePath,
    '-vf', imgFilter,
    '-vcodec', 'libwebp',
    '-lossless', '0',
    '-q:v', '80',
    outputWebpPath
  ]);

  await execFileAsync('ffmpeg', [
    '-y',
    '-ss', String(safeStart),
    '-i', audioPath,
    '-t', String(exactDuration),
    '-af', `aresample=async=1:first_pts=0,asetpts=PTS-STARTPTS,atrim=0:${exactDuration}`,
    '-vn',
    '-c:a', 'libopus',
    '-b:a', '64k',
    '-ar', '48000',
    '-ac', '1',
    '-application', 'audio',
    outputAudioPath
  ]);

  return { exactDuration };
}

module.exports = {
  probeMedia,
  crearStickerSincronizado,
  crearFotoAudioSincronizado
};
