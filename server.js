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

let sock = null;
let baileysMod = null;
let mongoClient = null;
let botConnected = false;
let lastPairingCode = null;
let statusMessage = 'Iniciando servidor...';
let isStarting = false;
let runId = 0;
let retryTimer = null;
let sendQueue = Promise.resolve();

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

async function getCollection() {
  if (!mongoClient) {
    mongoClient = new MongoClient(MONGODB_URI);
    await mongoClient.connect();
  }
  return mongoClient.db('stickerbot').collection('auth_state');
}

async function useMongoAuthState(collection, initAuthCreds, BufferJSON, proto, freshStart) {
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

  let creds = freshStart ? null : await readData('creds');
  if (!creds) {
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

// mode: 'boot' | 'pair' | 'reconnect'
async function startWhatsAppBot(mode = 'boot') {
  if (isStarting) return;
  isStarting = true;
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  const myRunId = ++runId;

  try {
    if (!MONGODB_URI) {
      statusMessage = 'Falta MONGODB_URI';
      console.error(statusMessage);
      return;
    }

    const baileys = await getBaileys();
    const makeWASocket = baileys.makeWASocket || baileys.default?.default || baileys.default;
    const { initAuthCreds, BufferJSON, proto, Browsers, DisconnectReason } = baileys;

    if (sock) {
      try { sock.end(); } catch (_) {}
      sock = null;
    }

    const collection = await getCollection();

    if (mode === 'boot') {
      const existing = await collection.findOne({ _id: 'creds' });
      const parsed = existing ? JSON.parse(existing.data, BufferJSON.reviver) : null;
      if (!parsed || (!parsed.registered && !parsed.me)) {
        await collection.deleteMany({});
        lastPairingCode = null;
        statusMessage = 'Esperando que pulses "Generar código ahora" en /vincular';
        console.log(statusMessage);
        return;
      }
    }

    const freshStart = mode === 'pair';
    if (freshStart) {
      lastPairingCode = null;
      statusMessage = 'Solicitando código a WhatsApp...';
    }

    const { state, saveCreds } = await useMongoAuthState(
      collection,
      initAuthCreds,
      BufferJSON,
      proto,
      freshStart
    );

    sock = makeWASocket({
      auth: state,
      logger: pino({ level: 'silent' }),
      browser: Browsers.ubuntu('Chrome'),
      printQRInTerminal: false,
      connectTimeoutMs: 60000,
      keepAliveIntervalMs: 25000
    });

    let savePromise = Promise.resolve();
    sock.ev.on('creds.update', () => {
      savePromise = savePromise.then(() => saveCreds()).catch(() => {});
    });

    let pairingRequested = false;

    sock.ev.on('connection.update', async (update) => {
      if (myRunId !== runId) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr && mode === 'pair' && !pairingRequested && BOT_PHONE) {
        pairingRequested = true;
        await new Promise((r) => setTimeout(r, 1500));
        if (myRunId !== runId) return;
        try {
          const code = await sock.requestPairingCode(BOT_PHONE);
          const formatted = code?.match(/.{1,4}/g)?.join('-') || code;
          lastPairingCode = formatted;
          statusMessage = 'Código listo. Ingrésalo en tu teléfono ahora.';
          console.log('==============================================');
          console.log('CODIGO DE VINCULACION WHATSAPP:', formatted);
          console.log('==============================================');
        } catch (err) {
          pairingRequested = false;
          statusMessage = 'Error pidiendo código: ' + err.message;
          console.error(statusMessage);
        }
      }

      if (connection === 'open') {
        botConnected = true;
        lastPairingCode = null;
        statusMessage = 'Bot conectado';
        await savePromise;
        await saveCreds();
        console.log('BOT CONECTADO EXITOSAMENTE A WHATSAPP');
      } else if (connection === 'close') {
        botConnected = false;
        await savePromise;
        const statusCode = lastDisconnect?.error?.output?.statusCode;

        if (statusCode === DisconnectReason.loggedOut || statusCode === 401 || statusCode === 403) {
          await collection.deleteMany({});
          lastPairingCode = null;
          statusMessage = 'Sesión cerrada. Pulsa "Generar código ahora" para vincular.';
          console.log(statusMessage);
          return;
        }

        const isRestart = statusCode === 515 || statusCode === DisconnectReason.restartRequired;
        if (isRestart) {
          await saveCreds();
          statusMessage = 'Vinculación aceptada, completando conexión...';
          console.log(statusMessage);
          retryTimer = setTimeout(() => {
            if (myRunId === runId) startWhatsAppBot('reconnect');
          }, 1000);
          return;
        }

        if (!state.creds.registered && !state.creds.me) {
          lastPairingCode = null;
          statusMessage = 'El código venció (60s). Pulsa "Generar código ahora" para pedir otro.';
          console.log(statusMessage);
          return;
        }

        statusMessage = `Reconectando (${statusCode || 'red'})...`;
        console.log(statusMessage);
        retryTimer = setTimeout(() => {
          if (myRunId === runId) startWhatsAppBot('reconnect');
        }, 5000);
      }
    });
  } catch (err) {
    statusMessage = 'Error: ' + err.message;
    console.error('Error iniciando bot:', err.message);
  } finally {
    isStarting = false;
  }
}

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    botConnected,
    pairingCode: lastPairingCode,
    statusMessage
  });
});

