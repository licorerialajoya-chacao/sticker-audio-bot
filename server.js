'use strict';

const express = require('express');
const multer = require('multer');
const { MongoClient } = require('mongodb');
const pino = require('pino');
const QRCode = require('qrcode');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');

const app = express();
app.set('trust proxy', 1);

const PORT = Number(process.env.PORT) || 3000;
const MONGODB_URI = process.env.MONGODB_URI;
const BOT_PHONE = (process.env.PHONE_NUMBER || '').replace(/\D/g, '');
const RAW_CHANNEL = (process.env.CHANNEL_JID || process.env.CHANNEL_URL || '').trim();
const CREATOR_KEY = (process.env.CREATOR_KEY || process.env.ADMIN_KEY || 'STICKER26VIP').trim();
const DAILY_USER_LIMIT = 4;
const MAX_STICKER_SECONDS = 20;
const TMP_DIR = path.join(__dirname, 'tmp');

fs.mkdirSync(TMP_DIR, { recursive: true });

const upload = multer({
  dest: TMP_DIR,
  limits: { fileSize: 100 * 1024 * 1024, files: 2 }
});

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

let sock = null;
let baileysMod = null;
let mongoClient = null;
let botConnected = false;
let resolvedChannelJid = null;
let lastQrDataUrl = null;
let lastPairingCode = null;
let statusMessage = 'Iniciando conexión...';
let isStarting = false;
let runId = 0;
let retryTimer = null;
let sendQueue = Promise.resolve();
let httpServer = null;

// Cache temporal de videos descargados desde URL y progreso de trabajos
const previewCache = new Map();
const jobProgress = new Map();

function setJobProgress(jobId, percent, stage) {
  if (!jobId || !/^[a-f0-9]{12,32}$/.test(jobId)) return;
  jobProgress.set(jobId, {
    percent: Math.min(100, Math.max(0, Math.round(percent))),
    stage: String(stage || 'Procesando...'),
    updatedAt: Date.now()
  });
}

setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of previewCache.entries()) {
    if (entry.expiresAt <= now) {
      cleanupFiles([entry.filePath]);
      previewCache.delete(id);
    }
  }
  for (const [jobId, info] of jobProgress.entries()) {
    if (now - info.updatedAt > 5 * 60 * 1000) {
      jobProgress.delete(jobId);
    }
  }
}, 2 * 60 * 1000);

function getPublicChannelUrl() {
  if (!RAW_CHANNEL) return '';
  if (RAW_CHANNEL.startsWith('http://') || RAW_CHANNEL.startsWith('https://')) {
    return RAW_CHANNEL;
  }
  if (!RAW_CHANNEL.endsWith('@newsletter')) {
    return `https://whatsapp.com/channel/${RAW_CHANNEL}`;
  }
  return '';
}

// =====================================================
// CONTROL DE LÍMITE DIARIO (4/DÍA USUARIOS, ILIMITADO CREADOR)
// =====================================================

function getTodayDateKey() {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Caracas',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());
  } catch (_) {
    return new Date().toISOString().slice(0, 10);
  }
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function isCreatorRequest(req) {
  if (!CREATOR_KEY) return false;
  const provided = String(
    req.headers['x-creator-key'] ||
    req.body?.creatorKey ||
    req.query?.key ||
    ''
  ).trim();
  return provided.length > 0 && provided === CREATOR_KEY;
}

async function getDailyLimitsCollection() {
  if (!MONGODB_URI) return null;
  if (!mongoClient) {
    mongoClient = new MongoClient(MONGODB_URI, {
      serverSelectionTimeoutMS: 15000
    });
    await mongoClient.connect();
  }
  return mongoClient.db('stickerbot').collection('daily_limits');
}

async function getUserDailyUsage(req) {
  const col = await getDailyLimitsCollection();
  if (!col) return { count: 0, remaining: DAILY_USER_LIMIT };

  const dateKey = getTodayDateKey();
  const ipHash = crypto
    .createHash('sha256')
    .update(getClientIp(req))
    .digest('hex')
    .slice(0, 24);
  const docId = `${dateKey}:${ipHash}`;

  const doc = await col.findOne({ _id: docId });
  const count = Number(doc?.count) || 0;
  return {
    docId,
    dateKey,
    count,
    remaining: Math.max(0, DAILY_USER_LIMIT - count)
  };
}

async function incrementUserDailyUsage(req) {
  const col = await getDailyLimitsCollection();
  if (!col) return { count: 1, remaining: DAILY_USER_LIMIT - 1 };

  const { docId, dateKey } = await getUserDailyUsage(req);
  const res = await col.findOneAndUpdate(
    { _id: docId },
    {
      $inc: { count: 1 },
      $set: { dateKey, updatedAt: new Date() }
    },
    { upsert: true, returnDocument: 'after' }
  );
  const count = Number(res?.count ?? res?.value?.count) || 1;
  return {
    count,
    remaining: Math.max(0, DAILY_USER_LIMIT - count)
  };
}

// =====================================================
// METADATOS EXIF NATIVOS PARA STICKER CON SONIDO (0x5741)
// =====================================================

function addStickerExif(
  webpBuffer,
  packName,
  publisher,
  emojis = ['🔊'],
  soundSha256 = null
) {
  const payloadObj = {
    'sticker-pack-id': crypto.randomBytes(16).toString('hex'),
    'sticker-pack-name': packName,
    'sticker-pack-publisher': publisher,
    emojis
  };

  if (soundSha256) {
    payloadObj['sound-sha256'] = soundSha256;
  }

  const json = JSON.stringify(payloadObj);

  const exifAttr = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00
  ]);
  const jsonBuf = Buffer.from(json, 'utf8');
  const exifPayload = Buffer.concat([exifAttr, jsonBuf]);
  exifPayload.writeUInt32LE(jsonBuf.length, 14);

  const padMain = webpBuffer.length % 2 === 1 ? Buffer.from([0x00]) : Buffer.alloc(0);
  const chunkHeader = Buffer.alloc(8);
  chunkHeader.write('EXIF', 0, 4, 'ascii');
  chunkHeader.writeUInt32LE(exifPayload.length, 4);
  const padExif = exifPayload.length % 2 === 1 ? Buffer.from([0x00]) : Buffer.alloc(0);

  const result = Buffer.concat([webpBuffer, padMain, chunkHeader, exifPayload, padExif]);
  result.writeUInt32LE(result.length - 8, 4);

  if (result.length > 20 && result.toString('ascii', 12, 16) === 'VP8X') {
    result[20] |= 0x08;
  }

  return result;
}

// =====================================================
// MOTOR DE RENDERIZADO SINCRONIZADO (HASTA 20 SEGUNDOS)
// =====================================================

function runCommand(command, args, timeout = 180000) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        timeout,
        maxBuffer: 15 * 1024 * 1024,
        windowsHide: true
      },
      (error, stdout, stderr) => {
        if (error) {
          return reject(
            new Error(
              (stderr || error.message || 'Error ejecutando comando').slice(-3000)
            )
          );
        }
        resolve({ stdout, stderr });
      }
    );
  });
}

