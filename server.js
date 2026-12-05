const express = require('express');
const multer = require('multer');
const { MongoClient } = require('mongodb');
const {
  default: makeWASocket,
  DisconnectReason,
  initAuthCreds,
  BufferJSON,
  proto,
  prepareWAMessageMedia,
  generateWAMessageFromContent,
  fetchLatestBaileysVersion,
  Browsers
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const MONGODB_URI = process.env.MONGODB_URI;
const BOT_PHONE = (process.env.PHONE_NUMBER || '').replace(/\D/g, '');

const TMP_DIR = path.join(__dirname, 'tmp');
if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });

const upload = multer({
  dest: TMP_DIR,
  limits: { fileSize: 20 * 1024 * 1024 }
});

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

const pendingStickers = new Map();
const dailyLimits = new Map();
let sock = null;
let mongoClient = null;
let botConnected = false;
let lastPairingCode = null;
let lastQr = null;
let sendQueue = Promise.resolve();

setInterval(() => {
  const now = Date.now();
  for (const [code, item] of pendingStickers.entries()) {
    if (item.expiresAt < now) pendingStickers.delete(code);
  }
}, 60 * 1000);

function runFFmpeg(args) {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', args, { timeout: 30000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr || err.message));
      resolve();
    });
  });
}

function cleanupFiles(files) {
  for (const f of files) {
    if (f && fs.existsSync(f)) {
      try { fs.unlinkSync(f); } catch (_) {}
    }
  }
}

async function useMongoAuthState(collection) {
  const writeData = async (data, id) => {
    await collection.updateOne(
      { _id: id },
      { $set: { data: JSON.stringify(data, BufferJSON.replacer) } },
      { upsert: true }
    );
  };
  const readData = async (id) => {
    const doc = await collection.findOne({ _id: id });
    return doc ? JSON.parse(doc.data, BufferJSON.reviver) : null;
  };
  const removeData = async (id) => {
    await collection.deleteOne({ _id: id });
  };

  const creds = (await readData('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          await Promise.all(
            ids.map(async (id) => {
              let value = await readData(`${type}-${id}`);
              if (type === 'app-state-sync-key' && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              data[id] = value;
            })
          );
          return data;
        },
        set: async (data) => {
          const tasks = [];
          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id];
              const key = `${category}-${id}`;
              tasks.push(value ? writeData(value, key) : removeData(key));
            }
          }
          await Promise.all(tasks);
        }
      }
    },
    saveCreds: () => writeData(creds, 'creds')
  };
}

async function sendAudioSticker(jid, webpBuffer, oggBuffer) {
  const stickerMedia = await prepareWAMessageMedia(
    { sticker: webpBuffer },
    { upload: sock.waUploadToServer }
  );
  const audioMedia = await prepareWAMessageMedia(
    { audio: oggBuffer, mimetype: 'audio/ogg; codecs=opus' },
    { upload: sock.waUploadToServer }
  );

  stickerMedia.stickerMessage.isAnimated = true;
  if (audioMedia.audioMessage) {
    stickerMedia.stickerMessage.audioMessage = audioMedia.audioMessage;
  }

  const msg = generateWAMessageFromContent(
    jid,
    { stickerMessage: stickerMedia.stickerMessage },
    { userJid: sock.user.id }
  );

  await sock.relayMessage(jid, msg.message, { messageId: msg.key.id });
}

