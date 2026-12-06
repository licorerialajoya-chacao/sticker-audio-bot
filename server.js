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
let soundStickerProtoInstalled = false;

const SOUND_STICKER = Symbol.for('stickerpro.soundSticker');

// =====================================================
// PROTOBUF: STICKER CON AUDIO INCRUSTADO
// =====================================================

function readProtoVarint(buffer, position) {
  let value = 0n;
  let shift = 0n;

  while (true) {
    if (position >= buffer.length) {
      throw new Error('Protobuf incompleto.');
    }

    const byte = buffer[position++];
    value |= BigInt(byte & 0x7f) << shift;

    if (!(byte & 0x80)) {
      return [value, position];
    }

    shift += 7n;

    if (shift > 70n) {
      throw new Error('Varint protobuf demasiado largo.');
    }
  }
}

function parseProtoFields(buffer) {
  const fields = [];
  let position = 0;

  while (position < buffer.length) {
    let key;

    [key, position] = readProtoVarint(buffer, position);

    const number = Number(key >> 3n);
    const wire = Number(key & 7n);

    if (!number) {
      throw new Error('Campo protobuf inválido.');
    }

    if (wire === 0) {
      let value;
      [value, position] = readProtoVarint(buffer, position);
      fields.push({ number, wire, value });
    } else if (wire === 2) {
      let length;
      [length, position] = readProtoVarint(buffer, position);

      const end = position + Number(length);

      if (end > buffer.length) {
        throw new Error('Campo protobuf truncado.');
      }

      fields.push({
        number,
        wire,
        value: buffer.subarray(position, end)
      });

      position = end;
    } else if (wire === 1 || wire === 5) {
      const size = wire === 1 ? 8 : 4;

      if (position + size > buffer.length) {
        throw new Error('Campo protobuf truncado.');
      }

      fields.push({
        number,
        wire,
        value: buffer.subarray(position, position + size)
      });

      position += size;
    } else {
      throw new Error(`Tipo protobuf ${wire} no soportado.`);
    }
  }

  return fields;
}

function encodeProtoVarint(number) {
  let value = BigInt(number);
  const bytes = [];

  while (value > 0x7fn) {
    bytes.push(Number(value & 0x7fn) | 0x80);
    value >>= 7n;
  }

  bytes.push(Number(value));

  return Buffer.from(bytes);
}

function protoBytesField(number, value) {
  const bytes = Buffer.from(value);

  return Buffer.concat([
    encodeProtoVarint((number << 3) | 2),
    encodeProtoVarint(bytes.length),
    bytes
  ]);
}

function protoVarintField(number, value) {
  return Buffer.concat([
    encodeProtoVarint(number << 3),
    encodeProtoVarint(value)
  ]);
}

function lastProtoBytesField(fields, number) {
  let result = null;

  for (const field of fields) {
    if (field.number === number && field.wire === 2) {
      result = field.value;
    }
  }

  return result;
}

function encodeStickerAudio(audioMessage, proto) {
  const encoded = Buffer.from(
    proto.Message.AudioMessage.encode(audioMessage).finish()
  );

  if (!audioMessage.mediaKey?.length) {
    return encoded;
  }

  const context = Buffer.concat([
    protoVarintField(1, 1),
    protoBytesField(2, audioMessage.mediaKey)
  ]);

  return Buffer.concat([
    encoded,
    protoBytesField(17, protoBytesField(74, context))
  ]);
}

function encodeSoundStickerWrapper(stickerMessage, sound, proto) {
  const stickerBytes = Buffer.concat([
    Buffer.from(
      proto.Message.StickerMessage.encode(stickerMessage).finish()
    ),
    protoVarintField(24, 0),
    ...(sound.emoji
      ? [protoBytesField(25, Buffer.from(sound.emoji, 'utf8'))]
      : []),
    protoBytesField(26, encodeStickerAudio(sound.audio, proto))
  ]);

  return protoBytesField(
    1,
    protoBytesField(26, stickerBytes)
  );
}

function installSoundStickerProto(proto) {
  if (soundStickerProtoInstalled) return;

  if (
    !proto?.Message?.encode ||
    !proto?.Message?.StickerMessage?.encode ||
    !proto?.Message?.AudioMessage?.encode
  ) {
    throw new Error(
      'La versión instalada de Baileys no expone los codificadores protobuf necesarios.'
    );
  }

  soundStickerProtoInstalled = true;

  const originalEncode = proto.Message.encode.bind(proto.Message);

  proto.Message.encode = function encodeMessageWithSoundSticker(
    message,
    writer
  ) {
    const sound = message?.stickerMessage?.[SOUND_STICKER];

    if (!sound) {
      return originalEncode(message, writer);
    }

    const { stickerMessage, ...otherMessageFields } = message;

    const output = originalEncode(otherMessageFields, writer);

    output
      .uint32((134 << 3) | 2)
      .bytes(
        encodeSoundStickerWrapper(stickerMessage, sound, proto)
      );

    return output;
  };
}

// =====================================================
// ENVÍO DEL STICKER Y AUDIO EN UN SOLO MENSAJE
// =====================================================

