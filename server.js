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
const RAW_CHANNEL = (process.env.CHANNEL_JID || process.env.CHANNEL_URL || '').trim();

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
let resolvedChannelJid = null;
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

async function resolveChannelJid() {
  if (resolvedChannelJid) return resolvedChannelJid;
  if (!RAW_CHANNEL) {
    throw new Error('Falta configurar la variable CHANNEL_URL en Render.');
  }
  if (RAW_CHANNEL.endsWith('@newsletter')) {
    resolvedChannelJid = RAW_CHANNEL;
    return resolvedChannelJid;
  }

  const match = RAW_CHANNEL.match(/whatsapp\.com\/channel\/([A-Za-z0-9_-]+)/);
  const inviteCode = match ? match[1] : RAW_CHANNEL;

  if (typeof sock?.newsletterMetadata === 'function') {
    const meta = await sock.newsletterMetadata('invite', inviteCode);
    if (meta?.id) {
      resolvedChannelJid = meta.id;
      console.log('Canal vinculado correctamente:', resolvedChannelJid);
      return resolvedChannelJid;
    }
  }

  throw new Error('No se pudo leer el enlace del canal. Verifica CHANNEL_URL en Render.');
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

async function publishToChannel(channelJid, webpBuffer, oggBuffer) {
  await sock.sendMessage(channelJid, {
    sticker: webpBuffer
  });

  await new Promise((r) => setTimeout(r, 800));

  await sock.sendMessage(channelJid, {
    audio: oggBuffer,
    mimetype: 'audio/ogg; codecs=opus',
    ptt: true
  });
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
        resolveChannelJid().catch((e) => console.error('Aviso canal:', e.message));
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
    channelConfigured: Boolean(RAW_CHANNEL),
    channelUrl: RAW_CHANNEL.startsWith('http') ? RAW_CHANNEL : '',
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
      <a href="/" class="go">Ir a publicar Stickers en el Canal</a>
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

    const id = crypto.randomBytes(3).toString('hex').toUpperCase();
    const outWebp = path.join(TMP_DIR, `${id}.webp`);
    const outOgg = path.join(TMP_DIR, `${id}.ogg`);
    const tempFiles = [videoFile?.path, imageFile?.path, audioFile?.path, outWebp, outOgg];

    try {
      if (!botConnected || !sock) {
        cleanupFiles(tempFiles);
        return res.status(503).json({ error: 'El bot aún se está conectando. Espera unos segundos y vuelve a intentar.' });
      }

      const channelJid = await resolveChannelJid();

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

      await new Promise((resolve, reject) => {
        sendQueue = sendQueue.then(async () => {
          try {
            await publishToChannel(channelJid, webpBuffer, oggBuffer);
            resolve();
          } catch (err) {
            reject(err);
          }
        });
      });

      res.json({
        ok: true,
        channelUrl: RAW_CHANNEL.startsWith('http') ? RAW_CHANNEL : ''
      });
    } catch (err) {
      cleanupFiles(tempFiles);
      console.error('Error publicando en canal:', err.message);
      res.status(500).json({ error: err.message || 'No se pudo publicar en el canal. Verifica que el bot sea el creador del canal.' });
    }
  }
);

app.listen(PORT, () => {
  console.log(`Servidor activo en puerto ${PORT}`);
  startWhatsAppBot(false, false).catch((err) => console.error('Error iniciando bot:', err));
});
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
          const docs = await collection.find({
            _id: { $in: dbIds }
          }).toArray();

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

          if (ops.length > 0) {
            await collection.bulkWrite(ops, { ordered: false });
          }
        }
      }
    },

    saveCreds: () => writeData(creds, 'creds')
  };
}

