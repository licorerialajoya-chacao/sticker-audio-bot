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
const PORT = Number(process.env.PORT) || 3000;
const MONGODB_URI = process.env.MONGODB_URI;
const BOT_PHONE = (process.env.PHONE_NUMBER || '').replace(/\D/g, '');
const RAW_CHANNEL = (process.env.CHANNEL_JID || process.env.CHANNEL_URL || '').trim();
const TMP_DIR = path.join(__dirname, 'tmp');

fs.mkdirSync(TMP_DIR, { recursive: true });

const upload = multer({
  dest: TMP_DIR,
  limits: { fileSize: 20 * 1024 * 1024, files: 2 }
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
let soundStickerMod = null;

// =====================================================
// ENVÍO NATIVO DE STICKERS CON AUDIO
// =====================================================

async function getSoundStickerLibrary() {
  if (!soundStickerMod) {
    soundStickerMod = await import('wa-sound-sticker');
  }

  return soundStickerMod;
}

async function sendNativeSoundSticker(
  channelJid,
  visualFile,
  audioFile = null,
  options = {}
) {
  if (!sock || !botConnected) {
    throw new Error('El bot perdió la conexión con WhatsApp.');
  }

  if (
    typeof sock.relayMessage !== 'function' ||
    typeof sock.waUploadToServer !== 'function'
  ) {
    throw new Error(
      'La conexión de Baileys no tiene habilitado el envío de archivos multimedia.'
    );
  }

  if (!visualFile || !fs.existsSync(visualFile)) {
    throw new Error(
      'No se encontró la imagen o el video para crear el sticker.'
    );
  }

  if (audioFile && !fs.existsSync(audioFile)) {
    throw new Error('No se encontró el archivo de audio.');
  }

  const { sendSoundSticker } = await getSoundStickerLibrary();

  const isVideo = Boolean(options.useVideoAudio);
  const maxDurationSec = isVideo ? 5 : 10;

  const result = await sendSoundSticker(sock, channelJid, {
    filePath: visualFile,

    ...(audioFile ? { audioPath: audioFile } : {}),

    ...(isVideo && !audioFile
      ? { useVideoAudio: true }
      : {}),

    durationSec: maxDurationSec,
    maxDurationSec,

    fit: 'cover',

    packName: 'STICKER AUDIOS 26',
    publisher: 'STICKER AUDIOS 26',

    emojis: ['🔊'],

    baileys: baileysMod,

    logger: pino({ level: 'silent' })
  });

  if (!result?.hasAudio || !result?.messageId) {
    throw new Error(
      'WhatsApp no confirmó la creación del sticker nativo con audio.'
    );
  }

  console.log('Sticker con audio enviado al canal:', {
    messageId: result.messageId,
    webpBytes: result.webpBytes,
    audioBytes: result.audioBytes,
    audioSeconds: result.audioSeconds
  });

  return result;
}

// =====================================================
// COMANDOS DEL SISTEMA
// =====================================================

function runCommand(command, args, timeout = 120000) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        timeout,
        maxBuffer: 10 * 1024 * 1024,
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

const runFFmpeg = args => runCommand('ffmpeg', args, 120000);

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

// =====================================================
// CONEXIÓN WHATSAPP
// =====================================================

function destroySocket() {
  if (!sock) return;

  try {
    sock.ev.removeAllListeners();
  } catch (_) {}

  try {
    sock.ws?.close();
  } catch (_) {}

  try {
    sock.end(undefined);
  } catch (_) {}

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
    mongoClient = new MongoClient(
      MONGODB_URI,
      { serverSelectionTimeoutMS: 15000 }
    );

    await mongoClient.connect();
  }

  return mongoClient.db('stickerbot').collection('auth_state');
}

// =====================================================
// VALIDACIÓN DE URL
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

  if (
    !['http:', 'https:'].includes(u.protocol) ||
    u.username ||
    u.password
  ) {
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

    if (
      !records.length ||
      records.some(x => isPrivateAddress(x.address))
    ) {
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
      '20M',
      '-f',
      'best[ext=mp4]/best',
      '--merge-output-format',
      'mp4',
      '-o',
      destination,
      safeUrl
    ],
    180000
  );

  if (
    !fs.existsSync(destination) ||
    fs.statSync(destination).size === 0
  ) {
    throw new Error('No se pudo descargar el video de esa URL.');
  }

  if (fs.statSync(destination).size > 20 * 1024 * 1024) {
    cleanupFiles([destination]);
    throw new Error('El video supera el límite de 20 MB.');
  }

  return destination;
}