const runFFmpeg = args => runCommand('ffmpeg', args, 180000);

function cleanupFiles(files) {
  for (const file of files) {
    if (!file) continue;
    try {
      if (fs.existsSync(file)) {
        fs.unlinkSync(file);
      }
    } catch (e) {
      console.error('Error borrando temporal:', e.message);
    }
  }
}

async function probeMedia(filePath) {
  try {
    const { stdout } = await runCommand(
      'ffprobe',
      [
        '-v', 'error',
        '-show_entries', 'format=duration:stream=codec_type',
        '-of', 'json',
        filePath
      ],
      20000
    );
    const info = JSON.parse(stdout || '{}');
    const duration = Math.max(0, parseFloat(info.format?.duration) || 0);
    const hasAudio = Array.isArray(info.streams)
      ? info.streams.some(s => s.codec_type === 'audio')
      : true;
    return { duration, hasAudio };
  } catch (_) {
    return { duration: 0, hasAudio: true };
  }
}

function buildSquareCropFilter(zoom = 1, panX = 0.5, panY = 0.5) {
  const safeZoom = Math.min(3, Math.max(1, Number(zoom) || 1));
  const safePanX = Math.min(1, Math.max(0, Number.isFinite(Number(panX)) ? Number(panX) : 0.5));
  const safePanY = Math.min(1, Math.max(0, Number.isFinite(Number(panY)) ? Number(panY) : 0.5));

  const scaleExpr = `scale='trunc(iw*max(512/iw,512/ih)*${safeZoom.toFixed(4)}/2)*2':'trunc(ih*max(512/iw,512/ih)*${safeZoom.toFixed(4)}/2)*2':flags=lanczos`;
  const cropExpr = `crop=512:512:'trunc((iw-512)*${safePanX.toFixed(4)})':'trunc((ih-512)*${safePanY.toFixed(4)})'`;
  return `${scaleExpr},${cropExpr}`;
}

async function createSyncedAnimatedStickerAndAudio({
  videoPath,
  customAudioPath = null,
  startSec = 0,
  audioStartSec = 0,
  durationSec = 5,
  cropOptions = {},
  masterClipPath,
  outputWebp,
  outputOgg,
  jobId = null
}) {
  setJobProgress(jobId, 28, 'Analizando duración y pista de audio...');
  const videoInfo = await probeMedia(videoPath);

  if (!customAudioPath && !videoInfo.hasAudio) {
    throw new Error('El video seleccionado no tiene pista de audio. Usa "Foto + Audio" o sube un video con sonido.');
  }

  const safeStart = Math.max(
    0,
    videoInfo.duration > 0
      ? Math.min(Number(startSec) || 0, Math.max(0, videoInfo.duration - 0.5))
      : Math.max(0, Number(startSec) || 0)
  );

  const maxVideoAvail = videoInfo.duration > 0
    ? Math.max(0.5, videoInfo.duration - safeStart)
    : MAX_STICKER_SECONDS;

  let safeAudioStart = Math.max(0, Number(audioStartSec) || 0);
  let maxAudioAvail = maxVideoAvail;

  if (customAudioPath) {
    const audioInfo = await probeMedia(customAudioPath);
    if (!audioInfo.hasAudio) {
      throw new Error('El archivo de audio seleccionado no es válido.');
    }
    if (audioInfo.duration > 0) {
      safeAudioStart = Math.min(safeAudioStart, Math.max(0, audioInfo.duration - 0.5));
      maxAudioAvail = Math.max(0.5, audioInfo.duration - safeAudioStart);
    } else {
      maxAudioAvail = MAX_STICKER_SECONDS;
    }
  }

  // Múltiplos de 0.20s para coincidir exactos con 20 FPS (50ms), 10 FPS (100ms) y 5 FPS (200ms)
  const rawDuration = Math.min(
    MAX_STICKER_SECONDS,
    Math.max(0.5, Number(durationSec) || 5),
    maxVideoAvail,
    maxAudioAvail
  );
  const exactDuration = Number((Math.max(0.5, Math.floor(rawDuration * 5) / 5)).toFixed(2));

  const spatialFilter = buildSquareCropFilter(
    cropOptions.zoom,
    cropOptions.panX,
    cropOptions.panY
  );

  // PASO 1: Renderizar clip maestro 512x512 sincronizado (20 FPS CFR + audio bloqueado)
  setJobProgress(jobId, 40, `Renderizando escena de ${exactDuration}s y sincronizando audio...`);

  const preSeek = Math.max(0, Number((safeStart - 2.5).toFixed(3)));
  const fineSeek = Number((safeStart - preSeek).toFixed(3));

  const videoMasterFilter = [
    'fps=20',
    `trim=start=${fineSeek.toFixed(3)}:duration=${exactDuration.toFixed(2)}`,
    'setpts=PTS-STARTPTS',
    spatialFilter,
    'format=yuv420p'
  ].join(',');

  if (!customAudioPath) {
    const audioMasterFilter = [
      'aresample=async=1',
      `atrim=start=${fineSeek.toFixed(3)}:duration=${exactDuration.toFixed(2)}`,
      'asetpts=PTS-STARTPTS',
      `apad=whole_dur=${exactDuration.toFixed(2)}`,
      `atrim=0:${exactDuration.toFixed(2)}`
    ].join(',');

    await runFFmpeg([
      '-y',
      '-threads', '1',
      '-ss', preSeek.toFixed(3),
      '-i', videoPath,
      '-filter_complex',
      `[0:v]${videoMasterFilter}[vout];[0:a]${audioMasterFilter}[aout]`,
      '-map', '[vout]',
      '-map', '[aout]',
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', '21',
      '-r', '20',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '96k',
      '-ar', '48000',
      '-ac', '1',
      masterClipPath
    ]);
  } else {
    const audioPreSeek = Math.max(0, Number((safeAudioStart - 2.5).toFixed(3)));
    const audioFineSeek = Number((safeAudioStart - audioPreSeek).toFixed(3));

    const customAudioFilter = [
      'aresample=async=1',
      `atrim=start=${audioFineSeek.toFixed(3)}:duration=${exactDuration.toFixed(2)}`,
      'asetpts=PTS-STARTPTS',
      `apad=whole_dur=${exactDuration.toFixed(2)}`,
      `atrim=0:${exactDuration.toFixed(2)}`
    ].join(',');

    await runFFmpeg([
      '-y',
      '-threads', '1',
      '-ss', preSeek.toFixed(3),
      '-i', videoPath,
      '-ss', audioPreSeek.toFixed(3),
      '-i', customAudioPath,
      '-filter_complex',
      `[0:v]${videoMasterFilter}[vout];[1:a]${customAudioFilter}[aout]`,
      '-map', '[vout]',
      '-map', '[aout]',
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', '21',
      '-r', '20',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '96k',
      '-ar', '48000',
      '-ac', '1',
      masterClipPath
    ]);
  }

  if (!fs.existsSync(masterClipPath) || fs.statSync(masterClipPath).size === 0) {
    throw new Error('No se pudo renderizar la escena sincronizada del video.');
  }

  // PASO 2: Exportar el audio OGG/Opus exacto desde el clip maestro renderizado
  setJobProgress(jobId, 62, 'Codificando pista de audio Opus...');
  await runFFmpeg([
    '-y',
    '-threads', '1',
    '-i', masterClipPath,
    '-vn',
    '-c:a', 'libopus',
    '-b:a', '48k',
    '-ar', '48000',
    '-ac', '1',
    '-application', 'audio',
    outputOgg
  ]);

  // PASO 3: Exportar WebP animado desde el clip maestro usando divisores exactos de 1000ms
  setJobProgress(jobId, 76, 'Generando sticker animado 512×512...');
  const renderWebpFromMaster = async (fps, quality) => {
    await runFFmpeg([
      '-y',
      '-threads', '1',
      '-i', masterClipPath,
      '-an',
      '-vf', `fps=${fps},setpts=PTS-STARTPTS,format=yuva420p`,
      '-fps_mode', 'cfr',
      '-vcodec', 'libwebp',
      '-lossless', '0',
      '-compression_level', '3',
      '-q:v', String(quality),
      '-loop', '0',
      '-preset', 'default',
      outputWebp
    ]);
  };

  if (exactDuration <= 10) {
    await renderWebpFromMaster(20, 46);
    if (fs.statSync(outputWebp).size > 485 * 1024) {
      setJobProgress(jobId, 83, 'Ajustando peso del sticker para WhatsApp...');
      await renderWebpFromMaster(20, 28);
    }
    if (fs.statSync(outputWebp).size > 485 * 1024) {
      await renderWebpFromMaster(10, 34);
    }
    if (fs.statSync(outputWebp).size > 492 * 1024) {
      await renderWebpFromMaster(10, 20);
    }
  } else {
    // Clips de 10.2s a 20s: 10 FPS (100ms), 8 FPS (125ms) o 5 FPS (200ms) exactos
    await renderWebpFromMaster(10, 36);
    if (fs.statSync(outputWebp).size > 485 * 1024) {
      setJobProgress(jobId, 83, 'Optimizando sticker largo (< 500 KB)...');
      await renderWebpFromMaster(10, 22);
    }
    if (fs.statSync(outputWebp).size > 488 * 1024) {
      await renderWebpFromMaster(8, 22);
    }
    if (fs.statSync(outputWebp).size > 494 * 1024) {
      await renderWebpFromMaster(5, 20);
    }
  }

  if (!fs.existsSync(outputWebp) || fs.statSync(outputWebp).size === 0) {
    throw new Error('No se pudo generar el sticker animado WebP.');
  }
  if (!fs.existsSync(outputOgg) || fs.statSync(outputOgg).size === 0) {
    throw new Error('No se pudo generar el audio sincronizado.');
  }

  setJobProgress(jobId, 89, 'Vinculando firma de audio al sticker...');
  const oggBuffer = fs.readFileSync(outputOgg);
  const soundSha256 = crypto
    .createHash('sha256')
    .update(oggBuffer)
    .digest('base64');

  const rawWebp = fs.readFileSync(outputWebp);
  const webpBuffer = addStickerExif(
    rawWebp,
    'STICKER AUDIOS 26',
    'STICKER AUDIOS 26',
    ['🔊'],
    soundSha256
  );

  return { webpBuffer, oggBuffer, exactDuration };
}