async function publishToChannel(channelJid, webpBuffer, oggBuffer) {
  if (!sock || !botConnected) {
    throw new Error('WhatsApp no está conectado.');
  }

  // IMPORTANTE:
  // Baileys envía aquí dos mensajes independientes.
  // Esto todavía NO es un sticker nativo con audio integrado.

  await sock.sendMessage(channelJid, {
    sticker: webpBuffer
  });

  await new Promise((resolve) => setTimeout(resolve, 800));

  await sock.sendMessage(channelJid, {
    audio: oggBuffer,
    mimetype: 'audio/ogg; codecs=opus',
    ptt: false
  });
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
      savePromise = savePromise
        .then(() => saveCreds())
        .catch(() => {});
    });

    let pairingRequested = false;

    sock.ev.on('connection.update', async (update) => {
      if (myRunId !== runId) return;

      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          lastQrDataUrl = await QRCode.toDataURL(qr, {
            width: 280,
            margin: 2
          });

          statusMessage = 'Escanea el código QR con tu WhatsApp';

          console.log('QR generado y listo en /vincular');
        } catch (err) {
          console.error('Error generando imagen QR:', err.message);
        }

        if (usePairingCode && !pairingRequested && BOT_PHONE) {
          pairingRequested = true;

          try {
            const code = await sock.requestPairingCode(BOT_PHONE);

            const formatted =
              code?.match(/.{1,4}/g)?.join('-') || code;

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

        resolveChannelJid().catch((e) => {
          console.error('Aviso canal:', e.message);
        });

      } else if (connection === 'close') {
        botConnected = false;

        await savePromise;

        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reason = lastDisconnect?.error?.message || '';

        if (
          statusCode === DisconnectReason.loggedOut ||
          statusCode === 401 ||
          statusCode === 403
        ) {
          await collection.deleteMany({});

          lastQrDataUrl = null;
          lastPairingCode = null;

          statusMessage = 'Sesión cerrada. Generando nuevo QR...';

          console.log(statusMessage);

          retryTimer = setTimeout(() => {
            if (myRunId === runId) {
              startWhatsAppBot(false, true);
            }
          }, 2000);

          return;
        }

        const isRestart =
          statusCode === 515 ||
          statusCode === DisconnectReason.restartRequired;

        if (isRestart) {
          await saveCreds();

          statusMessage = 'Vinculación aceptada, conectando...';

          console.log(statusMessage);

          retryTimer = setTimeout(() => {
            if (myRunId === runId) {
              startWhatsAppBot(false, false);
            }
          }, 1000);

          return;
        }

        const hasSession = Boolean(
          state.creds.registered || state.creds.me
        );

        const waitMs = hasSession
          ? 2500
          : usePairingCode ? 60000 : 4000;

        statusMessage = `Reconectando (${statusCode || reason || 'red'})...`;

        console.log(statusMessage);

        retryTimer = setTimeout(() => {
          if (myRunId === runId) {
            startWhatsAppBot(false, !hasSession);
          }
        }, waitMs);
      }
    });

  } catch (err) {
    statusMessage = 'Error: ' + err.message;

    console.error('Error iniciando bot:', err.message);

    retryTimer = setTimeout(() => {
      if (myRunId === runId) {
        startWhatsAppBot(false, false);
      }
    }, 3000);

  } finally {
    isStarting = false;
  }
}
app.get('/health', (req, res) => {
  res.json({
    ok: true,
    botConnected,
    channelConfigured: Boolean(RAW_CHANNEL),
    channelUrl: RAW_CHANNEL.startsWith('http') ? RAW_CHANNEL : '',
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
      <a href="/" class="go">Ir a publicar Stickers en el Canal</a>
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
    const rawUrl = typeof req.body?.url === 'string'
      ? req.body.url.trim()
      : '';

    const id = crypto.randomBytes(6).toString('hex').toUpperCase();
    const outWebp = path.join(TMP_DIR, `${id}.webp`);
    const outOgg = path.join(TMP_DIR, `${id}.ogg`);
    const downloadPrefix = path.join(TMP_DIR, `${id}-download`);

    const tempFiles = [
      videoFile?.path,
      imageFile?.path,
      audioFile?.path,
      outWebp,
      outOgg
    ];

    let downloadedVideo = null;

    try {
      const hasVideoUpload = Boolean(videoFile);
      const hasUrl = Boolean(rawUrl);

      if (hasVideoUpload && hasUrl) {
        return res.status(400).json({
          error: 'Envía un video o una URL, no ambos a la vez.'
        });
      }

      if (!hasVideoUpload && !hasUrl && !(imageFile && audioFile)) {
        return res.status(400).json({
          error: 'Sube un video, pega una URL o selecciona una imagen junto con un audio.'
        });
      }

      if (imageFile && (hasVideoUpload || hasUrl)) {
        return res.status(400).json({
          error: 'No combines una imagen con un video o una URL.'
        });
      }

      if (!botConnected || !sock) {
        return res.status(503).json({
          error: 'El bot aún se está conectando. Espera unos segundos y vuelve a intentar.'
        });
      }

      const channelJid = await resolveChannelJid();
      let sourceVideoPath = videoFile?.path || null;

      if (hasUrl) {
        downloadedVideo = await downloadVideoFromUrl(
          rawUrl,
          downloadPrefix
        );

        sourceVideoPath = downloadedVideo;
        tempFiles.push(downloadedVideo);
      }

      if (sourceVideoPath) {
        await runFFmpeg([
          '-y', '-i', sourceVideoPath,
          '-t', '5', '-an',
          '-vf', 'fps=15,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
          '-loop', '0', '-vsync', '0',
          '-c:v', 'libwebp',
          '-lossless', '0',
          '-q:v', '60',
          '-compression_level', '4',
          outWebp
        ]);

        await runFFmpeg([
          '-y', '-i', sourceVideoPath,
          '-t', '5', '-vn', '-map', '0:a:0',
          '-c:a', 'libopus',
          '-b:a', '64k',
          '-ar', '48000',
          '-ac', '1',
          outOgg
        ]);

      } else if (imageFile && audioFile) {
        await runFFmpeg([
          '-y', '-loop', '1', '-i', imageFile.path,
          '-t', '5',
          '-vf', 'fps=10,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
          '-loop', '0', '-an', '-vsync', '0',
          '-c:v', 'libwebp',
          '-lossless', '0',
          '-q:v', '75',
          '-compression_level', '4',
          outWebp
        ]);

        await runFFmpeg([
          '-y', '-i', audioFile.path,
          '-t', '5', '-vn',
          '-c:a', 'libopus',
          '-b:a', '64k',
          '-ar', '48000',
          '-ac', '1',
          outOgg
        ]);
      }

      if (!fs.existsSync(outWebp) || !fs.existsSync(outOgg)) {
        throw new Error(
          'No se pudieron generar los archivos WebP y OGG. Verifica que el video tenga una pista de audio.'
        );
      }

      const webpBuffer = fs.readFileSync(outWebp);
      const oggBuffer = fs.readFileSync(outOgg);

      if (!webpBuffer.length || !oggBuffer.length) {
        throw new Error('La conversión produjo un archivo vacío.');
      }

      cleanupFiles(tempFiles);

      const publishTask = sendQueue
        .catch(() => {})
        .then(() => publishToChannel(
          channelJid,
          webpBuffer,
          oggBuffer
        ));

      sendQueue = publishTask.catch(() => {});

      await publishTask;

      return res.json({
        ok: true,
        channelUrl: RAW_CHANNEL.startsWith('http') ? RAW_CHANNEL : '',
        source: hasUrl ? 'url' : 'upload',
        publication: 'sticker_and_audio_separate_messages',
        message: 'Se publicaron el sticker y el audio como dos mensajes separados. No es un sticker con audio integrado.'
      });

    } catch (err) {
      cleanupFiles([...tempFiles, downloadedVideo]);

      try {
        for (const name of fs.readdirSync(TMP_DIR)) {
          if (name.startsWith(`${id}-download`)) {
            cleanupFiles([path.join(TMP_DIR, name)]);
          }
        }
      } catch (_) {}

      console.error('Error publicando en canal:', err.message);

      const status = /URL|enlace|dominio|permitido|video público|compatible/i.test(err.message)
        ? 400
        : 500;

      return res.status(status).json({
        error: err.message ||
          'No se pudo publicar en el canal. Verifica la conexión y la configuración del canal.'
      });
    }
  }
);

app.use((err, req, res, next) => {
  if (!err) return next();

  console.error('Error procesando solicitud:', err.message);

  if (res.headersSent) return next(err);

  return res.status(400).json({
    error: err.message || 'No se pudo procesar el archivo.'
  });
});

app.listen(PORT, () => {
  console.log(`Servidor activo en puerto ${PORT}`);
  console.log('La función de URL requiere yt-dlp instalado en el entorno.');

  startWhatsAppBot(false, false).catch((err) => {
    console.error('Error iniciando bot:', err);
  });
});
