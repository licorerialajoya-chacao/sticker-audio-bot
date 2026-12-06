const express = require('express');
const multer = require('multer');
const { MongoClient } = require('mongodb');
const pino = require('pino');
const QRCode = require('qrcode');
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
let lastQrDataUrl = null;
let lastPairingCode = null;
let statusMessage = 'Iniciando conexión...';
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

function destroySocket() {
  if (!sock) return;
  try { sock.ev.removeAllListeners(); } catch (_) {}
  try { sock.ws?.close(); } catch (_) {}
  try { sock.end(undefined); } catch (_) {}
  sock = null;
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

async function useMongoAuthState(collection, initAuthCreds, BufferJSON, proto, forceClean) {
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

  let creds = forceClean ? null : await readData('creds');
  if (!creds || (!creds.registered && !creds.me)) {
    await collection.deleteMany({});
    creds = initAuthCreds();
  }

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          if (!ids || ids.length === 0) return data;
          const dbIds = ids.map((id) => `${type}-${id}`);
          const docs = await collection.find({ _id: { $in: dbIds } }).toArray();
          const map = new Map(docs.map((d) => [d._id, d.data]));
          for (const id of ids) {
            const raw = map.get(`${type}-${id}`);
            let value = raw ? JSON.parse(raw, BufferJSON.reviver) : null;
            if (type === 'app-state-sync-key' && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            data[id] = value;
          }
          return data;
        },
        set: async (data) => {
          const ops = [];
          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id];
              const key = `${category}-${id}`;
              if (value) {
                ops.push({
                  updateOne: {
                    filter: { _id: key },
                    update: { $set: { data: JSON.stringify(value, BufferJSON.replacer) } },
                    upsert: true
                  }
                });
              } else {
                ops.push({
                  deleteOne: { filter: { _id: key } }
                });
              }
            }
          }
          if (ops.length > 0) {
            await collection.bulkWrite(ops, { ordered: false });
          }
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
  stickerMedia.stickerMessage.isAnimated = true;

  const audioMedia = await prepareWAMessageMedia(
    { audio: oggBuffer, mimetype: 'audio/ogg; codecs=opus', ptt: true },
    { upload: sock.waUploadToServer }
  );

  const botJid = (sock.user?.id || '').replace(/:\d+@/, '@');
  audioMedia.audioMessage.contextInfo = {
    stanzaId: crypto.randomBytes(8).toString('hex').toUpperCase(),
    participant: botJid,
    quotedMessage: {
      stickerMessage: stickerMedia.stickerMessage
    }
  };

  const msg = generateWAMessageFromContent(
    jid,
    { audioMessage: audioMedia.audioMessage },
    { userJid: sock.user.id }
  );

  await sock.relayMessage(jid, msg.message, { messageId: msg.key.id });
}

async function startWhatsAppBot(usePairingCode = false, forceClean = false) {
  if (isStarting) return;
  isStarting = true;
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  const myRunId = ++runId;

  try {
    if (!MONGODB_URI) {
      statusMessage = 'Falta la variable MONGODB_URI';
      console.error(statusMessage);
      return;
    }

    const baileys = await getBaileys();
    const makeWASocket = baileys.makeWASocket || baileys.default?.default || baileys.default;
    const { initAuthCreds, BufferJSON, proto, Browsers, DisconnectReason } = baileys;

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
    sock.ev.on('creds.update', () => {
      savePromise = savePromise.then(() => saveCreds()).catch(() => {});
    });

    let pairingRequested = false;

    sock.ev.on('connection.update', async (update) => {
      if (myRunId !== runId) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          lastQrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
          statusMessage = 'Escanea el código QR con tu WhatsApp';
          console.log('QR generado y listo en /vincular');
        } catch (err) {
          console.error('Error generando imagen QR:', err.message);
        }

        if (usePairingCode && !pairingRequested && BOT_PHONE) {
          pairingRequested = true;
          try {
            const code = await sock.requestPairingCode(BOT_PHONE);
            const formatted = code?.match(/.{1,4}/g)?.join('-') || code;
            lastPairingCode = formatted;
            console.log('CODIGO DE VINCULACION WHATSAPP:', formatted);
          } catch (err) {
            pairingRequested = false;
            console.error('Error pidiendo codigo:', err.message);
          }
        }
      }

      if (connection === 'open') {
        botConnected = true;
        lastQrDataUrl = null;
        lastPairingCode = null;
        statusMessage = 'Bot conectado';
        await savePromise;
        await saveCreds();
        console.log('BOT CONECTADO EXITOSAMENTE A WHATSAPP');
      } else if (connection === 'close') {
        botConnected = false;
        await savePromise;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reason = lastDisconnect?.error?.message || '';

        if (statusCode === DisconnectReason.loggedOut || statusCode === 401 || statusCode === 403) {
          await collection.deleteMany({});
          lastQrDataUrl = null;
          lastPairingCode = null;
          statusMessage = 'Sesión cerrada. Generando nuevo QR...';
          console.log(statusMessage);
          retryTimer = setTimeout(() => {
            if (myRunId === runId) startWhatsAppBot(false, true);
          }, 2000);
          return;
        }

        const isRestart = statusCode === 515 || statusCode === DisconnectReason.restartRequired;
        if (isRestart) {
          await saveCreds();
          statusMessage = 'Vinculación aceptada, conectando...';
          console.log(statusMessage);
          retryTimer = setTimeout(() => {
            if (myRunId === runId) startWhatsAppBot(false, false);
          }, 1000);
          return;
        }

        const hasSession = Boolean(state.creds.registered || state.creds.me);
        const waitMs = hasSession ? 2500 : usePairingCode ? 60000 : 4000;
        statusMessage = `Reconectando (${statusCode || reason || 'red'})...`;
        console.log(statusMessage);
        retryTimer = setTimeout(() => {
          if (myRunId === runId) startWhatsAppBot(false, !hasSession);
        }, waitMs);
      }
    });
  } catch (err) {
    statusMessage = 'Error: ' + err.message;
    console.error('Error iniciando bot:', err.message);
    retryTimer = setTimeout(() => {
      if (myRunId === runId) startWhatsAppBot(false, false);
    }, 3000);
  } finally {
    isStarting = false;
  }
}

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    botConnected,
    qrDataUrl: lastQrDataUrl,
    pairingCode: lastPairingCode,
    statusMessage
  });
});