async function createSyncedStaticStickerAndAudio({
  imagePath,
  audioPath,
  audioStartSec = 0,
  durationSec = 5,
  cropOptions = {},
  outputWebp,
  outputOgg,
  jobId = null
}) {
  setJobProgress(jobId, 30, 'Analizando imagen y pista de audio...');
  const audioInfo = await probeMedia(audioPath);
  if (!audioInfo.hasAudio) {
    throw new Error('El archivo seleccionado no tiene pista de audio.');
  }

  const safeAudioStart = Math.max(
    0,
    audioInfo.duration > 0
      ? Math.min(Number(audioStartSec) || 0, Math.max(0, audioInfo.duration - 0.5))
      : Math.max(0, Number(audioStartSec) || 0)
  );

  const maxAudioAvail = audioInfo.duration > 0
    ? Math.max(0.5, audioInfo.duration - safeAudioStart)
    : MAX_STICKER_SECONDS;

  const rawDuration = Math.min(
    MAX_STICKER_SECONDS,
    Math.max(0.5, Number(durationSec) || 5),
    maxAudioAvail
  );
  const exactDuration = Number((Math.max(0.5, Math.floor(rawDuration * 5) / 5)).toFixed(2));

  const spatialFilter = buildSquareCropFilter(
    cropOptions.zoom,
    cropOptions.panX,
    cropOptions.panY
  );

  setJobProgress(jobId, 50, 'Encuadrando imagen a 512×512...');
  await runFFmpeg([
    '-y',
    '-threads', '1',
    '-i', imagePath,
    '-vf', `${spatialFilter},format=yuva420p`,
    '-vcodec', 'libwebp',
    '-lossless', '0',
    '-compression_level', '3',
    '-q:v', '75',
    outputWebp
  ]);

  setJobProgress(jobId, 72, `Recortando audio de ${exactDuration}s...`);
  const preSeek = Math.max(0, Number((safeAudioStart - 2.5).toFixed(3)));
  const fineSeek = Number((safeAudioStart - preSeek).toFixed(3));

  await runFFmpeg([
    '-y',
    '-threads', '1',
    '-ss', preSeek.toFixed(3),
    '-i', audioPath,
    '-vn',
    '-af', `aresample=async=1,atrim=start=${fineSeek.toFixed(3)}:duration=${exactDuration.toFixed(2)},asetpts=PTS-STARTPTS`,
    '-c:a', 'libopus',
    '-b:a', '48k',
    '-ar', '48000',
    '-ac', '1',
    '-application', 'audio',
    outputOgg
  ]);

  if (!fs.existsSync(outputWebp) || fs.statSync(outputWebp).size === 0) {
    throw new Error('No se pudo convertir la imagen a sticker.');
  }
  if (!fs.existsSync(outputOgg) || fs.statSync(outputOgg).size === 0) {
    throw new Error('No se pudo recortar el audio.');
  }

  setJobProgress(jobId, 88, 'Vinculando firma de audio al sticker...');
  const oggBuffer = fs.readFileSync(outputOgg);
  const soundSha256 = crypto
    .createHash('sha256')
    .update(oggBuffer)
    .digest('base64');

  const rawWebp = fs.readFileSync(outputWebp);
  const webpBuffer = addStickerExif(
    rawWebp,
    'STICKER AUDIOS 26',
    'STICKER AUDIOS 26',
    ['🔊'],
    soundSha256
  );

  return { webpBuffer, oggBuffer, exactDuration };
}

