import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

export type MediaAsset = {
  assetId: string
  label: string
  path: string
  sha256: string
  bytes: number
}

export type TimelineClip = {
  assetId: string
  startFrame: number
  endFrame: number
  role: 'lead' | 'follow'
}

export type EditProject = {
  format: 'switchboard.media-edit.v1'
  artifact: string
  revision: string
  parentRevision: string | null
  fps: number
  width: number
  height: number
  totalFrames: number
  transition: { kind: 'xfade'; name: 'fade'; offsetSeconds: number; durationSeconds: number }
  inputs: MediaAsset[]
  clips: TimelineClip[]
}

export type FrameInputRef = {
  assetId: string
  label: string
  sha256: string
  role: TimelineClip['role']
}

export type RenderReceipt = {
  format: 'switchboard.media-receipt.v1'
  artifact: string
  revision: string
  parentRevision: string | null
  projectPath: string
  projectSha256: string
  inputs: MediaAsset[]
  outputPath: string
  outputSha256: string
  outputBytes: number
  audioStreams: number
  fps: number
  width: number
  height: number
  frameCount: number
  frameMap: Record<number, FrameInputRef[]>
  decodedFrameSha256: string[]
}

export type ResolvedFrame = {
  status: 'verified' | 'unknown' | 'missing_output' | 'output_digest_mismatch' | 'decoded_frame_mismatch'
  revision?: string
  frame: number
  decodedSha256?: string
  inputs: Array<FrameInputRef & { path: string; availability: 'available' | 'missing' | 'digest_mismatch' }>
}

export function sha256Buffer(data: Buffer | string) {
  return createHash('sha256').update(data).digest('hex')
}

export function sha256File(path: string) {
  return sha256Buffer(readFileSync(path))
}

function runFfmpeg(args: string[]) {
  return execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args], { maxBuffer: 64 * 1024 * 1024, timeout: 15000 })
}

function runFfprobe(path: string) {
  const raw = execFileSync('ffprobe', [
    '-v', 'error', '-show_format', '-show_streams', '-count_frames', '-of', 'json', path,
  ], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 15000 })
  return JSON.parse(raw) as {
    streams: Array<{ codec_type: string; width?: number; height?: number; r_frame_rate?: string; nb_read_frames?: string }>
  }
}

export function createOriginalGraphic(dir: string, assetId: string, label: string, filter: string): MediaAsset {
  const assetsDir = join(dir, 'assets')
  mkdirSync(assetsDir, { recursive: true })
  const fullPath = join(assetsDir, `${assetId}.png`)
  runFfmpeg(['-y', '-f', 'lavfi', '-i', filter, '-frames:v', '1', '-update', '1', fullPath])
  const bytes = statSync(fullPath).size
  return { assetId, label, path: relative(dir, fullPath), sha256: sha256File(fullPath), bytes }
}

export function createSilentMediaAssets(dir: string) {
  const depart = createOriginalGraphic(dir, 'depart', '出发',
    'color=c=#1b4d5c:s=320x180:d=0.1,drawbox=x=24:y=32:w=96:h=116:color=#f2a93b:t=fill,drawbox=x=140:y=78:w=44:h=24:color=#ffffff:t=fill')
  const walk = createOriginalGraphic(dir, 'walk', '行走',
    'color=c=#2b3440:s=320x180:d=0.1,drawbox=x=112:y=28:w=96:h=124:color=#4ecdc4:t=fill,drawbox=x=40:y=136:w=240:h=16:color=#e8f1f2:t=fill')
  const arrive = createOriginalGraphic(dir, 'arrive', '到位',
    'color=c=#5c2a42:s=320x180:d=0.1,drawbox=x=200:y=32:w=96:h=116:color=#ff6b6b:t=fill,drawbox=x=88:y=78:w=56:h=24:color=#ffe66d:t=fill')
  const lookalike = createOriginalGraphic(dir, 'depart-lookalike', '相似图反例',
    'color=c=#1b4d5c:s=320x180:d=0.1,drawbox=x=24:y=32:w=96:h=116:color=#f2a93b:t=fill,drawbox=x=140:y=78:w=44:h=24:color=#ffffff:t=fill')
  return { depart, walk, arrive, lookalike }
}

export function writeEditProject(dir: string, project: EditProject) {
  const projectsDir = join(dir, 'projects')
  mkdirSync(projectsDir, { recursive: true })
  const fullPath = join(projectsDir, `${project.revision}.edit.json`)
  writeFileSync(fullPath, JSON.stringify(project, null, 2) + '\n')
  return { projectPath: relative(dir, fullPath), projectSha256: sha256File(fullPath) }
}