async function startWhatsAppBot() {
  if (!MONGODB_URI) {
    console.error('Falta la variable de entorno MONGODB_URI');
    return;
  }

  if (!mongoClient) {
    mongoClient = new MongoClient(MONGODB_URI);
    await mongoClient.connect();
  }

  const collection = mongoClient.db('stickerbot').collection('auth_state');
  const { state, saveCreds } = await useMongoAuthState(collection);

  let version;
  try {
    const latest = await fetchLatestBaileysVersion();
    version = latest.version;
    console.log('Usando version WA Web:', version.join('.'));
  } catch (_) {
    console.log('Usando version WA por defecto');
  }

  sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: Browsers.ubuntu('Chrome'),
    printQRInTerminal: false,
    connectTimeoutMs: 60000,
    keepAliveIntervalMs: 25000
  });

  sock.ev.on('creds.update', saveCreds);

  let pairingCodeRequested = false;

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      lastQr = qr;
      if (!state.creds.registered && BOT_PHONE && !pairingCodeRequested) {
        pairingCodeRequested = true;
        try {
          const code = await sock.requestPairingCode(BOT_PHONE);
          lastPairingCode = code;
          console.log('==============================================');
          console.log('CODIGO DE VINCULACION WHATSAPP:', code);
          console.log('==============================================');
        } catch (err) {
          pairingCodeRequested = false;
          console.error('Error generando codigo de vinculacion:', err.message);
        }
      }
    }

    if (connection === 'open') {
      botConnected = true;
      lastPairingCode = null;
      lastQr = null;
      console.log('BOT CONECTADO EXITOSAMENTE A WHATSAPP');
    } else if (connection === 'close') {
      botConnected = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      console.log('Conexion cerrada, codigo:', statusCode);
      if (statusCode !== DisconnectReason.loggedOut) {
        setTimeout(startWhatsAppBot, 5000);
      } else {
        console.log('Sesion cerrada en WhatsApp. Borra auth_state en MongoDB para volver a vincular.');
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const m of messages) {
      if (!m.message || m.key.fromMe) continue;
      const jid = m.key.remoteJid;
      if (!jid || jid.endsWith('@g.us')) continue;

      const text = (
        m.message.conversation ||
        m.message.extendedTextMessage?.text ||
        ''
      ).trim().toUpperCase();

      const match = text.match(/STK-[A-Z0-9]{4,6}/);
      if (!match) continue;

      const code = match[0];
      const item = pendingStickers.get(code);

      if (!item) {
        await sock.sendMessage(jid, {
          text: 'Ese codigo ya vencio o no existe. Crea uno nuevo en la web.'
        });
        continue;
      }

      const today = new Date().toISOString().slice(0, 10);
      const userKey = `${jid}_${today}`;
      const count = dailyLimits.get(userKey) || 0;
      if (count >= 10) {
        await sock.sendMessage(jid, {
          text: 'Alcanzaste el limite de 10 stickers por hoy. Vuelve manana.'
        });
        continue;
      }

      pendingStickers.delete(code);
      dailyLimits.set(userKey, count + 1);

      sendQueue = sendQueue.then(async () => {
        try {
          await sendAudioSticker(jid, item.webp, item.ogg);
          await new Promise((r) => setTimeout(r, 3500));
        } catch (err) {
          console.error('Error enviando sticker:', err.message);
        }
      });
    }
  });
}

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    botConnected,
    pairingCode: lastPairingCode,
    qr: lastQr
  });
});