// =====================================================
// CODIFICACIÓN PROTOBUF NATIVA: audioStickerMessage (CAMPO 134)
// =====================================================

function encodeVarint(value) {
  let v = BigInt(value);
  const bytes = [];
  while (v > 0x7fn) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v & 0x7fn));
  return Buffer.from(bytes);
}

function encodeLengthDelimitedField(fieldNumber, payloadBuf) {
  const tag = encodeVarint((BigInt(fieldNumber) << 3n) | 2n);
  const len = encodeVarint(payloadBuf.length);
  return Buffer.concat([tag, len, payloadBuf]);
}

function encodeVarintField(fieldNumber, intValue) {
  const tag = encodeVarint((BigInt(fieldNumber) << 3n) | 0n);
  const val = encodeVarint(intValue);
  return Buffer.concat([tag, val]);
}

function buildNativeSoundStickerWireBytes(
  proto,
  stickerMessageObj,
  audioMessageObj,
  includeTopLevelSticker = false
) {
  const StickerMsgProto = proto?.Message?.StickerMessage || proto?.StickerMessage;
  const AudioMsgProto = proto?.Message?.AudioMessage || proto?.AudioMessage;

  if (!StickerMsgProto || !AudioMsgProto) {
    throw new Error('No se encontraron los esquemas protobuf de StickerMessage o AudioMessage.');
  }

  const baseStickerBytes = Buffer.from(
    StickerMsgProto.encode(StickerMsgProto.create(stickerMessageObj)).finish()
  );
  const audioBytes = Buffer.from(
    AudioMsgProto.encode(AudioMsgProto.create(audioMessageObj)).finish()
  );

  const extendedStickerBytes = Buffer.concat([
    baseStickerBytes,
    encodeVarintField(24, 0),
    encodeLengthDelimitedField(25, Buffer.from('🔊', 'utf8')),
    encodeLengthDelimitedField(26, audioBytes)
  ]);

  const innerMessageBytes = encodeLengthDelimitedField(26, extendedStickerBytes);
  const futureProofBytes = encodeLengthDelimitedField(1, innerMessageBytes);
  const field134Bytes = encodeLengthDelimitedField(134, futureProofBytes);

  if (includeTopLevelSticker) {
    return Buffer.concat([innerMessageBytes, field134Bytes]);
  }

  return field134Bytes;
}

// =====================================================
// PUBLICACIÓN NATIVA DE STICKER CON SONIDO EN CANAL (@newsletter)
// =====================================================

function waitForNewsletterServerAck(messageId, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    if (!sock?.ws || !messageId) {
      return resolve(null);
    }

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock?.ws?.removeListener?.('CB:ack,class:message', onAck);
      resolve(null);
    }, timeoutMs);

    function onAck(node) {
      if (settled) return;
      const attrs = node?.attrs || {};
      if (attrs.id !== messageId) return;

      settled = true;
      clearTimeout(timer);
      sock?.ws?.removeListener?.('CB:ack,class:message', onAck);

      if (attrs.error) {
        return reject(
          new Error(
            `WhatsApp rechazó el sticker con sonido en el canal (código ${attrs.error}).`
          )
        );
      }

      resolve(attrs.server_id || 'ok');
    }

    sock.ws.on('CB:ack,class:message', onAck);
  });
}

function getNewsletterUploader() {
  return (filePath, opts) =>
    sock.waUploadToServer(filePath, {
      ...opts,
      mediaType: opts.mediaType === 'sticker' ? 'image' : opts.mediaType,
      newsletter: true
    });
}

async function sendRawNewsletterBytes(channelJid, mediaType, encodedBytes) {
  const msgId = '3EB0' + crypto.randomBytes(8).toString('hex').toUpperCase();
  const ackPromise = waitForNewsletterServerAck(msgId, 15000);

  await sock.sendNode({
    tag: 'message',
    attrs: {
      id: msgId,
      type: 'media',
      to: channelJid
    },
    content: [
      {
        tag: 'plaintext',
        attrs: {
          mediatype: mediaType
        },
        content: encodedBytes
      }
    ]
  });

  const serverId = await ackPromise;
  return { messageId: msgId, serverId };
}

async function publishNativeSoundStickerToChannel(
  channelJid,
  webpBuffer,
  oggBuffer,
  isAnimated,
  durationSec,
  jobId = null
) {
  if (!sock || !botConnected) {
    throw new Error('El bot perdió la conexión con WhatsApp.');
  }

  setJobProgress(jobId, 93, 'Subiendo sticker y audio a WhatsApp...');
  const baileys = await getBaileys();
  const proto = baileys.proto || baileys.default?.proto;
  const prepMedia =
    baileys.prepareWAMessageMedia ||
    baileys.default?.prepareWAMessageMedia;
  const newsletterUpload = getNewsletterUploader();
  const silentLogger = pino({ level: 'silent' });

  const stickerPrep = await prepMedia(
    { sticker: webpBuffer },
    {
      jid: channelJid,
      upload: newsletterUpload,
      logger: silentLogger
    }
  );

  const audioPrep = await prepMedia(
    {
      audio: oggBuffer,
      mimetype: 'audio/ogg; codecs=opus',
      ptt: false
    },
    {
      jid: channelJid,
      upload: newsletterUpload,
      logger: silentLogger
    }
  );

  const stickerMessageObj = {
    url: stickerPrep.stickerMessage.url,
    directPath: stickerPrep.stickerMessage.directPath,
    fileSha256: stickerPrep.stickerMessage.fileSha256,
    fileLength: stickerPrep.stickerMessage.fileLength,
    mimetype: 'image/webp',
    width: 512,
    height: 512,
    isAnimated: Boolean(isAnimated)
  };

  const audioMessageObj = {
    url: audioPrep.audioMessage.url,
    directPath: audioPrep.audioMessage.directPath,
    fileSha256: audioPrep.audioMessage.fileSha256,
    fileLength: audioPrep.audioMessage.fileLength,
    mimetype: 'audio/ogg; codecs=opus',
    ptt: false,
    seconds: Math.max(1, Math.round(Number(durationSec) || 5))
  };

  setJobProgress(jobId, 98, 'Publicando en STICKER AUDIOS 26...');
  const wirePure134 = buildNativeSoundStickerWireBytes(
    proto,
    stickerMessageObj,
    audioMessageObj,
    false
  );

  let result;
  try {
    result = await sendRawNewsletterBytes(channelJid, 'sticker', wirePure134);
  } catch (err1) {
    if (!String(err1.message).includes('479')) throw err1;

    try {
      result = await sendRawNewsletterBytes(channelJid, 'image', wirePure134);
    } catch (err2) {
      if (!String(err2.message).includes('479')) throw err2;

      const wireDual26And134 = buildNativeSoundStickerWireBytes(
        proto,
        stickerMessageObj,
        audioMessageObj,
        true
      );

      try {
        result = await sendRawNewsletterBytes(
          channelJid,
          'sticker',
          wireDual26And134
        );
      } catch (err3) {
        if (!String(err3.message).includes('479')) throw err3;

        result = await sendRawNewsletterBytes(
          channelJid,
          'image',
          wireDual26And134
        );
      }
    }
  }

  console.log('Sticker con sonido nativo publicado en el canal:', {
    channelJid,
    messageId: result.messageId,
    serverId: result.serverId,
    webpBytes: webpBuffer.length,
    audioBytes: oggBuffer.length,
    durationSec
  });

  return {
    messageId: result.serverId || result.messageId || 'ok'
  };
}

