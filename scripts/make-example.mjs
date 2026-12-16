// See docs/sample.md for the pinned, public-domain Piper voice and build steps.
// Playwright only runs a blank, isolated canvas. No screen, microphone or site is captured.
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream } from 'node:fs'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const movie = 'public/example.mp4'
// Timestamp, words, and Piper phoneme length. Pace the click with “plus”.
const narration = [
  [180, 'One record costs thirty-two dollars.', 0.96],
  [2550, 'Watch what happens when I click plus.', 1.07],
  [5070, 'The quantity goes up to two, but the total stays at thirty-two dollars.', 0.98],
  [9700, 'It should update to sixty-four.', 0.74],
]

async function checkVoice(model) {
  if (!model) throw new Error('Set PIPER_MODEL to the LJSpeech high .onnx file. See docs/sample.md.')
  for (const [file, expected] of [
    [model, '5d4f08ba6a2a48c44592eed3ce56bf85e9de3dd4e20df90541ae68a8310c029a'],
    [model + '.json', 'c277566ff3eb715a97fb99b56d9b7de53d9b3b0dab6420f87a32cc214253811f'],
  ]) {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(file)) hash.update(chunk)
    if (hash.digest('hex') !== expected) throw new Error('Unexpected voice file. Check the sources in docs/sample.md.')
  }
}

