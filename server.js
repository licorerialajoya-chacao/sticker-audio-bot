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
  generateWAMessageFromContent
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
let lastQr = null;
let lastError = null;
let activeWaVersion = '';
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

async function getWaVersion() {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
    'Accept': '*/*',
    'Accept-Language': 'en-US,en;q=0.9'
  };

  try {
    const resp = await fetch('https://web.whatsapp.com/sw.js', { headers });
    const text = await resp.text();
    const match = text.match(/client_revision["']?\s*:\s*(\d+)/);
    if (match) return [2, 3000, Number(match[1])];
  } catch (_) {}

  try {
    const r = await fetch('https://web.whatsapp.com/check-update?version=2.3000.1025000000&platform=web', { headers });
    const data = await r.json();
    if (data?.currentVersion) {
      return data.currentVersion.split('.').map(Number);
    }
  } catch (_) {}

  return [2, 3000, 1030627514];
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

async function startWhatsAppBot() {
  try {
    if (!MONGODB_URI) {
      lastError = 'Falta MONGODB_URI';
      return;
    }

    if (!mongoClient) {
      mongoClient = new MongoClient(MONGODB_URI);
      await mongoClient.connect();
    }

    const collection = mongoClient.db('stickerbot').collection('auth_state');
    const { state, saveCreds } = await useMongoAuthState(collection);
    const version = await getWaVersion();
    activeWaVersion = version.join('.');
    console.log('Conectando con version WA:', activeWaVersion);

    sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      browser: ['Windows', 'Chrome', '134.0.0'],
      syncFullHistory: false,
      markOnlineOnConnect: false,
      printQRInTerminal: false,
      connectTimeoutMs: 60000,
      keepAliveIntervalMs: 25000
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        lastQr = qr;
        lastError = null;
        console.log('QR listo en /vincular');
      }

      if (connection === 'open') {
        botConnected = true;
        lastQr = null;
        lastError = null;
        console.log('BOT CONECTADO EXITOSAMENTE A WHATSAPP');
      } else if (connection === 'close') {
        botConnected = false;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        lastError = `Reconectando (código ${statusCode || 'red'})...`;
        console.log('Conexion cerrada, codigo:', statusCode);
        setTimeout(startWhatsAppBot, 5000);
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
    console.error('Error en bot:', err.message);
    setTimeout(startWhatsAppBot, 5000);
  }
}

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    botConnected,
    waVersion: activeWaVersion,
    qr: lastQr,
    lastError
  });
});

app.get('/vincular', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Vincular WhatsApp Bot</title>
  <script src="https://cdnjs.cloudflare.com/ajax/libs/qrcode/1.5.1/qrcode.min.js"></script>
  <style>
    body { font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; padding: 20px; }
    .box { background: #1e293b; padding: 28px; border-radius: 16px; max-width: 420px; width: 100%; text-align: center; box-shadow: 0 10px 25px rgba(0,0,0,0.4); }
    .qr-wrap { background: #fff; padding: 14px; border-radius: 12px; display: inline-flex; justify-content: center; align-items: center; margin: 16px 0; width: 256px; height: 256px; color: #0f172a; font-weight: 600; }
    #qrImg { width: 236px; height: 236px; display: none; }
    .ok { background: #16a34a; color: #fff; padding: 16px; border-radius: 12px; font-weight: 700; font-size: 1.1rem; }
    .err { color: #fbbf24; font-size: 0.85rem; margin-top: 8px; }
    .ver { color: #64748b; font-size: 0.75rem; margin-top: 10px; }
    a.btn { display: inline-block; margin-top: 16px; background: #22c55e; color: #052e16; padding: 12px 20px; border-radius: 10px; text-decoration: none; font-weight: 700; }
  </style>
</head>
<body>
  <div class="box">
    <h2>Vincular WhatsApp del Bot</h2>
    <div id="pairArea">
      <p style="color:#cbd5e1;font-size:0.92rem;">Abre tu WhatsApp de Filipinas → <b>Dispositivos vinculados</b> → <b>Vincular un dispositivo</b> y escanea este código:</p>
      <div class="qr-wrap">
        <span id="qrLoading">Generando QR...</span>
        <img id="qrImg" alt="QR WhatsApp" />
      </div>
      <div id="errText" class="err"></div>
      <div id="verText" class="ver"></div>
    </div>
    <div id="doneArea" style="display:none;">
      <div class="ok">BOT CONECTADO EXITOSAMENTE</div>
      <a href="/" class="btn">Ir a crear Stickers con Audio</a>
    </div>
  </div>
  <script>
    var lastRenderedQr = '';
    function showQrUrl(url) {
      document.getElementById('qrLoading').style.display = 'none';
      var img = document.getElementById('qrImg');
      img.src = url;
      img.style.display = 'block';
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
        document.getElementById('errText').textContent = d.lastError || '';
        document.getElementById('verText').textContent = d.waVersion ? 'WA v' + d.waVersion : '';
        if (d.qr && d.qr !== lastRenderedQr) {
          lastRenderedQr = d.qr;
          if (window.QRCode) {
            QRCode.toDataURL(d.qr, { width: 240, margin: 1 }, function (err, url) {
              if (!err && url) showQrUrl(url);
            });
          } else {
            showQrUrl('https://api.qrserver.com/v1/create-qr-code/?size=240x240&data=' + encodeURIComponent(d.qr));
          }
        }
      } catch (e) {}
    }
    check();
    setInterval(check, 2000);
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