// =====================================================
// CONEXIÓN WHATSAPP
// =====================================================

function destroySocket() {
  if (!sock) return;
  try { sock.ev.removeAllListeners(); } catch (_) {}
  try { sock.ws?.close(); } catch (_) {}
  try { sock.end(undefined); } catch (_) {}
  sock = null;
  botConnected = false;
}

async function getBaileys() {
  if (!baileysMod) {
    baileysMod = await import('@whiskeysockets/baileys');
  }
  return baileysMod;
}

async function getCollection() {
  if (!MONGODB_URI) {
    throw new Error('Falta configurar MONGODB_URI.');
  }
  if (!mongoClient) {
    mongoClient = new MongoClient(MONGODB_URI, {
      serverSelectionTimeoutMS: 15000
    });
    await mongoClient.connect();
  }
  return mongoClient.db('stickerbot').collection('auth_state');
}

// =====================================================
// VALIDACIÓN Y DESCARGA DE URL
// =====================================================

function isPrivateAddress(address) {
  const version = net.isIP(address);

  if (version === 4) {
    const p = address.split('.').map(Number);
    return (
      p[0] === 0 ||
      p[0] === 10 ||
      p[0] === 127 ||
      p[0] >= 224 ||
      (p[0] === 169 && p[1] === 254) ||
      (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
      (p[0] === 192 && p[1] === 168) ||
      (p[0] === 100 && p[1] >= 64 && p[1] <= 127)
    );
  }

  if (version === 6) {
    const a = address.toLowerCase();
    return (
      a === '::' ||
      a === '::1' ||
      a.startsWith('fc') ||
      a.startsWith('fd') ||
      a.startsWith('fe80:') ||
      a.startsWith('::ffff:127.') ||
      a.startsWith('::ffff:10.') ||
      a.startsWith('::ffff:192.168.')
    );
  }

  return true;
}

async function validateVideoUrl(value) {
  let u;
  try {
    u = new URL(value);
  } catch (_) {
    throw new Error('La URL del video no es válida.');
  }

  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) {
    throw new Error('La URL indicada no está permitida.');
  }

  const host = u.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local')
  ) {
    throw new Error('Dominio no permitido.');
  }

  if (net.isIP(host)) {
    if (isPrivateAddress(host)) {
      throw new Error('No se permiten direcciones privadas.');
    }
  } else {
    const records = await dns.lookup(host, { all: true }).catch(() => []);
    if (!records.length || records.some(x => isPrivateAddress(x.address))) {
      throw new Error('No se pudo validar el dominio de la URL.');
    }
  }

  return u.toString();
}

async function downloadVideoFromUrl(url, destination) {
  const safeUrl = await validateVideoUrl(url);

  await runCommand(
    'yt-dlp',
    [
      '--no-playlist',
      '--no-warnings',
      '--no-progress',
      '--max-filesize',
      '60M',
      '-f',
      'bv*[height<=480][ext=mp4]+ba[ext=m4a]/b[height<=480][ext=mp4]/best[ext=mp4]/best',
      '--merge-output-format',
      'mp4',
      '-o',
      destination,
      safeUrl
    ],
    180000
  );

  if (!fs.existsSync(destination) || fs.statSync(destination).size === 0) {
    throw new Error('No se pudo descargar el video de esa URL.');
  }

  if (fs.statSync(destination).size > 60 * 1024 * 1024) {
    cleanupFiles([destination]);
    throw new Error('El video supera el límite de 60 MB.');
  }

  return destination;
}

// =====================================================
// IDENTIFICAR Y VERIFICAR PERMISOS DEL CANAL
// =====================================================

async function resolveChannelJid() {
  if (resolvedChannelJid) {
    return resolvedChannelJid;
  }

  if (!RAW_CHANNEL) {
    throw new Error('Falta configurar CHANNEL_URL o CHANNEL_JID.');
  }

  if (typeof sock?.newsletterMetadata !== 'function') {
    throw new Error('WhatsApp todavía no permite consultar el canal.');
  }

  let metadata;
  if (RAW_CHANNEL.endsWith('@newsletter')) {
    metadata = await sock.newsletterMetadata('jid', RAW_CHANNEL);
  } else {
    const match = RAW_CHANNEL.match(/whatsapp\.com\/channel\/([A-Za-z0-9_-]+)/i);
    const inviteCode = match ? match[1] : RAW_CHANNEL;
    metadata = await sock.newsletterMetadata('invite', inviteCode);
  }

  const jid = metadata?.id || (RAW_CHANNEL.endsWith('@newsletter') ? RAW_CHANNEL : null);
  if (!jid) {
    throw new Error('No se pudo identificar el canal. Revisa CHANNEL_URL.');
  }

  const role = metadata?.viewer_metadata?.role;
  console.log('Canal verificado:', {
    jid,
    nombre: metadata?.name || '',
    rol: role || 'desconocido'
  });

  if (role && role !== 'OWNER' && role !== 'ADMIN') {
    throw new Error(
      `El número del bot tiene rol "${role}" en ese canal. Debe ser administrador o creador del canal para poder publicar.`
    );
  }

  resolvedChannelJid = jid;
  return resolvedChannelJid;
}

// =====================================================
// AUTENTICACIÓN MONGODB
// =====================================================