// =====================================================
// IDENTIFICAR CANAL DE WHATSAPP
// =====================================================

async function resolveChannelJid() {
  if (resolvedChannelJid) {
    return resolvedChannelJid;
  }

  if (!RAW_CHANNEL) {
    throw new Error('Falta configurar CHANNEL_URL o CHANNEL_JID.');
  }

  if (RAW_CHANNEL.endsWith('@newsletter')) {
    return (resolvedChannelJid = RAW_CHANNEL);
  }

  const match = RAW_CHANNEL.match(
    /whatsapp\.com\/channel\/([A-Za-z0-9_-]+)/i
  );

  const inviteCode = match ? match[1] : RAW_CHANNEL;

  if (typeof sock?.newsletterMetadata !== 'function') {
    throw new Error(
      'WhatsApp todavía no permite consultar el canal.'
    );
  }

  const metadata = await sock.newsletterMetadata(
    'invite',
    inviteCode
  );

  if (!metadata?.id) {
    throw new Error(
      'No se pudo identificar el canal. Revisa CHANNEL_URL.'
    );
  }

  resolvedChannelJid = metadata.id;

  console.log('Canal identificado:', resolvedChannelJid);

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
      {
        $set: {
          data: JSON.stringify(data, BufferJSON.replacer)
        }
      },
      { upsert: true }
    );

  const readData = async id => {
    const doc = await collection.findOne({ _id: id });

    return doc
      ? JSON.parse(doc.data, BufferJSON.reviver)
      : null;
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

          const docs = await collection
            .find({ _id: { $in: keys } })
            .toArray();

          const map = new Map(
            docs.map(d => [d._id, d.data])
          );

          for (const id of ids) {
            const raw = map.get(`${type}-${id}`);

            let value = raw
              ? JSON.parse(raw, BufferJSON.reviver)
              : null;

            if (
              type === 'app-state-sync-key' &&
              value
            ) {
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
                ops.push({
                  deleteOne: {
                    filter: { _id: key }
                  }
                });
              }
            }
          }

          if (ops.length) {
            await collection.bulkWrite(
              ops,
              { ordered: false }
            );
          }
        }
      }
    },

    saveCreds: () => writeData(creds, 'creds')
  };
}

// =====================================================
// PUBLICAR UN STICKER NATIVO CON AUDIO EN EL CANAL
// =====================================================

async function publishToChannel(
  channelJid,
  visualFile,
  audioFile,
  options = {}
) {
  return sendNativeSoundSticker(
    channelJid,
    visualFile,
    audioFile,
    options
  );
}

// =====================================================
// INICIAR BOT
// =====================================================

async function startWhatsAppBot(
  usePairingCode = false,
  forceClean = false
) {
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
      baileys.makeWASocket ||
      baileys.default?.default ||
      baileys.default;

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
        .catch(e =>
          console.error(
            'Error guardando credenciales:',
            e.message
          )
        );
    });

    sock.ev.on('connection.update', async update => {
      if (thisRun !== runId) return;

      const {
        connection,
        lastDisconnect,
        qr
      } = update;

      if (qr) {
        try {
          lastQrDataUrl = await QRCode.toDataURL(
            qr,
            { width: 280, margin: 2 }
          );

          statusMessage = 'Escanea el código QR con WhatsApp.';
        } catch (e) {
          console.error(
            'Error generando QR:',
            e.message
          );
        }

        if (
          usePairingCode &&
          !pairingRequested &&
          BOT_PHONE
        ) {
          pairingRequested = true;

          try {
            const code = await sock.requestPairingCode(
              BOT_PHONE
            );

            lastPairingCode =
              code?.match(/.{1,4}/g)?.join('-') || code;

            console.log(
              'Código de vinculación:',
              lastPairingCode
            );
          } catch (e) {
            pairingRequested = false;

            console.error(
              'Error solicitando código:',
              e.message
            );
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

        const statusCode =
          lastDisconnect?.error?.output?.statusCode;

        const reason =
          lastDisconnect?.error?.message || '';

        const loggedOut =
          statusCode === DisconnectReason.loggedOut ||
          statusCode === 401 ||
          statusCode === 403;

        if (loggedOut) {
          await collection.deleteMany({});

          lastQrDataUrl = null;
          lastPairingCode = null;

          statusMessage =
            'Sesión cerrada. Se necesita vincular nuevamente.';

          retryTimer = setTimeout(() => {
            if (thisRun === runId) {
              startWhatsAppBot(false, true);
            }
          }, 3000);

          return;
        }

        if (
          statusCode === 515 ||
          statusCode === DisconnectReason.restartRequired
        ) {
          await saveCreds();

          statusMessage =
            'Vinculación aceptada. Reconectando...';

          retryTimer = setTimeout(() => {
            if (thisRun === runId) {
              startWhatsAppBot(false, false);
            }
          }, 1500);

          return;
        }

        const hasSession = Boolean(
          state.creds.registered || state.creds.me
        );

        statusMessage =
          `Conexión interrumpida (${statusCode || reason || 'red'}). Reconectando...`;

        retryTimer = setTimeout(() => {
          if (thisRun === runId) {
            startWhatsAppBot(false, !hasSession);
          }
        }, 4000);
      }
    });
  } catch (error) {
    statusMessage = 'Error de conexión: ' + error.message;

    console.error(
      'Error iniciando WhatsApp:',
      error.stack || error.message
    );

    retryTimer = setTimeout(() => {
      if (thisRun === runId) {
        startWhatsAppBot(false, false);
      }
    }, 5000);
  } finally {
    isStarting = false;
  }
}

