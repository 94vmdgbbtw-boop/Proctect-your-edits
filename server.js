// PROTECT YOUR EDITS - backend. Requires Node 18+ and ffmpeg/ffprobe on PATH.
const express = require('express'), multer = require('multer'), crypto = require('crypto');
const fs = require('fs'), path = require('path'), { spawn } = require('child_process');

const PORT = process.env.PORT || 3000;
const SECRET = process.env.SECRET || crypto.randomBytes(32).toString('hex'); // set SECRET so links survive restarts
const ROOT = path.join(__dirname, 'storage'), TMP = path.join(ROOT, 'tmp'); // NOT served statically
fs.mkdirSync(TMP, { recursive: true });
const jobs = new Map();
const tryReq = n => { try { return require(n); } catch { return null; } };
const FFMPEG = tryReq('ffmpeg-static') || 'ffmpeg';           // bundled by npm install, falls back to system ffmpeg
const FFPROBE = (tryReq('ffprobe-static') || {}).path || 'ffprobe';
let useMark = true;
const FONT = ['/System/Library/Fonts/Supplemental/Arial.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 'C:/Windows/Fonts/arial.ttf'].find(fs.existsSync);

const upload = multer({ dest: TMP, limits: { fileSize: 500 * 1024 * 1024 },
  fileFilter: (r, f, cb) => cb(null, /\.(mp4|mov)$/i.test(f.originalname)) });

// ---- signed, expiring tokens (embedded in the stream/key URL path) ----
const sign = (id, exp) => crypto.createHmac('sha256', SECRET).update(id + '.' + exp).digest('hex').slice(0, 32);
const valid = (id, exp, sig) => {
  const j = jobs.get(id), s = sign(id, exp);
  return j && j.status === 'done' && +exp > Date.now() && sig.length === s.length &&
    crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(s));
};
const sameSite = req => { const o = req.get('origin') || req.get('referer'); try { return !o || new URL(o).host === req.get('host'); } catch { return false; } };

// ---- ffmpeg helpers ----
const run = (cmd, args) => new Promise((res, rej) => {
  const p = spawn(cmd, args); let out = '', err = '';
  p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
  p.on('error', () => rej(new Error('ffmpeg/ffprobe not found. Install FFmpeg.')));
  p.on('close', c => c ? rej(new Error(err.slice(-300) || 'ffmpeg failed')) : res(out));
});
const ff = a => run(FFMPEG, ['-y', '-v', 'error', ...a]);
const vf = (h, id) => `scale=-2:min(${h}\\,ih)` + (FONT && useMark ?
  `,drawtext=fontfile='${FONT.replace(/:/g, '\\:')}':text='PROTECTED ${id.slice(0, 8)}':fontsize=h/32:fontcolor=white@0.35:x=w-tw-24:y=h-th-24` : '');

const enc = async mk => { try { await ff(mk()); } catch (e) { if (!useMark) throw e; useMark = false; await ff(mk()); } }; // retry without tag if drawtext unavailable