async function useMongoAuthState(
  collection,
  initAuthCreds,
  BufferJSON,
  proto,
  forceClean
) {
  const writeData = async (data, id) =>
    collection.updateOne(
      { _id: id },
      { $set: { data: JSON.stringify(data, BufferJSON.replacer) } },
      { upsert: true }
    );

  const readData = async id => {
    const doc = await collection.findOne({ _id: id });
    return doc ? JSON.parse(doc.data, BufferJSON.reviver) : null;
  };

  let creds = forceClean ? null : await readData('creds');

  if (!creds) {
    if (forceClean) {
      await collection.deleteMany({});
    }
    creds = initAuthCreds();
  }

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const result = {};
          if (!ids?.length) return result;
          const keys = ids.map(id => `${type}-${id}`);
          const docs = await collection.find({ _id: { $in: keys } }).toArray();
          const map = new Map(docs.map(d => [d._id, d.data]));

          for (const id of ids) {
            const raw = map.get(`${type}-${id}`);
            let value = raw ? JSON.parse(raw, BufferJSON.reviver) : null;
            if (type === 'app-state-sync-key' && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            result[id] = value;
          }
          return result;
        },
        set: async data => {
          const ops = [];
          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id];
              const key = `${category}-${id}`;
              if (value) {
                ops.push({
                  updateOne: {
                    filter: { _id: key },
                    update: {
                      $set: {
                        data: JSON.stringify(value, BufferJSON.replacer)
                      }
                    },
                    upsert: true
                  }
                });
              } else {
                ops.push({ deleteOne: { filter: { _id: key } } });
              }
            }
          }
          if (ops.length) {
            await collection.bulkWrite(ops, { ordered: false });
          }
        }
      }
    },
    saveCreds: () => writeData(creds, 'creds')
  };
}

// =====================================================
// INICIAR BOT
// =====================================================

async function startWhatsAppBot(usePairingCode = false, forceClean = false) {
  if (isStarting) return;
  isStarting = true;

  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }

  const thisRun = ++runId;

  try {
    if (!MONGODB_URI) {
      statusMessage = 'Falta configurar MONGODB_URI.';
      console.error(statusMessage);
      return;
    }

    const baileys = await getBaileys();
    const makeWASocket =
      baileys.makeWASocket || baileys.default?.default || baileys.default;
    const {
      initAuthCreds,
      BufferJSON,
      proto,
      Browsers,
      DisconnectReason
    } = baileys;

    if (typeof makeWASocket !== 'function') {
      throw new Error(
        'No se encontró makeWASocket. Revisa la versión de baileys instalada.'
      );
    }

    destroySocket();

    const collection = await getCollection();
    const { state, saveCreds } = await useMongoAuthState(
      collection,
      initAuthCreds,
      BufferJSON,
      proto,
      forceClean
    );

    sock = makeWASocket({
      auth: state,
      logger: pino({ level: 'silent' }),
      browser: Browsers.ubuntu('Chrome'),
      printQRInTerminal: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      markOnlineOnConnect: false,
      emitOwnEvents: false,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 15000,
      retryRequestDelayMs: 2000
    });

    let savePromise = Promise.resolve();
    let pairingRequested = false;

    sock.ev.on('creds.update', () => {
      savePromise = savePromise
        .then(() => saveCreds())
        .catch(e => console.error('Error guardando credenciales:', e.message));
    });

    sock.ev.on('connection.update', async update => {
      if (thisRun !== runId) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          lastQrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
          statusMessage = 'Escanea el código QR con WhatsApp.';
        } catch (e) {
          console.error('Error generando QR:', e.message);
        }

        if (usePairingCode && !pairingRequested && BOT_PHONE) {
          pairingRequested = true;
          try {
            const code = await sock.requestPairingCode(BOT_PHONE);
            lastPairingCode = code?.match(/.{1,4}/g)?.join('-') || code;
            console.log('Código de vinculación:', lastPairingCode);
          } catch (e) {
            pairingRequested = false;
            console.error('Error solicitando código:', e.message);
          }
        }
      }

      if (connection === 'open') {
        botConnected = true;
        lastQrDataUrl = null;
        lastPairingCode = null;
        statusMessage = 'Bot conectado correctamente.';

        await savePromise;
        await saveCreds();
        console.log('BOT CONECTADO A WHATSAPP');

        resolveChannelJid().catch(e =>
          console.error('Aviso del canal:', e.message)
        );
      } else if (connection === 'close') {
        botConnected = false;
        await savePromise;

        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reason = lastDisconnect?.error?.message || '';
        const loggedOut =
          statusCode === DisconnectReason.loggedOut ||
          statusCode === 401 ||
          statusCode === 403;

        if (loggedOut) {
          await collection.deleteMany({});
          lastQrDataUrl = null;
          lastPairingCode = null;
          statusMessage = 'Sesión cerrada. Se necesita vincular nuevamente.';

          retryTimer = setTimeout(() => {
            if (thisRun === runId) startWhatsAppBot(false, true);
          }, 3000);
          return;
        }

        if (
          statusCode === 515 ||
          statusCode === DisconnectReason.restartRequired
        ) {
          await saveCreds();
          statusMessage = 'Vinculación aceptada. Reconectando...';

          retryTimer = setTimeout(() => {
            if (thisRun === runId) startWhatsAppBot(false, false);
          }, 1500);
          return;
        }

        const hasSession = Boolean(state.creds.registered || state.creds.me);
        statusMessage = `Conexión interrumpida (${statusCode || reason || 'red'}). Reconectando...`;

        retryTimer = setTimeout(() => {
          if (thisRun === runId) startWhatsAppBot(false, !hasSession);
        }, 4000);
      }
    });
  } catch (error) {
    statusMessage = 'Error de conexión: ' + error.message;
    console.error('Error iniciando WhatsApp:', error.stack || error.message);

    retryTimer = setTimeout(() => {
      if (thisRun === runId) startWhatsAppBot(false, false);
    }, 5000);
  } finally {
    isStarting = false;
  }
}

// =====================================================
// ESTADO DEL BOT, CUOTA DIARIA Y PROGRESO EN VIVO
// =====================================================

app.get('/health', async (req, res) => {
  const isCreator = isCreatorRequest(req);
  let remainingToday = null;

  if (!isCreator) {
    try {
      const usage = await getUserDailyUsage(req);
      remainingToday = usage.remaining;
    } catch (_) {
      remainingToday = DAILY_USER_LIMIT;
    }
  }

  res.json({
    ok: true,
    botConnected,
    channelConfigured: Boolean(RAW_CHANNEL),
    channelUrl: getPublicChannelUrl(),
    qrDataUrl: lastQrDataUrl,
    pairingCode: lastPairingCode,
    statusMessage,
    isCreator,
    dailyLimit: DAILY_USER_LIMIT,
    maxSeconds: MAX_STICKER_SECONDS,
    remainingToday
  });
});

app.get('/api/progress/:jobId', (req, res) => {
  const jobId = String(req.params.jobId || '');
  if (!/^[a-f0-9]{12,32}$/.test(jobId)) {
    return res.status(400).json({ ok: false });
  }
  const info = jobProgress.get(jobId) || {
    percent: 10,
    stage: 'Subiendo archivo al servidor...'
  };
  return res.json({
    ok: true,
    percent: info.percent,
    stage: info.stage
  });
});

// =====================================================
// PREVISUALIZAR VIDEO DESDE URL ANTES DE RECORTAR
// =====================================================