app.get('/vincular', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Vincular WhatsApp Bot</title>
  <script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js"></script>
  <style>
    body { font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; padding: 20px; }
    .box { background: #1e293b; padding: 28px; border-radius: 16px; max-width: 420px; width: 100%; text-align: center; box-shadow: 0 10px 25px rgba(0,0,0,0.4); }
    #qrcode { background: #fff; padding: 16px; border-radius: 12px; display: inline-block; margin: 16px 0; min-width: 232px; min-height: 232px; }
    .code { font-size: 2rem; font-weight: 800; letter-spacing: 4px; color: #4ade80; background: #0f172a; padding: 12px; border-radius: 10px; margin: 12px 0; }
    .ok { background: #16a34a; color: #fff; padding: 16px; border-radius: 12px; font-weight: 700; font-size: 1.1rem; }
    a.btn { display: inline-block; margin-top: 16px; background: #22c55e; color: #052e16; padding: 12px 20px; border-radius: 10px; text-decoration: none; font-weight: 700; }
  </style>
</head>
<body>
  <div class="box">
    <h2>Vincular WhatsApp del Bot</h2>
    <div id="status">Cargando conexión...</div>
    <div id="pairArea" style="display:none;">
      <p style="color:#cbd5e1;font-size:0.9rem;"><b>Opción 1 (Más rápida):</b> Escanea este QR con tu WhatsApp de Filipinas (Dispositivos vinculados):</p>
      <div id="qrcode"></div>
      <p style="color:#cbd5e1;font-size:0.9rem;"><b>Opción 2:</b> O ingresa este código de 8 caracteres:</p>
      <div class="code" id="pairCode">Esperando...</div>
    </div>
    <div id="doneArea" style="display:none;">
      <div class="ok">BOT CONECTADO EXITOSAMENTE</div>
      <a href="/" class="btn">Ir a crear Stickers con Audio</a>
    </div>
  </div>
  <script>
    var lastRenderedQr = '';
    async function check() {
      try {
        var r = await fetch('/health');
        var d = await r.json();
        if (d.botConnected) {
          document.getElementById('status').style.display = 'none';
          document.getElementById('pairArea').style.display = 'none';
          document.getElementById('doneArea').style.display = 'block';
          return;
        }
        document.getElementById('status').textContent = 'Esperando que vincules tu teléfono...';
        document.getElementById('pairArea').style.display = 'block';
        if (d.pairingCode) {
          document.getElementById('pairCode').textContent = d.pairingCode;
        }
        if (d.qr && d.qr !== lastRenderedQr) {
          lastRenderedQr = d.qr;
          var qEl = document.getElementById('qrcode');
          qEl.innerHTML = '';
          new QRCode(qEl, { text: d.qr, width: 200, height: 200 });
        }
      } catch (e) {}
    }
    check();
    setInterval(check, 3000);
  </script>
</body>
</html>`);
});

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

    const id = crypto.randomBytes(3).toString('hex').toUpperCase();
    const outWebp = path.join(TMP_DIR, `${id}.webp`);
    const outOgg = path.join(TMP_DIR, `${id}.ogg`);
    const tempFiles = [videoFile?.path, imageFile?.path, audioFile?.path, outWebp, outOgg];

    try {
      if (videoFile) {
        await runFFmpeg([
          '-y', '-i', videoFile.path,
          '-t', '5',
          '-vf', 'fps=15,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
          '-loop', '0', '-an', '-vsync', '0',
          '-compression_level', '4', '-q:v', '65',
          outWebp
        ]);
        await runFFmpeg([
          '-y', '-i', videoFile.path,
          '-t', '5', '-vn',
          '-c:a', 'libopus', '-b:a', '64k', '-ar', '48000', '-ac', '1',
          outOgg
        ]);
      } else if (imageFile && audioFile) {
        await runFFmpeg([
          '-y', '-loop', '1', '-i', imageFile.path,
          '-t', '5',
          '-vf', 'fps=10,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
          '-loop', '0', '-an', '-vsync', '0',
          '-compression_level', '4', '-q:v', '75',
          outWebp
        ]);
        await runFFmpeg([
          '-y', '-i', audioFile.path,
          '-t', '5', '-vn',
          '-c:a', 'libopus', '-b:a', '64k', '-ar', '48000', '-ac', '1',
          outOgg
        ]);
      } else {
        cleanupFiles(tempFiles);
        return res.status(400).json({ error: 'Sube un video corto o una imagen con audio.' });
      }

      const webpBuffer = fs.readFileSync(outWebp);
      const oggBuffer = fs.readFileSync(outOgg);
      cleanupFiles(tempFiles);

      const code = `STK-${id}`;
      pendingStickers.set(code, {
        webp: webpBuffer,
        ogg: oggBuffer,
        expiresAt: Date.now() + 15 * 60 * 1000
      });

      const waUrl = `https://wa.me/${BOT_PHONE}?text=${encodeURIComponent(code)}`;
      res.json({ ok: true, code, waUrl });
    } catch (err) {
      cleanupFiles(tempFiles);
      console.error('Error FFmpeg:', err.message);
      res.status(500).json({ error: 'No se pudo procesar el archivo. Verifica que tenga sonido.' });
    }
  }
);

app.listen(PORT, () => {
  console.log(`Servidor activo en puerto ${PORT}`);
  startWhatsAppBot().catch((err) => console.error('Error iniciando bot:', err));
});