app.post('/api/request-code', async (req, res) => {
  if (botConnected) {
    return res.json({ ok: true, alreadyConnected: true });
  }
  startWhatsAppBot('pair').catch(() => {});
  res.json({ ok: true });
});

app.get('/vincular', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Vincular WhatsApp Bot</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; padding: 20px; }
    .box { background: #1e293b; padding: 28px; border-radius: 16px; max-width: 420px; width: 100%; text-align: center; box-shadow: 0 10px 25px rgba(0,0,0,0.4); }
    .code { font-size: 2.3rem; font-weight: 800; letter-spacing: 3px; color: #4ade80; background: #0f172a; padding: 18px; border-radius: 12px; margin: 16px 0; border: 1px solid #334155; }
    .btn { width: 100%; background: #22c55e; color: #052e16; border: none; padding: 14px; border-radius: 12px; font-size: 1rem; font-weight: 800; cursor: pointer; }
    .btn:disabled { opacity: 0.6; cursor: not-allowed; }
    .st { color: #cbd5e1; font-size: 0.9rem; margin-top: 12px; }
    .ok { background: #16a34a; color: #fff; padding: 16px; border-radius: 12px; font-weight: 700; }
    a.go { display: inline-block; margin-top: 16px; background: #22c55e; color: #052e16; padding: 12px 20px; border-radius: 10px; text-decoration: none; font-weight: 700; }
  </style>
</head>
<body>
  <div class="box">
    <h2>Vincular WhatsApp del Bot</h2>
    <div id="pairArea">
      <p style="color:#94a3b8;font-size:0.9rem;">Ten abierta en tu teléfono la pantalla de 8 casillas de <b>Vincular con el número de teléfono</b> y luego pulsa el botón:</p>
      <div class="code" id="codeBox">---- ----</div>
      <button class="btn" id="reqBtn" onclick="pedirCodigo()">Generar código ahora</button>
      <div class="st" id="statusBox">Listo</div>
    </div>
    <div id="doneArea" style="display:none;">
      <div class="ok">BOT CONECTADO EXITOSAMENTE</div>
      <a href="/" class="go">Ir a enviar Stickers con Audio</a>
    </div>
  </div>
  <script>
    async function pedirCodigo() {
      var btn = document.getElementById('reqBtn');
      btn.disabled = true;
      document.getElementById('codeBox').textContent = 'Pidiendo...';
      await fetch('/api/request-code', { method: 'POST' });
      setTimeout(function () { btn.disabled = false; }, 5000);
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
        document.getElementById('codeBox').textContent = d.pairingCode || '---- ----';
        document.getElementById('statusBox').textContent = d.statusMessage || '';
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
    const targetPhone = (req.body?.phone || '').replace(/\D/g, '');

    const id = crypto.randomBytes(3).toString('hex').toUpperCase();
    const outWebp = path.join(TMP_DIR, `${id}.webp`);
    const outOgg = path.join(TMP_DIR, `${id}.ogg`);
    const tempFiles = [videoFile?.path, imageFile?.path, audioFile?.path, outWebp, outOgg];

    try {
      if (!targetPhone || targetPhone.length < 10) {
        cleanupFiles(tempFiles);
        return res.status(400).json({ error: 'Escribe tu número de WhatsApp completo con código de país (ejemplo: 584121234567).' });
      }

      if (!botConnected || !sock) {
        cleanupFiles(tempFiles);
        return res.status(503).json({ error: 'El bot no está vinculado aún. Entra a /vincular primero.' });
      }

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

      let targetJid = `${targetPhone}@s.whatsapp.net`;
      try {
        const [waInfo] = await sock.onWhatsApp(targetPhone);
        if (waInfo) {
          if (!waInfo.exists) {
            return res.status(400).json({ error: 'Ese número no tiene WhatsApp activo. Revisa el código de país.' });
          }
          if (waInfo.jid) targetJid = waInfo.jid;
        }
      } catch (_) {}

      await new Promise((resolve, reject) => {
        sendQueue = sendQueue.then(async () => {
          try {
            await sendAudioSticker(targetJid, webpBuffer, oggBuffer);
            resolve();
          } catch (err) {
            reject(err);
          }
        });
      });

      res.json({ ok: true, sentTo: targetPhone });
    } catch (err) {
      cleanupFiles(tempFiles);
      console.error('Error creando/enviando sticker:', err.message);
      res.status(500).json({ error: 'No se pudo convertir o enviar el sticker. Verifica que el archivo tenga sonido.' });
    }
  }
);

app.listen(PORT, () => {
  console.log(`Servidor activo en puerto ${PORT}`);
  startWhatsAppBot('boot').catch((err) => console.error('Error iniciando bot:', err));
});
