const express = require('express');
const multer = require('multer');
const { MongoClient } = require('mongodb');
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
let baileysMod = null;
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

async function getBaileys() {
  if (!baileysMod) {
    baileysMod = await import('baileys');
  }
  return baileysMod;
}

async function useMongoAuthState(collection, initAuthCreds, BufferJSON, proto) {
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
  const { prepareWAMessageMedia, generateWAMessageFromContent } = await getBaileys();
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

    const baileys = await getBaileys();
    const makeWASocket = baileys.default?.default || baileys.default || baileys.makeWASocket;
    const {
      initAuthCreds,
      BufferJSON,
      proto,
      fetchLatestBaileysVersion,
      Browsers
    } = baileys;

    if (sock) {
      try { sock.end(); } catch (_) {}
      sock = null;
    }

    if (!mongoClient) {
      mongoClient = new MongoClient(MONGODB_URI);
      await mongoClient.connect();
    }

    const collection = mongoClient.db('stickerbot').collection('auth_state');
    const { state, saveCreds } = await useMongoAuthState(collection, initAuthCreds, BufferJSON, proto);

    let version;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
    } catch (_) {}

    activeVersion = version ? version.join('.') : 'v7-default';
    console.log('Conectando con Baileys v7, version WA:', activeVersion);

    sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: pino({ level: 'silent' }),
      browser: Browsers.ubuntu('Chrome'),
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
        const reason = lastDisconnect?.error?.message || '';
        const waitMs = pairingRequested ? 90000 : 30000;
        lastError = `Conexion cerrada (${statusCode || 'red'} ${reason}). Reintentando en ${waitMs / 1000}s...`;
        console.log(lastError);
        retryTimer = setTimeout(() => {
          if (myRunId === runId) startWhatsAppBot();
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
      if (myRunId === runId) startWhatsAppBot();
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