async function sendNativeSoundSticker(
  channelJid,
  webpBuffer,
  oggBuffer,
  seconds = 5
) {
  if (!sock || !botConnected) {
    throw new Error('El bot perdió la conexión con WhatsApp.');
  }

  if (
    !baileysMod?.generateWAMessage ||
    !baileysMod?.prepareWAMessageMedia
  ) {
    throw new Error(
      'La versión de Baileys no incluye generateWAMessage/prepareWAMessageMedia.'
    );
  }

  const upload = sock.waUploadToServer;

  const message = await baileysMod.generateWAMessage(
    channelJid,
    { sticker: webpBuffer },
    {
      userJid: sock.user.id,
      upload
    }
  );

  const { audioMessage } =
    await baileysMod.prepareWAMessageMedia(
      {
        audio: oggBuffer,
        mimetype: 'audio/ogg; codecs=opus',
        seconds,
        ptt: false
      },
      { upload }
    );

  if (!audioMessage) {
    throw new Error(
      'WhatsApp no pudo preparar el audio para incrustarlo en el sticker.'
    );
  }

  message.message.stickerMessage.isAnimated = true;

  message.message.stickerMessage[SOUND_STICKER] = {
    audio: audioMessage,
    emoji: null
  };

  await sock.relayMessage(
    channelJid,
    message.message,
    {
      messageId: message.key.id
    }
  );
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
    baileysMod = await import('baileys');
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
// PUBLICAR UN SOLO MENSAJE CON AUDIO INCRUSTADO
// =====================================================

async function publishToChannel(
  channelJid,
  webpBuffer,
  oggBuffer,
  seconds = 5
) {
  return sendNativeSoundSticker(
    channelJid,
    webpBuffer,
    oggBuffer,
    seconds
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

    installSoundStickerProto(proto);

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
    const videoFile = req.files?.video?.[0];
    const imageFile = req.files?.image?.[0];
    const audioFile = req.files?.audio?.[0];

    const id = crypto.randomBytes(6).toString('hex');

    const downloadedVideo = path.join(
      TMP_DIR,
      `${id}_download.mp4`
    );

    const outputWebp = path.join(
      TMP_DIR,
      `${id}.webp`
    );

    const outputOgg = path.join(
      TMP_DIR,
      `${id}.ogg`
    );

    const temporaryFiles = [
      videoFile?.path,
      imageFile?.path,
      audioFile?.path,
      downloadedVideo,
      outputWebp,
      outputOgg
    ];

    try {
      if (!botConnected || !sock) {
        return res.status(503).json({
          error:
            'El bot no está conectado a WhatsApp. Espera y vuelve a intentar.'
        });
      }

      const channelJid = await resolveChannelJid();

      if (videoFile && req.body.url) {
        return res.status(400).json({
          error:
            'Selecciona un video o coloca una URL, pero no ambos.'
        });
      }

      if (imageFile || audioFile) {
        return res.status(400).json({
          error:
            'Para crear un sticker nativo con sonido debes subir un VIDEO que ya tenga audio. Una foto y un audio separados no generan este formato de WhatsApp.'
        });
      }

      let sourceVideo = null;

      if (videoFile) {
        sourceVideo = videoFile.path;
      } else if (req.body.url) {
        sourceVideo = await downloadVideoFromUrl(
          req.body.url.trim(),
          downloadedVideo
        );
      } else {
        return res.status(400).json({
          error:
            'Sube un video con sonido o pega la URL de un video público.'
        });
      }

      // Crear sticker animado WebP.
      await runFFmpeg([
        '-y',
        '-i',
        sourceVideo,
        '-t',
        '5',
        '-vf',
        'fps=15,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
        '-loop',
        '0',
        '-an',
        '-vsync',
        '0',
        '-compression_level',
        '4',
        '-q:v',
        '60',
        outputWebp
      ]);

      // Extraer audio y convertirlo a OGG/Opus.
      await runFFmpeg([
        '-y',
        '-i',
        sourceVideo,
        '-t',
        '5',
        '-vn',
        '-sn',
        '-dn',
        '-map',
        '0:a:0',
        '-map_metadata',
        '-1',
        '-ac',
        '1',
        '-ar',
        '48000',
        '-c:a',
        'libopus',
        '-b:a',
        '48k',
        '-f',
        'ogg',
        outputOgg
      ]);

      if (
        !fs.existsSync(outputWebp) ||
        !fs.existsSync(outputOgg)
      ) {
        throw new Error(
          'No se pudieron generar el sticker animado y su audio. Asegúrate de que el video tenga sonido.'
        );
      }

      const webpBuffer = fs.readFileSync(outputWebp);
      const oggBuffer = fs.readFileSync(outputOgg);

      if (
        oggBuffer.length < 200 ||
        oggBuffer.length > 900 * 1024
      ) {
        throw new Error(
          'El audio convertido no cumple el tamaño admitido por el sticker con sonido. Prueba con un video más corto o con menos audio.'
        );
      }

      cleanupFiles(temporaryFiles);

      // Cola de publicación: un solo mensaje con audio incrustado.
      const publication = sendQueue.then(() =>
        publishToChannel(
          channelJid,
          webpBuffer,
          oggBuffer,
          5
        )
      );

      sendQueue = publication.catch(() => {});

      await publication;

      return res.json({
        ok: true,
        message:
          'Sticker animado con audio incrustado enviado en un solo mensaje al canal.',
        channelUrl: RAW_CHANNEL.startsWith('http')
          ? RAW_CHANNEL
          : ''
      });
    } catch (error) {
      cleanupFiles(temporaryFiles);

      console.error(
        'ERROR PUBLICANDO:',
        error.stack || error.message
      );

      return res.status(500).json({
        error:
          error.message || 'No se pudo publicar el contenido.'
      });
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
