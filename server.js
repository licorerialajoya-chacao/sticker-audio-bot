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
  fetchLatestBaileysVersion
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
let lastError = null;
let activeVersion = '';
let isStarting = false;
let runId = 0;
let retryTimer = null;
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

async function getLiveWaVersion() {
  try {
    const r = await fetch(
      'https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/baileys-version.json'
    );
    if (r.ok) {
      const data = await r.json();
      if (Array.isArray(data?.version) && data.version.length === 3) {
        return data.version;
      }
    }
  } catch (_) {}

  try {
    const latest = await fetchLatestBaileysVersion();
    if (Array.isArray(latest?.version)) return latest.version;
  } catch (_) {}

  return [2, 3000, 1027934701];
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

  let creds = await readData('creds');
  if (!creds || !creds.registered) {
    await collection.deleteMany({});
    creds = initAuthCreds();
  }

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

async function startWhatsAppBot(forceReset = false) {
  if (isStarting) return;
  isStarting = true;
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  const myRunId = ++runId;

  try {
    if (!MONGODB_URI) {
      lastError = 'Falta MONGODB_URI';
      console.error(lastError);
      return;
    }

    if (sock) {
      try { sock.end(); } catch (_) {}
      sock = null;
    }

    if (!mongoClient) {
      mongoClient = new MongoClient(MONGODB_URI);
      await mongoClient.connect();
    }

    const collection = mongoClient.db('stickerbot').collection('auth_state');
    if (forceReset) {
      await collection.deleteMany({});
      lastPairingCode = null;
    }

    const { state, saveCreds } = await useMongoAuthState(collection);
    const version = await getLiveWaVersion();
    activeVersion = version.join('.');
    console.log('Conectando con version WA:', activeVersion);

    sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      browser: ['Ubuntu', 'Chrome', '20.0.04'],
      printQRInTerminal: false,
      connectTimeoutMs: 60000,
      keepAliveIntervalMs: 25000
    });

    sock.ev.on('creds.update', async () => {
      await saveCreds();
    });

    let pairingRequested = false;

    sock.ev.on('connection.update', async (update) => {
      if (myRunId !== runId) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr && !state.creds.registered && BOT_PHONE && !pairingRequested) {
        pairingRequested = true;
        try {
          const code = await sock.requestPairingCode(BOT_PHONE);
          const formatted = code?.match(/.{1,4}/g)?.join('-') || code;
          lastPairingCode = formatted;
          lastError = null;
          console.log('==============================================');
          console.log('CODIGO DE VINCULACION WHATSAPP:', formatted);
          console.log('==============================================');
        } catch (err) {
          pairingRequested = false;
          lastError = 'Error generando codigo: ' + err.message;
          console.error(lastError);
        }
      }

      if (connection === 'open') {
        botConnected = true;
        lastPairingCode = null;
        lastError = null;
        await saveCreds();
        console.log('BOT CONECTADO EXITOSAMENTE A WHATSAPP');
      } else if (connection === 'close') {
        botConnected = false;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const waitMs = statusCode === 405 ? 45000 : pairingRequested ? 90000 : 10000;
        lastError = `Conexion cerrada (${statusCode || 'red'}). Reintentando en ${waitMs / 1000}s...`;
        console.log(lastError);
        retryTimer = setTimeout(() => {
          if (myRunId === runId) startWhatsAppBot(false);
        }, waitMs);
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
  } catch (err) {
    lastError = err.message;
    console.error('Error iniciando bot:', err.message);
    retryTimer = setTimeout(() => {
      if (myRunId === runId) startWhatsAppBot(false);
    }, 15000);
  } finally {
    isStarting = false;
  }
}

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    botConnected,
    version: activeVersion,
    pairingCode: lastPairingCode,
    lastError
  });
});

app.post('/api/new-code', async (req, res) => {
  startWhatsAppBot(true).catch(() => {});
  res.json({ ok: true });
});

app.get('/vincular', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Vincular WhatsApp</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; padding: 20px; }
    .box { background: #1e293b; padding: 28px; border-radius: 16px; max-width: 420px; width: 100%; text-align: center; box-shadow: 0 10px 25px rgba(0,0,0,0.4); }
    .code { font-size: 2.2rem; font-weight: 800; letter-spacing: 3px; color: #4ade80; background: #0f172a; padding: 16px; border-radius: 12px; margin: 16px 0; border: 1px solid #334155; }
    .btn { background: #334155; color: #f8fafc; border: none; padding: 12px 18px; border-radius: 10px; font-weight: 600; cursor: pointer; margin-top: 8px; }
    .ok { background: #16a34a; color: #fff; padding: 16px; border-radius: 12px; font-weight: 700; }
    .err { color: #fbbf24; font-size: 0.85rem; margin-top: 10px; }
    .ver { color: #64748b; font-size: 0.75rem; margin-top: 10px; }
    a.go { display: inline-block; margin-top: 16px; background: #22c55e; color: #052e16; padding: 12px 20px; border-radius: 10px; text-decoration: none; font-weight: 700; }
  </style>
</head>
<body>
  <div class="box">
    <h2>Vincular WhatsApp Bot</h2>
    <div id="pairArea">
      <p style="color:#cbd5e1;font-size:0.92rem;">En tu WhatsApp de Filipinas ve a <b>Dispositivos vinculados → Vincular con el número de teléfono</b> e ingresa este código:</p>
      <div class="code" id="codeBox">Generando...</div>
      <button class="btn" onclick="pedirNuevo()">Pedir nuevo código</button>
      <div class="err" id="errBox"></div>
      <div class="ver" id="verBox"></div>
    </div>
    <div id="doneArea" style="display:none;">
      <div class="ok">BOT CONECTADO EXITOSAMENTE</div>
      <a href="/" class="go">Ir a crear Stickers con Audio</a>
    </div>
  </div>
  <script>
    async function pedirNuevo() {
      document.getElementById('codeBox').textContent = 'Generando...';
      await fetch('/api/new-code', { method: 'POST' });
    }
    async function check() {
      try {
        var r = await fetch('/health');
        var d = await r.json();
        if (d.botConnected) {
          document.getElementById('pairArea').style.display = 'none';
          document.getElementById('doneArea').style.display = 'block';
          return;
        }
        if (d.pairingCode) document.getElementById('codeBox').textContent = d.pairingCode;
        document.getElementById('errBox').textContent = d.lastError || '';
        document.getElementById('verBox').textContent = d.version ? 'WA v' + d.version : '';
      } catch (e) {}
    }
    check();
    setInterval(check, 2500);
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