app.post('/api/request-code', async (req, res) => {
  if (botConnected) {
    return res.json({ ok: true, alreadyConnected: true });
  }
  lastPairingCode = null;
  startWhatsAppBot(true, true).catch(() => {});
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
    .qr-wrap { background: #ffffff; padding: 14px; border-radius: 14px; display: inline-flex; justify-content: center; align-items: center; margin: 14px 0; width: 270px; height: 270px; color: #0f172a; font-weight: 700; }
    #qrImg { width: 242px; height: 242px; display: none; }
    .st { color: #cbd5e1; font-size: 0.9rem; margin-top: 8px; }
    .alt { margin-top: 18px; padding-top: 14px; border-top: 1px solid #334155; }
    .btn-sec { background: #334155; color: #f8fafc; border: none; padding: 10px 16px; border-radius: 10px; font-size: 0.85rem; font-weight: 600; cursor: pointer; }
    .code { font-size: 1.5rem; font-weight: 800; letter-spacing: 3px; color: #4ade80; margin-top: 10px; }
    .ok { background: #16a34a; color: #fff; padding: 16px; border-radius: 12px; font-weight: 700; }
    a.go { display: inline-block; margin-top: 16px; background: #22c55e; color: #052e16; padding: 12px 20px; border-radius: 10px; text-decoration: none; font-weight: 700; }
  </style>
</head>
<body>
  <div class="box">
    <h2>Vincular WhatsApp del Bot</h2>
    <div id="pairArea">
      <p style="color:#94a3b8;font-size:0.9rem;">Abre WhatsApp en tu teléfono de Filipinas → <b>Dispositivos vinculados</b> → <b>Vincular un dispositivo</b> y escanea este QR:</p>
      <div class="qr-wrap">
        <span id="qrLoading">Generando QR...</span>
        <img id="qrImg" alt="QR WhatsApp" />
      </div>
      <div class="st" id="statusBox">Cargando...</div>
      <div class="alt">
        <button class="btn-sec" onclick="pedirCodigo()">O pedir código de 8 letras</button>
        <div class="code" id="codeBox"></div>
      </div>
    </div>
    <div id="doneArea" style="display:none;">
      <div class="ok">BOT CONECTADO EXITOSAMENTE</div>
      <a href="/" class="go">Ir a enviar Stickers con Audio</a>
    </div>
  </div>
  <script>
    async function pedirCodigo() {
      document.getElementById('codeBox').textContent = 'Pidiendo...';
      await fetch('/api/request-code', { method: 'POST' });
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
        document.getElementById('statusBox').textContent = d.statusMessage || '';
        if (d.qrDataUrl) {
          document.getElementById('qrLoading').style.display = 'none';
          var img = document.getElementById('qrImg');
          img.src = d.qrDataUrl;
          img.style.display = 'block';
        }
        if (d.pairingCode) {
          document.getElementById('codeBox').textContent = d.pairingCode;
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
        return res.status(503).json({ error: 'El bot aún se está reconectando. Espera 5 segundos y vuelve a intentar.' });
      }

      if (videoFile) {
        await runFFmpeg([
          '-y', '-i', videoFile.path,
          '-t', '5',
          '-vf', 'fps=15,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
          '-loop', '0', '-an', '-vsync', '0',
          '-compression_level', '4', '-q:v', '60',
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
  startWhatsAppBot(false, false).catch((err) => console.error('Error iniciando bot:', err));
});