async function drawShop(font) {
  const face = await new FontFace('Shop', 'url(data:font/woff2;base64,' + font + ')', { weight: '100 900' }).load()
  document.fonts.add(face)
  const canvas = scale => Object.assign(document.createElement('canvas'), { width: 1280 * scale, height: 720 * scale })
  const base = canvas(2), scene = canvas(2), out = canvas(1)
  let ctx = base.getContext('2d', { willReadFrequently: true })
  ctx.scale(2, 2)
  const paper = '#f8f6ef', ink = '#211f1a', gray = '#635f56', rule = '#c9c6bb', orange = '#fb5426'
  function text(label, x, y, size, weight = 500, color = ink, tracking = -0.45, align = 'left') {
    ctx.fillStyle = color
    ctx.textAlign = align
    ctx.font = weight + ' ' + size + 'px Shop'
    ctx.letterSpacing = tracking + 'px'
    ctx.fillText(label, x, y)
  }
  function rect(x, y, w, h, color, radius = 0) {
    ctx.beginPath(); ctx.roundRect(x, y, w, h, radius)
    ctx.fillStyle = color; ctx.fill()
  }
  function disk(x, y, r, color) {
    ctx.beginPath(); ctx.arc(x, y, r, 0, 2 * Math.PI)
    ctx.fillStyle = color; ctx.fill()
  }
  function stroke(d, width = 2, color = ink) {
    ctx.lineWidth = width; ctx.strokeStyle = color
    ctx.lineCap = 'round'; ctx.lineJoin = 'round'
    ctx.stroke(new Path2D(d))
  }
  function shadow(color, blur, dx, dy) {
    Object.assign(ctx, { shadowColor: color, shadowBlur: 2 * blur, shadowOffsetX: 2 * dx, shadowOffsetY: 2 * dy })
  }
  // Header and original needle-in-groove logomark.
  rect(0, 0, 1280, 720, paper)
  disk(103, 53, 22, ink)
  disk(103, 53, 8.5, paper)
  disk(103, 53, 3.2, ink)
  stroke('M108 49 L125 33', 4, paper)
  text('Needle', 136, 66, 38, 710, ink, -2)
  text('Records', 478, 60, 19, 540)
  text('Artists', 599, 60, 19, 540)
  text('Journal', 701, 60, 19, 540)
  stroke('M1033 61 L1040 68 M1035 53 A10 10 0 1 1 1015 53 A10 10 0 1 1 1035 53', 2.2)
  stroke('M1090 48 H1110 L1112 66 H1088 Z M1095 50 V45 A5 5 0 1 1 1105 45 V50', 2.1)
  rect(0, 105, 1280, 1, rule)

  // Record reflections, concentric grooves, runout and paper label.
  ctx.save()
  ctx.translate(482, 401)
  shadow('#3c21172e', 23, 7, 19)
  disk(0, 0, 194, '#0e0e0e')
  ctx.restore()
  ctx.save()
  ctx.translate(482, 401)
  const gloss = ctx.createConicGradient(-0.75, 0, 0)
  ;['#141414', '#080808', '#171716', '#282725', '#4b4a47', '#232220', '#111110', '#060606',
    '#101010', '#262624', '#0e0e0e', '#121212', '#353534', '#484745', '#242321', '#141414']
    .forEach((color, i) => gloss.addColorStop(i / 15, color))
  disk(0, 0, 192.5, gloss)
  for (let radius = 77; radius < 190; radius += 0.94) {
    ctx.beginPath(); ctx.arc(0, 0, radius, 0, 2 * Math.PI)
    ctx.strokeStyle = radius % 24 < 1.4 ? '#060605b0' : '#ffffff24'
    ctx.lineWidth = 0.43; ctx.stroke()
  }
  for (const radius of [72, 75, 98, 120, 145, 159, 183, 190]) {
    ctx.beginPath(); ctx.arc(0, 0, radius, 0, 2 * Math.PI)
    ctx.strokeStyle = '#070705a0'; ctx.lineWidth = 1.3; ctx.stroke()
  }
  disk(0, 0, 59, '#151411')
  disk(0, 0, 57, '#e95221')
  disk(0, 0, 24, '#f77235')
  disk(0, 0, 6, '#1b1914')
  disk(0, 0, 4, paper)
  text('A', 28, 5, 14, 640, '#482319')
  ctx.restore()

  // Screen-printed sunset cover. Layer differently phased ribbons over the sun.
  ctx.save()
  ctx.translate(81, 204)
  shadow('#33110440', 20, 4, 15)
  rect(0, 0, 394, 394, '#c33b16', 1)
  shadow('#14090266', 4, 3, 3)
  rect(0, 0, 394, 394, orange, 1)
  ctx.restore()
  ctx.save()
  ctx.translate(81, 204)
  ctx.beginPath(); ctx.rect(0, 0, 394, 394); ctx.clip()
  const print = ctx.createLinearGradient(0, 0, 50, 394)
  print.addColorStop(0, '#fc662d'); print.addColorStop(0.68, '#ff4315'); print.addColorStop(1, '#bd2310')
  rect(0, 0, 394, 394, print)
  disk(206, 234, 132, '#ffdfa2')
  for (let i = 0; i < 12; i++) {
    ctx.beginPath()
    const y = 222 + i * 15
    ctx.moveTo(-10, y)
    ctx.bezierCurveTo(178, y - 119 + 7 * i, 185, y + 143 - 14 * i, 404, y - 59)
    ctx.lineTo(404, 425); ctx.lineTo(-10, 425); ctx.closePath()
    ctx.fillStyle = ['#fe3a0b', '#6b120b', '#fb4d10', '#4c100b', '#fc5016', '#37100d',
      '#f65018', '#250e0b', '#e43e13', '#22100e', '#d33718', '#220f0c'][i]
    ctx.fill()
  }
  text('Solar Drift', 22, 64, 56, 675, '#24110d', -3.5)
  text('Elio Vale', 26, 94, 24, 570, '#34120c', -1.1)
  for (let i = 0; i < 3; i++) {
    ctx.beginPath(); ctx.ellipse(330 + i * 11, 45, 10, 19, 0.45, 0, Math.PI * 2)
    ctx.strokeStyle = '#30150c'; ctx.lineWidth = 2.3; ctx.stroke()
  }
  rect(1, 0, 1, 394, '#ffedca55')
  rect(3, 0, 1, 394, '#972e1766')
  rect(393, 0, 1, 394, '#3b110c80')
  ctx.restore()
  // Fixed grain keeps the paper tactile without adding compression noise over time.
  const cover = ctx.getImageData(162, 408, 788, 788)
  let seed = 17
  for (let i = 0; i < cover.data.length; i += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    const n = (seed / 2 ** 32 - 0.5) * 37
    for (let j = 0; j < 3; j++) cover.data[i + j] += n
  }
  ctx.putImageData(cover, 162, 408)

  text('Your cart', 750, 215, 60, 625, ink, -3.3)
  rect(752, 245, 448, 1.2, rule)
  text('Solar Drift', 751, 301, 35, 615, ink, -1.8)
  text('$32.00', 1199, 300, 27, 530, ink, -0.8, 'right')
  text('Elio Vale', 752, 335, 23, 465)
  text('12″ LP  ·  Black vinyl', 752, 367, 18, 440, gray)
  text('Remove', 1198, 426, 17, 480, gray, -0.4, 'right')
  rect(1136, 431, 62, 1, gray)
  rect(752, 475, 448, 1.2, rule)
  text('Total', 751, 532, 31, 590, ink, -1.2)
  rect(752, 564, 448, 66, ink, 8)
  text('Checkout', 975, 605, 23, 555, paper, -0.7, 'center')
  stroke('M1143 597 H1171 M1161 587 L1171 597 L1161 607', 2.3, paper)
  text('Shipping and taxes calculated at checkout', 976, 661, 15.5, 420, gray, -0.2, 'center')

  // Timestamped pointer path. The product count changes, the amount deliberately doesn't.
  const path = [
    [0, 952, 388], [350, 952, 388], [1320, 1105, 313], [2000, 1124, 315],
    [2750, 1124, 315], [3620, 908, 410], [4070, 886, 425], [5000, 886, 425],
    [5710, 844, 435], [6100, 838, 435], [7000, 1052, 526], [7300, 1066, 518],
    [7520, 1066, 518], [8050, 1210, 518], [8520, 1210, 518],
    [9460, 1075, 548], [10500, 1075, 548], [11200, 1023, 545], [12000, 1023, 545],
  ]
  const ramp = (t, from, to) => Math.min(1, Math.max(0, (t - from) / (to - from)))
  const arrow = new Path2D('M0 0 L0 28 L7.5 21.5 L13 33 L18 30.5 L12.5 19 H23 Z')
  const output = out.getContext('2d')
  output.imageSmoothingQuality = 'high'
  ctx = scene.getContext('2d')
  ctx.scale(2, 2)
  window.frame = (ms, poster = false) => {
    const next = path.findIndex(([t]) => t > ms)
    const [a, ax, ay] = path[next - 1], [b, bx, by] = path[next]
    const t = ramp(ms, a, b)
    const u = t * t * (3 - 2 * t)
    const x = ax + (bx - ax) * u, y = ay + (by - ay) * u
    ctx.drawImage(base, 0, 0, 1280, 720)
    const changed = ms >= 4450
    text('Cart (' + (changed ? 2 : 1) + ')', 1124, 60, 20, 560)
    const hover = x > 855 && x < 912 && y >= 394 && y < 445
    const pressed = ms >= 4340 && ms < 4450
    rect(752, 394, 159, 52, '#aaa89f', 8)
    rect(753.3, 395.3, 156.4, 49.4, paper, 6.8)
    if (hover) rect(862, 398, 45, 44, pressed ? '#d3ccbc' : '#e7e3d8', 5)
    stroke('M771 420 H788 M876 420 H893 M884.5 411.5 V428.5')
    const shift = ramp(ms, 4450, 4570)
    ctx.save()
    ctx.beginPath(); ctx.rect(804, 400, 55, 40); ctx.clip()
    text('1', 831, 429 - 42 * shift, 26, 580, ink, 0, 'center')
    text('2', 831, 471 - 42 * shift, 26, 580, ink, 0, 'center')
    ctx.restore()
    if (ms > 7520 && ms < 10550) rect(1066, 496, 137 * ramp(ms, 7520, 8050), 46, '#ffcea4', 2)
    text('$32.00', 1199, 533, 40, 620, ink, -1.8, 'right')
    if (ms >= 4380 && ms < 4820 && !poster) {
      const k = ramp(ms, 4380, 4820)
      ctx.beginPath(); ctx.arc(886, 425, 5 + k * 36, 0, 2 * Math.PI)
      ctx.strokeStyle = 'rgba(243,72,19,' + (1 - k) + ')'; ctx.lineWidth = 3; ctx.stroke()
    }
    ctx.save()
    ctx.translate(x, y)
    if (ms >= 7270 && ms <= 8530) {
      stroke('M-4 -12 H4 M0 -12 V12 M-4 12 H4', 4, paper)
      stroke('M-4 -12 H4 M0 -12 V12 M-4 12 H4', 1.8)
    } else {
      const scale = pressed ? 0.85 : 1
      ctx.scale(scale, scale)
      shadow('#0006', 2.3, 0.6, 1.5)
      ctx.strokeStyle = 'white'; ctx.lineJoin = 'round'; ctx.lineWidth = 3.5; ctx.stroke(arrow)
      ctx.fillStyle = '#100f0e'; ctx.fill(arrow)
    }
    ctx.restore()
    output.drawImage(scene, 0, 0, 1280, 720)
    return out.toDataURL(poster ? 'image/jpeg' : 'image/png', 0.94).split(',')[1]
  }
}