async function process_(id, d) {
  const j = jobs.get(id), src = path.join(d, 'src');
  try {
    const probe = await run(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', src]);
    if (!probe.includes('video')) throw new Error('File is not a valid video.');
    j.stage = 'Creating standard quality'; j.progress = 5;
    await enc(() => ['-i', src, '-vf', vf(720, id), '-c:v', 'libx264', '-crf', '24', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k', '-map_metadata', '-1', '-movflags', '+faststart', path.join(d, 'standard.mp4')]);
    j.stage = 'Creating HD'; j.progress = 40;
    await enc(() => ['-i', src, '-vf', vf(1080, id), '-c:v', 'libx264', '-crf', '17', '-preset', 'medium', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '192k', '-map_metadata', '-1', '-movflags', '+faststart', path.join(d, 'hd.mp4')]);
    j.stage = 'Encrypting stream'; j.progress = 75;
    fs.writeFileSync(path.join(d, 'enc.key'), crypto.randomBytes(16));
    fs.writeFileSync(path.join(d, 'keyinfo'), `KEYURI\n${path.join(d, 'enc.key')}\n`);
    await ff(['-i', path.join(d, 'standard.mp4'), '-c', 'copy', '-hls_time', '4', '-hls_playlist_type', 'vod',
      '-hls_key_info_file', path.join(d, 'keyinfo'), '-hls_segment_filename', path.join(d, 'seg%03d.ts'), path.join(d, 'index.m3u8')]);
    fs.rmSync(src, { force: true }); // the unprotected original is never kept
    j.progress = 100; j.status = 'done';
  } catch (e) { j.status = 'error'; j.error = e.message; fs.rmSync(d, { recursive: true, force: true }); }
}

const app = express();
app.disable('x-powered-by');
app.use((q, r, n) => { r.set('X-Content-Type-Options', 'nosniff'); n(); });
app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/upload', upload.single('video'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Upload an MP4 or MOV file (max 500 MB).' });
  const id = crypto.randomBytes(12).toString('hex'), d = path.join(ROOT, id);
  fs.mkdirSync(d); fs.renameSync(req.file.path, path.join(d, 'src'));
  jobs.set(id, { status: 'processing', progress: 0, stage: 'Starting', created: Date.now() });
  process_(id, d); res.json({ id });
});
app.use((err, q, res, n) => res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'File too large (500 MB max).' : 'Upload failed.' }));

app.get('/api/status/:id', (req, res) => {
  const j = jobs.get(req.params.id); if (!j) return res.status(404).json({ error: 'Not found' });
  res.json({ status: j.status, progress: j.progress, stage: j.stage, error: j.error });
});
app.get('/api/session/:id', (req, res) => {
  const id = req.params.id, j = jobs.get(id); if (!j || j.status !== 'done') return res.status(404).end();
  const exp = Date.now() + 2 * 3600e3;
  res.set('Cache-Control', 'no-store').json({ url: `/s/${id}/${exp}/${sign(id, exp)}/index.m3u8` });
});
app.get('/s/:id/:exp/:sig/index.m3u8', (req, res) => {
  const { id, exp, sig } = req.params;
  if (!valid(id, exp, sig) || !sameSite(req)) return res.status(403).end();
  const pl = fs.readFileSync(path.join(ROOT, id, 'index.m3u8'), 'utf8').replace('KEYURI', `/k/${id}/${exp}/${sig}`);
  res.set({ 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' }).send(pl);
});
app.get('/s/:id/:exp/:sig/:seg', (req, res) => {
  const { id, exp, sig, seg } = req.params;
  if (!/^seg\d+\.ts$/.test(seg) || !valid(id, exp, sig) || !sameSite(req)) return res.status(403).end();
  res.set({ 'Content-Type': 'video/mp2t', 'Cache-Control': 'no-store' }).sendFile(path.join(ROOT, id, seg));
});
app.get('/k/:id/:exp/:sig', (req, res) => {
  const { id, exp, sig } = req.params;
  if (!valid(id, exp, sig) || !sameSite(req)) return res.status(403).end();
  res.set({ 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' }).send(fs.readFileSync(path.join(ROOT, id, 'enc.key')));
});
app.get('/api/download/:id/:q', (req, res) => {
  const { id, q } = req.params, j = jobs.get(id);
  if (!j || j.status !== 'done' || !['standard', 'hd'].includes(q)) return res.status(404).end();
  res.download(path.join(ROOT, id, q + '.mp4'), `protected-${q}.mp4`);
});

// delete everything after 24h
setInterval(() => jobs.forEach((j, id) => { if (Date.now() - j.created > 24 * 3600e3) { jobs.delete(id); fs.rmSync(path.join(ROOT, id), { recursive: true, force: true }); } }), 600e3);
app.listen(PORT, () => console.log(`PROTECT YOUR EDITS running at http://localhost:${PORT}`));