export function buildTwoClipProject(
  revision: string,
  parentRevision: string | null,
  lead: MediaAsset,
  follow: MediaAsset,
  offsetSeconds = 1,
  durationSeconds = 1,
): EditProject {
  const fps = 10
  const clipDuration = offsetSeconds + durationSeconds
  const leadFrames = Math.round(clipDuration * fps)
  const overlapStart = Math.round(offsetSeconds * fps) + 2
  const totalFrames = Math.round((offsetSeconds + clipDuration) * fps)
  return {
    format: 'switchboard.media-edit.v1',
    artifact: 'hall-trial',
    revision,
    parentRevision,
    fps,
    width: 320,
    height: 180,
    totalFrames,
    transition: { kind: 'xfade', name: 'fade', offsetSeconds, durationSeconds },
    inputs: [lead, follow],
    clips: [
      { assetId: lead.assetId, startFrame: 1, endFrame: leadFrames, role: 'lead' },
      { assetId: follow.assetId, startFrame: overlapStart, endFrame: totalFrames, role: 'follow' },
    ],
  }
}

export function decodeRgbFrames(videoPath: string, width: number, height: number): Buffer[] {
  const raw = runFfmpeg(['-i', videoPath, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'])
  const frameBytes = width * height * 3
  if (raw.length % frameBytes !== 0) throw Error(`解码字节数不是整帧倍数：${raw.length}`)
  const frames: Buffer[] = []
  for (let offset = 0; offset < raw.length; offset += frameBytes) {
    frames.push(raw.subarray(offset, offset + frameBytes))
  }
  return frames
}

export function renderEditProject(dir: string, projectPath: string): RenderReceipt {
  const fullProjectPath = resolve(dir, projectPath)
  const projectSha256 = sha256File(fullProjectPath)
  const project = JSON.parse(readFileSync(fullProjectPath, 'utf8')) as EditProject
  if (project.inputs.length !== 2 || project.clips.length !== 2) throw Error('仅支持两段拼接的剪辑工程')
  for (const input of project.inputs) {
    const actual = sha256File(resolve(dir, input.path))
    if (actual !== input.sha256) throw Error(`输入素材摘要不匹配：${input.assetId}`)
  }
  const [lead, follow] = project.inputs
  const { offsetSeconds, durationSeconds } = project.transition
  const clipDuration = offsetSeconds + durationSeconds
  const rendersDir = join(dir, 'renders')
  const receiptsDir = join(dir, 'receipts')
  mkdirSync(rendersDir, { recursive: true })
  mkdirSync(receiptsDir, { recursive: true })
  const outputFullPath = join(rendersDir, `${project.revision}.mp4`)
  runFfmpeg([
    '-y',
    '-loop', '1', '-t', String(clipDuration), '-framerate', String(project.fps), '-i', resolve(dir, lead.path),
    '-loop', '1', '-t', String(clipDuration), '-framerate', String(project.fps), '-i', resolve(dir, follow.path),
    '-filter_complex', `[0:v]settb=AVTB,fps=${project.fps}[v0];[1:v]settb=AVTB,fps=${project.fps}[v1];[v0][v1]xfade=transition=${project.transition.name}:duration=${durationSeconds}:offset=${offsetSeconds},format=yuv420p[v]`,
    '-map', '[v]', '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '18', '-g', '1', '-movflags', '+faststart', outputFullPath,
  ])
  const probe = runFfprobe(outputFullPath)
  const video = probe.streams.find(s => s.codec_type === 'video')
  const audioStreams = probe.streams.filter(s => s.codec_type === 'audio').length
  if (!video || audioStreams !== 0) throw Error('输出不是无声单视频流')
  const frames = decodeRgbFrames(outputFullPath, project.width, project.height)
  const decodedFrameSha256 = frames.map(sha256Buffer)
  const byId = new Map(project.inputs.map(item => [item.assetId, item]))
  const frameMap: Record<number, FrameInputRef[]> = {}
  for (let frame = 1; frame <= frames.length; frame++) {
    frameMap[frame] = project.clips
      .filter(clip => frame >= clip.startFrame && frame <= clip.endFrame)
      .map(clip => {
        const asset = byId.get(clip.assetId)!
        return { assetId: asset.assetId, label: asset.label, sha256: asset.sha256, role: clip.role }
      })
  }
  const receipt: RenderReceipt = {
    format: 'switchboard.media-receipt.v1',
    artifact: project.artifact,
    revision: project.revision,
    parentRevision: project.parentRevision,
    projectPath,
    projectSha256,
    inputs: project.inputs,
    outputPath: relative(dir, outputFullPath),
    outputSha256: sha256File(outputFullPath),
    outputBytes: statSync(outputFullPath).size,
    audioStreams,
    fps: project.fps,
    width: video.width ?? project.width,
    height: video.height ?? project.height,
    frameCount: frames.length,
    frameMap,
    decodedFrameSha256,
  }
  writeFileSync(join(receiptsDir, `${project.revision}.receipt.json`), JSON.stringify(receipt, null, 2) + '\n')
  return receipt
}

export function resolveFrameInputs(dir: string, receipt: RenderReceipt | null, frame: number): ResolvedFrame {
  if (!receipt || !receipt.frameMap[frame] || !receipt.decodedFrameSha256[frame - 1]) {
    return { status: 'unknown', frame, inputs: [] }
  }
  const outputFullPath = resolve(dir, receipt.outputPath)
  if (!existsSync(outputFullPath)) return { status: 'missing_output', revision: receipt.revision, frame, inputs: [] }
  if (sha256File(outputFullPath) !== receipt.outputSha256) {
    return { status: 'output_digest_mismatch', revision: receipt.revision, frame, inputs: [] }
  }
  const frames = decodeRgbFrames(outputFullPath, receipt.width, receipt.height)
  const actualSha = frames[frame - 1] ? sha256Buffer(frames[frame - 1]) : undefined
  if (!actualSha || actualSha !== receipt.decodedFrameSha256[frame - 1]) {
    return { status: 'decoded_frame_mismatch', revision: receipt.revision, frame, decodedSha256: actualSha, inputs: [] }
  }
  const assetById = new Map(receipt.inputs.map(a => [a.assetId, a]))
  const inputs = receipt.frameMap[frame].map(entry => {
    const asset = assetById.get(entry.assetId)!
    const full = resolve(dir, asset.path)
    const availability: 'available' | 'missing' | 'digest_mismatch' = !existsSync(full)
      ? 'missing'
      : sha256File(full) === entry.sha256 ? 'available' : 'digest_mismatch'
    return { ...entry, path: asset.path, availability }
  })
  return { status: 'verified', revision: receipt.revision, frame, decodedSha256: actualSha, inputs }
}

export function findAssetUsages(receipts: RenderReceipt[], assetId: string, sha256: string) {
  return receipts.flatMap(receipt => {
    const frames = Object.entries(receipt.frameMap)
      .filter(([, refs]) => refs.some(ref => ref.assetId === assetId && ref.sha256 === sha256))
      .map(([frame]) => Number(frame))
      .sort((a, b) => a - b)
    if (!frames.length) return []
    return [{ revision: receipt.revision, firstFrame: frames[0], lastFrame: frames.at(-1)!, frameCount: frames.length }]
  })
}

export function buildMediaFixtureBundle(dir: string) {
  mkdirSync(dir, { recursive: true })
  const assets = createSilentMediaAssets(dir)
  const r1Project = writeEditProject(dir, buildTwoClipProject('R1', null, assets.depart, assets.walk, 1, 1))
  const r2Project = writeEditProject(dir, buildTwoClipProject('R2', 'R1', assets.arrive, assets.walk, 1, 1))
  const r3Project = writeEditProject(dir, buildTwoClipProject('R3', 'R2', assets.arrive, assets.walk, 0.5, 1))
  const r1 = renderEditProject(dir, r1Project.projectPath)
  const r2 = renderEditProject(dir, r2Project.projectPath)
  const r3 = renderEditProject(dir, r3Project.projectPath)
  const summary = {
    dir,
    assets,
    revisions: [r1, r2, r3].map(r => ({
      revision: r.revision,
      parentRevision: r.parentRevision,
      projectPath: r.projectPath,
      projectSha256: r.projectSha256,
      outputPath: r.outputPath,
      outputSha256: r.outputSha256,
      outputBytes: r.outputBytes,
      audioStreams: r.audioStreams,
      fps: r.fps,
      width: r.width,
      height: r.height,
      frameCount: r.frameCount,
      frame15Inputs: r.frameMap[15],
      frame15DecodedSha256: r.decodedFrameSha256[14],
    })),
  }
  writeFileSync(join(dir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n')
  return { assets, r1, r2, r3, summary }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const target = process.argv[2]
  if (!target) throw Error('用法：node test/media-edit-fixture.ts <输出目录>')
  const { summary } = buildMediaFixtureBundle(resolve(target))
  console.log(JSON.stringify(summary, null, 2))
}