async function encode(page, dir) {
  const model = process.env.PIPER_MODEL
  await checkVoice(model)
  const inputs = []
  const delays = []
  for (const [index, [ms, phrase, scale]] of narration.entries()) {
    const file = join(dir, index + '.wav')
    await run('piper', ['-m', model, '--length-scale', String(scale),
      '--noise-scale', '0.42', '--noise-w-scale', '0', '-f', file, '--', phrase])
    const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file])
    const length = Number(stdout)
    const slot = (narration[index + 1]?.[0] ?? 12000) - ms
    if (!(length > 1 && length * 1000 < slot)) throw new Error('Unexpected narration length at ' + ms + ' ms')
    inputs.push('-i', file)
    delays.push('[' + (index + 1) + ':a]afade=in:d=0.004,afade=out:st=' + (length - 0.015) + ':d=0.015,' +
      'adelay=' + ms + ':all=1[a' + index + ']')
  }
  const voice = delays.join(';') + ';[a0][a1][a2][a3]amix=inputs=4:normalize=0,' +
    'highpass=f=70,apad=whole_dur=12,loudnorm=I=-17:TP=-1.8:LRA=7[voice]'
  const file = join(dir, 'example.mp4')
  const video = [
    '-c:v', 'libx264', '-threads:v', '3', '-vf', 'scale=out_color_matrix=bt709', '-pix_fmt', 'yuv420p',
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-crf', '15', '-g', '120',
  ]
  const ff = spawn('ffmpeg', [
    '-v', 'error', '-nostdin',
    ...(page ? ['-f', 'image2pipe', '-framerate', '30', '-c:v', 'png', '-i', 'pipe:0'] : ['-i', movie]),
    ...inputs, '-filter_complex', voice, '-map', '0:v', '-map', '[voice]', '-t', '12',
    ...(page ? video : ['-c:v', 'copy']),
    '-c:a', 'aac', '-ar', '44100', '-b:a', '96k', '-movflags', '+faststart', file,
  ], { stdio: ['pipe', 'ignore', 'inherit'] })
  const done = once(ff, 'close')
  try {
    for (let i = 0; page && i < 360; i++) {
      const data = await page.evaluate(ms => window.frame(ms), i * 1000 / 30)
      if (!ff.stdin.write(Buffer.from(data, 'base64'))) await once(ff.stdin, 'drain')
    }
    ff.stdin.end()
    const [code] = await done
    if (code) throw new Error('FFmpeg exited with code ' + code)
    await copyFile(file, movie)
  } finally {
    if (ff.exitCode === null) ff.kill()
  }
}

const audioOnly = process.argv.includes('--audio-only')
let browser, page
try {
  if (!audioOnly) {
    const { chromium } = await import('@playwright/test')
    const font = await readFile('node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2', 'base64')
    browser = await chromium.launch({ channel: 'chrome', headless: true })
    page = await browser.newPage({ offline: true })
    await page.evaluate(drawShop, font)
    const poster = await page.evaluate(() => window.frame(4600, true))
    await writeFile('public/example.jpg', Buffer.from(poster, 'base64'))
  }
  if (!process.argv.includes('--still')) {
    const dir = await mkdtemp(join(tmpdir(), 'repro-example-'))
    try { await encode(page, dir) } finally { await rm(dir, { force: true, recursive: true }) }
  }
} finally {
  await browser?.close()
}