// =====================================================
// ESTADO DEL BOT
// =====================================================

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    botConnected,
    channelConfigured: Boolean(RAW_CHANNEL),
    channelUrl: RAW_CHANNEL.startsWith('http')
      ? RAW_CHANNEL
      : '',
    qrDataUrl: lastQrDataUrl,
    pairingCode: lastPairingCode,
    statusMessage
  });
});

// =====================================================
// SOLICITAR CÓDIGO DE VINCULACIÓN
// =====================================================

app.post('/api/request-code', (req, res) => {
  if (botConnected) {
    return res.json({
      ok: true,
      alreadyConnected: true
    });
  }

  if (!BOT_PHONE) {
    return res.status(400).json({
      error: 'Falta configurar PHONE_NUMBER.'
    });
  }

  lastPairingCode = null;

  startWhatsAppBot(true, true).catch(e =>
    console.error(e)
  );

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
body{
font-family:Arial,sans-serif;
background:#0f172a;
color:#f8fafc;
display:flex;
justify-content:center;
align-items:center;
min-height:100vh;
margin:0;
padding:20px
}
.box{
background:#1e293b;
padding:28px;
border-radius:16px;
max-width:430px;
width:100%;
text-align:center
}
.qr-wrap{
background:white;
padding:14px;
border-radius:14px;
display:flex;
justify-content:center;
align-items:center;
margin:16px auto;
width:270px;
height:270px;
color:#0f172a
}
#qrImg{
width:242px;
height:242px;
display:none
}
button{
background:#334155;
color:white;
border:0;
padding:12px 18px;
border-radius:10px;
cursor:pointer
}
.code{
font-size:1.5rem;
font-weight:bold;
letter-spacing:3px;
color:#4ade80;
margin-top:12px
}
.ok{
background:#16a34a;
padding:16px;
border-radius:12px
}
a.go{
display:inline-block;
margin-top:16px;
background:#22c55e;
color:#052e16;
padding:12px 20px;
border-radius:10px;
text-decoration:none;
font-weight:bold
}
</style>
</head>
<body>
<div class="box">
<h2>Vincular WhatsApp del Bot</h2>

<div id="pairArea">
<p>
Abre WhatsApp → Dispositivos vinculados →
Vincular un dispositivo y escanea este QR.
</p>

<div class="qr-wrap">
<span id="qrLoading">Generando QR...</span>
<img id="qrImg" alt="Código QR">
</div>

<p id="statusBox">Cargando...</p>

<button onclick="pedirCodigo()">
Pedir código de vinculación
</button>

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

    if(!r.ok){
      b.textContent=d.error||'No se pudo solicitar el código';
    }
  }catch(e){
    b.textContent='Error de conexión';
  }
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

    document.getElementById('statusBox').textContent=
      d.statusMessage||'Esperando conexión...';

    if(d.qrDataUrl){
      document.getElementById('qrLoading').style.display='none';

      const img=document.getElementById('qrImg');
      img.src=d.qrDataUrl;
      img.style.display='block';
    }

    if(d.pairingCode){
      document.getElementById('codeBox').textContent=d.pairingCode;
    }
  }catch(e){}
}