app.post('/api/preview-url', async (req, res) => {
  const url = String(req.body?.url || '').trim();
  if (!url) {
    return res.status(400).json({ error: 'Pega una URL de video válida.' });
  }

  const previewId = crypto.randomBytes(6).toString('hex');
  const destPath = path.join(TMP_DIR, `prev_${previewId}.mp4`);

  try {
    await downloadVideoFromUrl(url, destPath);
    previewCache.set(previewId, {
      filePath: destPath,
      expiresAt: Date.now() + 20 * 60 * 1000
    });

    return res.json({
      ok: true,
      previewId,
      previewUrl: `/api/preview/${previewId}`
    });
  } catch (error) {
    cleanupFiles([destPath]);
    return res.status(400).json({
      error: error.message || 'No se pudo cargar el video de esa URL.'
    });
  }
});

app.get('/api/preview/:previewId', (req, res) => {
  const previewId = String(req.params.previewId || '');
  if (!/^[a-f0-9]{12}$/.test(previewId)) {
    return res.status(400).end();
  }

  const entry = previewCache.get(previewId);
  if (!entry || !fs.existsSync(entry.filePath)) {
    return res.status(404).end();
  }

  const stat = fs.statSync(entry.filePath);
  const fileSize = stat.size;
  const range = req.headers.range;

  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;

    if (isNaN(start) || start >= fileSize || end >= fileSize) {
      return res.status(416).end();
    }

    const chunksize = end - start + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunksize,
      'Content-Type': 'video/mp4'
    });
    fs.createReadStream(entry.filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Accept-Ranges': 'bytes',
      'Content-Type': 'video/mp4'
    });
    fs.createReadStream(entry.filePath).pipe(res);
  }
});

// =====================================================
// SOLICITAR CÓDIGO DE VINCULACIÓN
// =====================================================

app.post('/api/request-code', (req, res) => {
  if (botConnected) {
    return res.json({ ok: true, alreadyConnected: true });
  }
  if (!BOT_PHONE) {
    return res.status(400).json({ error: 'Falta configurar PHONE_NUMBER.' });
  }
  lastPairingCode = null;
  startWhatsAppBot(true, true).catch(e => console.error(e));
  return res.json({ ok: true });
});

// =====================================================
// PÁGINA PARA VINCULAR WHATSAPP
// =====================================================

app.get('/vincular', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Vincular WhatsApp</title>
<style>
*{box-sizing:border-box}
body{font-family:Arial,sans-serif;background:#0f172a;color:#f8fafc;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;padding:20px}
.box{background:#1e293b;padding:28px;border-radius:16px;max-width:430px;width:100%;text-align:center}
.qr-wrap{background:white;padding:14px;border-radius:14px;display:flex;justify-content:center;align-items:center;margin:16px auto;width:270px;height:270px;color:#0f172a}
#qrImg{width:242px;height:242px;display:none}
button{background:#334155;color:white;border:0;padding:12px 18px;border-radius:10px;cursor:pointer}
.code{font-size:1.5rem;font-weight:bold;letter-spacing:3px;color:#4ade80;margin-top:12px}
.ok{background:#16a34a;padding:16px;border-radius:12px}
a.go{display:inline-block;margin-top:16px;background:#22c55e;color:#052e16;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:bold}
</style>
</head>
<body>
<div class="box">
<h2>Vincular WhatsApp del Bot</h2>
<div id="pairArea">
<p>Abre WhatsApp → Dispositivos vinculados → Vincular un dispositivo y escanea este QR.</p>
<div class="qr-wrap">
<span id="qrLoading">Generando QR...</span>
<img id="qrImg" alt="Código QR">
</div>
<p id="statusBox">Cargando...</p>
<button onclick="pedirCodigo()">Pedir código de vinculación</button>
<div id="codeBox" class="code"></div>
</div>
<div id="doneArea" style="display:none">
<div class="ok">BOT CONECTADO EXITOSAMENTE</div>
<a href="/" class="go">Ir a publicar stickers</a>
</div>
</div>
<script>
async function pedirCodigo(){
  const b=document.getElementById('codeBox');
  b.textContent='Solicitando código...';
  try{
    const r=await fetch('/api/request-code',{method:'POST'});
    const d=await r.json();
    if(!r.ok){b.textContent=d.error||'No se pudo solicitar el código';}
  }catch(e){b.textContent='Error de conexión';}
}
async function check(){
  try{
    const r=await fetch('/health',{cache:'no-store'});
    const d=await r.json();
    if(d.botConnected){
      document.getElementById('pairArea').style.display='none';
      document.getElementById('doneArea').style.display='block';
      return;
    }
    document.getElementById('statusBox').textContent=d.statusMessage||'Esperando conexión...';
    if(d.qrDataUrl){
      document.getElementById('qrLoading').style.display='none';
      const img=document.getElementById('qrImg');
      img.src=d.qrDataUrl;
      img.style.display='block';
    }
    if(d.pairingCode){document.getElementById('codeBox').textContent=d.pairingCode;}
  }catch(e){}
}
check();
setInterval(check,2000);
</script>
</body>
</html>`);
});

// =====================================================
// CREAR Y PUBLICAR STICKER CON SONIDO NATIVO EN EL CANAL
// =====================================================

function trackUploadStart(req, res, next) {
  const jobId = String(req.headers['x-job-id'] || '').trim();
  if (/^[a-f0-9]{12,32}$/.test(jobId)) {
    req.jobId = jobId;
    setJobProgress(jobId, 10, 'Subiendo archivo al servidor...');
  }
  next();
}

app.post(
  '/api/create',
  trackUploadStart,
  upload.fields([
    { name: 'video', maxCount: 1 },
    { name: 'image', maxCount: 1 },
    { name: 'audio', maxCount: 1 }
  ]),
  async (req, res) => {
    const jobId = req.jobId || String(req.body?.jobId || '').trim() || null;
    const videoFile = req.files?.video?.[0] || null;
    const imageFile = req.files?.image?.[0] || null;
    const audioFile = req.files?.audio?.[0] || null;

    const id = crypto.randomBytes(6).toString('hex');
    const downloadedVideo = path.join(TMP_DIR, `${id}_download.mp4`);
    const masterClip = path.join(TMP_DIR, `${id}_master.mp4`);
    const outWebp = path.join(TMP_DIR, `${id}_sticker.webp`);
    const outOgg = path.join(TMP_DIR, `${id}_audio.ogg`);

    const temporaryFiles = [
      videoFile?.path,
      imageFile?.path,
      audioFile?.path,
      downloadedVideo,
      masterClip,
      outWebp,
      outOgg
    ];

    try {
      setJobProgress(jobId, 15, 'Validando solicitud y conexión...');

      if (!botConnected || !sock) {
        return res.status(503).json({
          error:
            'El bot no está conectado a WhatsApp. Espera y vuelve a intentar.'
        });
      }

      const isCreator = isCreatorRequest(req);
      if (!isCreator) {
        const usage = await getUserDailyUsage(req);
        if (usage.count >= DAILY_USER_LIMIT) {
          return res.status(429).json({
            error: `Has alcanzado el límite diario de ${DAILY_USER_LIMIT} stickers. Vuelve mañana para crear más.`
          });
        }
      }

      const previewId = String(req.body.previewId || '').trim();
      const rawUrl = String(req.body.url || '').trim();
      const hasUrl = Boolean(rawUrl);
      const hasPreview = /^[a-f0-9]{12}$/.test(previewId);

      const startSec = Math.max(0, parseFloat(req.body.startSec) || 0);
      const audioStartSec = Math.max(0, parseFloat(req.body.audioStartSec) || 0);
      const requestedDuration = parseFloat(req.body.durationSec) || 5;

      const cropOptions = {
        zoom: parseFloat(req.body.zoom) || 1,
        panX: req.body.panX !== undefined ? parseFloat(req.body.panX) : 0.5,
        panY: req.body.panY !== undefined ? parseFloat(req.body.panY) : 0.5
      };

      const uploadedCount =
        Number(Boolean(videoFile)) +
        Number(Boolean(imageFile)) +
        Number(Boolean(audioFile));

      if ((hasUrl || hasPreview) && uploadedCount > 0) {
        return res.status(400).json({
          error:
            'Usa una URL de video o archivos subidos, pero no mezcles ambas opciones.'
        });
      }

      if (videoFile && imageFile) {
        return res.status(400).json({
          error: 'Sube un video o una imagen, no ambos al mismo tiempo.'
        });
      }

      if (audioFile && !videoFile && !imageFile) {
        return res.status(400).json({
          error:
            'El audio necesita una imagen o un video que sirva como parte visual del sticker.'
        });
      }

      if (imageFile && !audioFile) {
        return res.status(400).json({
          error:
            'Para crear un sticker con sonido desde una imagen, también debes subir un archivo de audio.'
        });
      }

      if (!videoFile && !imageFile && !hasUrl && !hasPreview) {
        return res.status(400).json({
          error:
            'Sube un video con sonido, una imagen junto con un audio, o pega una URL de video.'
        });
      }

      const channelJid = await resolveChannelJid();

      let processed;
      let isAnimated = false;

      if (imageFile) {
        const ext = path.extname(imageFile.originalname || '').toLowerCase();
        if (!['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext)) {
          throw new Error('La imagen debe ser JPG, JPEG, PNG, WEBP o GIF.');
        }

        isAnimated = false;
        processed = await createSyncedStaticStickerAndAudio({
          imagePath: imageFile.path,
          audioPath: audioFile.path,
          audioStartSec,
          durationSec: requestedDuration,
          cropOptions,
          outputWebp: outWebp,
          outputOgg: outOgg,
          jobId
        });
      } else {
        let rawVideoPath = null;

        if (videoFile) {
          const ext = path.extname(videoFile.originalname || '').toLowerCase();
          if (
            ![
              '.mp4',
              '.mov',
              '.webm',
              '.mkv',
              '.avi',
              '.3gp',
              '.m4v'
            ].includes(ext)
          ) {
            throw new Error(
              'El video debe ser MP4, MOV, WEBM, MKV, AVI, 3GP o M4V.'
            );
          }
          rawVideoPath = path.join(TMP_DIR, `${id}${ext}`);
          fs.renameSync(videoFile.path, rawVideoPath);
          temporaryFiles.push(rawVideoPath);
        } else if (hasPreview) {
          const entry = previewCache.get(previewId);
          if (!entry || !fs.existsSync(entry.filePath)) {
            throw new Error(
              'La vista previa del video caducó. Vuelve a cargar la URL.'
            );
          }
          rawVideoPath = entry.filePath;
          previewCache.delete(previewId);
          temporaryFiles.push(rawVideoPath);
        } else if (hasUrl) {
          setJobProgress(jobId, 20, 'Descargando video desde la URL...');
          rawVideoPath = await downloadVideoFromUrl(rawUrl, downloadedVideo);
        }

        isAnimated = true;
        processed = await createSyncedAnimatedStickerAndAudio({
          videoPath: rawVideoPath,
          customAudioPath: audioFile ? audioFile.path : null,
          startSec,
          audioStartSec,
          durationSec: requestedDuration,
          cropOptions,
          masterClipPath: masterClip,
          outputWebp: outWebp,
          outputOgg: outOgg,
          jobId
        });
      }

      const publication = sendQueue.then(() =>
        publishNativeSoundStickerToChannel(
          channelJid,
          processed.webpBuffer,
          processed.oggBuffer,
          isAnimated,
          processed.exactDuration,
          jobId
        )
      );

      sendQueue = publication.catch(() => {});
      const result = await publication;

      let remainingToday = null;
      if (!isCreator) {
        const updated = await incrementUserDailyUsage(req);
        remainingToday = updated.remaining;
      }

      setJobProgress(jobId, 100, '¡Listo! Sticker enviado al canal.');

      return res.json({
        ok: true,
        message: `Sticker con sonido sincronizado (${processed.exactDuration}s) publicado en el canal.`,
        messageId: result.messageId,
        channelUrl: getPublicChannelUrl(),
        isCreator,
        dailyLimit: DAILY_USER_LIMIT,
        remainingToday
      });
    } catch (error) {
      if (jobId) jobProgress.delete(jobId);
      console.error('ERROR PUBLICANDO:', error.stack || error.message);
      return res.status(500).json({
        error: error.message || 'No se pudo publicar el sticker con audio.'
      });
    } finally {
      cleanupFiles(temporaryFiles);
    }
  }
);

// =====================================================
// MANEJO DE ERRORES
// =====================================================

app.use((error, req, res, next) => {
  console.error('Error de petición:', error.message);
  if (res.headersSent) return next(error);

  if (error instanceof multer.MulterError) {
    return res.status(400).json({
      error:
        error.code === 'LIMIT_FILE_SIZE'
          ? 'El archivo supera el límite de 100 MB.'
          : error.message
    });
  }

  return res.status(500).json({
    error: error.message || 'Error interno del servidor.'
  });
});

// =====================================================
// CERRAR SERVIDOR
// =====================================================

function shutdown(signal) {
  console.log(`Cerrando servidor (${signal})...`);
  if (retryTimer) clearTimeout(retryTimer);
  destroySocket();

  const closeMongo = mongoClient
    ? mongoClient.close().catch(() => {})
    : Promise.resolve();

  Promise.resolve(closeMongo).finally(() => {
    if (httpServer) {
      httpServer.close(() => process.exit(0));
    } else {
      process.exit(0);
    }
  });
}

httpServer = app.listen(PORT, '0.0.0.0');

httpServer.on('listening', () => {
  console.log(`Servidor activo en puerto ${PORT}`);
  startWhatsAppBot(false, false).catch(error =>
    console.error('Error iniciando bot:', error)
  );
});

httpServer.on('error', error => {
  if (error.code === 'EADDRINUSE') {
    console.error(`El puerto ${PORT} ya está ocupado.`);
  } else {
    console.error('Error del servidor:', error);
  }
  process.exit(1);
});

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