check();
setInterval(check,2000);
</script>
</body>
</html>`);
});

// =====================================================
// CREAR Y PUBLICAR STICKER CON AUDIO
// =====================================================

app.post(
  '/api/create',
  upload.fields([
    { name: 'video', maxCount: 1 },
    { name: 'image', maxCount: 1 },
    { name: 'audio', maxCount: 1 }
  ]),
  async (req, res) => {
    const videoFile = req.files?.video?.[0] || null;
    const imageFile = req.files?.image?.[0] || null;
    const audioFile = req.files?.audio?.[0] || null;

    const id = crypto.randomBytes(6).toString('hex');

    const downloadedVideo = path.join(
      TMP_DIR,
      `${id}_download.mp4`
    );

    const temporaryFiles = [
      videoFile?.path,
      imageFile?.path,
      audioFile?.path,
      downloadedVideo
    ];

    try {
      if (!botConnected || !sock) {
        return res.status(503).json({
          error:
            'El bot no está conectado a WhatsApp. Espera y vuelve a intentar.'
        });
      }

      const hasUrl = Boolean(
        String(req.body.url || '').trim()
      );

      const uploadedCount =
        Number(Boolean(videoFile)) +
        Number(Boolean(imageFile)) +
        Number(Boolean(audioFile));

      if (hasUrl && uploadedCount > 0) {
        return res.status(400).json({
          error:
            'Usa una URL de video o archivos subidos, pero no mezcles ambas opciones.'
        });
      }

      if (videoFile && imageFile) {
        return res.status(400).json({
          error:
            'Sube un video o una imagen, no ambos al mismo tiempo.'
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

      if (!videoFile && !imageFile && !hasUrl) {
        return res.status(400).json({
          error:
            'Sube un video con sonido, una imagen junto con un audio, o pega una URL de video.'
        });
      }

      let visualFile = null;
      let audioSource = audioFile?.path || null;
      let useVideoAudio = false;

      if (imageFile) {
        const ext = path.extname(
          imageFile.originalname || ''
        ).toLowerCase();

        if (
          !['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext)
        ) {
          throw new Error(
            'La imagen debe ser JPG, JPEG, PNG, WEBP o GIF.'
          );
        }

        visualFile = imageFile.path;
      } else if (videoFile) {
        const ext = path.extname(
          videoFile.originalname || ''
        ).toLowerCase();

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

        visualFile = path.join(
          TMP_DIR,
          `${id}${ext}`
        );

        fs.renameSync(
          videoFile.path,
          visualFile
        );

        temporaryFiles.push(visualFile);

        if (!audioSource) {
          useVideoAudio = true;
        }
      } else if (hasUrl) {
        visualFile = await downloadVideoFromUrl(
          String(req.body.url).trim(),
          downloadedVideo
        );

        useVideoAudio = true;
      }

      if (useVideoAudio && audioFile) {
        useVideoAudio = false;
      }

      if (
        audioSource &&
        fs.statSync(audioSource).size > 25 * 1024 * 1024
      ) {
        throw new Error(
          'El archivo de audio supera el límite de 25 MB.'
        );
      }

      const channelJid = await resolveChannelJid();

      // Video: hasta 5 segundos de sonido original.
      // Imagen + audio: hasta 10 segundos.
      const publication = sendQueue.then(() =>
        publishToChannel(
          channelJid,
          visualFile,
          audioSource,
          { useVideoAudio }
        )
      );

      sendQueue = publication.catch(() => {});

      const result = await publication;

      return res.json({
        ok: true,
        message:
          'Sticker nativo con audio publicado en un solo mensaje del canal.',
        messageId: result.messageId,
        audioSeconds: result.audioSeconds,
        channelUrl: RAW_CHANNEL.startsWith('http')
          ? RAW_CHANNEL
          : ''
      });
    } catch (error) {
      console.error(
        'ERROR PUBLICANDO:',
        error.stack || error.message
      );

      return res.status(500).json({
        error:
          error.message || 'No se pudo publicar el sticker con audio.'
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

  if (res.headersSent) {
    return next(error);
  }

  if (error instanceof multer.MulterError) {
    return res.status(400).json({
      error:
        error.code === 'LIMIT_FILE_SIZE'
          ? 'El archivo supera el límite de 20 MB.'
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

  if (retryTimer) {
    clearTimeout(retryTimer);
  }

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

// =====================================================
// INICIAR SERVIDOR: UN SOLO app.listen()
// =====================================================

httpServer = app.listen(PORT, '0.0.0.0');

httpServer.on('listening', () => {
  console.log(`Servidor activo en puerto ${PORT}`);

  startWhatsAppBot(false, false).catch(error =>
    console.error('Error iniciando bot:', error)
  );
});

httpServer.on('error', error => {
  if (error.code === 'EADDRINUSE') {
    console.error(
      `El puerto ${PORT} ya está ocupado. Detén la instancia anterior; no inicies dos servidores en el mismo puerto.`
    );
  } else {
    console.error('Error del servidor:', error);
  }

  process.exit(1);
});

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
